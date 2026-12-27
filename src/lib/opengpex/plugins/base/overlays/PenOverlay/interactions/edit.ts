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
 * PenEditHandler (priority 160) — edit anchors of COMMITTED pen paths.
 *
 * A press on an anchor/handle (or on a curve, which splits the segment there
 * via de Casteljau and drags the fresh anchor) drags it in layer-local
 * space; Alt breaks handle symmetry. Each move re-anchors the payload to the
 * commit's padded-bounds convention and re-derives bounding/visibleShape/cx/cy
 * so the GPU crop and the gizmo track the edited geometry. The selection
 * PERSISTS after the gesture so Delete has a target; the next edit gesture
 * replaces it.
 *
 * Arbitration is NEAREST-SURFACE over the unified selectable set `draft ∪
 * active pen layer`: the press distance to the draft geometry (anchor band
 * at 1x tolerance, segment band at 2x — the same widths pen-draw's press
 * routing uses) competes with the distance to the ACTIVE pen layer's
 * committed geometry (the same band widths). The committed side claims this
 * handler only when it is STRICTLY closer than every draft surface; a tie or
 * a nearer draft surface yields to pen-draw. Overlapping geometry therefore
 * keeps protecting the draft (coincident surfaces tie), and a click that
 * merely passes near the in-progress curve never hijacks the pointer to the
 * layer. Everything else (blank canvas, geometry of non-active layers) falls
 * through to pen-draw: a blank click keeps placing draft anchors, and the
 * same applies over other layers' geometry so drawing is never hijacked.
 */

import type { InteractionEvent, InteractionHandler, Layer } from '@opengpex/editor/core/types';
import { LayerUtils } from '@opengpex/editor/core/layer/utils';

import { InteractionTransaction } from '@opengpex/editor/stage/interaction/Transaction';
import type { PenSelection } from '../pen/penState';
import { deleteCommittedAnchor, dragCommittedAnchor, insertAnchorOnSegment } from '../pen/penState';
import type { PenPathData } from '../pen/types';
import { makeLayerPointMapping } from '../pen/geometry';
import { penBoundsPad, rebasePenDataToBounds } from '../pen/transform';
import {
  cameraZoom,
  passesBaseGate,
  publishActiveTargetScope,
  resolvePenSurfaceClaim,
  setActiveTarget,
  setPenCommittedSelection,
  type PenAnchorHit,
  type PenSegmentHit,
} from './shared';
import { geometry } from '@opengpex/editor/core/geometry';

function resolveEditTarget(e: InteractionEvent): { anchor: PenAnchorHit | null; seg: PenSegmentHit | null } | null {
  if (!passesBaseGate(e)) return null;
  const claim = resolvePenSurfaceClaim(geometry, e.activeFrame, e.point.canvas, cameraZoom(e));
  return claim.scope === 'committed' ? { anchor: claim.anchor, seg: claim.seg } : null;
}

function applyRebasedPenData(
  e: InteractionEvent,
  tx: InteractionTransaction,
  layer: Layer,
  next: PenPathData,
): void {
  const rebase = rebasePenDataToBounds(next, penBoundsPad(layer.crafts?.penStyle));
  if (rebase) {
    const M = geometry.transform.getLayerWorldMatrix(layer);
    const growX = (rebase.bounding.w - layer.bounding.w) / 2;
    const growY = (rebase.bounding.h - layer.bounding.h) / 2;
    const dx = rebase.shift.x + growX;
    const dy = rebase.shift.y + growY;
    const newCx = layer.cx + M.a * dx + M.c * dy;
    const newCy = layer.cy + M.b * dx + M.d * dy;
    tx.update({
      ...LayerUtils.patchCraft(layer, { penData: rebase.penData }),
      ...e.layers.factory.rebaseToBounds({
        x: newCx - rebase.bounding.w / 2,
        y: newCy - rebase.bounding.h / 2,
        w: rebase.bounding.w,
        h: rebase.bounding.h,
      }),
    }, 'layer', layer.id);
  } else {
    tx.update(LayerUtils.patchCraft(layer, { penData: next }), 'layer', layer.id);
  }
}

export const createPenEditHandler = (): InteractionHandler => {
  let tx: InteractionTransaction | null = null;
  let target: PenSelection | null = null;
  let segHit: PenSegmentHit | null = null;
  let startPt = { x: 0, y: 0 };
  let anchorMoved = false;
  let pendingClickDelete = false;

  return {
    id: 'pen-edit',
    priority: 160,
    // An Alt-held press on a committed handle breaks the opposite handle's
    // symmetry from the first move; without this declaration the engaged
    // alt channel filters the handler out of dispatch and the press falls to
    // the global layer-move fallback.
    springOverride: 'alt',

    test: (e) => {
      return resolveEditTarget(e) !== null;
    },

    onStart: (e) => {
      const claim = resolveEditTarget(e);
      if (!claim) return;
      const anchorHit = claim.anchor;

      let sel: PenSelection;
      segHit = null;
      if (anchorHit) {
        // Persist the plain payload-address selection: the arbitration-only
        // hit distance rides on PenAnchorHit and never enters the tool store.
        sel = { layerId: anchorHit.layerId, pathIdx: anchorHit.pathIdx, anchorIdx: anchorHit.anchorIdx, kind: anchorHit.kind };
      } else {
        // Click on a curve: split the segment there and drag the fresh anchor.
        const segHitLocal = claim.seg!;
        segHit = segHitLocal;
        sel = { layerId: segHitLocal.layerId, pathIdx: segHitLocal.pathIdx, anchorIdx: 0, kind: 'anchor' };
      }

      target = sel;
      startPt = { x: e.point.canvas.x, y: e.point.canvas.y };
      anchorMoved = !anchorHit;
      pendingClickDelete = !!anchorHit && anchorHit.kind === 'anchor';
      setPenCommittedSelection(sel);
      // The claimed committed curve owns the unified pointer: the layer-scope
      // write drops any draft anchor pick through its linkage, and the scope
      // publish keeps the panel gates in step with the moved pointer.
      setActiveTarget({ scope: 'layer', layerId: sel.layerId, pathIdx: sel.pathIdx });
      publishActiveTargetScope(e.actions.setStateSignal, e.activeFrame);
      // Open the transaction BEFORE the split write so the insertion is part
      // of the same undoable gesture as the subsequent drag.
      tx = new InteractionTransaction(e, { useIncreComp: true });
      tx.begin(false);
      if (!anchorHit) {
        const layer = e.activeFrame.layers.byId[sel.layerId];
        const inserted = insertAnchorOnSegment(layer.crafts!.penData!, sel.pathIdx, segHit!.segIdx, segHit!.t);
        // Member-level container change: whole-container replacement through
        // the single patchCraft channel (siblings must survive).
        if (inserted) tx.update(LayerUtils.patchCraft(layer, { penData: inserted.path }), 'layer', sel.layerId);
      }
      e.actions.fast.cursor.notifyDragging('grabbing');
    },

    onMove: (e) => {
      if (!target || !tx) return;
      if (!anchorMoved) {
        if (Math.hypot(e.point.canvas.x - startPt.x, e.point.canvas.y - startPt.y) < 1 / cameraZoom(e)) return;
        anchorMoved = true;
      }
      const frame = e.activeFrame;
      const layer = frame.layers.byId[target.layerId];
      if (!layer?.crafts?.penData) return;
      const mapping = makeLayerPointMapping(geometry.transform.getLayerLocalMatrix(layer, frame));
      const localPt = mapping.toLayer(e.point.canvas);
      const next = dragCommittedAnchor(layer.crafts.penData, target, localPt, e.keys.alt);
      applyRebasedPenData(e, tx, layer, next);
    },

    onEnd: (e) => {
      const frame = e.activeFrame;
      if (!anchorMoved && pendingClickDelete && target && tx) {
        const layer = frame.layers.byId[target.layerId];
        const penData = layer?.crafts?.penData;
        if (layer && penData) {
          const next = deleteCommittedAnchor(penData, target);
          setPenCommittedSelection(null);
          if (next) {
            applyRebasedPenData(e, tx, layer, next);
            tx.commit();
          } else {
            tx.abort();
            e.layers.factory.removeLayers(frame.id, layer.id);
            setActiveTarget(null);
            publishActiveTargetScope(e.actions.setStateSignal, frame);
          }
          tx = null;
          target = null;
          segHit = null;
          pendingClickDelete = false;
          e.actions.fast.cursor.notifyDragging(null);
          e.actions.fast.cursor.notifyHover(null);
          return;
        }
      }
      if (tx) {
        tx.commit();
        tx = null;
      }
      // The selection PERSISTS after a drag gesture so Delete has a target;
      // the next edit gesture replaces it.
      target = null;
      segHit = null;
      pendingClickDelete = false;
      e.actions.fast.cursor.notifyDragging(null);
      e.actions.fast.cursor.notifyHover(null);
    },

    onCancel: (e) => {
      if (tx) {
        tx.abort();
        tx = null;
      }
      setPenCommittedSelection(null);
      target = null;
      segHit = null;
      // Release the gesture cursor; the hover rule reasserts on the next move.
      e.actions.fast.cursor.notifyDragging(null);
    },
  };
};
