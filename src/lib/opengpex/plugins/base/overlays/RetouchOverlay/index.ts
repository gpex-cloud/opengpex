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
import { EditorPlugin } from '@opengpex/editor/core/types';
import { CraftContainerAPI } from '../../drawers/CraftContainer/protocols';
import { RetouchOverlayMain } from './components';
import { MosaicIcon } from './icons';
import { RetouchPanel } from './panel';
import { createRetouchStrokeHandler } from './interactions';
import { RETOUCH_OVERLAY_COMMANDS } from './commands';
import * as P from './protocols';

/**
 * RetouchOverlay Plugin: Retouch cursor + real-time stroke overlay
 * (Heal / Clone / Mosaic / Blur / Sharpen).
 *
 * Render in STAGE_OVERLAY layer:
 * - Double-layer circular cursor with active retouch mode badge (follows mouse at 60fps)
 * - Clone source marker and aligned ghost ring (in clone mode)
 * - Real-time stroke preview canvas
 *
 * Activated when `CraftContainerAPI.signals.activeCraft === 'mosaic'`.
 * Contributes the self-sufficient `RetouchPanel` to `CraftContainerAPI.slots.panel`.
 *
 * Interaction priority:
 * - mosaic-stroke (150): Retouch stroke interaction
 */
export const plugin: EditorPlugin = {
  manifest: {
    id: P.PLUGIN_ID,
    displayName: 'Retouch Overlay',
    version: '1.0.0',
    description: 'Retouch cursor and real-time stroke preview overlay for the canvas stage.',
    category: 'overlays',
    author: P.PLUGIN_AUTHOR,
    requirements: {
      coreVersion: '>=1.0.0',
      auth: 'none',
    },
  },

  slot: 'STAGE_OVERLAY',
  component: RetouchOverlayMain,

  // Retouch preferences live in RetouchOverlay's own pluginConfig slice
  // (`opengpex.overlays.retouch_overlay`). Intentionally seeded empty so
  // first-time migration from the legacy CraftDrawer slice detects an empty
  // slice cleanly, and every user-chosen value survives persistence pruning.
  initialConfig: {},

  contributions: {
    ui: [
      {
        slot: CraftContainerAPI.slots.panel,
        component: RetouchPanel,
        group: 'craft.retouch',
        title: 'Retouch',
        icon: React.createElement(MosaicIcon, { size: 12 }),
        order: 406,
      },
    ],
  },

  interactions: [
    createRetouchStrokeHandler(), // Priority 150 - Retouch stroke interaction
  ],

  commands: RETOUCH_OVERLAY_COMMANDS,

  signals: [
    {
      id: P.SIGNAL_IS_STROKING,
      name: 'Is Retouch Stroking',
      defaultValue: false,
      scope: 'public',
    },
    {
      id: P.SIGNAL_ACTIVE_FILTER_INSTANCE,
      name: 'Active Filter Instance (jump-to-retouch)',
      defaultValue: null,
      scope: 'public',
    },
  ],
};

export default plugin;
