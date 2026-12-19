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
 * sampledStamp.ts — the GPU STAMP-COPY pass pair: the stamp accumulation pass +
 * its premultiplied-to-straight straighten pass (embedded WGSL + the whole
 * GPU stamp-accumulation contract).
 *
 * WHY A RENDER PIPELINE (not compute): a stamp accumulates source-over into a
 * persistent target, which is exactly what fixed-function blending exists
 * for. Compute would need read-modify-write on one texture (forbidden in one
 * pass) or per-stamp passes/atomics; the render path blends N stamps in ONE
 * pass with draw-call order == stroke order, which is the source-over
 * semantics the CPU tile buffer provided.
 *
 * TWO-TEXTURE ACCUMULATION (the straight-storage trick): the engine's
 * resident rasters are STRAIGHT alpha (drawLayer premultiplies downstream),
 * and the commit path packs the accumulator into the f16 master verbatim
 * (straight working-linear) — so the resident accumulator must store
 * straight. Fixed-function blending cannot produce the normalized straight
 * over (`rgb/a` needs a divide no blend factor expresses), so the stamp pass
 * blends PREMULTIPLIED fragments (color: src-alpha/one-minus-src-alpha;
 * alpha: one/one-minus-src-alpha) into a private premultiplied mirror, and a
 * second pass converts the tick's dirty rect premul-to-straight into the
 * resident accumulator. Read-only mirror + write-only accumulator across the
 * two passes — no same-texture read+write anywhere.
 *
 * FRAGMENT MATH PARITY (the CPU stamp kernel golden): the fragment
 * reproduces the CPU kernel per term —
 *   • the stamp grid snaps to `round(cx/cy) ± ceil(radius)` (the kernel's
 *     patch lattice) and the falloff distance is measured from the pixel
 *     center to that ROUNDED center (the CPU `hypot(x+0.5-c, y+0.5-c)`), so
 *     even soft stamps land on the same integer-aligned footprint;
 *   • the unified edge profile is one smoothstep whose ramp width scales
 *     with softness (min 0.75px band even at hardness 1) — byte-for-byte the
 *     kernel's `rampWidth/inner` construction, including the hardness-1
 *     branch (plateau to rim, the pixel grid providing the AA);
 *   • the sample is a NEAREST integer texel at `round(s) + (px - round(c))`
 *     (the kernel's verbatim copy; textureLoad's out-of-bounds zero fill is
 *     exactly the kernel's transparent source-bounds skip);
 *   • emitted coverage is `min(source.a, falloff)`, with the pre-rasterized
 *     coverage mask multiplying the RESULT (the CPU mask multiplies the
 *     blended patch coverage, not the falloff).
 * Only the arithmetic container differs (f16 accumulate vs f32 tile buffer),
 * which is the documented precision boundary of the GPU migration.
 *
 * TIP FOOTPRINT: when the uniform flag arms it, the analytic falloff is
 * multiplied by a nearest-sampled tip weight texel (side-side grid mapped
 * 1:1 onto the stamp quad). The branch is complete so a future tip source
 * (brush service) plugs in with zero shader changes; today every session
 * omits it and the analytic round falloff alone runs (the golden contract).
 *
 * @module core/engine/gpu/shaders/sampledStamp
 */

/** Uniform block of the stamp pass (all f32 lanes, 16-byte aligned size). */
export const STAMP_COPY_UNIFORM_SIZE = 32;

/** Uniform block of the straighten pass. */
export const STAMP_STRAIGHTEN_UNIFORM_SIZE = 16;

/** Per-instance stride of the stamp storage buffer (two vec4 lanes). */
export const STAMP_COPY_INSTANCE_FLOATS = 8;
export const STAMP_COPY_INSTANCE_BYTES = STAMP_COPY_INSTANCE_FLOATS * 4;

/**
 * Hard cap on stamps encoded per append. A single pointermove tick yields a
 * few dozen stamps at worst (arc-length spacing × tick distance); the cap is
 * a defensive bound against a pathological batch, not a working limit. The
 * runtime clamps + warns when a caller exceeds it.
 */
export const STAMP_COPY_MAX_PER_APPEND = 4096;

/**
 * Packs one append's stamps into the storage-buffer layout:
 * instance i occupies `[i*8, i*8+8)`: `(cx, cy, srcX, srcY, radius, hardness, 0, 0)`.
 * Pure and allocation-explicit so the packing is testable without a device.
 */
export function packSampledStampInstances(stamps: readonly {
  cx: number;
  cy: number;
  srcX: number;
  srcY: number;
  radius: number;
  hardness: number;
}[]): Float32Array {
  const data = new Float32Array(stamps.length * STAMP_COPY_INSTANCE_FLOATS);
  for (let i = 0; i < stamps.length; i++) {
    const s = stamps[i];
    const o = i * STAMP_COPY_INSTANCE_FLOATS;
    data[o] = s.cx;
    data[o + 1] = s.cy;
    data[o + 2] = s.srcX;
    data[o + 3] = s.srcY;
    data[o + 4] = s.radius;
    data[o + 5] = s.hardness;
    data[o + 6] = 0;
    data[o + 7] = 0;
  }
  return data;
}

/**
 * Packs the stamp-pass uniform block:
 * `(canvas_w, canvas_h, region_x, region_y, has_tip, has_conf, tip_side, 0)`.
 * `region_x/region_y` are the canvas-space origin of the bound source region
 * texture (stamp sample coords are canvas-space; the shader subtracts the
 * origin to index the texture).
 */
export function packSampledStampUniform(
  canvasW: number,
  canvasH: number,
  regionX: number,
  regionY: number,
  hasTip: boolean,
  hasConf: boolean,
  tipSide: number,
): Float32Array {
  const data = new Float32Array(STAMP_COPY_UNIFORM_SIZE / 4);
  data[0] = canvasW;
  data[1] = canvasH;
  data[2] = regionX;
  data[3] = regionY;
  data[4] = hasTip ? 1 : 0;
  data[5] = hasConf ? 1 : 0;
  data[6] = tipSide;
  data[7] = 0;
  return data;
}

/** Packs the straighten-pass uniform block: `(canvas_w, canvas_h, 0, 0)`. */
export function packStampStraightenUniform(canvasW: number, canvasH: number): Float32Array {
  const data = new Float32Array(STAMP_STRAIGHTEN_UNIFORM_SIZE / 4);
  data[0] = canvasW;
  data[1] = canvasH;
  return data;
}

/**
 * The stamp pass (one module, `vs_stamp_copy` + `fs_stamp_copy`). Format-
 * agnostic: the WGSL carries no storage-texture format, and both rgba16float
 * and rgba32float render targets are valid color formats for the same
 * pipeline module (the runtime picks the pipeline's target format).
 */
export function buildSampledStampWgsl(): string {
  return /* wgsl */ `
struct SampledStampUniforms {
  // offset 0 — accumulator/canvas extent in px (the NDC basis and the
  // confinement texture's dims; the accumulator is exact-size so no
  // allocated-vs-content distinction exists).
  canvas_w  : f32,
  // offset 4.
  canvas_h  : f32,
  // offset 8 — canvas-space origin of the bound source region texture.
  region_x  : f32,
  // offset 12.
  region_y  : f32,
  // offset 16 — tip-footprint flag (0 = analytic falloff alone).
  has_tip   : f32,
  // offset 20 — confinement coverage flag.
  has_conf  : f32,
  // offset 24 — tip footprint side length (px).
  tip_side  : f32,
  // offset 28 — padding to 16-byte alignment.
  pad0      : f32,
}

struct Stamp {
  // cx, cy (destination center, canvas px), srcX, srcY (sample center,
  // canvas px — translated by the region origin when indexing the texture).
  pos   : vec4<f32>,
  // radius (brush radius px), hardness (0..1), unused, unused.
  shape : vec4<f32>,
}

@group(0) @binding(0) var<uniform> u : SampledStampUniforms;
@group(0) @binding(1) var<storage, read> stamps : array<Stamp>;
@group(0) @binding(2) var src_tex : texture_2d<f32>;
@group(0) @binding(3) var tip_tex : texture_2d<f32>;
@group(0) @binding(4) var conf_tex : texture_2d<f32>;

struct VSOut {
  @builtin(position) pos : vec4<f32>,
  // Canvas-space fragment position (pixel centers land on k+0.5).
  @location(0) local : vec2<f32>,
  @location(1) stamp_ix : f32,
}

@vertex
fn vs_stamp_copy(@builtin(vertex_index) vi : u32, @builtin(instance_index) ii : u32) -> VSOut {
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 0.0), vec2<f32>(0.0, 1.0),
    vec2<f32>(0.0, 1.0), vec2<f32>(1.0, 0.0), vec2<f32>(1.0, 1.0),
  );
  let s = stamps[ii];
  let radius = s.shape.x;
  let half_px = ceil(radius);
  // The kernel's patch lattice: origin at (round(c) - half), side 2*half.
  let origin = vec2<f32>(round(s.pos.x) - half_px, round(s.pos.y) - half_px);
  let side = half_px * 2.0;
  let p = origin + corners[vi] * side;
  let ndc = vec2<f32>(p.x / u.canvas_w * 2.0 - 1.0, 1.0 - p.y / u.canvas_h * 2.0);
  var out : VSOut;
  out.pos = vec4<f32>(ndc, 0.0, 1.0);
  out.local = p;
  out.stamp_ix = f32(ii);
  return out;
}

fn smoothstep_unit(edge0 : f32, edge1 : f32, x : f32) -> f32 {
  let t = clamp((x - edge0) / (edge1 - edge0), 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}

@fragment
fn fs_stamp_copy(in : VSOut) -> @location(0) vec4<f32> {
  let s = stamps[u32(in.stamp_ix)];
  let radius = max(1.0, s.shape.x);
  let hardness = clamp(s.shape.y, 0.0, 1.0);
  let half_i = i32(ceil(radius));
  let px = vec2<i32>(floor(in.local));

  // Falloff distance from the pixel center to the ROUNDED stamp center —
  // byte-for-byte the kernel's d construction on its patch lattice.
  let center = vec2<f32>(round(s.pos.x), round(s.pos.y));
  let d = distance(vec2<f32>(f32(px.x) + 0.5, f32(px.y) + 0.5), center);
  let ramp_width = max(0.75, radius * (1.0 - hardness));
  let inner = max(0.0, radius - ramp_width);
  var falloff : f32;
  if (d >= radius || inner >= radius) {
    // Hard edge: plateau to the rim, the pixel grid is the AA (kernel parity).
    falloff = select(0.0, 1.0, d < radius);
  } else {
    falloff = 1.0 - smoothstep_unit(inner, radius, d);
  }
  // Tip footprint multiplies the analytic falloff (nearest texel on the
  // side×side grid mapped 1:1 onto the stamp quad). Inactive by default.
  if (u.has_tip > 0.5) {
    let lx = clamp(px.x - i32(center.x) + half_i, 0, i32(u.tip_side) - 1);
    let ly = clamp(px.y - i32(center.y) + half_i, 0, i32(u.tip_side) - 1);
    falloff = falloff * textureLoad(tip_tex, vec2<i32>(lx, ly), 0).r;
  }

  // Verbatim nearest source texel at the kernel's integer offset
  // (round(s) + (px - round(c))), region-translated. Out-of-bounds loads
  // return transparent zeros — the kernel's source-bounds skip.
  let sx = i32(round(s.pos.z)) + (px.x - i32(center.x));
  let sy = i32(round(s.pos.w)) + (px.y - i32(center.y));
  let src = textureLoad(
    src_tex,
    vec2<i32>(sx, sy) - vec2<i32>(i32(u.region_x), i32(u.region_y)),
    0,
  );

  // Emitted coverage: min(source alpha, falloff), then the frozen
  // confinement coverage multiplies the RESULT (the CPU mask multiplies the
  // blended patch coverage, not the falloff).
  var alpha = min(src.a, falloff);
  if (u.has_conf > 0.5) {
    alpha = alpha * textureLoad(conf_tex, px, 0).a;
  }
  // Straight fragment color; the FIXED-FUNCTION blend (color: src-alpha /
  // one-minus-src-alpha; alpha: one / one-minus-src-alpha) accumulates it
  // premultiplied into the mirror target.
  return vec4<f32>(src.rgb, alpha);
}
`;
}

/**
 * The straighten pass: full-canvas quad converting the premultiplied mirror
 * into the STRAIGHT accumulator (rgb/a with an alpha-floor guard). The
 * runtime scissors it to the tick's dirty rect; untouched texels keep the
 * previous straight content (`loadOp: 'load'`).
 */
export function buildStampStraightenWgsl(): string {
  return /* wgsl */ `
struct StampStraightenUniforms {
  canvas_w : f32,
  canvas_h : f32,
  pad0     : f32,
  pad1     : f32,
}

@group(0) @binding(0) var<uniform> u : StampStraightenUniforms;
@group(0) @binding(1) var premul_tex : texture_2d<f32>;

struct QuadVSOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) local : vec2<f32>,
}

@vertex
fn vs_stamp_straighten(@builtin(vertex_index) vi : u32) -> QuadVSOut {
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 0.0), vec2<f32>(0.0, 1.0),
    vec2<f32>(0.0, 1.0), vec2<f32>(1.0, 0.0), vec2<f32>(1.0, 1.0),
  );
  let p = corners[vi] * vec2<f32>(u.canvas_w, u.canvas_h);
  let ndc = vec2<f32>(p.x / u.canvas_w * 2.0 - 1.0, 1.0 - p.y / u.canvas_h * 2.0);
  var out : QuadVSOut;
  out.pos = vec4<f32>(ndc, 0.0, 1.0);
  out.local = p;
  return out;
}

@fragment
fn fs_stamp_straighten(in : QuadVSOut) -> @location(0) vec4<f32> {
  let p = textureLoad(premul_tex, vec2<i32>(floor(in.local)), 0);
  let a = p.a;
  // Straight = premul / alpha; the tiny floor guards the divide. Fully
  // transparent texels stay exact (0,0,0,0).
  let rgb = select(vec3<f32>(0.0), p.rgb / max(a, 0.0001), a > 0.0001);
  return vec4<f32>(rgb, a);
}
`;
}
