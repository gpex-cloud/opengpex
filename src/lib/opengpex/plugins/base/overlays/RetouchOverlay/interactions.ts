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
 * RetouchOverlay Interaction Handler — Pure Orchestration
 *
 * Delegates stroke lifecycle to StrokeSession abstraction:
 * - onStart: create session via factory, begin stroke
 * - onMove: forward point to session
 * - onEnd: finalize session, execute bake pipeline
 *
 * All drawing logic, buffer management, and bake computation
 * are encapsulated in the stroke/ module.
 */

import type { InteractionHandler, Point2D } from '@opengpex/editor/core/types';
import { CraftContainerAPI } from '../../drawers/CraftContainer/protocols';
import {
  RETOUCH_OVERLAY_SIGNAL_IS_STROKING,
  RetouchOverlayAPI,
  type RetouchOverlayConfig,
} from './protocols';
import {
  LEGACY_CRAFT_DRAWER_CONFIG_KEY,
  resolveRetouchConfig,
  type LegacyRetouchFields,
} from './panel/useRetouchPanel';
import { createRetouchSession } from './stroke/factory';
import { RETOUCH_MODE_DESCRIPTORS } from './stroke/modes';
import { normalizeRetouchMode, type RetouchMode } from './stroke/types';
import { pickCloneSource } from './stroke/clone/cloneSource';
import { gateMaskedFilterTarget } from './stroke/maskedFilter/target';
import type { StrokeSession } from './stroke/types';

/** Shared signal keys */
export const ACTIVE_CRAFT_KEY = CraftContainerAPI.signals.activeCraft;
const IS_STROKING_KEY = RETOUCH_OVERLAY_SIGNAL_IS_STROKING;

/** Reads the persisted retouch mode from RetouchOverlay's scoped config with legacy fallback. */
function currentMode(e: { state: { pluginConfig: Record<string, unknown> } }): RetouchMode {
  const ownSlice = e.state.pluginConfig[RetouchOverlayAPI.configKey] as
    | RetouchOverlayConfig
    | undefined;
  const legacySlice = e.state.pluginConfig[LEGACY_CRAFT_DRAWER_CONFIG_KEY] as
    | LegacyRetouchFields
    | undefined;
  const effective = resolveRetouchConfig(ownSlice, legacySlice);
  return normalizeRetouchMode(effective.retouchToolMode);
}

/** Single module-level mutable state: the active stroke session */
let session: StrokeSession | null = null;

/**
 * Tracks in-flight bake operation.
 * When non-null, a previous stroke's async bake (encode → register → state update)
 * is still in progress. New strokes must wait to avoid reading stale React state.
 */
let pendingBake: Promise<void> | null = null;

/**
 * Holds the preview canvas reference during async bake.
 * This ensures StrokePreview continues to render the stroke buffer while the bake
 * is in progress (anti-flash).
 */
let previewHold: OffscreenCanvas | null = null;

export interface MosaicAxisLock {
  anchor: Point2D;
  lastPoint: Point2D;
  axis: 'x' | 'y' | null;
}

const MOSAIC_AXIS_LOCK_DEADZONE_PX = 3;
const MOSAIC_AXIS_TURN_THRESHOLD_PX = 16;

/**
 * Constrains a mosaic stroke to orthogonal horizontal/vertical segments.
 * Locks onto the dominant axis after the initial deadzone, and executes a
 * crisp 90-degree corner turn whenever perpendicular drift exceeds the turn
 * threshold (returning the corner vertex if a turn occurred).
 */
export function constrainMosaicAxisPoint(
  lock: MosaicAxisLock,
  point: Point2D,
): { point: Point2D; corner?: Point2D } {
  const dx = point.x - lock.anchor.x;
  const dy = point.y - lock.anchor.y;

  if (lock.axis === null) {
    if (Math.max(Math.abs(dx), Math.abs(dy)) >= MOSAIC_AXIS_LOCK_DEADZONE_PX) {
      lock.axis = Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y';
    }
    const activeAxis = lock.axis ?? (Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y');
    const next = activeAxis === 'x'
      ? { x: point.x, y: lock.anchor.y }
      : { x: lock.anchor.x, y: point.y };
    if (lock.axis !== null) {
      lock.lastPoint = next;
    }
    return { point: next };
  }

  if (lock.axis === 'x') {
    if (Math.abs(dy) >= MOSAIC_AXIS_TURN_THRESHOLD_PX) {
      const corner = { x: lock.lastPoint.x, y: lock.anchor.y };
      lock.anchor = corner;
      lock.axis = 'y';
      const next = { x: corner.x, y: point.y };
      lock.lastPoint = next;
      return { point: next, corner };
    }
    const next = { x: point.x, y: lock.anchor.y };
    lock.lastPoint = next;
    return { point: next };
  }

  if (Math.abs(dx) >= MOSAIC_AXIS_TURN_THRESHOLD_PX) {
    const corner = { x: lock.anchor.x, y: lock.lastPoint.y };
    lock.anchor = corner;
    lock.axis = 'x';
    const next = { x: point.x, y: corner.y };
    lock.lastPoint = next;
    return { point: next, corner };
  }
  const next = { x: lock.anchor.x, y: point.y };
  lock.lastPoint = next;
  return { point: next };
}

let mosaicAxisLock: MosaicAxisLock | null = null;

// ─── createRetouchStrokeHandler ─────────────────────────────────────────────────

/**
 * RetouchStrokeHandler: retouch stroke interaction handler
 *
 * In retouch craft mode, handles pointerdown -> pointermove -> pointerup
 * complete stroke lifecycle. Alt is the transient op switch for the masked
 * filter modes (mosaic / blur / sharpen): holding it routes the stroke into
 * Restore (mask erase) and releasing snaps back to Paint mid-stroke — the
 * session re-reads the channel on every move, so no re-arm is needed. Cmd
 * (meta) always takes precedence over any Alt semantics.
 */
export const createRetouchStrokeHandler = (): InteractionHandler => ({
  id: 'retouch-stroke',
  priority: 150,
  // Alt is a ROUTING spring channel (the Dispatcher filters every handler
  // that does not declare an override on an engaged channel). This handler
  // declares the override to stay consultable while Alt is held (declare-
  // and-claim, the eraser precedent): clone uses Alt+Click for source
  // picking, and the masked filter modes use held-Alt as the transient
  // Restore op. The test below claims the Alt press only when the active
  // mode's descriptor grants an Alt affordance — clone ('pick-source')
  // always, masked modes ('momentary-restore') only over a valid filter
  // target (decided through the SILENT gate, since this check runs on every
  // Alt press, including the ones it yields) — and otherwise lets the press
  // fall through to the global contracts: Cmd has precedence and yields to
  // the global Cmd move-layer contract; an Alt-only yield falls through —
  // layer-move's test requires Cmd, so the press is a silent no-op (the
  // clip creation tools' declare-and-yield precedent).
  springOverride: ['alt'],

  test: (e) => {
    // Only active in craft mode when activeCraft === 'retouch'
    if (e.state.interaction.interactionMode !== 'craft') return false;
    const craft = e.state.interaction.signals[ACTIVE_CRAFT_KEY];
    if (craft !== 'retouch') return false;

    // Spring channels: while meta is engaged the press is the global Cmd
    // move-layer contract — yield unconditionally, so a Cmd+Alt combo
    // becomes a layer move and never a tool gesture. This handler outranks
    // the layer-move fallback (150 vs 10), so without this guard Cmd could
    // never win the press back.
    if (e.spring.meta) return false;

    // Alt routing, decided by the active mode's descriptor (per-move flips
    // re-enter only through the session — the press was claimed at start):
    //   - no Alt affordance (heal): the press falls through — layer-move's
    //     test requires Cmd, so an Alt-only press is a silent no-op;
    //   - 'pick-source' (clone): claim; onStart handles the Alt+Click pick;
    //   - 'momentary-restore' (masked filter modes): claim only when the
    //     PURE gate says the active layer can host a filter mask; a failed
    //     gate yields, and the yield again falls through silently
    //     (layer-move requires Cmd). The gate — NOT the HUD-bearing
    //     resolver — runs here because this evaluation fires on every Alt
    //     press, including the ones that end up yielded: a hint emitted at
    //     claim time would fire on presses this handler never takes.
    // The "no painted mask to erase" refusal is deliberately NOT part of
    // this claim either: it stays in the session factory so the HUD hint
    // fires on the gesture.
    if (e.spring.alt) {
      const affordance = RETOUCH_MODE_DESCRIPTORS[currentMode(e)].altAffordance;
      if (!affordance) return false;
      if (affordance === 'momentary-restore') {
        const frame = e.activeFrame;
        const activeLayerId = frame.activeLayerId;
        const activeLayer = activeLayerId ? frame.layers.byId[activeLayerId] : null;
        if (!activeLayer || gateMaskedFilterTarget(frame, activeLayer) !== 'ok') return false;
      }
    }

    // Block new strokes while a previous bake is in-flight.
    if (pendingBake) return false;

    const mouseEvent = e.nativeEvent as MouseEvent;

    // Exclude UI element click
    const target = mouseEvent.target as HTMLElement;
    if (target.closest('button, a, input, [data-role="ui"], [contenteditable]')) return false;

    // Click within canvas range
    const frame = e.activeFrame;
    return e.geometry.space.isPointInRect(e.point.canvas, {
      x: 0, y: 0, w: frame.canvas.w, h: frame.canvas.h,
    });
  },

  onStart: (e) => {
    // The pick-source affordance's Alt+Click is the explicit source pick:
    // record the anchor and end the gesture without starting a stroke
    // session. Safe against Cmd: the meta guard already yields those presses.
    if (RETOUCH_MODE_DESCRIPTORS[currentMode(e)].altAffordance === 'pick-source' && e.keys.alt) {
      pickCloneSource(e.activeFrame.id, e.point.canvas);
      return;
    }

    session = createRetouchSession(e);
    if (!session) {
      mosaicAxisLock = null;
      return;
    }

    mosaicAxisLock = currentMode(e) === 'mosaic'
      ? { anchor: e.point.canvas, lastPoint: e.point.canvas, axis: null }
      : null;
    session.begin(e.point.canvas, e.pointer.pressure || 0.5);
    e.actions.setStateSignal(IS_STROKING_KEY, true);
  },

  onMove: (e) => {
    if (!session) return;
    const pressure = e.pointer.pressure || 0.5;
    if (mosaicAxisLock) {
      const { point, corner } = constrainMosaicAxisPoint(mosaicAxisLock, e.point.canvas);
      if (corner) {
        session.move(corner, pressure, e);
      }
      session.move(point, pressure, e);
      return;
    }
    session.move(e.point.canvas, pressure, e);
  },

  onEnd: (e) => {
    if (!session) return;

    e.actions.setStateSignal(IS_STROKING_KEY, false);
    const current = session;

    // Hold preview canvas during bake for anti-flash
    previewHold = current.previewCanvas;
    session = null;
    mosaicAxisLock = null;

    const bakePromise = (async () => {
      try {
        const request = await current.end(e.activeFrame);
        if (request) {
          // Baseline anchor: seed a fresh frame's null checkpoint before raw paint writes
          // so the post-commit diff captures the first stroke as an undoable step.
          e.actions.history.commitCheckpoint(e.activeFrame.id);
          await e.layers.paint.commit(e.activeFrame, request);
          // Diff step: close one undoable checkpoint over the baked stroke.
          e.actions.history.commitCheckpoint(e.activeFrame.id);
        }
      } catch (err) {
        console.error('[RetouchOverlay] Bake failed:', err);
        e.actions.notifyHUD('Retouch commit failed — layer was not modified; please try again', 'error');
      } finally {
        pendingBake = null;

        // Defer previewHold cleanup by one rAF frame
        const myHold = previewHold;
        requestAnimationFrame(() => {
          if (previewHold === myHold) previewHold = null;
        });
      }
    })();

    pendingBake = bakePromise;
    return bakePromise;
  },
});

// ─── StrokePreview Interface ───────────────────────────────────────────────────

/**
 * Gets currently active stroke buffer (for StrokePreview component reading).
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
