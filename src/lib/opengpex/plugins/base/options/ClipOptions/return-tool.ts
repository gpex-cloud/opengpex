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

import type { EditorActions, EditorContextValue, InteractionState } from '@opengpex/editor/core/types';
import * as P from './protocols';

/**
 * Session-only return slots for temporary trips into clip mode (via toggleMode)
 * and Re-Canvas (via toggleReCanvas). Kept separate from `interaction.activeTool`
 * so persistence/hydration semantics stay intact while allowing atomic restore
 * back to whichever plugin armed the previous tool.
 */
export type ReturnTool = NonNullable<InteractionState['activeTool']>;

let clipReturnTool: ReturnTool | null = null;
let reCanvasReturnTool: ReturnTool | null = null;

function restoreInteractionTool(tool: ReturnTool, actions: EditorActions): void {
  const { mode, signalKey, signalValue } = tool;
  actions.setInteraction({
    interactionMode: mode,
    activeTool: tool,
    ...(signalKey && signalValue !== undefined ? { signals: { [signalKey]: signalValue } } : {}),
  });
}

export function saveClipReturnTool(tool: ReturnTool | null): void {
  clipReturnTool = tool;
}

export function clearClipReturnTool(): void {
  clipReturnTool = null;
}

export function restoreClipReturnTool(actions: EditorActions): boolean {
  const prev = clipReturnTool;
  clipReturnTool = null;
  if (prev) {
    restoreInteractionTool(prev, actions);
    return true;
  }
  return false;
}

export function saveReCanvasReturnTool(tool: ReturnTool | null): void {
  reCanvasReturnTool = tool;
}

export function clearReCanvasReturnTool(): void {
  reCanvasReturnTool = null;
}

export function restoreReCanvasReturnTool(actions: EditorActions): boolean {
  const prev = reCanvasReturnTool;
  reCanvasReturnTool = null;
  if (prev) {
    restoreInteractionTool(prev, actions);
    return true;
  }
  return false;
}

export function closeReCanvasWithRestore(ctx: {
  scoped?: EditorContextValue['scoped'];
  actions: EditorActions;
}): boolean {
  ctx.scoped?.setSignal(P.SIGNAL_RE_CANVAS, false);
  return restoreReCanvasReturnTool(ctx.actions);
}
