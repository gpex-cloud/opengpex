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
 * mipmap.ts — Minimal fullscreen-triangle bilinear mipmap blit shader.
 *
 * Generates successive mip levels of a premultiplied-linear composite target
 * using a render pass per level (requires only `TEXTURE_BINDING` and
 * `RENDER_ATTACHMENT`, avoiding `STORAGE_BINDING` requirements on float
 * formats). Used by `CompositeChannelCache` so `ViewPass` can minify with
 * trilinear filtering and eliminate high-frequency aliasing / moire.
 *
 * @module core/engine/gpu/shaders/mipmap
 */

/** Number of mip levels in a full pyramid for a texture of size (width, height). */
export function computeMipLevelCount(width: number, height: number): number {
  const maxDim = Math.max(1, Math.max(width, height));
  return Math.floor(Math.log2(maxDim)) + 1;
}

/** Fullscreen-triangle vertex + bilinear downsample fragment shader. */
export const MIPMAP_WGSL = /* wgsl */ `
struct VertexOutput {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
}

@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VertexOutput {
  var positions = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(3.0, -1.0),
    vec2<f32>(-1.0, 3.0),
  );
  let p = positions[idx];
  var out: VertexOutput;
  out.pos = vec4<f32>(p, 0.0, 1.0);
  // Flip Y because clip-space +Y is up while texture UV +V is down.
  out.uv = vec2<f32>(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5);
  return out;
}

@group(0) @binding(0) var srcSampler: sampler;
@group(0) @binding(1) var srcTex: texture_2d<f32>;

@fragment
fn fs_main(in: VertexOutput) -> @location(0) vec4<f32> {
  // Exact 4x4 Gaussian/binomial [1, 3, 3, 1]^2 / 64 kernel using 4 bilinear
  // taps: pairing (-1.5, -0.5) with weights (1, 3) lands at -0.75 texels,
  // and (+0.5, +1.5) with weights (3, 1) lands at +0.75 texels.
  let offset = 0.75 / vec2<f32>(textureDimensions(srcTex));
  let s0 = textureSample(srcTex, srcSampler, in.uv + vec2<f32>(-offset.x, -offset.y));
  let s1 = textureSample(srcTex, srcSampler, in.uv + vec2<f32>(offset.x, -offset.y));
  let s2 = textureSample(srcTex, srcSampler, in.uv + vec2<f32>(-offset.x, offset.y));
  let s3 = textureSample(srcTex, srcSampler, in.uv + vec2<f32>(offset.x, offset.y));
  return (s0 + s1 + s2 + s3) * 0.25;
}
`;
