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

import { EditorData, EditorAction, Frame, Layer, FrameHistoryState, GlobalHistoryState, HistoryStep, InteractionState, UIConfig } from '@opengpex/editor/core/types';
import { produceWithPatches, enablePatches, applyPatches, Patch } from 'immer';
import { reconcileFrameState, mergeLiveCameraForFrame } from './reducer-utils';

enablePatches();

/** Maximum undo steps per frame */
const MAX_HISTORY_STEPS = 50;

export const initialState: EditorData = {
  frames: { byId: {}, order: [] },
  activeFrameId: null,
  pluginConfig: {},
  ui: {
    viewportDim: { w: 0, h: 0 },

    theme: {
      active: 'DEFAULT',
      config: {
        // [REFACTOR-Step3] Seed insets with the default chrome geometry
        // (HEADER 48 + DRAWER_BAR 40 on both sides) so command-side consumers
        // (fit / actualSize / zoomBy) compute correct centering during the
        // very first render — before LayoutProvider reaches STABLE and
        insets: {
          top: 48,
          bottom: 0,
          fixed: { left: 40, right: 40 },
          varied: { left: 0, right: 0 }
        }
      }
    },
    appearance: 'system',
    activeSidebarIds: [],
    sidebarOrder: { left: [], right: [] },
    sidebarMode: 'FLOATING',
    drawerWidthMode: 'normal'
  },
  isLoaded: false,
  confirm: null,
  choice: null,
  interaction: {
    interactionMode: 'pan',
    isInteracting: false,
    signals: {},
  },
  history: {
    byFrameId: {}
  },
  editCounter: {},
};

/**
 * Frame fields whose writes NEVER represent a document-content change, so
 * patching only these must not bump the frame's edit counter:
 * - `camera`: viewport state (pan/zoom/rotate) — deliberately excluded from
 *   undo tracking as well (see `reconcileFrameState`).
 * - `thumbnail`: derived display cache written by the file loader after the
 *   real ingest write (which already bumped) — the cache itself is not an
 *   edit.
 * - `latestClipTool`: UI tool memory mirrored onto the frame, also excluded
 *   from undo tracking.
 */
const NON_DOCUMENT_FRAME_FIELDS: ReadonlySet<string> = new Set([
  'camera',
  'thumbnail',
  'latestClipTool',
]);

/**
 * Resolve the frame ids whose edit counter the given action must bump, or an
 * empty array when the action never represents a document-content change.
 * `prev` supplies the dispatch-time context the payload alone cannot carry
 * (the active frame targeted by undo/redo).
 *
 * The counted set is the complete family of state-accepted writes that alter
 * a frame's document content: layer CRUD/reorder, frame geometry and aspect,
 * clip box, per-frame undo/redo restorations, and whole-frame replacement.
 * Everything else (viewport, focus, history bookkeeping, UI, interaction
 * state) yields no targets.
 */
function editCounterTargets(prev: EditorData, action: EditorAction): string[] {
  switch (action.type) {
    case 'ADD_LAYER':
    case 'UPDATE_LAYER':
    case 'BATCH_UPDATE_LAYER':
    case 'REMOVE_LAYERS':
    case 'REORDER_LAYERS':
    case 'SET_LAYERS':
    case 'SET_CANVAS_CLIP_BOX':
    case 'SET_IMAGE_ASPECT':
    case 'SET_CANVAS_ASPECT':
      return [action.payload.frameId];

    case 'UPDATE_FRAME': {
      // A patch restricted to non-document fields (camera/thumbnail/tool
      // memory) is not an edit. An empty patch carries no change either.
      const keys = Object.keys(action.payload.patch);
      if (keys.length > 0 && keys.every(k => NON_DOCUMENT_FRAME_FIELDS.has(k))) return [];
      return [action.payload.id];
    }

    case 'BATCH_UPDATE_FRAME': {
      // Per-frame decision: a batch mixing document and non-document patches
      // bumps only the frames whose patches actually touch document content.
      const targets: string[] = [];
      for (const [frameId, patch] of Object.entries(action.payload.patches)) {
        const keys = Object.keys(patch);
        if (keys.length > 0 && keys.every(k => NON_DOCUMENT_FRAME_FIELDS.has(k))) continue;
        targets.push(frameId);
      }
      return targets;
    }

    case 'HISTORY_UNDO':
    case 'HISTORY_REDO':
      // Undo/redo restores a DIFFERENT document state — it is a content
      // change for dirty-detection purposes even though it manipulates the
      // undo stack. Monotonic bumping also breaks the past-length collision
      // where undo-then-re-edit would return the stack to its baseline
      // length and read as "in sync" with genuinely different content.
      return [prev.activeFrameId ?? ''];

    case 'REPLACE_FRAME':
      // Whole-frame replacement swaps in different document content (the
      // overwrite-download path). Bumping keeps any pre-existing sync record
      // honest: a replaced frame that keeps a stale baseline would falsely
      // read as "synced" despite diverged content.
      return [action.payload.frameId];

    default:
      return [];
  }
}

/**
 * Central edit-counter bookkeeping for the editor reducer: after the core
 * switch has produced the next state, bump the targeted frames' counters by
 * exactly one when the action represents a document-content change.
 *
 * Guards:
 * - `next === prev`: the core switch returned the same reference (a rejected
 *   write: missing frame/layer, empty undo stack) — a no-op is not an edit.
 * - Frame existence in `next`: never resurrects a counter entry for a frame
 *   the action removed.
 *
 * Centralizing here (instead of sprinkling `+1` through the switch) keeps the
 * counted-action list auditable in one place and guarantees a bump happens
 * exactly once per accepted write, regardless of how many internal fields the
 * case rewrote.
 */
function bumpEditCounter(next: EditorData, prev: EditorData, action: EditorAction): EditorData {
  if (next === prev) return next;

  const frameIds = editCounterTargets(prev, action);
  if (frameIds.length === 0) return next;

  const counters = { ...(next.editCounter ?? {}) };
  let bumped = false;
  for (const frameId of frameIds) {
    if (!frameId || !next.frames.byId[frameId]) continue;
    counters[frameId] = (counters[frameId] ?? 0) + 1;
    bumped = true;
  }
  return bumped ? { ...next, editCounter: counters } : next;
}

export function editorReducer(state: EditorData, action: EditorAction): EditorData {
  const next = editorReducerCore(state, action);
  return bumpEditCounter(next, state, action);
}

/**
 * Re-seed the armed tool from its persisted mirror (`ui.activeTool`) during
 * hydration. Generic by design: the tool-owning plugin supplies its signal
 * key/value as DATA (or omits both for a pure mode switch), so this reducer
 * never names plugin vocabulary. Structural guards only — a half-armed
 * snapshot (signalKey without signalValue or vice versa) is dropped entirely.
 */
function seedPersistedTool(
  interaction: InteractionState,
  activeTool: UIConfig['activeTool'],
): InteractionState {
  if (!activeTool) return interaction;
  const hasKey = typeof activeTool.signalKey === 'string' && activeTool.signalKey.length > 0;
  const hasVal = typeof activeTool.signalValue === 'string' && activeTool.signalValue.length > 0;
  if (hasKey !== hasVal) return interaction;

  return {
    ...interaction,
    interactionMode: activeTool.mode,
    activeTool,
    ...(hasKey && hasVal
      ? { signals: { ...interaction.signals, [activeTool.signalKey!]: activeTool.signalValue! } }
      : {}),
  };
}

/**
 * Core state-machine switch. Exported name is reserved for the wrapped
 * `editorReducer` above, which layers the centralized edit-counter bookkeeping
 * on top of everything this switch produces.
 */
function editorReducerCore(state: EditorData, action: EditorAction): EditorData {
  switch (action.type) {
    case 'SET_LOADED':
      return { ...state, isLoaded: action.payload };

    case 'ADD_FRAME': {
      const frame = action.payload.frame;
      const nextFrames = {
        byId: { ...state.frames.byId, [frame.id]: frame },
        order: [...state.frames.order, frame.id]
      };
      // System-level check: If this is the very first frame in the workspace, force it to be active regardless of switchFrame flag.
      const nextActiveFrameId = (action.payload.switchFrame || state.frames.order.length === 0) ? frame.id : state.activeFrameId;

      return {
        ...state,
        frames: nextFrames,
        activeFrameId: nextActiveFrameId,
        // New frame gets an empty history stack (natural undo floor)
        history: {
          byFrameId: {
            ...state.history.byFrameId,
            [frame.id]: { past: [], future: [], checkpoint: null }
          }
        },
        // New frame starts its edit-counter ledger at zero — the baseline every
        // later write bumps (sync consumers seed their baseline from this).
        editCounter: {
          ...state.editCounter,
          [frame.id]: 0
        }
      };
    }

    case 'SWITCH_FRAME':
      return { ...state, activeFrameId: action.payload };

    case 'UPDATE_FRAME': {
      const { id, patch } = action.payload;
      const frame = state.frames.byId[id];
      if (!frame) return state;

      // Same zero-area normalization as SET_CONFINEMENT: the selection tools
      // commit through tx.update(..., 'frame') (this channel), and a drag
      // whose release lands on its start writes a zero-area ring that would
      // otherwise become an invisible-but-real selection entity.
      let effectivePatch = patch;
      if (patch.confinement && (patch.confinement.rect.w <= 0 || patch.confinement.rect.h <= 0)) {
        effectivePatch = { ...patch, confinement: null };
      }

      return {
        ...state,
        frames: {
          ...state.frames,
          byId: {
            ...state.frames.byId,
            [id]: { ...frame, ...effectivePatch }
          }
        }
      };
    }

    case 'BATCH_UPDATE_FRAME': {
      const { patches } = action.payload;
      const nextById = { ...state.frames.byId };
      Object.keys(patches).forEach(id => {
        if (nextById[id]) {
          nextById[id] = { ...nextById[id], ...patches[id] };
        }
      });
      return {
        ...state,
        frames: { ...state.frames, byId: nextById }
      };
    }

    case 'REMOVE_FRAME': {
      const { frameIds, nextActiveFrameId } = action.payload;
      const idsToRemove = new Set(frameIds);

      // 1. Pure state filtering
      const nextOrder = state.frames.order.filter(id => !idsToRemove.has(id));
      const nextById = { ...state.frames.byId };
      idsToRemove.forEach(id => delete nextById[id]);

      // 2. Per-frame history cleanup: simply remove deleted frames' history entries
      const nextByFrameId = { ...state.history.byFrameId };
      idsToRemove.forEach(id => delete nextByFrameId[id]);

      // 2.5 Per-frame edit-counter cleanup: same lifecycle as the history
      // ledger — the frames are gone, so their counters must not leak.
      const nextEditCounters = { ...state.editCounter };
      idsToRemove.forEach(id => delete nextEditCounters[id]);

      return {
        ...state,
        frames: { byId: nextById, order: nextOrder },
        activeFrameId: nextActiveFrameId,
        history: { byFrameId: nextByFrameId },
        editCounter: nextEditCounters
      };
    }


    case 'CLEAR_ALL_DATA': {
      return { ...state, frames: { byId: {}, order: [] }, activeFrameId: null, history: { byFrameId: {} }, editCounter: {} };
    }

    case 'REORDER_FRAMES': {
      const result = Array.from(state.frames.order);
      const [removed] = result.splice(action.payload.oldIndex, 1);
      result.splice(action.payload.newIndex, 0, removed);
      return { ...state, frames: { ...state.frames, order: result } };
    }

    case 'SET_FRAMES':
      return { ...state, frames: action.payload };

    case 'ADD_LAYER': {
      const { frameId, layers, index } = action.payload;
      const frame = state.frames.byId[frameId];
      if (!frame) return state;

      const nextOrder = [...frame.layers.order];
      const nextById = { ...frame.layers.byId };
      const newIds = layers.map(l => {
        nextById[l.id] = l;
        return l.id;
      });

      if (typeof index === 'number') {
        nextOrder.splice(index, 0, ...newIds);
      } else {
        nextOrder.push(...newIds);
      }

      return {
        ...state,
        frames: {
          ...state.frames,
          byId: {
            ...state.frames.byId,
            [frameId]: {
              ...frame,
              layers: { byId: nextById, order: nextOrder },
              activeLayerId: newIds[0] || frame.activeLayerId
            }
          }
        }
      };
    }

    case 'UPDATE_LAYER': {
      const { frameId, layerId, patch } = action.payload;
      const frame = state.frames.byId[frameId];
      if (!frame || !frame.layers.byId[layerId]) return state;

      const nextLayers: Frame['layers'] = {
        ...frame.layers,
        byId: {
          ...frame.layers.byId,
          [layerId]: { ...frame.layers.byId[layerId], ...patch }
        }
      };

      return {
        ...state,
        frames: {
          ...state.frames,
          byId: {
            ...state.frames.byId,
            [frameId]: {
              ...frame,
              layers: nextLayers
            }
          }
        }
      };
    }

    case 'BATCH_UPDATE_LAYER': {
      const { frameId, patches } = action.payload;
      const frame = state.frames.byId[frameId];
      if (!frame) return state;

      const nextById = { ...frame.layers.byId };
      Object.keys(patches).forEach(layerId => {
        if (nextById[layerId]) {
          nextById[layerId] = { ...nextById[layerId], ...patches[layerId] };
        }
      });

      const nextLayers: Frame['layers'] = { ...frame.layers, byId: nextById };

      return {
        ...state,
        frames: {
          ...state.frames,
          byId: {
            ...state.frames.byId,
            [frameId]: {
              ...frame,
              layers: nextLayers
            }
          }
        }
      };
    }

    case 'SET_ACTIVE_LAYER': {
      const { frameId, layerId } = action.payload;
      const frame = state.frames.byId[frameId];
      if (!frame) return state;

      return {
        ...state,
        frames: {
          ...state.frames,
          byId: {
            ...state.frames.byId,
            [frameId]: { ...frame, activeLayerId: layerId }
          }
        }
      };
    }

    case 'UPDATE_CAMERA': {
      const { frameId, camera } = action.payload;
      const frame = state.frames.byId[frameId];
      if (!frame) return state;

      return {
        ...state,
        frames: {
          ...state.frames,
          byId: {
            ...state.frames.byId,
            [frameId]: { ...frame, camera }
          }
        }
      };
    }

    case 'SET_CANVAS_CLIP_BOX': {
      const { frameId, clipBox } = action.payload;
      const frame = state.frames.byId[frameId];
      if (!frame) return state;
      return {
        ...state,
        frames: {
          ...state.frames,
          byId: {
            ...state.frames.byId,
            [frameId]: { ...frame, canvasClipBox: clipBox }
          }
        }
      };
    }


    case 'SET_IMAGE_ASPECT': {
      const { frameId, aspect } = action.payload;
      const frame = state.frames.byId[frameId];
      if (!frame) return state;
      return {
        ...state,
        frames: {
          ...state.frames,
          byId: {
            ...state.frames.byId,
            [frameId]: { ...frame, imageAspect: aspect }
          }
        }
      };
    }

    case 'SET_CANVAS_ASPECT': {
      const { frameId, aspect } = action.payload;
      const frame = state.frames.byId[frameId];
      if (!frame) return state;
      return {
        ...state,
        frames: {
          ...state.frames,
          byId: {
            ...state.frames.byId,
            [frameId]: { ...frame, canvasAspect: aspect }
          }
        }
      };
    }

    case 'INIT_PLUGIN_CONFIG': {
      const { pluginId, initialConfig } = action.payload;
      return {
        ...state,
        pluginConfig: {
          ...state.pluginConfig,
          [pluginId]: {
            ...(initialConfig || {}),
            ...(state.pluginConfig[pluginId] || {})
          }
        }
      };
    }

    case 'UPDATE_PLUGIN_CONFIG':
      return {
        ...state,
        pluginConfig: {
          ...state.pluginConfig,
          [action.payload.pluginId]: {
            ...(state.pluginConfig[action.payload.pluginId] || {}),
            ...action.payload.patch
          }
        }
      };

    case 'REORDER_LAYERS': {
      const { frameId, oldIndex, newIndex } = action.payload;
      const frame = state.frames.byId[frameId];
      if (!frame) return state;

      const nextOrder = Array.from(frame.layers.order);
      const [removed] = nextOrder.splice(oldIndex, 1);
      nextOrder.splice(newIndex, 0, removed);

      return {
        ...state,
        frames: {
          ...state.frames,
          byId: {
            ...state.frames.byId,
            [frameId]: {
              ...frame,
              layers: { ...frame.layers, order: nextOrder }
            }
          }
        }
      };
    }

    case 'SET_LAYERS': {
      const { frameId, layers } = action.payload;
      const frame = state.frames.byId[frameId];
      if (!frame) return state;

      const nextOrder = layers.map(l => l.id);
      const nextById: Record<string, Layer> = {};
      layers.forEach(l => (nextById[l.id] = l));

      return {
        ...state,
        frames: {
          ...state.frames,
          byId: {
            ...state.frames.byId,
            [frameId]: {
              ...frame,
              layers: { byId: nextById, order: nextOrder }
            }
          }
        }
      };
    }

    case 'REMOVE_LAYERS': {
      const { frameId, layerIds, nextActiveLayerId } = action.payload;
      const frame = state.frames.byId[frameId];
      if (!frame) return state;

      const idsToRemove = new Set(layerIds);
      const nextOrder = frame.layers.order.filter(id => !idsToRemove.has(id));
      const nextById = { ...frame.layers.byId };
      idsToRemove.forEach(id => delete nextById[id]);

      let nextActiveId = nextActiveLayerId;
      // [Photoshop-style UX: Adjacent fallback activation protection mechanism for layer deletion]
      if (!nextActiveId && idsToRemove.has(frame.activeLayerId || '')) {
        const activeIndex = frame.layers.order.indexOf(frame.activeLayerId || '');
        if (activeIndex !== -1) {
          nextActiveId = nextOrder[activeIndex - 1] || nextOrder[activeIndex] || nextOrder[0] || null;
        }
      }

      return {
        ...state,
        frames: {
          ...state.frames,
          byId: {
            ...state.frames.byId,
            [frameId]: {
              ...frame,
              layers: { byId: nextById, order: nextOrder },
              activeLayerId: nextActiveId ?? null
            }
          }
        }
      };
    }

    case 'UPDATE_VIEW_SIZE':
      if (state.ui.viewportDim.w === action.payload.w && state.ui.viewportDim.h === action.payload.h) return state;
      return { ...state, ui: { ...state.ui, viewportDim: action.payload } };

    case 'SET_INTERACTION': {
      const hasActiveEdit = 'activeEdit' in action.payload;
      const incomingEdit = action.payload.activeEdit;
      const prevEdit = state.interaction.activeEdit;
      const prevMode = state.interaction.interactionMode;
      const currentActiveTool = state.interaction.activeTool;

      let nextMode = action.payload.interactionMode;
      let nextActiveEdit = hasActiveEdit ? incomingEdit : prevEdit;
      let restoredTool: NonNullable<InteractionState['activeTool']> | undefined;

      // Forward boundMode rule: claiming an activeEdit focus bound to a
      // specific interactionMode atomically moves the editor into that mode
      // and captures the prior armed tool so closing the edit can restore it.
      if (hasActiveEdit && incomingEdit?.boundMode) {
        const effectiveMode = nextMode ?? prevMode;
        const inheritedReturnTool =
          incomingEdit.returnTool === undefined &&
          prevEdit?.boundMode === incomingEdit.boundMode
            ? prevEdit.returnTool
            : undefined;
        if (prevMode !== incomingEdit.boundMode) {
          const capturedTool =
            currentActiveTool && currentActiveTool.mode === prevMode
              ? currentActiveTool
              : undefined;
          const returnTool = incomingEdit.returnTool ?? inheritedReturnTool ?? capturedTool;
          nextMode = incomingEdit.boundMode;
          if (returnTool !== undefined) {
            nextActiveEdit = { ...incomingEdit, returnTool };
          }
        } else {
          if (effectiveMode !== incomingEdit.boundMode) {
            nextMode = incomingEdit.boundMode;
          }
          if (inheritedReturnTool) {
            nextActiveEdit = { ...incomingEdit, returnTool: inheritedReturnTool };
          }
        }
      } else if (
        hasActiveEdit &&
        incomingEdit == null &&
        nextMode === undefined &&
        prevEdit?.returnTool
      ) {
        // Explicit exit (setActiveEdit(null)): restore the captured returnTool.
        restoredTool = prevEdit.returnTool;
        nextMode = restoredTool.mode;
      } else if (!hasActiveEdit && nextMode !== undefined && nextActiveEdit?.boundMode) {
        // Reverse boundMode rule: switching interactionMode away from the
        // mode an activeEdit focus is bound to atomically releases that focus
        // without restoring its old returnTool.
        if (nextActiveEdit.boundMode !== nextMode) {
          nextActiveEdit = null;
        }
      }

      // Clear a stale armed-tool snapshot when switching modes without
      // supplying a replacement, so later mode transitions never observe a
      // snapshot from an unrelated previous mode.
      const shouldClearStaleTool =
        !restoredTool &&
        nextMode !== undefined &&
        !('activeTool' in action.payload) &&
        currentActiveTool != null &&
        currentActiveTool.mode !== nextMode;

      const restoredSignals =
        restoredTool?.signalKey && restoredTool.signalValue !== undefined
          ? { [restoredTool.signalKey]: restoredTool.signalValue }
          : undefined;

      return {
        ...state,
        interaction: {
          ...state.interaction,
          ...action.payload,
          ...(nextMode !== undefined ? { interactionMode: nextMode } : {}),
          ...(hasActiveEdit || nextActiveEdit !== prevEdit
            ? { activeEdit: nextActiveEdit }
            : {}),
          ...(restoredTool ? { activeTool: restoredTool } : {}),
          ...(shouldClearStaleTool ? { activeTool: null } : {}),
          signals:
            action.payload.signals || restoredSignals
              ? {
                  ...(state.interaction.signals || {}),
                  ...(restoredSignals || {}),
                  ...(action.payload.signals || {}),
                }
              : (state.interaction.signals || {})
        }
      };
    }

    case 'TOGGLE_INTERACTION_SIGNAL': {
      const key = action.payload;
      const current = !!state.interaction.signals?.[key];
      return {
        ...state,
        interaction: {
          ...state.interaction,
          signals: {
            ...(state.interaction.signals || {}),
            [key]: !current
          }
        }
      };
    }

    // ─── Per-Frame History: SIGNAL_COMMIT ─────────────────────────────────
    case 'SIGNAL_COMMIT': {
      const frameId = action.payload.frameId;
      if (!frameId || !state.frames.byId[frameId]) return state;

      const frameHistory = state.history.byFrameId[frameId] ?? { past: [], future: [], checkpoint: null };
      const currentFrame = state.frames.byId[frameId];

      let nextPast = frameHistory.past;
      let nextFuture = frameHistory.future;

      if (frameHistory.checkpoint) {
        // Diff checkpoint vs current frame using Immer produceWithPatches
        const [, patches, inversePatches] = produceWithPatches(frameHistory.checkpoint, (draft) => {
          reconcileFrameState(draft, currentFrame);
        });

        // [Selection-only diff guard] SET_ACTIVE_LAYER dispatches directly without
        // opening a checkpoint, and EVERY undoable command fires SIGNAL_COMMIT
        // pre-execution — so a pure focus change made since the last checkpoint
        // lands in this diff. A diff touching nothing but `activeLayerId` is not
        // an edit: pushing it would create a ghost undo step that only flips the
        // selection. Skip the step, keep the redo stack, and keep the OLD
        // checkpoint so the focus change rides along with the next physical
        // edit's step (undo restores focus together with the document, per the
        // reconciliation rules in reducer-utils).
        const selectionOnly = patches.length > 0 && patches.every(p => p.path.length > 0 && p.path[0] === 'activeLayerId');
        if (selectionOnly) return state;

        if (patches.length > 0) {
          // [Architecture Design: Strict physical change determination and Redo stack protection rules]
          // - Only when actual document physical changes occur (patches.length > 0) is a new historical Edit Step generated.
          // - Likewise, only at this point do we reset/clear the future stack (future = []).
          const step = {
            id: Math.random().toString(36).substring(2, 9),
            name: 'Edit',
            undoPatches: inversePatches,
            redoPatches: patches,
          };
          nextPast = [...nextPast.slice(-(MAX_HISTORY_STEPS - 1)), step];
          nextFuture = []; // Only clear Redo stack when a new change is made
        }
      }

      // Set new checkpoint to current frame state
      const updatedFrameHistory: FrameHistoryState = {
        past: nextPast,
        future: nextFuture,
        checkpoint: currentFrame
      };

      return {
        ...state,
        history: {
          byFrameId: {
            ...state.history.byFrameId,
            [frameId]: updatedFrameHistory
          }
        }
      };
    }

    // ─── Per-Frame History: UNDO ──────────────────────────────────────────
    case 'HISTORY_UNDO': {
      const frameId = state.activeFrameId;
      if (!frameId || !state.frames.byId[frameId]) return state;

      const frameHistory = state.history.byFrameId[frameId];
      if (!frameHistory || (frameHistory.past.length === 0 && !frameHistory.checkpoint)) return state;

      const currentFrame = state.frames.byId[frameId];
      let undoPatches: Patch[] = [];
      const past = [...frameHistory.past];
      let future = [...frameHistory.future];

      if (frameHistory.checkpoint) {
        // Diff checkpoint vs current to capture any unsaved changes before undo
        const [, patches, inversePatches] = produceWithPatches(frameHistory.checkpoint, (draft) => {
          reconcileFrameState(draft, currentFrame);
        });

        if (patches.length > 0) {
          // There are unsaved changes since last commit — treat them as a
          // step and TRUNCATE the redo chain. The untracked tail may have
          // changed structure (added/removed layers) or values underneath
          // the recorded future steps; keeping them would let a later redo
          // graft old patches onto content they no longer describe — up to
          // an Immer "path doesn't resolve" when a tail removal orphaned a
          // successor's patch path. This is the Photoshop "a new edit
          // discards the states after it" rule, applied at the earliest
          // point the tail becomes observable (the redo branch applies the
          // same rule for tails written after this undo).
          undoPatches = inversePatches;
          const step = {
            id: Math.random().toString(36).substring(2, 9),
            name: 'Edit',
            undoPatches: inversePatches,
            redoPatches: patches,
          };
          future = [step];
        } else if (past.length > 0) {
          const step = past.pop()!;
          undoPatches = step.undoPatches;
          future = [step, ...future];
        } else {
          return state;
        }
      } else {
        if (past.length === 0) return state;
        const step = past.pop()!;
        undoPatches = step.undoPatches;
        future = [step, ...future];
      }

      // Apply undo patches directly to the frame
      const restoredFrame = mergeLiveCameraForFrame(applyPatches(currentFrame, undoPatches), currentFrame);

      const updatedFrameHistory: FrameHistoryState = {
        past,
        future,
        // Keep the ledger invariant intact across the undo: every frame
        // change must be either recorded in a step or diffable against the
        // open checkpoint. Re-basing the checkpoint on the restored frame
        // guarantees that writes landing after this undo (noundo commands,
        // untracked direct writes) are captured by the next boundary diff
        // instead of falling outside every step and desynchronizing the
        // undo walk (Immer "path doesn't resolve"). restoredFrame already
        // carries the live camera (merged above), and the camera is
        // excluded from reconciliation, so this baseline produces no
        // phantom step at the next boundary.
        checkpoint: restoredFrame
      };

      return {
        ...state,
        frames: {
          ...state.frames,
          byId: {
            ...state.frames.byId,
            [frameId]: restoredFrame
          }
        },
        history: {
          byFrameId: {
            ...state.history.byFrameId,
            [frameId]: updatedFrameHistory
          }
        }
      };
    }

    // ─── Per-Frame History: REDO ──────────────────────────────────────────
    case 'HISTORY_REDO': {
      const frameId = state.activeFrameId;
      if (!frameId || !state.frames.byId[frameId]) return state;

      const frameHistory = state.history.byFrameId[frameId];
      if (!frameHistory || frameHistory.future.length === 0) return state;

      const currentFrame = state.frames.byId[frameId];

      // Unsolicited-tail guard (Photoshop semantics: a new edit after an
      // undo truncates the redo chain). Because undo/redo keep an open
      // checkpoint on the restored frame, any write landing between the
      // undo and this redo is captured as a diff against that checkpoint.
      // Applying the queued redo patches on top of such a frame would
      // graft old states onto new content (silent misplacement), so the
      // tail is folded into a step of its own and the whole future chain
      // is discarded instead.
      if (frameHistory.checkpoint) {
        const [, tailPatches, tailInversePatches] = produceWithPatches(frameHistory.checkpoint, (draft) => {
          reconcileFrameState(draft, currentFrame);
        });
        if (tailPatches.length > 0) {
          const tailStep: HistoryStep = {
            id: Math.random().toString(36).substring(2, 9),
            name: 'Edit',
            undoPatches: tailInversePatches,
            redoPatches: tailPatches,
          };
          return {
            ...state,
            history: {
              byFrameId: {
                ...state.history.byFrameId,
                [frameId]: {
                  past: [...frameHistory.past, tailStep],
                  future: [],
                  checkpoint: currentFrame
                }
              }
            }
          };
        }
      }

      const future = [...frameHistory.future];
      const step = future.shift()!;

      // Apply redo patches directly to the frame
      const restoredFrame = mergeLiveCameraForFrame(applyPatches(currentFrame, step.redoPatches), currentFrame);

      const updatedFrameHistory: FrameHistoryState = {
        past: [...frameHistory.past, step],
        future,
        // Rebuild the diff baseline on the restored frame: writes landing
        // after this redo must stay accountable to the ledger (see the
        // HISTORY_UNDO branch for the full invariant).
        checkpoint: restoredFrame
      };

      return {
        ...state,
        frames: {
          ...state.frames,
          byId: {
            ...state.frames.byId,
            [frameId]: restoredFrame
          }
        },
        history: {
          byFrameId: {
            ...state.history.byFrameId,
            [frameId]: updatedFrameHistory
          }
        }
      };
    }


    case 'HYDRATE': {
      const payload = { ...action.payload };

      let migratedFrames = payload.frames;
      let migratedHistory: GlobalHistoryState | undefined = undefined;

      // Migrate legacy Array frames to NormalizedState
      if (Array.isArray(migratedFrames)) {
        const legacyFrames = migratedFrames as unknown as Frame[];
        const order = legacyFrames.map(f => f.id);
        const byId: Record<string, Frame> = {};
        legacyFrames.forEach(f => {
          let layers = f.layers as unknown;
          if (Array.isArray(layers)) {
            const legacyLayers = layers as Layer[];
            const lOrder = legacyLayers.map(l => l.id);
            const lById: Record<string, Layer> = {};
            legacyLayers.forEach(l => (lById[l.id] = l));
            layers = { byId: lById, order: lOrder };
          }
          byId[f.id] = { ...f, layers: layers as Frame['layers'] };
        });
        migratedFrames = { byId, order };

        // Legacy history patches are incompatible with new shape, must clear them
        migratedHistory = { byFrameId: {} };
      } else if (migratedFrames && migratedFrames.byId) {
        // Even if frames is an object, make sure layers inside are migrated if they are arrays
        const nextOrder = migratedFrames.order || [];
        const nextById = { ...migratedFrames.byId };
        let historyIncompatible = false;
        
        Object.keys(nextById).forEach(fId => {
          const f = nextById[fId];
          if (f.layers && Array.isArray(f.layers)) {
            const legacyLayers = f.layers as unknown as Layer[];
            const lOrder = legacyLayers.map(l => l.id);
            const lById: Record<string, Layer> = {};
            legacyLayers.forEach(l => (lById[l.id] = l));
            nextById[fId] = { ...f, layers: { byId: lById, order: lOrder } };
            historyIncompatible = true;
          }
        });

        migratedFrames = { byId: nextById, order: nextOrder };
        if (historyIncompatible) {
          migratedHistory = { byFrameId: {} };
        }
      }

      // [Migration] masks -> vectorMasks: Automatically migrate legacy data
      if (migratedFrames && migratedFrames.byId) {
        Object.keys(migratedFrames.byId).forEach(fId => {
          const f = migratedFrames!.byId[fId];
          if (f.layers && f.layers.byId) {
            Object.keys(f.layers.byId).forEach(lId => {
              const layer = f.layers.byId[lId] as Layer & { masks?: unknown[] };
              if (layer.masks && !layer.vectorMasks) {
                (layer as Layer).vectorMasks = layer.masks as Layer['vectorMasks'];
                delete layer.masks;
              }
            });
          }
        });
      }

      // [Migration] Legacy global history → per-frame history
      // If payload.history has the old shape { past, future, checkpoint }, convert it
      const rawHistory = payload.history as unknown;
      if (rawHistory && typeof rawHistory === 'object' && 'past' in (rawHistory as object) && !('byFrameId' in (rawHistory as object))) {
        // Old format: discard — patches used global frame paths, incompatible with per-frame
        migratedHistory = { byFrameId: {} };
      }

      // [Migration] legacy per-tool `clipBoxes` in PERSISTED history: the frame
      // field itself is converted at the storage layer (Hydrating.ts), but
      // history steps carry Immer patch PATHS (`['clipBoxes', …]`) that no
      // object-key migration can reach — applying them now throws
      // ([Immer] path doesn't resolve) and hard-crashes the undo walk. Any
      // frame whose history references the dead field loses its history
      // entirely (same convention as the Array-layers migration above:
      // incompatible history is cleared, not repaired).
      const historyToScan = (payload.history && 'byFrameId' in (payload.history as object))
        ? (payload.history as GlobalHistoryState)
        : undefined;
      if (historyToScan) {
        let historyReferencesClipBoxes = false;
        const stepTouchesClipBoxes = (step: HistoryStep): boolean =>
          [...(step.undoPatches || []), ...(step.redoPatches || [])]
            .some(p => typeof p.path?.[0] === 'string' && p.path[0].includes('clipBoxes'));
        Object.values(historyToScan.byFrameId || {}).forEach(h => {
          if (h.checkpoint && (h.checkpoint as Frame & { clipBoxes?: unknown }).clipBoxes !== undefined) historyReferencesClipBoxes = true;
          if (h.past.some(stepTouchesClipBoxes) || h.future.some(stepTouchesClipBoxes)) historyReferencesClipBoxes = true;
        });
        if (historyReferencesClipBoxes) migratedHistory = { byFrameId: {} };
      }

      // Determine final history: prefer migratedHistory > payload.history (if new format) > state.history > empty
      let finalHistory: GlobalHistoryState;
      if (migratedHistory) {
        finalHistory = migratedHistory;
      } else if (payload.history && 'byFrameId' in payload.history) {
        finalHistory = payload.history as GlobalHistoryState;
      } else {
        finalHistory = state.history || { byFrameId: {} };
      }

      return {
        // [Standardization] Persistence restoration is a crash-prone period; we must first destructure old state to retain command sets
        // then destructure payload to override business data (frames, config, etc.)
        ...state,
        ...payload,
        frames: migratedFrames || state.frames,
        // Ensure UI and History always have fallback values to prevent component crashes due to empty data
        ui: payload.ui ? { ...state.ui, ...payload.ui } : state.ui,
        pluginConfig: payload.pluginConfig
          ? Object.entries(payload.pluginConfig).reduce(
              (acc, [uid, cfg]) => {
                acc[uid] = { ...(acc[uid] || {}), ...cfg };
                return acc;
              },
              { ...state.pluginConfig }
            )
          : state.pluginConfig,
        history: finalHistory,
        // Edit counters ride the restored snapshot verbatim; a legacy snapshot
        // without the field starts every frame at zero. Deliberately NOT
        // reset by HISTORY_RESET / SET_HISTORY / HISTORY_TRUNCATE — those
        // reshape the undo stacks, not the document content the counters count.
        editCounter: payload.editCounter ?? {},
        isLoaded: true,
        confirm: null,
        interaction: seedPersistedTool(state.interaction, payload.ui?.activeTool),
      };
    }

    case 'SET_HISTORY':
      return { ...state, history: action.payload };

    // SHOW_CONFIRM / SHOW_CHOICE clear any transient HUD message raised BEFORE
    // the prompt: by the time a blocking question is on screen that feedback is
    // stale, and the NOTIFICATION seat (4810) sits above PROMPT (4800), so a
    // leftover message would paint over the dialog. Transient notifications
    // raised AFTER the prompt opened are unaffected by this clear and remain
    // visible above it by design (see the z-index spec's stacking guarantees).
    // Persistent progress surfaces are NOT cleared here — they hide themselves
    // at render time via useBlockingPromptOpen and reappear when the prompt
    // resolves.
    case 'SHOW_CONFIRM':
      return {
        ...state,
        confirm: {
          isVisible: true,
          title: action.payload.title,
          message: action.payload.message,
          type: action.payload.type || 'info',
          variant: action.payload.variant || 'square'
        },
        interaction: { ...state.interaction, hud: null }
      };

    case 'HIDE_CONFIRM':
      return { ...state, confirm: null };

    case 'SHOW_CHOICE':
      return {
        ...state,
        choice: { isVisible: true, ...action.payload },
        interaction: { ...state.interaction, hud: null }
      };
    case 'HIDE_CHOICE':
      return { ...state, choice: null };




    case 'SET_STORAGE_USAGE':
      return { ...state, storageUsage: action.payload };

    case 'UPDATE_UI':
      return { ...state, ui: { ...state.ui, ...action.payload } };


    // ─── Generic Frame/History Operations ─────────────────────────────────
    // Used by plugins (e.g. CloudMenu) via standard dispatch.
    // Not cloud-specific — also useful for "New Project", version rollback, etc.

    case 'HISTORY_RESET': {
      // Reset only the active frame's history (per-frame undo floor)
      const resetFrameId = state.activeFrameId;
      if (!resetFrameId) {
        return { ...state, history: { byFrameId: {} } };
      }
      return {
        ...state,
        history: {
          byFrameId: {
            ...state.history.byFrameId,
            [resetFrameId]: { past: [], future: [], checkpoint: null }
          }
        }
      };
    }

    case 'REPLACE_FRAME': {
      const { frameId, frame } = action.payload;
      if (!state.frames.byId[frameId]) return state;
      return {
        ...state,
        frames: {
          ...state.frames,
          byId: {
            ...state.frames.byId,
            [frameId]: frame
          }
        }
      };
    }

    case 'HISTORY_TRUNCATE': {
      // Session-cancel bookend: an editing session that recorded undo steps
      // (per-op style commands) is being cancelled with an out-of-band state
      // restore. The undo stack is a linear patch chain — steps whose
      // neighbors changed underneath would apply their patches onto a state
      // they were never computed against, so everything recorded inside the
      // session (everything after `pastLength`) must be dropped along with
      // the state being restored.
      const { frameId, pastLength } = action.payload;
      const frameHistory = state.history.byFrameId[frameId];
      if (!frameHistory || frameHistory.past.length <= pastLength) return state;
      return {
        ...state,
        history: {
          byFrameId: {
            ...state.history.byFrameId,
            [frameId]: {
              past: frameHistory.past.slice(0, pastLength),
              future: [],
              checkpoint: frameHistory.checkpoint
            }
          }
        }
      };
    }

    default:
      return state;
  }
}
