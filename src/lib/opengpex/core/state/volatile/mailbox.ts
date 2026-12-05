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
 * mailbox.ts — the shared consume-once mailbox mechanism of the volatile
 * fast-track family.
 *
 * A mailbox hands a published record to its consumer EXACTLY ONCE: reading
 * (consuming) it removes the record and advances the slot's consumed-through
 * watermark to the record's `toVersion`, atomically with the read. The
 * watermark is what the producer consults to detect "my published window was
 * seen by the engine" (e.g. a stroke session restarting its accumulated
 * dirty-rect window after each render tick). This is deliberately NOT a
 * plain value mirror: mirrors are overwritten and re-readable every frame,
 * while a mailbox record is single-delivery.
 *
 * GUARD RULE: consumption requires the caller's `expectedGuard` to match the
 * record's own guard (extracted by `guardOf` — typically an instance or
 * session id). A mismatched guard is NEVER treated as consumption: the call
 * returns undefined and leaves the slot's record AND watermark untouched, so
 * a stale consumer id can never steal a record nor fake a watermark advance.
 * Only a genuine guard match clears the slot and advances the marker, in one
 * atomic step.
 *
 * SINGLE PRODUCER / SINGLE CONSUMER: this module provides the mechanism, not
 * the discipline. It does not (and cannot) enforce who publishes or consumes;
 * each calling domain must guarantee exactly one producer family and one
 * consumer for its slot — a second consumer would silently steal records
 * from the first. One transient slot key may carry MANY independent mailbox
 * instances, distinguished by `mailId` (e.g. per-layer records under one
 * feature key); every operation addresses one (slotKey, mailId) pair, so
 * instances never interfere.
 *
 * STALENESS IS SAFE: a record that is never consumed (paused ticker, culled
 * consumer, skipped frame) simply lingers in the slot and is harmlessly
 * overwritten by the producer's next publish. A whole `VolatileState` reset
 * clears the `transient` container and with it every mailbox — the mechanism
 * holds no module state of its own.
 *
 * CONTAINER CASTS: `VolatileState.transient` is typed
 * `Record<string, Record<string, unknown>>` (an untyped station bag), while
 * a mailbox parks a typed `Map` under its slot key. The double-hop casts
 * below are the SINGLE place where the typed mailbox protocol meets the
 * untyped container — deliberate, contained, shared by every calling domain.
 */

import type { VolatileState } from '@opengpex/editor/core/types';

/**
 * The one field a mailbox record must carry: the watermark the slot advances
 * to when this record is consumed. Domain records add their own payload
 * fields on top (e.g. a dirty rect plus the facade-issued version range it
 * covers).
 */
export interface ConsumableRecord {
  /** Watermark the mailbox advances to when this record is consumed. */
  readonly toVersion: number;
}

/**
 * One mailbox instance's internal slot: the record awaiting consumption plus
 * how far consumption has progressed. Lives inside the typed map parked
 * under the domain's transient slot key; never crosses this module.
 */
interface MailboxSlot<T extends ConsumableRecord> {
  /** The record published by the producer, awaiting consumption. */
  current: T | null;
  /**
   * The `toVersion` of the last CONSUMED record (0 = nothing consumed yet).
   * Read by the producer to decide whether its accumulation window must
   * restart.
   */
  consumedThroughVersion: number;
}

/** The slot map under one transient key, created in place on first publish. */
function slotMapOf<T extends ConsumableRecord>(
  volatile: VolatileState,
  slotKey: string,
): Map<string, MailboxSlot<T>> {
  let map = volatile.transient[slotKey] as unknown as Map<string, MailboxSlot<T>> | undefined;
  if (!map) {
    map = new Map();
    volatile.transient[slotKey] = map as unknown as Record<string, unknown>;
  }
  return map;
}

/** Read-only lookup of the slot map under one transient key (never creates). */
function slotMapPeek<T extends ConsumableRecord>(
  volatile: VolatileState,
  slotKey: string,
): Map<string, MailboxSlot<T>> | undefined {
  return volatile.transient[slotKey] as unknown as Map<string, MailboxSlot<T>> | undefined;
}

/**
 * Publish (overwrite) the mailbox instance's current record. Any record
 * still parked unconsumed is replaced — a mailbox delivers the LATEST
 * record, never a backlog. Callers publish under their own versioning
 * discipline so `record.toVersion` is the exact watermark consumption will
 * report afterwards.
 */
export function publish<T extends ConsumableRecord>(
  volatile: VolatileState,
  slotKey: string,
  mailId: string,
  record: T,
): void {
  const map = slotMapOf<T>(volatile, slotKey);
  let slot = map.get(mailId);
  if (!slot) {
    slot = { current: null, consumedThroughVersion: 0 };
    map.set(mailId, slot);
  }
  slot.current = record;
}

/**
 * Consume the mailbox instance's published record, if any and if the guard
 * matches: returns the record, clears the slot, and advances the
 * consumed-through watermark to the record's `toVersion` — atomically, so a
 * record is handed out exactly once. An absent record, or a guard mismatch
 * (`guardOf(record) !== expectedGuard`), consumes nothing AND clears
 * nothing: the slot keeps its record and watermark, and undefined is
 * returned. The watermark is left untouched by a failed attempt so the
 * producer never mistakes a stale consumer id for genuine consumption.
 */
export function consume<T extends ConsumableRecord>(
  volatile: VolatileState,
  slotKey: string,
  mailId: string,
  expectedGuard: string,
  guardOf: (record: T) => string,
): T | undefined {
  const slot = slotMapPeek<T>(volatile, slotKey)?.get(mailId);
  const current = slot?.current;
  if (!current || guardOf(current) !== expectedGuard) return undefined;
  slot.current = null;
  slot.consumedThroughVersion = current.toVersion;
  return current;
}

/**
 * The last consumed record's `toVersion` for this mailbox instance (0 =
 * nothing consumed yet). A PURE READ: unlike the writers above it never
 * creates the slot map — a mailbox that has never published simply reports
 * 0 and leaves the transient container untouched.
 */
export function consumedThrough(volatile: VolatileState, slotKey: string, mailId: string): number {
  return slotMapPeek<ConsumableRecord>(volatile, slotKey)?.get(mailId)?.consumedThroughVersion ?? 0;
}
