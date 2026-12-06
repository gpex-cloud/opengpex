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
 * downsampleFactor.ts — Pure area-capped power-of-two downscale factor helper.
 *
 * Given an extent `(width, height)` and a pixel budget `maxPixels`, returns the
 * smallest power-of-two integer divisor (`1`, `2`, `4`, …) whose reduced area
 * fits within `maxPixels`. Pure math — no WebGPU imports, no preview coupling.
 *
 * @module core/engine/pipeline/graph/support/downsampleFactor
 */

/** Default texel budget (2^20 = 1,048,576 texels, e.g. 1024×1024). */
export const DEFAULT_TEXEL_BUDGET = 1_048_576;

/**
 * Resolve the smallest power-of-two integer divisor `factor >= 1` such that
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
  while (area / (factor * factor) > maxPixels) factor *= 2;
  return factor;
}
