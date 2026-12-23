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
import { encodeBarePng8 } from '@opengpex/editor/core/files/handlers/png/bare';
import { getLayerBoundingBox, getMultiRectUnion } from '@opengpex/editor/core/geometry/operators/space';
import { getLayerWorldMatrix } from '@opengpex/editor/core/geometry/operators/transform';
import type { Layer, LocalPoint, LocalRect, WorldRect, WorldShape } from '@opengpex/editor/core/types';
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

// ═══════════════════════════════════════════════════════════════════════════════
// Selection-mask family: rings → coverage → feather → API mask PNG
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * polygonToCoverage: compute a binary coverage map from polygon rings using
 * the even-odd fill rule (rings → coverage bytes on the layer-local pixel
 * grid). The scanline pass produces coverage BYTES (0/255), not an image —
 * the image-producing encoding step is the sibling `coverageToMask` below,
 * which wraps those bytes into the protocol mask PNG Blob one downstream AI
 * API expects. The output is a 0/255 binary coverage map, deliberately kept
 * apart from the layer-mask concept family used elsewhere in the editor.
 *
 * Output contract: a `Uint8Array` of exactly `width * height` entries where
 * 255 means the pixel center lies inside the filled region (area to
 * regenerate) and 0 means it lies outside (area to keep). Returns `null`
 * when there is nothing to rasterize (no rings) or the target has no extent
 * (`width <= 0` or `height <= 0`) — callers treat null as "no selection",
 * mirroring the existing canvas-based confinement rasterizer contract.
 *
 * Algorithm — crossing-parity scanline fill:
 * - Each pixel is sampled at its center: row `y` is classified by the
 *   horizontal line `yc = y + 0.5` and column `x` by `xc = x + 0.5`.
 *   Center sampling is deterministic and matches the canvas rasterization
 *   semantics the rest of the editor's selection visuals follow.
 * - For every ring edge `p0 -> p1` (rings are implicitly closed from the
 *   last point back to the first), the edge crosses the scanline when it
 *   spans `yc` under the half-open rule: count the crossing iff
 *   `(p0.y <= yc && p1.y > yc) || (p1.y <= yc && p0.y > yc)`. A vertex
 *   resting exactly on the scanline therefore counts for the edge going
 *   strictly downward through it but not for one merely touching it, so
 *   shared vertices are never double-counted and horizontal edges never
 *   count at all. This keeps the total crossing count per scanline even
 *   for any closed polygon.
 * - Crossing x positions `p0.x + (yc - p0.y) * (p1.x - p0.x) / (p1.y - p0.y)`
 *   are sorted ascending and paired consecutively (1st-2nd, 3rd-4th, ...).
 *   Under even-odd parity the pair boundaries alternate outside/inside, so
 *   each pair is one filled span. A pixel is covered when
 *   `xc >= spanStart && xc < spanEnd` — half-open spans make adjacent spans
 *   produced by touching polygons join without double-claiming the seam
 *   column and keep the fill independent of edge traversal order.
 *
 * Because classification depends only on crossing parity, ring winding
 * direction (CW vs CCW) does not affect the result, and inner rings
 * automatically carve holes out of outer rings. Rings with fewer than
 * 3 points cannot enclose area and are skipped. Rings partially or fully
 * outside the canvas simply contribute no in-bounds pixels; all writes are
 * clipped to `[0, width) x [0, height)`.
 *
 * Coordinates may be fractional (lasso/wand outlines are floats). Scanline
 * crossing positions are floats, but every comparison against them is an
 * exact `>=`/`<` — no epsilon is applied, so the fill is exact for any
 * integer coordinate input and stable under repeated runs.
 *
 * Accepts `LocalPolygon['rings']` exactly: branded `LocalPoint` points in
 * frame-local space, matching the coverage output whose pixel coordinates
 * are frame-local too (coverage rows/columns index the frame canvas directly).
 */
export function polygonToCoverage(
  rings: readonly (readonly LocalPoint[])[],
  width: number,
  height: number,
): Uint8Array | null {
  if (width <= 0 || height <= 0) return null;
  if (!rings || rings.length === 0) return null;

  const coverage = new Uint8Array(width * height);
  const crossings: number[] = [];

  for (let y = 0; y < height; y++) {
    const yc = y + 0.5;
    crossings.length = 0;

    for (const ring of rings) {
      if (!ring || ring.length < 3) continue;
      for (let i = 0; i < ring.length; i++) {
        const p0 = ring[i];
        const p1 = ring[(i + 1) % ring.length];
        // Half-open vertical-span test: exactly one of the two edges meeting
        // at a vertex on the scanline counts, and horizontal edges never do.
        const crosses =
          (p0.y <= yc && p1.y > yc) || (p1.y <= yc && p0.y > yc);
        if (!crosses) continue;
        const t = (yc - p0.y) / (p1.y - p0.y);
        crossings.push(p0.x + t * (p1.x - p0.x));
      }
    }

    if (crossings.length < 2) continue;
    crossings.sort((a, b) => a - b);

    // Pair consecutive crossings as filled spans. A stray unpaired crossing
    // can only come from degenerate (non-closed) input; it is ignored by the
    // loop bound rather than crashing or smearing the row.
    const rowBase = y * width;
    for (let k = 0; k + 1 < crossings.length; k += 2) {
      const spanStart = crossings[k];
      const spanEnd = crossings[k + 1];
      // First column whose center xc = x + 0.5 satisfies xc >= spanStart,
      // and first column satisfying xc >= spanEnd (exclusive bound).
      const start = Math.max(0, Math.ceil(spanStart - 0.5));
      const end = Math.min(width, Math.ceil(spanEnd - 0.5));
      for (let x = start; x < end; x++) {
        coverage[rowBase + x] = 255;
      }
    }
  }

  return coverage;
}

/**
 * coverageToMask: encode a coverage map as an 8-bit RGBA PNG Blob in the
 * pixel convention of ONE downstream API, selected by `channel`. This is the
 * second step of the two-step pipeline `polygonToCoverage -> coverageToMask`:
 * coverage bytes in, protocol mask image PNG out. The two conventions are
 * OPPOSITE encodings of the same coverage:
 *
 * - `'alpha'` — the OpenAI images/edits convention: TRANSPARENT pixels mark
 *   the area to regenerate and opaque pixels mark the area to keep.
 *   Per pixel: coverage 255 (selected) becomes RGBA (0, 0, 0, 0); coverage 0
 *   (keep) becomes RGBA (0, 0, 0, 255). The RGB of transparent pixels is
 *   ignored by the API; solid black is used anyway so the output is fully
 *   deterministic.
 *
 * - `'red'` — the ComfyUI LoadImageMask convention: WHITE pixels mark the
 *   area to regenerate and BLACK pixels mark the area to keep, with the
 *   image fully opaque so it loads as a normal picture. Per pixel:
 *   coverage 255 (selected) becomes RGBA (255, 255, 255, 255); coverage 0
 *   (keep) becomes RGBA (0, 0, 0, 255). Alpha is 255 everywhere because
 *   LoadImageMask samples a color channel of an ordinary image — a
 *   transparent pixel would not survive a lossy intermediate format. The
 *   `channel` value only shapes the RGBA bytes here; the downstream node
 *   later reads the RED channel of the decoded PNG.
 *
 * In BOTH conventions any value other than 255 is treated as keep, the
 * conservative direction — uncertain coverage never widens the regenerated
 * area. The canonical `polygonToCoverage` only emits 0/255.
 *
 * Output dimensions are exactly `width x height` (the source image size);
 * both downstream APIs require mask and image to share dimensions.
 *
 * WARNING: the two conventions are OPPOSITE — 'alpha' marks the regenerated
 * area with fully transparent pixels while 'red' marks it with opaque white
 * pixels. Passing the wrong channel (or feeding an 'alpha'-convention mask
 * to ComfyUI, or a 'red'-convention mask to OpenAI) silently inverts which
 * part of the image gets regenerated.
 */
export async function coverageToMask(
  coverage: Uint8Array,
  width: number,
  height: number,
  channel: 'alpha' | 'red',
): Promise<Blob> {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`coverageToMask: dimensions must be positive integers, got ${width}x${height}`);
  }
  if (coverage.length !== width * height) {
    throw new Error(
      `coverageToMask: coverage length ${coverage.length} does not match width*height ${width * height}`,
    );
  }

  const pixelCount = width * height;
  const rgba = new Uint8Array(pixelCount * 4);
  if (channel === 'alpha') {
    for (let i = 0; i < pixelCount; i++) {
      if (coverage[i] === 255) {
        // Selected: fully transparent (RGB stays 0). Alpha stays 0.
        continue;
      }
      // Kept: opaque black.
      rgba[i * 4 + 3] = 255;
    }
  } else {
    for (let i = 0; i < pixelCount; i++) {
      // Alpha is fully opaque for every pixel, selected or kept.
      rgba[i * 4 + 3] = 255;
      if (coverage[i] === 255) {
        // Selected: opaque white.
        rgba[i * 4] = 255;
        rgba[i * 4 + 1] = 255;
        rgba[i * 4 + 2] = 255;
      }
      // Kept: opaque black (channels already 0).
    }
  }

  // encodeBarePng8's Uint8Array<ArrayBufferLike> does not satisfy BlobPart's
  // stricter ArrayBuffer view constraint (TS 5.7+); the cast is safe.
  return new Blob([(await encodeBarePng8(rgba, width, height)) as BlobPart], {
    type: 'image/png',
  });
}

/**
 * featherCoverage: soften the edges of a binary coverage map so consumers
 * that blend against it get a gradual transition instead of a hard cut. The
 * primary consumer is the heal stroke: the regenerated patch's alpha is
 * multiplied by `coverage / 255`, so a hard 0/255 boundary shows a visible
 * seam wherever the regenerated pixels do not exactly match the original ones
 * at the selection edge; a feathered ramp blends the patch out over a few
 * pixels.
 *
 * Algorithm: a separable box filter (one horizontal + one vertical pass)
 * applied TWICE. Two box passes approximate a triangular / gaussian-like
 * falloff with a smooth monotonic ramp, stay fully deterministic (integer
 * running sums, nearest-integer rounding, bit-identical on every platform
 * and every repeat run), and need no canvas — pure arithmetic on bytes, so
 * it runs identically on the main thread, in workers, and in node-env tests.
 *
 * `radiusPx` is the box radius in pixels, i.e. the half-window of each pass;
 * the two passes together spread each 0/255 transition over roughly
 * `2 * radiusPx` pixels. It is clamped to
 * `[1, floor(min(width, height) / 2)]`; `radiusPx <= 0` (feather disabled)
 * returns an unchanged copy. Pixels farther than two radii from any 0/255
 * transition keep their exact value, and a uniform map maps to itself because
 * the edge-clamped box average of equal values is that value.
 *
 * Preconditions (NOT validated here — behavior outside them is undefined):
 * `width` and `height` are positive integers and `coverage.length` equals
 * `width * height`. Callers guarantee this by construction; the sole current
 * caller feeds the length-matched `polygonToCoverage` output after
 * null-checking it.
 *
 * Pure: reads `coverage`, returns a NEW `Uint8Array` of the same length; the
 * input is never mutated.
 */
export function featherCoverage(
  coverage: Uint8Array,
  width: number,
  height: number,
  radiusPx: number,
): Uint8Array {
  const out = new Uint8Array(coverage.length);
  if (!(radiusPx > 0)) {
    out.set(coverage);
    return out;
  }

  const radius = Math.max(1, Math.min(Math.floor(radiusPx), Math.floor(Math.min(width, height) / 2)));
  const passA = new Uint8Array(coverage.length);
  const passB = new Uint8Array(coverage.length);
  boxBlurPass(coverage, passA, width, height, radius, true);
  boxBlurPass(passA, passB, width, height, radius, false);
  boxBlurPass(passB, passA, width, height, radius, true);
  boxBlurPass(passA, out, width, height, radius, false);
  return out;
}

/**
 * One edge-clamped box-blur pass over a `width x height` byte map: the
 * sliding window covers `2*radius+1` pixels along each row (`horizontal`)
 * or column (vertical), indices outside the map replicate the nearest edge
 * pixel so borders blur against themselves instead of fading toward zero.
 * Accumulates integer sums and writes the nearest byte, keeping the result
 * bit-identical across platforms and repeat runs.
 */
function boxBlurPass(
  src: Uint8Array,
  dst: Uint8Array,
  width: number,
  height: number,
  radius: number,
  horizontal: boolean,
): void {
  const div = 2 * radius + 1;
  if (horizontal) {
    for (let y = 0; y < height; y++) {
      const base = y * width;
      let sum = 0;
      for (let k = -radius; k <= radius; k++) {
        sum += src[base + Math.min(Math.max(k, 0), width - 1)];
      }
      for (let x = 0; x < width; x++) {
        dst[base + x] = Math.round(sum / div);
        sum += src[base + Math.min(x + radius + 1, width - 1)] - src[base + Math.max(x - radius, 0)];
      }
    }
  } else {
    for (let x = 0; x < width; x++) {
      let sum = 0;
      for (let k = -radius; k <= radius; k++) {
        sum += src[Math.min(Math.max(k, 0), height - 1) * width + x];
      }
      for (let y = 0; y < height; y++) {
        dst[y * width + x] = Math.round(sum / div);
        sum +=
          src[Math.min(y + radius + 1, height - 1) * width + x] -
          src[Math.max(y - radius, 0) * width + x];
      }
    }
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// AI-result landing: encoded-image blob → canvas-sized asset pixels
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Fit an image blob onto a canvas of the given pixel size under the
 * shrink-only cover rule (CSS `object-fit: cover` semantics): uniformly scale
 * the image so it exactly covers the canvas — `scale = max` of the per-axis
 * canvas/image ratios, capped at 1, never upscaled — and crop away the
 * overflowing margin symmetrically, so the result is exactly
 * `canvasW × canvasH` with no letterboxing. Crop and shrink are ONE
 * nine-argument `drawImage` from the centered canvas-aspect sub-rectangle of
 * the source onto the full canvas: no intermediate canvas, single resample.
 *
 * When covering would require magnification (the max ratio exceeds 1 because
 * the image is smaller than the canvas), the image is returned verbatim at
 * its native size instead — same blob reference, no re-encode; partial cover
 * beats artificial upscaling. An image exactly the canvas size is returned
 * verbatim as well.
 *
 * Returns `{ blob, width, height, cropped }`: the blob to register as the
 * layer's asset, its exact pixel size (always equal to the landed layer's
 * bounding box), and whether the cover fit actually shrank and cropped
 * (`false` means the input came back verbatim, same reference, no re-encode).
 *
 * The returned width/height always equal the registered asset's pixel size:
 * an image layer's bounding box must equal its asset's pixel size because
 * image layers carry no display scaling, so size adaptation has to happen
 * here, on real pixels.
 *
 * Unlike the byte-math functions above, this helper is BROWSER-ONLY
 * (`createImageBitmap` / `OffscreenCanvas`) and cannot run under node tests;
 * its pixel behavior is covered on the real device. Integer rounding: the
 * source sub-rectangle size is computed first (`canvas / scale`, clamped to
 * the source bounds so float error cannot push it past a full axis), then the
 * centering offsets are derived from the already-rounded sizes and rounded;
 * `Math.round` rounds .5 up, so a leftover half-pixel of margin is cropped
 * from the top/left.
 */
export async function fitBlobToCanvas(
  blob: Blob,
  canvasW: number,
  canvasH: number,
): Promise<{ blob: Blob; width: number; height: number; cropped: boolean }> {
  const bitmap = await createImageBitmap(blob);
  try {
    const scale = Math.min(1, Math.max(canvasW / bitmap.width, canvasH / bitmap.height));
    if (scale === 1) {
      return { blob, width: bitmap.width, height: bitmap.height, cropped: false };
    }
    const srcW = Math.max(1, Math.min(bitmap.width, Math.round(canvasW / scale)));
    const srcH = Math.max(1, Math.min(bitmap.height, Math.round(canvasH / scale)));
    const srcX = Math.max(0, Math.round((bitmap.width - srcW) / 2));
    const srcY = Math.max(0, Math.round((bitmap.height - srcH) / 2));
    const canvas = new OffscreenCanvas(canvasW, canvasH);
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(bitmap, srcX, srcY, srcW, srcH, 0, 0, canvasW, canvasH);
    return {
      blob: await canvas.convertToBlob({ type: 'image/png' }),
      width: canvasW,
      height: canvasH,
      cropped: true,
    };
  } finally {
    bitmap.close();
  }
}

