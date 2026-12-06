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
 * maskTint.ts — the mask-coverage-tint overlay: ONE textured-quad draw per
 * active mask, blended premultiplied over the final composite. The geometry
 * is a unit quad expanded to the mask's layer-local bounds rect and carried
 * through the packed camera-times-layer matrix, so the overlay inherits the
 * layer's rotation / flip / scale with zero matrices of its own; the
 * fragment weight is a parameterized read of the mask's resident texture
 * (channel gate -> optional polarity invert -> optional hard binarize), which
 * lets the painted filter-mask family and the bitmap eraser/restore family
 * share this one shader.
 *
 * COLOUR CONTRACT: the desc's colour is authored as sRGB-normalized RGB (the
 * space the family palette is picked in) and converted to LINEAR light once
 * at uniform pack time, because the composite target is the linear working
 * space — blending a sRGB-encoded colour straight into a linear framebuffer
 * would darken the tint and skew its blend ratios. The output is
 * PREMULTIPLIED src-over (rgb * a, a), matching the target's
 * `one / one-minus-src-alpha` blend state.
 *
 * WEIGHT MATH mirror: `maskTintWeight` below is the authoritative TS mirror
 * of the WGSL fragment weight chain; the unit tests re-derive every branch
 * from an independent oracle so the two cannot drift silently.
 *
 * @module core/engine/gpu/shaders/maskTint
 */

import { srgbToLinear } from '@opengpex/editor/core/engine/color/trc';
import type { Mat3 } from '@opengpex/editor/core/engine/pipeline/scene/Scene';

/** `flags` bit: the weight rides the texture's ALPHA channel (later coverage families). */
export const MASK_TINT_FLAG_USE_ALPHA = 1 << 0;
/** `flags` bit: invert the weight (1 - w) — bitmap records boot white, paint toward 0. */
export const MASK_TINT_FLAG_INVERT_WEIGHT = 1 << 1;
/** `flags` bit: binarize the weight at 0.5 (a hard record's 1-bit edge). */
export const MASK_TINT_FLAG_HARD = 1 << 2;

/**
 * Pack the three `flags` bits from their typed booleans. Absent/false booleans
 * pack a zero-bit word (the forward red-channel soft weight — the painted
 * filter-mask family's default).
 */
export function packMaskTintFlags(opts: {
  readonly useAlphaChannel?: boolean;
  readonly invertWeight?: boolean;
  readonly hard?: boolean;
}): number {
  return (
    (opts.useAlphaChannel ? MASK_TINT_FLAG_USE_ALPHA : 0) |
    (opts.invertWeight ? MASK_TINT_FLAG_INVERT_WEIGHT : 0) |
    (opts.hard ? MASK_TINT_FLAG_HARD : 0)
  );
}

// ─── Pure TS mirror of the fragment weight chain (the golden-test authority) ──

/** One sampled mask texel as rgba in [0,1]. A `r8unorm` upload samples as (r, 0, 0, 1) — only the red branch is meaningful for it; the alpha branch serves rgba coverage textures. */
export type MaskTintTexel = readonly [number, number, number, number];

export interface MaskTintWeightOptions {
  /** '.r' (default) reads the painted grayscale red; '.a' the alpha channel. */
  readonly weightChannel?: '.r' | '.a';
  /** Invert the selected weight (1 - w) before the hard gate. */
  readonly invertWeight?: boolean;
  /** Threshold the weight at 0.5 AFTER the invert. */
  readonly hard?: boolean;
}

/**
 * The TS mirror of the WGSL weight chain, evaluated in the exact shader
 * order: channel select -> invert -> hard step. `step(0.5, w)` in WGSL is
 * `w >= 0.5 ? 1 : 0` (the edge itself maps to 1), and the mirror reproduces
 * that boundary exactly.
 */
export function maskTintWeight(texel: MaskTintTexel, opts: MaskTintWeightOptions = {}): number {
  let w = opts.weightChannel === '.a' ? texel[3] : texel[0];
  if (opts.invertWeight) w = 1 - w;
  if (opts.hard) w = w >= 0.5 ? 1 : 0;
  return w;
}

// ─── Uniform packing ─────────────────────────────────────────────────────────

/**
 * `MaskTintUniforms` size in bytes: mat3x3 (3 columns x 16 = 48) + bounds
 * vec4 (16) + colour vec4 (16) + flags u32 (4) + tail pad (12) = 96 —
 * 16-byte aligned, one uniform slot per tint draw.
 */
export const MASK_TINT_UNIFORM_BUFFER_SIZE = 96;

/** Number of 4-byte slots in `MaskTintUniforms`. */
export const MASK_TINT_UNIFORM_FLOATS = MASK_TINT_UNIFORM_BUFFER_SIZE / 4;

/** Uniform slot indices (floats) — pinned by the layout unit test. */
export const MASK_TINT_UNIFORM_SLOTS = {
  mvpCol0: 0,
  mvpCol1: 4,
  mvpCol2: 8,
  boundsRect: 12,
  color: 16,
  flags: 20,
} as const;

/** The world-space (document) source rect the target texture covers — the
 * NDC basis of the packed matrix (full document frame, or an export/ROI/density sub-rect). */
export interface MaskTintViewport {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/**
 * Pack one tint draw's uniforms.
 *
 * MATRIX DERIVATION: the vertex shader expands the unit quad to the mask's
 * bounds rect FIRST (`local = bounds.xy + unitPos * bounds.wh`, layer-local
 * px) and then evaluates `mvp * vec3(local, 1)`, so the packed matrix is the
 * PURE camera-times-layer affine — no bounds folding (the expansion already
 * happened in-shader; folding it into the matrix here would double-count the
 * bounds origin):
 *
 *   C        = viewTransform (composed after) layerTransform
 *              (2x3 affine, house row-vector layout: x' = a*x + c*y + tx)
 *   world(p) = C applied to the layer-local point p
 *   clip(p)  = scale(2/srcW, -2/srcH) * world + the src-rect-sourced offset
 *
 * Column-major, each column padded to 4 floats (the house convention of the
 * layer-quad packing, minus the local offset/content-scale folds that live in
 * this shader's bounds_rect instead). `colorSrgb` converts to linear per
 * channel; `opacity` rides the vec4's alpha so the fragment multiplies the
 * weight against it directly.
 */
export function packMaskTintUniform(
  target: Float32Array,
  targetUint: Uint32Array,
  viewTransform: Mat3,
  layerTransform: Mat3,
  boundsRect: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
  colorSrgb: readonly [number, number, number],
  opacity: number,
  flags: number,
  viewport: MaskTintViewport,
): void {
  const s = MASK_TINT_UNIFORM_SLOTS;
  const srcW = Math.max(1, viewport.w);
  const srcH = Math.max(1, viewport.h);
  // sx/sy map document px to NDC [-1, 1] with Y pointing up (the composite
  // target's top-left origin convention).
  const sx = 2.0 / srcW;
  const sy = -2.0 / srcH;
  const ox = -1.0 - (2.0 * viewport.x) / srcW;
  const oy = 1.0 + (2.0 * viewport.y) / srcH;

  // C = view ∘ layer (apply the layer transform first). House affine layout:
  // x' = a*x + c*y + tx, y' = b*x + d*y + ty.
  const a = viewTransform.a * layerTransform.a + viewTransform.c * layerTransform.b;
  const b = viewTransform.b * layerTransform.a + viewTransform.d * layerTransform.b;
  const c = viewTransform.a * layerTransform.c + viewTransform.c * layerTransform.d;
  const d = viewTransform.b * layerTransform.c + viewTransform.d * layerTransform.d;
  const tx = viewTransform.a * layerTransform.tx + viewTransform.c * layerTransform.ty + viewTransform.tx;
  const ty = viewTransform.b * layerTransform.tx + viewTransform.d * layerTransform.ty + viewTransform.ty;

  // Column 0: [sx * a, sy * b, 0, pad]
  target[s.mvpCol0] = sx * a;
  target[s.mvpCol0 + 1] = sy * b;
  target[s.mvpCol0 + 2] = 0.0;
  target[s.mvpCol0 + 3] = 0.0;
  // Column 1: [sx * c, sy * d, 0, pad]
  target[s.mvpCol1] = sx * c;
  target[s.mvpCol1 + 1] = sy * d;
  target[s.mvpCol1 + 2] = 0.0;
  target[s.mvpCol1 + 3] = 0.0;
  // Column 2: [sx * tx + ox, sy * ty + oy, 1, pad]
  target[s.mvpCol2] = sx * tx + ox;
  target[s.mvpCol2 + 1] = sy * ty + oy;
  target[s.mvpCol2 + 2] = 1.0;
  target[s.mvpCol2 + 3] = 0.0;

  // bounds_rect: vec4<f32> (x, y, w, h) in layer-local logical px
  target[s.boundsRect] = boundsRect.x;
  target[s.boundsRect + 1] = boundsRect.y;
  target[s.boundsRect + 2] = boundsRect.w;
  target[s.boundsRect + 3] = boundsRect.h;

  // color: vec4<f32> — LINEAR rgb (converted from the sRGB-authored triple
  // once, here) with the peak opacity in alpha.
  target[s.color] = srgbToLinear(colorSrgb[0]);
  target[s.color + 1] = srgbToLinear(colorSrgb[1]);
  target[s.color + 2] = srgbToLinear(colorSrgb[2]);
  target[s.color + 3] = Math.min(1, Math.max(0, opacity));

  // flags: u32 at slot 20; slots 21..23 are the 12-byte tail pad (zero).
  targetUint[s.flags] = flags >>> 0;
  targetUint[s.flags + 1] = 0;
  targetUint[s.flags + 2] = 0;
  targetUint[s.flags + 3] = 0;
}

// ─── WGSL ────────────────────────────────────────────────────────────────────

/**
 * WGSL for the mask-coverage-tint overlay pipeline. Bindings (group 0):
 *   0 — MaskTintUniforms (per-draw, dynamic-offset ring slot)
 *   1 — mask_samp : filtering sampler (soft mask edges stay visible when the
 *       overlay quad magnifies the resident bitmap)
 *   2 — mask_tex  : texture_2d<f32> (the mask's resident coverage texture)
 *
 * The fragment outputs PREMULTIPLIED src-over; the pipeline pairs it with the
 * one / one-minus-src-alpha blend so the wash accumulates correctly over the
 * already-composited canvas.
 */
export const MASK_TINT_WGSL = /* wgsl */ `
struct MaskTintUniforms {
  mvp         : mat3x3<f32>,  // unit-quad-over-bounds to clip space, column-major
  bounds_rect : vec4<f32>,    // x, y, w, h in layer-local logical px
  color       : vec4<f32>,    // LINEAR rgb, peak opacity in a
  flags       : u32,          // bit0: weight from alpha channel
                              // bit1: invert weight (1 - w)
                              // bit2: binarize at 0.5 (hard edge)
  pad0        : u32,
  pad1        : u32,
  pad2        : u32,
};

@group(0) @binding(0) var<uniform> u : MaskTintUniforms;
@group(0) @binding(1) var mask_samp : sampler;
@group(0) @binding(2) var mask_tex : texture_2d<f32>;

struct VSInput {
  @location(0) pos : vec2<f32>,
  @location(1) uv : vec2<f32>,
};

struct VSOut {
  @builtin(position) clip_pos : vec4<f32>,
  @location(0) uv : vec2<f32>,
};

@vertex
fn vs_main(in : VSInput) -> VSOut {
  var out : VSOut;
  // Expand the shared unit quad to the mask bounds rect (layer-local px),
  // then apply the packed camera-times-layer matrix. Same convention as the
  // layer quad: p = m * vec3(local, 1).
  let local = u.bounds_rect.xy + in.pos * u.bounds_rect.zw;
  let p = u.mvp * vec3<f32>(local, 1.0);
  out.clip_pos = vec4<f32>(p.xy, 0.0, 1.0);
  out.uv = in.pos;
  return out;
}

@fragment
fn fs_main(in : VSOut) -> @location(0) vec4<f32> {
  let texel = textureSample(mask_tex, mask_samp, in.uv);
  // Channel gate: red by default (both batch-1 mask families fold their
  // weight into red at upload time); the alpha branch is reserved for the
  // later rgba8unorm coverage families.
  var w = select(texel.r, texel.a, (u.flags & 1u) != 0u);
  // Bitmap-mask polarity: the record textures boot all-white and the brush
  // paints toward zero, so the painted weight is the inverse of the texel.
  if ((u.flags & 2u) != 0u) {
    w = 1.0 - w;
  }
  // Hard records binarize at the midpoint (the 1-bit pencil edge).
  if ((u.flags & 4u) != 0u) {
    w = step(0.5, w);
  }
  // Premultiplied src-over output: alpha is proportional to the painted
  // weight, capped at the desc's peak opacity carried in color.a.
  let a = clamp(w, 0.0, 1.0) * u.color.a;
  return vec4<f32>(u.color.rgb * a, a);
}
`;
