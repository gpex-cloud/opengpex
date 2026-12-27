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
 * EraserOverlay Interaction Handler — Pure Orchestration
 *
 * Delegates the mask stroke lifecycle to the StrokeSession abstraction:
 * - onStart: create session via factory, begin stroke
 * - onMove: forward point to session
 * - onEnd: finalize session, execute mask bake pipeline
 * - onCancel: abort the gesture transaction, drop the session
 *
 * All drawing logic and bake computation live in the stroke/ module.
 */

import type { InteractionHandler } from '@opengpex/editor/core/types';
import { InteractionTransaction } from '@opengpex/editor/stage/interaction/Transaction';
import { CraftContainerAPI } from '../../drawers/CraftContainer/protocols';
import { ERASER_OVERLAY_SIGNAL_IS_STROKING } from './protocols';
import { createStrokeSession, findEraserTarget } from './stroke/factory';
import { executeBake } from './stroke/bake';
import type { StrokeSession } from './stroke/types';
import { geometry } from '@opengpex/editor/core/geometry';

/** Shared signal keys */
const ACTIVE_CRAFT_KEY = CraftContainerAPI.signals.activeCraft;
const IS_STROKING_KEY = ERASER_OVERLAY_SIGNAL_IS_STROKING;

/** Single module-level mutable state: the active stroke session */
let session: StrokeSession | null = null;

/**
 * The stroke gesture's interaction transaction, opened silently at stroke
 * start and committed at stroke end (aborted on cancel). It owns the
 * fast-track flags for the gesture and carries the below-cache declaration —
 * see the handler doc for the full contract.
 */
let tx: InteractionTransaction | null = null;

/**
 * Tracks in-flight bake operation.
 * When non-null, a previous stroke's async bake (encode → register → state update)
 * is still in progress. New strokes must wait to avoid reading stale React state
 * (e.g. layer.bitmapMasks not yet reflecting the previous bake's mask addition).
 */
let pendingBake: Promise<void> | null = null;

/**
 * Holds the preview canvas reference during async bake.
 * Mask sessions preview via `fast.override`, so their `previewCanvas` is a
 * throwaway 1x1 canvas and this hold is effectively a no-op — kept for symmetry
 * with the StrokePreview interface below.
 */
let previewHold: OffscreenCanvas | null = null;

// ─── createEraserStrokeHandler ─────────────────────────────────────────────────

/**
 * EraserStrokeHandler: mask stroke interaction handler.
 *
 * In eraser/restore craft mode, handles pointerdown -> pointermove -> pointerup
 * complete stroke lifecycle. Holding Alt routes the stroke into the restore
 * family for as long as it stays held (momentary restore — the session
 * re-reads the channel on every move); releasing snaps back to erase.
 *
 * BELOW-CACHE CONTRACT: each stroke opens a SILENT InteractionTransaction (no
 * undo checkpoint — the pointerup bake batch command is the stroke's single
 * undoable step, the same rationale as the brush strokes) whose constructor
 * declaration stamps `useIncreComp` onto the target layer's buffered draft via
 * an empty-patch override. That declaration engages Incremental Compositing
 * (the engine caches the composite of every layer BELOW the live one and
 * re-composites only the live layer per frame) — but ONLY when the erased
 * layer is the scene's topmost layer; for any other layer position the engine
 * no-ops the declaration harmlessly. Render correctness never depends on the
 * declaration: the engine's below-scene signature check invalidates the cache
 * whenever the scene below actually changes.
 */
export const createEraserStrokeHandler = (): InteractionHandler => ({
  id: 'eraser-stroke',
  priority: 150,
  // Alt is a ROUTING spring channel (the Dispatcher filters every handler that
  // does not declare an override on an engaged channel). The eraser needs Alt
  // for momentary restore, so this handler declares the override to stay
  // consultable while Alt is held; the test below yields the press back when
  // the channel is engaged without a usable eraser target (declare-and-yield
  // precedent: Retouch mosaic-stroke, clip creation tools).
  springOverride: 'alt' as const,

  test: (e) => {
    // Only active in craft mode when activeCraft === 'eraser' or 'restore'
    if (e.state.interaction.interactionMode !== 'craft') return false;
    const craft = e.state.interaction.signals[ACTIVE_CRAFT_KEY];
    if (craft !== 'eraser' && craft !== 'restore') return false;

    // Spring channels: while meta is engaged the press is the global Cmd
    // move-layer contract — yield unconditionally, so a Cmd+Alt combo becomes
    // a layer move and never a restore stroke. While alt is engaged, claim the
    // press only over a valid eraser target; with no target (locked/hidden
    // layer, empty canvas) yield so the layer-move fallback receives the press
    // and its own test silently rejects locked/hidden layers — the same silent
    // no-op this handler had before joining the override roster.
    if (e.spring.meta) return false;
    if (e.spring.alt && !findEraserTarget(e.activeFrame)) return false;

    // Block new strokes while a previous bake is in-flight.
    // This prevents the race condition where a new mask stroke reads stale
    // React state (bitmapMasks=[]) before the previous bake has committed.
    if (pendingBake) return false;

    const mouseEvent = e.nativeEvent as MouseEvent;

    // Exclude UI element click
    const target = mouseEvent.target as HTMLElement;
    if (target.closest('button, a, input, [data-role="ui"], [contenteditable]')) return false;

    // Click within canvas range
    const frame = e.activeFrame;
    return geometry.space.isPointInRect(e.point.canvas, {
      x: 0, y: 0, w: frame.canvas.w, h: frame.canvas.h,
    });
  },

  onStart: (e) => {
    session = createStrokeSession(e);
    if (!session) return;

    session.begin(e.point.canvas, e.pointer.pressure || 0.5);

    // Open the gesture's silent transaction, then seed the below-cache
    // declaration onto the layer's buffered draft through the facade
    // directly. The empty patch is deliberate: it writes ONLY the
    // declaration into the buffered entry (empty patches never land on
    // Redux — the facade commit guard skips them — while every subsequent
    // `overrideBitmapMask` preview preserves the declaration). Routing the
    // seed through tx.update() instead would mark the transaction as having
    // layer updates and make its commit flush buffered patches globally
    // mid-bake. Seeding AFTER createStrokeSession keeps the session's
    // bootstrap preview intact: the facade merges the declaration alongside
    // the already-buffered mask map. begin(true) opens the fast-track flags
    // (interacting / isInteracting) without opening an undo window.
    tx = new InteractionTransaction(e, { useIncreComp: true });
    tx.begin(true);
    e.actions.fast.overrideLayer(e.activeFrame.id, session.targetLayerId, {}, { useIncreComp: true });

    e.actions.setStateSignal(IS_STROKING_KEY, true);
  },

  onMove: (e) => {
    if (!session) return;
    session.move(e.point.canvas, e.pointer.pressure || 0.5, e);
  },

  onEnd: (e) => {
    if (!session) return;

    e.actions.setStateSignal(IS_STROKING_KEY, false);
    const current = session;

    // Hold preview canvas during bake for symmetry (mask sessions use
    // fast.override for preview, so this is a no-op 1x1 canvas).
    previewHold = current.previewCanvas;
    session = null;

    const bakePromise = (async () => {
      try {
        // Pass the pointerup position (stroke ends exactly where the pointer
        // was released — the <2px move gate may have dropped it) and the event
        // (dispatches the FINAL preview covering the trailing segment + cap —
        // they land after the last move's dispatch).
        const request = await current.end(e.activeFrame, e.point.canvas, e);
        if (request) {
          await executeBake(request, e);
        }
      } catch (err) {
        console.error('[EraserOverlay] Bake failed:', err);
      } finally {
        // Clear the pending lock so the next stroke can proceed.
        pendingBake = null;

        // Defer previewHold cleanup by one rAF frame so the engine's render
        // pass has consumed the freshly-committed mask state before the
        // placeholder preview is released. Identity guard prevents a stale rAF
        // callback from clobbering a newer stroke's previewHold.
        const myHold = previewHold;
        requestAnimationFrame(() => {
          if (previewHold === myHold) previewHold = null;
        });
      }
    })();

    pendingBake = bakePromise;

    // Commit the silent transaction now that the gesture's synchronous work
    // is complete: session.end() has already dispatched the trailing live
    // preview inside the bake promise's synchronous prefix, and the async
    // bake owns the override clear (`fast.commit` in stroke/bake.ts). With
    // no recorded layer/frame updates the commit touches no buffered patch
    // and closes no undo window — it only closes the fast-track flags this
    // gesture opened.
    tx?.commit();
    tx = null;

    return bakePromise;
  },

  onCancel: (e) => {
    // Brush-handler parity: abort rolls the volatile track back (wiping the
    // live mask preview buffered by overrideBitmapMask) and closes the
    // fast-track flags the silent transaction opened. No bake is in flight
    // here — `test` refuses new strokes while `pendingBake` is live — so
    // dropping the session cannot orphan an in-progress bake.
    tx?.abort();
    tx = null;
    session = null;
    e.actions.setStateSignal(IS_STROKING_KEY, false);
  },
});

// ─── StrokePreview Interface ───────────────────────────────────────────────────

/**
 * Gets currently active stroke buffer (for StrokePreview component reading).
 *
 * Mask sessions render live preview through `fast.override`, not the stroke
 * buffer, so this returns the placeholder canvas (or null when idle).
 */
export function getStrokeBuffer(): OffscreenCanvas | null {
  return session?.previewCanvas ?? previewHold ?? null;
}

/**
 * Gets current stroke version for dirty detection.
 */
export function getStrokeVersion(): number {
  return session?.version ?? 0;
}
