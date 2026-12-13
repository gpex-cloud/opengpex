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

export const PLUGIN_ID = 'drawers.layers';
export const PLUGIN_AUTHOR = 'opengpex';

/* Command IDs */
export const CMD_REMOVE = 'cmd.remove';
export const CMD_REORDER = 'cmd.reorder';
export const CMD_VISIBILITY = 'cmd.visibility';
export const CMD_LOCK = 'cmd.lock';
export const CMD_RENAME = 'cmd.rename';
export const CMD_ADD_BLANK_LAYER = 'cmd.add_blank_layer';
export const CMD_DUPLICATE_LAYER = 'cmd.duplicate_layer';
export const CMD_SYNC_TO_OVERLAY = 'cmd.sync.overlay';
export const CMD_MASK_SYNC_TO_OVERLAY = 'cmd.sync.mask';
export const CMD_SET_BLEND_MODE = 'cmd.set_blend_mode';
export const CMD_SET_LAYER_OPACITY = 'cmd.set_layer_opacity';
export const CMD_SET_LAYER_FILL = 'cmd.set_layer_fill';

// Layer Group commands
export const CMD_CREATE_GROUP = 'cmd.create_group';
export const CMD_UNGROUP_LAYERS = 'cmd.ungroup_layers';
export const CMD_TOGGLE_GROUP_COLLAPSE = 'cmd.toggle_group_collapse';
export const CMD_MOVE_TO_GROUP = 'cmd.move_to_group';
export const CMD_MOVE_OUT_OF_GROUP = 'cmd.move_out_of_group';

/**
 * Numeric shortcut (1-0) to quickly set active layer opacity in 10% increments.
 * 1=10%, 2=20%, ..., 9=90%, 0=100%. Matches Photoshop's number-key behaviour.
 * Only fires when not in clip mode (clip mode may use numbers for tool switching).
 */
export const CMD_OPACITY_SHORTCUT = 'cmd.opacity_shortcut';

// ─── Mask Edit Signal ──────────────────────────────────────────────────────────

/** Signal key for mask editing target (stored in interaction.signals) */
export const MASK_EDITING_KEY = `${PLUGIN_AUTHOR}.${PLUGIN_ID}.signal.mask_editing`;

/** Signal key for mask focus highlight overlay toggle */
export const MASK_FOCUS_KEY = `${PLUGIN_AUTHOR}.${PLUGIN_ID}.signal.mask_focus`;

/** Signal key for showing sub-layers collapse/expand button */
export const SHOW_SUB_LAYERS_KEY = 'signal.show_sub_layers';


/**
 * MaskEditingSignal: Indicates which bitmap mask is currently being edited.
 * null = no mask is being edited.
 */
export type MaskEditingSignal = {
  layerId: string;
  maskId: string;
} | null;

/**
 * MaskFocusSignal: Whether to highlight/isolate the mask currently being edited.
 */
export type MaskFocusSignal = boolean;

/**
 * LayerDrawerAPI: Cross-plugin typed facade for external consumers.
 */
/** Detail payload for `LayersDrawerAPI.events.layerRowSelected`. */
export interface LayerRowSelectedDetail {
  frameId: string;
  layerId: string;
}

export const LayersDrawerAPI = {
  signals: {
    maskEditing: MASK_EDITING_KEY,
    maskFocus: MASK_FOCUS_KEY,
    showSubLayers: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${SHOW_SUB_LAYERS_KEY}` as const,
  },
  events: {
    /** Dispatched on `window` when the user clicks a layer row (including an already-active row). */
    layerRowSelected: 'editor:layer-row-selected',
  },
  commands: {
    /** Remove a layer (undoable; group removal takes its children with it) */
    remove: {
      uid: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_REMOVE}`,
    } as { uid: string; _payload: { frameId?: string; layerId?: string } },
  },
} as const;

// ─── Drawer Settings Config ────────────────────────────────────────────────────

/**
 * User-configurable drawer preferences, persisted through the plugin self
 * config (keyed by the plugin uid). Fields stay optional: an absent field
 * falls back to its documented default, so persisted configs from before a
 * field existed keep loading without migration.
 */
export interface LayersDrawerConfig {
  /**
   * Maximum number of layer rows visible in the layers list before it
   * scrolls. A row is 32px tall with a 2px gap, so the list's max height is
   * `visibleRowLimit * ROW_PX - ROW_GAP_PX`.
   */
  visibleRowLimit?: number;
}

/** Default visible-row limit for the layers list. */
export const DEFAULT_VISIBLE_ROW_LIMIT = 20;

/** Discrete row-limit options surfaced in the settings panel. */
export const VISIBLE_ROW_LIMIT_OPTIONS = [10, 15, 20, 25] as const;

/** Fixed metrics of one layer row in the list (32px row + 2px gap). */
export const ROW_PX = 32;
export const ROW_GAP_PX = 2;
