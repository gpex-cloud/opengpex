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
 * TEXTURE COMBINE (retired here): the former per-stamp pattern carve inside
 * `fs_dab` (coverage multiplied by the weave tile at a per-stamp hashed
 * phase) was retired — under dense overlap the decorrelated per-stamp phases
 * averaged the carve away, and the alpha saturation ceiling erased it
 * entirely in filled bodies. The Canvas-Texture look now lives in a
 * STROKE-LEVEL compute post pass over the accumulated transient, with the
 * pattern anchored to CANVAS pixels so overlapping stamps reinforce one
 * shared weave: see `shaders/dabTexture.ts` and the dab renderer's
 * `encodePostPass`. The fragment emits plain coverage — texture off and on
 * both take this exact fragment path.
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
 * encode). The hue jitter spans HALF a turn at amount 1 (the amount lane is
 * scaled by 0.5): the reference product's Color Dynamics dial covers
 * plus-or-minus 180 degrees, and an unscaled lane would reach a full turn
 * both ways — double the standard spread. The HSV model is defined over the
 * WORKING-GAMUT LINEAR RGB basis — basis-relative by construction, no sRGB
 * roundtrip, wide-gamut safe. The gate wraps ONLY the colour conversion +
 * jitter block: off strokes pass `u.color` through byte-identical to the
 * plain pipeline (no identity roundtrip), and the block sits AFTER the noise
 * dissolve and BEFORE the confinement multiply — the last op of the
 * per-stamp modulation chain.
 *
 * @module core/gpu/shaders/dab
 */

/**
 * Paint uniform block size in bytes (80 = struct size rounded to 16):
 * color vec4 (16) + target_size vec2 (8) + tip_roundness f32 (4) + the three
 * analytic tip lanes (analytic flag, hardness, AA flag — 12 bytes) + the
 * noise-dissolve lanes riding the two former wet-era pads (enabled flag,
 * amount — 8 bytes) + the noise seed (4) + an alignment pad (4) + the noise
 * canvas origin vec2 (8) + the color-dynamics vec4 (enable flag + the
 * hue/sat/bri jitter amounts — 16 bytes). The former texture-combine lanes
 * (enabled flag, depth, scale — 12 bytes at offsets 48..59) retired with the
 * per-stamp fragment carve (the Canvas-Texture look moved to the stroke-level
 * compute pass in shaders/dabTexture.ts), and every later member shifted
 * forward: noise seed 60→48, noise origin 64→56, color-dynamics 80→64.
 */
export const DAB_UNIFORM_BUFFER_SIZE = 80;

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
  // offset 48 (4 bytes) — NOISE salt: the stroke's trajectory seed (a small
  // integer, exactly representable in f32). One value per STROKE — see the
  // module-level NOISE DISSOLVE note for why the salt must not vary per
  // stamp under dense overlap. Formerly at offset 60; shifted forward into
  // the retired texture-combine lanes.
  noise_seed : f32,
  // offset 52 (4 bytes) — alignment pad: vec2 alignment (8 bytes) keeps the
  // noise origin on an 8-byte boundary.
  pad0 : f32,
  // offset 56 (8 bytes) — NOISE origin: the transient's box origin in canvas
  // coordinates. The dissolve hashes the quantized CANVAS pixel
  // (floor of world plus origin) so the grain is canvas-anchored and the
  // preview (canvas-sized transient, origin 0,0) and the bake (stroke-box
  // transient, origin = the box offset) hash the SAME canvas pixels —
  // without the origin the committed stroke would roll a different grain
  // than its preview. Formerly at offset 64; shifted forward.
  noise_origin : vec2<f32>,
  // offset 64 (16 bytes) — COLOR DYNAMICS lanes (per-stamp colour jitter, the
  // reference product's Color Dynamics): x = enable flag (1 = every stamp
  // re-tints u.color by its hashed random triplet; 0 = the fragment skips the
  // whole block and the colour passes through byte-identical), y/z/w = the
  // hue / saturation / brightness jitter amounts 0..1. Amount 0 on a lane
  // keeps that lane at the exact identity even with the flag on. Formerly at
  // offset 80; shifted forward into the retired tail — the block ends at
  // 80 B, matching DAB_UNIFORM_BUFFER_SIZE.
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

// Deterministic hash core shared by the noise dissolve and the color
// dynamics: a PCG-style u32 mix (multiply-xorshift family, integer arithmetic
// only, so the result is bit-identical on every device and driver). The
// stamp stream is append-only and instance_index is stable for a given stamp
// across the live preview, the pointerup bake and full re-stamps (every
// replay starts from stream index 0), so per-stamp hash consumers keep their
// values for the lifetime of a stroke.
fn hashU32(seed : u32) -> u32 {
  var x = seed * 747796405u + 2891336453u;
  x = ((x >> ((x >> 28u) + 4u)) ^ x) * 277803737u;
  return (x >> 22u) ^ x;
}

// SALT LANE TABLE — every u32 xor constant this module mixes into hashU32
// seeds, one lane per independent randomization so two features never share
// correlated hash streams:
//   0x9e3779b9 — noise residual-depth lane (the pixel seed)
//   0x85ebca6b — noise salt derivation lane (referenced by the fs_dab note)
//   0xc2b2ae35 — color dynamics hue jitter lane (in.ii)
//   0x27d4eb2f — color dynamics saturation jitter lane (in.ii)
//   0x165667b1 — color dynamics brightness jitter lane (in.ii)
// The former per-stamp texture phase lane retired with the fragment-stage
// texture carve (shaders/dabTexture.ts) and its xor constant is FREE for
// reuse by a future hashed lane.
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
// the per-stamp noise salt (an integer hash lane the fragment mixes with the
// pixel coordinates — flat-interpolated so every fragment of the stamp reads
// the identical u32 without f32 rounding), and the per-stamp color-dynamics
// jitter triplet ([-1,1)^3 — flat-interpolated so the WHOLE stamp re-tints by
// one random offset, the per-dab semantics). The former per-stamp pattern
// phase varying retired with the fragment-stage texture carve
// (shaders/dabTexture.ts) — the Canvas-Texture pattern is stroke- and
// canvas-anchored, per-stamp phase no longer exists.
struct VSOut {
  @builtin(position) clip_pos : vec4<f32>,
  @location(0) corner : vec2<f32>,
  @location(1) alpha  : f32,
  @location(2) world  : vec2<f32>,
  @location(3) @interpolate(flat) noise_salt : u32,
  @location(4) @interpolate(flat) cd_jitter : vec3<f32>,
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
  // NOISE DISSOLVE — the last modulation of the per-stamp chain (before the
  // confinement multiply): a pixel-level salt-and-pepper dissolve of the
  // stamp coverage. Two deterministic white noise lanes derive from the
  // per-stamp flat salt (the instance_index hash through the 0x85ebca6b xor
  // lane) mixed with the pixel's quantized target-space coordinates.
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
  // circle (fract wraps) over HALF a turn at amount 1 — the amount lane
  // scales by 0.5 so amount 1 maps to plus-or-minus 180 degrees, the
  // reference product's Color Dynamics hue spread (an unscaled lane would
  // cover the full circle in both directions, double the standard range).
  // Saturation shifts additively inside 0..1, brightness scales
  // multiplicatively and may push past 1 — the float pipeline carries the
  // over-bright value and the downstream encode clamps it. The conversion
  // pairs work on the working-gamut linear triple (see the helper notes
  // above the functions); the gate wraps ONLY this colour block, so off
  // strokes pass u.color through byte-identical to the plain pipeline — no
  // identity roundtrip.
  var ink_rgb = u.color.rgb;
  if (u.color_dynamics.x > 0.5) {
    let hsv = linearRgbToHsv(u.color.rgb);
    let hue = fract(hsv.x + in.cd_jitter.x * clamp(u.color_dynamics.y, 0.0, 1.0) * 0.5);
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

// ─── fs_cap — the Transfer-Opacity ceiling recorder (cap-map pass) ──────────
//
// A SECOND fragment entry in this module, consumed ONLY by the ceiling cap
// pass (PipelineCache.getDabCapPipeline — nothing else may bind it). The
// Transfer Opacity dial clamps the finished stroke's accumulated alpha to a
// per-pixel ceiling, and because the stamp pass accumulates through fixed
// hardware blending (no read-modify-write of the same texture), that ceiling
// is recorded in a SEPARATE rg8unorm side texture (the cap map) while the ink
// pass runs untouched: R = the per-stamp ceiling value, G = a "recorded"
// flag. The cap pass reuses vs_dab and the SAME DAB_VERTEX_BUFFERS instanced
// quad expansion, but rides the PARALLEL cap instance stream (identical
// geometry lanes; the alpha slot carries the ceiling instead of ink flow).
// Downstream, a clamp compute pass lowers the accumulated alpha to
// min(A, ceiling) wherever G says a ceiling was recorded (see
// shaders/dabCap.ts), under the MAX blend below the R channel ratchets to
// the highest ceiling ever stamped here and G ratchets to 1.
//
// WHY THE CONTOUR DISCARD IS LOAD-BEARING: vs_dab expands a SQUARE quad, so
// the fragment domain includes the quad's four corners, which sit OUTSIDE
// the round/elliptical tip footprint. Without the discard below, a stamp
// would paint its ceiling over its whole square: a heavy-pressure stamp
// (ceiling 1.0) would flag its square corners as ceiling-1.0 territory, and
// a light-pressure stroke (ceiling 0.3) crossing that area later would have
// its accumulation unclamped exactly in a square-shaped halo — a visible
// square ghost riding the ceiling break. The discard keeps the cap map's
// recorded region equal to the REAL ink footprint (both fragments resolve
// the same tip-coverage predicate), so the clamp applies only where the
// stamp actually deposits ink. This is a pure geometric range test: no
// fwidth, no AA band, no hardness / anti-aliased lanes (an edge-AA band
// changes the ink ramp, not the ceiling's reach), and no noise or
// color-dynamics lanes (noise dissolves deposit RATE, not the ceiling
// boundary; tint never touches coverage). Group 2 (confinement) is likewise
// never read here — the ceiling's reach is the tip footprint and the
// ceiling is not clipped to the selection (that happens in fs_dab). The
// cap pass still BINDS group 2 (the shared all-white dummy): Chrome/Dawn
// computes static use at MODULE scope, and fs_dab in this same module
// reads the confinement texture, so every pipeline built from this module
// requires the group bound at draw time.
//
// The bitmap branch samples with textureSampleLevel (explicit mip 0, no
// implicit derivatives), which is valid under any control flow, so the
// uniform-flag branch structure below is legal WGSL. Feathered bitmap tail
// texels with tiny alpha keep recording (the coverage predicate is
// alpha > 0): a conservative outer expansion where the clamp can never fire
// on near-zero accumulated alpha — harmless, and byte-identical to the
// ink pass's own coverage predicate.
//
// UNIFORM CONTRACT: the group-0 block is byte-identical to the ink pass's
// (same DabUniforms layout); the cap pass fills the same lanes the ink pass
// fills — analytic flag + tip binding matter here, the modulation lanes are
// simply never read by this entry.
@fragment
fn fs_cap(in : VSOut) -> @location(0) vec4<f32> {
  // Contour guard, two modes mirroring fs_dab's coverage resolution:
  //
  // ANALYTIC: the unsquashed unit corner r = length(corner) is 0 at the
  // stamp centre and 1 on the circumscribed edge; vs_dab already squashed
  // the local y axis by tip_roundness, so r <= 1 lands exactly inside the
  // real ellipse — outside it, discard (the square corner ghost above).
  //
  // BITMAP: the tip uv spans the squashed quad exactly like fs_dab's
  // coverage sample; texels where the tip's alpha (density) is 0 lie outside
  // the ink footprint — discard. Alpha > 0 feather keeps recording.
  if (u.analytic > 0.5) {
    if (length(in.corner) > 1.0) {
      discard;
    }
  } else {
    let capTipUV = in.corner * 0.5 + vec2<f32>(0.5, 0.5);
    if (textureSampleLevel(tip_tex, tip_smp, capTipUV, 0.0).a <= 0.0) {
      discard;
    }
  }
  // R = ceiling (the cap instance stream's slot 5 rides VSOut.alpha),
  // G = recorded flag: the clamp pass's guard distinguishes "never recorded
  // here" (G = 0 — passthrough, the tail-drift fringe must not be erased)
  // from "recorded a zero ceiling" (G = 1, R = 0 — the amount=1 + pressure=0
  // stamp, clamped to zero exactly like the shipped zero-pressure behavior).
  // The B/A lanes do not exist on the rg8unorm target and are ignored.
  return vec4<f32>(in.alpha, 1.0, 0.0, 1.0);
}
`;
