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
 * shared/pressure.ts — Pen pressure tracker shared by both brush engines.
 *
 * @module plugins/base/overlays/BrushOverlay/interactions/shared/pressure
 */

import * as P from '../../protocols';

/**
 * Pen pressure for this sample, clamped to (0, 1].
 *
 * A MOUSE reports 0.5 whenever a button is down (PointerEvent spec), which
 * would silently halve the painted tip against both the size slider and the
 * on-screen cursor ring — so mouse input is pinned to 1. Pen and touch keep
 * their reported pressure. A 0 report needs two different answers: at gesture
 * START it is the digitizer's first-contact artifact, so a small fixed
 * fallback seeds the stroke (0 would collapse the first tip segment to zero
 * width); MID-STROKE it is a hover/grip artifact, so the LAST known good
 * pressure is reused instead of snapping back to a constant (which would
 * jump the width every time the hardware dropped the signal).
 */
export const makeSamplePressure = (): (rawPressure: number, pointerType: string, isStart: boolean) => number => {
  let lastPenPressure = P.PEN_INITIAL_FALLBACK_PRESSURE;
  return (rawPressure: number, pointerType: string, isStart: boolean): number => {
    if (pointerType !== 'pen' && pointerType !== 'touch') return 1;
    if (rawPressure > 0) {
      const clamped = Math.min(1, rawPressure);
      lastPenPressure = clamped;
      return clamped;
    }
    return isStart ? P.PEN_INITIAL_FALLBACK_PRESSURE : lastPenPressure;
  };
};
