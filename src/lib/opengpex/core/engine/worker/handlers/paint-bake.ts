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
    // PRE-COMPOSED passthrough (GPU linear-composite track): the bitmap is
    // already the finished product at `rect` — encode verbatim, no compositing
    // on either branch.
    if (job.preComposed) {
      return this.encodePreCroppedPassthrough(job.strokeBitmap, job.preComposed.rect);
    }
    return job.isNewLayer ? this.handleCreateNewLayer(job) : this.handleOverwriteLayer(job);
  }

  /**
   * New-layer path: no existing layer to composite against.
   *
   * Two sub-cases:
   * 1. Pre-cropped integral box (e.g. offscreen GPU dab bake or the retouch
   *    stamp session readback): the caller already finalized the AA-padded,
   *    canvas-clamped rect — the PRE-CROPPED PASSTHROUGH branch encodes the
   *    bitmap directly, with no full-canvas OffscreenCanvas allocation and
   *    no crop scan. The caller's rect IS the product rect, verbatim.
   * 2. Canvas-sized stroke buffer (e.g. first retouch stroke): crop directly
   *    to `strokeDirtyRect ± AA_MARGIN` (or fall back to a full-canvas bounds
   *    scan when no dirty rect was supplied).
   */
  private async handleCreateNewLayer(job: PaintBakeJob): Promise<{ result: PaintBakeResult; transfer: Transferable[] }> {
    const { existingBitmap, strokeBitmap, strokeOffset, canvasSize, strokeDirtyRect } = job;
    existingBitmap?.close();

    const offX = strokeOffset?.x ?? 0;
    const offY = strokeOffset?.y ?? 0;
    if (
      strokeDirtyRect &&
      Number.isInteger(strokeDirtyRect.x) &&
      Number.isInteger(strokeDirtyRect.y) &&
      Number.isInteger(strokeDirtyRect.w) &&
      Number.isInteger(strokeDirtyRect.h) &&
      strokeDirtyRect.x >= 0 &&
      strokeDirtyRect.y >= 0 &&
      strokeDirtyRect.x + strokeDirtyRect.w <= canvasSize.w &&
      strokeDirtyRect.y + strokeDirtyRect.h <= canvasSize.h &&
      offX === strokeDirtyRect.x &&
      offY === strokeDirtyRect.y &&
      strokeBitmap.width === strokeDirtyRect.w &&
      strokeBitmap.height === strokeDirtyRect.h
    ) {
      return this.encodePreCroppedPassthrough(strokeBitmap, strokeDirtyRect);
    }

    const compositeCanvas = new OffscreenCanvas(canvasSize.w, canvasSize.h);
    const compositeCtx = compositeCanvas.getContext('2d');
    if (!compositeCtx) throw new Error('Failed to get composite canvas context');
    compositeCtx.drawImage(strokeBitmap, offX, offY);
    strokeBitmap.close();

    return this.cropAndEncode(compositeCanvas, compositeCtx, canvasSize, strokeDirtyRect);
  }

  /**
   * PRE-CROPPED PASSTHROUGH — an independent encode branch, not a disguised
   * full-canvas composite: the incoming stroke bitmap is ALREADY the exact
   * `strokeDirtyRect`-sized, canvas-aligned product, so it encodes verbatim
   * at its own rect. No compositing, no crop, no margin, no bounds scan —
   * the caller's rect is the product rect, passed through unchanged.
   */
  private async encodePreCroppedPassthrough(
    strokeBitmap: ImageBitmap,
    rect: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
  ): Promise<{ result: PaintBakeResult; transfer: Transferable[] }> {
    const encodeCanvas = new OffscreenCanvas(rect.w, rect.h);
    const encodeCtx = encodeCanvas.getContext('2d');
    if (!encodeCtx) throw new Error('Failed to get encode canvas context');
    encodeCtx.drawImage(strokeBitmap, 0, 0);
    const blob = await encodeCanvas.convertToBlob({ type: 'image/webp', quality: 1.0 });
    const hash = await calculateContentHash(blob);
    const result: PaintBakeResult = {
      blob,
      bitmap: strokeBitmap,
      cropX: rect.x,
      cropY: rect.y,
      cropW: rect.w,
      cropH: rect.h,
      hash,
    };
    return { result, transfer: [strokeBitmap] };
  }

  /**
   * Overwrite-layer path: composites the new stroke over the existing layer's
   * bitmap in 2D, scans the union bounds (or lets cropAndEncode fall back to a
   * full-canvas scan when no dirty rect is provided), crops, and encodes.
   */
  private async handleOverwriteLayer(job: PaintBakeJob): Promise<{ result: PaintBakeResult; transfer: Transferable[] }> {
    const {
      existingBitmap, existingLayerRect, strokeBitmap, strokeOffset,
      canvasSize, strokeDirtyRect, existingLayerBounding,
    } = job;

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

    let contentBounds: { x: number; y: number; w: number; h: number } | null = null;
    if (strokeDirtyRect && existingLayerBounding && existingLayerRect) {
      const drawX = existingLayerRect.x;
      const drawY = existingLayerRect.y;
      const scanX = Math.max(0, Math.floor(Math.min(drawX, strokeDirtyRect.x)) - AA_MARGIN);
      const scanY = Math.max(0, Math.floor(Math.min(drawY, strokeDirtyRect.y)) - AA_MARGIN);
      const scanR = Math.min(canvasSize.w, Math.ceil(Math.max(drawX + existingLayerBounding.w, strokeDirtyRect.x + strokeDirtyRect.w)) + AA_MARGIN);
      const scanB = Math.min(canvasSize.h, Math.ceil(Math.max(drawY + existingLayerBounding.h, strokeDirtyRect.y + strokeDirtyRect.h)) + AA_MARGIN);
      const scanW = scanR - scanX;
      const scanH = scanB - scanY;

      const regionImageData = compositeCtx.getImageData(scanX, scanY, scanW, scanH);
      const localBounds = calculateContentBoundsFromImageData(regionImageData, scanW, scanH);
      contentBounds = {
        x: scanX + localBounds.x,
        y: scanY + localBounds.y,
        w: localBounds.w,
        h: localBounds.h,
      };
    }

    return this.cropAndEncode(compositeCanvas, compositeCtx, canvasSize, contentBounds);
  }

  /**
   * Resolves the final AA-padded, canvas-clamped crop rect (scanning the full
   * canvas when `rawBounds` is null), crops the composite canvas, and encodes
   * the WebP blob, transferable ImageBitmap, and content hash.
   */
  private async cropAndEncode(
    compositeCanvas: OffscreenCanvas,
    compositeCtx: OffscreenCanvasRenderingContext2D,
    canvasSize: { w: number; h: number },
    rawBounds: { x: number; y: number; w: number; h: number } | null,
  ): Promise<{ result: PaintBakeResult; transfer: Transferable[] }> {
    const bounds = rawBounds ?? calculateContentBoundsFromImageData(
      compositeCtx.getImageData(0, 0, canvasSize.w, canvasSize.h),
      canvasSize.w,
      canvasSize.h,
    );
    const cropX = Math.max(0, bounds.x - AA_MARGIN);
    const cropY = Math.max(0, bounds.y - AA_MARGIN);
    const cropR = Math.min(canvasSize.w, bounds.x + bounds.w + AA_MARGIN);
    const cropB = Math.min(canvasSize.h, bounds.y + bounds.h + AA_MARGIN);
    const cropW = cropR - cropX;
    const cropH = cropB - cropY;

    let finalCanvas: OffscreenCanvas;
    if (cropW < canvasSize.w || cropH < canvasSize.h) {
      finalCanvas = new OffscreenCanvas(cropW, cropH);
      const finalCtx = finalCanvas.getContext('2d')!;
      finalCtx.drawImage(compositeCanvas, cropX, cropY, cropW, cropH, 0, 0, cropW, cropH);
    } else {
      finalCanvas = compositeCanvas;
    }

    const [blob, bitmap] = await Promise.all([
      finalCanvas.convertToBlob({ type: 'image/webp', quality: 1.0 }),
      createImageBitmap(finalCanvas),
    ]);
    const hash = await calculateContentHash(blob);

    const result: PaintBakeResult = { blob, bitmap, cropX, cropY, cropW, cropH, hash };
    return { result, transfer: [bitmap] };
  }
}
