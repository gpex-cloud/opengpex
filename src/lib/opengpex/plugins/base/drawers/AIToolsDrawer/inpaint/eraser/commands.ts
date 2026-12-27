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

import { asLocalShape } from '@opengpex/editor/core/types';
import { getClipBox } from '@opengpex/editor/core/helpers/selection';
import type { PaintBakeRequest } from '@opengpex/editor/core/layer/services/painting';
import { createToolCommand } from '../../_shared/control/createToolCommand';
import type { ProcessResultOutcome } from '../../_shared/control/createToolCommand';
import { getToolConfig } from '../../_shared/useToolConfig';
import { inpaintEraserClient } from './client';
import type { InpaintEraserRequest, InpaintEraserResult as InpaintEraserWorkerResult } from './worker.types';
import type { InpaintEraserModelEntry, InpaintEraserConfig } from './protocols';
import {
  MODEL_TYPE_KEY,
  BUILTIN_ERASER_MODELS,
  DEFAULT_INPAINT_ERASER_CONFIG,
  CMD_INPAINT_ERASER,
  CMD_INPAINT_ERASER_ABORT,
} from './protocols';
import { PLUGIN_AUTHOR, PLUGIN_ID } from '../../protocols';
import { inpaintEraserStore } from './store';
import type { InpaintEraserResult } from './store';
import { geometry } from '@opengpex/editor/core/geometry';

// ─── Helpers ─────────────────────────────────────────────────────────────────

const PLUGIN_UID = `${PLUGIN_AUTHOR}.${PLUGIN_ID}`;

function getInpaintConfig(ctx: { state: { pluginConfig: Record<string, unknown> } }): InpaintEraserConfig {
  return getToolConfig<InpaintEraserConfig>(ctx.state.pluginConfig, PLUGIN_UID, MODEL_TYPE_KEY, DEFAULT_INPAINT_ERASER_CONFIG);
}

/**
 * Convert LocalPolygon rings (LocalPoint[][]) to number[][][] for Worker.
 */
function ringsToNumberArrays(rings: Array<Array<{ x: number; y: number }>>): number[][][] {
  return rings.map(ring => ring.map(pt => [pt.x, pt.y]));
}

// ─── Tool Commands (via createToolCommand factory) ───────────────────────────

const { runCommand, abortCommand } = createToolCommand<
  Omit<InpaintEraserRequest, 'reqId'>,
  InpaintEraserWorkerResult,
  InpaintEraserResult,
  InpaintEraserModelEntry
>({
  id: { run: CMD_INPAINT_ERASER, abort: CMD_INPAINT_ERASER_ABORT },
  name: { run: 'AI Smart Erase', abort: 'Cancel Smart Erase' },
  store: inpaintEraserStore,
  client: inpaintEraserClient,
  configKey: MODEL_TYPE_KEY,
  defaultConfig: DEFAULT_INPAINT_ERASER_CONFIG,
  builtins: BUILTIN_ERASER_MODELS,
  toolName: 'Smart Eraser',
  noResultMessage: 'Inpainting produced no output',

  preCheck: (_imageData, _entry, ctx) => {
    const clipBox = getClipBox(ctx.activeFrame!);
    if (!clipBox || !clipBox.rings || clipBox.rings.length === 0) {
      return 'No selection — use rect, lasso, wand, SAM, or pen to select an area first';
    }
    return null;
  },

  setRequest: (entry, imageData, ctx) => {
    const clipBox = getClipBox(ctx.activeFrame!);

    // Convert clipBox rings to layer-local coordinates
    const layerLocalPoly = geometry.polygon.frameLocalToLayerLocal(clipBox!, ctx.activeFrame!, ctx.activeLayer!);
    const polygonRings = ringsToNumberArrays(layerLocalPoly.rings as unknown as Array<Array<{ x: number; y: number }>>);

    // Compute mask bounds (bounding box of the polygon in layer-local coords)
    const polyBounds = layerLocalPoly.rect;
    const maskBounds = {
      x: Math.max(0, Math.floor(polyBounds.x)),
      y: Math.max(0, Math.floor(polyBounds.y)),
      w: Math.min(imageData.width - Math.max(0, Math.floor(polyBounds.x)), Math.ceil(polyBounds.w)),
      h: Math.min(imageData.height - Math.max(0, Math.floor(polyBounds.y)), Math.ceil(polyBounds.h)),
    };

    return {
      modelId: entry.modelId,
      onnxFile: entry.onnxFile,
      backend: entry.backend ?? 'ort',
      device: entry.device ?? 'wasm',
      imageData: {
        data: imageData.data.buffer,
        width: imageData.width,
        height: imageData.height,
      },
      polygonRings,
      maskBounds,
      inputSize: entry.inputSize,
    };
  },

  getResult: async (workerResult, ctx, elapsedMs): Promise<ProcessResultOutcome<InpaintEraserResult> | null> => {
    const { actions } = ctx;
    const frameId = ctx.activeFrame!.id;
    const layerId = ctx.activeLayer!.id;

    // Validate target frame/layer still exists
    const targetFrame = ctx.state.frames.byId[frameId];
    if (!targetFrame) {
      actions.setInteraction({ hud: { message: 'Inpainting complete, but target canvas was closed', type: 'info' } });
      return null;
    }
    const targetLayer = targetFrame.layers.byId[layerId];
    if (!targetLayer) {
      actions.setInteraction({ hud: { message: 'Inpainting complete, but target layer was deleted', type: 'info' } });
      return null;
    }

    if (!workerResult.patchData || !workerResult.width || !workerResult.height) return null;

    const { patchData, offsetX = 0, offsetY = 0, width: patchW, height: patchH } = workerResult;

    const patchImgData = new ImageData(new Uint8ClampedArray(patchData), patchW, patchH);

    // Read output mode from config
    const inpaintConfig = getInpaintConfig(ctx);
    const outputMode = inpaintConfig.outputMode ?? 'new-layer';

    if (outputMode === 'replace') {
      // ── Replace mode: land the patch through the paint-commit overwrite track ──
      // Same mechanism as the retouch family (heal/clone): the 8-bit
      // straight-alpha AI patch is an incremental overlay on an existing
      // layer, so it goes to `layers.paint.commit` instead of an 8-bit canvas
      // re-composite. The service reads the target back at master precision
      // and composites source-over in the linear domain — 16-bit documents
      // keep their f16 master identity (no dec: orphaning), wide-gamut
      // documents keep their display gamut, and registration is owned by the
      // commit pipeline itself (no orphan patch asset, no updateLayer patch).
      const patchBitmap = await createImageBitmap(patchImgData);

      // The patch offset is layer-local; paint commit needs canvas space.
      // Same placement formula as the layer draw path in painting.ts.
      const canvasW = targetFrame.canvas.w;
      const canvasH = targetFrame.canvas.h;
      const drawX = canvasW / 2 + targetLayer.cx - targetLayer.bounding.w / 2;
      const drawY = canvasH / 2 + targetLayer.cy - targetLayer.bounding.h / 2;
      const strokeOffset = { x: drawX + offsetX, y: drawY + offsetY };

      // Clamp the patch rect to the canvas via the geometry service. With
      // minSize=0, degenerate results become null iff the patch lies strictly
      // outside (negative width or height); an exact edge-tangent zero-width/
      // zero-height intersection passes through as non-null and is absorbed by
      // commit box derivation and layer rect union.
      const strokeDirtyRect = geometry.space.getRectIntersection(
        { x: strokeOffset.x, y: strokeOffset.y, w: patchW, h: patchH },
        { x: 0, y: 0, w: canvasW, h: canvasH },
        0,
      );

      if (!strokeDirtyRect) {
        patchBitmap.close();
        if (workerResult.debug) {
          console.log(`[InpaintEraser] ${workerResult.debug.deviceUsed} | inference: ${workerResult.debug.inferenceMs.toFixed(0)}ms | total: ${workerResult.debug.totalMs.toFixed(0)}ms`);
        }
        return {
          result: {
            deviceUsed: workerResult.debug?.deviceUsed ?? 'wasm',
            inferenceMs: workerResult.debug?.inferenceMs ?? elapsedMs,
            totalMs: workerResult.debug?.totalMs ?? elapsedMs,
            outputWidth: patchW,
            outputHeight: patchH,
            frameId,
          },
          hudMessage: 'Smart Erase complete — selection lies entirely outside the canvas; nothing to replace',
          hudType: 'info',
        };
      }

      const request: PaintBakeRequest = {
        type: 'image',
        strokeBitmap: patchBitmap,
        targetLayer,
        isNewLayer: false,
        canvasSize: { w: canvasW, h: canvasH },
        strokeDirtyRect,
        strokeOffset,
      };
      // Baseline anchor: seed a fresh frame's null checkpoint before raw paint writes
      // so the post-commit diff captures the first replace as an undoable step.
      actions.history.commitCheckpoint(frameId);
      await ctx.layers.paint.commit(targetFrame, request);
      // Diff step: close one undoable checkpoint over the commit so one Undo removes one replace.
      actions.history.commitCheckpoint(frameId);
    } else {
      // ── New Layer mode (default): create patch layer above source ────────
      // Convert patch ImageData → PNG Blob (only this branch needs a patch
      // asset; replace mode never registers one).
      const patchCanvas = new OffscreenCanvas(patchW, patchH);
      const pctx = patchCanvas.getContext('2d')!;
      pctx.putImageData(patchImgData, 0, 0);
      const blob = await patchCanvas.convertToBlob({ type: 'image/png' });

      // Register as Asset
      const { assetId } = await ctx.assets.register({ displayBlob: blob, width: patchW, height: patchH });

      // Calculate world coordinates (cx, cy) for patch center
      const canvasW = targetFrame.canvas.w;
      const canvasH = targetFrame.canvas.h;
      const cx = offsetX + patchW / 2 - canvasW / 2;
      const cy = offsetY + patchH / 2 - canvasH / 2;

      // Create a new patch layer. Lazy display-URL semantics: UI surfaces
      // mint the preview on demand via `assets.getObjectURL(assetId)`.
      const layersArray = targetFrame.layers.order.map(id => targetFrame.layers.byId[id]);
      const newLayer = ctx.layers.factory.createLayer('image', {
        name: ctx.layers.factory.getNewLayerName(layersArray, 'AI-Eraser'),
        assetId,
        cx,
        cy,
        bounding: { w: patchW, h: patchH },
        visibleShape: asLocalShape({ x: 0, y: 0, w: patchW, h: patchH }),
      });

      // Insert above source layer
      ctx.layers.factory.addLayer(frameId, newLayer);
    }

    if (workerResult.debug) {
      console.log(`[InpaintEraser] ${workerResult.debug.deviceUsed} | inference: ${workerResult.debug.inferenceMs.toFixed(0)}ms | total: ${workerResult.debug.totalMs.toFixed(0)}ms`);
    }

    return {
      result: {
        deviceUsed: workerResult.debug?.deviceUsed ?? 'wasm',
        inferenceMs: workerResult.debug?.inferenceMs ?? elapsedMs,
        totalMs: workerResult.debug?.totalMs ?? elapsedMs,
        outputWidth: patchW,
        outputHeight: patchH,
        frameId,
      },
      hudMessage: outputMode === 'replace'
        ? `✨ Smart Erase complete — layer updated in place (${(elapsedMs / 1000).toFixed(1)}s)`
        : `✨ Smart Erase complete — patch layer created (${(elapsedMs / 1000).toFixed(1)}s)`,
      hudType: 'success',
    };
  },
});

// ─── Exported Commands ───────────────────────────────────────────────────────

export const INPAINT_ERASER_COMMANDS = {
  inpaintEraser: runCommand,
  abortInpaint: abortCommand,
};
