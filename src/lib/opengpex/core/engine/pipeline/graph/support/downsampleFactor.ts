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
 * downsampleFactor.ts — Pure area-capped integer downscale factor helper.
 *
 * Given an extent `(width, height)` and a pixel budget `maxPixels`, returns the
 * smallest positive integer divisor (`1`, `2`, `3`, …) whose reduced area fits
 * within `maxPixels`. Pure math — no WebGPU imports, no preview coupling.
 *
 * @module core/engine/pipeline/graph/support/downsampleFactor
 */

/** Default texel budget (2^20 = 1,048,576 texels, e.g. 1024×1024). */
export const DEFAULT_TEXEL_BUDGET = 1_048_576;

/**
 * Resolve the smallest positive integer divisor `factor >= 1` such that
 * `(width * height) / (factor * factor) <= maxPixels`.
 * Degenerate (non-finite / non-positive) extents or budgets return `1`.
 */
export function resolveDownscaleFactor(
  width: number,
  height: number,
  maxPixels: number = DEFAULT_TEXEL_BUDGET,
): number {
  if (!(Number.isFinite(width) && Number.isFinite(height))) return 1;
  if (!(width > 0 && height > 0)) return 1;
  if (!(Number.isFinite(maxPixels) && maxPixels > 0)) return 1;
  const area = width * height;
  if (area <= maxPixels) return 1;
  let factor = 1;
  while (area / (factor * factor) > maxPixels) factor += 1;
  return factor;
}

// ── Interactive-preview budget policy ────────────────────────────────────────

/**
 * Preview-budget policy switch. `true` locks the interactive filter-preview
 * budget to `DEFAULT_TEXEL_BUDGET` (the legacy fixed-budget behavior and A/B
 * baseline). `false` derives the budget from the visible canvas area per drag
 * session so images at or below display size skip downsampling entirely.
 */
export const FAST_DOWNSAMPLING = false;

/** Floor of the visible-area preview budget in texels (1× DEFAULT_TEXEL_BUDGET). */
export const MIN_PREVIEW_TEXEL_BUDGET = DEFAULT_TEXEL_BUDGET;

/** Ceiling of the visible-area preview budget in texels (2× DEFAULT_TEXEL_BUDGET). */
export const MAX_PREVIEW_TEXEL_BUDGET = 2 * DEFAULT_TEXEL_BUDGET;

/**
 * Compute the interactive-preview texel budget from what the view actually
 * displays: the canvas rectangle scaled by the camera, clipped to the
 * viewport, measured in CSS pixels (device-pixel ratio is deliberately NOT
 * folded in — honoring dpr² would multiply per-frame composite cost by 4+ on
 * Retina panels for detail the CSS layout already bounds). Clamped into
 * [MIN_PREVIEW_TEXEL_BUDGET, MAX_PREVIEW_TEXEL_BUDGET]; degenerate inputs fall
 * back to MIN_PREVIEW_TEXEL_BUDGET.
 */
export function computePreviewTexelBudget(
  canvasW: number,
  canvasH: number,
  viewportW: number,
  viewportH: number,
  scale: number,
): number {
  const k = Number.isFinite(scale) && scale > 0 ? scale : 1;
  const displayW = Math.min(viewportW, canvasW * k);
  const displayH = Math.min(viewportH, canvasH * k);
  const area = displayW * displayH;
  if (!Number.isFinite(area) || area <= 0) return MIN_PREVIEW_TEXEL_BUDGET;
  return Math.min(MAX_PREVIEW_TEXEL_BUDGET, Math.max(MIN_PREVIEW_TEXEL_BUDGET, Math.round(area)));
}
