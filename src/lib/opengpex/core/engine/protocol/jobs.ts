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
 * jobs.ts — Declarative job descriptors sent from main thread to Worker.
 *
 * All fields must be structured-clone compatible (no functions, no DOM refs).
 * Transferable fields (Blob, ArrayBuffer) are annotated for the bridge to extract.
 */

import type { GamutId } from '@opengpex/editor/core/types';

// ─── ResampleJob ───

export interface ResampleJob {
  type: 'RESAMPLE';
  src: string;
  targetWidth: number;
  targetHeight: number;
  /**
   * Gamut of the source image, resolved by the caller (light asset record).
   * Drives the OffscreenCanvas `colorSpace` so wide-gamut sources aren't
   * silently clamped to sRGB during resample. Absent → handler defaults to 'srgb'.
   */
  sourceGamut?: GamutId;
  /**
   * Optional SOURCE-space crop window applied before scaling (9-arg drawImage):
   * the output shows only `targetRect`, scaled to targetWidth×targetHeight.
   * Absent → the whole image is resampled (legacy behavior). Lets a thumbnail
   * be cut from a slice of a LARGER shared asset in the Worker instead of a
   * main-thread decode (paste's "New Frame" path).
   */
  targetRect?: { x: number; y: number; w: number; h: number };
  /**
   * Terminal ENCODE format of the output blob. Default 'image/png' (lossless —
   * the fidelity contract of resampleLayer's user-content bakes). Thumbnails
   * pass 'image/webp' to get their storage format straight from the Worker's
   * canvas, skipping a PNG encode + decode + re-encode round-trip in the
   * caller (and making the content hash describe the FINAL artifact).
   */
  format?: 'image/png' | 'image/webp';
  /** Encoder quality for lossy formats. Default 0.92 (canvasToBlob's default). */
  quality?: number;
}

// ─── DecodeJob ───

/**
 * Fetch → decode → cache in WorkerCache → transfer bitmap to main thread.
 */
export interface DecodeJob {
  type: 'DECODE';
  subType: 'BITMAP';
  src: string;
}

// ─── EnsureAssetJob ───

export interface EnsureAssetJob {
  type: 'ENSURE_ASSET';
  hash: string;
  blob: Blob;
}

// ─── ForgetJob ───

export interface ForgetJob {
  type: 'FORGET';
  hash: string;
}

// ─── ExtractPixelsJob ───

export interface ExtractPixelsJob {
  type: 'EXTRACT_PIXELS';
  src: string;         // content hash (WorkerCache key)
  rect?: { x: number; y: number; w: number; h: number };  // optional crop region
}

// ─── HistogramJob ───

/**
 * Compute the full-resolution layer histograms in the Worker thread.
 * Returns a single packed ArrayBuffer (5 × 256 × 4 B) holding per-channel
 * r/g/b, per-pixel Rec.601 luma, and the composite r+g+b sum (Photoshop's
 * Levels dialog "RGB" channel histogram). Segment layout + pack/unpack live
 * in `core/color/histograms.ts`.
 */
export interface HistogramJob {
  type: 'HISTOGRAM';
  src: string;  // content hash (WorkerCache key)
}

/** DEV AUDIT (debt ⑧a): dump the worker-realm cachePerf counters to the
 * main thread. Read-only; harmless in production (unused there). */
export interface CachePerfSnapshotJob {
  type: 'CACHE_PERF_SNAPSHOT';
}

// ─── PaintBakeJob ───

/**
 * Encode a freshly painted new-layer stroke increment (or a pre-composed GPU
 * overwrite product) in the Worker: detect content bounds around the stroke's
 * dirty rect, crop, and encode the product to its storage blob — all off the
 * main thread (WebP encode measured 80-220ms on the main thread, which is
 * per-stroke latency on the gesture hot path).
 *
 * Consumers: every retouch-family stroke (heal/mosaic/clone/blur/sharpen),
 * the dab brush stroke, and programmatic paint commits (Remove Dust / Inpaint).
 * `strokeBitmap` is TRANSFERRED (zero-copy, consumed by the job).
 */
export interface PaintBakeJob {
  type: 'PAINT_BAKE';
  /** The stroke's own pixels (or pre-composed product). Transferred. */
  strokeBitmap: ImageBitmap;
  /** Canvas-space origin where `strokeBitmap` draws. */
  strokeOffset: { x: number; y: number };
  /** Document canvas dimensions (composite workspace). */
  canvasSize: { w: number; h: number };
  /** New layer → the crop window is the padded stroke dirty rect (fast path). */
  isNewLayer: boolean;
  /** Tight bounding box of all processed stroke blocks (null = full scan). */
  strokeDirtyRect: { x: number; y: number; w: number; h: number } | null;
  /**
   * PRE-COMPOSED passthrough switch (GPU linear-composite track): when
   * present, `strokeBitmap` IS the already-composited product (the engine's
   * `compositePainting` output, transferred) and the job skips every compositing
   * / crop branch — it runs the verbatim passthrough encode at `rect`. No
   * master rides the job (the 16-bit track stays on the main thread).
   */
  preComposed?: { rect: { x: number; y: number; w: number; h: number } };
  /**
   * Deferred blob encoding (8-bit documents, Phase 1): when true the handler
   * skips the synchronous WebP encode and the content hash entirely — the two
   * dominant costs of a paint bake (measured 47-152ms) — and instead returns
   * the ready bitmap immediately plus a Worker-side deferred-encode handle
   * (see `PaintBakeResult.deferredEncodeId`). The bytes are produced later
   * when the main thread sends the follow-up ENCODE_DEFERRED job carrying
   * that same id. 16-bit documents keep this unset (Phase 2): their commits
   * still encode synchronously.
   */
  deferBlobEncode?: boolean;
}

// ─── DeferredEncodeJob ───

/**
 * Main-driven background encode of one parked paint-bake handle (correlated
 * by `id`). The dispatcher sends this only after the previous deferred encode
 * settled (a serial main-thread chain), so the Worker holds at most one
 * encode in flight and hot-path PAINT_BAKE jobs naturally overtake queued
 * background encodes.
 */
export interface DeferredEncodeJob {
  type: 'ENCODE_DEFERRED';
  /** Handle id minted by the PAINT_BAKE handler (equals the result hash). */
  id: string;
}

// ─── DropDeferredJob ───

/**
 * Discard one parked handle WITHOUT encoding — sent when the asset was
 * revoked before its turn, so the Worker registry cannot leak the bitmap
 * (the handle owns the last ImageBitmap reference).
 */
export interface DropDeferredJob {
  type: 'DROP_DEFERRED';
  /** Handle id minted by the PAINT_BAKE handler (equals the result hash). */
  id: string;
}

// ─── Job union ───

export type Job =
  | ResampleJob
  | DecodeJob
  | EnsureAssetJob
  | ForgetJob
  | ExtractPixelsJob
  | HistogramJob
  | CachePerfSnapshotJob
  | PaintBakeJob
  | DeferredEncodeJob
  | DropDeferredJob;
