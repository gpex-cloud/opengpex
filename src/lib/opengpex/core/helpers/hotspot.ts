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
 * hotspot.ts — automatic high-detail region (hotspot) center finder.
 *
 * When a document opens, the preview window's crop should sit on the most
 * DETAILED region of the image (foliage, architecture, texture) instead of
 * dead center — sky, haze and flat backgrounds make a useless preview. The
 * selection is a pure CPU pass over an ALREADY-SMALL raster (the frame's
 * registered ≤512px thumbnail — never the original, never a new GPU pass):
 *
 *   1. luma per pixel (Rec.709 weights), transparent texels excluded;
 *   2. a central-difference gradient magnitude per pixel (the outermost ring
 *      contributes no gradient — the 5% scan inset keeps it out of the way);
 *   3. integral images (energy + valid count) so every candidate window
 *      scores in O(1);
 *   4. the highest average-energy window wins; its center returns as
 *      normalized coordinates.
 *
 * Degenerate inputs (no thumbnail, fully transparent, a flat image) fall
 * back to the canvas center — the pre-existing behavior, never a wrong
 * guess. The per-frame result memoizes under `(frameId, thumbnailAssetId)`:
 * the computation is a few milliseconds ONCE per image, never per gesture
 * (a drag locks the anchor anyway — this value is only the DEFAULT).
 *
 * @module core/helpers/hotspot
 */

/** Luma floor below which the whole image counts as flat (avg central-diff
 * magnitude per valid texel, 0..255 luma scale): a genuinely structured
 * region scores several units; a smooth sky/gradient stays under one. */
const DETAIL_FLAT_ENERGY_FLOOR = 1.0;

/** The scan inset per axis, as a fraction of the image: keeps vignettes,
 * black borders and scan artifacts out of the candidate windows. */
const SCAN_INSET_FRACTION = 0.05;

/** Minimum opaque alpha for a texel to count as content. */
const MIN_OPAQUE_ALPHA = 16;

/** The smallest candidate window side (texels) — a window smaller than this
 * would anchor on noise instead of a region. */
const MIN_WINDOW = 4;

/** Pure luma of one RGBA texel (Rec.709, 0..255 scale). */
function lumaOf(data: Uint8ClampedArray | Uint8Array, i: number): number {
  return 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
}

/**
 * Resolve the highest-detail window center of `input` (RGBA, row-major, 4
 * bytes per texel) for a preview window sized `winRatioW × winRatioH`
 * relative to the image. Returns the window center as normalized
 * coordinates in [0, 1]² — the caller maps onto document pixels and lets the
 * crop-window resolver clamp into the canvas.
 */
export function resolveHighDetailAnchor(
  input: { readonly data: Uint8ClampedArray | Uint8Array; readonly width: number; readonly height: number },
  winRatioW: number,
  winRatioH: number,
): { u: number; v: number } {
  const { data, width: w, height: h } = input;
  if (!(w >= 1 && h >= 1) || !(winRatioW > 0) || !(winRatioH > 0)) return { u: 0.5, v: 0.5 };

  // Luma + validity. The outermost ring keeps its validity (a real content
  // edge may live there) but contributes no gradient — the scan inset keeps
  // such windows out of contention anyway.
  const luma = new Float32Array(w * h);
  const valid = new Uint8Array(w * h);
  let validTotal = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const opaque = data[i + 3] >= MIN_OPAQUE_ALPHA;
      valid[y * w + x] = opaque ? 1 : 0;
      if (opaque) validTotal++;
      luma[y * w + x] = lumaOf(data, i);
    }
  }
  if (validTotal === 0) return { u: 0.5, v: 0.5 };

  // Gradient magnitude (central difference; the 1px border ring stays 0). A
  // texel's gradient counts ONLY when all four of its difference taps are
  // valid content too — otherwise an alpha boundary (transparent neighbor
  // with leftover RGB) reads as a fake luminance edge and drags the anchor
  // onto the content border.
  const energy = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const at = y * w + x;
      if (
        !valid[at] || !valid[at + 1] || !valid[at - 1] ||
        !valid[at + w] || !valid[at - w]
      ) {
        continue;
      }
      const gx = Math.abs(luma[at + 1] - luma[at - 1]);
      const gy = Math.abs(luma[at + w] - luma[at - w]);
      energy[at] = gx + gy;
    }
  }

  // Integral images (energy, valid count) — O(1) window sums.
  const iw = w + 1;
  const sumE = new Float64Array(iw * (h + 1));
  const sumV = new Float64Array(iw * (h + 1));
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const at = y * w + x;
      const ii = (y + 1) * iw + (x + 1);
      sumE[ii] = energy[at] + sumE[ii - 1] + sumE[ii - iw] - sumE[ii - iw - 1];
      sumV[ii] = valid[at] + sumV[ii - 1] + sumV[ii - iw] - sumV[ii - iw - 1];
    }
  }
  const rectSum = (arr: Float64Array, x0: number, y0: number, x1: number, y1: number): number =>
    arr[y1 * iw + x1] - arr[y0 * iw + x1] - arr[y1 * iw + x0] + arr[y0 * iw + x0];

  // Candidate window size, clamped into the image.
  const winW = Math.max(MIN_WINDOW, Math.min(w, Math.round(w * winRatioW)));
  const winH = Math.max(MIN_WINDOW, Math.min(h, Math.round(h * winRatioH)));

  // The scan inset: 5% per axis on BOTH sides, relaxed when the window cannot respect it.
  const insetX = Math.min(Math.floor(w * SCAN_INSET_FRACTION), Math.floor(Math.max(0, w - winW) / 2));
  const insetY = Math.min(Math.floor(h * SCAN_INSET_FRACTION), Math.floor(Math.max(0, h - winH) / 2));
  const maxX = w - insetX;
  const maxY = h - insetY;
  const minValid = winW * winH * 0.25;

  let bestX = insetX;
  let bestY = insetY;
  let bestAvg = -1;
  for (let y = insetY; y + winH <= maxY; y++) {
    for (let x = insetX; x + winW <= maxX; x++) {
      const v = rectSum(sumV, x, y, x + winW, y + winH);
      if (v < minValid) continue;
      const e = rectSum(sumE, x, y, x + winW, y + winH);
      const avg = e / v;
      if (avg > bestAvg) {
        bestAvg = avg;
        bestX = x;
        bestY = y;
      }
    }
  }
  // A flat image (no structure anywhere) falls back to the center.
  if (bestAvg < DETAIL_FLAT_ENERGY_FLOOR) return { u: 0.5, v: 0.5 };

  const u = Math.min(1, Math.max(0, (bestX + winW / 2) / w));
  const v = Math.min(1, Math.max(0, (bestY + winH / 2) / h));
  return { u, v };
}

/** The per-frame memo: key = `${frameId}:${thumbnailAssetId}` — one
 * computation per image, never per gesture (the value is the window's
 * DEFAULT anchor; a drag locks whatever the session established). */
const detailAnchorMemo = new Map<string, { u: number; v: number }>();

/**
 * Memoized variant keyed by `(frameId, thumbnailAssetId)`: `extract` runs at
 * most once per key and may return `undefined` (no thumbnail / decode not
 * warmed yet) — the center fallback applies. The memo never evicts: one
 * entry per document frame.
 */
export function resolveFrameDetailAnchor(
  key: string,
  winRatioW: number,
  winRatioH: number,
  extract: () => { readonly data: Uint8ClampedArray | Uint8Array; readonly width: number; readonly height: number } | undefined,
): { u: number; v: number } {
  const cached = detailAnchorMemo.get(key);
  if (cached) return cached;
  const input = extract();
  // Do NOT memoize a cold miss (thumbnail still decoding): otherwise the
  // fallback center would stick permanently for this frame.
  if (!input) return { u: 0.5, v: 0.5 };
  const result = resolveHighDetailAnchor(input, winRatioW, winRatioH);
  detailAnchorMemo.set(key, result);
  return result;
}
