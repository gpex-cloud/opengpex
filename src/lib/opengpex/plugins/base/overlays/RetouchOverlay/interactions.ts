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

import type { InteractionEvent, InteractionHandler, LayerBlendMode, Point2D } from '@opengpex/editor/core/types';
import {
  RASTER_PREVIEW_TRANSIENT_KEY,
  createRasterPreviewId,
  type RasterPreviewHandover,
  type RasterPreviewPayload,
} from '@opengpex/editor/core/state/volatile';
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
import { findOrCreateRetouchPaintLayer } from './stroke/shared/paintLayer';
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

// ─── GPU volatile preview seam (heal / clone) ──────────────────────────────────

/**
 * The per-gesture arming record for the GPU volatile preview seam: the z-order
 * anchor, the inherited blend/opacity, and the handover contract the render
 * bridge's retirement guard evaluates. Built ONCE at gesture start from the
 * same find-or-create the bake runs at end, so the previewed sibling semantics
 * and the landing semantics cannot drift.
 */
interface RetouchPreviewArm {
  readonly frameId: string;
  readonly previewId: string;
  readonly targetLayerId: string;
  readonly anchorLayerId: string;
  readonly blendMode: LayerBlendMode;
  readonly opacity: number;
  readonly handover: RasterPreviewHandover;
  /** Flips on the first published payload (it uploads the FULL canvas). */
  published: boolean;
}

/** The armed preview of the CURRENT gesture (null = seam inactive). */
let previewArm: RetouchPreviewArm | null = null;

/** Clears the volatile preview slot (the render bridge folds null to "absent"). */
function clearRetouchPreviewSlot(e: InteractionEvent): void {
  e.actions.fast.setTransient(RASTER_PREVIEW_TRANSIENT_KEY, null);
}

/**
 * Arms the GPU volatile preview seam for the gesture. Only pixel-stamp
 * sessions (heal/clone) expose the seam (`consumePreviewFlush` +
 * `previewEncoding`); the masked-filter family previews through its own
 * override stream, so its gestures leave the seam unarmed.
 *
 * The source variant follows the session: a canvas-producer session (heal)
 * publishes its live sRGB canvas (the render bridge uploads it per flush),
 * while a GPU-accumulator session (the clone GPU path) carries only its
 * namespaced id — the engine runtime already hosts the resident
 * accumulation texture there, so the render bridge uploads nothing.
 *
 * The target resolution runs the SAME `findOrCreateRetouchPaintLayer` the
 * session's bake will run at end:
 *   - new layer → the minted 'blank' layer id IS the final id (the bake
 *     reuses it), so the handover guard is "id appears in byId" and the
 *     anchor is that id itself — which resolves to a stack-top insertion,
 *     exactly where the default commit placement lands;
 *   - reused layer → the handover guard is "assetId left its stroke-start
 *     snapshot", the anchor is the layer itself (preview directly above it),
 *     and blend/opacity are inherited.
 */
function armRetouchPreview(e: InteractionEvent, session: StrokeSession): void {
  if (!session.consumePreviewFlush || !session.previewEncoding) {
    previewArm = null;
    return;
  }
  const frame = e.activeFrame;
  const { layer, isNew } = findOrCreateRetouchPaintLayer(e.layers, frame, currentMode(e));
  // A GPU-accumulator session mints its id at construction (the engine
  // runtime keys the accumulation texture by it); a canvas session mints
  // here — one shared minting authority, never a collision.
  const previewId = session.previewId ?? createRasterPreviewId();
  previewArm = isNew
    ? {
        frameId: frame.id,
        previewId,
        targetLayerId: layer.id,
        anchorLayerId: layer.id,
        blendMode: 'source-over',
        opacity: 1,
        handover: { kind: 'insert', layerId: layer.id },
        published: false,
      }
    : {
        frameId: frame.id,
        previewId,
        targetLayerId: layer.id,
        anchorLayerId: layer.id,
        blendMode: layer.blendMode || 'source-over',
        opacity: typeof layer.opacity === 'number' ? layer.opacity : 1,
        handover: { kind: 'overwrite', baselineAssetId: layer.assetId ?? '' },
        published: false,
      };
}

/**
 * Publishes one volatile preview payload from the session's unconsumed flush
 * window. Called after every stroke-advancing call (begin / move / end), so
 * the engine carries exactly the fresh pixels per frame; a flush with no
 * painted pixels (points still buffered behind source readiness) keeps the
 * slot unarmed. The payload object is REBUILT per publish — its identity is
 * the render bridge's per-tick dirty signal.
 */
function publishRetouchPreviewFlush(e: InteractionEvent, session: StrokeSession): void {
  const arm = previewArm;
  if (!arm || !session.consumePreviewFlush || !session.previewEncoding) return;
  const flush = session.consumePreviewFlush();
  if (!flush.rect) return;
  // The source variant follows the session's producer (canvas vs GPU
  // accumulator). A GPU-accumulator session must publish under its own
  // id — the resident texture is keyed by it — and its preview pixel
  // dims are the document canvas (the accumulator's exact size).
  const isGpu = !!session.previewId;
  const gpuSize = isGpu ? { w: e.activeFrame.canvas.w, h: e.activeFrame.canvas.h } : null;
  const previewId = session.previewId ?? arm.previewId;
  const payload: RasterPreviewPayload = {
    frameId: arm.frameId,
    previewId,
    ...(isGpu
      ? { source: { kind: 'gpu-texture' as const } }
      : { source: { kind: 'canvas' as const, sourceCanvas: session.previewCanvas! } }),
    width: isGpu ? gpuSize!.w : session.previewCanvas!.width,
    height: isGpu ? gpuSize!.h : session.previewCanvas!.height,
    version: flush.version,
    // The FIRST publish omits the rect: the engine creates the resident
    // texture with a full-canvas upload. Later publishes carry the union
    // dirty rect for in-place sub-rect copies. (The GPU variant carries it
    // for wire parity only — the engine host needs no upload.)
    ...(arm.published ? { dirtyRect: flush.rect } : {}),
    targetLayerId: arm.targetLayerId,
    anchorLayerId: arm.anchorLayerId,
    blendMode: arm.blendMode,
    opacity: arm.opacity,
    handover: arm.handover,
    encoding: session.previewEncoding,
  };
  arm.published = true;
  e.actions.fast.setTransient(RASTER_PREVIEW_TRANSIENT_KEY, payload);
}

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
      // Defensive: a stale parked payload (a previous gesture's teardown that
      // never ran) must never survive a fresh press.
      clearRetouchPreviewSlot(e);
      return;
    }

    // Arm the GPU volatile preview seam for THIS gesture (pixel-stamp
    // sessions only — the arm decides anchor + handover; see the function
    // doc). Any stale slot from a previous gesture is overwritten by the
    // first publish below.
    armRetouchPreview(e, session);

    mosaicAxisLock = currentMode(e) === 'mosaic'
      ? { anchor: e.point.canvas, lastPoint: e.point.canvas, axis: null }
      : null;
    session.begin(e.point.canvas, e.pointer.pressure || 0.5);
    publishRetouchPreviewFlush(e, session);
    e.actions.setStateSignal(IS_STROKING_KEY, true);
  },

  onMove: (e) => {
    if (!session) return;
    const pressure = e.pointer.pressure || 0.5;
    if (mosaicAxisLock) {
      const { point, corner } = constrainMosaicAxisPoint(mosaicAxisLock, e.point.canvas);
      if (corner) {
        session.move(corner, pressure, e);
        publishRetouchPreviewFlush(e, session);
      }
      session.move(point, pressure, e);
      publishRetouchPreviewFlush(e, session);
      return;
    }
    session.move(e.point.canvas, pressure, e);
    publishRetouchPreviewFlush(e, session);
  },

  onEnd: (e) => {
    if (!session) return;

    e.actions.setStateSignal(IS_STROKING_KEY, false);
    const current = session;
    session = null;
    mosaicAxisLock = null;
    // This gesture's own arm, captured synchronously before the async bake
    // runs. The teardown clears below are gated on slot ownership: a fast
    // successive stroke re-arms `previewArm` under a new id and publishes
    // its own payload while this bake is still in flight, so an ungated clear
    // would wipe the live preview of THAT stroke for a frame.
    const myArm = previewArm;
    const clearSlotIfMine = () => {
      if (previewArm === null || previewArm === myArm) clearRetouchPreviewSlot(e);
    };
    /**
     * Explicit GPU-session teardown for the NON-COMMIT exits (nothing
     * painted, or the bake failed). A GPU-accumulator session (the clone GPU
     * path) owns engine-side textures keyed by its `previewId` from the
     * moment `begin` ran — even if nothing was ever published into the
     * render bridge, in which case the bridge's frame-end release backstop
     * never sees the id and the textures would leak. Success commits
     * keep the handover release semantics (this teardown is idempotent with
     * that backstop, so ordering cannot double-free).
     */
    const releaseGpuStrokeSession = () => {
      if (current.previewId) e.pixels.session?.end(current.previewId);
    };

    const bakePromise = (async () => {
      try {
        const request = await current.end(e.activeFrame);
        if (request) {
          // Final flush → publish, so the resident preview texture carries
          // the exact bytes the bake reads. The payload then stays parked
          // (anti-flash handover): the render bridge's handover guard retires
          // the preview in the very frame the commit lands (see the station's
          // handover contract).
          publishRetouchPreviewFlush(e, current);
          // Baseline anchor: seed a fresh frame's null checkpoint before raw paint writes
          // so the post-commit diff captures the first stroke as an undoable step.
          e.actions.history.commitCheckpoint(e.activeFrame.id);
          await e.layers.paint.commit(e.activeFrame, request);
          // Diff step: close one undoable checkpoint over the baked stroke.
          e.actions.history.commitCheckpoint(e.activeFrame.id);
        } else {
          // Nothing painted (or the session manages its own commit, like the
          // masked-filter family): retire any parked payload immediately AND
          // release the gesture's GPU session (see releaseGpuStrokeSession).
          clearSlotIfMine();
          releaseGpuStrokeSession();
        }
      } catch (err) {
        clearSlotIfMine();
        releaseGpuStrokeSession();
        console.error('[RetouchOverlay] Bake failed:', err);
        e.actions.notifyHUD('Retouch commit failed — layer was not modified; please try again', 'error');
      } finally {
        pendingBake = null;
        // Eventual slot teardown: the handover guard normally retires the
        // preview the frame the commit lands; this deferred clear is the
        // backstop that drops the transient reference afterwards. Both are
        // idempotent, every in-between ordering is flash-free, and the
        // ownership gate keeps a follow-up gesture's live slot intact.
        requestAnimationFrame(clearSlotIfMine);
      }
    })();

    pendingBake = bakePromise;
    return bakePromise;
  },
});
