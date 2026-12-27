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

import {EditorContextValue, EditorCommand, Layer} from '@opengpex/editor/core/types';

import {getDefaultCanvasClipBox} from '@opengpex/editor/core/helpers/selection';
import {remapDraftsForCanvasShift, remapDraftsForResize} from '@opengpex/editor/core/state/drafts';
import {presets} from '@opengpex/editor/core/helpers/preferences';
import { geometry } from '@opengpex/editor/core/geometry';
const VIEWPORT_FIT_PADDING = presets.get('VIEWPORT_FIT_PADDING');
import * as P from '@opengpex/editor/core/advanced/protocols';

/**
 * FRAME_RESIZE_COMMANDS: Handles canvas resizing and physical resampling.
 */
export const FrameResizeCommands = {
  resizeCanvas: {
    id: P.ADV_FRAME_RESIZE_CANVAS,
    name: 'Resize Canvas',
    undoable: true,
    execute: (ctx: EditorContextValue): void => {
      const { actions } = ctx;
      // ALWAYS re-read the frame from the live store: this command is often
      // the tail of an async multi-write flow, where `ctx.activeFrame` is
      // the dispatch-time React snapshot — its `layers` would overwrite
      // every patch earlier awaited writes landed with stale records
      // (general pit: an async command must re-read latestFrame after its
      // awaits before delegating to a sub-command).
      const activeFrame = ctx.actions.fast.latestFrame(ctx.activeFrame?.id ?? '') ?? ctx.activeFrame;
      if (!activeFrame) return;

      const { canvasClipBox: clipShape, canvas: oldCanvas, layers } = activeFrame;
      const clipBox = clipShape.rect;

      const shiftX = (clipBox.x + clipBox.w / 2) - oldCanvas.w / 2;
      const shiftY = (clipBox.y + clipBox.h / 2) - oldCanvas.h / 2;

      const newCanvas = {
        w: Math.round(clipBox.w),
        h: Math.round(clipBox.h)
      };

      // Defensive snap: ensure layer cx/cy align to half-pixel grid after shift.
      // Even-dimension layers → integer; odd-dimension layers → x.5 (center between pixels).
      const snapHalf = (v: number) => Math.round(v * 2) / 2;

      const nextById: Record<string, Layer> = {};
      layers.order.forEach(id => {
        const layer = layers.byId[id];
        nextById[id] = { ...layer, cx: snapHalf(layer.cx - shiftX), cy: snapHalf(layer.cy - shiftY) };
      });

      // Un-committed tool drafts ride the same shift the layer poses take
      // (cx − shiftX ⇒ anchor + (−shiftX, −shiftY)). Anchors keep their exact
      // floats: a draft is vector geometry, so the layers' defensive
      // half-pixel snap does not apply to it. The remap yields undefined for
      // a frame without drafts — the key is then omitted from the patch
      // entirely instead of writing a `drafts: undefined` entry.
      const remappedDrafts = remapDraftsForCanvasShift(-shiftX, -shiftY)(activeFrame.drafts);

      actions.updateFrame(activeFrame.id, {
        canvas: newCanvas,
        layers: { byId: nextById, order: layers.order },
        confinement: null,
        canvasClipBox: getDefaultCanvasClipBox(newCanvas),
        ...(remappedDrafts !== undefined ? { drafts: remappedDrafts } : {})
      });
    }
  } as EditorCommand<void, void>,

  resample: {
    id: P.ADV_FRAME_RESAMPLE,
    name: 'Resample Frame',
    undoable: true,
    execute: async (ctx: EditorContextValue, payload: { targetDim: { w: number, h: number }; dpi?: number }): Promise<void> => {
      const { activeFrame, state, actions, layers } = ctx;
      if (!activeFrame) return;

      const { targetDim, dpi } = payload;
      const oldW = activeFrame.canvas.w;
      const oldH = activeFrame.canvas.h;

      const scaleX = targetDim.w / oldW;
      const scaleY = targetDim.h / oldH;
      // const isUniform = Math.abs(scaleX - scaleY) < 0.001;

      const patches: Record<string, Partial<Layer>> = {};
      const hostLayers = activeFrame.layers.order.map(id => activeFrame.layers.byId[id]).filter(l => !l.hostId || l.role === 'host');

      for (const layer of hostLayers) {
        try {
          const result = await ctx.layers.bake.resampleLayer(activeFrame, layer, scaleX, scaleY);
          if (result) {
            patches[layer.id] = result.patch;
          }
        } catch (err) {
          console.error('[FrameService] Resample failed for layer:', layer.id, err);
        }
      }

      const { insets } = state.ui.theme.config;
      const newCamera = geometry.camera.getFitCamera(
        state.ui.viewportDim,
        targetDim,
        { padding: VIEWPORT_FIT_PADDING, maxScale: 1, offsetTop: insets.top, offsetLeft: insets.fixed.left, offsetRight: insets.fixed.right }
      );

      // Drafts scale about the top-left origin with the same per-axis factors
      // the pixels take. The dispatch-time snapshot's drafts are safe to remap
      // here: within this command's execution it is the only drafts writer.
      const remappedDrafts = remapDraftsForResize(scaleX, scaleY)(activeFrame.drafts);

      actions.updateFrame(activeFrame.id, {
        canvas: targetDim,
        camera: newCamera,
        confinement: null,
        canvasClipBox: getDefaultCanvasClipBox(targetDim),
        ...(remappedDrafts !== undefined ? { drafts: remappedDrafts } : {}),
        ...(dpi ? { dpi } : {})
      });

      layers.factory.updateLayer(activeFrame.id, tx => {
        for (const [id, patch] of Object.entries(patches)) {
          tx.edit(id).patch(patch);
        }
      });
    }
  } as EditorCommand<{ targetDim: { w: number, h: number }; dpi?: number }, Promise<void>>,

  /**
   * replace — Replace the active frame's primary image layer with externally-provided
   * pixel data (e.g. AI upscale output). Other layers are scaled proportionally.
   *
   * Unlike `resample` which re-interpolates existing pixels, `replace` accepts
   * a new source File containing pre-computed pixel data.
   *
   * Semantics:
   *   - Finds the primary image layer (first host layer with `type === 'image'`)
   *   - Replaces its `src` with the new file (ingested as a first-class asset)
   *   - Updates canvas dimensions from the new image
   *   - Scales non-primary layers proportionally to fit new canvas
   *   - Preserves undo history
   */
  replace: {
    id: P.ADV_FRAME_REPLACE,
    name: 'Replace Frame Content',
    undoable: true,
    execute: async (ctx: EditorContextValue, payload: { source: File; dpi?: number }): Promise<void> => {
      const { activeFrame, state, actions, layers, assets, files } = ctx;
      if (!activeFrame) return;

      const { source, dpi } = payload;

      // 1. Decode through the shared ingest pipeline (same FileService entry
      // a normal file import uses). Dimensions come from the decoded page —
      // never from a raw createImageBitmap measurement, which knows nothing
      // about colour identity or bit depth. A multi-page / animated source
      // takes page 0: replace commits one static image, and the first page is
      // exactly the image a browser would have rendered for it anyway.
      // Decode failures (including a declared UnsupportedIngestError terminus)
      // propagate: the command fails fast BEFORE any store mutation, and the
      // caller surfaces the error through its own reporting path.
      const decoded = await files.decode(source);
      const page = decoded.pages[0];
      const newW = page.width;
      const newH = page.height;

      const oldW = activeFrame.canvas.w;
      const oldH = activeFrame.canvas.h;
      const scaleX = newW / oldW;
      const scaleY = newH / oldH;

      // 2. Ingest the page via storeBundle (NOT a bare display-blob register).
      // This is the pipeline's contract, and bypassing it silently degrades
      // the document: storeBundle pins the Stage-4 colour identity (gamut /
      // trc / bitDepth / dataFormat) onto the light record, retains the
      // original source bytes under `raw:` so Revert and cold recovery can
      // rebuild the frame, and lands high-depth sources under `dec:` so the
      // >8-bit truth survives. A direct `assets.register({ displayBlob })`
      // would stamp every wide-gamut / high-depth replacement source with the
      // default srgb / srgb-trc / 8-bit identity and drop the decoded truth
      // for good.
      const { assetId } = await assets.storeBundle(page, source);

      // 3. Find primary image layer (first host image layer)
      const primaryLayer = activeFrame.layers.order
        .map(id => activeFrame.layers.byId[id])
        .find(l => l.type === 'image' && (!l.hostId || l.role === 'host'));

      if (!primaryLayer) {
        console.error('[FrameReplace] No primary image layer found');
        return;
      }

      // 4. Scale non-primary layers proportionally
      const patches: Record<string, Partial<Layer>> = {};
      const otherHostLayers = activeFrame.layers.order
        .map(id => activeFrame.layers.byId[id])
        .filter(l => l.id !== primaryLayer.id && (!l.hostId || l.role === 'host'));

      for (const layer of otherHostLayers) {
        try {
          const result = await ctx.layers.bake.resampleLayer(activeFrame, layer, scaleX, scaleY);
          if (result) {
            patches[layer.id] = result.patch;
          }
        } catch (err) {
          console.error('[FrameReplace] Resample failed for layer:', layer.id, err);
        }
      }

      // 5. Patch primary layer: new pixels + reset transform to fill new canvas.
      // Lazy display-URL semantics: UI surfaces mint the preview on demand via
      // `assets.getObjectURL(assetId)`.
      patches[primaryLayer.id] = {
        assetId,
        // Shared pose-preserving rebaser (factory): the primary layer fills
        // the new canvas, whose world center is the canvas center (cx=cy=0).
        ...layers.factory.rebaseToBounds({ x: -newW / 2, y: -newH / 2, w: newW, h: newH }),
        rotation: 0,
        scale: 1,
      };

      // 6. Update frame canvas + camera
      const targetDim = { w: newW, h: newH };
      const { insets } = state.ui.theme.config;
      const newCamera = geometry.camera.getFitCamera(
        state.ui.viewportDim,
        targetDim,
        { padding: VIEWPORT_FIT_PADDING, maxScale: 1, offsetTop: insets.top, offsetLeft: insets.fixed.left, offsetRight: insets.fixed.right }
      );

      // Drafts scale about the top-left origin with the same per-axis factors
      // the canvas change applies (new/old), matching the non-primary layers'
      // proportional resample above.
      const remappedDrafts = remapDraftsForResize(scaleX, scaleY)(activeFrame.drafts);

      actions.updateFrame(activeFrame.id, {
        canvas: targetDim,
        camera: newCamera,
        confinement: null,
        canvasClipBox: getDefaultCanvasClipBox({ w: newW, h: newH }),
        ...(remappedDrafts !== undefined ? { drafts: remappedDrafts } : {}),
        ...(dpi ? { dpi } : {})
      });

      // 7. Apply layer patches
      layers.factory.updateLayer(activeFrame.id, tx => {
        for (const [id, patch] of Object.entries(patches)) {
          tx.edit(id).patch(patch);
        }
      });
    }
  } as EditorCommand<{ source: File; dpi?: number }, Promise<void>>,
};
