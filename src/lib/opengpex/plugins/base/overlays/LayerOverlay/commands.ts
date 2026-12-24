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
 * LAYER_OVERLAY_COMMANDS: Declarative command configurations (Single Source of Truth).
 */
export const LAYER_OVERLAY_COMMANDS = {
  toggleAlways: {
    id: P.CMD_TOGGLE,
    name: 'Toggle Layer Outlines',
    category: 'View',
    execute: (ctx: EditorContextValue) => {
      const { selfConfig, setSelfConfig } = ctx.scoped || {};
      const current = (selfConfig as P.LayerOverlayConfig)?.showAlways ?? false;
      setSelfConfig?.({ showAlways: !current });
    },
    // Alt/Cmd+H → Alt/Cmd+H swap (2026-12): this chord moved OFF
    // Cmd+Shift+H to free it for the HSL mixer panel, joining the grading
    // family (Cmd+U/L/M/B, Cmd+Shift+X). Alt+H was unassigned and follows
    // the house Alt-chord precedent (Alt+[ / Alt+] brush dials). Scope stays
    // macOS-only, matching the previous meta-only registration.
    shortcut: { key: 'h', alt: true }
  } as EditorCommand<void, void>
};
