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
import { groupSlotOf } from "@opengpex/editor/core/helpers/drawer";
import { FiltersDrawerComponent } from "./components";
import { FiltersPrismIcon } from "./icon";
import { FILTER_COMMANDS } from "./commands";
import * as P from "./protocols";

/**
 * FiltersDrawer Plugin: the pixel-filter chain's own drawer.
 *
 * One dial block per `FilterCategory`, grouped into five thematic sections
 * (the panel-owned `FILTER_GROUPS` table). The header button row shows ONE
 * group at a time (the AdjustmentDrawer tool-row switcher, mirrored), and
 * every block is bound to that category's OWN maskless whole-image instance
 * on `Layer.filters` — birth on the first dial move, identity sweep on the
 * drag back to zero, one Undo step per gesture. The panel left the
 * AdjustmentDrawer (atmosphere-filters design §7-5 milestone: "adjustments =
 * grading, filters drawer = filters"; the two drawers share zero machinery
 * except the neutral gesture hook and preview policy in `widgets/hooks` /
 * `core/helpers`).
 *
 * Lifecycle operations (enable toggle / delete / reorder) stay in the
 * LayersDrawer's filter rows — the chain's derived management surface; this
 * drawer dials values and resets, nothing else.
 *
 * Ordering rationale: `order: 3155` places it between AdjustmentDrawer
 * (3150) and LayerEffectsDrawer (3160), so the sidebar reads layers → info →
 * craft → grading → filters → effects → animation — content-affecting
 * drawers grouped together.
 *
 * - `show: 'frame-required'`: filters edit per-layer state; the panel is
 *   meaningless without a document loaded.
 * - No `autoReveal`: the user opens it. `pnpm sync-plugins` picks the
 *   plugin up (DrawerBar renders every SIDE_BAR plugin from the registry).
 */
export const plugin: EditorPlugin = {
  // --- 1. Identity ---
  manifest: {
    id: P.PLUGIN_ID,
    displayName: "Filters",
    version: "0.1.0",
    description: "Per-layer non-destructive pixel filters (blur / sharpen / mosaic / noise / vignette / motion blur).",
    category: "drawers",
    author: P.PLUGIN_AUTHOR,
    requirements: {
      coreVersion: ">=1.0.0",
      auth: "none",
    },
  },

  // --- 2. UI Entry ---
  icon: <FiltersPrismIcon size={20} />,
  slot: groupSlotOf('tune'),
  show: "frame-required",
  order: 3155,

  // --- 3. Core Implementation ---
  component: FiltersDrawerComponent,

  // --- 4. Commands (group switch + gesture trio + undoable reset) ---
  commands: Object.values(FILTER_COMMANDS),

  // --- 5. Signals ---
  //
  // Seeded as null; once picked, `lastFilterGroup` persists in pluginConfig
  // (the AdjustmentDrawer `activeGradingTool` precedent: the panel ALWAYS
  // shows one group, but the null seed lets the resolve chain
  // signal → config → default pick the opening group instead of pinning it
  // here). Scope is `public` so a future surface can drive the visible
  // filter group the same way it drives the grading tool.
  signals: [
    {
      id: P.SIGNAL_ACTIVE_FILTER_GROUP,
      name: "Active Filter Group",
      defaultValue: null,
      scope: "public",
    },
  ],
};
