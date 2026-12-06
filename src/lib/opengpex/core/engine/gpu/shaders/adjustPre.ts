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
 * adjustPre.ts — 1:1 full-quad shader that BAKES `apply_adjust_chain` into an
 * offscreen texture before applying neighbourhood filters.
 *
 * WHY THIS EXISTS — THE ORDER CONTRACT
 * ------------------------------------
 * `Scene.LayerNode` declares `adjustments` are "applied in order, BEFORE
 * `filters`" (and v1's normalizer always put blur last). Adjustments normally run
 * INLINE inside the compositing fragment shader (`layer.wgsl` / `blend.wgsl`),
 * which is free — but a filter is a NEIGHBOURHOOD operator that must run as its
 * own compute pass BEFORE compositing. Leaving the adjustment inline would
 * therefore execute `filter → adjust`, inverting the contract.
 *
 * So for the (rare) layers that carry BOTH, the composite path becomes:
 *   ① AdjustPrePass  — bake adjustments into a transient texture   ← this module
 *   ② FilterPass     — convolve that texture (compute)
 *   ③ Composite/Blend — with the group-1 IDENTITY adjust bind group,
 *                       so the adjustment is NOT applied a second time
 * Layers with NO filters skip ①/② entirely and keep the inline path bit-for-bit.
 *
 * ALPHA CONTRACT: input resident textures hold STRAIGHT alpha (CompositePass never
 * sets `LAYER_FLAG_PREMULTIPLIED_SOURCE`), adjustments are defined on straight RGB
 * and the output is written back STRAIGHT — so the texture this produces is
 * a drop-in replacement for the resident asset from every consumer's point of view.
 * No premultiply round-trip happens here; `FilterPass` owns that (it is the operator
 * that actually needs premultiplied accumulation).
 *
 * ⚠️ COLOUR SPACE: this pass DECODES sRGB→linear on sample (unless the
 * source is already linear) and writes LINEAR light into its rgba16float bake —
 * `apply_adjust_chain` takes and returns linear light, TRC-wrapping its own chain.
 * Consequently the bake is ALWAYS linear regardless of the input's encoding, which
 * is why `RenderGraph` tells the subsequent `FilterPass` `sourceIsLinear: true` and
 * the composite pass sets `LAYER_FLAG_SOURCE_LINEAR` for the filtered result.
 *
 * ⚠️ IDENTITY PATH SUBTLETY: when `adj.flags == 0` this pass is a pure COPY used by
 * filter-only layers. It must therefore still perform the decode (the bake's domain
 * contract is "always linear"), but it must NOT run the TRC round-trip that
 * `apply_adjust_chain` would otherwise apply — hence the two separate branches below.
 *
 * @module core/gpu/shaders/adjustPre
 */

import { ADJUST_WGSL } from './adjust';
import { SOURCENORMALIZE_WGSL } from './sourceNorm';
import { FILMIC_WHITE_DOMAIN } from '@opengpex/editor/core/engine/color/filmic';

/**
 * `AdjustPreUniforms` size in bytes: `uv_rect` vec4 (16) + `flags` vec4 (16)
 * + `adj_rect` vec4 (16) + `src_size` vec4 (16) + 'solid_color' vec4 (16) = 80.
 */
export const ADJUST_PRE_UNIFORM_BUFFER_SIZE = 80;

/** Number of 4-byte slots in `AdjustPreUniforms`. */
export const ADJUST_PRE_UNIFORM_FLOATS = ADJUST_PRE_UNIFORM_BUFFER_SIZE / 4;

/**
 * WGSL: a unit-quad vertex stage covering the whole render target plus a fragment
 * stage that samples the source at `uv_rect` and applies `apply_adjust_chain`.
 *
 * `ADJUST_WGSL` is prepended (not imported) because WGSL has no modules — the same
 * concatenation pattern `layer.wgsl` / `blend.wgsl` use, so all three share ONE
 * definition of `apply_adjust_chain` and can never drift. `SOURCENORMALIZE_WGSL`
 * follows it so this pass calls the SAME `normalize_source_components` the other two
 * consume (it needs `srgb_to_linear` / `gamut_to_working` / `tone_map_filmic` from
 * `COLORSPACE_WGSL`, which leads `ADJUST_WGSL`).
 */
export const ADJUST_PRE_WGSL = ADJUST_WGSL + SOURCENORMALIZE_WGSL + /* wgsl */ `
struct AdjustPreUniforms {
  // Source sub-rect to sample: (u0, v0, du, dv). Carries the bucket's maxU/maxV so
  // a pooled (power-of-two) source texture only contributes its VALID region.
  uv_rect : vec4<f32>,
  // x: 0 = source is sRGB-encoded (decode it), 1 = source is already linear light.
  // y: GAMUT_ID (0..7) — the source physical gamut to align to the working space
  //    (ProPhoto RGB) after the TRC decode; 0 = already working / direct (no-op).
  // z: RENDER_INTENT (0..2) — the out-of-box rendering intent tone-map
  //    (0 = SDR passthrough, 1 = Filmic, 2 = Filmic + RAW style preset). This
  //    bake is the FIRST sample of the raw asset, so it OWNS the tone-map; the
  //    downstream composite is then told the intent is already applied (it must
  //    never tone-map a second time).
  // w: FILMIC_WHITE_DOMAIN — the layer's per-file filmic knee domain (an f32 in
  //    [0.31, 0.95]; only read when z ≠ 0).
  // Occupies the padding slots the struct originally reserved, so the first
  // 32 bytes and every pre-existing offset are unchanged.
  flags   : vec4<f32>,
  // Adjustment-confinement mapping, in ASSET-PIXEL space: (cropX, cropY,
  // contentW, contentH). The confinement coverage texture is baked over the
  // layer's CONTENT rect while this pass samples the RAW asset (a cropped
  // fragment shares its source asset), so the coverage uv is re-mapped:
  // am_uv = (uv * src_size.xy - adj_rect.xy) / adj_rect.zw. An uncropped
  // layer passes (0, 0, assetW, assetH), which collapses to uv (identity).
  adj_rect : vec4<f32>,
  // (assetWidth, assetHeight, 0, solid_flag) — the source content size in asset
  // pixels, so the fragment can convert its normalized uv to asset pixels. slot z
  // is unused (0); slot w is the DECLARATIVE SOLID flag: when 1, the sampled texel
  // is DISCARDED and 'solid_color' (working-LINEAR straight alpha) is used instead
  // — the bound texture is the shared 1×1 white binding formality.
  src_size : vec4<f32>,
  // The declarative solid colour (working-gamut LINEAR straight-alpha RGBA).
  // Read only when src_size.w == 1; combined with flags.x=1 (linear) / flags.y=0
  // (working gamut) / flags.z=0 (SDR passthrough) the normalize below is an exact
  // pass-through of the declaration.
  solid_color : vec4<f32>,
};

@group(0) @binding(0) var<uniform> pre : AdjustPreUniforms;
@group(0) @binding(1) var pre_samp : sampler;
@group(0) @binding(2) var pre_tex  : texture_2d<f32>;
// The grade chain (uniform, LUT atlas, coverage array, 3D LUT) is group 1 —
// see adjust.ts.

struct PreVSOut {
  @builtin(position) clip_pos : vec4<f32>,
  @location(0) uv             : vec2<f32>,
};

struct PreVSIn {
  @location(0) pos : vec2<f32>,
  @location(1) uv  : vec2<f32>,
};

@vertex
fn vs_adjust_pre(in : PreVSIn) -> PreVSOut {
  var out : PreVSOut;
  // Unit quad (0..1) -> full-target NDC. Y flips so v=0 is the top row, matching
  // the texture orientation every other pass assumes.
  out.clip_pos = vec4<f32>(in.pos.x * 2.0 - 1.0, 1.0 - in.pos.y * 2.0, 0.0, 1.0);
  out.uv = pre.uv_rect.xy + in.uv * pre.uv_rect.zw;
  return out;
}

@fragment
fn fs_adjust_pre(in : PreVSOut) -> @location(0) vec4<f32> {
  var src = textureSample(pre_tex, pre_samp, in.uv);
  // ── Bitmap-extent gate ──
  // uv_rect is derived from visibleShape.rect and can legitimately extend past
  // the texture: a feathered-cut fragment pads its bounding outward so the soft
  // edge fades against real pixels, and its crop origin goes negative. The
  // sampler is clamp-to-edge, so those texels would smear the bitmap's edge
  // colour outward; there is no content beyond the bitmap — transparency, not
  // the edge texel, is what lives there. (Sample stays in uniform control flow;
  // the gate zeroes AFTER it.)
  let src_in_bitmap = !(in.uv.x < 0.0 || in.uv.y < 0.0 || in.uv.x > 1.0 || in.uv.y > 1.0);
  if (!src_in_bitmap) {
    src = vec4<f32>(0.0);
  }

  // ── Declarative solid fill ──
  // src_size.w == 1: the colour is the 'solid_color' uniform (working-LINEAR
  // straight alpha), NOT the texture sample — the shared 1×1 white texture bound
  // at pre_tex is a binding formality whose texel is discarded here (the bake's
  // uv_rect is the full [0,1] domain over a 1×1 target, so the gate above never
  // fires for it). The caller packs flags.x=1 / flags.y=0 / flags.z=0 alongside,
  // so the normalize below is an exact pass-through of the declaration.
  if (pre.src_size.w > 0.5) {
    src = pre.solid_color;
  }

  // Normalise the raw sample into WORKING-space
  // (Display-P3) linear light with its rendering intent applied — the SAME pipeline
  // layer.ts / blend.ts run, via the scalar-parameter entry point (this 32-byte
  // uniform cannot carry a packed u32 flags word). Input alpha is
  // STRAIGHT (CompositePass never premultiplies the bake source), so is_premult is
  // false and the intent's un-premultiply dance is a no-op. flags carry the fields as
  // exact integers in the f32 mantissa (0..7 / 0..3 exact; round discretises).
  // let, not const: the call is a runtime expression and WGSL rejects a
  // const initialised from one (the module then fails to compile).
  let normalized = normalize_source_components(
    src,
    pre.flags.x >= 0.5,          // is_linear (skip decode)
    false,                       // is_premult — bake source is always straight
    u32(round(pre.flags.y)),     // gamut_id
    u32(round(pre.flags.z)),     // render_intent
    pre.flags.w,                 // per-file filmic white domain
  );
  let linear_rgb = normalized.rgb;

  // Identity fast path: an empty chain makes this a pure (linear) copy for a
  // filter-only layer. Returning early SKIPS the stages' TRC round-trips,
  // preserving identity no-op through the bake.
  if (adj.stage_count == 0u) {
    return vec4<f32>(linear_rgb, src.a);
  }
  // Re-map the asset-space uv into the content rect the coverage array was
  // baked over (identity for uncropped layers); each stage then blends
  // original vs graded by its own coverage — alpha is never clipped.
  //
  // ⚠️ UV FRAMES — in.uv is PHYSICAL, the coverage math needs CONTENT:
  // in.uv spans the texture's allocated texels ([0..maxU] × [0..maxV], the
  // valid region of a pooled power-of-two allocation), while adj_rect /
  // src_size are in CONTENT (asset-pixel) space. Multiplying the physical uv
  // directly by the content size compresses the coordinate by maxU/maxV
  // (e.g. 1000×750 content on a 1024×1024 allocation lands the coverage mask
  // at ×0.977 / ×0.732), so the confinement rect renders offset and squashed.
  // Renormalize through uv_rect back to the unit quad (0..1 across the
  // CONTENT extent) FIRST, then scale by the content size. For an exact-size
  // source uv_rect = (0, 0, 1, 1) and this is exactly the old expression.
  // The epsilon guard keeps a degenerate (zero-extent) rect an identity rather
  // than a division by zero.
  let src_px = ((in.uv - pre.uv_rect.xy) / max(pre.uv_rect.zw, vec2<f32>(1e-6))) * pre.src_size.xy;
  let am_uv = (src_px - pre.adj_rect.xy) / max(pre.adj_rect.zw, vec2<f32>(1.0, 1.0));
  // Source is STRAIGHT alpha and the chain is defined on straight linear RGB,
  // so no un-premultiply is needed; alpha passes through untouched.
  return vec4<f32>(apply_adjust_chain(linear_rgb, am_uv), src.a);
}
`;

/**
 * Pack `AdjustPreUniforms`: the source UV sub-rect `(u0, v0, du, dv)` plus the
 * `sourceIsLinear` flag.
 *
 * For a pooled source the valid region is `[0, maxU] × [0, maxV]`, NOT the whole
 * allocated texture — passing the full 0..1 rect would sample never-written
 * bucket padding (which would show up as a squashed image sampling uninitialised VRAM).
 *
 * `sourceIsLinear` must be true only when the sampled texture genuinely holds
 * linear light (a linear source asset). It is passed explicitly rather than derived
 * from the texture format, because format does not imply colour domain.
 *
 * `gamutId` (0..4) is the source physical gamut to align to the working space
 * (ProPhoto RGB) after the TRC decode; 0 = already working / direct (no-op). It is
 * written to `flags.y` and read back as an exact integer in the shader.
 *
 * `intent` (0..1) is the out-of-box rendering intent tone-map: 0 = SDR passthrough,
 * 1 = Filmic. Written to `flags.z`. The bake OWNS the
 * tone-map (it is the raw asset's first sample), so the downstream composite is
 * later told the intent is already applied (never tone-map twice).
 *
 * `whiteDomain` is the layer's per-file filmic knee domain
 * (ColorIdentity.rawWhiteDomain), written to `flags.w` and consumed only when
 * `intent` ≠ 0.
 *
 * `adjRect` is the adjustment-confinement mapping in asset pixels
 * `(cropX, cropY, contentW, contentH)` — see `AdjustPreUniforms.adj_rect`.
 * `srcSize` is `(assetWidth, assetHeight)`; both default to the identity
 * mapping for uncropped layers when the caller omits them.
 */
export function packAdjustPreUniform(
  maxU: number,
  maxV: number,
  sourceIsLinear = false,
  gamutId = 0,
  intent = 0,
  whiteDomain: number = FILMIC_WHITE_DOMAIN,
  adjRect?: { cropX: number; cropY: number; contentW: number; contentH: number },
  srcSize?: { width: number; height: number },
  /**
   * DECLARATIVE SOLID colour (working-LINEAR straight-alpha RGBA). When
   * present, `src_size.w` packs the solid flag and 'solid_color' carries the
   * value; the fragment shader then replaces the texture sample with it. The
   * caller must pair this with `sourceIsLinear = true`, `gamutId = 0` and
   * `intent = 0` so the normalize step passes the declaration through.
   */
  solidColor?: readonly [number, number, number, number],
): Float32Array {
  const out = new Float32Array(ADJUST_PRE_UNIFORM_FLOATS);
  out[0] = 0;
  out[1] = 0;
  out[2] = maxU;
  out[3] = maxV;
  out[4] = sourceIsLinear ? 1 : 0;
  out[5] = gamutId;
  out[6] = intent;
  out[7] = whiteDomain;
  // Adjustment-confinement mapping — defaults to the identity (content == asset).
  const w = srcSize?.width ?? 0;
  const h = srcSize?.height ?? 0;
  out[8] = adjRect?.cropX ?? 0;
  out[9] = adjRect?.cropY ?? 0;
  out[10] = adjRect?.contentW ?? w;
  out[11] = adjRect?.contentH ?? h;
  out[12] = w;
  out[13] = h;
  out[14] = 0;
  // src_size.w: the DECLARATIVE SOLID flag (0 = sample the texture as usual).
  out[15] = solidColor ? 1 : 0;
  if (solidColor) {
    out[16] = solidColor[0];
    out[17] = solidColor[1];
    out[18] = solidColor[2];
    out[19] = solidColor[3];
  } else {
    out[16] = 0;
    out[17] = 0;
    out[18] = 0;
    out[19] = 0;
  }
  return out;
}

/**
 * TS mirror of the fragment stage's coverage-space mapping — the two WGSL lines
 * that turn the interpolated vertex uv into the coverage-array sample uv — so
 * the shader-side frame algebra can be pinned by pure-Node tests (the same
 * mirror + source-string lock-step pattern the masked-filter compose golden
 * suite uses; there is no executable-WGSL harness for this pass):
 *
 *   let src_px = ((in.uv - pre.uv_rect.xy) / max(pre.uv_rect.zw, vec2<f32>(1e-6))) * pre.src_size.xy;
 *   let am_uv  = (src_px - pre.adj_rect.xy) / max(pre.adj_rect.zw, vec2<f32>(1.0, 1.0));
 *
 * ⚠️ TEST-ONLY mirror (no production consumers — its caller is
 * `adjustPre.test.ts`; same pattern as `evaluateMaskedFilterTexel` in
 * maskedFilterCompose.ts). Do not delete as "dead export": the mirror IS the
 * unit-test seam for shader frame algebra this repo has no executable-WGSL
 * harness for, and the source-string lock-step test above pins it to the
 * WGSL.
 *
 * ⚠️ UV FRAMES: `physicalU`/`physicalV` are the interpolated vertex uv —
 * PHYSICAL texture coordinates spanning the source's valid region
 * ([0..maxU] × [0..maxV]; `uv_rect` packs (0, 0, maxU, maxV)). The coverage
 * array is baked over the layer's CONTENT rect, so the physical uv must be
 * renormalized back to the unit quad THROUGH `uv_rect` before any content-space
 * math: a power-of-two allocated source (allocated > content) would otherwise
 * compress the mapping by maxU/maxV and push the confinement mask off its
 * pixels. The epsilon floor on the rect extent keeps a degenerate (zero-extent)
 * rect an identity instead of a division by zero; the `adj_rect` extent keeps
 * the shader's 1.0 floor (that rect is never empty in practice, and the
 * coverage lookup coordinate is meant to land in the bounded [0,1] LUT frame).
 * `adjRect` defaults mirror `packAdjustPreUniform`: an uncropped layer collapses
 * to the identity mapping over the full source.
 */
export function adjustPreCoverageUv(
  physicalU: number,
  physicalV: number,
  uvRect: { u0: number; v0: number; du: number; dv: number },
  srcSize: { width: number; height: number },
  adjRect?: { cropX: number; cropY: number; contentW: number; contentH: number },
): { srcPxX: number; srcPxY: number; amU: number; amV: number } {
  const srcPxX = ((physicalU - uvRect.u0) / Math.max(uvRect.du, 1e-6)) * srcSize.width;
  const srcPxY = ((physicalV - uvRect.v0) / Math.max(uvRect.dv, 1e-6)) * srcSize.height;
  const cropX = adjRect?.cropX ?? 0;
  const cropY = adjRect?.cropY ?? 0;
  const contentW = adjRect?.contentW ?? srcSize.width;
  const contentH = adjRect?.contentH ?? srcSize.height;
  const amU = (srcPxX - cropX) / Math.max(contentW, 1.0);
  const amV = (srcPxY - cropY) / Math.max(contentH, 1.0);
  return { srcPxX, srcPxY, amU, amV };
}
