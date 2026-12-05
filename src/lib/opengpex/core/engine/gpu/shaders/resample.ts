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
 * resample.ts — Integer-factor box-filter DOWNSAMPLE compute pass.
 *
 * TODAY'S CONSUMER — the interactive low-resolution filter preview
 * (`prepareMaskedFilterSources`): while a global-recalc slider drags, the
 * layer's prepared source is reduced by a power-of-two factor and the whole
 * grade-bake → blur → compose chain runs at the reduced extent, so a
 * 4000×3000 drag stays interactive. The pass may later serve any other
 * content resampling need; batch 7b's H/V-sandwich upsample was removed
 * (measured ineffective — see the confinement design doc, batch 7c).
 *
 * ⚠️ COLOUR/ALPHA CONTRACT — THE RESAMPLE BOUNDARY CARRIES THE CONVERSION
 * -----------------------------------------------------------------------
 * The pass never interpolates RAW source values — box reduction happens in
 * premultiplied LINEAR space, with the encoding conversions riding the
 * `GAUSS_FLAG_*` bits (the same vocabulary as the Gaussian shader):
 *   • every source texel is decoded to linear light BEFORE premultiplying
 *     (`GAUSS_FLAG_SRC_LINEAR` skips the decode when the source already
 *     holds linear light; `GAUSS_FLAG_PREMULTIPLY_ON_LOAD` premultiplies) —
 *     the order is load-bearing, because premultiplying gamma-encoded colour
 *     is the classic edge-darkening bug and hardware-filtering straight
 *     texels would bleed transparent texels' garbage RGB into edges;
 *   • the tile average accumulates in that premultiplied LINEAR space;
 *   • `GAUSS_FLAG_UNPREMULTIPLY_ON_STORE` restores STRAIGHT alpha on store —
 *     the convention every downstream consumer (grade bake, Gaussian H pass,
 *     compose) expects of a source texture. Without the flag the output
 *     stays premultiplied (useful when the next consumer is itself a
 *     premultiplied-space operator).
 *
 * DS ADDRESSING: output texel (u, v) averages the source tile whose
 * top-left is `src_origin + (u, v) · scale`. Tiles are clamped against the
 * source bounds (edge repeat — the same implicit extension the Gaussian's
 * clamp-to-edge halo uses), so a lattice extending past the source edges
 * stays truthful. `src_origin` may therefore be negative, and it is packed
 * BIT-exactly (`| 0) >>> 0` two's-complement; the WGSL side reads
 * `vec2<i32>`, which reinterprets the same bits back to the signed value.
 *
 * @module core/gpu/shaders/resample
 */

import { COLORSPACE_WGSL } from './colorspace';
import {
  GAUSS_FLAG_PREMULTIPLY_ON_LOAD,
  GAUSS_FLAG_UNPREMULTIPLY_ON_STORE,
  GAUSS_FLAG_SRC_LINEAR,
} from './gaussian';

/** Workgroup edge for the dispatch (`ceil(dim/8)` per axis). */
export const RESAMPLE_WORKGROUP = 8;

/**
 * `ResampleUniforms` size in bytes: `dims` vec2<u32> (8) + `flags` u32 (4) +
 * `scale` u32 (4) + `src_dims` vec2<u32> (8) + `src_origin` vec2<i32> (8) = 32
 * (a 16-B multiple, no tail padding needed).
 */
export const RESAMPLE_UNIFORM_BUFFER_SIZE = 32;

/** Number of 4-byte slots in `ResampleUniforms`. */
export const RESAMPLE_UNIFORM_FLOATS = RESAMPLE_UNIFORM_BUFFER_SIZE / 4;

/** u32 slot indices of every field (the uniform is also read as Uint32Array). */
export const RESAMPLE_UNIFORM_SLOTS = {
  dims: 0,
  flags: 2,
  scale: 3,
  srcDims: 4,
  srcOrigin: 6,
} as const;

export interface ResampleUniformInput {
  /** Output texture dims in texels (what this dispatch writes). */
  readonly dimsW: number;
  readonly dimsH: number;
  /** Flag word — the `GAUSS_FLAG_*` bits (decode/premultiply semantics). */
  readonly flags: number;
  /** Integer reduction factor (a power of two ≥ 1). */
  readonly scale: number;
  /** Source texture dims in texels. */
  readonly srcW: number;
  readonly srcH: number;
  /**
   * Full-res top-left of output texel (0,0)'s source tile. May be negative
   * (a lattice may start past the source edge; the shader clamps tile reads).
   */
  readonly originX?: number;
  readonly originY?: number;
}

/**
 * Pack `ResampleUniforms`. Negative origins are packed BIT-exactly
 * (`| 0) >>> 0` two's-complement); the WGSL side reads `vec2<i32>`, which
 * reinterprets the same bits back to the signed value.
 */
export function packResampleUniform(p: ResampleUniformInput): Float32Array {
  const out = new Float32Array(RESAMPLE_UNIFORM_FLOATS);
  const uints = new Uint32Array(out.buffer);
  uints[RESAMPLE_UNIFORM_SLOTS.dims] = Math.max(1, p.dimsW) >>> 0;
  uints[RESAMPLE_UNIFORM_SLOTS.dims + 1] = Math.max(1, p.dimsH) >>> 0;
  uints[RESAMPLE_UNIFORM_SLOTS.flags] = p.flags >>> 0;
  uints[RESAMPLE_UNIFORM_SLOTS.scale] = Math.max(1, p.scale) >>> 0;
  uints[RESAMPLE_UNIFORM_SLOTS.srcDims] = Math.max(1, p.srcW) >>> 0;
  uints[RESAMPLE_UNIFORM_SLOTS.srcDims + 1] = Math.max(1, p.srcH) >>> 0;
  uints[RESAMPLE_UNIFORM_SLOTS.srcOrigin] = (p.originX ?? 0) >>> 0;
  uints[RESAMPLE_UNIFORM_SLOTS.srcOrigin + 1] = (p.originY ?? 0) >>> 0;
  return out;
}

/**
 * WGSL for the box-filter DOWNSAMPLE pass, parameterised by the STORAGE
 * texture format (the working format — a `rgba16float` and `rgba32float`
 * variant each get their own module).
 *
 * Bindings (group 0):
 *   0 — `ResampleUniforms`
 *   1 — `src_tex` : `texture_2d<f32>`                   (read, textureLoad)
 *   2 — `dst_tex` : `texture_storage_2d<format, write>` (write, textureStore)
 *
 * DISPATCH CONTRACT: plain 2D grid, `ceil(dims/8)` workgroups per axis; every
 * invocation guards against `dims`.
 */
export function buildDownsampleWgsl(format: 'rgba16float' | 'rgba32float'): string {
  return COLORSPACE_WGSL + /* wgsl */ `
struct ResampleUniforms {
  dims        : vec2<u32>,   // output (reduced) texel dims
  flags       : u32,         // bit0 premultiply-on-load, bit1 unpremultiply-on-store, bit2 src-is-linear
  scale       : u32,         // integer reduction factor (power of two)
  src_dims    : vec2<u32>,   // source (full-resolution) texel dims
  src_origin  : vec2<i32>,   // full-res top-left of output texel (0,0)'s tile
};

@group(0) @binding(0) var<uniform> res : ResampleUniforms;
@group(0) @binding(1) var src_tex : texture_2d<f32>;
@group(0) @binding(2) var dst_tex : texture_storage_2d<${format}, write>;

@compute @workgroup_size(${RESAMPLE_WORKGROUP}, ${RESAMPLE_WORKGROUP}, 1)
fn cs_downsample(@builtin(global_invocation_id) gid : vec3<u32>) {
  if (gid.x >= res.dims.x || gid.y >= res.dims.y) {
    return;
  }
  // Box-average one scale×scale source tile per output texel. Each texel is
  // decoded to linear light BEFORE premultiplying (order is load-bearing —
  // premultiplying gamma-encoded colour is the classic edge-darkening bug)
  // and the average accumulates in premultiplied LINEAR space, so hardware
  // interpolation of raw sRGB/straight values never happens.
  //
  // WGSL STRICTNESS: vector constructors do NOT convert component types
  // (vec2<i32>(vec2<u32>) and vec2<i32>(1u) are compile errors), so every
  // u32→i32 step is an explicit per-component i32() conversion. textureStore
  // coords accept u32 directly, so gid.xy is passed unwrapped.
  let gid_xy = vec2<i32>(i32(gid.x), i32(gid.y));
  let tile = res.src_origin + gid_xy * i32(res.scale);
  let max_xy = vec2<i32>(i32(res.src_dims.x) - 1, i32(res.src_dims.y) - 1);
  var acc = vec4<f32>(0.0);
  for (var y = 0u; y < res.scale; y = y + 1u) {
    for (var x = 0u; x < res.scale; x = x + 1u) {
      // Clamp per-texel: a lattice tile may extend past the source edge, and
      // edge REPEAT is the truthful extension there (the same implicit
      // extension the windowed Gaussian's clamp-to-edge halo applies).
      let c = clamp(tile + vec2<i32>(i32(x), i32(y)), vec2<i32>(0, 0), max_xy);
      var t = textureLoad(src_tex, c, 0);
      if ((res.flags & ${GAUSS_FLAG_SRC_LINEAR}u) == 0u) {
        t = vec4<f32>(srgb_to_linear(t.rgb), t.a);
      }
      if ((res.flags & ${GAUSS_FLAG_PREMULTIPLY_ON_LOAD}u) != 0u) {
        t = vec4<f32>(t.rgb * t.a, t.a);
      }
      acc = acc + t;
    }
  }
  var out = acc / f32(res.scale * res.scale);
  // Restore STRAIGHT alpha on store when asked — the same final-store
  // convention as the vertical Gaussian pass, so a reduced texture can stand
  // in for a source texture without its consumers caring.
  if ((res.flags & ${GAUSS_FLAG_UNPREMULTIPLY_ON_STORE}u) != 0u) {
    if (out.a > 0.0001) {
      out = vec4<f32>(out.rgb / out.a, out.a);
    } else {
      out = vec4<f32>(0.0, 0.0, 0.0, out.a);
    }
  }
  textureStore(dst_tex, gid.xy, out);
}
`;
}

/**
 * Default-format module source (the `rgba16float` working format, which is
 * unconditionally available). Exported as a stable string so pure-Node
 * structural guards can parse it (mirrors `GAUSSIAN_WGSL`).
 */
export const DOWNSAMPLE_WGSL = buildDownsampleWgsl('rgba16float');
