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

import { Frame, Layer, CameraState, NormalizedState, BitmapMask } from './models';
import { Dimensions, LocalShape, LocalRect } from './primitives';
import { FilterCategory, FilterMask, LayerFilterParams } from './filters';
import { InteractionState, UIConfig, GlobalHistoryState, InteractionSignalValue } from './state';
import type { VolatileState, BitmapMaskOverrideMap, FilterMaskOverrideMap, FilterStrokeRect, MaskTintTransientTarget } from './volatile';
import { BuiltCommand, EditorShortcut, BuiltPlugin, SpringChannel } from './plugins';
import {
  ClipboardLayerMetadata,
  FrameExportResult,
  FrameUnpackPayload,
  FrameExportEncodePayload,
  FrameExportEncodeResult,
} from './services';

/**
 * AdvCommandRef: Rich reference object for advanced commands
 * Carries both execution capability and command metadata (id, name, shortcut label),
 * allowing plugins to get the full view of the command without importing additional protocol constants.
 *
 * Each `execute` function also exposes a `.noundo(...)` variant that suppresses
 * the pre-execution SIGNAL_COMMIT checkpoint. Use `.noundo()` when invoking a
 * command inside an interaction transaction whose undo boundary is already owned
 * by a parent gesture (e.g. peel commit/cancel within the peel session).
 */
export interface AdvCommandRef<TPayload = void, TReturn = void> {
  readonly id: string;
  readonly name: string;
  readonly shortcutLabel: string;
  execute: ([TPayload] extends [void] ? () => TReturn : (payload: TPayload) => TReturn) & {
    /** Execute without generating an undo checkpoint (suppress SIGNAL_COMMIT). */
    noundo: [TPayload] extends [void] ? () => TReturn : (payload: TPayload) => TReturn;
  };
}

export interface ChoiceSwitchConfig {
  label: string;
  description?: string;
  defaultValue?: boolean;
}

export interface ChoiceResult {
  id: string;
  switchValue?: boolean;
}

/**
 * ONE record write inside an `adv.layer.bitmapMask.applyBatch` payload —
 * the single-undoable-unit multi-record bake of an eraser/restore stroke
 * (the erase record + every hole-filled restore record).
 *
 * Every op carries APPLY semantics: it lands on the record `maskId` points at,
 * or creates that record when the id is absent (adopting the caller's id).
 * A record's family (`inverted`) is fixed at birth — the create route writes
 * it, the rewrite route never touches it.
 */
export interface BitmapMaskBatchOp {
  /** APPLY semantics — membership lookup at execute time decides rewrite vs. create + adopt. */
  kind: 'apply';
  /**
   * Target record id — either an existing record's id (rewritten in place) or
   * the session's transient id (`mask-*-erase` / `mask-*-restore`) for a
   * brand-new record (guaranteed absent from the model until the bake adopts
   * it as the permanent id, keeping "present → rewrite, absent → create + adopt"
   * unambiguous).
   */
  maskId?: string;
  assetId: string;
  bounds: LocalRect;
  /** HARD mask edge; `false`/omitted clears a stale `hard: true` (patch spread). */
  hard?: boolean;
  /** Family (erase family when omitted); only written when the op creates the record. */
  inverted?: boolean;
  /** Marks the record as having received stamps (see `BitmapMask.painted`). */
  painted?: boolean;
}

/** 
 * EditorActions: Editor core actions API surface
 * Defines all commands that can change the editor state or trigger behaviors.
 */
export interface EditorActions {
  addFrame: (frame: Frame, switchFrame?: boolean) => void;
  switchFrame: (id: string) => void;
  updateFrame: (id: string, patch: Partial<Frame>) => void;
  removeFrame: (frameIds: string[], nextActiveFrameId: string | null) => void;
  reorderFrames: (oldIndex: number, newIndex: number) => void;
  setFrames: (frames: Frame[] | NormalizedState<Frame>) => void;

  addLayers: (frameId: string, layers: Layer[], index?: number) => void;
  updateLayer: (frameId: string, layerId: string, patch: Partial<Layer>) => void;
  batchUpdateLayers: (frameId: string, patches: Record<string, Partial<Layer>>) => void;
  removeLayers: (frameId: string, layerIds: string[], nextActiveLayerId?: string | null) => void;
  reorderLayers: (frameId: string, oldIndex: number, newIndex: number) => void;
  setLayers: (frameId: string, layers: Layer[], movedIds?: string[]) => void;
  setActiveLayer: (frameId: string, layerId: string | null) => void;

  updateCamera: (frameId: string, camera: CameraState) => void;
  /**
   * The frame-level selection entity (confinement) is written through
   * `updateFrame(id, { confinement })` — see Frame.confinement for the
   * contract. Zero-area polygons are normalized to null by the reducer
   * (both UPDATE_FRAME and any future channel must keep this rule).
   */
  setCanvasClipBox: (frameId: string, clipBox: LocalShape) => void;

  setImageAspect: (frameId: string, aspect: number | undefined) => void;
  setCanvasAspect: (frameId: string, aspect: number | undefined) => void;

  updateUI: (patch: Partial<UIConfig>) => void;
  updateViewSize: (size: { w: number; h: number }) => void;
  setInteraction: (patch: Partial<InteractionState>) => void;
  setActiveEdit: (focus: InteractionState['activeEdit']) => void;
  setStateSignal: (key: string, value: InteractionSignalValue) => void;
  toggleStateSignal: (key: string) => void;
  withSignal: <T>(key: string, task: () => Promise<T>) => Promise<T>;
  notifyHUD: (message: string, type?: 'info' | 'success' | 'error', subtitle?: string) => void;

  executeCommand: <P = unknown, R = unknown>(
    id: string,
    payload?: P,
    /** Runtime dispatch options: `noundo` suppresses the undo checkpoint for
     *  one invocation inside an already-checkpointed interaction window. */
    options?: { noundo?: boolean },
  ) => R;

  registerShortcut: (shortcut: EditorShortcut) => void;
  unregisterShortcut: (id: string) => void;
  registerCommand: (command: BuiltCommand) => void;
  registerPlugin: (plugin: BuiltPlugin) => void;
  unregisterPlugin: (id: string) => void;
  updatePluginConfig: (pluginId: string, patch: Record<string, unknown>) => void;
  getPluginConfig: (pluginId: string) => Record<string, unknown> | undefined;

  // --- Standard Semantic Operations ---
  askConfirm: (title: string, message: string, type?: 'info' | 'danger' | 'warning', variant?: 'square' | 'rect') => Promise<boolean>;
  confirm: (val: boolean) => void;
  askChoice: {
    (
      title: string,
      options: Array<{ id: string; label: string; description?: string; icon?: string; iconGradient?: string; primary?: boolean }>,
      helpText?: string,
    ): Promise<string | null>;
    (
      title: string,
      options: Array<{ id: string; label: string; description?: string; icon?: string; iconGradient?: string; primary?: boolean }>,
      helpText: string | undefined,
      switchConfig: ChoiceSwitchConfig,
    ): Promise<ChoiceResult | null>;
  };
  resolveChoice: (val: string | ChoiceResult | null) => void;

  clearAllData: () => void;
  updateStorageStats: () => void;
  setHistory: (history: GlobalHistoryState) => void;
  resetHistory: () => void;
  replaceFrame: (frameId: string, frame: Frame) => void;

  history: {
    undo: () => void;
    redo: () => void;
    purge: () => void;
    /** Establish the history checkpoint at the CURRENT frame state, recording
     *  one step that reverts to the previous checkpoint. Session-commit
     *  bookend for raw (non-command) writers: without it the next undoable
     *  command's baseline diff spans the session's interim edits. */
    commitCheckpoint: (frameId: string) => void;
    /** Snapshot the frame's undo-stack length (session-scope entry mark). */
    mark: (frameId: string) => number;
    /** Drop every undo step recorded after the given mark (session-cancel
     *  bookend — steps must never survive the out-of-band restore of the
     *  states they were diffed against). */
    rewindTo: (frameId: string, pastLength: number) => void;
    canUndo: () => boolean;
    canRedo: () => boolean;
  };

  adv: {
    viewport: {
      transform: {
        rotate: AdvCommandRef<{ direction: 'left' | 'right' }>;
        rotateLeft: AdvCommandRef;
        rotateRight: AdvCommandRef;
        flip: AdvCommandRef<{ direction: 'horizontal' | 'vertical' }>;
        flipH: AdvCommandRef;
        flipV: AdvCommandRef;
        reset: AdvCommandRef;
        straighten: AdvCommandRef<{ thetaDeg: number }>;
      };
      translate: {
        fit: AdvCommandRef;
        actualSize: AdvCommandRef;
        zoom: AdvCommandRef<number>;
      };
    };
    gpex: {
      pack: AdvCommandRef<Frame, Promise<FrameExportResult>>;
      unpack: AdvCommandRef<FrameUnpackPayload, Promise<Frame>>;
    };
    frame: {
      create: {
        trunk: AdvCommandRef<{ source: File | string; switchFrame?: boolean; extra?: Record<string, unknown> }, Promise<string>>;
        branch: {
          fromFile: AdvCommandRef<{ source: File; extra?: Record<string, unknown> }, Promise<string | undefined>>;
          fromSelection: AdvCommandRef<void, Promise<string | undefined>>;
        };
      };
      revert: AdvCommandRef;
      remove: AdvCommandRef<string | undefined>;
      setDraft: AdvCommandRef<{ frameId: string; toolId: string; payload: unknown }>;
      gpex: {
        pack: AdvCommandRef<Frame, Promise<FrameExportResult>>;
        unpack: AdvCommandRef<FrameUnpackPayload, Promise<Frame>>;
      };
      export: {
        encode: AdvCommandRef<FrameExportEncodePayload, Promise<FrameExportEncodeResult>>;
      };
      resize: {
        resizeCanvas: AdvCommandRef;
        resample: AdvCommandRef<{ targetDim: Dimensions; dpi?: number }, Promise<void>>;
        replace: AdvCommandRef<{ source: File; dpi?: number }, Promise<void>>;
      };
    };
    layer: {
      toggle: {
        all: AdvCommandRef;
        others: AdvCommandRef<string>;
      };
      clip: {
        // Feather is resolved from the active selection (selection-feather
        // upgrade) — the command layer carries no feather parameter.
        cut: AdvCommandRef<{ keepClipBoxAfter?: boolean } | undefined>;
        copy: AdvCommandRef<undefined>;
        paste: AdvCommandRef<ClipboardLayerMetadata | { e?: ClipboardEvent } | undefined>;
        drill: AdvCommandRef<undefined>;
        toMask: AdvCommandRef<{ layerId?: string } | undefined, Promise<void>>;
      };
      cmdj: {
        copy: AdvCommandRef<{ keepClipBoxAfter?: boolean } | undefined>;
        cut: AdvCommandRef<{ keepClipBoxAfter?: boolean } | undefined>;
      };
      // NOTE: the peel command family (cmd.peel.*) is plugin-owned
      // (ClipOverlay/commands/peel.ts) — it is interaction-fused domain
      // knowledge, not a core document service. Dispatch it by protocol id
      // through actions.executeCommand.
      mask: {
        toggle: AdvCommandRef<{ layerId: string; maskId: string; frameId?: string }>;
        invert: AdvCommandRef<{ layerId: string; frameId?: string }>;
        remove: AdvCommandRef<{ layerId: string; maskId: string; frameId?: string }>;
        clearAll: AdvCommandRef<{ layerId: string; frameId?: string }>;
      };
      bitmapMask: {
        add: AdvCommandRef<{ frameId?: string; layerId: string; assetId: string; bounds: LocalRect; hard?: boolean; inverted?: boolean; painted?: boolean }>;
        update: AdvCommandRef<{ frameId?: string; layerId: string; maskId: string; patch: Partial<BitmapMask> }>;
        applyBatch: AdvCommandRef<{ frameId?: string; layerId: string; ops: BitmapMaskBatchOp[] }>;
        toggle: AdvCommandRef<{ frameId?: string; layerId: string; maskId: string }>;
        remove: AdvCommandRef<{ frameId?: string; layerId: string; maskId: string }>;
        clearAll: AdvCommandRef<{ frameId?: string; layerId: string }>;
      };
      clipMask: {
        toggle: AdvCommandRef<{ frameId?: string; layerIds?: string[] } | undefined>;
        releaseGroup: AdvCommandRef<{ frameId?: string; layerId?: string } | undefined>;
      };
      adjustMask: {
        toggle: AdvCommandRef<{ frameId?: string; layerId: string; maskId: string }>;
        remove: AdvCommandRef<{ frameId?: string; layerId: string; maskId: string }>;
        removeAll: AdvCommandRef<{ layerId: string }>;
      };
      // Layer render effects (A8). Only the chain toggle lives here — it
      // mutates document state. The effects drawer's openEffectInstancePanel
      // routing command
      // is plugin-owned and dispatches by protocol id through
      // actions.executeCommand (see ADV_LAYER_EFFECT_TOGGLE's note).
      effect: {
        toggle: AdvCommandRef<{ frameId?: string; layerId: string; instanceId: string; enabled: boolean }>;
      };
      filter: {
        add: AdvCommandRef<{ layerId: string; category: FilterCategory; params?: Partial<LayerFilterParams>; enabled?: boolean }>;
        setMask: AdvCommandRef<{ layerId: string; instanceId?: string; mask: FilterMask; category?: FilterCategory; params?: Partial<LayerFilterParams>; enabled?: boolean }>;
        updateParams: AdvCommandRef<{ layerId: string; instanceId: string; params: Partial<LayerFilterParams> }>;
        toggle: AdvCommandRef<{ layerId: string; instanceId: string; enabled?: boolean }>;
        remove: AdvCommandRef<{ layerId: string; instanceId: string }>;
        removeAll: AdvCommandRef<{ layerId: string }>;
      };
      merge: {
        down: AdvCommandRef;
        visible: AdvCommandRef;
        rasterize: AdvCommandRef<{ layerId?: string }>;
        rasterizeGroup: AdvCommandRef<{ groupId?: string }, Promise<void>>;
        mergeGroupDown: AdvCommandRef<{ groupId?: string }, Promise<void>>;
        back: AdvCommandRef<{ layerId?: string }>;
        selected: AdvCommandRef<{ layerIds: string[] }, Promise<void>>;
      };
    };
    system: {
      assets: {
        sync: AdvCommandRef<{ force?: boolean } | undefined>;
      };
    };

  };

  fast: {
    /**
     * @deprecated Do not directly call the underlying high-frequency override API. Direct use easily triggers memory leaks or infinite loops.
     * Plug-in developers should use the upper-level wrapped `InteractionTransaction` class for high-frequency state synchronization during interactions.
     */
    overrideLayer: (frameId: string, id: string, props: Partial<Layer>, decl?: { useIncreComp?: boolean }) => void;
    overrideFrame: (frameId: string, props: Partial<Frame>) => void;
    /** Fast-track the live eraser/restore bitmap-mask preview map (never landed via the draft merge). */
    overrideBitmapMask: (frameId: string, id: string, map: BitmapMaskOverrideMap) => void;
    /**
     * Fast-track the live pixel-filter mask preview map (never landed via the
     * draft merge). Returns the facade-issued monotonic version per instance
     * id so stroke sessions can stamp their dirty-rect records with the exact
     * versions the engine will observe on the override entries.
     */
    overrideFilterMask: (frameId: string, id: string, map: FilterMaskOverrideMap) => Record<string, number>;
    /**
     * Publish (overwrite) the live filter-mask stroke's per-frame dirty-rect
     * record on the consume-once mailbox — called by the session on every
     * dispatched stamp, after the override dispatch returned its version.
     */
    publishFilterStrokeRect: (layerId: string, record: FilterStrokeRect) => void;
    /**
     * The `toVersion` of the last consumed record for this layer (0 = none) —
     * the watermark the producer consults to decide when its accumulation
     * window restarts.
     */
    filterConsumedThrough: (layerId: string) => number;
    /**
     * Toggle the named mask's PINNED mask-coverage-tint switch (the layers
     * drawer's per-mask overlay toggle). Pass the same `maskId` the gate
     * matches on: a filter instance id for filter masks, a `BitmapMask.id`
     * for bitmap masks.
     */
    togglePinnedMaskTint: (layerId: string, maskId: string) => void;
    /**
     * Set (or clear with null) the TRANSIENT mask-coverage-tint preview target
     * — the one mask a tool gesture is currently previewing (e.g. hold-to-show
     * coverage). Cleared on gesture end / focus loss by the owning tool.
     */
    setTransientMaskTint: (target: MaskTintTransientTarget | null) => void;
    latestLayer: (frameId: string, id: string) => Layer | null;
    latestFrame: (id: string) => Frame | null;
    latestCamera: (id: string) => CameraState;
    isInteracting: () => boolean;
    getTransient: (key: string) => Record<string, unknown> | undefined;
    setTransient: (key: string, data: unknown) => void;
    /**
     * @deprecated Do not directly call the underlying commit API. Missing calls or incorrect arguments will lead to severe performance issues (e.g. 60FPS full-load redraws).
     * Please use `InteractionTransaction`.
     */
    commit: (id?: string | null, type?: 'layer' | 'layers' | 'frame' | 'frames' | 'project') => void;
    /**
     * Session-end bookend for a non-gesture long-lived fast-track writer (the
     * inline text editing session): drop the layer's buffered draft WITHOUT
     * landing it — the writer's truth already lives in Redux, so the draft is
     * redundant-or-stale at teardown and landing it could regress state. Also
     * clears the `interacting` flag the writer leaked through mutateVolatile.
     */
    discardLayerDraft: (id: string) => void;
    signal: (frameId: string) => void;
    reset: () => void;

    // ─── Volatile Interaction (high-frequency transient state) ─────────
    /** Cursor service inputs, grouped: the service resolves one cursor from
     * these facts (hover zones, live gestures, tool registrations) plus the
     * spring channels; nothing here writes the cursor directly. */
    cursor: {
      /** Pointer entered (cursor value) / left (null) a hover zone. The
       * caller owns the semantics and passes the concrete cursor value. */
      notifyHover: (cursor: string | null) => void;
      /** A gesture started (cursor value) or ended (null). */
      notifyDragging: (cursor: string | null) => void;
      /** Re-resolve after an ambient input (e.g. a spring channel) changed. */
      notifyContext: () => void;
      /** Register a tool's base cursor (owner-scoped; null unregisters). */
      register: (owner: string, cursor: string | null) => void;
    };
    /** Spring key inputs, grouped: per-channel engagement, plus the modal
     * suppression switch (all-channel by definition). */
    spring: {
      /** Engage/disengage a spring channel (the channel's physical key held,
       * not suppressed). `meta` is the only channel with semantics attached
       * today — the cursor service gives it top priority while engaged. */
      setChannel: (channel: SpringChannel, active: boolean) => void;
      /** Modal contexts that own every press (e.g. Re-Canvas) set this while
       * active so the spring keys stand down — the cursor loses its spring
       * priority and Cmd+drag routes as a bare drag. */
      setSuppressed: (suppressed: boolean) => void;
      /** Whether the spring keys are currently suppressed by a modal context. */
      isSuppressed: () => boolean;
    };
    /** Set hovered layer */
    setHover: (layerId: string | null, isHoveringActive?: boolean) => void;
    /** Subscribe to a volatile interaction field change. Returns unsubscribe function. */
    subscribeInteraction: (key: string, listener: () => void) => () => void;
  };

  mutateVolatile: (mutator: (v: VolatileState) => void) => void;
  updateVolatile: (patch: Partial<VolatileState>) => void;
  commitVolatile: () => void;
  resetVolatile: () => void;
}
