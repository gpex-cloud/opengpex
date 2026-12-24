/**
 * OpenGPEX - An Open-source, Web-based Graphics and Photo editor.
 * Copyright (C) 2026 The OpenGPEX Authors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, version 3 of the License.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 *
 * SPDX-License-Identifier: GPL-3.0-only
 */

/**
 * adjust.ts — Per-layer colour adjustment shader fragment + uniform layout
 * (per-layer colour adjustments and tone curves).
 *
 * ARCHITECTURAL ROLE — WHY A SHARED WGSL FRAGMENT, NOT A FULL-SCREEN PASS
 * ----------------------------------------------------------------------
 * `LayerNode.adjustStages` is a PER-LAYER field (the grade chain, "applied in order, before
 * filters"): a colour grade belongs to ONE layer, not the merged composite. A
 * layer reaches the framebuffer through one of two compositing fragment shaders:
 *   • `source-over`  → `layer.wgsl`  fs_main  (CompositePass, separable batch)
 *   • any other mode → `blend.wgsl`  fs_main  (BlendPass, ping-pong)
 * A standalone full-screen "AdjustPass" would (1) grade the MERGED result and
 * (2) break the separable-batch fast path. So attaching adjustments to the end
 * of the layer pipeline is realised as this SHARED `apply_adjust_chain()` function, concatenated
 * into BOTH compositing shaders and invoked on the layer's STRAIGHT
 * (un-premultiplied) RGB just before re-premultiply. It lives entirely
 * inside the COMPOSITE passes (replayed with the composite cache;
 * `compositeSignature` already serialises `adjustStages`) — never in view/present.
 *
 * COLOUR SPACE — LINEAR-LIGHT PIPELINE WITH A TRC WRAP
 * -----------------------------------------------------------
 * v2's working buffer holds LINEAR LIGHT: `layer.wgsl` /
 * `blend.wgsl` decode sRGB→linear on sample, all compositing/blending/filtering
 * is linear, and the single terminal encode lives in `view.wgsl`.
 *
 * Curves / levels / `.cube` are PERCEPTUAL-space operators, and their tables are
 * authored on ENCODED 0..1 (`generateCurveLUT` / `generateLevelsLUT`, the single
 * source of truth also drawn by the curve UI). Feeding linear light into
 * an encoded-domain table would silently re-interpret every stored curve. So this
 * function is TRC-WRAPPED:
 *
 *     linear ──linear_to_srgb──▶ encoded ──[adjust chain]──▶ encoded ──srgb_to_linear──▶ linear
 *
 * Inside the wrap every operator sees encoded values, so the whole chain — LUTs
 * and scalar operators alike — is behaviour-preserving. Proven, not asserted:
 * `adjust-golden.test.ts` gates the wrap against the encoded-domain result
 * (measured worst case 0.063/255, and all 256 8-bit codes re-quantise IDENTICALLY —
 * user's stored curves do not change byte-for-byte).
 *
 * ⚠️ WHY THE WRAP COVERS THE **WHOLE** CHAIN, NOT JUST THE LUTS:
 * The whole-chain wrap is the intentional design choice for operator domains.
 * The per-operator table below explains the technical rationale:
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * OPERATOR DOMAIN RATIONALE — why operators stay in the ENCODED domain
 * ═══════════════════════════════════════════════════════════════════════════
 * While linear light is superior for light transport/blending, the fundamental
 * distinction here is "which of these operators is a PHYSICAL-quantity operator
 * and which is a PERCEPTUAL-quantity operator". An
 * operator whose defining constant is a PERCEPTUAL landmark (mid-grey, an HSL
 * lightness, a tonal-zone threshold) belongs in the encoded domain BY
 * CONSTRUCTION; moving it to linear light does not make it "more correct", it
 * silently redefines what its parameter means.
 *
 * Measured at the DISPLAY END (after view.wgsl's terminal encode) — a linear-end
 * comparison is meaningless here because 0 and 1 are TRC fixed points:
 *
 *  • brightness  `y = x + t·4x(1-x)` — the lift PEAKS AT x=0.5, i.e. the operator
 *    IS "weight the midtones". Linear 0.5 displays as code 188, so in linear light
 *    the peak lands in the highlights. Measured drift if migrated: 34–37/255.
 *
 *  • contrast — tanh S-curve PIVOTED ON 0.5. In linear light the pivot displays as
 *    code 188, so `contrast=70` pulls the whole image toward display 188 instead of
 *    mid-grey (measured: grey ramp 32:61→111, 128:128→149, worst 70/255). That is a
 *    FUNCTIONAL BREAK, not an appearance difference — the single most decisive
 *    datum in the whole evaluation.
 *
 *  • saturation / hueRotate / channelMix — matrix mixing IS more physically
 *    correct in linear light (real light mixing), and that argument is accepted.
 *    It loses anyway on three counts: (a) the de-saturation AXIS `Σ Rec.709·c` is
 *    luma Y′ in the encoded domain but relative luminance Y in linear light, and
 *    v1's LUMA_R/G/B were authored for ENCODED values; (b) migration is an
 *    APPEARANCE-level change, not a precision-level one — 92% of colour samples
 *    exceed the 1/255 tolerance, worst 91/255; (c) saturation CANNOT be
 *    migrated alone — it shares LUMA_* and the fused `color_matrix` with
 *    hueRotate (see `adjustUniform.ts`), whose CSS/SVG coefficients (including the
 *    hard-coded 0.143/0.140/0.283) were jointly derived for encoded values.
 *
 *  • colorBalance — two independent reasons, either sufficient: (a) the zone
 *    thresholds are a PERCEPTUAL concept — the "midtones" weight must peak at
 *    perceptual mid-grey (encoded: display 128 ✓ / linear: display 188 ✗), and the
 *    dominant-zone boundaries move from S|M@52 M|H@204 to S|M@124 M|H@232, i.e.
 *    half the image would be treated as shadow; (b) the weighting variable is
 *    HSL's `L = (max+min)/2`, an HSL construct — NOT any physical luminance
 *    quantity — so "which domain is physical" does not even apply to it.
 *
 *  • preserveLuminosity (`cb_preserve`) — its domain is NOT INDEPENDENTLY
 *    CHOOSABLE, a structural constraint rather than a preference. The three zone
 *    weights sum to a constant, so adding a single scalar `d` cancels the
 *    luminance delta EXACTLY when `d` is computed in the same domain as the
 *    offsets (measured residual ≤3/255, and all of it from clamping). Compute `d`
 *    in the other domain and the residual grows to 9/255 — the feature stops
 *    working. Hence ADJ_LUMA must stay inside this wrap, next to the offsets.
 *
 * ⚠️ ADJ_LUMA vs blend.wgsl's `lum()` — SAME COEFFICIENTS, DIFFERENT DOMAINS, AND
 * THAT IS DELIBERATE. Do NOT "unify" either side. Both are Rec.709, but ADJ_LUMA
 * is applied to ENCODED values (inside this wrap) while `lum()` is applied to
 * LINEAR values. Three reasons this is two correct answers, not one bug:
 *   1. They were NEVER consistent. v1 already mismatched them (adjust used
 *      Rec.709, blend used W3C 0.3/0.59/0.11 — 32/255 apart on saturated hues).
 *      v2 still mismatches (73/255), so "unify" is a NEW consistency goal, not a
 *      regression fix — do not repackage it as one.
 *   2. Each is forced by its own domain. `lum()` MUST be linear: hardware blending
 *      fixes the blend domain. ADJ_LUMA MUST be encoded:
 *      v1 archive semantics fix the operator domain (the table above).
 *   3. They are DIFFERENT FEATURES — `adjust.saturation` is an operator slider,
 *      blend's `saturation`/`color`/`luminosity` are blend modes. No user expects
 *      "the saturation slider equals the saturation blend mode", so unification
 *      has no observable product benefit.
 * `adjust-domain-guard.test.ts` asserts this same-coefficient/different-domain
 * fact mechanically, so a future "cleanup" fails the gate instead of shipping.
 *
 * LUT TABLE-AXIS DOMAIN: tables stay on the ENCODED axis.
 * Re-sampling the SAME mapping onto a linear axis is semantically equivalent
 * (benefit identically zero) yet degrades the deep shadows by up to 158× — worst
 * 7.28/255, past the 1/255 tolerance — because a 256-entry linear-axis table
 * puts display codes 0..13 (5.5% of all 8-bit codes) inside ONE interpolation
 * span, whereas the encoded axis gives every 8-bit code its own entry. Authoring
 * curves natively on a linear axis WOULD be physically cleaner, but it changes the
 * meaning of the curve UI's horizontal axis (and the 256-bin histogram, and the
 * auto-levels percentile, and every stored `LevelsState`), which is an intentional
 * design constraint.
 * Verified by operator domain assessment benchmark.
 *
 * IDENTITY INVARIANT: `stage_count == 0` (and a stage with `flags == 0`) returns the input bit-exactly (identity no-op) —

 * the wrap is INSIDE the flags guard, so an un-adjusted layer does not even pay
 * the TRC round-trip. Call sites also gate the un-premultiply/re-premultiply
 * round-trip on `stage_count != 0`.
 *
 * MATH PROVENANCE (do NOT re-derive — keeps v1 saved effects byte-faithful)
 * ------------------------------------------------------------------------
 * brightness/contrast/saturation/hueRotate/channelMix/colorBalance are
 * line-for-line ports of v1 `shared/filter2d.ts`. The evaluation ORDER mirrors
 * v1 `applyFilterChainRGBA8`: basic point-ops (brightness→contrast) →
 * colorBalance → fused colour matrix (saturation→hueRotate→channelMix).
 *
 * @module core/gpu/shaders/adjust
 */


import { COLORSPACE_WGSL } from './colorspace';

/** Hard cap on grade stages per layer (mirrors `MAX_ADJUSTMENT_MASKS_PER_LAYER`). */
export const ADJUST_MAX_STAGES = 16;

/** Rows of the per-layer 1D-LUT atlas: two tables (levels, curves) per stage. */
export const ADJUST_LUT_ATLAS_ROWS_WGSL = ADJUST_MAX_STAGES * 2;

/**
 * WGSL: the `AdjustStage` / `AdjustChain` structs + the group-1 bindings.
 *
 * GROUP 1 — the GRADE CHAIN group, shared by `layer.wgsl` / `blend.wgsl` /
 * `adjustPre.wgsl` (one bind-group shape, one `apply_adjust_chain`):
 *   0  AdjustChain uniform (dynamic offset): header + `ADJUST_MAX_STAGES` stages
 *   1  linear/clamp sampler (LUT rows and coverage alike)
 *   2  1D-LUT ATLAS `texture_2d` — row 2i = stage i levels, row 2i+1 = stage i curves
 *   3  coverage `texture_2d_array` — one array layer per CONFINED stage, baked
 *      over the union window of their bounding boxes (`adj.window`, in content-
 *      unit fractions); a whole-layer stage never samples it (FULL_COVERAGE bit)
 *   4  3D `.cube` LUT (single slot; applied in-stage when flagged)
 *
 * Sampled textures in this group: 3 — the atlas and the array REPLACE the
 * former per-shader levels/curves 1D textures and the group-0 coverage
 * binding, keeping every compositing stage inside WebGPU's default
 * `maxSampledTexturesPerShaderStage = 16`.
 */
const ADJUST_WGSL_HEAD = /* wgsl */ `
struct AdjustStage {
  color_matrix  : mat3x3<f32>,   // fused saturation·hue·channelMix (48 bytes, offset 0)
  cb_shadows    : vec4<f32>,     // colorBalance shadow offsets ×(1/100), xyz (offset 48)
  cb_midtones   : vec4<f32>,     // colorBalance midtone offsets ×(1/100), xyz (offset 64)
  cb_highlights : vec4<f32>,     // colorBalance highlight offsets ×(1/100), xyz (offset 80)
  mat_constant  : vec4<f32>,     // channelMix per-channel constant, xyz (offset 96)
  brightness_t  : f32,           // (brightness-100)/100 ∈ [-1,1] (offset 112)
  contrast_c    : f32,           // (contrast-100)/100 ∈ [-1,1] (offset 116)
  cb_preserve   : f32,           // colorBalance preserveLuminosity (1.0 / 0.0) (offset 120)
  flags         : u32,           // bit0 basic, bit1 matrix, bit2 colorBalance, bit3 levels, bit4 curves, bit5 lut3d, bit6 full coverage, bit7 hsl bands (offset 124)
  lut3d_strength : f32,          // 3D LUT blend amount ∈ [0,1] (offset 128)
  coverage_layer : f32,          // array layer of this stage's coverage (offset 132)
  // White balance + tone recovery scalars, each pre-scaled ×(1/100) so the
  // packed value ∈ [-1,1]. Declared as FOUR SCALARS rather than one vec4 on
  // purpose: WGSL's uniform address space requires a vec4 member to sit at a
  // 16-byte-aligned offset, and the packed layout lands them at
  // 136/140/144/148 — byte-identical to a vec4, just alignment-legal.
  temperature   : f32,           // white balance, blue↔yellow axis (offset 136)
  tint          : f32,           // white balance, green↔magenta axis (offset 140)
  highlights    : f32,           // highlights recovery gain (offset 144)
  shadows       : f32,           // shadows recovery gain (offset 148)
  _pad1         : f32,           // (offset 152)
  _pad2         : f32,           // (offset 156)
  // HSL colour-band mixer — 8 bands × hue/saturation/lightness, packed as six
  // vec4s (bands 0-3 in the _lo lane, 4-7 in the _hi lane of each parameter).
  // Hue arrives pre-scaled ×0.003 (slider −100..100 → −0.3..+0.3, degrees
  // times 100 in-shader = ±30° full scale); saturation/lightness arrive
  // pre-scaled ×(1/100) (slider −100..100 → a ×0..2 multiplicative gain).
  hsl_hue_lo    : vec4<f32>,     // band 0-3 hue params (offset 160)
  hsl_hue_hi    : vec4<f32>,     // band 4-7 hue params (offset 176)
  hsl_sat_lo    : vec4<f32>,     // band 0-3 saturation gains (offset 192)
  hsl_sat_hi    : vec4<f32>,     // band 4-7 saturation gains (offset 208)
  hsl_light_lo  : vec4<f32>,     // band 0-3 lightness gains (offset 224)
  hsl_light_hi  : vec4<f32>,     // band 4-7 lightness gains (offset 240) — struct ends at 256 B
};

struct AdjustChain {
  stage_count : u32,             // stages in use (0 = identity, no grade)
  _h0         : u32,
  _h1         : u32,
  _h2         : u32,
  window      : vec4<f32>,       // coverage window (x0, y0, w, h) in content-unit fractions (offset 16)
  stages      : array<AdjustStage, ${ADJUST_MAX_STAGES}>,   // (offset 32)
};

@group(1) @binding(0) var<uniform> adj : AdjustChain;
@group(1) @binding(1) var lut_samp   : sampler;
@group(1) @binding(2) var lut_atlas  : texture_2d<f32>;
@group(1) @binding(3) var adj_coverages : texture_2d_array<f32>;
// 3D colour LUT (.cube film emulation). Sampled with HARDWARE trilinear
// filtering via lut_samp; a 1×1×1 identity texture is bound when the layer has no
// lut3d so the layout stays satisfied and flags=0 remains bit-exact.
@group(1) @binding(4) var lut3d_tex  : texture_3d<f32>;

// Rec.709 luma weights (v1 filter2d LUMA_R/G/B).
//
// Applied to ENCODED values (this whole chain is TRC-wrapped), which is
// why these are LUMA (Y′) weights here and RELATIVE LUMINANCE (Y) weights in
// blend.wgsl's lum(). SAME numbers, DIFFERENT domain — deliberate, see the module
// header. Do NOT move this constant or its call site out of the wrap: colorBalance's
// preserveLuminosity only cancels exactly when the luma delta is computed in the
// same domain as the offsets it is undoing (cross-domain residual 9/255 vs ≤3/255).
const ADJ_LUMA : vec3<f32> = vec3<f32>(0.2126, 0.7152, 0.0722);

const ADJ_FLAG_FULL_COVERAGE : u32 = 64u;

// 1D LUT entry count (matches generateCurveLUT/generateLevelsLUT default + v1's
// 256-entry tables). Map a value x∈[0,1] to the texel-CENTRE coordinate for the
// entry that stores curve(x): entry i holds curve(i/(N-1)), texel i centre is
// (i+0.5)/N, so coord = (x·(N-1) + 0.5)/N. Hardware linear filtering then
// interpolates between entries.
const ADJ_LUT_N : f32 = 256.0;
fn adj_lut_coord(x : f32) -> f32 {
  return (clamp(x, 0.0, 1.0) * (ADJ_LUT_N - 1.0) + 0.5) / ADJ_LUT_N;
}

// Atlas row centre for table \`row\` (rows are ${ADJUST_LUT_ATLAS_ROWS_WGSL} texels tall);
// the linear sampler lands exactly on the row centre so no neighbouring row bleeds in.
const ADJ_ATLAS_ROWS : f32 = ${ADJUST_LUT_ATLAS_ROWS_WGSL}.0;
fn adj_atlas_v(row : u32) -> f32 {
  return (f32(row) + 0.5) / ADJ_ATLAS_ROWS;
}

`;


/** WGSL: the adjustment math functions + `apply_stage()` / `apply_adjust_chain()` entries. */
const ADJUST_WGSL_BODY = /* wgsl */ `
// Brightness — midtone-weighted quadratic curve (v1 generateBrightnessLUT):
//   y = x + t·4·x·(1-x),  endpoints pinned, midtones lift/darken by t.
//
// HDR identity extension: for an encoded channel > 1 (an HDR highlight seen
// through the TRC wrap) the quadratic's 4x(1−x) addend turns NEGATIVE — the
// parabola folds — so the original formula would DARKEN highlights when the
// user brightens. Above 1.0 the operator is therefore the identity, per
// channel; inside [0,1] the v1 formula (and its output clamp, part of the
// byte-faithful v1 contract) applies unchanged.
fn adj_brightness(x : vec3<f32>, t : f32) -> vec3<f32> {
  let sdr = clamp(x + t * 4.0 * x * (vec3<f32>(1.0) - x), vec3<f32>(0.0), vec3<f32>(1.0));
  return select(sdr, x, x > vec3<f32>(1.0));
}

// Contrast — normalised tanh S-curve (v1 generateContrastLUT). Identity fast
// path |c|<0.001; c>0 steepens around 0.5; c<0 linear compression to midpoint.
// HDR identity extension: above 1.0 the operator is the identity per channel
// (the tanh saturates — the un-extended curve would crush every HDR highlight
// to its display ceiling).
fn adj_contrast(x : vec3<f32>, c : f32) -> vec3<f32> {
  if (abs(c) < 0.001) {
    return x;
  }
  var sdr = x;
  if (c > 0.0) {
    let factor = 1.0 + c * 4.0;
    let norm_denom = tanh(factor * 0.5);
    sdr = clamp(vec3<f32>(0.5) + 0.5 * tanh(factor * (x - vec3<f32>(0.5))) / norm_denom,
                 vec3<f32>(0.0), vec3<f32>(1.0));
  } else {
    let strength = 1.0 + c;
    sdr = clamp(vec3<f32>(0.5) + (x - vec3<f32>(0.5)) * strength, vec3<f32>(0.0), vec3<f32>(1.0));
  }
  return select(sdr, x, x > vec3<f32>(1.0));
}

// Colour balance — HSL-lightness-weighted additive offsets (v1
// applyColorBalanceRGBA8). Weights (1-L)² / 4·L·(1-L) / L², each ×CB_SCALE=0.25.
// Offsets arrive pre-scaled by CB_STRENGTH=1/100. Optional additive luminance
// restoration (preserveLuminosity): add back the Rec.709 luma delta uniformly.
//
// HDR: the ZONE WEIGHT variable (HSL lightness) clamps to [0,1] — an HDR
// pixel's unclamped L would fling the highlight weight past 1 and invert the
// zone semantics — while the PIXEL flows through UNCLAMPED: the offsets are
// additive and total, so an HDR highlight survives a colour balance.
fn adj_color_balance(x : vec3<f32>, st : AdjustStage) -> vec3<f32> {
  let l_raw = (max(x.r, max(x.g, x.b)) + min(x.r, min(x.g, x.b))) * 0.5;
  let l = clamp(l_raw, 0.0, 1.0);
  let one_minus_l = 1.0 - l;
  let w_s = one_minus_l * one_minus_l * 0.25;
  let w_m = 4.0 * l * one_minus_l * 0.25;
  let w_h = l * l * 0.25;
  var n = x + st.cb_shadows.rgb * w_s + st.cb_midtones.rgb * w_m + st.cb_highlights.rgb * w_h;
  if (st.cb_preserve > 0.5) {
    let d = dot(x, ADJ_LUMA) - dot(n, ADJ_LUMA);
    n = n + vec3<f32>(d);
  }
  return n;
}

// White balance — temperature/tint as per-channel GAINS in LINEAR light:
//   r *= 1 + 0.15t + 0.08m
//   g *= 1 - 0.12m
//   b *= 1 - 0.15t + 0.08m        (t = temperature/100, m = tint/100)
// A colour-temperature shift physically re-balances the LIGHT SOURCE, and gain
// composition is a linear-light operation: it keeps a neutral grey exactly
// neutral (the gains sum to a constant shift, and a grey has equal channels)
// and is endpoint-symmetric (t and -t mirror each other around identity).
// This chain runs TRC-WRAPPED in the ENCODED domain, so the gain is applied
// through a LOCAL round-trip — decode → gain → encode — using ONLY the
// module's own TRC pair (the same definitions the chain wrap uses, so the two
// can never drift). All gains stay ≥ 0.77 for |t|,|m| ≤ 1, so no decode of a
// non-negative encoded value can turn negative and no pow domain is violated.
fn adj_white_balance(c : vec3<f32>, t : f32, m : f32) -> vec3<f32> {
  // Zero-both fast path: the gains are exactly 1, so skipping the round-trip
  // keeps a defensively-packed all-zero basic stage bit-exact (the chain's
  // identity invariant) instead of paying two f32 conversions for nothing —
  // the same shape as adj_contrast's |c| < 0.001 identity fast path.
  if (t == 0.0 && m == 0.0) {
    return c;
  }
  let gain = vec3<f32>(
    1.0 + 0.15 * t + 0.08 * m,
    1.0 - 0.12 * m,
    1.0 - 0.15 * t + 0.08 * m,
  );
  return linear_to_srgb(srgb_to_linear(c) * gain);
}

// Highlights / shadows recovery — Rec.709 luma soft-window gain applied
// DIRECTLY in the ENCODED domain, the same representation as brightness:
//   l  = dot(c, Rec.709)
//   wh = smoothstep(0.5, 1.0, l)     (highlights own the range above mid-grey)
//   wl = 1 - smoothstep(0.0, 0.5, l) (shadows own the range below mid-grey)
//   c *= (1 + highlights·wh)·(1 + shadows·wl)
// DOMAIN: the zone split at encoded 0.5 is a PERCEPTUAL landmark (display
// mid-grey), the same class of argument that pins brightness/contrast here —
// moving the window to linear light would relocate the split to display 188
// and silently redefine the sliders. The weights are spelled as a LITERAL
// vector, not through the shared luma constant: colorBalance's
// preserveLuminosity is the one call site whose exact-cancellation property
// that constant's census protects, and this soft window is a separate,
// independently-reviewed use of the same Rec.709 numbers.
// No output clamp: the gain is ≥ 0 everywhere (both multipliers stay in
// [0, 2] for |slider| ≤ 1), so the result is finite and non-negative; an
// encoded value pushed above 1 is the same HDR pass-through zone every other
// operator in this chain already respects.
fn adj_highlight_shadow(c : vec3<f32>, hi : f32, sh : f32) -> vec3<f32> {
  let l = dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
  let wh = smoothstep(0.5, 1.0, l);
  let wl = 1.0 - smoothstep(0.0, 0.5, l);
  return c * ((1.0 + hi * wh) * (1.0 + sh * wl));
}

// HSL colour-band mixer — LITERAL MIRROR of core/color/hslBands.ts (the single
// source of truth). Band centres are the non-uniform hue angles
// (orange = the dedicated skin-tone band); R is the falloff END radius (weight
// exactly 0 at d >= R) and P = 0.4·R is the plateau radius (full weight 1 at
// d <= P). A guard test (hsl-band-sync.test.ts) pins every literal below to
// the TS exports value-for-value, so the two tables can never drift.
const HSL_BAND_CENTER = array<f32, 8>(0.0, 30.0, 60.0, 120.0, 180.0, 240.0, 280.0, 320.0);
const HSL_BAND_R = array<f32, 8>(30.0, 30.0, 30.0, 60.0, 60.0, 40.0, 40.0, 40.0);
const HSL_BAND_P = array<f32, 8>(12.0, 12.0, 12.0, 24.0, 24.0, 16.0, 16.0, 16.0);

// Per-pixel partitioned hue-band adjustment, evaluated in the ENCODED domain
// (the hue angle of an encoded value is stable under the monotonic TRC, so
// classification and gains both run on encoded values — the same domain the
// whole TRC-wrapped chain already gives every operator).
//
//   1. gather the 24 packed band params; all zero → bit-exact identity return
//      (the same zero fast-path shape as adj_white_balance, so a defensively
//      packed stage never perturbs a pixel);
//   2. HDR identity extension: any encoded channel > 1 is outside the [0,1]
//      domain the HSL reconstruction is defined on, so the pixel passes
//      through untouched (mirroring lut3d's any(c > 1) pass-through — keeps a
//      saturated HDR highlight from being structurally shrunk by the round-trip);
//   3. rgb → HSL (H ∈ [0,360), S/L ∈ [0,1]);
//   4. 8 band weights, normalized to a partition of unity (neighbouring
//      plateaus overlap, the sum normalizes them so transitions are seamless
//      and a uniform shift moves every covered hue by exactly that shift);
//   5. hue: H += 100·(Σ ŵᵢ·hueᵢ) — packed hue is slider×0.003 degrees, so
//      ×100 lands the contractual ±30° at slider ±100;
//   6. saturation: S = clamp(S·(1 + Σ ŵᵢ·satᵢ), 0, 1);
//   7. (H,S,L) → rgb — the hue/saturation rotation stays inside the [0,1]
//      HSL domain, so [0,1] input maps to [0,1] output;
//   8. lightness: rgb ×= (1 + Σ ŵᵢ·lightᵢ) — a uniform scalar gain applied
//      AFTER the HSL→rgb conversion BY CONTRACT: applying it to the HSL
//      lightness component before converting would lose the gain. No output
//      clamp: the gain is ≥ 0 so the result stays finite and non-negative,
//      and an encoded value pushed above 1 is the chain's existing HDR
//      pass-through zone (the same argument as adj_highlight_shadow).
//
// Arm-internal order hue → saturation → lightness is FIXED and golden-asserted.
fn adj_hsl_bands(c : vec3<f32>, st : AdjustStage) -> vec3<f32> {
  // Packed parameter order: [0..7] hue, [8..15] saturation, [16..23]
  // lightness; within each group band 0-3 come from the _lo vec4, band 4-7
  // from the _hi one.
  var p = array<f32, 24>(
    st.hsl_hue_lo.x, st.hsl_hue_lo.y, st.hsl_hue_lo.z, st.hsl_hue_lo.w,
    st.hsl_hue_hi.x, st.hsl_hue_hi.y, st.hsl_hue_hi.z, st.hsl_hue_hi.w,
    st.hsl_sat_lo.x, st.hsl_sat_lo.y, st.hsl_sat_lo.z, st.hsl_sat_lo.w,
    st.hsl_sat_hi.x, st.hsl_sat_hi.y, st.hsl_sat_hi.z, st.hsl_sat_hi.w,
    st.hsl_light_lo.x, st.hsl_light_lo.y, st.hsl_light_lo.z, st.hsl_light_lo.w,
    st.hsl_light_hi.x, st.hsl_light_hi.y, st.hsl_light_hi.z, st.hsl_light_hi.w,
  );
  var touched = false;
  for (var i = 0; i < 24; i = i + 1) {
    if (p[i] != 0.0) {
      touched = true;
    }
  }
  if (!touched) {
    return c;
  }
  if (any(c > vec3<f32>(1.0))) {
    return c;
  }
  let mx = max(c.r, max(c.g, c.b));
  let mn = min(c.r, min(c.g, c.b));
  let l = (mx + mn) * 0.5;
  let d = mx - mn;
  var h = 0.0;
  var s = 0.0;
  if (d > 0.0) {
    s = select(d / (mx + mn), d / (2.0 - mx - mn), l > 0.5);
    if (mx == c.r) {
      h = ((c.g - c.b) / d + select(6.0, 0.0, c.g >= c.b)) * 60.0;
    } else if (mx == c.g) {
      h = ((c.b - c.r) / d + 2.0) * 60.0;
    } else {
      h = ((c.r - c.g) / d + 4.0) * 60.0;
    }
  }
  var w = array<f32, 8>(0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
  var wsum = 0.0;
  for (var i = 0; i < 8; i = i + 1) {
    var dh = abs(h - HSL_BAND_CENTER[i]) % 360.0;
    dh = select(dh, 360.0 - dh, dh > 180.0);
    let t = clamp((dh - HSL_BAND_P[i]) / (HSL_BAND_R[i] - HSL_BAND_P[i]), 0.0, 1.0);
    let wi = 1.0 - t * t * (3.0 - 2.0 * t);
    w[i] = wi;
    wsum = wsum + wi;
  }
  var hueShift = 0.0;
  var satGain = 0.0;
  var lightGain = 0.0;
  for (var i = 0; i < 8; i = i + 1) {
    let wn = w[i] / wsum;
    hueShift = hueShift + wn * p[i];
    satGain = satGain + wn * p[8 + i];
    lightGain = lightGain + wn * p[16 + i];
  }
  var h2 = (h + hueShift * 100.0) % 360.0;
  h2 = select(h2, h2 + 360.0, h2 < 0.0);
  let s2 = clamp(s * (1.0 + satGain), 0.0, 1.0);
  let cc = (1.0 - abs(2.0 * l - 1.0)) * s2;
  let hp = h2 / 60.0;
  let x = cc * (1.0 - abs(hp % 2.0 - 1.0));
  let m = l - cc * 0.5;
  var rgb2 = vec3<f32>(0.0);
  if (hp < 1.0) {
    rgb2 = vec3<f32>(cc, x, 0.0);
  } else if (hp < 2.0) {
    rgb2 = vec3<f32>(x, cc, 0.0);
  } else if (hp < 3.0) {
    rgb2 = vec3<f32>(0.0, cc, x);
  } else if (hp < 4.0) {
    rgb2 = vec3<f32>(0.0, x, cc);
  } else if (hp < 5.0) {
    rgb2 = vec3<f32>(x, 0.0, cc);
  } else {
    rgb2 = vec3<f32>(cc, 0.0, x);
  }
  rgb2 = rgb2 + vec3<f32>(m);
  // ── Hue/sat luminance renormalization ──
  //
  // Rotating hue MOVES encoded luma: the Rec.709 weights are 0.21/0.72/0.07,
  // so turning saturated red toward orange drags brightness up ~20-45%, and
  // in low-chroma haze the rotation amount varies with the noise-driven hue
  // — patchy brightness mottling across macroblocks. Rescale the rotated
  // colour so its Rec.709 luma equals the PRE-rotation luma: hue and
  // saturation become strictly luminance-neutral (they change colour, not
  // brightness), and the lightness step below is the only slider that moves
  // brightness. Ratio scaling keeps the hue itself intact.
  let lumBefore = dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
  let lumAfter = dot(rgb2, vec3<f32>(0.2126, 0.7152, 0.0722));
  let hueScale = select(lumBefore / max(lumAfter, 1e-6), 1.0, lumAfter < 1e-6);
  rgb2 = rgb2 * hueScale;
  // ── Lightness — chroma-modulated bounded midtone curve, hue-preserving. ──
  //
  // ⚠ WHY THE CHROMA MODULATION (the dusk-haze defect): the hue angle is
  // mathematically undefined ON the neutral axis and DISCONTINUOUS near it —
  // a ±1/255 chroma-noise pixel can carry practically any hue, so a JPEG
  // macroblock boundary flips between "red band" and "blue band" weights.
  // Hue and saturation auto-converge to a no-op on such pixels, but the
  // LIGHTNESS gain does not: without modulation, adjacent macroblocks
  // receive gains differing by up to ×1.5 and the compression noise tears
  // into hard seams. The modulator is CHROMA ITSELF (max−min), linear with
  // no threshold: it is continuous to zero on BOTH ends that matter — pale
  // bright haze (high max) AND dark noise (where the relative saturation
  // s_hsv = chroma/max explodes to 0.5 on 1/255 noise) — so a 1-chroma noise
  // pixel moves well under 1/255 at any slider position. Measured on the
  // pixel ENTERING the lightness step (post hue/sat: a saturation change
  // legitimately alters chroma).
  //
  // ⚠ WHY A BOUNDED MIDTONE CURVE INSTEAD OF rgb × (1 + gain): the uniform
  // multiplier sent every already-bright pixel straight past 1.0 (encoded
  // 0.7 × 1.5 → dead white across a whole haze region). The curve acts on
  // the Rec.709 luma SCALAR — L + g·L·(1−L) — which stays inside [0,1] for
  // EVERY g in [−1,1] (no clamp needed: positive max 0.9375 at L=0.75,
  // negative min 0 at L=0 and L=1). The RGB triple is then scaled by L'/L
  // so hue and per-channel ratios are preserved exactly (a per-channel
  // curve would drift saturation); near-black uses the ratio's own limit
  // (1 + g) to stay smooth.
  let mx2 = max(rgb2.r, max(rgb2.g, rgb2.b));
  let mn2 = min(rgb2.r, min(rgb2.g, rgb2.b));
  let g = lightGain * (mx2 - mn2);
  let lum = dot(rgb2, vec3<f32>(0.2126, 0.7152, 0.0722));
  let lum2 = lum + g * lum * (1.0 - lum);
  let scale = select(lum2 / max(lum, 1e-6), 1.0 + g, lum < 1e-4);
  rgb2 = rgb2 * scale;
  return rgb2;
}

// Sample one atlas table (row) per channel — the stage's levels or curves
// table. textureSampleLevel (explicit lod 0): the call sits inside the
// per-fragment coverage branch of apply_adjust_chain, which is NON-UNIFORM
// control flow where an implicit-derivative textureSample is not allowed; a
// table lookup needs no derivative anyway.
fn adj_sample_table(c : vec3<f32>, row : u32) -> vec3<f32> {
  let v = adj_atlas_v(row);
  return vec3<f32>(
    textureSampleLevel(lut_atlas, lut_samp, vec2<f32>(adj_lut_coord(c.r), v), 0.0).r,
    textureSampleLevel(lut_atlas, lut_samp, vec2<f32>(adj_lut_coord(c.g), v), 0.0).g,
    textureSampleLevel(lut_atlas, lut_samp, vec2<f32>(adj_lut_coord(c.b), v), 0.0).b,
  );
}

// Apply ONE grade stage. INPUT AND OUTPUT ARE LINEAR LIGHT; the stage itself
// runs TRC-WRAPPED in the ENCODED domain so every operator — tables and scalars
// alike — sees encoded values (see the module header for why the wrap covers
// the whole chain). Order mirrors v1 applyFilterChainRGBA8: basic point-ops →
// levels → curves → colorBalance → fused matrix → 3D LUT. A panel-written stage
// carries ONE of these arms; a migrated legacy stage may carry several and
// then reproduces the old single pass exactly.
fn apply_stage(rgb_in : vec3<f32>, st : AdjustStage, idx : u32) -> vec3<f32> {
  // Operator bits only. BIT CENSUS: bit0-5 are OPERATORS (basic, matrix,
  // colorBalance, levels, curves, lut3d), bit6 (FULL_COVERAGE) is a coverage
  // HINT — not an operator, evaluating with it set must stay a no-op — and
  // bit7 is the HSL band operator. The mask is therefore (the former 6-bit
  // operator mask) | 128u = 191u, deliberately NOT 127u: folding bit6 in
  // (as 127u does) would let a coverage-only stage pay the TRC round-trip,
  // and dropping bit7 (also as 127u does, which stops at bit6) would make a
  // pure-HSL stage (flags=128) hit this identity fast path and silently do
  // nothing.
  if ((st.flags & 191u) == 0u) {
    return rgb_in;
  }
  // TRC wrap, enter: linear → encoded. Inside this boundary the domain is
  // encoded, which keeps stored curves and levels byte-faithful.
  var c = linear_to_srgb(rgb_in);
  if ((st.flags & 1u) != 0u) {
    // Develop order (white balance first, tone recovery next): white
    // balance FIRST (neutralize the light source before any tone work), then
    // highlight/shadow recovery (fix the tonal extremes before the global
    // brightness/contrast lift, so a pulled contrast never double-clips what
    // recovery just rescued). Both run under the same BASIC flag as
    // brightness/contrast.
    //
    // ALPHA NOTE — no α special-casing, same contract as the existing basic
    // operators: this chain consumes STRAIGHT (un-premultiplied) rgb and the
    // CALLER re-premultiplies after it returns, so a gain on rgb multiplies
    // the premultiplied result by the same factor and a fully transparent
    // texel (α=0) stays exactly zero.
    c = adj_white_balance(c, st.temperature, st.tint);
    c = adj_highlight_shadow(c, st.highlights, st.shadows);
    c = adj_brightness(c, st.brightness_t);
    c = adj_contrast(c, st.contrast_c);
  }
  // levels — one shared table applied to every channel (v1 generateLevelsLUT).
  // HDR identity extension: a channel above the encoded table domain (> 1) is
  // the identity — the table's [0,1] lookup coordinate stays clamped (its axis
  // is a bounded encoding axis), and out-of-domain values pass through.
  if ((st.flags & 8u) != 0u) {
    let tbl = adj_sample_table(c, idx * 2u);
    c = select(tbl, c, c > vec3<f32>(1.0));
  }
  // curves — per-channel tables baked as perChannel(master(x)) in the RGBA LUT
  // (v1 composition order); sample channel r/g/b from the matching LUT channel.
  // Same HDR identity extension as levels.
  if ((st.flags & 16u) != 0u) {
    let tbl = adj_sample_table(c, idx * 2u + 1u);
    c = select(tbl, c, c > vec3<f32>(1.0));
  }
  if ((st.flags & 4u) != 0u) {
    c = adj_color_balance(c, st);
  }
  // HSL colour-band mixer — per-pixel hue classification (8 bands), AFTER
  // colorBalance and BEFORE the fused matrix: regional refinement first, the
  // global matrix last, and no colour operator follows the matrix inside the
  // stage (lut3d is a look envelope), so the band's hue classification is
  // never perturbed by a later operator.
  if ((st.flags & 128u) != 0u) {
    c = adj_hsl_bands(c, st);
  }
  // Fused saturation·hue·channelMix matrix. The output clamp is GONE: the
  // operator is a linear (affine) map, total over all of ℝ — the v1-era clamp
  // was the [0,1] container ceiling, not part of the operator's math, and on
  // an HDR pixel it would crush every encoded > 1 highlight back to white.
  if ((st.flags & 2u) != 0u) {
    c = st.color_matrix * c + st.mat_constant.rgb;
  }
  // 3D LUT (.cube) — LAST in the stage (the film-emulation
  // look is applied to the already-graded colour). Hardware trilinear filtering
  // does the interpolation; lut3d_strength allows a partial application
  // (0 = bypass, 1 = full), so a strength of 0 is exactly the input.
  // HDR identity extension: a pixel with ANY channel above the LUT's authored
  // [0,1] domain is outside the table's colour solid — the look does not apply
  // and the pixel passes through (the sample-coordinate clamp below is the
  // bounded-axis contract, kept; it only keeps the lookup itself defined).
  if ((st.flags & 32u) != 0u) {
    let lut_rgb = textureSampleLevel(lut3d_tex, lut_samp, clamp(c, vec3<f32>(0.0), vec3<f32>(1.0)), 0.0).rgb;
    let mixed = mix(c, lut_rgb, clamp(st.lut3d_strength, 0.0, 1.0));
    c = select(mixed, c, any(c > vec3<f32>(1.0)));
  }
  // TRC wrap, exit: encoded → linear. Restores linear working space for the caller,
  // which re-premultiplies and composites in linear light.
  return srgb_to_linear(c);
}

// Apply the layer's whole grade CHAIN to a STRAIGHT linear-light rgb:
//   cs = mix(cs, apply_stage(cs, stage_i), coverage_i)   for i in commit order.
// \`uv_c\` is the content-unit coordinate (0..1 across the layer's content rect,
// the same space the vmask textures sample in). A confined stage samples its
// coverage from its array layer, re-mapping uv_c into the union bake window;
// a whole-layer stage takes coverage 1 without sampling. Coverage only blends
// colour — the caller's alpha is never touched.
//
// Control flow: the loop bound and the per-stage flags come from the uniform,
// so the coverage textureSample runs in UNIFORM control flow (derivatives
// allowed). The \`conf > 0\` early-out is per-fragment (non-uniform): everything
// inside apply_stage therefore samples with explicit lod only.
fn apply_adjust_chain(rgb_in : vec3<f32>, uv_c : vec2<f32>) -> vec3<f32> {
  var cs = rgb_in;
  for (var i = 0u; i < adj.stage_count; i = i + 1u) {
    let st = adj.stages[i];
    var conf = 1.0;
    if ((st.flags & ADJ_FLAG_FULL_COVERAGE) == 0u) {
      let cuv = (uv_c - adj.window.xy) / adj.window.zw;
      conf = textureSample(adj_coverages, lut_samp, cuv, i32(st.coverage_layer)).a;
    }
    if (conf > 0.0) {
      cs = mix(cs, apply_stage(cs, st, i), conf);
    }
  }
  return cs;
}
`;

/**
 * Full WGSL fragment: sRGB TRC helpers + the chain structs + group-1 bindings +
 * `apply_stage()` / `apply_adjust_chain()`. Concatenated into `layer.wgsl` /
 * `blend.wgsl` / `adjustPre.wgsl`; each shader module gets its own copy (WGSL
 * forbids a duplicate top-level binding or function within a single module,
 * so this appears exactly once per module).
 *
 * `COLORSPACE_WGSL` leads so those three modules inherit `srgb_to_linear` /
 * `linear_to_srgb` for their own sample-side decode from the SAME definition
 * this function's TRC wrap uses — the two can never drift.
 */
export const ADJUST_WGSL = COLORSPACE_WGSL + ADJUST_WGSL_HEAD + ADJUST_WGSL_BODY;

/**
 * Size of ONE `AdjustStage` in bytes: 256 B — 128 B of operator state, a 32-B
 * scalar tail (lut3d_strength, coverage_layer, the four white-balance / tone
 * scalars, 2 pads) and 96 B of HSL band state (6 vec4s: 8 bands ×
 * hue/saturation/lightness), keeping the uniform-array stride a multiple of
 * 16 B as WGSL requires.
 */
export const ADJUST_STAGE_BYTES = 256;

/** Number of 4-byte slots in one `AdjustStage` (stage bytes / 4). */
export const ADJUST_STAGE_FLOATS = ADJUST_STAGE_BYTES / 4;

/** Size of the `AdjustChain` header (stage_count + pads + window) in bytes. */
export const ADJUST_HEADER_BYTES = 32;

/** Size of the whole `AdjustChain` uniform in bytes (header + max stages). */
export const ADJUST_UNIFORM_BUFFER_SIZE = ADJUST_HEADER_BYTES + ADJUST_MAX_STAGES * ADJUST_STAGE_BYTES;

/** Number of 4-byte slots in the whole `AdjustChain` uniform. */
export const ADJUST_UNIFORM_FLOATS = ADJUST_UNIFORM_BUFFER_SIZE / 4;

/** `flags` bit: apply brightness + contrast scalar curves. */
export const ADJUST_FLAG_BASIC = 1 << 0;
/** `flags` bit: apply the fused saturation·hue·channelMix colour matrix. */
export const ADJUST_FLAG_MATRIX = 1 << 1;
/** `flags` bit: apply the HSL-weighted colour balance offsets. */
export const ADJUST_FLAG_COLOR_BALANCE = 1 << 2;
/** `flags` bit: sample the levels table (atlas row 2i). */
export const ADJUST_FLAG_LEVELS = 1 << 3;
/** `flags` bit: sample the curves table (atlas row 2i+1). */
export const ADJUST_FLAG_CURVES = 1 << 4;
/** `flags` bit: sample the 3D `.cube` LUT with hardware trilinear. */
export const ADJUST_FLAG_LUT3D = 1 << 5;
/** `flags` bit: the stage covers the whole layer — coverage is 1, no array sample. */
export const ADJUST_FLAG_FULL_COVERAGE = 1 << 6;
/**
 * `flags` bit: apply the HSL colour-band mixer (8 bands × hue/sat/light).
 * An OPERATOR bit — counted by the shader's 191u operator-bits mask alongside
 * bits 0-5; bit 6 (FULL_COVERAGE) remains a coverage hint outside that mask.
 */
export const ADJUST_FLAG_HSL = 1 << 7;

/** Float slot of `lut3d_strength` in one packed stage (byte offset 128 / 4). */
export const ADJUST_SLOT_LUT3D_STRENGTH = 32;
/** Float slot of `coverage_layer` in one packed stage (byte offset 132 / 4). */
export const ADJUST_SLOT_COVERAGE_LAYER = 33;
/** Float slot of the white-balance `temperature` in one packed stage (byte offset 136 / 4). */
export const ADJUST_SLOT_TEMPERATURE = 34;
/** Float slot of the white-balance `tint` in one packed stage (byte offset 140 / 4). */
export const ADJUST_SLOT_TINT = 35;
/** Float slot of the `highlights` recovery gain in one packed stage (byte offset 144 / 4). */
export const ADJUST_SLOT_HIGHLIGHTS = 36;
/** Float slot of the `shadows` recovery gain in one packed stage (byte offset 148 / 4). */
export const ADJUST_SLOT_SHADOWS = 37;
/**
 * Float slot of the HSL band region in one packed stage (byte offset 160/4):
 * slots [40..63] hold 8 bands × hue/saturation/lightness. Bands 0-3 occupy
 * the `LO` slot + i, bands 4-7 the `HI` slot + (i − 4); each parameter group
 * is contiguous (hue 40-47, saturation 48-55, lightness 56-63).
 */
export const ADJUST_SLOT_HSL_HUE_LO = 40;
/** Float slot of band 4-7 hue params (byte offset 176 / 4). */
export const ADJUST_SLOT_HSL_HUE_HI = 44;
/** Float slot of band 0-3 saturation gains (byte offset 192 / 4). */
export const ADJUST_SLOT_HSL_SAT_LO = 48;
/** Float slot of band 4-7 saturation gains (byte offset 208 / 4). */
export const ADJUST_SLOT_HSL_SAT_HI = 52;
/** Float slot of band 0-3 lightness gains (byte offset 224 / 4). */
export const ADJUST_SLOT_HSL_LIGHT_LO = 56;
/** Float slot of band 4-7 lightness gains (byte offset 240 / 4). */
export const ADJUST_SLOT_HSL_LIGHT_HI = 60;
/** u32 slot of `flags` in one packed stage (byte offset 124 / 4). */
export const ADJUST_SLOT_FLAGS = 31;
