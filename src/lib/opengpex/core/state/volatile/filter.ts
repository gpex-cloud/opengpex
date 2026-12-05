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
 * filter.ts — the FILTER-DOMAIN volatile station (the transient state of the
 * live pixel-filter mask stroke). Like straighten.ts / vector.ts, the station
 * is named after its feature and owns the wire contract (payload type plus
 * read/write helpers); the delivery MECHANISM below stays module-private.
 *
 * WHAT CROSSES THIS STATION: the per-frame dirty rect of a live filter-mask
 * stroke. It is produced by the retouch stroke session (editor side) and
 * consumed by the render graph's masked-filter builder (engine side) within
 * ONE synchronous main-thread render tick. The rect must never enter the
 * render `Scene` — it would leak into the composite signature, serialization,
 * and stage summaries — so a plain module map with explicit publish / consume
 * operations is the smallest channel that crosses that seam without touching
 * `Scene`, `IEngine.render`, or the upload plan. (A second resident, the
 * interactive blur-preview drag flag, shares the station below — same seam,
 * value-mirror semantics.)
 *
 * NOT THE VALUE-MIRROR CHANNEL: `VolatileState.transient` slots are value
 * mirrors — overwritten and cleared by key, re-readable by any consumer every
 * frame. This station's channel is a CONSUME-ONCE mailbox with a
 * consumed-through watermark: the record is handed to its consumer exactly
 * once (the engine builder reads it at most once per frame), and consumption
 * is what advances the marker the producer consults. A second consumer must
 * never be pointed at these helpers — they would silently steal records from
 * the builder.
 *
 * WHY THE MECHANISM IS PRIVATE: this mailbox has exactly one producer family
 * (the stroke session) and exactly one consumer (the masked-filter builder).
 * House lesson learned elsewhere: do not build generic APIs for a single
 * consumer — expose only the filter-domain verbs below, and promote the
 * mechanism to a shared piece when a second consumer actually appears.
 *
 * PROTOCOL (both sides run on the main thread; ordering is deterministic):
 *   1. The session publishes a record on EVERY dispatched stamp: it unions
 *      the stamp's footprint into its accumulated window and OVERWRITES the
 *      slot. The window restarts from the current stamp whenever the engine
 *      has consumed through a version at or after the window's start (checked
 *      via {@link consumedThrough}) — that is what keeps
 *      the rect "stamps since the last render", not "stamps since stroke
 *      start".
 *   2. The builder CONSUMES the record once per layer with a live filter-mask
 *      stage ({@link consumeStrokeDirtyRect}): the record is removed
 *      and the slot's consumed-through version advances to the record's
 *      `toVersion`. Consumption is atomic with the read, so a record is
 *      handed to the engine exactly once. The instanceId guard lives HERE in
 *      the domain layer: a mismatched instance returns undefined and must not
 *      clear the slot nor advance the watermark — a stale consumer id may
 *      never look like consumption.
 *
 * STALENESS IS SAFE: a record that is never consumed (paused ticker, culled
 * layer, skipped render) simply lingers; the session keeps extending the same
 * window (its start version stays above the consumed-through marker), and the
 * Pass's from/to version continuity check against its cache slot independently
 * rejects any record that cannot be a complete delta — falling back to the
 * conservative union compose. A wrong rect can therefore cost performance,
 * never correctness.
 */

import type { LocalRect } from '@opengpex/editor/core/types';

/**
 * The per-frame transient dirty region of one live filter-mask stroke — the
 * union of every stamp footprint painted SINCE THE ENGINE LAST CONSUMED a
 * record of this stroke, in LAYER-LOCAL LOGICAL px (the same frame the
 * override entry's `bounds` uses).
 *
 * It rides the volatile override channel ONLY: it never lands in Redux (the
 * fmask draft is never merged), never enters the render `Scene` (the filter
 * translator must not copy it into a stage descriptor), and therefore never
 * contributes to any composite signature or stage summary. Its consumer is
 * the render graph's masked-filter builder, which hands it to
 * `MaskedFilterPass` so an in-stroke frame composes ONLY the freshly painted
 * region instead of the whole accumulated mask bounds.
 *
 * `fromVersion`/`toVersion` are the facade-issued monotonic override versions
 * of the FIRST and LAST stamp the rect covers, letting the Pass verify —
 * against the version its cache slot last composed — that no stamp was
 * missed between renders before trusting the rect as a complete delta. Any
 * discontinuity falls back to the conservative union path.
 */
export interface StrokeDirtyRect {
  /** Filter instance id the rect belongs to (the override map's key). */
  readonly instanceId: string;
  /** Accumulated stamp footprint, layer-local logical px. */
  readonly bounds: LocalRect;
  /** Facade-issued override version of the first accumulated stamp. */
  readonly fromVersion: number;
  /** Facade-issued override version of the last accumulated stamp. */
  readonly toVersion: number;
}

/** One stroke's published record + how far the engine has consumed it. */
interface StrokeDirtySlot {
  /** The record published by the producer, awaiting engine consumption. */
  current: StrokeDirtyRect | null;
  /**
   * The `toVersion` of the last CONSUMED record (0 = nothing consumed yet).
   * Read by the producer to decide whether its accumulation window must
   * restart from the current stamp.
   */
  consumedThroughVersion: number;
}

/** Keyed by host layer id — one live stroke per layer at a time (exclusive gestures). */
const slots = new Map<string, StrokeDirtySlot>();

function slotOf(layerId: string): StrokeDirtySlot {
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
export function publishStrokeDirtyRect(
  layerId: string,
  record: StrokeDirtyRect,
): void {
  slotOf(layerId).current = record;
}

/**
 * Consume the layer's published record, if any: returns it and advances the
 * consumed-through marker to its `toVersion`. Called by the masked-filter
 * builder for a layer with a live filter-mask stage — at most once per
 * render. A layer whose record is absent (no live stroke) consumes nothing;
 * an instanceId mismatch consumes nothing AND clears nothing (the slot keeps
 * its record and watermark — only a genuine consumption may advance them).
 */
export function consumeStrokeDirtyRect(
  layerId: string,
  instanceId: string,
): StrokeDirtyRect | undefined {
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
export function consumedThrough(layerId: string): number {
  return slots.get(layerId)?.consumedThroughVersion ?? 0;
}

// ─────────────────────────────────────────────────────────────
// Interactive blur-preview flag (the low-resolution drag preview)
// ─────────────────────────────────────────────────────────────

/**
 * The OTHER resident of this station: the live GLOBAL-RECALC slider drag flag
 * (AdjustmentDrawer's continuous pointermove stream). While set for a layer,
 * the render graph's masked-filter builder runs that layer's filter chain at a
 * reduced resolution and hands the low-resolution result straight downstream
 * (no cache slot, no upsample); the exact `payload.exact` write that lands the
 * gesture's final value clears the flag, and the next frame re-runs 1:1 into
 * the cache slots.
 *
 * VALUE-MIRROR semantics (NOT the consume-once mailbox above): overwritten by
 * every drag tick, cleared once at gesture end, re-readable every frame — the
 * straighten-transient discipline. Like the dirty-rect record it never enters
 * the render `Scene`, any signature, or serialization. Exactly ONE drag runs
 * at a time (exclusive gestures), so a single slot keyed by layer id holds the
 * whole state; the producer is the drawer's command handler, the consumer is
 * the masked-filter builder — the same one-producer/one-consumer discipline
 * that keeps this station module-private below the feature seam.
 */

/** The layer whose filter chain currently renders as a drag preview, if any. */
let previewLayerId: string | null = null;

/**
 * Declare the layer's filter chain as IN-DRAG (preview-eligible). Called by
 * the drawer's fast-track handler on every non-exact drag tick; idempotent.
 */
export function setBlurPreview(layerId: string): void {
  previewLayerId = layerId;
}

/** Clear the in-drag declaration (the gesture's exact write / gesture end). */
export function clearBlurPreview(): void {
  previewLayerId = null;
}

/**
 * Is the layer's filter chain currently in a drag preview? The masked-filter
 * builder consults this per layer per frame; any other value or layer id
 * means the exact 1:1 path.
 */
export function peekBlurPreview(layerId: string): boolean {
  return previewLayerId === layerId;
}

/** Test seam: clears every slot (module state never leaks across suites). */
export function resetForTests(): void {
  slots.clear();
  previewLayerId = null;
}
