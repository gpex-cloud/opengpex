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
 * filterMaskStrokeDirtyRects.ts — the main-thread TRANSIENT registry of live
 * filter-mask stroke dirty rects (batch 7a's volatile side channel).
 *
 * WHY A REGISTRY (and not a field on the scene): the dirty rect is a
 * per-frame transient that must never enter the render `Scene` — it would
 * leak into the composite signature, serialization, and stage summaries. It
 * is produced by the retouch stroke session (editor side) and consumed by the
 * render graph's masked-filter builder (engine side) within ONE synchronous
 * main-thread render tick, so a plain module map with explicit publish /
 * consume operations is the smallest channel that crosses that seam without
 * touching `Scene`, `IEngine.render`, or the upload plan.
 *
 * PROTOCOL (both sides run on the main thread; ordering is deterministic):
 *   1. The session publishes a record on EVERY dispatched stamp: it unions
 *      the stamp's footprint into its accumulated window and OVERWRITES the
 *      slot. The window restarts from the current stamp whenever the engine
 *      has consumed through a version at or after the window's start (checked
 *      via {@link filterMaskStrokeDirtyConsumedThrough}) — that is what keeps
 *      the rect "stamps since the last render", not "stamps since stroke
 *      start".
 *   2. The builder CONSUMES the record once per layer with a live filter-mask
 *      stage ({@link consumeFilterMaskStrokeDirtyRect}): the record is removed
 *      and the slot's consumed-through version advances to the record's
 *      `toVersion`. Consumption is atomic with the read, so a record is
 *      handed to the engine exactly once.
 *
 * STALENESS IS SAFE: a record that is never consumed (paused ticker, culled
 * layer, skipped render) simply lingers; the session keeps extending the same
 * window (its start version stays above the consumed-through marker), and the
 * Pass's from/to version continuity check against its cache slot independently
 * rejects any record that cannot be a complete delta — falling back to the
 * conservative union compose. A wrong rect can therefore cost performance,
 * never correctness.
 */

import type { FilterMaskStrokeDirtyRect } from '@opengpex/editor/core/types';

/** One stroke's published record + how far the engine has consumed it. */
interface FilterMaskStrokeDirtySlot {
  /** The record published by the producer, awaiting engine consumption. */
  current: FilterMaskStrokeDirtyRect | null;
  /**
   * The `toVersion` of the last CONSUMED record (0 = nothing consumed yet).
   * Read by the producer to decide whether its accumulation window must
   * restart from the current stamp.
   */
  consumedThroughVersion: number;
}

/** Keyed by host layer id — one live stroke per layer at a time (exclusive gestures). */
const slots = new Map<string, FilterMaskStrokeDirtySlot>();

function slotOf(layerId: string): FilterMaskStrokeDirtySlot {
  let slot = slots.get(layerId);
  if (!slot) {
    slot = { current: null, consumedThroughVersion: 0 };
    slots.set(layerId, slot);
  }
  return slot;
}

/**
 * Publish (overwrite) the stroke's current accumulated dirty-rect record.
 * Called by the session on every dispatched stamp, AFTER the override
 * dispatch returned the issued version, so `record.toVersion` is the exact
 * version the engine will observe on this frame's override entry.
 */
export function publishFilterMaskStrokeDirtyRect(
  layerId: string,
  record: FilterMaskStrokeDirtyRect,
): void {
  slotOf(layerId).current = record;
}

/**
 * Consume the layer's published record, if any: returns it and advances the
 * consumed-through marker to its `toVersion`. Called by the masked-filter
 * builder for a layer with a live filter-mask stage — at most once per
 * render. A layer whose record is absent (no live stroke) consumes nothing.
 */
export function consumeFilterMaskStrokeDirtyRect(
  layerId: string,
  instanceId: string,
): FilterMaskStrokeDirtyRect | undefined {
  const slot = slots.get(layerId);
  const current = slot?.current;
  if (!current || current.instanceId !== instanceId) return undefined;
  slot.current = null;
  slot.consumedThroughVersion = current.toVersion;
  return current;
}

/**
 * The last consumed record's `toVersion` for this layer/instance (0 = none).
 * The producer reads this to detect that the engine consumed its accumulated
 * window and the next stamp must start a fresh rect.
 */
export function filterMaskStrokeDirtyConsumedThrough(layerId: string): number {
  return slots.get(layerId)?.consumedThroughVersion ?? 0;
}

/** Test seam: clears every slot (module state never leaks across suites). */
export function resetFilterMaskStrokeDirtyRectsForTests(): void {
  slots.clear();
}
