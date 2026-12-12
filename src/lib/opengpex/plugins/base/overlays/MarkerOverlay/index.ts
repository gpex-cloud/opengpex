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
import { Star } from 'lucide-react';
import { EditorPlugin } from '@opengpex/editor/core/types';
import { CraftContainerAPI } from '../../drawers/CraftContainer/protocols';
import { MarkerOverlayMain } from './components';
import { MarkerPanel } from './panel';
import { createMarkerMoveHandler, createMarkerDrawHandler, createMarkerResizeHandler, createMarkerRotateHandler, createMarkerDblClickActivateHandler, createMarkerSquareizeHandler } from './interactions';
import { MARKER_OVERLAY_COMMANDS } from './commands';
import { markerContributor, markerResizingScaler } from './contribution';
// Side-effect import: registers built-in markers into MARKER_REGISTRY (must run
// before the shape-contributed interactions below are collected).
import './marker';
import { MARKER_REGISTRY } from './marker/registry';
import * as P from './protocols';

/**
 * MarkerOverlay Plugin: annotation marker drawing overlay (rect, arrow, …).
 *
 * Renders in STAGE_OVERLAY. Activated when activeCraft === 'marker'.
 *
 * Interaction priority chain (marker handlers are craft+marker gated):
 * - marker-rotate (165): drag the rotation handle to freely rotate (highest)
 * - marker-squareize (166): double-click a corner handle to regularize the box to the shape's natural proportions
 * - marker-resize (160): drag a selection handle to resize the active marker
 * - marker-move (155): drag an existing marker layer to move it (wins on hit)
 * - marker-draw (145): drag empty canvas to draw a new marker layer
 */
export const plugin: EditorPlugin = {
  manifest: {
    id: P.PLUGIN_ID,
    displayName: 'Marker Overlay',
    version: '1.0.0',
    description: 'Marker drawing overlay — rect, arrow and more.',
    category: 'overlays',
    author: P.PLUGIN_AUTHOR,
    requirements: {
      coreVersion: '>=1.0.0',
      auth: 'none',
    },
  },

  slot: 'STAGE_OVERLAY',
  component: MarkerOverlayMain,

  // Marker preferences live in MarkerOverlay's own pluginConfig slice
  // (`opengpex.overlays.marker_overlay`). Intentionally seeded empty so
  // first-time migration from the legacy CraftDrawer slice detects an empty
  // slice cleanly, and every user-chosen value survives persistence pruning.
  initialConfig: {},

  // Scene-assembly exposure (`engine.vectorSource`) translates marker layers
  // into declarative SDF sources for rendering and void-probe hit-testing;
  // `layer.resizingScaler` keeps the stored px quantities in lockstep with
  // the bounding across uniform document resamples (its consumer is the layer
  // domain's resample orchestration, not the engine).
  // UI contribution (`ui`) mounts the self-sufficient MarkerPanel into the
  // CraftContainer drawer's panel slot.
  contributions: {
    engine: { vectorSource: markerContributor },
    layer: { resizingScaler: markerResizingScaler },
    ui: [
      {
        slot: CraftContainerAPI.slots.panel,
        component: MarkerPanel,
        group: 'craft.marker',
        title: 'Marker',
        icon: React.createElement(Star, { size: 12 }),
        order: 402,
      },
    ],
  },

  interactions: [
    createMarkerDblClickActivateHandler(), // Priority 175 — pan mode: double-click a marker to enter the tool
    createMarkerSquareizeHandler(), // Priority 166 — double-click a corner handle: regularize to natural proportions
    createMarkerRotateHandler(), // Priority 165 — rotate active marker (highest)
    createMarkerResizeHandler(), // Priority 160 — resize active marker
    createMarkerMoveHandler(),   // Priority 155 — move existing marker (Cmd spring key only)
    createMarkerDrawHandler(),   // Priority 145 — draw new marker
    // Shape-specific handlers (e.g. callout tail drag, 162), owned by each shape.
    ...MARKER_REGISTRY.getAll().flatMap((def) => def.interactions?.() ?? []),
  ],

  commands: MARKER_OVERLAY_COMMANDS,

  signals: [
    {
      id: P.SIGNAL_DRAWING_MARKER,
      name: 'Is Drawing Marker',
      defaultValue: false,
      scope: 'public',
    },
  ],
};
