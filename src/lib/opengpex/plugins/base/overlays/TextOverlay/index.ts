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

import React from 'react';
import { Type } from 'lucide-react';
import { EditorPlugin } from '@opengpex/editor/core/types';
import { CraftContainerAPI } from '../../drawers/CraftContainer/protocols';
import { TextOverlayMain } from './components';
import { TextPanel } from './panel';
import { createTextMoveHandler, createTextResizeHandler, createTextRotateHandler, createTextPlaceHandler, createTextDblClickEditHandler } from './interactions';
import { TEXT_OVERLAY_COMMANDS } from './commands';
import * as P from './protocols';

/**
 * TextOverlay Plugin: Text inline editing DOM overlay
 *
 * Render text editor (contenteditable) in STAGE_OVERLAY layer.
 * Activated when activeCraft === 'text', providing click/drag-to-place + inline
 * editing capabilities with two-stage click arbitration (click empty canvas
 * while editing commits the session; the next click creates).
 *
 * Interaction priority chain:
 * - text-move (170): Cmd/Ctrl + drag to move text layer (independent undoable transaction)
 * - text-rotate (165): pre-edit drag of the LayerOverlay rotation handle
 * - text-resize (160): pre-edit drag of the LayerOverlay resize handles
 * - text-place (150): two-stage arbitration + click/drag-to-place
 */
export const plugin: EditorPlugin = {
  manifest: {
    id: P.PLUGIN_ID,
    displayName: 'Text Overlay',
    version: '1.0.0',
    description: 'Inline text editing overlay for the canvas stage.',
    category: 'overlays',
    author: P.PLUGIN_AUTHOR,
    requirements: {
      coreVersion: '>=1.0.0',
      auth: 'none',
    },
  },

  slot: 'STAGE_OVERLAY',
  component: TextOverlayMain,

  // Text preferences live in TextOverlay's own pluginConfig slice
  // (`opengpex.overlays.text_overlay`). Intentionally seeded empty so
  // first-time migration from the legacy CraftDrawer slice detects an empty
  // slice cleanly, and every user-chosen value survives persistence pruning.
  initialConfig: {},

  interactions: [
    createTextMoveHandler(),        // Priority 170 - Cmd+drag to move (highest)
    createTextRotateHandler(),      // Priority 165 - drag rotation handle
    createTextResizeHandler(),      // Priority 160 - pre-edit resize handles
    createTextPlaceHandler(),       // Priority 150 - place/wake up (craft mode)
    createTextDblClickEditHandler() // Priority 140 - double-click to edit (pan mode)
  ],

  commands: TEXT_OVERLAY_COMMANDS,

  contributions: {
    ui: [
      {
        slot: CraftContainerAPI.slots.panel,
        component: TextPanel,
        group: 'craft.text',
        title: 'Text',
        icon: React.createElement(Type, { size: 12 }),
        order: 401,
      },
    ],
  },

  signals: [
    {
      id: P.SIGNAL_EDITING_TEXT_LAYER_ID,
      name: 'Editing Text Layer ID',
      defaultValue: null,
      scope: 'public',
    },
  ],
};

export default plugin;
