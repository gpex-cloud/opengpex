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

import { EditorPlugin } from "@opengpex/editor/core/types";
import { AdjustmentDrawerComponent } from "./components";
import { ADJUSTMENT_COMMANDS } from "./commands";
import { TatTool } from "./tat/TatTool";
import { ChartSpline } from "lucide-react";
import * as P from "./protocols";

/**
 * AdjustmentDrawer Plugin: Unified adjustment panel (Curves / Levels / Channel Mixer)
 *
 * Sidebar Drawer with mutually-exclusive sub-panels selected via a header
 * icon-button group — matches CraftDrawer's icon-switch pattern.
 *
 * Ordering rationale:
 * - `order: 3150` places this between CraftDrawer (3100) and the animation
 *   drawer so the sidebar reads top-to-bottom as: layers → info → craft →
 *   grading → animation, i.e. from structural (what) to pixel-level (how it
 *   looks). The old AdjustmentDrawer slot (3200) is now retired — its
 *   sliders live inside this drawer's Basic panel.

 * - `show: 'frame-required'` because adjustment is a per-layer operation
 *   and the layer store is meaningless without a document loaded (avoids
 *   flashing an empty panel on the landing page).
 * - No `autoReveal` — user should choose when to open this drawer; it does
 *   NOT gate on any interaction mode (unlike CraftDrawer's craft mode).
 */
export const plugin: EditorPlugin = {
  // --- 1. Identity ---
  manifest: {
    id: P.PLUGIN_ID,
    displayName: "Adjustments",
    // Bumped to 1.2.0 for the HSL colour-band mixer: a new 'hsl' tool +
    // `beginHslBandsEdit / updateHslBands / fastUpdateHslBands / openHsl`
    // commands + the TAT viewport overlay contribution + the shared TAT
    // signal, so semver-minor is the right tick.
    version: "1.2.0",
    description:
      "Basic adjustments, Curves, Levels, Channel Mixer and HSL bands — unified per-layer adjustment.",

    author: P.PLUGIN_AUTHOR,
    category: "drawers",
    requirements: {
      coreVersion: ">=1.0.0",
      auth: "none",
    },
  },

  // --- 2. UI Entry ---
  icon: <ChartSpline size={20} />,
  slot: "SIDE_BAR",
  show: "frame-required",
  order: 3150,

  // --- 3. Core Implementation ---
  component: AdjustmentDrawerComponent,

  // --- 4. Commands ---
  commands: Object.values(ADJUSTMENT_COMMANDS),

  // --- 5. Signals ---
  //
  // `defaultValue: DEFAULT_GRADING_TOOL` — currently `'basic'`
  // (Photoshop / Lightroom convention: entry-level users see brightness/
  // contrast/saturation first; power users can flip to Curves/Levels/Mixer).
  // We deliberately do NOT default to `null` (unlike CraftDrawer's
  // activeCraft) because the panel ALWAYS shows one sub-panel; a null value
  // would force ternary fallbacks everywhere in the UI layer. Scope is
  // `public` so ColorOptions or a future scripting bridge can drive it.
  //
  // Legacy `pluginConfig.lastTool` values written before the opening-panel
  // preference shipped are simply ignored — stale config data needs no
  // migration.

  signals: [
    {
      id: P.SIGNAL_ACTIVE_GRADING_TOOL,
      name: "Active Adjustment Tool",
      // Seeded as null; once picked, `lastGradingTool` persists in pluginConfig.
      defaultValue: null,
      scope: "public",
    },
    {
      id: P.SIGNAL_HSL_TAT,
      name: "HSL Targeted Adjustment State",
      // The panel/overlay handoff for the HSL Targeted Adjustment Tool:
      // `{ armedParam, lockedBand } | null`. Null until a row interaction or
      // a TAT press arms something; public so the viewport overlay (mounted
      // through contributions.ui below, outside the drawer component tree)
      // and the drawer panel share one state.
      defaultValue: null,
      scope: "public",
    },
    {
      id: P.SIGNAL_ACTIVE_ADJUST_MASK,
      name: "Active Adjustment Mask",
      // Cross-plugin jump target set by LayersDrawer's mask inspect button:
      // `{ layerId, maskId, nonce } | null`. Public so external surfaces can
      // ask the Curves panel to overlay a specific historical mask.
      defaultValue: null,
      scope: "public",
    },
  ],

  // --- 6. Extra UI Contributions ---
  //
  // The TAT tool mounts on the VIEWPORT_OVERLAY slot (same mechanism as
  // TabDock's settings contribution): it renders only while
  // `interactionMode === 'tat'`, which only the HSL panel's button arms.
  // `order: 500` — mid-band among viewport contributions: above passive
  // decorations that don't take pointer input, below emergency captures; the
  // tool itself portals to document.body with a top-layer z-index, so this
  // order only ranks mount order within the slot, not final stacking.
  contributions: {
    ui: [
      {
        slot: "VIEWPORT_OVERLAY",
        group: "grading",
        component: TatTool,
        order: 500,
      },
    ],
  },
};
