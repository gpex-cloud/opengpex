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
 * strokeWetBand.ts — the wet-edges blur band derived purely from the brush.
 *
 * The band radius is a STROKE-SHAPE property (how far past the deposited ink
 * the watercolor rim reads), so its derivation lives in core/brush: it takes
 * no device, no trajectory and no scene — only the brush diameter. Its three
 * consumers sit on both sides of the engine GPU seam (the dab wet shader
 * module, the scene translator, the overlay gesture's bake request) and all
 * derive the identical value from this one source, so preview and commit
 * cannot drift — and the overlay never has to import `core/engine/gpu/*` to
 * reach the derivation.
 *
 * @module core/brush/strokeWetBand
 */

/** Upper bound of the blur band radius: taps loop over this constant span. */
export const DAB_WET_MAX_RADIUS = 32;

/**
 * The wet-edge band radius for a brush, derived from its diameter (`size`,
 * logical px): 15% of the diameter, clamped to a 2..32 px working range and
 * rounded to whole px (the blur radius is an integer tap count, and the
 * integer form keeps the cache signatures stable literals). Real-machine
 * tuned from 30%: on a filled blob the old wide band read as a ragged fringe
 * around a hollow pie — 15% keeps the watercolor sink tight. Translation-time
 * policy: the scene translator derives `DabParams.wet.bandPx` with this, and
 * the gesture's bake request derives the identical value from the frozen
 * brush size so preview and commit cannot drift. It lives in core/brush so
 * the shader module, the scene translator and the overlay gesture share one
 * source without crossing the engine GPU seam.
 */
export function dabWetBandPx(size: number): number {
  return Math.round(Math.min(DAB_WET_MAX_RADIUS, Math.max(2, size * 0.15)));
}
