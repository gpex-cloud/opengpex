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
 * shared/gesture.ts — Rope stabilizer + sampling-threshold skeleton shared by
 * both brush engines. Each handler layers its own per-sample dynamics
 * (velocity estimation, preview tails) on top of the landed/sub-threshold
 * decision this module makes.
 *
 * @module plugins/base/overlays/BrushOverlay/interactions/shared/gesture
 */

import { advanceRope } from '../../geometry';

/** Result of one raw pointer sample run through the rope + threshold. */
export interface RopeSample {
  /** true = the sample escaped the sampling threshold and must LAND (be appended). */
  landed: boolean;
  /** The rope's post-advance position (canvas px) — the sample coordinates. */
  x: number;
  y: number;
}

export interface RopeSampler {
  /** Seed the rope and the sampling anchor at the gesture's first contact point. */
  reset(x: number, y: number): void;
  /** Current rope position — the stroke's effective end point (stabilizer semantics). */
  readonly rope: { x: number; y: number };
  /**
   * Advance the rope toward `raw` with the given slack (canvas px) and decide
   * landing. A sub-threshold result keeps the rope state but does NOT move the
   * anchor: the threshold accumulates against the last LANDED sample, not the
   * transient rope, so slow drags still land once the rope escapes far enough.
   */
  advance(raw: { x: number; y: number }, slack: number, minSampleDistancePx: number): RopeSample;
}

export const createRopeSampler = (): RopeSampler => {
  let ropeX = 0;
  let ropeY = 0;
  let anchorX = 0;
  let anchorY = 0;
  return {
    reset(x: number, y: number): void {
      ropeX = x;
      ropeY = y;
      anchorX = x;
      anchorY = y;
    },
    get rope() {
      return { x: ropeX, y: ropeY };
    },
    advance(raw: { x: number; y: number }, slack: number, minSampleDistancePx: number): RopeSample {
      const rp = advanceRope({ x: ropeX, y: ropeY }, raw, slack);
      ropeX = rp.x;
      ropeY = rp.y;
      if (Math.hypot(rp.x - anchorX, rp.y - anchorY) < minSampleDistancePx) {
        return { landed: false, x: rp.x, y: rp.y };
      }
      anchorX = rp.x;
      anchorY = rp.y;
      return { landed: true, x: rp.x, y: rp.y };
    },
  };
};
