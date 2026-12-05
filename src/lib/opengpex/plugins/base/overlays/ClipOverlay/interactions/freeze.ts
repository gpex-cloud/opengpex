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

import { InteractionEvent, InteractionHandler } from '@opengpex/editor/core/types';
import { getClipBox } from '@opengpex/editor/core/helpers/selection';
import { readPeelSession } from '../peel/session';
import { isPeelSettleInFlight } from '../peel/controller';
import { ClipOptionsAPI } from '../../../options/ClipOptions/protocols';
import { hitTestSelectionInterior } from './hitTest';

/**
 * Whether a peel commit is baking right now: the session record says
 * 'committing' AND the settle lock is held. The status alone is not enough —
 * a mid-commit value can outlive a page refresh as residue, and freezing the
 * stage on residue would lock the canvas with nothing in flight to release it.
 */
export function isPeelCommitBaking(frame: InteractionEvent['activeFrame'] | null | undefined): boolean {
  return isPeelSettleInFlight() && readPeelSession(frame)?.status === 'committing';
}

/**
 * Whether this press is a PLAIN fresh selection draw, allowed to ride
 * through the bake window (A2-parallel ruling 2026-12-06). Every condition
 * mirrors a real hazard, and ALL of them must hold:
 *
 *   - clip mode — selection drawing only exists there; in pan (and during
 *     Re-Canvas, which is rectangular-only with its own handler) the stage
 *     stays fully frozen.
 *   - plain keys — Shift/Alt boolean drags fold into the CURRENT slot,
 *     which the bake is about to rewrite; Cmd routes to the peel family.
 *     Modifier flows keep their own gates and stay frozen.
 *   - off the session gizmo — the transform handlers keep their gates;
 *     the floating handles of a rotated fragment sit OUTSIDE the selection
 *     polygon, so the target check (not the geometry test below) is what
 *     keeps them frozen.
 *   - OUTSIDE the selection interior — the same construction every fresh
 *     draw relies on: presses inside belong to the move/transform
 *     handlers and stay frozen for the length of the bake (the pixels are
 *     already decided, so sliding the ants would detach them from the
 *     product about to land). With no slot on canvas any stage press is a
 *     fresh draw.
 *
 * Safety: the only write such a press can produce while the bake runs is
 * the streaming selection slot write (`frame.confinement`), which the
 * settle — dispatched with the slot-handoff contract (`leaveSelection`)
 * — never touches; and the guard's implicit-commit trigger is inert on a
 * 'committing' session, so the press cannot start a second settle.
 */
function admitsFreshDrawDuringBake(e: InteractionEvent): boolean {
  if (e.state.interaction.interactionMode !== 'clip') return false;
  if (e.state.getStateSignal(ClipOptionsAPI.signals.reCanvas)) return false;
  if (e.keys.shift || e.keys.alt || e.keys.meta) return false;
  const target = e.nativeEvent.target as HTMLElement | null;
  if (target?.closest?.('[data-clip-selection-gizmo]')) return false;
  const box = getClipBox(e.activeFrame);
  return !box || !hitTestSelectionInterior(e.point.canvas, box);
}

/**
 * createCommitFreezeHandler — freezes the stage while a peel commit bakes,
 * with ONE exemption: a plain fresh selection draw rides through and draws
 * in parallel with the bake (A2-parallel ruling 2026-12-06).
 *
 * The commit composites the fragment as it stood when it was triggered and
 * lands the product there. The bake is a real GPU round trip, and during it
 * every handler that would move, transform or re-settle the session must
 * stay silent: a drag would slide the selection away from the product about
 * to land under it, a gizmo press would transform it, a second settle is
 * void by the lock but must not even look reachable. Those presses are
 * claimed here and do nothing.
 *
 * The exemption exists because the settle owns NOTHING the fresh draw
 * needs: the new selection streams into the slot the settle has already
 * handed over (`leaveSelection`), and the guard is inert on a
 * 'committing' session. Everything else — modifier drags, gizmo
 * transforms, presses inside the selection, pan-mode and Re-Canvas
 * presses — stays frozen.
 *
 * It outranks every clip handler and declares all three spring channels, so
 * a held Cmd / Shift / Alt cannot route the press around it to the global
 * layer-move fallback. Real UI controls (buttons, inputs, anything tagged
 * `data-role="ui"`) are left alone.
 */
export const createCommitFreezeHandler = (): InteractionHandler => ({
  id: 'clip-commit-freeze',
  priority: 140,
  springOverride: ['meta', 'shift', 'alt'],

  test: (e: InteractionEvent): boolean => {
    if (!isPeelCommitBaking(e.activeFrame)) return false;
    const target = e.nativeEvent.target as HTMLElement | null;
    if (target?.closest?.('button, a, input, [data-role="ui"], [contenteditable]')) return false;
    // A2-parallel exemption: a plain fresh-draw press passes through to the
    // selection tools below (see admitsFreshDrawDuringBake).
    if (admitsFreshDrawDuringBake(e)) return false;
    return true;
  },

  onStart: () => undefined,
  onMove: () => undefined,
  onEnd: () => undefined,
});
