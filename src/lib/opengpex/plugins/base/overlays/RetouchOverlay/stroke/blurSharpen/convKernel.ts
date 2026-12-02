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
 * Blur / Sharpen Stamp Kernels — linear-light float track of the retouch
 * family's convolution stamps.
 *
 * COLOR DOMAIN (single source of truth for both the CPU fallback and — via
 * this exact formula — the future GPU compose pass):
 * - Input is a STRAIGHT, LINEAR-light float RGBA buffer (the capture base is
 *   premultiplied linear; the session un-premultiplies it before it lands
 *   here). RGB carries linear headroom (values may exceed 1.0); alpha is
 *   [0,1]. NO sRGB encoding anywhere inside the kernel.
 * - The convolution runs in PREMULTIPLIED linear (rgb*a convolved alongside
 *   a) so transparent neighbors cannot smear invisible black into visible
 *   color; every combine step then works on UN-premultiplied straight colors.
 * - Output is a straight linear float patch. Values are deliberately NOT
 *   clamped to [0,1]: over-range linear headroom must survive to the commit
 *   encoder (blacking out HDR/over-range pixels here was the historical bug).
 *
 * PARAMETER SEMANTICS:
 * - `sigma` is the blur Gaussian sigma in source-buffer pixels; the separable
 *   box kernel radius is derived as ceil(3*sigma) (the standard box
 *   approximation reach). Sharpen carries NO user radius: it runs at a fixed
 *   internal sigma so its sharpening frequency band never forks per mode.
 * - `hardness` is the feather plateau: alpha stays fully opaque inside
 *   `hardness * radius`, then smoothsteps to exactly 0 at the rim. It aligns
 *   with the clone kernel's hardness vocabulary (default 0.75).
 * - Stamp placement is the session's ArcLengthFollower job (spacing = 25% of
 *   the diameter); the kernel itself stays geometry-pure per stamp.
 *
 * SHARPEN MATH (relational soft-limit unsharp, scalar hue-preserving):
 *   c_src  = straight source color (linear)
 *   c_blur = straight blurred color (linear)
 *   d      = c_src - c_blur                    // per-channel high-frequency difference
 *   Y      = luminance(c_src)                  // workspace luma weights
 *   dY     = luminance(d)                      // scalar luma-domain difference
 *   L      = L0 + kRel * Y                     // relational clamp budget, grows with brightness
 *   sLimit = L / (L + |dY|)                    // soft limit in (0,1]
 *   sNeg   = min over channels( c.ch / |d.ch| where d.ch < 0 )   // lower-bound guard <= 1
 *   s      = min(sLimit, sNeg)                 // ONE scalar for all channels
 *   effect = c_src + strength * s * d          // equal-ratio scaling -> hue preserved
 * Properties this construction guarantees (and the golden tests pin):
 *   1. Uniform regions unchanged (d = 0 gives s = 1, effect = c_src).
 *   2. No negative channel output (sNeg bounds each descending channel's step
 *      at its own distance to zero, and strength <= 1 keeps it).
 *   3. Overshoot bounded (the luma delta is capped near strength * L).
 *   4. Hue preserved (one scalar scales all three channels equally).
 *
 * Implementation contract (mirrors healKernel.ts):
 * - Pure CPU on plain float buffers, DOM-free, unit testable without canvas.
 * - Fully deterministic: no RNG; identical inputs produce identical patches.
 * - Reentrant: all working buffers are local to a call.
 * - The convolution runs on a patch square EXPANDED by the kernel radius on
 *   every side, so interior stamp pixels see a full kernel even at the rim.
 * - The outer-rim feather (opaque inside hardness*r, ramping to exactly 0 at
 *   r) matches the sibling kernels so the session's source-over composite
 *   melts stamps into the backdrop without a hard seam.
 */

import type { FloatPatch, RgbaFloatBuffer } from '../shared/tiledBuffer';

/** Relational clamp floor (linear-light units; ~1.5/255 of middle-gray headroom). */
export const SHARPEN_L0 = 0.006;

/** Relational clamp slope: the budget grows with local luminance. */
export const SHARPEN_K_REL = 0.04;

/** Fixed sharpen blur sigma (no user radius; identical on CPU and GPU tracks). */
export const SHARPEN_SIGMA = 2.5;

/** Workspace luminance weights (Rec.709 luma; hue preservation only needs fixed weights). */
export const SHARPEN_LUMA_WEIGHTS = [0.2126, 0.7152, 0.0722] as const;

/** Hardness plateau shared with the clone kernel vocabulary. */
export const DEFAULT_CONV_HARDNESS = 0.75;

/** Box kernel radius hard cap (guards pathological slider input; sigma 20 -> 60 <= cap). */
export const MAX_CONV_KERNEL_RADIUS = 64;

/** Box radius derived from sigma: the standard 3-sigma reach. */
export function convKernelRadiusForSigma(sigma: number): number {
  return Math.min(MAX_CONV_KERNEL_RADIUS, Math.max(1, Math.ceil(3 * Math.max(0, sigma))));
}

export interface ConvStampParams {
  /** STRAIGHT linear-light float source the stamp samples from (may contain earlier stamps). */
  source: RgbaFloatBuffer;
  /** Stamp center, in the SOURCE buffer's coordinate space. */
  cx: number;
  cy: number;
  /** Stamp (brush) radius in source-buffer pixels. */
  radius: number;
  /**
   * Blur Gaussian sigma in source-buffer pixels. Ignored by `sharpenStamp`,
   * which pins SHARPEN_SIGMA internally so the frequency band never forks.
   */
  sigma: number;
  /** Effect strength in [0, 1]: blur = mix toward blurred; sharpen = unsharp coefficient. */
  strength: number;
  /** Feather plateau fraction in [0,1]: opaque inside hardness*radius (default 0.75). */
  hardness?: number;
  /**
   * Texture-stamp brush footprint: `side x side` normalized tip density
   * (0..1) sampled at THIS patch's resolution. Absent, or a side mismatch
   * with the patch (stale session state), = pure radial falloff, bit-identical.
   */
  footprint?: { data: Float32Array; side: number };
}

/** Smoothstep in [0,1] over edge0..edge1 (clamped). Same curve as CSS easing. */
function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/** Workspace luminance of a straight linear RGB triple. */
function luma(r: number, g: number, b: number): number {
  return SHARPEN_LUMA_WEIGHTS[0] * r + SHARPEN_LUMA_WEIGHTS[1] * g + SHARPEN_LUMA_WEIGHTS[2] * b;
}

/**
 * One in-place separable box pass over a premultiplied linear Float32 field
 * (4 channels per cell) on a side x side grid, horizontally then vertically
 * with a running-sum window — O(cells) regardless of radius. Clamped edges
 * keep the window full at borders so energy is conserved on constant input.
 */
function boxBlurPremultiplied(field: Float32Array, side: number, radius: number): void {
  if (radius < 1) return;
  const tmp = new Float32Array(field.length);
  const norm = 1 / (2 * radius + 1);
  for (let y = 0; y < side; y++) {
    const row = y * side;
    for (let ch = 0; ch < 4; ch++) {
      let sum = 0;
      for (let k = -radius; k <= radius; k++) {
        const xx = Math.min(side - 1, Math.max(0, k));
        sum += field[(row + xx) * 4 + ch];
      }
      for (let x = 0; x < side; x++) {
        tmp[(row + x) * 4 + ch] = sum * norm;
        const xOut = Math.min(side - 1, Math.max(0, x - radius));
        const xIn = Math.min(side - 1, Math.max(0, x + radius + 1));
        sum += field[(row + xIn) * 4 + ch] - field[(row + xOut) * 4 + ch];
      }
    }
  }
  for (let x = 0; x < side; x++) {
    for (let ch = 0; ch < 4; ch++) {
      let sum = 0;
      for (let k = -radius; k <= radius; k++) {
        const yy = Math.min(side - 1, Math.max(0, k));
        sum += tmp[(yy * side + x) * 4 + ch];
      }
      for (let y = 0; y < side; y++) {
        field[(y * side + x) * 4 + ch] = sum * norm;
        const yOut = Math.min(side - 1, Math.max(0, y - radius));
        const yIn = Math.min(side - 1, Math.max(0, y + radius + 1));
        sum += tmp[(yIn * side + x) * 4 + ch] - tmp[(yOut * side + x) * 4 + ch];
      }
    }
  }
}

/**
 * Samples the source patch square (side = 2*(half + ext)) into a premultiplied
 * linear Float32 field (RGBA per cell). Out-of-bounds and transparent pixels
 * enter the convolution at zero premultiplied weight; the un-premultiply step
 * below removes their color influence where alpha survives.
 */
function samplePremultipliedLinear(
  source: RgbaFloatBuffer,
  cx: number,
  cy: number,
  half: number,
  ext: number,
): { field: Float32Array; side: number } {
  const side = (half + ext) * 2;
  const field = new Float32Array(side * side * 4);
  const x0 = Math.round(cx) - half - ext;
  const y0 = Math.round(cy) - half - ext;
  for (let y = 0; y < side; y++) {
    const sy = Math.min(source.height - 1, Math.max(0, y0 + y));
    for (let x = 0; x < side; x++) {
      const sx = Math.min(source.width - 1, Math.max(0, x0 + x));
      const si = (sy * source.width + sx) * 4;
      const a = Math.min(1, Math.max(0, source.data[si + 3]));
      const b = (y * side + x) * 4;
      field[b] = source.data[si] * a;
      field[b + 1] = source.data[si + 1] * a;
      field[b + 2] = source.data[si + 2] * a;
      field[b + 3] = a;
    }
  }
  return { field, side };
}

/** The relational soft-limit sharpen combine (the CPU/GPU shared authority). */
function sharpenCombine(
  srcR: number, srcG: number, srcB: number,
  blurR: number, blurG: number, blurB: number,
  strength: number,
): [number, number, number] {
  const dR = srcR - blurR;
  const dG = srcG - blurG;
  const dB = srcB - blurB;
  const y = luma(srcR, srcG, srcB);
  const dY = luma(dR, dG, dB);
  const l = SHARPEN_L0 + SHARPEN_K_REL * y;
  const sLimit = l / (l + Math.abs(dY));
  // Lower-bound guard: for each descending channel, how much of d can be
  // applied before that channel hits zero. Absent descending channels leave
  // the guard unconstrained (+Infinity).
  let sNeg = Infinity;
  if (dR < 0 && dR < -1e-12) sNeg = Math.min(sNeg, srcR / -dR);
  if (dG < 0 && dG < -1e-12) sNeg = Math.min(sNeg, srcG / -dG);
  if (dB < 0 && dB < -1e-12) sNeg = Math.min(sNeg, srcB / -dB);
  const s = Math.min(sLimit, sNeg);
  const k = strength * s;
  return [srcR + k * dR, srcG + k * dG, srcB + k * dB];
}

/** Shared pipeline: sample expanded patch -> box blur -> per-mode combine -> feathered emit. */
function convStamp(params: ConvStampParams, mode: 'blur' | 'sharpen'): FloatPatch {
  const { source, cx, cy, radius } = params;
  // The footprint must match the patch grid exactly; anything else degrades to
  // the pure radial falloff (never a misaligned multiply).
  const half = Math.ceil(radius);
  const size = half * 2;
  const footprint = params.footprint && params.footprint.side === size ? params.footprint : undefined;
  const result: FloatPatch = { data: new Float32Array(size * size * 4), size };

  const strength = Math.min(1, Math.max(0, params.strength));
  const hardness = Math.min(1, Math.max(0, params.hardness ?? DEFAULT_CONV_HARDNESS));
  const sigma = mode === 'sharpen' ? SHARPEN_SIGMA : params.sigma;
  const kernelRadius = convKernelRadiusForSigma(sigma);
  if (!(radius > 0.5) || size <= 0) return result;

  // The blur needs a full kernel window around every stamp pixel, so sample
  // the source expanded by the kernel radius on all sides. The ORIGINAL stays
  // alongside the blurred copy: both modes combine src with blur(src).
  const { field, side } = samplePremultipliedLinear(source, cx, cy, half, kernelRadius);
  const original = field.slice();
  boxBlurPremultiplied(field, side, kernelRadius);

  // The output patch square maps to the CENTER of the expanded field.
  const off = kernelRadius;
  const c = size / 2;
  const inner = radius * hardness;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x + 0.5 - c, y + 0.5 - c);
      const fp = footprint ? footprint.data[y * footprint.side + x] : 1;
      const a = d >= radius ? 0 : (1 - smoothstep(inner, radius, d)) * fp;
      if (a <= 0) continue; // leave RGB at 0 where alpha is 0

      // Straight (un-premultiplied) source and blurred colors at this pixel.
      const fi = ((y + off) * side + (x + off)) * 4;
      const ab = field[fi + 3];
      if (ab <= 1e-6) continue; // fully transparent source stays untouched
      const inv = 1 / ab;
      const srcR = original[fi] * inv;
      const srcG = original[fi + 1] * inv;
      const srcB = original[fi + 2] * inv;
      const blurR = field[fi] * inv;
      const blurG = field[fi + 1] * inv;
      const blurB = field[fi + 2] * inv;

      let outR: number, outG: number, outB: number;
      if (mode === 'blur') {
        // lerp(src, blurred, strength): strength 0 leaves the pixel untouched.
        outR = srcR + (blurR - srcR) * strength;
        outG = srcG + (blurG - srcG) * strength;
        outB = srcB + (blurB - srcB) * strength;
      } else {
        [outR, outG, outB] = sharpenCombine(srcR, srcG, srcB, blurR, blurG, blurB, strength);
      }

      // Emit STRAIGHT linear RGBA with linear headroom preserved (no clamp).
      const oi = (y * size + x) * 4;
      result.data[oi] = outR;
      result.data[oi + 1] = outG;
      result.data[oi + 2] = outB;
      result.data[oi + 3] = Math.min(1, a);
    }
  }

  return result;
}

/**
 * Synthesizes one blur stamp: the brush disk's pixels mixed toward their box
 * blur by `strength`, all in straight linear light. See module doc.
 */
export function blurStamp(params: ConvStampParams): FloatPatch {
  return convStamp(params, 'blur');
}

/**
 * Synthesizes one sharpen stamp: the relational soft-limit unsharp mask
 * (SHARPEN_SIGMA fixed internally) over the same shared blur pass.
 * See module doc for the formula and its four guaranteed properties.
 */
export function sharpenStamp(params: ConvStampParams): FloatPatch {
  return convStamp(params, 'sharpen');
}
