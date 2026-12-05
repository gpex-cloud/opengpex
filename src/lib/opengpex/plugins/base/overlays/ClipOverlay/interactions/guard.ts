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

import { InteractionEvent } from '@opengpex/editor/core/types';
import { readPeelSession } from '../peel/session';
import { PeelAPI, type ClipOverlayConfig, ClipOverlayAPI } from '../protocols';
import {
  ClipOptionsAPI,
  CLIP_TOOL_STRATEGIES,
  ClipTool,
  ClipToolStrategy,
} from '../../../options/ClipOptions/protocols';

/**
 * makeClipToolGuard — Strategy-driven handler dispatch helper.
 *
 * Returns `true` exactly when the editor is in clip mode AND the active
 * clipTool's `handlerKind` matches `targetKind`. Each handler uses one such
 * guard at the head of its `test()` so that:
 *   1. all "is this my pointer event?" branching consults the same Strategy
 *      table (Single Source of Truth in `protocols.ts`);
 *   2. adding a new clip tool requires zero changes here — only adding a row
 *      to `CLIP_TOOL_STRATEGIES` plus (optionally) a new handler factory.
 */
export function makeClipToolGuard(targetKind: ClipToolStrategy['handlerKind']) {
  return (e: InteractionEvent): boolean => {
    // ─── Mode admission ────────────────────────────────────────────────
    // Re-Canvas operates as a *fully orthogonal* modal on top of pan
    // (2026-06-23 rework). When it's active the user expects the canvas
    // rect to be draggable & resizable just like in clip mode, so we must
    // admit pointer events even though `interactionMode === 'pan'`. But
    // *only* for the `clipbox` handlerKind — lasso / wand are strictly
    // clip-mode concerns (Re-Canvas is rectangular-only by definition).
    const inClip = e.state.interaction.interactionMode === 'clip';
    const inReCanvas = !!e.state.getStateSignal(ClipOptionsAPI.signals.reCanvas);
    if (!inClip && !(inReCanvas && targetKind === 'clipbox')) return false;

    // ─── Tool admission ────────────────────────────────────────────────
    // During Re-Canvas, regardless of the user's *previously selected*
    // clip tool (could be lasso / wand), we want the rect
    // clipbox handler to dispatch — so synthesize `'rect'` as the active
    // tool here. This mirrors the synthesis done in `ClipOverlay/hooks.ts`
    // for the rendering side.
    const rawTool = (e.activeFrame?.latestClipTool as ClipTool) || 'rect';
    const effectiveTool: ClipTool = inReCanvas ? 'rect' : rawTool;
    return CLIP_TOOL_STRATEGIES[effectiveTool].handlerKind === targetKind;
  };
}

/**
 * commitPeelOnFreshDraw — call at the head of a selection tool's onStart
 * (or the head of a click-to-compute tool's execute). A FRESH selection
 * draw started while a peel session is undecided is an IMPLICIT COMMIT
 * (user ruling 2026-12-06, superseding the 2026-11-04 implicit-cancel):
 * the settle bakes the fragment into a regular layer asynchronously, and
 * the WHOLE gesture is consumed — the tool must not draw a replacement
 * selection, must not clear the slot, must produce no other effect until
 * the settle lands.
 *
 * Returns `true` exactly when the press was consumed by an implicit
 * commit. The caller MUST latch that result and stay inert for the rest
 * of the gesture: skip its streaming writes, its end-of-gesture
 * combines/clears, and any click-to-compute work. A fresh draw in clip
 * mode starts OUTSIDE the selection by construction (presses inside are
 * claimed by the move/transform handlers), and the boolean-modifier
 * drags (Shift/Alt add/subtract, Cmd peel family) keep their own flows —
 * only a plain draw commits.
 */
export function commitPeelOnFreshDraw(e: InteractionEvent): boolean {
  const session = readPeelSession(e.activeFrame);
  const target = e.nativeEvent.target as HTMLElement | null;
  const scopeHit = !!target?.closest('[data-clip-selection-gizmo]');
  if (!session || session.status !== 'peeled') return false;
  if (e.keys.shift || e.keys.alt || e.keys.meta) return false;
  // A press on the session's own gizmo (handles, rotation dot, move
  // surface) belongs to the session transform handler — and the gizmo
  // handles of a rotated fragment float OUTSIDE the selection polygon, so
  // the press would otherwise read as a "fresh draw outside" and commit
  // the session the user was trying to transform.
  if (scopeHit) return false;
  // Implicit commit: the settle takes its own in-flight lock
  // synchronously inside this dispatch, so any concurrently arriving
  // settle (a second outside press, Esc, the canvas-switch guard) is
  // VOID, never queued — the session commits exactly once.
  void e.actions.executeCommand(PeelAPI.commands.settleExchange.uid, {
    mode: 'commit',
    // Selection lifecycle rides the settle (same rule as the move/click
    // arm): the peel exit reads the preference directly.
    clearSelection: ((e.state.pluginConfig as Record<string, Partial<ClipOverlayConfig>> | undefined)?.[ClipOverlayAPI.configKey]?.keepClipBoxAfter !== true),
  });
  return true;
}
