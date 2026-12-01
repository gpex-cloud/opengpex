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

export const PLUGIN_AUTHOR = 'opengpex';
export const PLUGIN_ID = 'drawers.craftcontainer';
export const SIGNAL_ACTIVE_CRAFT = 'signal.active_craft';

// ─── Tool & Lifecycle Command IDs ──────────────────────────────────────────────

export const CMD_SET_CRAFT = 'cmd.set_craft';
export const CMD_SET_CRAFT_TEXT = 'cmd.set_craft_text';
export const CMD_SET_CRAFT_BRUSH = 'cmd.set_craft_brush';
export const CMD_SET_CRAFT_ERASER = 'cmd.set_craft_eraser';
export const CMD_SET_CRAFT_MARKER = 'cmd.set_craft_marker';
export const CMD_SET_CRAFT_RETOUCH = 'cmd.set_craft_retouch';
export const CMD_SET_CRAFT_PEN = 'cmd.set_craft_pen';
export const CMD_DEACTIVATE_CRAFT = 'cmd.deactivate_craft';

// ─── Cross-Tool Command IDs ────────────────────────────────────────────────────

export const CMD_BRUSH_SIZE_UP = 'cmd.brush_size_up';
export const CMD_BRUSH_SIZE_DOWN = 'cmd.brush_size_down';
export const CMD_BRUSH_OPACITY_UP = 'cmd.brush_opacity_up';
export const CMD_BRUSH_OPACITY_DOWN = 'cmd.brush_opacity_down';
export const CMD_BRUSH_HARDNESS_UP = 'cmd.brush_hardness_up';
export const CMD_BRUSH_HARDNESS_DOWN = 'cmd.brush_hardness_down';

// ─── Types ─────────────────────────────────────────────────────────────────────

export type CraftType =
  | 'text'
  | 'brush'
  | 'eraser'
  | 'restore'
  | 'retouch'
  | 'marker'
  | 'pen';
export type ActiveCraft = CraftType | null;

/**
 * CraftContainer Plugin Protocols
 *
 * Public contract for the craft-tool container drawer. Tool plugins mount
 * self-sufficient, prop-less panel components into `CraftContainerAPI.slots.panel`
 * via standard `contributions.ui` entries (using `group`, `title`, `icon`,
 * `order`, and `component`) with no bespoke contribution wrapper types.
 */
export const CraftContainerAPI = {
  /** Plugin manifest identifier for the craft container drawer. */
  pluginId: PLUGIN_ID,
  /** pluginConfig storage key for container-level state. */
  configKey: `${PLUGIN_AUTHOR}.${PLUGIN_ID}` as const,
  /** Read-only legacy CraftDrawer pluginConfig key consulted for one-time migration. */
  legacyConfigKey: 'opengpex.drawers.craft_tools' as const,
  signals: {
    /**
     * Public active-craft signal owned by CraftContainer.
     * All craft tools (`'text'`, `'marker'`, `'pen'`, `'brush'`, `'eraser'`,
     * `'restore'`, and `'mosaic'`) read/write this signal.
     */
    activeCraft: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${SIGNAL_ACTIVE_CRAFT}` as const,
  },
  slots: {
    /**
     * UI slot where tool plugins mount their craft panel via `contributions.ui`.
     * Panels receive no props and read their own scoped config and public signals.
     */
    panel: 'slot.craftcontainer.panel',
  },
  events: {
    /** Dispatched when the user triggers "Reset to defaults" in the header SplitButton. */
    resetPanel: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.reset_panel` as const,
  },
  commands: {
    /** Generic craft tool activation/toggle command. */
    setCraft: { uid: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_SET_CRAFT}` } as {
      uid: string;
      _payload: { craft: CraftType };
    },
    /** Deactivate current craft tool. */
    deactivate: {
      uid: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_DEACTIVATE_CRAFT}`,
    } as { uid: string; _payload: void },
    /** Activate the text tool. */
    activateText: {
      uid: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_SET_CRAFT_TEXT}`,
    } as { uid: string; _payload: void },
    /** Activate the marker tool. */
    activateMarker: {
      uid: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_SET_CRAFT_MARKER}`,
    } as { uid: string; _payload: void },
    /** Activate the pen tool. */
    activatePen: {
      uid: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_SET_CRAFT_PEN}`,
    } as { uid: string; _payload: void },
    /** Activate the brush tool. */
    activateBrush: {
      uid: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_SET_CRAFT_BRUSH}`,
    } as { uid: string; _payload: void },
    /** Activate the eraser tool. */
    activateEraser: {
      uid: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_SET_CRAFT_ERASER}`,
    } as { uid: string; _payload: void },
    /** Activate the retouch tool. */
    activateRetouch: {
      uid: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_SET_CRAFT_RETOUCH}`,
    } as { uid: string; _payload: void },
  },
  /** Cross-tool keyboard shortcut command UIDs owned by CraftContainer. */
  cmd: {
    brushSizeUp: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_BRUSH_SIZE_UP}` as const,
    brushSizeDown: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_BRUSH_SIZE_DOWN}` as const,
    brushOpacityUp: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_BRUSH_OPACITY_UP}` as const,
    brushOpacityDown: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_BRUSH_OPACITY_DOWN}` as const,
    brushHardnessUp: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_BRUSH_HARDNESS_UP}` as const,
    brushHardnessDown: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_BRUSH_HARDNESS_DOWN}` as const,
  },
} as const;

// ─── Auto-Grouping Facility (craft-family hub service) ────────────────────────

export {
  resolveAutoGroupPlacement,
  isAutoGroupMember,
  type AutoGroupPlacement,
  type AutoGroupKind,
} from './utils/autoGroup';
