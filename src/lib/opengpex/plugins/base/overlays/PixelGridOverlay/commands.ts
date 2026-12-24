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

import { EditorContextValue, EditorCommand } from '@opengpex/editor/core/types';
import * as P from './protocols';

/**
 * PIXEL_GRID_COMMANDS: Declarative command configurations (Single Source of Truth).
 */
export const PIXEL_GRID_COMMANDS = {
  toggleGrid: {
    id: P.CMD_TOGGLE,
    name: 'Toggle Pixel Grid',
    category: 'View',
    execute: (ctx: EditorContextValue) => {
      const { selfConfig, setSelfConfig } = ctx.scoped || {};
      const current = (selfConfig as P.PixelGridConfig)?.enabled ?? true;
      setSelfConfig?.({ enabled: !current });
    },
    // Alt/Opt+' (2026-12, was Cmd+') — joins the Alt register alongside
    // Alt+; (smart guides) and Alt+H (layer outlines). Alt+' is unassigned
    // (house Alt-chords: Alt+[ / Alt+] brush dials, Alt+Backspace fill,
    // Alt+arrows TabDock) and macOS's Option character remap ("'" → "æ") is
    // covered by the dispatcher's e.code fallback ("Quote" is in
    // KEY_TO_CODE). Scope stays macOS-only, matching the previous
    // meta-only registration.
    shortcut: { key: '\'', alt: true }
  } as EditorCommand<void, void>,

  toggleHardEdge: {
    id: P.CMD_HARD_EDGE_TOGGLE,
    name: 'Toggle Pixel-Perfect Selection (Anti-alias)',
    execute: (ctx: EditorContextValue) => {
      const { selfConfig, setSelfConfig } = ctx.scoped || {};
      const current = (selfConfig as P.PixelGridConfig)?.hardEdge ?? false;
      setSelfConfig?.({ hardEdge: !current });
    }
  } as EditorCommand<void, void>
};
