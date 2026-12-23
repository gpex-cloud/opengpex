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
 * ComfyBridgeDrawer Commands — Command Registry Shell
 *
 * CMD_RUN: Execute imported custom workflow — upload image (if img2img) → inject params → submit prompt → wait → download result → land per target (layer / branch / frame).
 * CMD_TEST_CONNECTION: Tests ComfyUI connectivity via /system_stats.
 *
 * This file intentionally keeps the literal `key: { ... } as EditorCommand<...>`
 * declaration shape: `scripts/gen-plugin-types.mjs` parses THIS file (never
 * `commands/index.ts`) to extract command ids, the payload/return generics and
 * the type-import map used to emit `commands.d.ts`. Keeping the registry here
 * means `pnpm gen-plugin-types` keeps working for this drawer.
 *
 * The implementation lives in the `commands/` directory:
 * - `commands/index.ts`     — module state (ComfyClient singleton, execution
 *   state store, cancel flag) + the run / test-connection / open-settings
 *   orchestrators.
 * - `commands/inputs.ts` — input image + selection mask production.
 * - `commands/runner.ts` — param injection, prompt submit, completion wait,
 *   bounded history polling, output collection.
 * - `commands/landing.ts`   — per-target result landing + success HUD.
 */

import { EditorCommand } from '@opengpex/editor/core/types';
import {
  runComfyBridgeWorkflow,
  testComfyBridgeConnection,
  openComfyBridgeSettings,
} from './commands/index';
import { RunTarget } from './protocols';
import * as P from './protocols';

export const COMFY_BRIDGE_COMMANDS = {
  run: {
    id: P.CMD_RUN,
    name: 'Run ComfyUI Workflow',
    // Payload is the landing target itself: the Generate split button passes
    // the target it currently displays so what the user clicks is exactly
    // what runs. Omitted (command palette / shortcut dispatch) → falls back
    // to the config memory, then to the 'layer' house default.
    execute: runComfyBridgeWorkflow,
  } as EditorCommand<RunTarget | undefined, Promise<{ success: boolean; promptId?: string; durationMs?: number; error?: string }>>,

  testConnection: {
    id: P.CMD_TEST_CONNECTION,
    name: 'Test ComfyUI Connection',
    execute: testComfyBridgeConnection,
  } as EditorCommand<void, Promise<{ success: boolean; stats?: unknown; error?: string }>>,

  openSettings: {
    id: P.CMD_OPEN_SETTINGS,
    name: 'Open ComfyUI Settings',
    execute: openComfyBridgeSettings,
  } as EditorCommand<void, void>,
};

// Execution-state bridge consumed by hooks.ts — kept on this module's export
// surface so the public API of './commands' is unchanged by the refactor.
export { subscribeExecState, getExecStateSnapshot, cancelExecution } from './commands/index';
