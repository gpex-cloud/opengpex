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
 * cloneComposite.ts — the clone stamp's offset-sampling composite pass
 * (embedded WGSL + the packing contract).
 *
 * THE PASS: one full-quad fragment sweep over the stroke's dirty rect. For
 * every pixel it reads the stroke coverage (`cov_tex.a` — the offscreen
 * coverage session's straight-alpha product, consumers read the alpha
 * channel only), multiplies the pre-rasterized selection mask, samples the
 * FROZEN source window at the pixel translated by the stroke-fixed integer
 * source offset, and writes `(src.rgb, min(src.a, cov))` straight into the
 * volatile accumulator with a REPLACE blend. There is no source-over
 * accumulation and no premultiplied mirror: every dispatch REGENERATES the
 * dirty rect's content from the whole-stroke coverage, so the accumulator is
 * always exactly `composite(coverage)` for the stroke so far — idempotent
 * under re-ticks by construction (coverage only grows, and the dirty rect
 * with it).
 *
 * ZERO-DRIFT SOURCE ALIGNMENT (the red line): `srcOffset` is an INTEGER
 * pixel translation frozen at gesture start, and the sample coordinate is
 * the integer pixel index `px + srcOffset − regionOrigin` — a `textureLoad`
 * at exact texel indices, never a normalized-UV sampler, never a rounding or
 * resampling step. A cloned pixel IS the source pixel.
 *
 * WHY A RENDER PIPELINE: a fixed-function REPLACE write of a computed
 * straight-alpha value is exactly what the fixed-function stage does for
 * free; scissoring to the dirty rect bounds the sweep. Format-agnostic like
 * the other embedded modules (the runtime picks the pipeline's target
 * format).
 *
 * MODULE-LEVEL BIND SEMANTICS: the fragment entry references every binding,
 * so every pipeline built from this module binds the FULL group at draw time
 * (the 1x1 dummy texture covers the optional selection mask when absent —
 * the shader gates the read behind the uniform flag; the dummy is never an
 * attachment anywhere).
 *
 * @module core/engine/gpu/shaders/cloneComposite
 */

/** Uniform block of the composite pass (all f32 lanes, 16-byte aligned size). */
export const CLONE_COMPOSITE_UNIFORM_SIZE = 32;

/**
 * Packs the composite-pass uniform block:
 * `(canvas_w, canvas_h, region_x, region_y, offset_x, offset_y, has_conf, 0)`.
 * `region_x/region_y` are the canvas-space origin of the bound source window
 * texture (the shader subtracts the origin to index it); `offset_x/offset_y`
 * are the stroke-fixed INTEGER source offset (destination pixel -> source
 * pixel). Pure and allocation-explicit so the packing is testable without a
 * device.
 */
export function packCloneCompositeUniform(
  canvasW: number,
  canvasH: number,
  regionX: number,
  regionY: number,
  offsetX: number,
  offsetY: number,
  hasConf: boolean,
): Float32Array {
  const data = new Float32Array(CLONE_COMPOSITE_UNIFORM_SIZE / 4);
  data[0] = canvasW;
  data[1] = canvasH;
  data[2] = regionX;
  data[3] = regionY;
  data[4] = offsetX;
  data[5] = offsetY;
  data[6] = hasConf ? 1 : 0;
  data[7] = 0;
  return data;
}

/**
 * The composite pass (one module, `vs_clone_composite` + `fs_clone_composite`).
 */
export function buildCloneCompositeWgsl(): string {
  return /* wgsl */ `
struct CloneCompositeUniforms {
  // offset 0 — accumulator/canvas extent in px (the NDC basis; the coverage
  // and selection textures share this exact grid).
  canvas_w  : f32,
  // offset 4.
  canvas_h  : f32,
  // offset 8 — canvas-space origin of the bound source window texture.
  region_x  : f32,
  // offset 12.
  region_y  : f32,
  // offset 16 — stroke-fixed INTEGER source offset (dest px -> source px).
  offset_x  : f32,
  // offset 20.
  offset_y  : f32,
  // offset 24 — selection coverage flag.
  has_conf  : f32,
  // offset 28 — padding to 16-byte alignment.
  pad0      : f32,
}

@group(0) @binding(0) var<uniform> u : CloneCompositeUniforms;
@group(0) @binding(1) var cov_tex : texture_2d<f32>;
@group(0) @binding(2) var src_tex : texture_2d<f32>;
@group(0) @binding(3) var conf_tex : texture_2d<f32>;

struct QuadVSOut {
  @builtin(position) pos : vec4<f32>,
  // Canvas-space fragment position (pixel centers land on k+0.5).
  @location(0) local : vec2<f32>,
}

@vertex
fn vs_clone_composite(@builtin(vertex_index) vi : u32) -> QuadVSOut {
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
fn fs_clone_composite(in : QuadVSOut) -> @location(0) vec4<f32> {
  let px = vec2<i32>(floor(in.local));

  // The stroke's whole-coverage alpha at this pixel (the coverage session's
  // straight product; consumers read the alpha channel only).
  var cov = textureLoad(cov_tex, px, 0).a;
  // The frozen selection coverage multiplies the result (the mask clamps the
  // patch coverage per pixel, the bbox reject upstream is the cheap pass).
  if (u.has_conf > 0.5) {
    cov = cov * textureLoad(conf_tex, px, 0).a;
  }

  // Verbatim nearest source texel: destination pixel + the stroke-fixed
  // integer offset, region-translated. Pure integer texel indexing — no
  // sampler, no rounding, no resampling (a cloned pixel IS the source
  // pixel). Out-of-bounds loads return transparent zeros: sampling past the
  // canvas edge must not fabricate opaque content.
  let src = textureLoad(
    src_tex,
    px + vec2<i32>(i32(u.offset_x), i32(u.offset_y))
      - vec2<i32>(i32(u.region_x), i32(u.region_y)),
    0,
  );

  // Straight composite: the patch carries the source colour clamped by the
  // coverage. Fully transparent texels keep exact zero RGB (the accumulator
  // is regenerated under a REPLACE blend, so a garbage rgb lane with alpha 0
  // would otherwise survive into the verbatim commit readback).
  let a = min(src.a, cov);
  let rgb = select(vec3<f32>(0.0), src.rgb, a > 0.0);
  return vec4<f32>(rgb, a);
}
`;
}
