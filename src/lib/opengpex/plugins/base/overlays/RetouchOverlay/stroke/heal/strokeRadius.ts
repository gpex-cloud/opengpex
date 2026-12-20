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
 * strokeRadius.ts — the heal stroke's ARC-POSITION EFFECTIVE RADIUS.
 *
 * A heal chapter is a stamp placed at one arc position of the stroke. Its
 * size must be the stroke's effective width AT THAT ARC — the same width the
 * Brush tool would paint there — not the definition's nominal full diameter.
 * The width the brush paints at an arc position is `size × pressure` where
 * the landed point's pressure already composes the input dynamics (pen
 * pressure, the fast-thin velocity EMA), multiplied by the taper envelope's
 * factor at that arc. This module rebuilds exactly that quantity from the
 * SHARED vector sampler's landed point stream: the session feeds the same
 * sampler the coverage stroke runs, so the chapters and the coverage stroke
 * share one width profile by construction.
 *
 * ZONE SEMANTICS (deliberate, documented): the envelope is evaluated with the
 * REQUESTED zone lengths (`diameter × TAPER_LENGTH_PER_SIZE × fraction`),
 * never arc-fraction-clamped. The commit path clamps the zones to 40% of the
 * stroke's final arc because it renders once at pointer-up; a heal chapter,
 * however, commits irrevocably while the stroke is still growing — clamping
 * against the not-yet-known total would leave the first chapters (queued
 * before any arc exists) at full radius and the stroke's entry would never
 * come to a point. Requested zones give every chapter its final taper factor
 * at queue time; on strokes long enough for the commit clamp to be inactive
 * (the normal case) the two agree exactly, and only a very short stroke's
 * chapters err toward MORE taper than the brush commit would render.
 *
 * PURE: plain numbers and typed arrays, no canvas, no GPU, deterministic.
 *
 * @module plugins/base/overlays/RetouchOverlay/stroke/heal/strokeRadius
 */

import type { StrokePoint } from '@opengpex/editor/core/types';
import {
  TAPER_LENGTH_PER_SIZE,
  TAPER_MIN_TIP_RATIO,
} from '@opengpex/editor/core/brush/strokeSampling';
import { taperPointFactor } from '@opengpex/editor/core/brush/strokeGeometry';

/**
 * The arc-position stamp step for a variable-radius stroke, in the
 * Photoshop-spacing semantic: a stamp every `spacing ratio × CURRENT
 * diameter`, so the step shrinks with the local effective radius and a
 * tapered tip is followed densely instead of being crossed at the full-
 * body pace. `baseSpacing` is the fixed step a constant-radius stroke runs
 * (the historical behavior); `max(1, …)` keeps a degenerate tip radius from
 * stalling the follower.
 *
 * ZERO-REGRESSION CONTRACT: for the nominal radius (`diameter / 2`) the
 * radius-proportional term IS `baseSpacing` (ratio × 2r = ratio × diameter),
 * so a constant-radius flow always takes the exact historical step.
 */
export function chapterStepFor(radiusPx: number, baseSpacing: number, spacingRatio: number): number {
  return Math.max(1, Math.min(baseSpacing, radiusPx * 2 * spacingRatio));
}

/**
 * The stroke's arc-indexed effective radius, consumed from the shared vector
 * sampler's landed points. Feed every sampler landing in order; read
 * {@link radiusAt} for each chapter's arc.
 */
export class StrokeRadiusProfile {
  private readonly halfDiameter: number;
  private readonly headZone: number;
  private readonly tailZone: number;
  private readonly pressures: number[] = [];
  private readonly arcs: number[] = [];
  /** Forward scan cursor — chapter arcs arrive in increasing order. */
  private cursor = 0;
  /** The last pushed point's position (the next arc increments from it). */
  private lastX = 0;
  private lastY = 0;

  constructor(diameter: number, taperHead: number, taperTail: number) {
    this.halfDiameter = Math.max(0, diameter) / 2;
    this.headZone = Math.max(0, diameter) * TAPER_LENGTH_PER_SIZE * Math.min(1, Math.max(0, taperHead));
    this.tailZone = Math.max(0, diameter) * TAPER_LENGTH_PER_SIZE * Math.min(1, Math.max(0, taperTail));
  }

  /** Appends one landed sampler point (arc derived incrementally). */
  push(p: StrokePoint): void {
    const arc =
      this.arcs.length > 0
        ? this.arcs[this.arcs.length - 1] +
          Math.hypot(p.x - this.lastX, p.y - this.lastY)
        : 0;
    this.pressures.push(Math.min(1, Math.max(0, p.pressure)));
    this.arcs.push(arc);
    this.lastX = p.x;
    this.lastY = p.y;
  }

  /** The total arc the profile has consumed so far. */
  get totalArc(): number {
    return this.arcs.length > 0 ? this.arcs[this.arcs.length - 1] : 0;
  }

  /**
   * The effective radius at arc position `arc`. `undefined` reads the stroke's
   * CURRENT end (the follower's newest stamp before its arc was known). The
   * pressure lane samples the nearest landed point (the landed stream's 2px
   * granularity bounds the error); the taper factor is evaluated with the
   * requested zones against the arc span known at call time — the tail ramp
   * deepens as the stroke extends past the chapter, exactly like the brush's
   * live preview tail.
   */
  radiusAt(arc?: number): number {
    if (this.pressures.length === 0) return this.halfDiameter;
    const a = arc ?? this.totalArc;
    // Forward scan to the nearest landed point at or before `a` (the landed
    // stream approximates the same path the follower measured, so the nearest
    // point's pressure is the local width the brush paints there).
    while (
      this.cursor + 1 < this.arcs.length &&
      Math.abs(this.arcs[this.cursor + 1] - a) <= Math.abs(this.arcs[this.cursor] - a)
    ) {
      this.cursor++;
    }
    const pressure = this.pressures[this.cursor];
    const factor = taperPointFactor(
      a,
      this.totalArc - a,
      this.headZone,
      this.tailZone,
      TAPER_MIN_TIP_RATIO,
    );
    return this.halfDiameter * pressure * factor;
  }
}
