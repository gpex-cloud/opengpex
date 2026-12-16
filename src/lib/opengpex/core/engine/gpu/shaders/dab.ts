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
 * dab.ts — Embedded WGSL for the texture-stamp (dab) vector render strategy
 * (vector spine, Layer B — the DabBrushRenderer strategy, texture brush).
 *
 * ONE RENDER MODULE, INSTANCED QUADS: the CPU sampler packs the stamp stream
 * into an instance buffer (position, rotation, half-size, alpha per stamp);
 * the vertex stage expands six quad corners per instance, squashes the local y
 * axis by the tip roundness (calligraphic flat stamps), rotates by the stamp
 * angle, and maps into NDC. The fragment samples the tip's grayscale ALPHA
 * (rgb of the tip texture is pinned white and unused) as coverage and emits
 * STRAIGHT-alpha working-gamut linear colour.
 *
 * Per-stamp rotation (including the tangent-follow composition) is decided by
 * the CPU sampler and baked into the instance stream, so the shader carries no
 * follow flag — the same stamps feed the CPU bitmap bake, keeping preview and
 * committed pixels on one geometry contract.
 *
 * BLEND CONTRACT: straight source-over (src-alpha / one-minus-src-alpha).
 * Unlike the vector capsule's MAX-union, overlapping grayscale stamps MUST
 * accumulate ink — a texture brush's look IS the buildup of semi-transparent
 * stamp overlaps, which no associative MAX semantics can express. The
 * downstream transient still holds STRAIGHT alpha (the caller clears it first),
 * so drawLayer treats a dab transient exactly like any raster source.
 *
 * TWO TIP MODES: `analytic` in the uniform block picks per fragment. The
 * bitmap path samples the bound grayscale tip texture; the analytic path
 * evaluates a hardness-feathered AA (or binary) circle from the unsquashed
 * quad corner — the same edge model as the vector capsule's fs_paint, so a
 * soft round dab tip and a soft round vector stroke share one look. The
 * analytic mode still binds a 1x1 white dummy tip (the pipeline layout
 * requires the group; the fragment never reads it).
 *
 * WET EDGES (retired here): the former per-stamp derivative-gain modulation
 * inside `fs_dab` was retired — on real hardware the screen-space derivative
 * was polluted by grain high frequencies, clamped away under dense overlap,
 * and vanished on fully soft tips. The wet-edges look now lives in a
 * STROKE-LEVEL compute post pass over the accumulated transient (whole-stroke
 * rim vs interior, overlap-independent, hardness-independent): see
 * `shaders/dabWet.ts` and the dab renderer's `encodePostPass`. The flag lane
 * returned to tail padding and the fragment emits plain coverage — wet off
 * and on both take this exact fragment path.
 *
 * TEXTURE COMBINE: when the uniform `texture_enabled` flag is set, the
 * coverage is multiplied by `mix(1 - depth, 1, pattern)` — a fixed builtin
 * grayscale pattern tile (brightness in alpha) sampled with repeat addressing
 * at `100 / scale` tiles across the stamp, phase-shifted per stamp by a hash
 * of the instance index. The carve is the LAST per-stamp op (a material
 * property punched into the shaped stamp), before the confinement multiply;
 * the stroke-level wet-edges modulation runs AFTER this whole fragment path
 * (see `shaders/dabWet.ts`). Flag off leaves the output byte-identical to the
 * plain pipeline.
 *
 * NOISE DISSOLVE: when the uniform `noise_enabled` flag is set, every pixel
 * draws two deterministic white-noise lanes hashed from the STROKE salt (the
 * trajectory seed, uniform `noise_seed` — one value for the whole stroke)
 * plus the pixel's quantized target-space coordinates (pixel-level frequency
 * — 1 cycle/px, the classic salt-and-pepper grain). The salt is deliberately
 * STROKE-level, not per-stamp: dense spacing stacks five-plus stamps over an
 * interior pixel, and a per-stamp salt would let each stamp disagree about
 * which pixels dissolve — the overlaps average the speckle back down to a
 * flat density drop. With one shared salt every stamp evaluates the same
 * dissolve decision for the same canvas pixel, so the speckle REINFORCES
 * under overlap and reads at its nominal amount (fixed paper-grain
 * behavior; a new stroke rolls a new seed and a new grain). Pixels whose
 * threshold lane falls below `noise_amount` "dissolve": their coverage
 * multiplies by the residual-depth lane, so the holes punch partway instead
 * of vanishing and their depths scatter randomly (higher amount = more
 * dissolved pixels; n2 keeps the hole depths uneven). The multiply sits
 * AFTER the texture carve and BEFORE the confinement multiply — the last op
 * of the per-stamp modulation chain; the stroke-level wet-edges post pass
 * naturally runs after it, over an accumulation that already contains the
 * noise. Flag off (and amount 0, where the threshold `n < 0` never fires)
 * leaves the output byte-identical to the plain pipeline.
 *
 * COLOR DYNAMICS: when the uniform `color_dynamics.x` flag is set, EVERY
 * stamp of the stroke re-tints the brush colour by one deterministic random
 * triplet (the reference product's Color Dynamics behavior): the vertex
 * stage hashes the stamp's instance index through three independent xor
 * lanes and maps each lane to [-1, 1), and the fragment converts
 * `u.color.rgb` to HSV, jitters hue circularly (fract of hue + jitter),
 * saturation additively (clamped to 0..1) and brightness multiplicatively
 * (values above 1 ride the float pipeline and clamp only at the downstream
 * encode). The HSV model is defined over the WORKING-GAMUT LINEAR RGB basis
 * — basis-relative by construction, no sRGB roundtrip, wide-gamut safe.
 * The gate wraps ONLY the colour conversion + jitter block: off strokes
 * pass `u.color` through byte-identical to the plain pipeline (no identity
 * roundtrip), and the block sits AFTER the noise dissolve and BEFORE the
 * confinement multiply — the last op of the per-stamp modulation chain.
 *
 * @module core/gpu/shaders/dab
 */

/**
 * Paint uniform block size in bytes (96 = struct size rounded to 16):
 * color vec4 (16) + target_size vec2 (8) + tip_roundness f32 (4) + the three
 * analytic tip lanes (analytic flag, hardness, AA flag — 12 bytes) + the
 * noise-dissolve lanes riding the two former wet-era pads (enabled flag,
 * amount — 8 bytes) + the texture-combine lanes (enabled flag, depth, scale —
 * 12 bytes) + the noise seed (4) + the noise canvas origin vec2 (8) + the
 * tail pad pair (8) + the color-dynamics vec4 (enable flag + the hue/sat/bri
 * jitter amounts — 16 bytes) to the 16-byte uniform alignment.
 */
export const DAB_UNIFORM_BUFFER_SIZE = 96;

/** Float32 lanes per packed instance: x, y, cos, sin, halfSize, alpha. */
export const DAB_INSTANCE_FLOATS = 6;

/** Bytes per packed instance (DAB_INSTANCE_FLOATS x 4). */
export const DAB_INSTANCE_STRIDE = DAB_INSTANCE_FLOATS * 4;

export const DAB_PAINT_WGSL = /* wgsl */ `
struct DabUniforms {
  // offset 0 (16 bytes) — brush colour, working-gamut linear, STRAIGHT alpha.
  color        : vec4<f32>,
  // offset 16 (8 bytes) — bounding size (logical px) the instance positions
  // map into NDC by (same channel semantics as the stroke paint uniform).
  target_size  : vec2<f32>,
  // offset 24 (4 bytes) — tip minor-to-major axis ratio (1 = circle). The
  // vertex stage squashes the local y axis BY the roundness (minor = r·major,
  // the same flat-tip semantics as the vector stroke's fs_paint and the eraser
  // CPU stamp), and the fragment samples the FULL tip uv across the squashed
  // quad — so the tip bitmap maps onto the ellipse without any per-instance
  // squash lane. The analytic branch reads the same squash through the
  // unsquashed corner: length(corner) is a unit circle in quad space, and the
  // vertex-stage y squash turns the stamped footprint into the same ellipse.
  tip_roundness : f32,
  // offset 28 (4 bytes) — ANALYTIC tip flag: 0 = bitmap tip texture path
  // (sample tip_tex), 1 = analytic soft-round tip (circular coverage from the
  // quad corner; the bound 1x1 dummy tip is never read).
  analytic     : f32,
  // offset 32 (4 bytes) — analytic soft-edge fraction 0..1 (1 = hard edge):
  // the fraction of the radius held fully opaque before the falloff begins.
  // Mirrors the vector stroke's fs_paint hardness lane so both engines' soft
  // circles share one edge model.
  tip_hardness : f32,
  // offset 36 (4 bytes) — analytic edge anti-aliasing flag: 1 = smoothstep AA
  // band on the coverage edge (fwidth-derived), 0 = binary step (pixel-pencil
  // convention).
  anti_aliased : f32,
  // offset 40 (4 bytes) — NOISE DISSOLVE flag: 1 = pixels whose threshold
  // hash lane falls below noise_amount multiply their coverage by the
  // residual-depth hash lane (the salt-and-pepper dissolve); 0 = the fragment
  // never runs the noise block and the output is byte-identical to the plain
  // pipeline. The slot is the former wet-edges flag pad — the per-stamp
  // fwidth modulation it gated was replaced by the stroke-level compute post
  // pass (shaders/dabWet.ts), so the pad was free to host the noise lanes
  // without moving the texture lanes below (the block stays 64 B).
  noise_enabled : f32,
  // offset 44 (4 bytes) — noise dissolve amount 0..1: the fraction of pixels
  // below the per-pixel threshold hash that dissolve (coverage × residual
  // depth). Clamped in the shader; amount 0 keeps the multiply at the exact
  // identity (n ≥ 0 always, so the threshold comparison never fires) even
  // when the flag is on.
  noise_amount : f32,
  // offset 48 (4 bytes) — TEXTURE COMBINE flag: 1 = multiply the stamp
  // coverage by mix(1 - texture_depth, 1, pattern) sampled from group 3;
  // 0 = pass through untouched (byte-identical to the pre-texture output).
  texture_enabled : f32,
  // offset 52 (4 bytes) — pattern depth 0..1: how far the pattern's darkest
  // texel carves the coverage (tex 0 multiplies by 1 - depth; tex 1 never
  // reduces). depth 0 is the multiply identity.
  texture_depth : f32,
  // offset 56 (4 bytes) — pattern repeat scale in percent (10..400): the
  // stamp's corner uv is multiplied by 100/scale before sampling, so 100 =
  // one full tile across the stamp, 200 = a 2x2 tiling, 50 = one tile across
  // two stamps. Clamped in the shader against a 10 floor.
  texture_scale : f32,
  // offset 60 (4 bytes) — NOISE salt: the stroke's trajectory seed (a small
  // integer, exactly representable in f32). One value per STROKE — see the
  // module-level NOISE DISSOLVE note for why the salt must not vary per
  // stamp under dense overlap.
  noise_seed : f32,
  // offset 64 (8 bytes) — NOISE origin: the transient's box origin in canvas
  // coordinates. The dissolve hashes the quantized CANVAS pixel
  // (floor of world plus origin) so the grain is canvas-anchored and the
  // preview (canvas-sized transient, origin 0,0) and the bake (stroke-box
  // transient, origin = the box offset) hash the SAME canvas pixels —
  // without the origin the committed stroke would roll a different grain
  // than its preview. Grows the struct to 80 bytes.
  noise_origin : vec2<f32>,
  // offsets 72..79 — tail padding between the noise origin and the
  // color-dynamics vec4 (which needs a 16-byte aligned offset).
  pad_g : f32,
  pad_h : f32,
  // offset 80 (16 bytes) — COLOR DYNAMICS lanes (per-stamp colour jitter, the
  // reference product's Color Dynamics): x = enable flag (1 = every stamp
  // re-tints u.color by its hashed random triplet; 0 = the fragment skips the
  // whole block and the colour passes through byte-identical), y/z/w = the
  // hue / saturation / brightness jitter amounts 0..1. Amount 0 on a lane
  // keeps that lane at the exact identity even with the flag on. The vec4
  // rides after the pad pair because WGSL aligns it to 16 bytes — the block
  // grows to 96 B for it, matching DAB_UNIFORM_BUFFER_SIZE.
  color_dynamics : vec4<f32>,
};

@group(0) @binding(0) var<uniform> u : DabUniforms;

// Group 1 — the tip grayscale bitmap (rgb white, density in alpha). Always
// bound: the renderer owns the per-tip texture and its linear sampler.
@group(1) @binding(0) var tip_tex : texture_2d<f32>;
@group(1) @binding(1) var tip_smp : sampler;

// Group 2 — frozen selection-confinement coverage (selection multiply), same
// bind-group shape as the stroke paint shader's group 1. ALWAYS bound: an
// unconstrained stroke binds a 1x1 all-white dummy so the multiply is a no-op.
// Coverage lives in the alpha lane of an rgba8unorm bake sized to the target
// extent, sampled 1:1 via normalized target-space uv (the same uv contract as
// the stroke shader samples in.p / target_size).
@group(2) @binding(0) var conf_tex : texture_2d<f32>;
@group(2) @binding(1) var conf_smp : sampler;

// Group 3 — the fixed builtin pattern tile (rgb white, brightness in alpha,
// seamlessly repeatable). ALWAYS bound: texture-off strokes and strokes whose
// pattern bitmap has not decoded yet bind a 1x1 all-white dummy — with the
// flag gate off the sample never executes, and a degraded sample of white is
// the multiply identity (coverage passes through untouched). The sampler is
// the pattern cache's REPEAT-addressed linear sampler (owned renderer-side,
// distinct from the clamp-addressed tip sampler).
@group(3) @binding(0) var pattern_tex : texture_2d<f32>;
@group(3) @binding(1) var pattern_smp : sampler;

// Deterministic per-stamp pattern phase: a PCG-style u32 mix (multiply-xorshift
// family, integer arithmetic only, so the result is bit-identical on every
// device and driver). Seeded by the stamp's instance index — the stamp stream
// is append-only and instance_index is stable for a given stamp across the
// live preview, the pointerup bake and full re-stamps (every replay starts
// from stream index 0), so one stamp always samples the pattern at the SAME
// phase while overlapping stamps decorrelate: their weave phases differ, the
// overlaps average instead of compounding into a coherent moiré.
fn hashU32(seed : u32) -> u32 {
  var x = seed * 747796405u + 2891336453u;
  x = ((x >> ((x >> 28u) + 4u)) ^ x) * 277803737u;
  return (x >> 22u) ^ x;
}

// SALT LANE TABLE — every u32 xor constant this module mixes into hashU32
// seeds, one lane per independent randomization so two features never share
// correlated hash streams:
//   0x68bc21eb — per-stamp texture phase, lane 2 (in.ii)
//   0x9e3779b9 — noise residual-depth lane (the pixel seed)
//   0x85ebca6b — noise salt derivation lane (referenced by the fs_dab note)
//   0xc2b2ae35 — color dynamics hue jitter lane (in.ii)
//   0x27d4eb2f — color dynamics saturation jitter lane (in.ii)
//   0x165667b1 — color dynamics brightness jitter lane (in.ii)
// Any future hashed lane must pick a constant NOT in this table (and extend
// it), or two randomizations correlate and both reads drift.

// HSV conversion over the WORKING-GAMUT LINEAR RGB basis: HSV is defined
// relative to whichever RGB basis its triple lives in, so these standard
// formulas evaluate directly on working-gamut linear components —
// basis-relative by construction, no sRGB roundtrip, wide-gamut safe (v can
// exceed 1 for out-of-gamut brightness and the float pipeline carries it).
fn linearRgbToHsv(rgb : vec3<f32>) -> vec3<f32> {
  let maxc = max(rgb.r, max(rgb.g, rgb.b));
  let minc = min(rgb.r, min(rgb.g, rgb.b));
  let d = maxc - minc;
  let v = maxc;
  // s = d / max when there is a chroma difference; pure black stays s = 0.
  let s = select(0.0, d / maxc, maxc > 0.0);
  // Hue as a [0,1) fraction of the full circle; fract() wraps the negative
  // sector (r < g) back into range. Zero-chroma (grey) hues to 0 — rotating
  // a grey's hue is the identity, which is harmless.
  var h = 0.0;
  if (d > 0.0) {
    let inv = 1.0 / d;
    let seg = select(
      select((rgb.r - rgb.g) * inv + 4.0, (rgb.b - rgb.r) * inv + 2.0, maxc == rgb.g),
      (rgb.g - rgb.b) * inv,
      maxc == rgb.r,
    );
    h = fract(seg / 6.0);
  }
  return vec3<f32>(h, s, v);
}

fn hsvToLinearRgb(hsv : vec3<f32>) -> vec3<f32> {
  let h = fract(hsv.x) * 6.0;
  let i = u32(h); // 0..5 — h is already wrapped below 1
  let f = h - floor(h);
  let v = hsv.z;
  let s = hsv.y;
  let p = v * (1.0 - s);
  let q = v * (1.0 - f * s);
  let t = v * (1.0 - (1.0 - f) * s);
  // Sector 0 = (v, t, p); i == 6 (h exactly 1 after the wrap) also lands in
  // the default branch, where f == 0 makes t == p — the sector-5/0 boundary
  // value, so the wrap stays continuous.
  var rgb = vec3<f32>(v, t, p);
  if (i == 1u) { rgb = vec3<f32>(q, v, p); }
  if (i == 2u) { rgb = vec3<f32>(p, v, t); }
  if (i == 3u) { rgb = vec3<f32>(p, q, v); }
  if (i == 4u) { rgb = vec3<f32>(t, p, v); }
  if (i == 5u) { rgb = vec3<f32>(v, p, q); }
  return rgb;
}

// Instance stream: pos (layer-local px), rot (unit cos/sin), params
// (halfSize px, straight-alpha ink multiplier).
struct VSInput {
  @location(0) pos    : vec2<f32>,
  @location(1) rot    : vec2<f32>,
  @location(2) params : vec2<f32>,
  @builtin(vertex_index) vi : u32,
  @builtin(instance_index) ii : u32,
}

// VSOut carries the unit quad corner ([-1 1]^2; the fragment reconstructs the
// tip uv from it), the per-stamp straight-alpha ink multiplier, the
// stamp-space world position (target-space logical px — the normalized
// world/target_size uv is what the confinement coverage samples 1:1, NOT the
// per-instance quad corner: each stamp is a rotated sub-quad of the target,
// so the quad-local corner cannot address the target-space coverage texture),
// the per-stamp pattern phase (the hashed [0,1)^2 offset the fragment adds to
// its pattern uv), the per-stamp noise salt (an integer hash lane the
// fragment mixes with the pixel coordinates — flat-interpolated so every
// fragment of the stamp reads the identical u32 without f32 rounding), and
// the per-stamp color-dynamics jitter triplet ([-1,1)^3 — flat-interpolated
// so the WHOLE stamp re-tints by one random offset, the per-dab semantics).
struct VSOut {
  @builtin(position) clip_pos : vec4<f32>,
  @location(0) corner : vec2<f32>,
  @location(1) alpha  : f32,
  @location(2) world  : vec2<f32>,
  @location(3) tex_phase : vec2<f32>,
  @location(4) @interpolate(flat) noise_salt : u32,
  @location(5) @interpolate(flat) cd_jitter : vec3<f32>,
}

// Six corners, two triangles, winding irrelevant (cullMode none).
fn quadCorner(vi : u32) -> vec2<f32> {
  var c = vec2<f32>(-1.0, -1.0);
  if (vi == 1u) { c = vec2<f32>(1.0, -1.0); }
  if (vi == 2u) { c = vec2<f32>(1.0, 1.0); }
  if (vi == 3u) { c = vec2<f32>(-1.0, -1.0); }
  if (vi == 4u) { c = vec2<f32>(1.0, 1.0); }
  if (vi == 5u) { c = vec2<f32>(-1.0, 1.0); }
  return c;
}

@vertex
fn vs_dab(in : VSInput) -> VSOut {
  var out : VSOut;
  let corner = quadCorner(in.vi);
  // Squash the minor (local y) axis BY the roundness — the stamp footprint is
  // size × (size·r), major along local x, matching the vector stroke's
  // fs_paint ellipse and the eraser CPU stamp. Rotate by the stamp angle
  // (cos, sin); scale to the stamp half-size; translate to the stamp position.
  let minor = max(u.tip_roundness, 0.05);
  let local = vec2<f32>(corner.x, corner.y * minor) * in.params.x;
  let world = in.pos + vec2<f32>(
    local.x * in.rot.x - local.y * in.rot.y,
    local.x * in.rot.y + local.y * in.rot.x,
  );
  let norm = world / max(u.target_size, vec2<f32>(1.0, 1.0));
  out.clip_pos = vec4<f32>(norm.x * 2.0 - 1.0, 1.0 - norm.y * 2.0, 0.0, 1.0);
  out.corner = corner;
  out.alpha = in.params.y;
  out.world = world;
  // Per-stamp pattern phase: two independent hash lanes give the [0,1)^2
  // offset (u32 / 2^32 is exactly representable and < 1).
  let h0 = hashU32(in.ii);
  let h1 = hashU32(in.ii ^ 0x68bc21ebu);
  out.tex_phase = vec2<f32>(
    f32(h0) * (1.0 / 4294967296.0),
    f32(h1) * (1.0 / 4294967296.0),
  );
  // Stroke-level noise salt: the SAME PCG mixer seeded from the uniform
  // trajectory seed — ONE value for the whole stroke, so every stamp agrees
  // on the canvas-anchored dissolve decision and the speckle reinforces
  // under dense overlap (see the module-level NOISE DISSOLVE note). The
  // seed integer is exact in f32, so u32() is lossless for any realistic
  // stroke count. Flat u32 varying — the raw 32-bit hash travels without
  // any f32 rounding.
  out.noise_salt = hashU32(u32(u.noise_seed));
  // Per-stamp color-dynamics jitter: three independent hash lanes (the salt
  // lane table's 0xc2b2ae35 / 0x27d4eb2f / 0x165667b1 — deliberately distinct
  // from the texture phase and noise lanes) mapped to [-1, 1) through
  // u32 / 2^31 - 1. ONE triplet per stamp: the fragment re-tints the whole
  // stamp's colour by this offset (the per-dab semantics — hue/sat/bri vary
  // from stamp to stamp, never within one stamp).
  let cd_h = hashU32(in.ii ^ 0xc2b2ae35u);
  let cd_s = hashU32(in.ii ^ 0x27d4eb2fu);
  let cd_v = hashU32(in.ii ^ 0x165667b1u);
  out.cd_jitter = vec3<f32>(
    f32(cd_h) * (1.0 / 2147483648.0) - 1.0,
    f32(cd_s) * (1.0 / 2147483648.0) - 1.0,
    f32(cd_v) * (1.0 / 2147483648.0) - 1.0,
  );
  return out;
}

@fragment
fn fs_dab(in : VSOut) -> @location(0) vec4<f32> {
  // Tip coverage, two modes:
  //
  // BITMAP (analytic == 0): full tip uv across the squashed quad — the vertex
  // already squeezed local y by the roundness, so the unit corner maps
  // linearly onto the [0,1]^2 tip; coverage IS the tip density (rgb white,
  // unused).
  //
  // ANALYTIC (analytic == 1): a soft-round circle evaluated from the
  // UNSQUASHED quad corner — r = length(corner) is 0 at the stamp centre and
  // 1 on the circumscribed edge, and the vertex-stage minor-axis squash
  // projects that circle onto the roundness ellipse exactly like the texture
  // path's uv mapping. The edge model MIRRORS the vector capsule's fs_paint:
  // hardness is the radius fraction held fully opaque, coverage falls off
  // with 1 - smoothstep(inner, 1, r), and AA derives the band width from
  // fwidth so the edge stays smooth at any zoom / export scale. AA off gives
  // a binary step on the geometry edge (pixel-pencil convention).
  let r = length(in.corner);
  let aa = max(fwidth(r), 1e-5);
  let tipUV = in.corner * 0.5 + vec2<f32>(0.5, 0.5);
  var tip : f32;
  if (u.analytic > 0.5) {
    if (u.anti_aliased > 0.5) {
      let inner = clamp(u.tip_hardness, 0.0, 1.0 - aa);
      tip = 1.0 - smoothstep(inner, 1.0, r);
    } else {
      tip = select(0.0, 1.0, r <= 1.0);
    }
  } else {
    tip = textureSampleLevel(tip_tex, tip_smp, tipUV, 0.0).a;
  }
  // TEXTURE COMBINE — the pattern carves the stamp coverage (after the tip
  // shape, before confinement): coverage is a stroke-shape property (the tip
  // rim), while the pattern is a material property punched into the shaped
  // stamp. The wet-edges modulation that used to sit between the two moved to
  // the stroke-level compute post pass (shaders/dabWet.ts), which runs on the
  // accumulated transient AFTER this whole fragment path — the noise dissolve
  // below is the one per-stamp op after the carve, and the wet rim lands on
  // the finished stroke. The multiply factor mixes the depth floor (1 - depth, applied
  // where the pattern is darkest) up to the identity at the pattern's
  // brightest texels, so depth 0 is the exact byte-identity baseline. The
  // repeat-scaled uv derives from the SAME corner→uv map the tip samples
  // (tipUV), re-used across the stamp; the per-stamp hashed phase shifts the
  // whole stamp's tile lattice so overlapping stamps decorrelate.
  // textureSampleLevel at level 0 (no implicit derivatives — legal inside a
  // uniform branch, same rule as the tip sample above); the branch wraps ONLY
  // the multiply.
  if (u.texture_enabled > 0.5) {
    let tex = textureSampleLevel(pattern_tex, pattern_smp, tipUV * (100.0 / max(u.texture_scale, 10.0)) + in.tex_phase, 0.0).a;
    tip = tip * mix(1.0 - clamp(u.texture_depth, 0.0, 1.0), 1.0, tex);
  }
  // NOISE DISSOLVE — the last op of the per-stamp modulation chain (after the
  // texture carve, before the confinement multiply): a pixel-level
  // salt-and-pepper dissolve of the stamp coverage. Two deterministic white
  // noise lanes derive from the per-stamp flat salt (the instance_index hash
  // through the 0x85ebca6b xor lane — deliberately a DIFFERENT lane than the
  // texture phase's 0x68bc21eb, so the two per-stamp randomizations never
  // correlate) mixed with the pixel's quantized target-space coordinates.
  //
  // PIXEL-LEVEL FREQUENCY AND QUANTIZATION STABILITY: pixel centers sit at
  // half-integer coordinates, half a texel away from the integer lattice, and
  // the interpolated in.world deviates from its exact value by far less than
  // that half-texel margin — so floor() cannot flip for any realistically
  // achievable interpolation error. f32 also represents integers exactly up
  // to 2^24, far beyond any canvas extent, so the quantization stays stable
  // on large documents; the max(...,0) guard keeps the f32→u32 cast in
  // domain even for a degenerate instance that would interpolate negative.
  //
  // The threshold lane n gates the dissolve (n < amount → the pixel
  // dissolves; higher amount = more dissolved pixels) and the residual-depth
  // lane n2 scales the dissolved coverage — holes punch PARTWAY with random
  // depths instead of vanishing. amount 0 keeps the multiply at the exact
  // identity (n ≥ 0 always, so the threshold comparison never fires), making
  // enabled+0 the byte-identity baseline. The gate wraps ONLY the dissolve
  // multiply.
  if (u.noise_enabled > 0.5) {
    // Canvas-anchored pixel: in.world is box-transient-local (canvas px on
    // the preview, box-local px in the bake), so the box origin rides the
    // uniform and BOTH paths hash the same canvas pixel — the committed
    // stroke keeps exactly the grain its preview rolled.
    let px = vec2<u32>(max(floor(in.world + u.noise_origin), vec2<f32>(0.0, 0.0)));
    let seed = in.noise_salt ^ (px.x * 1973u) ^ (px.y * 9277u);
    let n = f32(hashU32(seed)) * (1.0 / 4294967296.0);
    let n2 = f32(hashU32(seed ^ 0x9e3779b9u)) * (1.0 / 4294967296.0);
    tip = tip * select(1.0, n2, n < clamp(u.noise_amount, 0.0, 1.0));
  }
  // COLOR DYNAMICS — the true last op of the per-stamp modulation chain
  // (after the noise dissolve, before the confinement multiply): the whole
  // stamp re-tints by its vertex-derived random triplet. Hue rotates on the
  // circle (fract wraps; amount 1 reaches a full turn), saturation shifts
  // additively inside 0..1, brightness scales multiplicatively and may push
  // past 1 — the float pipeline carries the over-bright value and the
  // downstream encode clamps it. The conversion pairs work on the
  // working-gamut linear triple (see the helper notes above the functions);
  // the gate wraps ONLY this colour block, so off strokes pass u.color
  // through byte-identical to the plain pipeline — no identity roundtrip.
  var ink_rgb = u.color.rgb;
  if (u.color_dynamics.x > 0.5) {
    let hsv = linearRgbToHsv(u.color.rgb);
    let hue = fract(hsv.x + in.cd_jitter.x * clamp(u.color_dynamics.y, 0.0, 1.0));
    let sat = clamp(hsv.y + in.cd_jitter.y * clamp(u.color_dynamics.z, 0.0, 1.0), 0.0, 1.0);
    let bri = max(hsv.z * (1.0 + in.cd_jitter.z * clamp(u.color_dynamics.w, 0.0, 1.0)), 0.0);
    ink_rgb = hsvToLinearRgb(vec3<f32>(hue, sat, bri));
  }
  // Selection confinement: the fragment's normalized target-space position
  // samples the frozen selection coverage (same contract as the stroke paint
  // shader's in.p / target_size sample). Multiplied into the stamp coverage
  // BEFORE the source-over accumulation, so confined stamps fade per the
  // selection edge and everything outside it contributes exactly nothing.
  let conf = textureSampleLevel(conf_tex, conf_smp, in.world / max(u.target_size, vec2<f32>(1.0, 1.0)), 0.0).a;
  // Two accumulation contracts, selected by the color-dynamics gate:
  //
  // - STRAIGHT (color dynamics OFF): ink_rgb passes through VERBATIM and only
  //   alpha accumulates source-over — exact and cheapest, because every stamp
  //   of the stroke shares one color so there is nothing for the blend to
  //   mix. This is also how a low per-stamp flow rebuilds full ink.
  // - PREMULTIPLIED (color dynamics ON): stamps carry per-stamp tints, so the
  //   blend must mix RGB by coverage — ink_rgb is premultiplied by the final
  //   alpha and the pipeline blends color one / one-minus-src-alpha. The
  //   transient then holds premultiplied RGB, and the stroke-level post pass
  //   un-premultiplies it back to the straight-alpha contract (see
  //   DabBrushRenderer.encodePostPass / offscreenDabBake).
  let out_alpha = u.color.a * tip * in.alpha * conf;
  let out_rgb = select(ink_rgb, ink_rgb * out_alpha, u.color_dynamics.x > 0.5);
  return vec4<f32>(out_rgb, out_alpha);
}
`;
