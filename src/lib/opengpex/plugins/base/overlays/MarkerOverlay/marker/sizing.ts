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

// ─── Marker Stroke Width Adaptive Utilities ──────────────────────────────────
//
// Resolution-adaptive stroke-width ceiling rules for the marker tool. They
// live here (the marker tool's own domain) rather than in any UI drawer: the
// marker panel is just this domain's consumer, and marker-geometry knowledge
// must not be owned by a UI module.

/** Static fallback for the marker stroke-width slider max when no canvas is open. */
const MARKER_STROKE_STATIC_MAX = 50;

/**
 * Dynamic slider maximum for the marker stroke width, by canvas size — the
 * same idea as the text tool's `getDynamicTextSizeMax`: a 50 px ceiling is
 * plenty on a 1000 px screenshot but invisible on a 6000 px photo, while a
 * fixed large ceiling makes the slider too coarse on small images.
 *
 * Rules:
 * - Always >= 50
 * - For large canvases, 5% of the canvas short side, rounded UP to a multiple
 *   of 5 (3042 px → 155, 3140 px → 160)
 * - Hard cap at ABSOLUTE_MARKER_STROKE_MAX
 */
export function getDynamicMarkerStrokeMax(canvasW?: number, canvasH?: number): number {
  if (!canvasW || !canvasH) return MARKER_STROKE_STATIC_MAX;
  const shortSide = Math.min(canvasW, canvasH);
  // Round UP to a multiple of 5 so the ceiling reads as a tidy number
  // (3042 px → 152.1 → 155, not 152).
  const scaled = Math.ceil((shortSide * 0.05) / MARKER_STROKE_MAX_STEP) * MARKER_STROKE_MAX_STEP;
  return Math.min(ABSOLUTE_MARKER_STROKE_MAX, Math.max(MARKER_STROKE_STATIC_MAX, scaled));
}

/** The dynamic ceiling snaps up to this granularity. */
const MARKER_STROKE_MAX_STEP = 5;

/** Absolute maximum for the stroke-width number input (regardless of slider range). */
export const ABSOLUTE_MARKER_STROKE_MAX = 400;
