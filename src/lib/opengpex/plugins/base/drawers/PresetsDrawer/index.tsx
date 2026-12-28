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
import { PresetsDrawerComponent } from "./components";
import { LookLibraryIcon } from "./icon";
import { PRESETS_COMMANDS } from "./commands";
import * as P from "./protocols";

/**
 * PresetsDrawer Plugin: the ONE preset library of the editor.
 *
 * Built-in grade looks, cross-domain Looks (grade + whole-image filter
 * chain in one entry), and the user's saved customs live in one drawer,
 * next to the three tools they grade (Adjustment / Filters / LayerEffects)
 * in the Tune drawer group. The grade KERNEL stays the shared single source
 * in `PresetsDrawer/presets/` (schema / extraction / strength /
 * file IO); this drawer owns the consumer side — the cards, the apply
 * command (atomic single-step: one click = one undo step regardless of how
 * many filter entries a look carries), the save/export/import entry, and
 * the custom list (ownership-migrated one-shot from the legacy
 * AdjustmentDrawer config on first open).
 *
 * Ordering rationale: `order: 3100` puts it FIRST in the Tune group — the
 * "pick a look, then fine-tune" working line reads presets → adjustments →
 * filters → effects.
 *
 * - `show: 'frame-required'`: presets act on layers; the panel is
 *   meaningless without a document loaded.
 * - No `autoReveal`: the user opens it. `pnpm sync-plugins` picks the
 *   plugin up (the Tune group folds it into its member row).
 */
export const plugin: EditorPlugin = {
  // --- 1. Identity ---
  manifest: {
    id: P.PLUGIN_ID,
    displayName: "Presets",
    version: "0.1.0",
    description: "The preset look library: built-in grade looks, cross-domain Looks, and saved customs.",
    category: "drawers",
    author: P.PLUGIN_AUTHOR,
    requirements: {
      coreVersion: ">=1.0.0",
      auth: "none",
    },
  },

  // --- 2. UI Entry ---
  icon: <LookLibraryIcon size={20} />,
  slot: groupSlotOf('tune'),
  show: "frame-required",
  order: 3100,

  // --- 3. Core Implementation ---
  component: PresetsDrawerComponent,

  // --- 4. Commands (checkpoint + apply/update/reset trio) ---
  commands: Object.values(PRESETS_COMMANDS),

  // --- 5. Signals ---
  //
  // None: the drawer's panel state (active tab, tier) is session-local
  // component state — no external surface needs to drive it.
  signals: [],
};
