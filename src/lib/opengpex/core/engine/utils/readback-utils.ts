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
 * readback-utils.ts — the terminal colour conversion for GPU readback pixels.
 *
 * NAME: historically `export-utils` (the export encoder was the first
 * consumer), but the consumers today are THREE readback surfaces — export
 * encode, internal-composite ROI readback (CompositeDispatcher) and the
 * WebGPU colour sampler (sample-utils) — so the file is named for the
 * common contract: converting GPU-readback pixels (premultiplied, linear
 * light) into target-gamut, target-TRC-encoded rasters.
 *
 * WHY THIS EXISTS
 * ---------------
 * `WebGpuEngine.export()` reads the composite buffer back verbatim: the
 * pixels are **premultiplied AND in LINEAR light** (the exact invariant the
 * on-screen `view.wgsl` fragment shader documents — "already premultiplied AND
 * in LINEAR LIGHT"). `#decodeReadback` neither un-premultiplies nor
 * TRC-encodes; it hands back raw linear values. This module performs the ONE
 * terminal step the codec layer needs:
 *
 *     un-premultiply → `linearToSrgb` (per RGB channel) → 8-bit quantize
 *
 * which is a line-for-line CPU mirror of `view.wgsl`'s `default` branch
 * (`straight = color.rgb / color.a; encode(straight); alpha unchanged`).
 *
 * SINGLE ENCODE POINT (hard invariant)
 * ------------------------------------
 * The sRGB/target-TRC encode must reuse the SAME transfer curve as `view.wgsl`,
 * so we import `linearToSrgb` from `core/color/trc.ts` — the shared reference
 * implementation that `tests/.../colorspace-golden.test.ts` proves is bit-equal
 * to the WGSL `linear_to_srgb`. We MUST NOT re-derive an sRGB formula here;
 * doing so would create a second, drift-prone encode point (forbidden).
 *
 * DEFERRED (see command layer): 16/32-bit encoded output goes through a
 * separate naked-pixel worker path (`fileIO.encodeTiff`), not this 8-bit helper.
 *
 * Pure + dependency-free (only `trc.ts`), so it runs identically in the browser
 * and under Node (vitest).
 *
 * @module core/engine/utils/readback-utils
 */

import { linearToSrgb, linearToGamma, linearToRec2020, srgbToLinear } from '@opengpex/editor/core/color/trc';
import { floatToHalf } from '@opengpex/editor/core/color/float16';
import { getConversionMatrix } from '@opengpex/editor/core/color/matrices';
import { deriveMatrix64, WORKING_GAMUT } from '@opengpex/editor/core/color/gamut';
import { sceneLinearToPq } from '@opengpex/editor/core/color/hdr/hdrTransfer';
import type { WorkingColorSpace, GamutId } from '@opengpex/editor/core/types';

/**
 * Convert one row-major `rgba32float` buffer of PREMULTIPLIED LINEAR-light RGBA
 * (the shape `WebGpuEngine.export({ bitDepth: 32 })` returns) into straight,
 * sRGB-TRC-encoded 8-bit RGBA suitable for a Canvas `ImageData` / codec input.
 *
 * ⚠️ NO GAMUT MATRIX — the linear input is assumed to already live in an
 * sRGB/Display-P3-family gamut (same TRC, near-same primaries). Working-gamut
 * (`WORKING_GAMUT`, ProPhoto) buffers MUST go through {@link unpremultiplyEncodeGamut}
 * with `sourceGamut: WORKING_GAMUT` instead, which applies the W→target matrix.
 * This helper has no production callers; it survives as the TRC regression
 * baseline the gamut-aware siblings assert byte-identity against.
 *
 * Per texel (mirrors `view.wgsl` `fs_main` default branch exactly):
 *   • `a <= 0`            → fully transparent, emit (0,0,0,0).
 *   • otherwise           → `straight = clamp(rgb / a, 0, 1)`, then
 *                            `linearToSrgb(straight)` per channel, ×255 rounded.
 *   • alpha               → coverage, NOT light: `clamp(a,0,1)·255`, NO TRC.
 *
 * The un-premultiply-before-encode ordering is mandatory: encoding the
 * premultiplied value directly would shift the colour of every semi-transparent
 * pixel (this is the same subtle rule `view.wgsl` calls out).
 *
 * @param linearPremul - Float32Array of length `width*height*4`, premultiplied
 *                       linear-light RGBA in [0,1] (values may slightly exceed 1
 *                       for wide-gamut/over-range; clamped on encode).
 * @param width  - pixel width  (used only to validate buffer length)
 * @param height - pixel height
 * @returns Uint8ClampedArray of straight sRGB-encoded RGBA, same pixel count.
 */
export function unpremultiplyEncodeSrgb8(
  linearPremul: Float32Array,
  width: number,
  height: number,
): Uint8ClampedArray {
  const expected = width * height * 4;
  if (linearPremul.length < expected) {
    throw new Error(
      `[exportEncode] buffer too small: got ${linearPremul.length}, need ${expected} (${width}×${height} RGBA)`,
    );
  }

  const out = new Uint8ClampedArray(expected);
  for (let i = 0; i < expected; i += 4) {
    const a = linearPremul[i + 3];

    if (a <= 0) {
      // Fully transparent — emit zeroed pixel (matches view.wgsl a<=0 branch).
      out[i] = 0;
      out[i + 1] = 0;
      out[i + 2] = 0;
      out[i + 3] = 0;
      continue;
    }

    // Un-premultiply to the straight colour BEFORE the TRC encode.
    const sr = clamp01(linearPremul[i] / a);
    const sg = clamp01(linearPremul[i + 1] / a);
    const sb = clamp01(linearPremul[i + 2] / a);

    // Single encode point: reuse trc.ts linearToSrgb (== view.wgsl).
    // Uint8ClampedArray rounds-to-nearest + clamps on assignment.
    out[i] = linearToSrgb(sr) * 255;
    out[i + 1] = linearToSrgb(sg) * 255;
    out[i + 2] = linearToSrgb(sb) * 255;
    // Alpha is coverage, not light — no TRC, just quantize.
    out[i + 3] = clamp01(a) * 255;
  }
  return out;
}

/**
 * Convert one row-major `rgba32float` buffer of PREMULTIPLIED LINEAR-light RGBA
 * (the shape `WebGpuEngine.export({ bitDepth: 32 })` returns) into STRAIGHT
 * (un-premultiplied) LINEAR-light half-float RGBA — the naked-pixel shape a
 * `HighDepthSource` carries (`dataFormat:'rgba16float'`, `trc:'linear'`).
 *
 * This is the 16-bit sibling of `unpremultiplyEncodeSrgb8` and the SAME single
 * encode point: both un-premultiply identically; they differ only in
 * the terminal quantization. Here we DO NOT apply the sRGB TRC — the product is
 * kept in linear light so the GPU can re-composite it losslessly (the
 * `HighDepthSource.trc:'linear'` tag tells `SceneAssembler` to skip the
 * sRGB→linear decode on sample). Over-range values (wide gamut / HDR) survive
 * because half-float is unclamped above 1.0; we only guard the ×divide.
 *
 * Bake-precision settlement: a 16-bit layer merge/peel keeps full
 * precision instead of truncating to 8-bit sRGB.
 *
 * GAMUT: the readback is in the WORKING gamut (Linear ProPhoto RGB —
 * `WORKING_GAMUT`). When the bake target gamut differs (an sRGB
 * document with a ProPhoto layer in it), pass `gamut` so the naked pixels land in the
 * SAME gamut as the 8-bit sibling blob and the asset's `ColorIdentity.gamut`.
 * Omitting it would register W numbers under an sRGB tag, and `SceneAssembler`
 * would then have the shader apply a spurious sRGB→W lift on re-composite.
 *
 * Unlike {@link unpremultiplyEncodeGamut}, the matrix output is NOT clamped to
 * [0,1]: half-float is the container precisely so out-of-gamut / over-range values
 * survive a round trip. Only alpha is clamped (it is coverage, not light).
 *
 * @param linearPremul - Float32Array of length `width*height*4`, premultiplied
 *                       linear-light RGBA (values may exceed 1 for over-range).
 * @param gamut - optional linear-light gamut conversion; omit (or pass equal
 *                source/target) for the historical no-convert behaviour.
 * @returns Uint16Array of IEEE binary16 bit patterns, straight linear RGBA.
 */
export function unpremultiplyEncodeLinearF16(
  linearPremul: Float32Array,
  width: number,
  height: number,
  gamut?: { readonly sourceGamut: WorkingColorSpace; readonly targetGamut: WorkingColorSpace },
  /**
   * WYSIWYG SDR clamp: when the per-document HDR switch is OFF, an HDR
   * container export must carry the SDR semantics the panel showed — RGB
   * clamps to [0,1] AFTER the gamut matrix (the SDR view's white clamp AND its
   * negative-coordinate clamp), instead of shipping the full headroom.
   * Default false (the scene-referred truth).
   */
  clampRgb = false,
): Uint16Array {
  const expected = width * height * 4;
  if (linearPremul.length < expected) {
    throw new Error(
      `[exportEncode] buffer too small: got ${linearPremul.length}, need ${expected} (${width}×${height} RGBA)`,
    );
  }

  // Resolve the linear-light gamut matrix once. `getConversionMatrix` returns
  // IDENTITY for source === target, so we skip it entirely in that (dominant) case
  // and keep the historical code path bit-identical.
  let m: Float32Array | null = null;
  if (gamut && gamut.sourceGamut !== gamut.targetGamut) {
    m = getConversionMatrix(gamut.sourceGamut, gamut.targetGamut);
    if (!m) {
      throw new Error(
        `[exportEncode] no conversion matrix for ${gamut.sourceGamut}→${gamut.targetGamut}`,
      );
    }
  }

  const out = new Uint16Array(expected);
  for (let i = 0; i < expected; i += 4) {
    const a = linearPremul[i + 3];

    if (a <= 0) {
      // Fully transparent — emit zeroed pixel (matches the sRGB8 a<=0 branch).
      out[i] = 0;
      out[i + 1] = 0;
      out[i + 2] = 0;
      out[i + 3] = 0;
      continue;
    }

    // Un-premultiply to the straight colour. NO TRC encode — stay linear.
    // No upper clamp: half-float retains over-range wide-gamut values.
    const inv = 1 / a;
    let r = linearPremul[i] * inv;
    let g = linearPremul[i + 1] * inv;
    let b = linearPremul[i + 2] * inv;

    if (m) {
      // Linear-light matrix, UNCLAMPED (see the gamut note above) unless the
      // SDR white clamp is requested (the HDR-switch-OFF semantics).
      const lr = r, lg = g, lb = b;
      r = m[0] * lr + m[1] * lg + m[2] * lb;
      g = m[3] * lr + m[4] * lg + m[5] * lb;
      b = m[6] * lr + m[7] * lg + m[8] * lb;
    }
    if (clampRgb) {
      r = r < 0 ? 0 : (r > 1 ? 1 : r);
      g = g < 0 ? 0 : (g > 1 ? 1 : g);
      b = b < 0 ? 0 : (b > 1 ? 1 : b);
    }

    out[i] = floatToHalf(r);
    out[i + 1] = floatToHalf(g);
    out[i + 2] = floatToHalf(b);
    // Alpha is coverage, not light — clamp to [0,1] then store as half-float.
    out[i + 3] = floatToHalf(clamp01(a));
  }
  return out;
}

/**
 * Convert one row-major `rgba32float` buffer of PREMULTIPLIED LINEAR-light RGBA
 * (the shape `WebGpuEngine.export({ bitDepth: 32 })` returns) into straight,
 * sRGB-TRC-encoded 16-bit integer RGBA suitable for lossless 16-bit TIFF/PNG export.
 *
 * ⚠️ NO GAMUT MATRIX — same caveat as {@link unpremultiplyEncodeSrgb8}: the linear
 * input is assumed to already live in an sRGB/Display-P3-family gamut (same TRC,
 * near-same primaries). Working-gamut (`WORKING_GAMUT`, ProPhoto) buffers MUST go
 * through {@link unpremultiplyEncodeGamut} with `sourceGamut: WORKING_GAMUT`
 * instead. No production callers; kept as the TRC regression baseline.
 *
 * Per texel (mirrors `unpremultiplyEncodeSrgb8` exactly, quantized to 16-bit 0..65535):
 *   • `a <= 0`   → fully transparent, emit (0,0,0,0).
 *   • otherwise  → `straight = clamp(rgb / a, 0, 1)`, then
 *                   `linearToSrgb(straight)` per channel, ×65535 rounded.
 *   • alpha      → coverage, NOT light: `clamp(a,0,1) * 65535`, NO TRC.
 *
 * @param linearPremul - Float32Array of length `width*height*4`
 * @param width - pixel width
 * @param height - pixel height
 * @returns Uint16Array of straight sRGB-encoded RGBA in [0, 65535], same pixel count.
 */
export function unpremultiplyEncodeSrgb16(
  linearPremul: Float32Array,
  width: number,
  height: number,
): Uint16Array {
  const expected = width * height * 4;
  if (linearPremul.length < expected) {
    throw new Error(
      `[exportEncode] buffer too small: got ${linearPremul.length}, need ${expected} (${width}×${height} RGBA)`,
    );
  }

  const out = new Uint16Array(expected);
  for (let i = 0; i < expected; i += 4) {
    const a = linearPremul[i + 3];

    if (a <= 0) {
      out[i] = 0;
      out[i + 1] = 0;
      out[i + 2] = 0;
      out[i + 3] = 0;
      continue;
    }

    const invA = 1 / a;
    const sr = clamp01(linearPremul[i] * invA);
    const sg = clamp01(linearPremul[i + 1] * invA);
    const sb = clamp01(linearPremul[i + 2] * invA);

    // Single encode point: reuse trc.ts linearToSrgb (== view.wgsl).
    out[i] = Math.round(linearToSrgb(sr) * 65535);
    out[i + 1] = Math.round(linearToSrgb(sg) * 65535);
    out[i + 2] = Math.round(linearToSrgb(sb) * 65535);
    out[i + 3] = Math.round(clamp01(a) * 65535);
  }
  return out;
}

/** Clamp a scalar to [0, 1] (NaN → 0). */
function clamp01(x: number): number {
  if (!(x > 0)) return 0; // also catches NaN
  return x > 1 ? 1 : x;
}

/**
 * Options for {@link unpremultiplyEncodeGamutF32} — the un-quantized f32 sibling
 * of {@link GamutEncodeOptions} (there is no `bitDepth`; the output is always
 * float, never quantized).
 */
export interface GamutEncodeF32Options {
  /** See {@link GamutEncodeOptions.sourceGamut} — always `WORKING_GAMUT`. */
  readonly sourceGamut: WorkingColorSpace;
  /** Desired output gamut (the encoded float channels agree on this). */
  readonly targetGamut: GamutId;
}

/**
 * Convert a premultiplied LINEAR-light working-gamut `rgba32float` readback into
 * STRAIGHT, target-gamut, target-TRC-**encoded** RGBA held as an un-quantized
 * `Float32Array` — the precision-truth track for the WebGPU colour sampler
 * (`SampledBlock.float`).
 *
 * This is a LINE-FOR-LINE mirror of {@link unpremultiplyEncodeGamut}'s float
 * domain (same single encode point): un-premultiply → linear-light gamut
 * matrix (clamped [0,1]) → per-target TRC. The ONLY difference is the terminal
 * step — here we write the encoded value verbatim into `Float32Array` instead of
 * scaling by 255/65535 and rounding. Because the curve is identical, the contract
 * `Math.round(floatPixels[i] * 255) === unpremultiplyEncodeGamut(..., {bitDepth:8})[i]`
 * holds, so `float.r * 255 ≈ rgb8.r` and a CSS `color()` string built from these
 * channels is correct with zero extra colour logic in the UI.
 *
 * WHY TRC-ENCODED, NOT LINEAR (contrast {@link unpremultiplyEncodeLinearF16}):
 * the sampler reads these back as JS numbers to show hex / CSS `color(gamut …)`,
 * whose components are gamma-encoded values — reporting linear light would not
 * match hex. f32 (not f16) because these are transient, read per-pixel as JS
 * numbers (zero decode), and the readback is already f32.
 *
 * Per texel (float domain, in strict order):
 *   • `a <= 0`  → fully transparent, emit (0,0,0,0).
 *   • otherwise → `straight = rgb / a` (NO clamp — preserve out-of-gamut into the
 *                 matrix), gamut matrix (clamps [0,1]), target TRC. Channels are
 *                 the encoded [0,1] value, NOT scaled.
 *   • alpha     → coverage, NOT light: `clamp01(a)`, NO TRC, NO matrix, NO scale.
 *
 * @param linearPremul - Float32Array of length `width*height*4`, premultiplied
 *                       linear-light RGBA in the working (`sourceGamut`) space.
 * @param width  - pixel width  (used to validate buffer length)
 * @param height - pixel height
 * @returns Float32Array of straight `targetGamut`-encoded RGBA, same pixel count.
 */
export function unpremultiplyEncodeGamutF32(
  linearPremul: Float32Array,
  width: number,
  height: number,
  opts: GamutEncodeF32Options,
): Float32Array {
  const expected = width * height * 4;
  if (linearPremul.length < expected) {
    throw new Error(
      `[exportEncode] buffer too small: got ${linearPremul.length}, need ${expected} (${width}×${height} RGBA)`,
    );
  }

  const { sourceGamut, targetGamut } = opts;

  // rec2020 is a first-class SDR target since D4: f64 primaries derivation for
  // the matrix, BT.709/BT.2020 OETF for the TRC (mirrors unpremultiplyEncodeGamut).
  const isRec2020Target = targetGamut === 'rec2020';
  const target: WorkingColorSpace = isRec2020Target ? 'prophoto-rgb' : targetGamut;

  // IDENTITY when source === target (the regression-safe default path).
  const matrix = isRec2020Target
    ? new Float32Array(deriveMatrix64(sourceGamut, 'rec2020'))
    : getConversionMatrix(sourceGamut, target);
  if (!matrix) {
    throw new Error(`[exportEncode] no conversion matrix for ${sourceGamut}→${target}`);
  }
  const m0 = matrix[0], m1 = matrix[1], m2 = matrix[2];
  const m3 = matrix[3], m4 = matrix[4], m5 = matrix[5];
  const m6 = matrix[6], m7 = matrix[7], m8 = matrix[8];

  // Per-target encode TRC — identical selection to unpremultiplyEncodeGamut.
  const encode: (c: number) => number =
    isRec2020Target
      ? linearToRec2020
      : target === 'adobe-rgb'
      ? (c) => linearToGamma(c, 1 / 2.2)
      : target === 'prophoto-rgb'
        ? (c) => linearToGamma(c, 1 / 1.8)
        : linearToSrgb; // srgb & display-p3

  const out = new Float32Array(expected);
  for (let i = 0; i < expected; i += 4) {
    const a = linearPremul[i + 3];

    if (a <= 0) {
      // Fully transparent — emit zeroed pixel (matches the sibling a<=0 branch).
      out[i] = 0;
      out[i + 1] = 0;
      out[i + 2] = 0;
      out[i + 3] = 0;
      continue;
    }

    // 1. Un-premultiply to straight linear (NO clamp — preserve out-of-gamut).
    const invA = 1 / a;
    const lr = linearPremul[i] * invA;
    const lg = linearPremul[i + 1] * invA;
    const lb = linearPremul[i + 2] * invA;

    // 2. Gamut matrix in linear light (inlined applyMatrix3x3; clamps to [0,1]).
    const outR = Math.max(0, Math.min(1, m0 * lr + m1 * lg + m2 * lb));
    const outG = Math.max(0, Math.min(1, m3 * lr + m4 * lg + m5 * lb));
    const outB = Math.max(0, Math.min(1, m6 * lr + m7 * lg + m8 * lb));

    // 3. Target TRC — written verbatim (NO quantization). This is the sole
    //    departure from unpremultiplyEncodeGamut's terminal ×scale + round.
    out[i] = encode(outR);
    out[i + 1] = encode(outG);
    out[i + 2] = encode(outB);
    // Alpha is coverage, not light — clamp only, no TRC.
    out[i + 3] = clamp01(a);
  }
  return out;
}

/**
 * Options for {@link unpremultiplyEncodeGamut}.
 */
export interface GamutEncodeOptions {
  /**
   * Gamut of the readback buffer — in practice always
   * `core/color/gamut.ts::WORKING_GAMUT` ('prophoto-rgb'), an engine invariant
   * rather than a document property. This is the gamut the un-premultiplied
   * LINEAR pixels are currently in; the matrix converts FROM here. Pass the
   * constant `WORKING_GAMUT`; never re-derive it and never plumb it through a
   * request object as if it were configurable.
   */
  readonly sourceGamut: WorkingColorSpace;
  /** Desired output gamut (the encoded pixels + embedded ICC agree on this). */
  readonly targetGamut: GamutId;
  /** Output quantization: 8 → Uint8ClampedArray, 16 → Uint16Array. */
  readonly bitDepth: 8 | 16;
}

/**
 * Gamut-aware terminal encode for the Readback export path — the single float-domain
 * step that turns the premultiplied LINEAR
 * working-gamut readback into straight, target-gamut, target-TRC, quantized RGBA.
 *
 * This CLOSES the wide-gamut export loop. Where the sibling `unpremultiplyEncode*`
 * helpers are hard-wired to the sRGB TRC, this one carries the gamut MATRIX + a
 * per-target TRC so a document can ship as sRGB / Display-P3 / Adobe RGB /
 * ProPhoto. The five raster encoders downstream do ZERO color math — they only
 * write the container + the ICC matching `targetGamut`.
 *
 * The BAKE path (`CompositeDispatcher`) also calls this, with `targetGamut`
 * restricted to the two canvas-representable gamuts (`gamut.ts::
 * toDisplayTrackCanvasColorSpace` collapses everything beyond Display-P3 to
 * sRGB) and
 * `sourceGamut` fixed to the working gamut. It converts for the same reason egest
 * does: the readback is always Linear ProPhoto (the working gamut), so an sRGB
 * document needs the real W→sRGB matrix — tagging the pixels `'srgb'` without it
 * is what shipped working-space numbers under an sRGB profile.
 *
 * Per texel (float domain, in strict order, BEFORE any quantization):
 *   1. un-premultiply — `straight = rgb / a` (`a <= 0` → zeroed pixel, identical
 *      guard to the sibling fns). NO clamp here, so over-range/out-of-gamut values
 *      survive into the matrix (clipping before the matrix would wrongly discard
 *      colors that map back in-gamut).
 *   2. gamut matrix in linear light — `applyMatrix3x3(getConversionMatrix(source,
 *      target))`. `getConversionMatrix` returns IDENTITY when source === target,
 *      and `applyMatrix3x3` clamps its output to [0, 1].
 *   3. target TRC — srgb & display-p3 → `linearToSrgb`; adobe-rgb → `linearToGamma
 *      (·, 1/2.2)`; prophoto-rgb → `linearToGamma(·, 1/1.8)`.
 *   4. quantize — bitDepth 8 → `×255` into Uint8ClampedArray (round+clamp on
 *      assignment); bitDepth 16 → `Math.round(×65535)` into Uint16Array.
 *   • alpha — coverage, NOT light: `clamp01(a)` quantized, NO TRC, NO matrix.
 *
 * REGRESSION GUARANTEE: `{ sourceGamut:'srgb', targetGamut:'srgb', bitDepth:8 }`
 * is byte-identical to `unpremultiplyEncodeSrgb8` (identity matrix's [0,1] clamp
 * equals `clamp01` for finite values, and both funnel NaN → 0), and the default
 * P3-doc→P3 case is identity + `linearToSrgb` — unchanged from today.
 *
 * @param linearPremul - Float32Array of length `width*height*4`, premultiplied
 *                       linear-light RGBA in the working (`sourceGamut`) space.
 * @param width  - pixel width  (used to validate buffer length)
 * @param height - pixel height
 * @returns Uint8ClampedArray (bitDepth 8) or Uint16Array (bitDepth 16), straight
 *          `targetGamut`-encoded RGBA, same pixel count.
 */
export function unpremultiplyEncodeGamut(
  linearPremul: Float32Array,
  width: number,
  height: number,
  opts: GamutEncodeOptions,
): Uint8ClampedArray | Uint16Array {
  const expected = width * height * 4;
  if (linearPremul.length < expected) {
    throw new Error(
      `[exportEncode] buffer too small: got ${linearPremul.length}, need ${expected} (${width}×${height} RGBA)`,
    );
  }

  const { sourceGamut, targetGamut, bitDepth } = opts;

  // rec2020 is a first-class SDR target since D4 (gap #8 closed): same matrix
  // + TRC + quantize contract as the working spaces, with the BT.709/BT.2020
  // OETF as the encode curve (the user-adjudicated SDR transfer). The matrix
  // comes from the f64 primaries derivation — `getConversionMatrix`'s registry
  // only covers the four WorkingColorSpaces. Any OTHER mis-route still fails
  // loudly below.
  const isRec2020Target = targetGamut === 'rec2020';
  const target: WorkingColorSpace = isRec2020Target ? 'prophoto-rgb' : targetGamut;

  // IDENTITY when source === target (the regression-safe default path).
  const matrix = isRec2020Target
    ? new Float32Array(deriveMatrix64(sourceGamut, 'rec2020'))
    : getConversionMatrix(sourceGamut, target);
  if (!matrix) {
    // Defensive: every {srgb,display-p3}→{4 working spaces} pair exists in the
    // registry, so this is unreachable in practice — treat as passthrough.
    throw new Error(`[exportEncode] no conversion matrix for ${sourceGamut}→${target}`);
  }
  const m0 = matrix[0], m1 = matrix[1], m2 = matrix[2];
  const m3 = matrix[3], m4 = matrix[4], m5 = matrix[5];
  const m6 = matrix[6], m7 = matrix[7], m8 = matrix[8];

  // Per-target encode TRC (agrees with the stock ICC `curv` gamma).
  const encode: (c: number) => number =
    isRec2020Target
      ? linearToRec2020 // BT.709/BT.2020 OETF (D4: the SDR BT.2020 transfer)
      : target === 'adobe-rgb'
        ? (c) => linearToGamma(c, 1 / 2.2)
        : target === 'prophoto-rgb'
          ? (c) => linearToGamma(c, 1 / 1.8)
          : linearToSrgb; // srgb & display-p3

  const bits8 = bitDepth === 8;
  const out: Uint8ClampedArray | Uint16Array = bits8
    ? new Uint8ClampedArray(expected)
    : new Uint16Array(expected);
  const scale = bits8 ? 255 : 65535;

  for (let i = 0; i < expected; i += 4) {
    const a = linearPremul[i + 3];

    if (a <= 0) {
      // Fully transparent — emit zeroed pixel (matches the sibling a<=0 branch).
      out[i] = 0;
      out[i + 1] = 0;
      out[i + 2] = 0;
      out[i + 3] = 0;
      continue;
    }

    // 1. Un-premultiply to straight linear (NO clamp — preserve out-of-gamut).
    const invA = 1 / a;
    const lr = linearPremul[i] * invA;
    const lg = linearPremul[i + 1] * invA;
    const lb = linearPremul[i + 2] * invA;

    // 2. Gamut matrix in linear light (inlined applyMatrix3x3; clamps to [0,1]).
    const outR = Math.max(0, Math.min(1, m0 * lr + m1 * lg + m2 * lb));
    const outG = Math.max(0, Math.min(1, m3 * lr + m4 * lg + m5 * lb));
    const outB = Math.max(0, Math.min(1, m6 * lr + m7 * lg + m8 * lb));

    // 3. Target TRC + 4. quantize. Uint8ClampedArray rounds+clamps on assign;
    // Uint16Array needs explicit Math.round.
    if (bits8) {
      out[i] = encode(outR) * scale;
      out[i + 1] = encode(outG) * scale;
      out[i + 2] = encode(outB) * scale;
      out[i + 3] = clamp01(a) * scale;
    } else {
      out[i] = Math.round(encode(outR) * scale);
      out[i + 1] = Math.round(encode(outG) * scale);
      out[i + 2] = Math.round(encode(outB) * scale);
      out[i + 3] = Math.round(clamp01(a) * scale);
    }
  }
  return out;
}

/**
 * Un-premultiply a row-major premultiplied LINEAR-light RGBA buffer into
 * STRAIGHT linear RGBA — no gamut matrix, no TRC, no quantization. The raw
 * straight-linear domain the gain-map math lives in (`hdr = sdr·2^gain` is a
 * linear-light statement, and a ratio of two straight values is itself
 * straight): the UltraHDR export lane builds its (SDR, HDR) pair here before
 * quantizing the map.
 *
 * Per texel: `a <= 0` → (0,0,0,0); otherwise rgb/a, alpha clamped to [0,1]
 * untouched by any curve. Returns a fresh Float32Array (the readback buffer is
 * engine-owned ring memory and is never mutated in place).
 */
export function unpremultiplyLinearF32(
  linearPremul: Float32Array,
  width: number,
  height: number,
): Float32Array {
  const expected = width * height * 4;
  if (linearPremul.length < expected) {
    throw new Error(
      `[exportEncode] buffer too small: got ${linearPremul.length}, need ${expected} (${width}×${height} RGBA)`,
    );
  }
  const out = new Float32Array(expected);
  for (let i = 0; i < expected; i += 4) {
    const a = linearPremul[i + 3];
    if (a <= 0) continue; // fully transparent — stays zeroed
    out[i] = linearPremul[i] / a;
    out[i + 1] = linearPremul[i + 1] / a;
    out[i + 2] = linearPremul[i + 2] / a;
    out[i + 3] = clamp01(a);
  }
  return out;
}

/**
 * The cached working-space → BT.2020 row-major matrix, derived once per session.
 * This lane deliberately does NOT go through `getConversionMatrix`: that helper
 * clamps its output to [0,1], which would destroy the scene-referred headroom
 * (linear values > 1) a PQ container exists to carry. Here negative channel
 * results are floored at 0 (negative linear light is unphysical) but values
 * above 1 pass through untouched — `sceneLinearToPq` maps the whole non-negative
 * domain into [0,1] code space (1.0 scene-linear = 203 cd/m², PQ range extends
 * to 10000), so the headroom survives into the code values.
 */
let pqWorkingToRec2020: number[] | null = null;
function workingToRec2020Matrix(): number[] {
  if (!pqWorkingToRec2020) pqWorkingToRec2020 = deriveMatrix64(WORKING_GAMUT, 'rec2020');
  return pqWorkingToRec2020;
}

/**
 * HDR AVIF terminal encode (the `'raw-10'` egest lane) — turns the premultiplied
 * LINEAR working-gamut readback into straight, BT.2020-primary, PQ-encoded
 * 10-bit RGBA (`Uint16Array`, code values 0..1023).
 *
 * Per texel (float domain, in strict order, BEFORE quantization):
 *   1. un-premultiply — `straight = rgb / a` (`a <= 0` → zeroed pixel), NO clamp,
 *      identical to the sibling `unpremultiplyEncodeGamut`.
 *   2. gamut matrix in linear light — the cached f64 working→BT.2020 derivation;
 *      negative results floored at 0, headroom (> 1) preserved (see the matrix
 *      note above).
 *   3. PQ transfer — `sceneLinearToPq` (ST 2084 around the 203-nit scene-linear
 *      anchor from `core/color/hdr/hdrTransfer.ts`), output already in [0,1].
 *   4. quantize — `Math.round(× 1023)` into `Uint16Array`; alpha is coverage, NOT
 *      light: `clamp01(a) × 1023`, NO matrix, NO PQ.
 *
 * `NaN` anywhere funnels to 0, matching the sibling lanes' NaN discipline.
 *
 * @param linearPremul - Float32Array of length `width*height*4`, premultiplied
 *                       linear-light RGBA in the working (`WORKING_GAMUT`) space.
 * @returns Uint16Array of straight BT.2020/PQ 10-bit RGBA, same pixel count.
 */
export function unpremultiplyEncodePq10(
  linearPremul: Float32Array,
  width: number,
  height: number,
): Uint16Array {
  const expected = width * height * 4;
  if (linearPremul.length < expected) {
    throw new Error(
      `[exportEncode] buffer too small: got ${linearPremul.length}, need ${expected} (${width}×${height} RGBA)`,
    );
  }

  const [m0, m1, m2, m3, m4, m5, m6, m7, m8] = workingToRec2020Matrix();
  const out = new Uint16Array(expected);

  for (let i = 0; i < expected; i += 4) {
    const a = linearPremul[i + 3];

    if (a <= 0) {
      // Fully transparent — emit zeroed pixel (matches the sibling a<=0 branch).
      out[i] = 0;
      out[i + 1] = 0;
      out[i + 2] = 0;
      out[i + 3] = 0;
      continue;
    }

    // 1. Un-premultiply to straight linear (NO clamp — preserve headroom).
    const invA = 1 / a;
    const lr = linearPremul[i] * invA;
    const lg = linearPremul[i + 1] * invA;
    const lb = linearPremul[i + 2] * invA;

    // 2. Gamut matrix in linear light — floor at 0, keep > 1 (headroom).
    let r = m0 * lr + m1 * lg + m2 * lb;
    let g = m3 * lr + m4 * lg + m5 * lb;
    let b = m6 * lr + m7 * lg + m8 * lb;
    r = r > 0 ? r : 0;
    g = g > 0 ? g : 0;
    b = b > 0 ? b : 0;

    // 3. PQ transfer (output already normalized to [0,1]; NaN → 0).
    r = sceneLinearToPq(r);
    g = sceneLinearToPq(g);
    b = sceneLinearToPq(b);
    if (!Number.isFinite(r)) r = 0;
    if (!Number.isFinite(g)) g = 0;
    if (!Number.isFinite(b)) b = 0;

    // 4. 10-bit quantize; alpha is coverage, no transfer curve.
    out[i] = Math.round(r * 1023);
    out[i + 1] = Math.round(g * 1023);
    out[i + 2] = Math.round(b * 1023);
    out[i + 3] = Math.round(clamp01(a) * 1023);
  }
  return out;
}

/**
 * Blend a straight-alpha 8-bit sRGB-TRC stroke raster INTO a premultiplied
 * LINEAR working-gamut base buffer — the retouch commit chain's overwrite
 * composite (`compositeLinear`).
 *
 * The stroke raster leaves the GPU/CPU session as an 8-bit raster encoded in
 * the DISPLAY-track canvas gamut with the sRGB transfer curve (both 'srgb'
 * and 'display-p3' canvas gamuts encode through `linearToSrgb` — see
 * `unpremultiplyEncodeGamut`'s encode table). This function is the exact
 * inverse of that exit, so the stroke re-enters the SAME domain the base
 * lives in before the single terminal encode point runs:
 *
 *     byte/255 → `srgbToLinear` → canvasGamut→working-gamut matrix (linear)
 *     → premultiply by alpha → premultiplied source-over into the base
 *
 * Single-domain discipline: the base is mutated IN PLACE, always inside the
 * caller's encode window (blend then encode, nothing else touches the buffer
 * in between), so the "readback buffer is never mutated" contract of
 * `unpremultiplyLinearF32` is not violated — this is the producer completing
 * its own composite before the terminal encode reads it.
 *
 * Pure and DOM-free (the caller reads the stroke bitmap's pixels; this
 * function only does math), so the golden tests pin it without a canvas.
 *
 * @param base          - Premultiplied LINEAR working-gamut RGBA f32 buffer,
 *                        mutated in place (`baseW * baseH * 4` floats).
 * @param stroke        - Straight 8-bit sRGB-TRC RGBA raster (`strokeW * strokeH * 4` bytes).
 * @param dstX, dstY    - Stroke raster's top-left in BASE-LOCAL texels; the
 *                        blend clips to the base bounds (a stroke patch
 *                        hanging off an ROI edge is cropped, never wrapped).
 */
export function blendStraightSrgb8IntoPremulLinear(
  base: Float32Array,
  baseW: number,
  baseH: number,
  stroke: Uint8ClampedArray | Uint8Array,
  strokeW: number,
  strokeH: number,
  dstX: number,
  dstY: number,
  opts: { canvasGamut: 'srgb' | 'display-p3' },
): void {
  const expectedBase = baseW * baseH * 4;
  if (base.length < expectedBase) {
    throw new Error(
      `[blendStroke] base buffer too small: got ${base.length}, need ${expectedBase} (${baseW}×${baseH} RGBA)`,
    );
  }
  const expectedStroke = strokeW * strokeH * 4;
  if (stroke.length < expectedStroke) {
    throw new Error(
      `[blendStroke] stroke buffer too small: got ${stroke.length}, need ${expectedStroke} (${strokeW}×${strokeH} RGBA)`,
    );
  }

  // The display-track canvas gamuts always encode through the sRGB transfer
  // curve; only the gamut MATRIX differs between 'srgb' and 'display-p3'.
  const matrix = getConversionMatrix(opts.canvasGamut as WorkingColorSpace, WORKING_GAMUT);
  if (!matrix) {
    throw new Error(`[blendStroke] no conversion matrix for ${opts.canvasGamut}→${WORKING_GAMUT}`);
  }
  const m0 = matrix[0], m1 = matrix[1], m2 = matrix[2];
  const m3 = matrix[3], m4 = matrix[4], m5 = matrix[5];
  const m6 = matrix[6], m7 = matrix[7], m8 = matrix[8];

  for (let sy = 0; sy < strokeH; sy++) {
    const by = dstY + sy;
    if (by < 0 || by >= baseH) continue;
    for (let sx = 0; sx < strokeW; sx++) {
      const bx = dstX + sx;
      if (bx < 0 || bx >= baseW) continue;
      const si = (sy * strokeW + sx) * 4;
      const a = stroke[si + 3] / 255;

      // Decode the stroke to STRAIGHT linear working-gamut, then premultiply.
      const lr = srgbToLinear(stroke[si] / 255);
      const lg = srgbToLinear(stroke[si + 1] / 255);
      const lb = srgbToLinear(stroke[si + 2] / 255);
      const pr = (m0 * lr + m1 * lg + m2 * lb) * a;
      const pg = (m3 * lr + m4 * lg + m5 * lb) * a;
      const pb = (m6 * lr + m7 * lg + m8 * lb) * a;

      // Premultiplied source-over — order-independent, associative.
      const bi = (by * baseW + bx) * 4;
      const invA = 1 - a;
      base[bi] = pr + base[bi] * invA;
      base[bi + 1] = pg + base[bi + 1] * invA;
      base[bi + 2] = pb + base[bi + 2] * invA;
      base[bi + 3] = a + base[bi + 3] * invA;
    }
  }
}
