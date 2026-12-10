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
 * Receives a transferable stroke ImageBitmap (either a new-layer stroke or a
 * pre-composed GPU overwrite product), crops when needed, encodes to WebP
 * (quality 1.0), and returns the storage blob plus a transferable ImageBitmap
 * of the cropped product (the main thread warms its bitmap cache with it,
 * skipping a blob decode).
 *
 * Deferred encoding (`deferBlobEncode`): the handler only PRODUCES a pending
 * handle and never schedules anything. The heavy synchronous costs (WebP
 * convertToBlob + content hash) are skipped; the ready bitmap is transferred
 * back immediately and a handle holding the encode source is parked in the
 * Worker-side registry under a `crypto.randomUUID`-minted id. Consumption is
 * MAIN-THREAD-DRIVEN, not Worker-scheduled: the dispatcher later sends an
 * explicit `ENCODE_DEFERRED` job (revoked assets are discarded by the
 * revoked before its turn), and the router takes the parked handle by id and
 * invokes `runDeferredEncode` directly — the same call-a-module-function
 * precedent as the ENSURE_ASSET route calling `workerCache`. No timers,
 * queues, or callbacks live anywhere in this module.
 *
 * 16-bit bakes (deep documents) ride the SAME parked mechanism: this handler
 * never learns that a truth exists — the naked float pixels stay on the main
 * thread and never land here, so the parked encode source is simply the 8-bit
 * GPU product the stroke produced, which is exactly the bytes the pen-up
 * screen showed. The depth gate lives entirely on the caller's side.
 *
 * All utilities used here are Worker-safe (no DOM, no side effects).
 */

import { calculateContentBoundsFromImageData } from '@opengpex/editor/core/engine/utils/pixel-utils';
import { AA_MARGIN } from '@opengpex/editor/core/geometry/margins';
import { calculateContentHash } from '@opengpex/editor/core/helpers/hash';
import type { PaintBakeJob } from '../../protocol/jobs';
import type { PaintBakeResult } from '../../protocol/results';

/**
 * One pending background encode parked by the handler in deferred mode.
 *
 * Handle lifecycle: the handler creates it (minting `id` via
 * `crypto.randomUUID`) and parks it in `deferredEncodes`; the main thread
 * later consumes it through the router — an `ENCODE_DEFERRED` job takes it
 * with `takeDeferredEncode` and feeds it to `runDeferredEncode`, which
 * consumes the source exactly once (the ENCODE_DEFERRED job takes it;
 * discard it). The id doubles as the result hash / `deferredEncodeId` so the
 * main thread can correlate the immediate bitmap hand-off with the bytes
 * that arrive later.
 */
export interface DeferredEncodeHandle {
  readonly id: string;
  /** Canvas sources convertToBlob directly; bitmap sources are drawn onto a
   *  fresh canvas first, then closed. */
  readonly source: OffscreenCanvas | ImageBitmap;
  readonly width: number;
  readonly height: number;
}

/** Worker-side registry of pending deferred encodes, keyed by handle id.
 *  Scheduling order is the MAIN THREAD's concern (its serial encode chain);
 *  this map is pure storage — one entry per parked stroke, taken at most
 *  once. */
const deferredEncodes = new Map<string, DeferredEncodeHandle>();

/**
 * Park a pending deferred encode in the Worker-side registry. The ONLY write
 * seam: the handler calls this right after minting the handle. Pure storage —
 * no scheduling, no callbacks (the handler purity contract holds).
 */
export function parkDeferredEncode(handle: DeferredEncodeHandle): void {
  deferredEncodes.set(handle.id, handle);
}

/**
 * Remove and return the pending handle for `id` (read-and-delete: consuming
 * is a one-shot transfer of ownership — a second take for the same id always
 * yields undefined, which is what makes double-execution structurally
 * impossible).
 */
export function takeDeferredEncode(id: string): DeferredEncodeHandle | undefined {
  const handle = deferredEncodes.get(id);
  deferredEncodes.delete(id);
  return handle;
}

/**
 * Encode one bitmap onto a fresh canvas of exactly `width`×`height` and
 * return its WebP blob (quality 1.0). Shared by the synchronous passthrough
 * encode and the deferred encode executor so both paths run the identical
 * OffscreenCanvas → drawImage → convertToBlob sequence. Throws when the 2D
 * context cannot be created.
 */
async function bitmapToWebpBlob(bitmap: ImageBitmap, width: number, height: number): Promise<Blob> {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Failed to get encode canvas context');
  ctx.drawImage(bitmap, 0, 0);
  return canvas.convertToBlob({ type: 'image/webp', quality: 1.0 });
}

/**
 * Execute one pending encode to completion. Pure executor: no scheduling, no
 * callbacks — invoked by the router when an `ENCODE_DEFERRED` job arrives.
 *
 * - ImageBitmap source: drawn onto a fresh canvas (the bitmap itself cannot
 *   convertToBlob) via the shared encode helper. The handle owns the clone's
 *   LAST reference, so `close` runs on EVERY exit path — a context failure, a
 *   drawImage throw, or an encode failure all still reach the finally and
 *   release the GPU memory deterministically.
 * - OffscreenCanvas source: converts directly; canvases have no close and are
 *   garbage-collected like any JS object.
 */
export async function runDeferredEncode(handle: DeferredEncodeHandle): Promise<Blob> {
  if (handle.source instanceof ImageBitmap) {
    try {
      return await bitmapToWebpBlob(handle.source, handle.width, handle.height);
    } finally {
      handle.source.close();
    }
  }
  return handle.source.convertToBlob({ type: 'image/webp', quality: 1.0 });
}

export class PaintBakeHandler {
  async handle(job: PaintBakeJob): Promise<{ result: PaintBakeResult; transfer: Transferable[] }> {
    // PRE-COMPOSED passthrough (GPU linear-composite track): the bitmap is
    // already the finished product at `rect` — encode verbatim, no compositing.
    if (job.preComposed) {
      return this.encodePreCroppedPassthrough(job.strokeBitmap, job.preComposed.rect, job.deferBlobEncode === true);
    }
    return this.handleCreateNewLayer(job);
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
    const { strokeBitmap, strokeOffset, canvasSize, strokeDirtyRect } = job;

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
      return this.encodePreCroppedPassthrough(strokeBitmap, strokeDirtyRect, job.deferBlobEncode === true);
    }

    const compositeCanvas = new OffscreenCanvas(canvasSize.w, canvasSize.h);
    const compositeCtx = compositeCanvas.getContext('2d');
    if (!compositeCtx) throw new Error('Failed to get composite canvas context');
    compositeCtx.drawImage(strokeBitmap, offX, offY);
    strokeBitmap.close();

    return this.cropAndEncode(compositeCanvas, compositeCtx, canvasSize, strokeDirtyRect, job.deferBlobEncode === true);
  }

  /**
   * PRE-CROPPED PASSTHROUGH — an independent encode branch, not a disguised
   * full-canvas composite: the incoming stroke bitmap is ALREADY the exact
   * `strokeDirtyRect`-sized, canvas-aligned product, so it encodes verbatim
   * at its own rect. No compositing, no crop, no margin, no bounds scan —
   * the caller's rect is the product rect, passed through unchanged.
   *
   * Deferred branch (16-bit bakes included — parked is the one deferred
   * mechanism for every depth): skips the encode canvas, the WebP
   * convertToBlob, and the content hash, but KEEPS the Worker-side encode
   * handle. A lightweight `createImageBitmap` clone of the stroke stays in
   * the Worker as the future encode source while the ORIGINAL bitmap
   * transfers back to the main thread untouched (not closed — the receiver
   * owns it for bitmap-cache warming). The handle parks under a
   * `crypto.randomUUID` id, which doubles as the result hash so the main
   * thread can correlate the two phases without paying for bytes that do not
   * exist yet. The Worker never sees a 16-bit bake's truth pixels — the
   * parked source is the 8-bit GPU product itself.
   */
  private async encodePreCroppedPassthrough(
    strokeBitmap: ImageBitmap,
    rect: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
    deferBlobEncode: boolean,
  ): Promise<{ result: PaintBakeResult; transfer: Transferable[] }> {
    if (deferBlobEncode) {
      // Lightweight Worker-side clone: GPU reference-counted, no pixel copy
      // into JS — this clone becomes the deferred handle's encode source while
      // the original bitmap leaves for the main thread immediately.
      const bgBitmap = await createImageBitmap(strokeBitmap);
      const id = crypto.randomUUID();
      parkDeferredEncode({ id, source: bgBitmap, width: rect.w, height: rect.h });
      const result: PaintBakeResult = {
        bitmap: strokeBitmap,
        cropX: rect.x,
        cropY: rect.y,
        cropW: rect.w,
        cropH: rect.h,
        hash: id,
        deferredEncodeId: id,
      };
      return { result, transfer: [strokeBitmap] };
    }

    const blob = await bitmapToWebpBlob(strokeBitmap, rect.w, rect.h);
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
   * Resolves the final AA-padded, canvas-clamped crop rect (scanning the full
   * canvas when `rawBounds` is null), crops the composite canvas, and encodes
   * the WebP blob, transferable ImageBitmap, and content hash.
   *
   * Deferred branch (16-bit bakes included): the bounds scan and the crop
   * into `finalCanvas` still run (the crop coordinates are required by the
   * result itself), but the convertToBlob + content-hash tail is skipped —
   * `finalCanvas` parks as the deferred handle's encode source and only the
   * lightweight bitmap snapshot of it transfers to the main thread.
   */
  private async cropAndEncode(
    compositeCanvas: OffscreenCanvas,
    compositeCtx: OffscreenCanvasRenderingContext2D,
    canvasSize: { w: number; h: number },
    rawBounds: { x: number; y: number; w: number; h: number } | null,
    deferBlobEncode: boolean,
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

    if (deferBlobEncode) {
      const bitmap = await createImageBitmap(finalCanvas);
      const id = crypto.randomUUID();
      parkDeferredEncode({ id, source: finalCanvas, width: cropW, height: cropH });
      const result: PaintBakeResult = {
        bitmap,
        cropX,
        cropY,
        cropW,
        cropH,
        hash: id,
        deferredEncodeId: id,
      };
      return { result, transfer: [bitmap] };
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
