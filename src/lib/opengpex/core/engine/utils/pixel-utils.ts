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
 * pixel-utils.ts — Pure utility functions for pixel processing.
 *
 * Extracted from v1 `PixelUtils.ts`. These are stateless, side-effect-free
 * functions that can be safely shared across main thread and Worker.
 *
 * Design rules:
 * - No external service dependencies.
 * - No DOM manipulation (beyond OffscreenCanvas which works in Workers).
 * - All functions are async where browser APIs require it.
 */

import { tellCanvas2dGamut } from '@opengpex/editor/core/color/gamut';
import { getLayerBoundingBox, getMultiRectUnion } from '@opengpex/editor/core/geometry/operators/space';
import { getLayerWorldMatrix } from '@opengpex/editor/core/geometry/operators/transform';
import type { Layer, LocalRect, WorldRect, WorldShape } from '@opengpex/editor/core/types';
import { gaussianKernelRadius } from '../gpu/shaders/gaussian';
import type { CompositedImage } from '../types';

/**
 * Compute SHA-256 hash of a Blob.
 * Used for content-addressable asset identification.
 */
export async function calculateHash(blob: Blob): Promise<string> {
  const arrayBuffer = await blob.arrayBuffer();
  const hashBuffer = await crypto.subtle.digest('SHA-256', arrayBuffer);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Convert an OffscreenCanvas to a Blob.
 * Works in both main thread and Worker contexts.
 */
export async function canvasToBlob(
  canvas: OffscreenCanvas,
  type = 'image/png',
  quality = 0.92,
): Promise<Blob> {
  return canvas.convertToBlob({ type, quality });
}

/**
 * Convert a display Blob or ImageBitmap to ImageData for CPU pixel inspection.
 * Ported from the retired `PixelResult.toImageData()`.
 */
export async function blobToImageData(
  source: Blob | ImageBitmap,
  colorSpace?: PredefinedColorSpace,
): Promise<ImageData> {
  const bitmap = source instanceof ImageBitmap ? source : await createImageBitmap(source);
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext('2d', colorSpace ? { colorSpace } : undefined)!;
  ctx.drawImage(bitmap, 0, 0);
  if (!(source instanceof ImageBitmap)) {
    bitmap.close();
  }
  return ctx.getImageData(0, 0, canvas.width, canvas.height, colorSpace ? { colorSpace } : undefined);
}

export const toImageData = blobToImageData;

/**
 * Transcode a Blob to another MIME format (e.g. PNG → WebP for thumbnails).
 */
export async function transcodeBlob(
  blob: Blob,
  type = 'image/webp',
  quality = 0.85,
): Promise<Blob> {
  if (blob.type === type) return blob;
  const bitmap = await createImageBitmap(blob);
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  return canvasToBlob(canvas, type, quality);
}

/**
 * Scan visible region of a bitmap (Content Bounds Detection).
 * Returns the tight bounding box of non-transparent pixels.
 *
 * Uses four-edge shrink algorithm with early exit for optimal performance:
 * - Top: scan rows top→down, stop at first row with any opaque pixel
 * - Bottom: scan rows bottom→up, stop at first row with any opaque pixel
 * - Left/Right: scan only within [top, bottom] range, with progressive narrowing
 *
 * Typical performance: 4K canvas with 20% stroke coverage → ~3-8ms (vs ~15ms full scan)
 */
export async function calculateContentBounds(bitmap: ImageBitmap): Promise<LocalRect> {
  const { width, height } = bitmap;
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', { alpha: true });
  if (!ctx) {
    return { x: 0, y: 0, w: width, h: height } as LocalRect;
  }

  ctx.drawImage(bitmap, 0, 0);
  const imageData = ctx.getImageData(0, 0, width, height);
  return calculateContentBoundsFromImageData(imageData, width, height);
}

/**
 * Calculate content bounds directly from ImageData (avoids extra bitmap/canvas allocation).
 *
 * Preferred when caller already has a canvas context available — call ctx.getImageData()
 * and pass it here to skip the intermediate ImageBitmap → OffscreenCanvas → drawImage round-trip.
 */
export function calculateContentBoundsFromImageData(
  imageData: ImageData,
  width: number,
  height: number,
): LocalRect {
  const data = imageData.data;

  // 1. Top → find first row with any opaque pixel
  let top = -1;
  topScan: for (let y = 0; y < height; y++) {
    const rowBase = y * width * 4;
    for (let x = 0; x < width; x++) {
      if (data[rowBase + x * 4 + 3] > 0) { top = y; break topScan; }
    }
  }

  // Fully transparent bitmap — return full canvas bounds
  if (top === -1) {
    return { x: 0, y: 0, w: width, h: height } as LocalRect;
  }

  // 2. Bottom → find last row with any opaque pixel
  let bottom = top;
  bottomScan: for (let y = height - 1; y > top; y--) {
    const rowBase = y * width * 4;
    for (let x = 0; x < width; x++) {
      if (data[rowBase + x * 4 + 3] > 0) { bottom = y; break bottomScan; }
    }
  }

  // 3. Left → scan only within [top, bottom] rows, progressively narrowing
  let left = width - 1;
  for (let y = top; y <= bottom; y++) {
    const rowBase = y * width * 4;
    for (let x = 0; x < left; x++) {
      if (data[rowBase + x * 4 + 3] > 0) { left = x; break; }
    }
  }

  // 4. Right → scan only within [top, bottom] rows, progressively narrowing
  let right = 0;
  for (let y = top; y <= bottom; y++) {
    const rowBase = y * width * 4;
    for (let x = width - 1; x > right; x--) {
      if (data[rowBase + x * 4 + 3] > 0) { right = x; break; }
    }
  }

  return {
    x: left,
    y: top,
    w: right - left + 1,
    h: bottom - top + 1,
    __brand: 'local',
  } as LocalRect;
}

/**
 * Trim transparent margins from a `CompositedImage`'s display bitmap.
 *
 * Ported from the retired `CompositeResult.trimmed()` OOP wrapper.
 * Only the 8-bit `displayBlob` is scanned/cropped —
 * `highDepthData`, if present, is dropped from the result, matching the
 * original's behavior (it never carried high-depth pixels through trimming either).
 *
 * Returns `null` when the image is fully transparent (no content to trim to).
 */
export async function trimTransparentMargins(
  image: CompositedImage,
  /**
   * Model clamp (contour/visibleShape contract): the trimmed plane may only
   * sit inside this canvas-space rect. The content scan is unchanged; the
   * resulting plane = content bbox ∩ clampRect — transparent content inside
   * the clamp stays in the plane instead of being cut away (e.g. a bitmap
   * mask erasure inside the selection), and the plane never shrinks below
   * the selection extent. Omit for the unrestricted behaviour.
   */
  clampRect?: { x: number; y: number; w: number; h: number },
): Promise<{ image: CompositedImage; offset: { x: number; y: number } } | null> {
  const canvasColorSpace = tellCanvas2dGamut(image.colorIdentity.gamut);
  const bitmap = await createImageBitmap(image.displayBlob);
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext('2d', { colorSpace: canvasColorSpace })!;
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const { data, width, height } = imageData;

  let top = height, bottom = 0, left = width, right = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const alpha = data[(y * width + x) * 4 + 3];
      if (alpha > 0) {
        if (y < top) top = y;
        if (y > bottom) bottom = y;
        if (x < left) left = x;
        if (x > right) right = x;
      }
    }
  }
  if (top > bottom || left > right) return null;

  let trimW = right - left + 1;
  let trimH = bottom - top + 1;
  if (clampRect) {
    // The plane IS the clamp window (canvas-space rect, integral): for cut
    // products the clamp is selection ∩ source extent + feather, and the
    // content bbox is proven to sit inside it — transparent areas within the
    // clamp (erased regions, source transparency) belong to the plane as
    // transparency instead of pulling it inward. Content scanned outside the
    // clamp (a caller passing a wrong extent) is DROPPED, not silently kept.
    const cx0 = Math.max(0, Math.round(clampRect.x));
    const cy0 = Math.max(0, Math.round(clampRect.y));
    const cx1 = Math.min(width, Math.round(clampRect.x + clampRect.w));
    const cy1 = Math.min(height, Math.round(clampRect.y + clampRect.h));
    if (cx1 > cx0 && cy1 > cy0 && left >= cx0 && top >= cy0
        && left + trimW <= cx1 && top + trimH <= cy1) {
      left = cx0;
      top = cy0;
      trimW = cx1 - cx0;
      trimH = cy1 - cy0;
    }
  }

  // High-depth track: slice the naked buffer with the SAME window as the
  // 8-bit display crop, so both tracks of the trimmed asset stay in register.
  // The naked buffer shares the display bitmap's dimensions by contract
  // (composite emits both tracks at the same size), which is what makes the
  // 8-bit-derived alpha bbox map 1:1 onto naked-pixel rows. The slice is
  // generic over the element type (Uint16Array / Float32Array) via the source
  // array's own constructor — no per-format branching. If a producer breaks
  // the dims contract, the track is DROPPED instead of sliced misaligned, and
  // the identity claims that referenced it (dataFormat, linear trc) are
  // stripped: the trimmed asset must never claim a truth that is not there.
  let highDepthData = image.highDepthData;
  let colorIdentity = image.colorIdentity;
  if (highDepthData) {
    const naked = sliceNakedBuffer(highDepthData, left, top, trimW, trimH, width, height);
    if (naked) {
      highDepthData = naked;
    } else {
      highDepthData = undefined;
      colorIdentity = { ...image.colorIdentity, dataFormat: undefined, trc: 'srgb-trc' };
    }
  } else if (image.colorIdentity.dataFormat) {
    // Identity claims a high-depth buffer that is absent (producer gap) — the
    // same honesty rule applies: strip the claim so the persisted light record
    // cannot send consumers hunting for a `dec:` payload that does not exist.
    colorIdentity = { ...image.colorIdentity, dataFormat: undefined, trc: 'srgb-trc' };
  }

  const trimmedCanvas = new OffscreenCanvas(trimW, trimH);
  const trimmedCtx = trimmedCanvas.getContext('2d', { colorSpace: canvasColorSpace })!;
  const trimmedBitmap = await createImageBitmap(imageData, left, top, trimW, trimH);
  trimmedCtx.drawImage(trimmedBitmap, 0, 0);
  trimmedBitmap.close();

  const displayBlob = await canvasToBlob(trimmedCanvas);

  return {
    image: {
      displayBlob,
      width: trimW,
      height: trimH,
      colorIdentity,
      highDepthData,
      bounds: { x: image.bounds.x + left, y: image.bounds.y + top, w: trimW, h: trimH },
    },
    offset: { x: left, y: top },
  };
}

/**
 * sliceNakedBuffer — crop a naked high-depth RGBA buffer to the given window,
 * row by row, preserving the source element type (Uint16Array or Float32Array)
 * via its own constructor. Returns `null` when the buffer's BYTE LENGTH does not
 * match the expected `fullW × fullH` display space — callers must drop the
 * high-depth track in that case rather than slice misaligned rows.
 */
export function sliceNakedBuffer(
  naked: Uint16Array | Float32Array,
  left: number,
  top: number,
  trimW: number,
  trimH: number,
  fullW: number,
  fullH: number,
): Uint16Array | Float32Array | null {
  // Byte-length guard (the naked buffer carries no dims of its own): a
  // wrong-sized payload would slice misaligned rows, so refuse instead.
  if (naked.length !== fullW * fullH * 4) return null;

  const ArrayCtor = naked.constructor as new (length: number) => Uint16Array | Float32Array;
  const trimmedData = new ArrayCtor(trimW * trimH * 4);
  for (let row = 0; row < trimH; row++) {
    const srcOffset = ((top + row) * fullW + left) * 4;
    trimmedData.set(naked.subarray(srcOffset, srcOffset + trimW * 4), row * trimW * 4);
  }
  return trimmedData;
}

/**
 * Trigger browser download of a Blob.
 */
export async function download(blob: Blob, name: string): Promise<void> {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

/**
 * Resolve the bake ROI for a composite over `layers` when the caller gave no
 * explicit roi: the per-layer bounding union, with each layer's box expanded
 * outward by its beyondSource halo radius (feather/blur). `null` only for an
 * empty layer list.
 *
 * Full-bleed physical rasters (`type === 'image' && nature !== 'logical'`)
 * keep 0 padding because their feather/blur clamps at the texture boundary;
 * logical fragments exclude `blur` so cut-away source pixels never leak.
 *
 * Performs NO integer snapping: the composite dispatcher snaps onto the
 * canvas texel lattice (same rationale as `unitedShapeOfLayers`).
 */
export function resolveCompositeBakeRoi(layers: readonly Layer[]): WorldShape | null {
  if (layers.length === 0) return null;

  const boxes: WorldRect[] = layers.map((layer) => {
    const box = getLayerBoundingBox(layer);
    const isBeyondSourceCapable =
      layer.type === 'vector' || (layer.type === 'image' && layer.nature === 'logical');
    if (!isBeyondSourceCapable) return box;

    let maxSigma = 0;
    for (const mask of layer.adjustMasks ?? []) {
      if (mask.enabled === false) continue;
      const adjustments = mask.grade?.adjustments;
      if (typeof adjustments?.edgeFeather === 'number' && adjustments.edgeFeather > 0) {
        maxSigma = Math.max(maxSigma, adjustments.edgeFeather);
      }
      if (layer.type === 'vector' && typeof adjustments?.blur === 'number' && adjustments.blur > 0) {
        maxSigma = Math.max(maxSigma, adjustments.blur);
      }
    }
    for (const mask of layer.vectorMasks ?? []) {
      if (mask.enabled !== false && typeof mask.feather === 'number' && mask.feather > 0) {
        maxSigma = Math.max(maxSigma, mask.feather);
      }
    }

    const padLogical = maxSigma > 0 ? Math.ceil(gaussianKernelRadius(maxSigma)) : 0;
    if (padLogical <= 0) return box;

    const m = getLayerWorldMatrix(layer);
    const scaleX = Math.hypot(m.a, m.b);
    const scaleY = Math.hypot(m.c, m.d);
    const padWorld = padLogical * Math.max(1, scaleX, scaleY);

    return {
      x: box.x - padWorld,
      y: box.y - padWorld,
      w: box.w + 2 * padWorld,
      h: box.h + 2 * padWorld,
    } as WorldRect;
  });

  const unionBox = getMultiRectUnion(boxes);
  if (!unionBox) return null;

  return {
    type: 'rect',
    rect: unionBox,
    __brand: 'world',
  } as WorldShape;
}

