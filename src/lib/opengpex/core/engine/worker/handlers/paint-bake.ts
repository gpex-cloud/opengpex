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
 * You should have received a copy of the GNU General Public License,
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 *
 * SPDX-License-Identifier: GPL-3.0-only
 */

/**
 * PaintBakeHandler — Worker-side paint-stroke incremental commit.
 *
 * Receives two transferable ImageBitmaps (existing layer + stroke), composites
 * them onto a full-canvas OffscreenCanvas, detects content bounds around the
 * stroke's dirty rect, crops, encodes to WebP (quality 1.0), and returns the
 * storage blob plus a transferable ImageBitmap of the cropped product (the
 * main thread warms its bitmap cache with it, skipping a blob decode).
 *
 * All utilities used here are Worker-safe (no DOM, no side effects).
 */

import { calculateContentBoundsFromImageData } from '@opengpex/editor/core/engine/utils/pixel-utils';
import { AA_MARGIN } from '@opengpex/editor/core/geometry/margins';
import { calculateContentHash } from '@opengpex/editor/core/helpers/hash';
import type { PaintBakeJob } from '../../protocol/jobs';
import type { PaintBakeResult } from '../../protocol/results';

export class PaintBakeHandler {
  async handle(job: PaintBakeJob): Promise<{ result: PaintBakeResult; transfer: Transferable[] }> {
    const {
      existingBitmap, existingLayerRect, strokeBitmap, strokeOffset,
      canvasSize, isNewLayer, strokeDirtyRect, existingLayerBounding,
    } = job;

    // ── Composite ──
    const compositeCanvas = new OffscreenCanvas(canvasSize.w, canvasSize.h);
    const compositeCtx = compositeCanvas.getContext('2d');
    if (!compositeCtx) throw new Error('Failed to get composite canvas context');

    if (existingBitmap && existingLayerRect) {
      compositeCtx.drawImage(existingBitmap, existingLayerRect.x, existingLayerRect.y);
      existingBitmap.close();
    }
    compositeCtx.globalCompositeOperation = 'source-over';
    compositeCtx.drawImage(strokeBitmap, strokeOffset?.x ?? 0, strokeOffset?.y ?? 0);
    strokeBitmap.close();

    // ── Content bounds detection ──
    let cropX: number, cropY: number, cropW: number, cropH: number;

    if (isNewLayer && strokeDirtyRect) {
      // Fast path: new layer has ONLY stroke content → stroke dirty rect IS content bounds
      // Pad the crop by the shared AA margin: the composite rasterization bleeds
      // ~half a pixel of coverage beyond analytic geometry (geometry/margins).
      cropX = Math.max(0, strokeDirtyRect.x - AA_MARGIN);
      cropY = Math.max(0, strokeDirtyRect.y - AA_MARGIN);
      const cropR = Math.min(canvasSize.w, strokeDirtyRect.x + strokeDirtyRect.w + AA_MARGIN);
      const cropB = Math.min(canvasSize.h, strokeDirtyRect.y + strokeDirtyRect.h + AA_MARGIN);
      cropW = cropR - cropX;
      cropH = cropB - cropY;
    } else if (strokeDirtyRect && !isNewLayer && existingLayerBounding && existingLayerRect) {
      // Existing layer: scan within expanded dirty rect union with existing layer bounds
      const drawX = existingLayerRect.x;
      const drawY = existingLayerRect.y;
      const existR = drawX + existingLayerBounding.w;
      const existB = drawY + existingLayerBounding.h;
      const strokeR = strokeDirtyRect.x + strokeDirtyRect.w;
      const strokeB = strokeDirtyRect.y + strokeDirtyRect.h;

      // Union of existing layer rect + stroke dirty rect (clamped to canvas)
      const scanX = Math.max(0, Math.floor(Math.min(drawX, strokeDirtyRect.x)) - AA_MARGIN);
      const scanY = Math.max(0, Math.floor(Math.min(drawY, strokeDirtyRect.y)) - AA_MARGIN);
      const scanR = Math.min(canvasSize.w, Math.ceil(Math.max(existR, strokeR)) + AA_MARGIN);
      const scanB = Math.min(canvasSize.h, Math.ceil(Math.max(existB, strokeB)) + AA_MARGIN);
      const scanW = scanR - scanX;
      const scanH = scanB - scanY;

      // Only scan the union region
      const regionImageData = compositeCtx.getImageData(scanX, scanY, scanW, scanH);
      const contentBounds = calculateContentBoundsFromImageData(regionImageData, scanW, scanH);

      // Offset back to canvas coordinates + the shared AA margin (geometry/margins)
      cropX = Math.max(0, scanX + contentBounds.x - AA_MARGIN);
      cropY = Math.max(0, scanY + contentBounds.y - AA_MARGIN);
      const cropR = Math.min(canvasSize.w, scanX + contentBounds.x + contentBounds.w + AA_MARGIN);
      const cropB = Math.min(canvasSize.h, scanY + contentBounds.y + contentBounds.h + AA_MARGIN);
      cropW = cropR - cropX;
      cropH = cropB - cropY;
    } else {
      // Fallback: no dirty rect available — full canvas scan
      const compositeImageData = compositeCtx.getImageData(0, 0, canvasSize.w, canvasSize.h);
      const contentBounds = calculateContentBoundsFromImageData(compositeImageData, canvasSize.w, canvasSize.h);
      cropX = Math.max(0, contentBounds.x - AA_MARGIN);
      cropY = Math.max(0, contentBounds.y - AA_MARGIN);
      const cropR = Math.min(canvasSize.w, contentBounds.x + contentBounds.w + AA_MARGIN);
      const cropB = Math.min(canvasSize.h, contentBounds.y + contentBounds.h + AA_MARGIN);
      cropW = cropR - cropX;
      cropH = cropB - cropY;
    }

    // ── Crop ──
    let finalCanvas: OffscreenCanvas;
    if (cropW < canvasSize.w || cropH < canvasSize.h) {
      finalCanvas = new OffscreenCanvas(cropW, cropH);
      const finalCtx = finalCanvas.getContext('2d')!;
      finalCtx.drawImage(compositeCanvas, cropX, cropY, cropW, cropH, 0, 0, cropW, cropH);
    } else {
      finalCanvas = compositeCanvas;
    }

    // ── Encode + bitmap + hash in parallel ──
    const [blob, bitmap] = await Promise.all([
      finalCanvas.convertToBlob({ type: 'image/webp', quality: 1.0 }),
      createImageBitmap(finalCanvas),
    ]);
    const hash = await calculateContentHash(blob);

    // Transfer bitmap back to main thread (zero-copy)
    const result: PaintBakeResult = { blob, bitmap, cropX, cropY, cropW, cropH, hash };
    return { result, transfer: [bitmap] };
  }
}
