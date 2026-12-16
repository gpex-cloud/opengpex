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
 * WET EDGES: when the uniform `wet_edges` flag is set, the final coverage is
 * remodulated per pixel by its own screen-space derivative — the tip shape's
 * edge band deposits enhanced while the flat interior attenuates, so the
 * stroke rim saturates first under source-over accumulation (a watercolor
 * look). Flag off leaves the output byte-identical to the plain pipeline.
 *
 * TEXTURE COMBINE: when the uniform `texture_enabled` flag is set, the
 * coverage is multiplied by `mix(1 - depth, 1, pattern)` — a fixed builtin
 * grayscale pattern tile (brightness in alpha) sampled with repeat addressing
 * at `100 / scale` tiles across the stamp, phase-shifted per stamp by a hash
 * of the instance index. Evaluation order is deliberate: wet edges reads the
 * PRE-texture coverage (a stroke-shape property), the pattern carves LAST
 * (a material property), and both land before the confinement multiply.
 * Flag off leaves the output byte-identical to the plain pipeline.
 *
 * @module core/gpu/shaders/dab
 */

/**
 * Paint uniform block size in bytes (64 = struct 60 rounded to 16):
 * color vec4 (16) + target_size vec2 (8) + tip_roundness f32 (4) + the three
 * analytic tip lanes (analytic flag, hardness, AA flag — 12 bytes) + the
 * wet-edges flag (4 bytes) + the texture-combine lanes (enabled flag, depth,
 * scale — 12 bytes) + two struct-rounding f32 pads to the 16-byte uniform
 * alignment.
 */
export const DAB_UNIFORM_BUFFER_SIZE = 64;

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
  // offset 40 (4 bytes) — WET EDGES flag: 1 = modulate the stamp coverage by
  // its own screen-space rate of change (the tip shape's edge band deposits
  // enhanced, the flat interior attenuated — a watercolor-style darker rim
  // that saturates first as overlapping stamps accumulate source-over);
  // 0 = pass the coverage through untouched (byte-identical to the pre-wet
  // edges output). A former padding slot; the 48-byte struct size is
  // unchanged.
  wet_edges    : f32,
  // offset 44 (4 bytes) — first tail padding lane (kept from the 48-byte
  // era; the existing channels above never moved).
  pad_e : f32,
  // offset 48 (4 bytes) — TEXTURE COMBINE flag: 1 = multiply the wet-edges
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
  // offset 60 (4 bytes) — second tail padding lane keeps the struct at 64
  // bytes, matching DAB_UNIFORM_BUFFER_SIZE and the layout's minBindingSize.
  pad_f : f32,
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
// and the per-stamp pattern phase (the hashed [0,1)^2 offset the fragment
// adds to its pattern uv).
struct VSOut {
  @builtin(position) clip_pos : vec4<f32>,
  @location(0) corner : vec2<f32>,
  @location(1) alpha  : f32,
  @location(2) world  : vec2<f32>,
  @location(3) tex_phase : vec2<f32>,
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

// WET EDGES modulation constants (first-pass feel values, hand-tuning gates
// on real hardware; promote to uniform lanes only if per-brush control is
// ever needed).
//
// WET_GAIN_STRENGTH scales the screen-space coverage derivative into a 0..1
// edge-band gain: pixels where the coverage changes fast between neighbouring
// fragments (the tip shape's edge band) approach gain 1, flat interiors fall
// toward 0.
const WET_GAIN_STRENGTH = 10.0;
// Interior attenuation applied at gain 0 — the flat stamp body deposits at
// this fraction so accumulated overlap keeps the stroke body lighter than its
// rim.
const WET_INTERIOR_SCALE = 0.45;
// Edge boost applied at gain 1 — steep-edge pixels deposit above full so the
// rim saturates first while overlapping stamps accumulate source-over (the
// straight-alpha blend and the terminal 8-bit encode clamp anything above 1).
const WET_EDGE_BOOST = 1.7;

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
  // WET EDGES — per-pixel edge-band remodulation of the stamp coverage. The
  // gain source is the coverage's own screen-space rate of change:
  // fast-changing pixels ARE the tip shape's edge band, so this lifts the rim
  // and attenuates the flat interior with zero extra texture samples, and one
  // identical expression serves BOTH tip modes (analytic and bitmap) because
  // it reads only the final coverage. Preview and bake evaluate it in the
  // same logical-px target space, so parity holds by construction.
  // Derivative discipline: the derivative builtin is evaluated UNCONDITIONALLY
  // here (outside every branch, same rule as the analytic AA band above) —
  // only the multiplication below is gated on the flag, and flag OFF leaves
  // the coverage byte-identical to the pre-wet-edges output.
  let wetGain = clamp(fwidth(tip) * WET_GAIN_STRENGTH, 0.0, 1.0);
  if (u.wet_edges > 0.5) {
    tip = tip * mix(WET_INTERIOR_SCALE, WET_EDGE_BOOST, wetGain);
  }
  // TEXTURE COMBINE — the pattern carves the stroke LAST (after wet edges,
  // before confinement): wet edges reads the PRE-texture coverage because it
  // is a stroke-shape property (the tip rim), while the pattern is a material
  // property punched into the shaped stroke. The multiply factor mixes the
  // depth floor (1 - depth, applied where the pattern is darkest) up to the
  // identity at the pattern's brightest texels, so depth 0 is the exact
  // byte-identity baseline. The repeat-scaled uv derives from the SAME
  // corner→uv map the tip samples (tipUV), re-used across the stamp; the
  // per-stamp hashed phase shifts the whole stamp's tile lattice so
  // overlapping stamps decorrelate. textureSampleLevel at level 0 (no
  // implicit derivatives — legal inside a uniform branch, same rule as the
  // tip sample above); the branch wraps ONLY the multiply.
  if (u.texture_enabled > 0.5) {
    let tex = textureSampleLevel(pattern_tex, pattern_smp, tipUV * (100.0 / max(u.texture_scale, 10.0)) + in.tex_phase, 0.0).a;
    tip = tip * mix(1.0 - clamp(u.texture_depth, 0.0, 1.0), 1.0, tex);
  }
  // Selection confinement: the fragment's normalized target-space position
  // samples the frozen selection coverage (same contract as the stroke paint
  // shader's in.p / target_size sample). Multiplied into the stamp coverage
  // BEFORE the source-over accumulation, so confined stamps fade per the
  // selection edge and everything outside it contributes exactly nothing.
  let conf = textureSampleLevel(conf_tex, conf_smp, in.world / max(u.target_size, vec2<f32>(1.0, 1.0)), 0.0).a;
  // STRAIGHT alpha — downstream drawLayer premultiplies and applies
  // layer.opacity; the render pass accumulates overlapping stamps through the
  // straight source-over blend state (this is also how a low per-stamp flow
  // rebuilds full ink across overlaps).
  return vec4<f32>(u.color.rgb, u.color.a * tip * in.alpha * conf);
}
`;
