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
 * GradientOverlay — the SHARED gradient gesture surface. A gradient is a
 * coverage semantic on its carrier entries (adjustment-mask entries, filter
 * instances); it is not a mask-family member and never clips alpha. This
 * plugin owns the consumer-agnostic gesture machinery — the canvas
 * InteractionHandler (draw + handle re-edit), the ticker-driven SVG overlay,
 * and the arm signal — while every consumer (AdjustmentDrawer / FiltersDrawer
 * arm buttons, LayersDrawer mask rows) arms it with its OWN commit command
 * carried in the payload. No adjustment/filter vocabulary crosses this
 * boundary.
 */

import { EditorPlugin } from '@opengpex/editor/core/types';
import { createGradientToolHandler } from './interactions';
import { GradientTool } from './components';
import * as P from './protocols';

export const plugin: EditorPlugin = {
  manifest: {
    id: P.PLUGIN_ID,
    displayName: 'Gradient Overlay',
    version: '1.0.0',
    description: 'Shared gradient draw/re-edit canvas gesture for coverage semantics on carrier entries.',
    category: 'overlays',
    author: P.PLUGIN_AUTHOR,
    requirements: {
      coreVersion: '>=1.0.0',
      auth: 'none',
    },
  },

  initialConfig: {},

  // The overlay surface: the VIEWPORT_OVERLAY slot (same seat family as the
  // drawer-hosted tools), rendered only while the arm signal carries a
  // payload — the component itself returns null when disarmed.
  slot: 'VIEWPORT_OVERLAY',
  component: GradientTool,
  order: 501,

  // The canvas gesture: armed through the `gradientDraw` signal by any
  // consumer; Esc rides the dispatcher's cancelAll.
  interactions: [createGradientToolHandler()],

  signals: [
    {
      id: P.SIGNAL_GRADIENT_DRAW,
      name: 'Gradient Draw State',
      // `{ GradientDrawState } | null` (null = disarmed). Public so consumer
      // drawers and mask rows can arm the gesture cross-plugin.
      defaultValue: null,
      scope: 'public',
    },
  ],
};

export default plugin;
