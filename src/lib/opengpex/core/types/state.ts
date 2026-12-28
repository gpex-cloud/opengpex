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
 * State Types: Pure data state definitions (excluding behavioral logic)
 */
import { Frame, Layer, CameraState, NormalizedState } from './models';
import { Dimensions } from './geometry';
import { LocalShape } from './primitives';
import { Patch } from 'immer';

export type CoreEditorSlot = 'TL' | 'TR' | 'BL' | 'BR' | 'DOCK' | 'SIDE_BAR' | 'ROOT_OVERLAY' | 'VIEWPORT_OVERLAY' | 'STAGE_OVERLAY' | 'STAGE_GIZMOS' | 'OPTION_BAR' | 'TOOL_MENU' | 'HIDDEN';
export type EditorSlot = CoreEditorSlot | (string & {});
export type AppearanceMode = 'light' | 'dark' | 'system';

export interface WorkspaceThemeState {
  active: string;
  config: {
    insets: {
      top: number;
      bottom: number;
      fixed: { left: number; right: number };
      varied: { left: number; right: number };
    };
  };
}

export type InteractionSignalValue = string | number | boolean | null | { [key: string]: unknown } | unknown[];

export type InteractionMode = 'pan' | 'clip' | 'craft' | (string & {});

/**
 * Runtime-only single-slot exclusive edit focus. Core never interprets
 * `owner`, `target`, or `payload`; plugins write their own UID and entry ID
 * as plain data so at most one sub-editor holds focus across the editor.
 */

export interface InteractionState {
  isInteracting: boolean;
  hoveredLayerId?: string | null;
  isHoveringActiveLayer?: boolean;
  interactionMode: InteractionMode;
  hud?: {
    message: string;
    type: 'info' | 'success' | 'error';
    subtitle?: string;
    duration?: number;
  } | null;
  signals: Record<string, InteractionSignalValue>;
  /**
   * Persistable snapshot of the currently armed tool, written by whichever
   * plugin owns the tool selection (core never knows which signal identifies
   * "the tool" — the plugin supplies its own signal key as DATA). The storage
   * layer mirrors this into `ui.activeTool` at save time and HYDRATE seeds it
   * back, so the armed tool survives a page reload while the rest of
   * `interaction` stays session runtime state.
   */
  activeTool?: { mode: InteractionMode; signalKey?: string; signalValue?: string } | null;
  /**
   * Runtime-only single-slot exclusive edit focus shared across plugins (never
   * persisted). Replacing it atomically ends the previous owner's focus.
   * Shape mirrors `activeTool` above: an inline anonymous object, core never
   * interprets the members (plugins write their own UID and entry ID as plain
   * data).
   */
  activeEdit?: {
    /** Owning plugin UID (e.g. AdjustmentDrawer / FiltersDrawer / LayersDrawer). */
    owner: string;
    /** Optional item/entry ID within the owner for intra-plugin mutual exclusion. */
    target?: string;
    /** Optional opaque owner-scoped context (e.g. layerId, category). */
    payload?: unknown;
    /**
     * Optional interaction mode this edit focus is bound to. Claiming a focus
     * with `boundMode` atomically moves `interactionMode` to it; switching
     * `interactionMode` away from it atomically clears `activeEdit`.
     */
    boundMode?: InteractionMode;
    /**
     * Optional snapshot of the tool that was active before this focus switched
     * `interactionMode` to `boundMode`. Explicitly clearing `activeEdit` to
     * `null` restores this tool atomically.
     */
    returnTool?: { mode: InteractionMode; signalKey?: string; signalValue?: string } | null;
  } | null;
}

export interface UIConfig {
  viewportDim: Dimensions;

  theme: WorkspaceThemeState;
  appearance: AppearanceMode;
  activeSidebarIds: string[];
  sidebarOrder: Record<'left' | 'right', string[]>;
  /** Optional per-group member display order keyed by group slot. */
  drawerGroupOrder?: Record<string, string[]>;
  sidebarMode: 'DOCKED' | 'FLOATING';
  isToolMenuPinned?: boolean;
  /**
   * Width mode for the floating drawer panels that do NOT declare their own
   * `preferredWidth`. 'normal' falls back to 320px; 'compact' falls back to
   * 280px. Plugin-declared widths are never overridden by this setting.
   */
  drawerWidthMode?: 'normal' | 'compact';

  /**
   * Persisted tool selection (mirrored from `interaction.activeTool` at save
   * time) so the armed tool survives a page reload. HYDRATE seeds it back
   * generically: mode + signals[signalKey] = signalValue.
   */
  activeTool?: { mode: InteractionMode; signalKey?: string; signalValue?: string };
}

export type SupportedImageFormat = 'jpeg' | 'png' | 'gif' | 'webp' | 'heic' | 'avif' | 'svg' | 'eps' | 'bmp' | 'raw' | 'unknown';


export interface EditorData {
  frames: NormalizedState<Frame>;
  activeFrameId: string | null;
  pluginConfig: Record<string, Record<string, unknown>>;
  ui: UIConfig;
  isLoaded: boolean;
  storageUsage?: { totalBytes: number; blobCount: number };
  confirm: { isVisible: boolean; title: string; message: string; type?: 'info' | 'danger' | 'warning'; variant?: 'square' | 'rect' } | null;
  choice: { isVisible: boolean; title: string; options: Array<{ id: string; label: string; description?: string; icon?: string; iconGradient?: string; primary?: boolean }>; helpText?: string; switchConfig?: { label: string; description?: string; defaultValue?: boolean } } | null;
  interaction: InteractionState;
  history: GlobalHistoryState;
  /**
   * Per-frame monotonically increasing physical-edit counter, keyed by
   * frameId. Bumped exactly once per state-accepted write that changes a
   * frame's document content (layers, geometry, clip box, aspect, undo/redo
   * restorations, frame replacement). Deliberately OUTSIDE
   * `history.byFrameId`: the undo stack's length is a byproduct of
   * checkpoint-diff bookkeeping (cold checkpoints absorb the first edit,
   * gestures coalesce, `MAX_HISTORY_STEPS` saturates), so it can never serve
   * as a change counter — consumers that need "did this frame change since a
   * baseline" (cloud sync dirty detection) read this instead.
   *
   * Viewport-only writes (`UPDATE_CAMERA`), focus changes
   * (`SET_ACTIVE_LAYER`), history bookkeeping (`SIGNAL_COMMIT`,
   * `HISTORY_RESET`, `HISTORY_TRUNCATE`) and UI/interaction actions do NOT
   * bump it. Persisted with the project so baselines survive a reload.
   */
  editCounter: Record<string, number>;
}

export interface EditorState extends EditorData {
  getStateSignal: <T = boolean>(key: string, defaultValue?: T) => T;
}

export interface HistoryStep {
  id: string;
  name: string;
  undoPatches: Patch[];
  redoPatches: Patch[];
}

/** Single frame's independent history stack */
export interface FrameHistoryState {
  past: HistoryStep[];
  future: HistoryStep[];
  /** Snapshot of the frame at last commit — used to diff against current state */
  checkpoint: Frame | null;
}

/** Global history container: per-frame map keyed by frameId */
export interface GlobalHistoryState {
  byFrameId: Record<string, FrameHistoryState>;
}

export type EditorAction =
  | { type: 'SET_LOADED'; payload: boolean }
  | { type: 'ADD_FRAME'; payload: { frame: Frame; switchFrame?: boolean } }
  | { type: 'SWITCH_FRAME'; payload: string }
  | { type: 'UPDATE_FRAME'; payload: { id: string; patch: Partial<Frame> } }
  | { type: 'BATCH_UPDATE_FRAME'; payload: { patches: Record<string, Partial<Frame>> } }
  | { type: 'REMOVE_FRAME'; payload: { frameIds: string[]; nextActiveFrameId: string | null } }
  | { type: 'REORDER_FRAMES'; payload: { oldIndex: number; newIndex: number } }
  | { type: 'ADD_LAYER'; payload: { frameId: string; layers: Layer[]; index?: number } }
  | { type: 'UPDATE_LAYER'; payload: { frameId: string; layerId: string; patch: Partial<Layer> } }
  | { type: 'BATCH_UPDATE_LAYER'; payload: { frameId: string; patches: Record<string, Partial<Layer>> } }
  | { type: 'REMOVE_LAYERS'; payload: { frameId: string; layerIds: string[]; nextActiveLayerId?: string | null } }
  | { type: 'REORDER_LAYERS'; payload: { frameId: string; oldIndex: number; newIndex: number } }
  | { type: 'SET_LAYERS'; payload: { frameId: string; layers: Layer[]; movedIds?: string[] } }
  | { type: 'SET_ACTIVE_LAYER'; payload: { frameId: string; layerId: string | null } }
  | { type: 'UPDATE_CAMERA'; payload: { frameId: string; camera: CameraState } }
  | { type: 'SET_CANVAS_CLIP_BOX'; payload: { frameId: string; clipBox: LocalShape } }

  | { type: 'SET_IMAGE_ASPECT'; payload: { frameId: string; aspect: number | undefined } }
  | { type: 'SET_CANVAS_ASPECT'; payload: { frameId: string; aspect: number | undefined } }
  | { type: 'SIGNAL_COMMIT'; payload: { frameId: string } }
  | { type: 'UPDATE_PLUGIN_CONFIG'; payload: { pluginId: string; patch: Record<string, unknown> } }
  | { type: 'INIT_PLUGIN_CONFIG'; payload: { pluginId: string; initialConfig: Record<string, unknown> } }
  | { type: 'SET_VIEWPORT_DIM'; payload: { w: number; h: number } }
  | { type: 'UPDATE_UI'; payload: Partial<UIConfig> }
  | { type: 'HYDRATE'; payload: Partial<EditorState> }
  | { type: 'SHOW_CONFIRM'; payload: { title: string; message: string; type?: 'info' | 'danger' | 'warning'; variant?: 'square' | 'rect' } }
  | { type: 'HIDE_CONFIRM' }
  | { type: 'SHOW_CHOICE'; payload: { title: string; options: Array<{ id: string; label: string; description?: string; icon?: string; iconGradient?: string; primary?: boolean }>; helpText?: string; switchConfig?: { label: string; description?: string; defaultValue?: boolean } } }
  | { type: 'HIDE_CHOICE' }
  | { type: 'UPDATE_VIEW_SIZE'; payload: { w: number; h: number } }
  | { type: 'SET_INTERACTION'; payload: Partial<InteractionState> }
  | { type: 'TOGGLE_INTERACTION_SIGNAL'; payload: string }
  | { type: 'CLEAR_ALL_DATA' }
  | { type: 'SET_STORAGE_USAGE'; payload: { totalBytes: number; blobCount: number } }
  | { type: 'SET_FRAMES'; payload: NormalizedState<Frame> }
  | { type: 'SET_HISTORY'; payload: GlobalHistoryState }
  | { type: 'HISTORY_UNDO' }
  | { type: 'HISTORY_REDO' }
  | { type: 'HISTORY_RESET' }
  | { type: 'HISTORY_TRUNCATE'; payload: { frameId: string; pastLength: number } }
  | { type: 'REPLACE_FRAME'; payload: { frameId: string; frame: Frame } };

