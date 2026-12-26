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
 * tatMath.ts — the Targeted Adjustment Tool's PURE maths, split out of
 * `TatTool.tsx` so both the drag mapping and the press classification are
 * unit-testable without a DOM, a snapshot or React.
 *
 * Two contracts live here:
 *
 * 1. THE DRAG MAP. A vertical canvas drag maps 1 px of travel to 1 slider
 *    unit, upward = plus (the TAT convention: dragging up
 *    brightens/desaturates per the armed row's direction of "more"). The
 *    value accumulates onto the band parameter's value AT PRESS and is
 *    clamped to the ±100 slider domain at every step, so an overshooting
 *    drag pins at the rail and returning into range resumes exactly (no
 *    dead travel) — the clamp is applied to the TARGET, not to the delta.
 *
 * 2. THE CLASSIFICATION PIPELINE. The frozen snapshot's float track holds
 *    TRC-encoded, straight RGB in the DOCUMENT gamut; the HSL band mixer
 *    classifies hue on the grade chain's own domain: WORKING-GAMUT
 *    (ProPhoto) PRIMARIES encoded with the sRGB TRC — because `apply_stage`
 *    TRC-wraps the chain with the shared `linear_to_srgb`/`srgb_to_linear`
 *    pair, `adj_hsl_bands` never sees the working gamut's OWN 1.8 curve.
 *    The pipeline is therefore: sample → build a ColorValue tagged with the
 *    snapshot's gamut → `toWorkingLinearRgba` (decode source TRC + gamut
 *    matrix, stay LINEAR) → `linearToSrgb` (the chain's encode) →
 *    `rgbToHsl` → `classifyBand`. Both halves matter: skipping the gamut
 *    step would classify hues through the wrong primaries, and routing the
 *    conversion through `convertColorGamut`'s ENCODED output would land on
 *    the ProPhoto 1.8 curve — pure sRGB red measures ≈17° there but ≈20° in
 *    the chain's domain, enough to flip band routing for warm reds near the
 *    red/orange boundary — so the explicit linear→sRGB encode is what keeps
 *    TAT routing and GPU grading in the same colour space AND the same TRC.
 */

import type { GamutId } from '@opengpex/editor/core/types/primitives';
import type { ColorValue } from '@opengpex/editor/core/color';
import { WORKING_GAMUT } from '@opengpex/editor/core/color';
import { toWorkingLinearRgba } from '@opengpex/editor/core/color/ColorValue';
import { linearToSrgb } from '@opengpex/editor/core/color/trc';
import { classifyBand, rgbToHsl, hslToRgb, HSL_BAND_CENTERS } from '@opengpex/editor/core/color/hslBands';
import { HSL_BAND_KEYS } from '../protocols';
import type { HslBandName, HslBandParam } from '../protocols';
import type { HslBandsState } from '@opengpex/editor/core/types/models';

/** Slider domain of every HSL mixer row (and of the TAT drag). */
export const TAT_VALUE_MIN = -100;
export const TAT_VALUE_MAX = 100;

/** The fixed cycle order of the TAT's mid-drag Tab switch: hue → saturation →
 * lightness → hue (the mixer rows' own order, wrapping). */
const TAT_PARAM_CYCLE: readonly HslBandParam[] = ["hue", "saturation", "lightness"];

/** The param a mid-drag Tab press switches to, given the current one. */
export function cycleTatParam(current: HslBandParam): HslBandParam {
  const i = TAT_PARAM_CYCLE.indexOf(current);
  return TAT_PARAM_CYCLE[(i + 1) % TAT_PARAM_CYCLE.length];
}

/** Clamp a mixer value to the ±100 slider domain. */
export function clampTatValue(v: number): number {
  return Math.min(TAT_VALUE_MAX, Math.max(TAT_VALUE_MIN, v));
}

/**
 * The slider value a TAT drag should write, given the band parameter's value
 * at press, the press pointer Y and the CURRENT pointer Y. Upward travel
 * (current < start) yields positive units; every returned value is clamped,
 * and the mapping is pure so repeated dispatches of the same Y are
 * idempotent (the caller skips the write when the value is already parked).
 */
export function tatTargetValue(baseValue: number, startClientY: number, currentClientY: number): number {
  const deltaUnits = startClientY - currentClientY;
  return clampTatValue(baseValue + deltaUnits);
}

/**
 * CSS color for band slot `index`: the band's centre hue at a fixed
 * saturation/lightness (a vivid-but-not-neon swatch). Both the panel's chip
 * row and the TAT's drag label dot read THIS function, so a band is always
 * rendered in the same colour everywhere — computed from the band table at
 * module scope, never hardcoded hex.
 */
export function bandCssColor(index: number, s = 0.75, l = 0.55): string {
  const [r, g, b] = hslToRgb(HSL_BAND_CENTERS[index], s, l);
  const to8 = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 255);
  return `rgb(${to8(r)}, ${to8(g)}, ${to8(b)})`;
}

/**
 * Classify one TRC-encoded, straight RGB triple (the snapshot float track's
 * centre texel) into its HSL colour band, reproducing the grade chain's
 * classification domain first: decode the document TRC, transform primaries
 * into the working gamut in LINEAR light, then re-encode with the sRGB TRC
 * — the exact wrap `apply_stage` applies before `adj_hsl_bands` runs. See
 * the module doc above for why the working gamut's own 1.8 TRC must NOT be
 * used here.
 *
 * `alpha` rides along only so the ColorValue is well-formed — classification
 * is hue-only and alpha-blind. Values above the encoded 1.0 ceiling clamp at
 * the gamut/encode steps; that is harmless because the mixer's own HDR
 * pass-through never grades such texels anyway, so their band is unused.
 *
 * A fully neutral pixel has undefined hue (`rgbToHsl` sentinel h = 0, s = 0)
 * and classifies to `'red'` by the shared argmax — the same answer the GPU
 * mixer's weight function produces for that hue, which is the contract
 * (routing and rendering agree by construction); no chroma gate exists, in
 * line with the mixer's band model.
 */
export function classifySampledRgb(
  rgb: readonly [number, number, number],
  docGamut: GamutId,
): HslBandName {
  const bandIndex = classifyBand(sampledHueInChainDomain(rgb, docGamut));
  // Slot order of the protocol tuple mirrors `HSL_BAND_NAMES` (pinned by the
  // commands test), so indexing by the classifier's band slot is exact.
  return HSL_BAND_KEYS[bandIndex];
}

/**
 * The hue angle (degrees, 0..360) the GRADE CHAIN's band mixer would compute
 * for one TRC-encoded, straight RGB triple in the document gamut — the
 * classification domain spelled out as a number so tests (and diagnostics)
 * can pin it exactly: document TRC decode → working-gamut primaries in
 * LINEAR light → the chain's sRGB encode → CSS HSL. This is the single
 * seam where the TAT's colour handling meets the GPU's, and the guard
 * tests pin it against the ProPhoto-1.8 mis-encode that would drift ≈3°
 * around the warm-red boundary.
 */
export function sampledHueInChainDomain(
  rgb: readonly [number, number, number],
  docGamut: GamutId,
): number {
  const sampled: ColorValue = {
    space: docGamut,
    coords: { r: rgb[0], g: rgb[1], b: rgb[2] },
    alpha: 1,
    hex: '',
  };
  // Working-gamut LINEAR light (ProPhoto primaries) — the GPU buffer's currency.
  const [lr, lg, lb] = toWorkingLinearRgba(sampled, WORKING_GAMUT);
  // The chain's TRC wrap: linear_to_srgb is the WGSL pair's TS twin, so the
  // hue `classifyBand` sees here is byte-for-byte the hue `adj_hsl_bands` sees.
  return rgbToHsl([linearToSrgb(lr), linearToSrgb(lg), linearToSrgb(lb)]).h;
}

/**
 * Data-derived fallback for the HSL panel's chip selection: the band actually
 * carrying values — the one the user most plausibly came back to adjust. The
 * magnitude is the band's L1 sum across the trio (|hue|+|saturation|+|lightness|),
 * and ANY non-zero trio counts (the ±100 mixer domain has no sub-step noise:
 * a 1-unit value is as deliberate as a 40-unit one — unlike the curves
 * panel's 1/255 code-value epsilon, there is no display quantisation to
 * discount). Ties keep the earliest band in table order, which makes the
 * choice deterministic. An identity (or absent) state yields `null` — the
 * panel then falls back to its cold-start default band.
 */
export function deriveHslBandSelection(bands: HslBandsState | undefined): HslBandName | null {
  if (!bands) return null;
  let best: HslBandName | null = null;
  let bestMag = 0;
  for (const band of HSL_BAND_KEYS) {
    const t = bands[band];
    if (!t) continue;
    const mag = Math.abs(t.hue ?? 0) + Math.abs(t.saturation ?? 0) + Math.abs(t.lightness ?? 0);
    if (mag > bestMag) {
      bestMag = mag;
      best = band;
    }
  }
  return best;
}
