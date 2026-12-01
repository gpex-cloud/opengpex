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

import { PencilRuler } from "lucide-react";
import type { EditorPlugin } from "@opengpex/editor/core/types";
import { ColorOptionsAPI } from "../../options/ColorOptions/protocols";
import { CRAFT_CONTAINER_COMMANDS } from "./commands";
import {
  CraftContainerComponent,
  CraftContainerTriggerButtons,
} from "./components";
import {
  CraftContainerAPI,
  PLUGIN_AUTHOR,
  SIGNAL_ACTIVE_CRAFT,
} from "./protocols";

/**
 * CraftContainer Plugin: Container drawer hosting tool-contributed craft panels.
 *
 * Sidebar drawer placed directly adjacent to CraftDrawer (`order: 3101`) so
 * tools can migrate into it incrementally without disrupting unmigrated tools.
 * Owns `SIGNAL_ACTIVE_CRAFT_2` (`CraftContainerAPI.signals.activeCraft`) for
 * migrated tools (`'text'`, `'marker'`, `'pen'`, `'brush'`, `'eraser'`,
 * `'restore'`, and `'mosaic'`) and auto-reveals when any hosted tool is armed.
 */
export const plugin: EditorPlugin = {
  // --- 1. Identity ---
  manifest: {
    id: CraftContainerAPI.pluginId,
    displayName: "Craft Tools",
    version: "1.0.0",
    description: "Container drawer for tool-contributed craft panels.",
    author: PLUGIN_AUTHOR,
    category: "drawers",
    requirements: {
      coreVersion: ">=1.0.0",
      auth: "none",
    },
  },

  // --- 2. UI Entry ---
  icon: <PencilRuler size={20} />,
  slot: "SIDE_BAR",
  show: "frame-required",
  order: 3100,

  // --- 3. Core Implementation ---
  component: CraftContainerComponent,

  // --- 4. Commands ---
  commands: Object.values(CRAFT_CONTAINER_COMMANDS),

  // --- 5. Signals ---
  signals: [
    {
      id: SIGNAL_ACTIVE_CRAFT,
      name: "Currently Active Container Craft Tool",
      defaultValue: null,
      scope: "public",
    },
  ],

  // --- 5. Contributions ---
  contributions: {
    ui: [
      {
        slot: ColorOptionsAPI.slots.craft2,
        component: CraftContainerTriggerButtons,
        order: 100,
      },
    ],
  },

  // --- 6. Auto-Reveal ---
  autoReveal: {
    // Expand whenever any CraftContainer-hosted tool is armed.
    when: (state) =>
      state.interaction.signals[CraftContainerAPI.signals.activeCraft] != null,
    collapseWhenFalse: "restore",
    priority: 200,
  },

  // --- 6. Bidirectional Linkage ---
  // Forward: activeCraft2 set to non-null -> auto-set interactionMode='craft'
  // Reverse: interactionMode leaves 'craft' -> auto-clear activeCraft2
  onAction: (action, state, actions) => {
    if (action.type === "SET_INTERACTION") {
      const payload = action.payload as {
        interactionMode?: string;
        signals?: Record<string, unknown>;
      };
      const craftKey = CraftContainerAPI.signals.activeCraft;

      if (payload.interactionMode && payload.interactionMode !== "craft") {
        if (state.interaction.signals[craftKey] != null) {
          actions.setStateSignal(craftKey, null);
        }
      }

      if (payload.signals && craftKey in payload.signals) {
        const newCraft = payload.signals[craftKey];
        if (
          newCraft != null &&
          state.interaction.interactionMode !== "craft" &&
          !payload.interactionMode
        ) {
          actions.setInteraction({ interactionMode: "craft" });
        }
      }
    }
  },
};
