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
 * hslBands.ts — the HSL colour-band mixer's SINGLE SOURCE OF TRUTH.
 *
 * Owns the 8-band table (centre hue, falloff end radius, plateau radius), the
 * per-hue band weights, the band classifier and the standard CSS HSL
 * conversions. Three consumers reuse THIS module so they can never disagree:
 *   • the WGSL fragment (`engine/gpu/shaders/adjust.ts`) carries a literal
 *     mirror of the table, and a guard test pins the mirror to these exports
 *     value-for-value;
 *   • the Targeted Adjustment Tool classifies a sampled pixel with
 *     `classifyBand` and must land in exactly the band the renderer would
 *     grade — guaranteed because both use the same weight function;
 *   • the CPU thumbnail mirror of the grade chain reuses the same maths.
 *
 * WHY 8 NON-UNIFORM CENTRES (not 6 uniform bands, no
 * Master): the warm region (0-90°) carries most photographic subject matter —
 * skin in particular — so orange gets its own band (its centre 30° is the
 * skin-tone hue); 6 uniform bands would leave skin straddling the red/yellow
 * boundary, adjusted by neither or both. The cool region needs fewer, wider
 * bands because ambient colour casts concentrate there. There is deliberately
 * NO "Master" band: global saturation/hue already live in the basic grade arm
 * (`AdjustmentState.saturation` / `.hueRotate`), and a second global entry
 * point would make the two fight for the same pixels with different maths.
 * The centre values are community-derived reference values from mainstream
 * raw editors; they are FROZEN here and
 * in the golden tests — changing one is a behaviour change, not a refactor.
 *
 * WHY PLATEAU + SMOOTHSTEP FALLOFF: a band must not tint hues it plainly owns
 * (the plateau holds the raw weight at exactly 1 inside `p` degrees of the
 * centre), while adjacent bands must hand over gradually or the boundary shows
 * as a visible step. `1 - smoothstep(p, R, d)` is the CSS smoothstep
 * `t²(3-2t)` on the distance window `[p, R]`: zero slope at both ends, so the
 * weight leaves the plateau and reaches zero with no corner.
 *
 * WHY PARTITION-OF-UNITY NORMALISATION: neighbouring plateaus overlap (the
 * falloff of one band starts before its neighbour's plateau ends), so the raw
 * weights alone can sum to more or less than 1 across a boundary. Dividing by
 * their sum makes the weights a partition of unity everywhere: with all hue
 * shifts equal, a fully-covered hue moves by exactly that shift (no dip at the
 * seam), and interpolation between two bands' different gains is linear in the
 * overlap — the seamless cross-band feel. The band table guarantees every hue on the
 * circle sits inside at least one falloff window, so the sum never hits zero.
 *
 * @module core/color/hslBands
 */

import type { HslBandTrio } from '@opengpex/editor/core/types/models';

// Re-exported so batch consumers can import the band-state vocabulary from
// this module; the definition itself lives in `types/models.ts` next to the
// other grade-arm state types (single type authority).
export type { HslBandTrio } from '@opengpex/editor/core/types/models';

/** Number of colour bands (red..magenta); the array length of every table below. */
export const HSL_BAND_COUNT = 8;

/** Band names in slot order — index i corresponds to every per-band table row i.
 * A literal tuple on purpose: consumers index band-keyed state shapes with it
 * (`state[band]`) without casting, and the union doubles as the `HslBandName`
 * type. String-typed callers (a descriptor's unknown band name) widen with
 * `as readonly string[]` at their own call site. */
export const HSL_BAND_NAMES = [
  'red', 'orange', 'yellow', 'green', 'aqua', 'blue', 'purple', 'magenta',
] as const;

/** The band-name union — every valid key of `HslBandsState`. */
export type HslBandName = (typeof HSL_BAND_NAMES)[number];

/** Band centre hue angles in degrees, [0,360). Slot order = `HSL_BAND_NAMES`. */
export const HSL_BAND_CENTERS: readonly number[] = [0, 30, 60, 120, 180, 240, 280, 320];

/** Falloff END radius in degrees: weight is exactly 0 at `d >= R` from the centre. */
export const HSL_BAND_RADII: readonly number[] = [30, 30, 30, 60, 60, 40, 40, 40];

/** Plateau radius in degrees (= 0.4·R): full weight 1 for `d <= p`. */
export const HSL_BAND_PLATEAUS: readonly number[] = [12, 12, 12, 24, 24, 16, 16, 16];

/** Standard CSS smoothstep `t²(3-2t)` clamped to [0,1] on `x` between `a` and `b`. */
function smoothstep(a: number, b: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

/**
 * Shortest distance between hue angles `h` and `c` on the 360° colour circle,
 * wrapped into [0,180]. Handles inputs outside [0,360) (negative hues,
 * h = c ± 360k all collapse to 0).
 */
export function ringDistance(h: number, c: number): number {
  let d = Math.abs(h - c) % 360;
  if (d > 180) d = 360 - d;
  return d;
}

/**
 * Normalised band weights at hue `h` — a partition of unity over the 8 bands
 * (sums to exactly 1 for every hue). Raw weight of band i is
 * `1 - smoothstep(p_i, R_i, ringDistance(h, c_i))`: 1 inside the plateau, a
 * smooth CSS-smoothstep slide to 0 across the transition zone, 0 beyond. The
 * returned array is freshly allocated; index = band slot index.
 */
export function bandWeights(h: number): readonly number[] {
  const raw = new Array<number>(HSL_BAND_COUNT);
  let sum = 0;
  for (let i = 0; i < HSL_BAND_COUNT; i++) {
    const d = ringDistance(h, HSL_BAND_CENTERS[i]);
    const w = 1 - smoothstep(HSL_BAND_PLATEAUS[i], HSL_BAND_RADII[i], d);
    raw[i] = w;
    sum += w;
  }
  // The frozen table keeps sum > 0 for every hue on the circle; the equal-split
  // fallback exists only so a non-finite/NaN input cannot return NaN weights.
  if (!(sum > 0)) {
    return raw.map(() => 1 / HSL_BAND_COUNT);
  }
  for (let i = 0; i < HSL_BAND_COUNT; i++) {
    raw[i] /= sum;
  }
  return raw;
}

/**
 * The band a hue belongs to: the argmax of {@link bandWeights}. The Targeted
 * Adjustment Tool uses this to route a sampled pixel to its band, and because
 * it shares the exact weight function the GPU mixer uses, classification and
 * rendering agree by construction — a picked leaf is graded as green because
 * green holds the largest weight at that hue, full stop.
 * Ties resolve to the lowest band index (deterministic).
 */
export function classifyBand(h: number): number {
  const w = bandWeights(h);
  let best = 0;
  for (let i = 1; i < HSL_BAND_COUNT; i++) {
    if (w[i] > w[best]) best = i;
  }
  return best;
}

/**
 * RGB (components in [0,1]) → standard CSS/W3C HSL. `h` ∈ [0,360), `s`,`l` ∈
 * [0,1]. A gray (all channels equal, delta = 0) yields h = 0, s = 0 — the hue
 * is undefined there and zero is the sentinel, avoiding the 0/0 division.
 */
export function rgbToHsl(rgb: readonly [number, number, number]): { h: number; s: number; l: number } {
  const [r, g, b] = rgb;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const delta = max - min;
  if (delta === 0) {
    return { h: 0, s: 0, l };
  }
  const s = l > 0.5 ? delta / (2 - max - min) : delta / (max + min);
  let h: number;
  if (max === r) {
    h = ((g - b) / delta + (g < b ? 6 : 0)) * 60;
  } else if (max === g) {
    h = ((b - r) / delta + 2) * 60;
  } else {
    h = ((r - g) / delta + 4) * 60;
  }
  return { h: h % 360, s, l };
}

/**
 * Standard CSS/W3C HSL → RGB. `h` in degrees (wrapped into [0,360)), `s`,`l`
 * ∈ [0,1]; returns components in [0,1]. The classic chroma/secondary/X
 * construction on the 60° hue sectors.
 */
export function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const hh = ((h % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = hh / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  const m = l - c / 2;
  let rgb: [number, number, number];
  if (hp < 1) rgb = [c, x, 0];
  else if (hp < 2) rgb = [x, c, 0];
  else if (hp < 3) rgb = [0, c, x];
  else if (hp < 4) rgb = [0, x, c];
  else if (hp < 5) rgb = [x, 0, c];
  else rgb = [c, 0, x];
  return [rgb[0] + m, rgb[1] + m, rgb[2] + m];
}
