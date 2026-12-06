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
 * maskTint.ts — the MASK-TINT volatile station: which masks' painted coverage
 * currently renders through the engine's mask-coverage-tint overlay
 * (`MaskTintPass`). Like filter.ts / vector.ts, the station is named after its
 * feature and owns the wire contract: the two `VolatileState.transient` keys,
 * the shape-guarded readers, the OR gate predicate, and the writer helpers the
 * facade calls. This module holds NO state of its own — everything lives in
 * the caller's `VolatileState`.
 *
 * WHY A STATION: the tint overlay is a per-frame RENDER capability whose
 * activation is interaction-level state (a user-pinned toggle in the layers
 * drawer, a tool's hold-to-preview gesture). It must reach the render bridge
 * WITHOUT entering the render `Scene`'s cached content half, any composite
 * signature, serialization, or Undo. The station keys park the activation in
 * `VolatileState.transient` (the value-mirror container, reset for free by
 * `resetVolatile()`), and the engine bridge reads them ONCE per frame at the
 * frame boundary through {@link maskTintTickOf}, threading a gate predicate
 * into `SceneAssembler.composeView` — the same seam the live-edit
 * `needIncreComp` probe uses.
 *
 * THE TWO KEYS (both under `VolatileState.transient`):
 *   • `maskTintPinned` — `Record<string, true>` keyed by the composite
 *     `${layerId}:${maskId}` key: the masks whose tint switch the user pinned
 *     ON in the layers drawer. Any number of masks can be pinned at once.
 *   • `maskTintTransient` — `{ layerId, maskId } | null`: the ONE mask a
 *     tool gesture is previewing (e.g. hold Alt during a retouch stroke to
 *     see the filter mask's coverage). Exclusive by construction — gestures
 *     are exclusive, so a single slot holds the whole state.
 * Both are plain VALUE MIRRORS: overwritten on every write, re-readable by
 * any consumer every frame, never consumed-once.
 *
 * REFERENCE-IDENTITY DISCIPLINE (the repaint contract): the render bridge's
 * per-tick dirty gate compares consecutive station reads for OBJECT IDENTITY
 * (the same mechanism that makes the vector-preview payload repaint). The
 * writers below therefore ALWAYS replace the stored value with a NEW object —
 * a pinned toggle stores a fresh record (even when the toggle turns the last
 * entry off and the record becomes empty), and a transient set stores a fresh
 * target while a clear stores `null`. A reader that rebuilt the object every
 * call, or a writer that mutated the stored record in place, would either
 * dirty every static frame or silently freeze the overlay.
 *
 * WRITE CHANNEL: writers go through the facade (`actions.fast.*`), which
 * writes straight to the volatile ref — the generic transient discipline
 * (never through the merge buffer, never flipping `interacting`, no React
 * dispatch). UI consumers in the layers drawer read the same keys through
 * the facade's `getTransient` / subscribe machinery; the engine never imports
 * this station directly, only the aggregate reader re-exported by the
 * volatile barrel.
 */

import type { VolatileState, MaskTintTransientTarget } from '@opengpex/editor/core/types';

/**
 * Fast-track transient key carrying the pinned mask-tint switches
 * (`Record<`${layerId}:${maskId}`, true>`). THE single copy of the key.
 */
export const MASK_TINT_PINNED_KEY = 'maskTintPinned';

/**
 * Fast-track transient key carrying the transient mask-tint target
 * (`{ layerId, maskId } | null`, null = no live preview). THE single copy of
 * the key.
 */
export const MASK_TINT_TRANSIENT_KEY = 'maskTintTransient';

/**
 * Shared empty record handed back when no pinned entry exists. A frozen
 * module constant (never a fresh object) so "never pinned" and "all pins
 * toggled off" compare EQUAL by reference in the render bridge's dirty gate —
 * the toggle writer's fresh-object replacement is what signals the change.
 */
const EMPTY_PINNED: Readonly<Record<string, true>> = Object.freeze({});

/** The composite `${layerId}:${maskId}` key of the pinned record. */
export function maskTintCompositeKey(layerId: string, maskId: string): string {
  return `${layerId}:${maskId}`;
}

// ─── Untyped container crossing ──────────────────────────────────────────────
// `VolatileState.transient` is an untyped station bag. The `typeof` guards
// below are the SINGLE place where this station's typed values meet the
// untyped container: any non-object (`null` clear writes) or half-written
// shape reads back as the empty default — no crash, no half-applied gate.

/**
 * Reads the pinned mask-tint record from the transient bag. Returns the
 * STORED object BY REFERENCE when it passes the shape guard (the render
 * bridge's dirty check compares consecutive reads for identity), or the
 * shared frozen empty record when the key is absent or malformed.
 */
export function maskTintPinnedOf(
  transient: Record<string, unknown> | undefined,
): Readonly<Record<string, true>> {
  const raw: unknown = transient?.[MASK_TINT_PINNED_KEY];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return EMPTY_PINNED;
  return raw as Readonly<Record<string, true>>;
}

/**
 * Reads the transient mask-tint target from the transient bag, or null when
 * no preview is live (or the stored value is malformed — readers must never
 * crash on a partial fast-track write). The payload is returned BY REFERENCE
 * when it passes the shape guard (identity IS the repaint signal).
 */
export function maskTintTransientTargetOf(
  transient: Record<string, unknown> | undefined,
): MaskTintTransientTarget | null {
  const raw: unknown = transient?.[MASK_TINT_TRANSIENT_KEY];
  if (!raw || typeof raw !== 'object') return null;
  const t = raw as Partial<MaskTintTransientTarget>;
  if (typeof t.layerId !== 'string' || typeof t.maskId !== 'string') return null;
  return raw as MaskTintTransientTarget;
}

/**
 * The OR gate predicate over the two activation sources for ONE mask:
 * pinned in the drawer OR named by the live transient preview. This is the
 * single definition of "this mask's tint is currently on"; the engine's
 * frame-boundary predicate and the UI's button state both route through it
 * (directly or via the tick bundle) so the two can never disagree.
 */
export function isMaskTintTargetActive(
  pinned: Readonly<Record<string, true>>,
  transientTarget: MaskTintTransientTarget | null,
  layerId: string,
  maskId: string,
): boolean {
  if (pinned[maskTintCompositeKey(layerId, maskId)] === true) return true;
  return !!transientTarget
    && transientTarget.layerId === layerId
    && transientTarget.maskId === maskId;
}

/**
 * Selector-style OR over MANY masks of one layer: true when ANY listed mask is
 * currently tint-active (pinned or transient-named). This is the single
 * definition of the collapsed group row's "some member glows" indicator — the
 * drawer evaluates it once per group row instead of subscribing per member.
 * An empty list reads false (nothing to glow about).
 */
export function isAnyMaskTintTargetActive(
  pinned: Readonly<Record<string, true>>,
  transientTarget: MaskTintTransientTarget | null,
  layerId: string,
  maskIds: readonly string[],
): boolean {
  for (const maskId of maskIds) {
    if (isMaskTintTargetActive(pinned, transientTarget, layerId, maskId)) return true;
  }
  return false;
}

/**
 * Convenience overload over the raw volatile: reads both keys and applies the
 * OR gate for one mask. UI/session callers use this; the render bridge uses
 * {@link maskTintTickOf} + {@link isMaskTintTargetActive} so the per-frame
 * reads happen once at the frame boundary.
 */
export function isMaskTintActive(
  volatile: Pick<VolatileState, 'transient'>,
  layerId: string,
  maskId: string,
): boolean {
  return isMaskTintTargetActive(
    maskTintPinnedOf(volatile.transient),
    maskTintTransientTargetOf(volatile.transient),
    layerId,
    maskId,
  );
}

/**
 * Convenience overload of {@link isAnyMaskTintTargetActive} over the raw
 * volatile: reads both keys once and reports whether ANY of the layer's masks
 * is tint-active. The drawer group rows call this through the subscription
 * hooks.
 */
export function isAnyMaskTintActive(
  volatile: Pick<VolatileState, 'transient'>,
  layerId: string,
  maskIds: readonly string[],
): boolean {
  return isAnyMaskTintTargetActive(
    maskTintPinnedOf(volatile.transient),
    maskTintTransientTargetOf(volatile.transient),
    layerId,
    maskIds,
  );
}

/**
 * The MASK-TINT arm's per-frame bundle — this station's mirror of
 * `filterTickOf`: ONE call yields everything the render bridge consumes from
 * this station for a single frame. `RenderController` calls it once at the
 * frame boundary (above the dirty gate), diffs both members against the last
 * rendered tick (reference identity — see the module header), and folds them
 * into the composeView tint gate.
 */
export interface MaskTintTick {
  /** The pinned record (by reference; shared frozen empty when none). */
  readonly pinned: Readonly<Record<string, true>>;
  /** The transient target, or null when no live preview. */
  readonly transientTarget: MaskTintTransientTarget | null;
}

export function maskTintTickOf(transient: Record<string, unknown> | undefined): MaskTintTick {
  return {
    pinned: maskTintPinnedOf(transient),
    transientTarget: maskTintTransientTargetOf(transient),
  };
}

// ─── Writers (called by the facade only) ─────────────────────────────────────

/**
 * Toggle the layer's mask's pinned tint entry. ALWAYS stores a freshly built
 * record (reference-identity discipline above) — including when the toggle
 * empties the record — so a single off-flip still reads as a change in the
 * render bridge's dirty gate.
 */
export function togglePinnedMaskTint(
  volatile: VolatileState,
  layerId: string,
  maskId: string,
): void {
  const current = maskTintPinnedOf(volatile.transient);
  const key = maskTintCompositeKey(layerId, maskId);
  const next: Record<string, true> = { ...current };
  if (next[key] === true) {
    delete next[key];
  } else {
    next[key] = true;
  }
  volatile.transient[MASK_TINT_PINNED_KEY] = next as Record<string, unknown>;
}

/**
 * Set or clear the transient mask-tint target. A set stores a FRESH target
 * object (a re-set of the same mask still replaces the reference — harmless:
 * one extra repaint, never a frozen one); a clear stores `null`, which the
 * reader folds back to the shared empty semantics.
 */
export function setTransientMaskTintTarget(
  volatile: VolatileState,
  target: MaskTintTransientTarget | null,
): void {
  volatile.transient[MASK_TINT_TRANSIENT_KEY] = target
    ? { layerId: target.layerId, maskId: target.maskId } as unknown as Record<string, unknown>
    : null as unknown as Record<string, unknown>;
}
