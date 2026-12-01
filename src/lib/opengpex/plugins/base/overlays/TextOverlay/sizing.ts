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
 * SPDX-License-Identifier: GPL-3.0-only
 */

// ─── Text Size Adaptive Utilities ──────────────────────────────────────────────
//
// Resolution-adaptive text sizing rules for the text tool. They live here (the
// text tool's own domain) rather than in any UI drawer: both the CraftDrawer
// text panel and TextOverlay itself consume them, and domain algorithms must
// not be owned by a UI module.

/**
 * Reference font size calculation constants.
 * Strategy: use a percentage of the canvas short side, clamped to a reasonable range.
 */
const REF_RATIO = 0.04;    // 4% of canvas short side
const REF_MIN = 18;         // Minimum reference value (floor for tiny canvases)
const REF_MAX = 200;        // Maximum reference value (cap to avoid overly large initial size)

/**
 * Snaps a raw font size value to a "nice" number for better UX.
 * Rounding thresholds:
 *   ≥ 100 → snap to nearest 10 (100, 110, 120, ...)
 *    ≥ 50 → snap to nearest 5  (50, 55, 60, ...)
 *     < 50 → snap to nearest even number (18, 20, 22, 24, ...)
 */
function snapToNiceSize(raw: number): number {
  if (raw >= 100) return Math.round(raw / 10) * 10;
  if (raw >= 50) return Math.round(raw / 5) * 5;
  return Math.round(raw / 2) * 2;
}

/**
 * Computes a resolution-adaptive reference font size based on canvas dimensions.
 *
 * Formula: fontSize = snapToNice(clamp(shortSide × RATIO, MIN, MAX))
 *
 * Examples:
 *   800×600   → 24px (web-level)
 *   1920×1080 → 44px (presentation-level)
 *   3024×4032 → 120px (photography-level)
 *   530×530   → 22px (small canvas)
 *   300×300   → 18px (floor)
 */
export function getReferenceFontSize(canvasW: number, canvasH: number): number {
  const shortSide = Math.min(canvasW, canvasH);
  const raw = Math.max(REF_MIN, Math.min(REF_MAX, shortSide * REF_RATIO));
  return snapToNiceSize(raw);
}

/**
 * Static fallback for slider max when canvas dimensions are unavailable.
 */
const TEXT_SIZE_STATIC_MAX = 200;

/**
 * Computes a dynamic slider maximum for text size based on canvas dimensions.
 *
 * Rules:
 * - Always >= 200 (ensures basic usability)
 * - For large canvases, expands to 50% of the canvas short side
 *   (e.g. 3000px canvas → max=1500)
 * - Hard cap at 2000 (prevents extreme edge cases)
 */
export function getDynamicTextSizeMax(canvasW?: number, canvasH?: number): number {
  if (!canvasW || !canvasH) return TEXT_SIZE_STATIC_MAX;
  const shortSide = Math.min(canvasW, canvasH);
  return Math.min(2000, Math.max(TEXT_SIZE_STATIC_MAX, Math.round(shortSide * 0.5)));
}

/** Absolute maximum for number input (regardless of slider range) */
export const ABSOLUTE_TEXT_SIZE_MAX = 2000;

/** Minimum font size constant */
export const TEXT_SIZE_MIN = 6;
