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

import {
  InteractionHandler,
  InteractionEvent,
  Layer,
  asLocalPoint,
} from '@opengpex/editor/core/types';
import { createAsyncHandler } from '../../../../../../stage/interaction/handlers/AsyncHandler';
import { magicWandClient } from '../../workers/client';
import { getClipBox } from '@opengpex/editor/core/helpers/selection';
import { ClipOptionsAPI, resolveWandTolerance } from '../../../../options/ClipOptions/protocols';
import { makeClipToolGuard, commitPeelOnFreshDraw } from '../guard';
import { booleanOpFromModifiers, combineWithSelection } from '../boolean';
import { geometry } from '@opengpex/editor/core/geometry';

// ─── Constants ─────────────────────────────────────────────────────────────────

const WAND_TIMEOUT_MS = 5_000;

/**
 * Douglas-Peucker simplification coefficient — controls how aggressively the
 * Worker prunes contour vertices (smaller = preserves more detail = bigger ring).
 *
 * Effective epsilon used by the Worker is `WAND_SIMPLIFY_COEF / scale` where
 * `scale` is the current viewport zoom. The division means: zoom in → finer
 * detail preserved; zoom out → aggressive collapse.
 *
 * The floor caps the zoomed-out epsilon at 1.0 document px — the "≤1px"
 * fidelity budget, matching the `selectFromAlpha` path (epsilon = 1.0). Above
 * ~0.8× zoom `0.8 / scale` is already < 1 and the floor never binds.
 */
const WAND_SIMPLIFY_COEF = 0.8;
const WAND_SIMPLIFY_FLOOR = 1.0;

// ─── Internal Helpers ──────────────────────────────────────────────────────────

/**
 * Pick the target raster layer under a wand click.
 *
 * Resolution order:
 *   1. Top-most layer hit by the click point.
 *   2. activeLayer fallback when click is over transparent area.
 *   3. Otherwise null → caller surfaces an error HUD message.
 */
function pickWandTargetLayer(e: InteractionEvent): Layer | null {
  // Whole-layer reach: clip target selection needs the layer as a whole, not
  // the pixels visible at the point — testAlpha off, no piercing.
  const top = e.layers.factory.getTopLayerAt(e.point.world, e.activeFrame.layers, { testAlpha: false });
  if (top) return top;
  const activeId = e.activeFrame.activeLayerId;
  if (activeId) {
    const lay = e.activeFrame.layers.byId[activeId];
    if (lay) return lay;
  }
  return null;
}

/**
 * Wand currently only supports raster image layers (`type: 'image'`).
 */
function isWandableLayer(layer: Layer): boolean {
  return layer.type === 'image';
}


// ─── Handler ───────────────────────────────────────────────────────────────────

/**
 * createWandHandler — magic-wand selection
 *
 * Pipeline on pointerup:
 *   1. Pick target raster layer under the click.
 *   2. Read layer-local ImageData.
 *   3. Project click point frame-local → world → layer-local (integer pixel).
 *   4. Hand off to `magicWandClient` (Worker: BFS flood + boundary trace +
 *      Douglas–Peucker).
 *   5. Project Worker-produced layer-local rings → frame-local rings.
 *   6. Wrap as `LocalPolygon` and write clip slot.
 */
export const createWandHandler = (): InteractionHandler => {
  return createAsyncHandler({
    id: 'clip-wand',
    priority: 110,
    // Shift/Alt spring channels: wand clicks claim them for boolean
    // union/difference (see the rect handler for the full rationale).
    springOverride: ['shift', 'alt'],

    test: (e) => {
      if (!makeClipToolGuard('wand')(e)) return false;
      const me = e.nativeEvent as MouseEvent;
      const target = me.target as HTMLElement;
      if (target.closest('button, a, input, [data-role="ui"], [contenteditable]')) return false;

      // Accept clicks outside canvas — execute will clear selection for
      // outside-canvas clicks (unified single-click dismiss behavior).
      // Bare spring fallback: Shift/Alt held with no selection to combine
      // into → yield the press to the global layer-move spring.
      if ((e.spring.shift || e.spring.alt) && !getClipBox(e.activeFrame)) return false;
      return true;
    },

    onBusy: (e) => {
      e.actions.setInteraction({ hud: { message: 'Selection busy', type: 'error' } });
    },

    execute: async (e, ctx) => {
      // A fresh plain click while a peel session is undecided is an
      // implicit COMMIT with slot handoff (ruling 2026-12-06, A2-parallel
      // amendment): the settle bakes async and never touches the slot, so
      // the wand run below proceeds in parallel and its result owns the
      // slot when it lands.
      commitPeelOnFreshDraw(e);
      // Single-click outside canvas = clear selection (Photoshop behavior).
      // Unified with clipbox/lasso: clicking outside the canvas dismisses.
      const frame = e.activeFrame;
      const isOutsideCanvas = !geometry.space.isPointInRect(e.point.canvas, {
        x: 0, y: 0, w: frame.canvas.w, h: frame.canvas.h,
      });
      if (isOutsideCanvas) {
        e.actions.executeCommand(ClipOptionsAPI.commands.resetBox.uid);
        return;
      }

      // 1. Pick target layer.
      const layer = pickWandTargetLayer(e);
      if (!layer || !isWandableLayer(layer)) {
        e.actions.setInteraction({
          hud: { message: 'No image layer at click point', type: 'error' }
        });
        return;
      }

      // 2. Read layer-local ImageData (by content hash — WorkerCache key).
      let imageData: ImageData;
      try {
        imageData = await e.pixels.image.imageData(layer.assetId!);
      } catch (err) {
        console.error('[Wand] Failed to read layer image data:', err);
        e.actions.setInteraction({ hud: { message: 'Failed to read layer pixels', type: 'error' } });
        return;
      }

      // 3. Project click world-point → layer-local integer pixel.
      const layerWM = geometry.transform.getLayerWorldMatrix(layer);
      const layerInv = layerWM.inverse();
      const layerPt = layerInv.apply({ x: e.point.world.x, y: e.point.world.y });
      const seed = { x: Math.floor(layerPt.x), y: Math.floor(layerPt.y) };
      if (
        seed.x < 0 || seed.y < 0 ||
        seed.x >= imageData.width || seed.y >= imageData.height
      ) {
        e.actions.setInteraction({
          hud: { message: 'Clicked outside layer bounds', type: 'error' }
        });
        return;
      }

      // 4. Run worker.
      const scale = geometry.getScale(e.activeFrame);
      const simplifyEpsilon = Math.max(WAND_SIMPLIFY_FLOOR, WAND_SIMPLIFY_COEF / scale);

      // Tolerance comes from the ClipOptions options bar (persisted
      // pluginConfig mirrored into a session signal by that plugin's hooks) and
      // passes through the shared resolve helper on every read, so a corrupted
      // record can never reach the Worker. It takes effect on the NEXT wand
      // click only — an already-committed selection is never re-computed live
      // when the parameter changes (Photoshop behaviour: edits apply to the
      // following gesture).
      const tolerance = resolveWandTolerance(
        e.state.getStateSignal<unknown>(ClipOptionsAPI.signals.wandTolerance),
      );

      let resp;
      try {
        resp = await magicWandClient.run({
          imageData: {
            data: imageData.data.buffer,
            width: imageData.width,
            height: imageData.height,
          },
          seed,
          tolerance,
          simplifyEpsilon,
          // Contiguity is pinned to the connected-region flood fill (the
          // protocol's Photoshop-default semantics); no options-bar control
          // exposes it. The `contiguous` protocol field stays reserved so a
          // UI toggle can be re-added later without a wire change.
          contiguous: true,
        }, { timeoutMs: WAND_TIMEOUT_MS });
      } catch (err) {
        console.error('[Wand] Worker invocation failed:', err);
        e.actions.setInteraction({ hud: { message: 'Selection analysis failed', type: 'error' } });
        return;
      }

      if (!resp.rings.length) {
        e.actions.setInteraction({
          hud: { message: 'Area is empty', type: 'error' }
        });
        return;
      }

      // If cancelled while worker was running, discard result.
      if (ctx.isDiscarded()) return;

      // 5. Project layer-local rings → frame-local.
      // Wand is a PIXEL-selection tool: pinned to a hard binary edge
      // (`antiAliased:false, ssdepMode:false`). The DP-simplified
      // ring is the workingRings; both the GPU fill-pass (center-point binary
      // test) and the ants staircase derive from the same rule, so the ants
      // coincide with the cut pixels. Softening is Feather's job, not AA's.
      const layerRings = resp.rings.map(ring => ring.map(p => asLocalPoint({ x: p.x, y: p.y })));
      const gestureFeather = e.state.getStateSignal<number | undefined>(ClipOptionsAPI.signals.clipFeather) ?? 0;
      const layerPoly = geometry.point2d.point2dToLocalPolygon(layerRings, { antiAliased: false, feather: gestureFeather });
      const framePoly = geometry.polygon.layerLocalToFrameLocal(
        layerPoly, layer, e.activeFrame
      );

      // 6. Commit. Boolean combine (P5): Shift unions / Alt subtracts the
      // wand region into the selection that existed before this click
      // (wand never streams, so the pre-click entity is still intact here).
      // Three-state handling mirrors lasso onEnd: `error` must NOT touch
      // confinement (the existing selection stays as-is) and surfaces a HUD
      // error; `empty` is a legal clear; `ok` writes the combined polygon.
      const op = booleanOpFromModifiers(e.spring.shift, e.spring.alt);
      const base = op ? getClipBox(frame) : null;
      if (op && base) {
        const combined = await combineWithSelection(base, framePoly, op, geometry);
        if (combined.status === 'error') {
          e.actions.setInteraction({
            hud: { message: 'Selection combine failed; the existing selection is kept.', type: 'error' },
          });
          return;
        }
        e.actions.updateFrame(
          e.activeFrame.id,
          { confinement: combined.status === 'ok' ? combined.polygon : null }
        );
      } else {
        e.actions.updateFrame(e.activeFrame.id, { confinement: framePoly });
      }
    },
  });
};
