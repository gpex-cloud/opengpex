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
 * strokeProbe.ts — the probe sink for the LAST committed brush stroke's
 * frozen inputs, consumed by the harness GPU parity gate (the machine gate
 * that compares the Brush layer's committed alpha against the offscreen
 * coverage production's alpha byte by byte on the real device).
 *
 * WHY THIS EXISTS: neither brush route retains its pre-render inputs in the
 * committed record. The vector commit stores only the POST-taper payload
 * points (replaying them through the coverage producer would double-apply
 * the taper envelope), and the dab commit produces a baked image asset with
 * the trajectory dropped entirely. The parity gate therefore needs the exact
 * frozen state each commit consumed — the raw sampler point stream (canvas
 * space), the frozen paint params (whose jitter `seed` the stamp sampler
 * draws from), and the owning definition id — published at the one point
 * where that state is in hand.
 *
 * CONTRACT: pure read-only bookkeeping. Publication happens once per commit
 * with the state as-consumed (the vector publication follows the tighten
 * guard, the dab publication follows the bake's stream-length guard, so a
 * stroke that bailed before rendering never overwrites the sink). Consumers
 * clear the sink before arming a gesture and consume atomically after the
 * commit settles. Rendering behavior is untouched by every call here.
 *
 * @module core/brush/strokeProbe
 */

import type { StrokePoint } from '@opengpex/editor/core/types';

/** One committed stroke's frozen inputs (plain JSON-serializable data). */
export interface ProbeStrokeSnapshot {
  /** The engine route the commit rendered through. */
  readonly mode: 'vector' | 'dab';
  /** The brush library id the gesture's tool slot resolved to. */
  readonly defId: string | null;
  /** The raw frozen point stream in CANVAS space (the sampler output the
   *  commit consumed, before any box re-basing or taper envelope). */
  readonly points: readonly StrokePoint[];
  /** The frozen paint params (PaintParams | DabPaintParams, plain clone). */
  readonly params: Record<string, unknown>;
}

let last: ProbeStrokeSnapshot | null = null;

/** Publishes one commit's frozen inputs (overwrites any previous stroke). */
export function publishProbeStroke(snapshot: ProbeStrokeSnapshot): void {
  last = snapshot;
}

/** Atomic consume: returns the last published snapshot and clears the sink. */
export function consumeProbeStroke(): ProbeStrokeSnapshot | null {
  const snap = last;
  last = null;
  return snap;
}

/** Clears the sink without consuming (pre-gesture hygiene for consumers). */
export function clearProbeStroke(): void {
  last = null;
}
