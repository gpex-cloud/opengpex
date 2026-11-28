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
 * shared/input.ts — High-frequency pointer input expansion shared by both
 * brush engines.
 *
 * @module plugins/base/overlays/BrushOverlay/interactions/shared/input
 */

import { InteractionEvent } from '@opengpex/editor/core/types';

/** One sample position in canvas coordinates; `pressure` absent = use the live pointer pressure. */
export interface PointerSample {
  x: number;
  y: number;
  pressure?: number;
}

/**
 * Expand a pointermove into per-sub-event canvas samples.
 *
 * High-frequency input: a 240Hz+ digitizer batches several historical events
 * into one pointermove. Feeding them all keeps the rope and any downstream
 * dynamics estimator sampling at true input rate instead of the batch rate.
 * Each sub-event's canvas position is recovered by its SCREEN offset from the
 * batch's final event (whose canvas position the interaction layer already
 * computed) divided by camera zoom — valid because the stage projection is a
 * pure translate+scale.
 */
export const collectPointerSamples = (e: InteractionEvent): PointerSample[] => {
  const native = e.nativeEvent;
  // Duck-typed on purpose: `instanceof PointerEvent` fails in environments
  // that shadow or omit the global (some WebViews, test harnesses) even
  // though the event carries the real coalesced feed — the function check
  // is the only reliable capability test.
  const coalesced =
    typeof (native as Partial<PointerEvent>).getCoalescedEvents === 'function'
      ? (native as PointerEvent).getCoalescedEvents()
      : null;
  if (coalesced && coalesced.length > 1) {
    const k = e.activeFrame.camera.k || 1;
    const samples: PointerSample[] = [];
    for (const ev of coalesced) {
      samples.push({
        x: e.point.canvas.x + (ev.clientX - native.clientX) / k,
        y: e.point.canvas.y + (ev.clientY - native.clientY) / k,
        pressure: ev.pressure,
      });
    }
    return samples;
  }
  return [{ x: e.point.canvas.x, y: e.point.canvas.y }];
};
