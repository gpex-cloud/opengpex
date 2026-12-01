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

'use client';

import type { EditorCommand, EditorContextValue } from '@opengpex/editor/core/types';
import { CraftContainerAPI } from '../../drawers/CraftContainer/protocols';
import {
  LEGACY_CRAFT_DRAWER_CONFIG_KEY,
  buildRetouchMigrationPatch,
  resolveRetouchConfig,
  type LegacyRetouchFields,
} from './panel/useRetouchPanel';
import {
  CMD_CYCLE_RETOUCH_MODE_BACKWARD,
  CMD_CYCLE_RETOUCH_MODE_FORWARD,
  RetouchOverlayAPI,
  type RetouchOverlayConfig,
} from './protocols';
import { RETOUCH_SESSION_MODES, normalizeRetouchMode } from './stroke/types';

// ─── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Cycles `retouchToolMode` by `step` (+1 forward / -1 backward) within
 * `RETOUCH_SESSION_MODES`. Guarded: only fires while CraftContainer's
 * activeCraft signal is `'retouch'`.
 */
function cycleRetouchMode(ctx: EditorContextValue, step: 1 | -1): void {
  const craft = ctx.state.interaction.signals[CraftContainerAPI.signals.activeCraft] as
    | string
    | null
    | undefined;
  if (craft !== 'retouch') return;

  const pluginConfig = ctx.state.pluginConfig;
  const ownSlice = pluginConfig?.[RetouchOverlayAPI.configKey] as RetouchOverlayConfig | undefined;
  const legacySlice = pluginConfig?.[LEGACY_CRAFT_DRAWER_CONFIG_KEY] as
    | LegacyRetouchFields
    | undefined;
  const effective = resolveRetouchConfig(ownSlice, legacySlice);

  const order = RETOUCH_SESSION_MODES;
  const current = normalizeRetouchMode(effective.retouchToolMode);
  const idx = order.indexOf(current);
  // `(idx + step + len) % len` keeps the modulo non-negative even for step = -1.
  const next = order[(idx + step + order.length) % order.length];

  const patch: Partial<RetouchOverlayConfig> = {
    ...(buildRetouchMigrationPatch(ownSlice, legacySlice) ?? {}),
    retouchToolMode: next,
  };
  ctx.actions.updatePluginConfig(RetouchOverlayAPI.configKey, patch);
  // No HUD: the panel tabs, toolbar glyph, and cursor badge already announce
  // the switch visually — a toast on every Tab press would be noise.
}

// ─── Commands ──────────────────────────────────────────────────────────────────

/**
 * cmd.cycle_retouch_mode_forward: Cycles mosaicToolMode forward through
 * RETOUCH_SESSION_MODES. Bound via local capture-phase keydown listener in
 * RetouchOverlay/hooks.ts (Tab while active).
 */
export const cycleRetouchForwardCommand: EditorCommand<void, void> = {
  id: CMD_CYCLE_RETOUCH_MODE_FORWARD,
  name: 'Next Retouch Mode',
  category: 'Drawing',
  execute: (ctx: EditorContextValue) => cycleRetouchMode(ctx, +1),
};

/**
 * cmd.cycle_retouch_mode_backward: Cycles mosaicToolMode backward through
 * RETOUCH_SESSION_MODES. Bound via local capture-phase keydown listener in
 * RetouchOverlay/hooks.ts (Shift+Tab while active).
 */
export const cycleRetouchBackwardCommand: EditorCommand<void, void> = {
  id: CMD_CYCLE_RETOUCH_MODE_BACKWARD,
  name: 'Previous Retouch Mode',
  category: 'Drawing',
  execute: (ctx: EditorContextValue) => cycleRetouchMode(ctx, -1),
};

export const RETOUCH_OVERLAY_COMMANDS: EditorCommand[] = [
  cycleRetouchForwardCommand,
  cycleRetouchBackwardCommand,
];
