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
 * retouchStampCompose.ts — Pointwise blur/sharpen STAMP COMPOSE compute pass
 * (the third dispatch of each retouch stamp; Pass 1/2 are the separable
 * Gaussian of `shaders/gaussian`).
 *
 * COLOR DOMAIN DISCIPLINE (hard contract, no exceptions)
 * ------------------------------------------------------
 * Every texture in the stamp pipeline — the working base (`work_tex`), the
 * Gaussian output (`blur_tex`) and the per-stroke accumulation (`accum_tex`)
 * — holds PREMULTIPLIED LINEAR-light rgba16float. The compose reads and
 * writes all of them in that domain: a transparent texel has rgb == 0 by
 * construction, so "color without alpha" (the historical gray-fog / black-
 * halo artifact family) is unrepresentable. The only straight-alpha moment
 * is the SHARPEN inner math, which un-premultiplies, applies the relational
 * soft-limit unsharp, and re-premultiplies before any blend — see
 * `sharpenEffect` below and the TS mirror {@link sharpenEffectPremul}.
 *
 * PASS-3 READ/WRITE RULE
 * ----------------------
 * This pass reads `work_tex` / `accum_tex` POINTWISE ONLY (one
 * `textureLoad` at its own texel) and writes to SEPARATE output storage
 * textures (`work_out` / `accum_out`). The caller ping-pongs the pairs so
 * the written textures become the next stamp's sources. WebGPU forbids
 * binding one texture as both a sampled input and a storage output in the
 * same pass, and `texture_storage_2d<..., read_write>` is only spec-supported
 * for the r32* formats (NOT rgba16float) — so same-texel in-place update of
 * an rgba16float texture inside one dispatch is impossible by validation,
 * not merely discouraged. The ping-pong gives identical pointwise semantics
 * with zero same-dispatch read/write hazard, and neighborhood reads happen
 * exclusively on `blur_tex` (the Gaussian passes' product), never on a
 * texture this pass writes.
 *
 * BLEND MATH (both outputs premultiplied)
 * ---------------------------------------
 *   wEff  = w * src.a          where w = (1 - smoothstep(radius*hardness,
 *                                       radius, dist)) * footprint
 *   work  = src*(1 - wEff) + effect*wEff
 *   accum.rgb += effect.rgb * wEff
 *   accum.a   += src.a * wEff
 *
 * `wEff = w * src.a` is the second transparent-region guard: even if the
 * Gaussian drags non-zero premultiplied rgb across an alpha=0 rim (its
 * natural feathering), the write is multiplied by src.a and stays exactly
 * zero where the base is transparent. `accum` is a plain premultiplied SUM —
 * commutative, order-independent across stamps, and its rgb/a are always
 * paired from the same source, so the readback exit's un-premultiply can
 * never invent color where alpha is zero.
 *
 * SHARPEN (relational soft-limit unsharp, scalar, hue-preserving) — the GPU
 * mirror of the CPU fallback kernel (`RetouchOverlay/stroke/blurSharpen/
 * convKernel.ts`), sharing its constants (L0 / kRel / sigma) so both tracks
 * cannot drift:
 *   c_src  = src.rgb / max(src.a, eps)   (straight)
 *   c_blur = blur.rgb / max(src.a, eps)
 *   d      = c_src - c_blur
 *   Y      = luma(c_src);  dY = luma(d)
 *   L      = L0 + kRel * Y               (budget grows with brightness)
 *   sLimit = L / (L + |dY|)              (soft limit in (0,1])
 *   sNeg   = min over descending channels (c.ch / |d.ch|), capped at 1
 *   s      = min(sLimit, sNeg)           (ONE scalar for all channels)
 *   effect = c_src + strength * s * d    (equal-ratio -> hue preserved)
 * then effect is re-premultiplied by src.a and fed into the blend above.
 *
 * @module core/engine/gpu/shaders/retouchStampCompose
 */

import { COLORSPACE_WGSL } from './colorspace';

/** Workgroup edge for the 2D-tiled compose dispatch (ceil(roi/8) per axis). */
export const RETOUCH_STAMP_COMPOSE_WORKGROUP = 8;

/** `mode` selector: mix toward the blurred color (premultiplied). */
export const RETOUCH_COMPOSE_MODE_BLUR = 0;
/** `mode` selector: relational soft-limit unsharp on straight color. */
export const RETOUCH_COMPOSE_MODE_SHARPEN = 1;

/**
 * Relational clamp floor of the sharpen soft limit — MUST stay equal to the
 * CPU kernel's `SHARPEN_L0` (the parity test pins the pair).
 */
export const RETOUCH_SHARPEN_L0 = 0.006;
/** Sharpen relational budget slope — MUST stay equal to CPU `SHARPEN_K_REL`. */
export const RETOUCH_SHARPEN_K_REL = 0.04;
/**
 * Fixed sharpen Gaussian sigma — MUST stay equal to CPU `SHARPEN_SIGMA` so
 * both tracks sharpen the same frequency band.
 */
export const RETOUCH_SHARPEN_SIGMA = 2.5;
/** Straight-color guard below which a texel contributes nothing (CPU parity). */
export const RETOUCH_STAMP_ALPHA_EPS = 1e-6;

/**
 * Rec.709 luma weights of the sharpen limiter. Fixed constants (hue
 * preservation only needs consistent weights, not colorimetric accuracy) —
 * identical to the CPU kernel's `SHARPEN_LUMA_WEIGHTS`.
 */
export const RETOUCH_SHARPEN_LUMA_WEIGHTS = [0.2126, 0.7152, 0.0722] as const;

/**
 * `RetouchStampComposeUniforms` size in bytes: roi_origin vec2<i32> (8) +
 * roi_dims vec2<u32> (8) + stamp_center vec2<f32> (8) + radius/hardness/
 * footprint/mode/strength f32 (20) + footprint_grid u32 (4) + patch_side u32
 * (4) + 1 x f32 pad (4) = 56, rounded to the struct's 16-byte uniform
 * alignment = 64. Total 64.
 */
export const RETOUCH_STAMP_COMPOSE_UNIFORM_BUFFER_SIZE = 64;

/** Number of 4-byte slots in `RetouchStampComposeUniforms`. */
export const RETOUCH_STAMP_COMPOSE_UNIFORM_FLOATS = RETOUCH_STAMP_COMPOSE_UNIFORM_BUFFER_SIZE / 4;

/** Uniform slot indices (floats) — pinned by the layout unit test. */
export const RETOUCH_COMPOSE_UNIFORM_SLOTS = {
  roiOrigin: 0,
  roiDims: 2,
  stampCenter: 4,
  radius: 6,
  hardness: 7,
  footprint: 8,
  mode: 9,
  strength: 10,
  /** u32 flag: 1 = sample the footprint grid texture, 0 = scalar footprint. */
  footprintGrid: 11,
  /** u32 footprint grid side in texels (valid only when footprintGrid == 1). */
  patchSide: 12,
} as const;

export interface RetouchStampComposeUniformParams {
  /** ROI top-left, canvas texels (integral). */
  readonly roiX: number;
  readonly roiY: number;
  /** ROI size in texels (integral, >= 1). */
  readonly roiW: number;
  readonly roiH: number;
  /** Stamp center, CANVAS texel space (texel centers at +0.5). */
  readonly centerX: number;
  readonly centerY: number;
  /** Brush radius in canvas texels. */
  readonly radius: number;
  /** Feather plateau fraction in [0,1]: fully opaque inside radius*hardness. */
  readonly hardness: number;
  /** Scalar footprint multiply in [0,1] (ignored when `footprintGrid` is 1). */
  readonly footprint: number;
  /** {@link RETOUCH_COMPOSE_MODE_BLUR} | {@link RETOUCH_COMPOSE_MODE_SHARPEN}. */
  readonly mode: number;
  /** Effect strength in [0,1]. */
  readonly strength: number;
  /** 1 = sample the footprint grid texture per texel, 0 = scalar footprint. */
  readonly footprintGrid?: number;
  /** Footprint grid side in texels (required when `footprintGrid` is 1). */
  readonly patchSide?: number;
}

/**
 * Pack `RetouchStampComposeUniforms` into a float array sized for one uniform
 * buffer upload. Slot order MUST match the WGSL struct field order — the
 * layout test walks every slot.
 */
export function packRetouchStampComposeUniform(p: RetouchStampComposeUniformParams): Float32Array {
  const out = new Float32Array(RETOUCH_STAMP_COMPOSE_UNIFORM_FLOATS);
  out[RETOUCH_COMPOSE_UNIFORM_SLOTS.roiOrigin] = p.roiX;
  out[RETOUCH_COMPOSE_UNIFORM_SLOTS.roiOrigin + 1] = p.roiY;
  out[RETOUCH_COMPOSE_UNIFORM_SLOTS.roiDims] = Math.max(1, p.roiW | 0);
  out[RETOUCH_COMPOSE_UNIFORM_SLOTS.roiDims + 1] = Math.max(1, p.roiH | 0);
  out[RETOUCH_COMPOSE_UNIFORM_SLOTS.stampCenter] = p.centerX;
  out[RETOUCH_COMPOSE_UNIFORM_SLOTS.stampCenter + 1] = p.centerY;
  out[RETOUCH_COMPOSE_UNIFORM_SLOTS.radius] = Math.max(0, p.radius);
  out[RETOUCH_COMPOSE_UNIFORM_SLOTS.hardness] = Math.min(1, Math.max(0, p.hardness));
  out[RETOUCH_COMPOSE_UNIFORM_SLOTS.footprint] = Math.min(1, Math.max(0, p.footprint));
  out[RETOUCH_COMPOSE_UNIFORM_SLOTS.mode] = p.mode === RETOUCH_COMPOSE_MODE_SHARPEN ? 1 : 0;
  out[RETOUCH_COMPOSE_UNIFORM_SLOTS.strength] = Math.min(1, Math.max(0, p.strength));
  out[RETOUCH_COMPOSE_UNIFORM_SLOTS.footprintGrid] = p.footprintGrid === 1 ? 1 : 0;
  out[RETOUCH_COMPOSE_UNIFORM_SLOTS.patchSide] = Math.max(0, p.patchSide ?? 0) | 0;
  return out;
}

// ─── Pure TS mirror of the compose math (the golden-test authority) ─────────

export type Texel = readonly [number, number, number, number];

/** CSS-style smoothstep clamped to [0,1] (the WGSL builtin's definition). */
function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * Radial stamp weight: fully opaque inside `radius * hardness`, smoothstep
 * to exactly 0 at `radius`, multiplied by the footprint. This is the `w`
 * of the blend formulas; the effective blend factor is `w * src.a`.
 */
export function stampWeight(dist: number, radius: number, hardness: number, footprint: number): number {
  if (dist >= radius) return 0;
  return (1 - smoothstep(radius * hardness, radius, dist)) * Math.min(1, Math.max(0, footprint));
}

function luma(c: Texel): number {
  return RETOUCH_SHARPEN_LUMA_WEIGHTS[0] * c[0] +
    RETOUCH_SHARPEN_LUMA_WEIGHTS[1] * c[1] +
    RETOUCH_SHARPEN_LUMA_WEIGHTS[2] * c[2];
}

/**
 * TS mirror of the WGSL `sharpenEffect`: relational soft-limit unsharp on
 * STRAIGHT color derived from premultiplied inputs, re-premultiplied by the
 * SOURCE alpha (the effect lives only where the base has coverage). One
 * scalar `s` scales every channel equally, so hue is preserved by
 * construction.
 */
export function sharpenEffectPremul(src: Texel, blur: Texel, strength: number): Texel {
  const invA = 1 / Math.max(src[3], RETOUCH_STAMP_ALPHA_EPS);
  const srcS: Texel = [src[0] * invA, src[1] * invA, src[2] * invA, src[3]];
  const blurS: Texel = [blur[0] * invA, blur[1] * invA, blur[2] * invA, src[3]];
  const d = [srcS[0] - blurS[0], srcS[1] - blurS[1], srcS[2] - blurS[2]];
  const y = luma(srcS);
  const dY = luma([d[0], d[1], d[2], src[3]]);
  const l = RETOUCH_SHARPEN_L0 + RETOUCH_SHARPEN_K_REL * y;
  const sLimit = l / (l + Math.abs(dY));
  let sNeg = Infinity;
  if (d[0] < 0 && d[0] < -1e-12) sNeg = Math.min(sNeg, srcS[0] / -d[0]);
  if (d[1] < 0 && d[1] < -1e-12) sNeg = Math.min(sNeg, srcS[1] / -d[1]);
  if (d[2] < 0 && d[2] < -1e-12) sNeg = Math.min(sNeg, srcS[2] / -d[2]);
  const s = Math.min(sLimit, sNeg, 1);
  const k = strength * s;
  return [
    (srcS[0] + k * d[0]) * src[3],
    (srcS[1] + k * d[1]) * src[3],
    (srcS[2] + k * d[2]) * src[3],
    src[3],
  ];
}

export interface ComposedTexel {
  /** Updated premultiplied working-base texel (ping-pong write). */
  readonly work: Texel;
  /** Updated premultiplied stroke-accumulation texel (ping-pong write). */
  readonly accum: Texel;
}

/**
 * TS mirror of the WGSL `cs_retouch_stamp_compose` body for ONE texel: the
 * premultiplied work blend and the premultiplied sum accumulation, with the
 * sharpen effect substituted for `blur` in sharpen mode. The golden tests
 * re-derive these values independently from the blend definitions.
 */
export function composeStampTexel(
  src: Texel,
  blur: Texel,
  w: number,
  mode: number,
  strength: number,
): ComposedTexel {
  const wEff = w * src[3];
  const effect: Texel = mode === RETOUCH_COMPOSE_MODE_SHARPEN
    ? sharpenEffectPremul(src, blur, strength)
    : blur;
  const work: Texel = [
    src[0] * (1 - wEff) + effect[0] * wEff,
    src[1] * (1 - wEff) + effect[1] * wEff,
    src[2] * (1 - wEff) + effect[2] * wEff,
    src[3] * (1 - wEff) + effect[3] * wEff,
  ];
  const accum: Texel = [
    wEff === 0 ? 0 : effect[0] * wEff,
    wEff === 0 ? 0 : effect[1] * wEff,
    wEff === 0 ? 0 : effect[2] * wEff,
    src[3] * wEff,
  ];
  return { work, accum };
}

// ─── Stamp ROI geometry ─────────────────────────────────────────────────────

export interface IntBox {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/**
 * Stamp ROI = the stamp box expanded by the kernel reach on every side,
 * clamped to the canvas (integral). The Gaussian passes filter exactly this
 * window; the expansion guarantees every stamp texel sees a full kernel
 * window even at the stamp rim, and the clamp keeps GPU reads in bounds at
 * the canvas edge (the Gaussian pass clamps its halo there).
 */
export function resolveStampRoi(
  stampBox: IntBox,
  pad: number,
  canvas: { readonly w: number; readonly h: number },
): IntBox {
  const x0 = Math.max(0, Math.floor(stampBox.x - pad));
  const y0 = Math.max(0, Math.floor(stampBox.y - pad));
  const x1 = Math.min(canvas.w, Math.ceil(stampBox.x + stampBox.w + pad));
  const y1 = Math.min(canvas.h, Math.ceil(stampBox.y + stampBox.h + pad));
  return { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) };
}

// ─── WGSL ───────────────────────────────────────────────────────────────────

/**
 * WGSL for the compose pass. Bindings (group 0):
 *   0 — `RetouchStampComposeUniforms`
 *   1 — `work_tex`  : `texture_2d<f32>`  (premul base; POINTWISE read only)
 *   2 — `blur_tex`  : `texture_2d<f32>`  (Gaussian ROI; the only neighborhood source)
 *   3 — `accum_tex` : `texture_2d<f32>`  (premul accumulation; POINTWISE read only)
 *   4 — `work_out`  : `texture_storage_2d<rgba16float, write>` (canvas-sized ping-pong)
 *   5 — `accum_out` : `texture_storage_2d<rgba16float, write>` (canvas-sized ping-pong)
 *   6 — `fp_tex`    : `texture_2d<f32>`  (footprint grid, POINTWISE; 1x1 white when unused)
 *
 * DISPATCH CONTRACT: a plain 2D grid, `ceil(roiW/8) x ceil(roiH/8)`
 * workgroups; every invocation guards against `roi_dims`. Output texel (gid)
 * maps to canvas texel `roi_origin + gid`; the caller binds CANVAS-sized
 * ping-pong textures and the outputs are stored at the canvas texel.
 */
export function buildRetouchStampComposeWgsl(): string {
  return COLORSPACE_WGSL + /* wgsl */ `
struct RetouchStampComposeUniforms {
  roi_origin     : vec2<i32>,  // ROI top-left in canvas texels
  roi_dims       : vec2<u32>,  // ROI size in texels
  stamp_center   : vec2<f32>,  // brush center, canvas texel space
  radius         : f32,
  hardness       : f32,
  footprint      : f32,        // scalar multiply (ignored when footprint_grid == 1u)
  mode           : u32,        // 0 = blur, 1 = sharpen
  strength       : f32,
  footprint_grid : u32,        // 1 = sample fp_tex per texel, 0 = scalar footprint
  patch_side     : u32,        // footprint grid side in texels
  _pad0          : f32,
};

@group(0) @binding(0) var<uniform> u : RetouchStampComposeUniforms;
@group(0) @binding(1) var work_tex : texture_2d<f32>;
@group(0) @binding(2) var blur_tex : texture_2d<f32>;
@group(0) @binding(3) var accum_tex : texture_2d<f32>;
@group(0) @binding(4) var work_out : texture_storage_2d<rgba16float, write>;
@group(0) @binding(5) var accum_out : texture_storage_2d<rgba16float, write>;
@group(0) @binding(6) var fp_tex : texture_2d<f32>;

// Footprint weight: the texture-tip density grid REPLACES the scalar
// footprint when active (mirroring the CPU convKernel contract); grid texels
// outside the stamp patch contribute zero weight.
fn stamp_footprint(canvas_xy : vec2<i32>) -> f32 {
  if (u.footprint_grid == 0u) {
    return u.footprint;
  }
  let grid_origin = vec2<i32>(floor(u.stamp_center - vec2<f32>(u.radius)));
  let gc = canvas_xy - grid_origin;
  if (gc.x < 0 || gc.y < 0 || gc.x >= i32(u.patch_side) || gc.y >= i32(u.patch_side)) {
    return 0.0;
  }
  return textureLoad(fp_tex, gc, 0).r;
}

// Relational soft-limit unsharp on STRAIGHT color, re-premultiplied by the
// SOURCE alpha. One scalar s scales all channels equally -> hue preserved.
// The luma weights / constants mirror the CPU kernel exactly (pinned by test).
fn sharpen_effect(src : vec4<f32>, blur : vec4<f32>) -> vec4<f32> {
  let inv_a = 1.0 / max(src.a, ${RETOUCH_STAMP_ALPHA_EPS});
  let c_src = src.rgb * inv_a;
  let c_blur = blur.rgb * inv_a;
  let d = c_src - c_blur;
  let y = dot(c_src, vec3<f32>(${RETOUCH_SHARPEN_LUMA_WEIGHTS[0]}, ${RETOUCH_SHARPEN_LUMA_WEIGHTS[1]}, ${RETOUCH_SHARPEN_LUMA_WEIGHTS[2]}));
  let d_y = dot(d, vec3<f32>(${RETOUCH_SHARPEN_LUMA_WEIGHTS[0]}, ${RETOUCH_SHARPEN_LUMA_WEIGHTS[1]}, ${RETOUCH_SHARPEN_LUMA_WEIGHTS[2]}));
  let l = ${RETOUCH_SHARPEN_L0} + ${RETOUCH_SHARPEN_K_REL} * y;
  let s_limit = l / (l + abs(d_y));
  var s_neg = 3.4e38;
  if (d.r < 0.0) { s_neg = min(s_neg, c_src.r / max(-d.r, 1e-12)); }
  if (d.g < 0.0) { s_neg = min(s_neg, c_src.g / max(-d.g, 1e-12)); }
  if (d.b < 0.0) { s_neg = min(s_neg, c_src.b / max(-d.b, 1e-12)); }
  let s = min(s_limit, min(s_neg, 1.0));
  let effect_straight = c_src + u.strength * s * d;
  return vec4<f32>(effect_straight * src.a, src.a);
}

@compute @workgroup_size(${RETOUCH_STAMP_COMPOSE_WORKGROUP}, ${RETOUCH_STAMP_COMPOSE_WORKGROUP}, 1)
fn cs_retouch_stamp_compose(@builtin(global_invocation_id) gid : vec3<u32>) {
  if (gid.x >= u.roi_dims.x || gid.y >= u.roi_dims.y) {
    return;
  }
  let roi_xy = vec2<i32>(gid.xy);
  let canvas_xy = u.roi_origin + roi_xy;
  // POINTWISE reads only: each texture is loaded at exactly one texel per
  // invocation, and no texture written below is ever neighborhood-sampled
  // here (the Gaussian halo lives entirely in blur_tex).
  let src = textureLoad(work_tex, canvas_xy, 0);
  let blur = textureLoad(blur_tex, roi_xy, 0);
  let accum = textureLoad(accum_tex, canvas_xy, 0);

  let d = length(vec2<f32>(canvas_xy) + vec2<f32>(0.5) - u.stamp_center);
  var w = 0.0;
  if (d < u.radius) {
    w = (1.0 - smoothstep(u.radius * u.hardness, u.radius, d)) * stamp_footprint(canvas_xy);
  }
  let w_eff = w * src.a;

  var effect = blur;
  if (u.mode == 1u) {
    effect = sharpen_effect(src, blur);
  }

  // Premultiplied work blend (rgb and a in the same premultiplied domain).
  let work_new = src * (1.0 - w_eff) + effect * w_eff;
  // Premultiplied SUM accumulation: commutative across stamps, rgb/a always
  // paired from the same product, alpha gated by src.a.
  let accum_new = accum + vec4<f32>(effect.rgb * w_eff, src.a * w_eff);

  // The ping-pong outputs are CANVAS-sized: stores land at the canvas texel,
  // not the ROI-local coordinate (an ROI-local store would write the top-left
  // corner of the canvas texture and corrupt the next stamp's source).
  textureStore(work_out, canvas_xy, work_new);
  textureStore(accum_out, canvas_xy, accum_new);
}
`;
}

/** Default-format module source (stable string for structural guards). */
export const RETOUCH_STAMP_COMPOSE_WGSL = buildRetouchStampComposeWgsl();
