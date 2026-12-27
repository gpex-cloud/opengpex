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
 * PenDblClickActivateHandler — double-click from OUTSIDE the pen tool (pan
 * mode) to enter it, on two kinds of target:
 *
 * - A committed pen layer: enters the tool with that layer selected (the
 *   MarkerDblClickActivateHandler parity read).
 * - A surviving draft curve (the PS-style work path the tool keeps across
 *   exits): enters the tool with that CURVE as the interaction focus. The
 *   draft belongs to no layer, so no setActiveLayer runs; the focus lands
 *   through the same setters the in-tool picks use, and the panel's
 *   curve-gated actions light up with the published focus.
 *
 * Pan mode only (priority 175): the first press of the pair goes to the
 * stage LayerMoveHandler (priority 10, selects the layer), the second press
 * is claimed here and fully consumed (empty onMove/onEnd) so it can never
 * degrade into a stray drag. Inside the pen tool the handler stays out of
 * the way (pan-mode gate): a single click already moves the layer through
 * pen-move, and there is no deeper state a double-click could enter.
 */

import type { InteractionHandler } from '@opengpex/editor/core/types';
import { CraftContainerAPI } from '../../../drawers/CraftContainer/protocols';
import { PEN_HIT_TOLERANCE_SCREEN_PX } from '../protocols';
import { cameraZoom, findPenLayerBoxAt, getDraft, publishActiveTargetScope, setActiveTarget, setDraftAnchorSelection } from './shared';
import { findDraftPathAt } from '../pen/hitTest';
import { geometry } from '@opengpex/editor/core/geometry';

/** Max gap between two presses to count as a double-click (fallback path). */
const DBL_CLICK_INTERVAL_MS = 450;

/** Max pointer travel between the two presses (canvas px, fallback path). */
const DBL_CLICK_TRAVEL_PX = 5;

export const createPenDblClickActivateHandler = (): InteractionHandler => {
  let lastDownTime = 0;
  let lastDownX = 0;
  let lastDownY = 0;

  return {
    id: 'pen-dblclick-activate',
    priority: 175,

    test: (e) => {
      if (e.state.interaction.interactionMode !== 'pan') return false;

      const target = e.nativeEvent.target as HTMLElement | null;
      if (target?.closest('button, a, input, [data-role="ui"], [data-handle], [data-pen-gizmo] [data-gizmo-handle], [data-pen-gizmo] [data-gizmo-rotate]')) return false;

      const now = performance.now();
      const isDoubleClick =
        (e.nativeEvent as MouseEvent).detail === 2 ||
        (now - lastDownTime <= DBL_CLICK_INTERVAL_MS &&
          Math.hypot(e.point.canvas.x - lastDownX, e.point.canvas.y - lastDownY) <= DBL_CLICK_TRAVEL_PX);
      lastDownTime = now;
      lastDownX = e.point.canvas.x;
      lastDownY = e.point.canvas.y;

      if (!isDoubleClick) return false;
      // Activatable = a visible, unlocked HOST pen layer under the press
      // (the host-only + locked/visible filter lives in the shared pick),
      // OR a draft curve under the press — a surviving work path is
      // activatable without any layer. The draft hit tolerance matches the
      // anchor tolerance, converted to canvas px through the camera zoom.
      if (findPenLayerBoxAt(e.layers, geometry, e.activeFrame, e.point.canvas) !== null) return true;
      const draft = getDraft(e.activeFrame);
      return draft !== null
        && findDraftPathAt(draft, e.point.canvas, PEN_HIT_TOLERANCE_SCREEN_PX / cameraZoom(e)) !== null;
    },

    onStart: (e) => {
      const layerId = findPenLayerBoxAt(e.layers, geometry, e.activeFrame, e.point.canvas);
      if (!layerId) {
        // No committed layer under the press: a draft-curve hit enters the
        // tool and takes the curve pointer instead. The draft belongs to NO
        // layer, so setActiveLayer must not run. Selection order is
        // deliberate: the unified pointer lands first, then any anchor
        // selection drops (a curve-level pointer carries no anchor pick).
        const draft = getDraft(e.activeFrame);
        const draftHit = draft
          ? findDraftPathAt(draft, e.point.canvas, PEN_HIT_TOLERANCE_SCREEN_PX / cameraZoom(e))
          : null;
        if (draftHit === null) return;
        e.actions.executeCommand(CraftContainerAPI.commands.activatePen.uid);
        // Selection order is deliberate: the unified pointer lands on the
        // draft curve first (its draft-scope linkage drops any committed
        // pick), then the draft anchor selection drops explicitly — a
        // curve-level pointer carries no anchor pick.
        setActiveTarget({ scope: 'draft', pathIdx: draftHit });
        setDraftAnchorSelection(null);
        publishActiveTargetScope(e.actions.setStateSignal, e.activeFrame);
        return;
      }
      // Pan-mode gate above guarantees the pen craft is not active, so the
      // toggle semantics of activateCraft cannot deactivate it here.
      e.actions.executeCommand(CraftContainerAPI.commands.activatePen.uid);
      e.actions.setActiveLayer(e.activeFrame.id, layerId);
    },

    // Claimed gestures are fully consumed: the double-click must never fall
    // through to a layer drag.
    onMove: () => {},
    onEnd: () => {},
  };
};
