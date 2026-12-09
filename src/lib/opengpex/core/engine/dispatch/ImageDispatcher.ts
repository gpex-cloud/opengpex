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
 * ImageDispatcher — unified dispatcher for the `image` namespace of PixelService.
 *
 * Consolidates the former DecodeDispatcher and ResampleDispatcher into a single
 * class that backs the entire `PixelService.image.*` surface:
 *   - loadBitmap / ensureBitmap / cacheBitmap (decode + cache)
 *   - imageData (pixel extraction)
 *   - resample (resize)
 *   - ensureAsset / evict (Worker cache lifecycle)
 *
 * Design:
 *   - Cache-first: returns from ImageBitmapCache on hit.
 *   - In-flight dedup: concurrent requests for the same src share one Worker job.
 *   - High-quality resample via Worker (bicubic interpolation).
 *
 * Architecture: facade → ImageDispatcher → WorkerBridge → Worker (DecoderHandler / ResampleHandler)
 */

import { imageBitmapCache } from '../sources/ImageBitmapCache';
import { WorkerBridge } from './bridge/WorkerBridge';
import { normalizeIdentity } from '@opengpex/editor/core/color/policy';
import type { ResampledImage } from '../types';
import type { PixelResultData, PaintBakeResult, PaintBakeHandoff } from '../protocol/results';
import type { PaintBakeJob } from '../protocol/jobs';
import type { AssetService, ColorIdentity, GamutId, Rect } from '@opengpex/editor/core/types';

/** Inferred type of the ImageBitmapCache singleton (class not exported — singleton pattern). */
type ImageBitmapCache = typeof imageBitmapCache;

/** Shape returned by Worker for BITMAP subType */
interface DecodeBitmapResult {
  bitmap: ImageBitmap;
}

export interface ResampleOptions {
  /** Exact target dimensions. Ignored when maxSize or scale is provided. */
  targetSize?: { w: number; h: number };
  /** Scale longest edge to this value, maintaining aspect ratio. Takes priority over targetSize. */
  maxSize?: number;
  /**
   * Uniform scale factor applied to the source's TRUE pixel dimensions.
   * The source size is resolved in-dispatcher (cache hit = zero cost, else a
   * decode round-trip), so callers never need to know src dimensions up front.
   * Takes priority over targetSize (but maxSize wins if both are set).
   */
  scale?: number;
  /**
   * Gamut of the source image (from the caller's light asset record). Threaded
   * through to the Worker so ResampleHandler picks the matching OffscreenCanvas
   * colorSpace instead of defaulting to sRGB and clamping wide-gamut sources.
   */
  sourceGamut?: GamutId;
  /**
   * Optional SOURCE-space crop window applied before scaling: when present,
   * `maxSize`/`scale` resolve against the RECT's dimensions (not the full
   * bitmap's), and the output shows only this window scaled to the target.
   * Absent → whole-image resample (legacy behavior).
   */
  targetRect?: Rect;
  /**
   * Terminal encode format of the output blob. Default 'image/png' (lossless —
   * resampleLayer's user-content contract). Thumbnails pass 'image/webp' so
   * the Worker emits the storage format directly and the content hash
   * describes the final artifact (no PNG encode/decode round-trip).
   */
  format?: 'image/png' | 'image/webp';
  /** Encoder quality for lossy formats. Default 0.92 (canvasToBlob's default). */
  quality?: number;
}

export class ImageDispatcher {
  private inflight = new Map<string, Promise<ImageBitmap>>();

  /**
   * Serial chain for deferred paint-bake encodes. Every deferred blobPromise
   * appends onto this chain, so only ONE `ENCODE_DEFERRED` request is ever in
   * flight on the Worker and queued encodes run strictly in stroke order. The
   * chain itself never rejects (each link catches), so one failed encode does
   * not poison the ones queued behind it.
   */
  private encodeChain: Promise<unknown> = Promise.resolve();

  constructor(
    private cache: ImageBitmapCache,
    private bridge: WorkerBridge,
    private assets: AssetService,
  ) {}

  // ════════════════════════════════════════════════════════════
  // Decode / Cache operations
  // ════════════════════════════════════════════════════════════

  /**
   * Get the shared bitmap (cache-first + in-flight dedup).
   *
   * Dedup mechanism: multiple callers requesting the same src concurrently
   * will only trigger a single DECODE Job. Common scenario: multiple components
   * mounting simultaneously, engine + merge both needing the same bitmap.
   */
  async loadBitmap(src: string): Promise<ImageBitmap> {
    // 1. Cache hit → return immediately
    const cached = this.cache.get(src);
    if (cached) return cached;

    // 2. In-flight dedup → reuse existing promise
    const existing = this.inflight.get(src);
    if (existing) return existing;

    // 3. Dispatch new DECODE job
    const promise = this.bridge
      .request<DecodeBitmapResult>({
        type: 'DECODE',
        subType: 'BITMAP',
        src,
      })
      .then((result) => {
        this.cache.set(src, result.bitmap);
        this.inflight.delete(src);
        return result.bitmap;
      })
      .catch((err: unknown) => {
        this.inflight.delete(src);
        throw err;
      });

    this.inflight.set(src, promise);
    return promise;
  }

  /**
   * Get a caller-owned clone (suitable for transfer to another Worker).
   * Near-zero cost — GPU-side refcount, not a full re-decode.
   */
  async ownedBitmap(src: string): Promise<ImageBitmap> {
    const shared = await this.loadBitmap(src);
    return createImageBitmap(shared);
  }

  /**
   * Ensure an asset is available in the Worker cache.
   * Called by EditorContext when AssetService registers/hydrates an asset.
   */
  /** DEV AUDIT (debt ⑧a): the worker-realm cachePerf counters live in the
   * worker's own module instance, unreachable from the main thread except
   * through this request. Read-only. */
  async workerCachePerf(): Promise<Record<string, number>> {
    return this.bridge.request<Record<string, number>>({ type: 'CACHE_PERF_SNAPSHOT' });
  }

  async ensureAsset(hash: string, blob: Blob): Promise<void> {
    await this.bridge.request<boolean>({
      type: 'ENSURE_ASSET',
      hash,
      blob,
    });
  }

  /**
   * Synchronous cache read + background fetch trigger.
   *
   * Returns the cached ImageBitmap if already decoded, otherwise kicks off
   * a background decode and returns undefined. Equivalent to the old
   * imageBitmapCache.getOrFetch() but exposed through the Dispatcher layer.
   *
   * Use case: BrushOverlay mask initialization on gesture hot-path where
   * awaiting is not acceptable.
   */
  ensureBitmap(src: string): ImageBitmap | undefined {
    const cached = this.cache.get(src);
    if (cached) return cached;
    // Fire-and-forget: start decode in background, cache will be populated
    // when the promise resolves. The caller should fall back to `await loadBitmap(src)`.
    this.loadBitmap(src).catch(() => { /* silent — caller handles fallback */ });
    return undefined;
  }

  /**
   * Extract raw RGBA pixel data from the Worker (zero main-thread blocking).
   *
   * Internally ensures the asset is decoded in Worker cache, then dispatches
   * an EXTRACT_PIXELS job that performs OffscreenCanvas → getImageData in the
   * Worker thread and transfers the ArrayBuffer back (zero-copy).
   *
   * @param hash - Content hash (AssetService ID / WorkerCache key).
   *              Callers MUST pass `layer.assetId`, NOT `layer.src` (blob URL).
   * @param rect - Optional crop region. Omit for full image extraction.
   */
  async imageData(hash: string, rect?: Rect): Promise<ImageData> {
    await this.ensureWorkerAssetReady(hash);

    const result = await this.bridge.request<{ data: ArrayBuffer; width: number; height: number }>({
      type: 'EXTRACT_PIXELS',
      src: hash,
      ...(rect && { rect }),
    });
    const uint8 = new Uint8ClampedArray(result.data);
    return new ImageData(uint8, result.width, result.height);
  }

  /**
   * Compute the full-resolution layer histograms via the Worker thread.
   *
   * Returns the raw transferred ArrayBuffer: five packed 256-bin segments
   * (r / g / b / luma / composite, see `core/color/histograms.ts` for
   * the layout). `PixelFacade` unpacks it into views. The computation runs
   * entirely in the Worker (no main-thread pixel iteration, no downsampling).
   *
   * @param hash - Content hash (AssetService ID / WorkerCache key).
   */
  async histogram(hash: string): Promise<ArrayBuffer> {
    await this.ensureWorkerAssetReady(hash);

    const result = await this.bridge.request<{ histogramBuffer: ArrayBuffer }>({
      type: 'HISTOGRAM',
      src: hash,
    });
    return result.histogramBuffer;
  }

  /**
   * Evict an asset from the Worker cache.
   * Called by EditorContext when AssetService releases/revokes an asset.
   */
  async evict(hash: string): Promise<void> {
    await this.bridge.request<boolean>({
      type: 'FORGET',
      hash,
    });
  }

  // ════════════════════════════════════════════════════════════
  // Resample operations
  // ════════════════════════════════════════════════════════════

  /**
   * Resample a source image to the specified target dimensions.
   *
   * Accepts either `targetSize` (exact) or `maxSize` (scale longest edge, maintain ratio)
   * or `scale` (uniform factor on the source's true pixel dimensions).
   * When `maxSize` / `scale` is provided, source dimensions are resolved from ImageBitmapCache
   * (cache hit = zero cost) or via loadBitmap (triggers Worker decode on miss).
   *
   * Uses high-quality bicubic interpolation in the Worker.
   * Returns a ResampledImage plain data object.
   */
  async resample(
    src: string,
    options: ResampleOptions | { w: number; h: number },
  ): Promise<ResampledImage> {
    let target: { w: number; h: number };
    let sourceGamut: GamutId | undefined;
    let targetRect: Rect | undefined;
    let format: 'image/png' | 'image/webp' | undefined;
    let quality: number | undefined;

    // Legacy overload: plain { w, h } object
    if ('w' in options && 'h' in options) {
      target = options as { w: number; h: number };
    } else {
      const opts = options as ResampleOptions;
      sourceGamut = opts.sourceGamut;
      targetRect = opts.targetRect;
      format = opts.format;
      quality = opts.quality;
      // With a crop window, maxSize/scale resolve against the RECT's own
      // dimensions — the thumbnail of a slice must fit maxSize by the slice's
      // aspect ratio, not the full shared asset's. Bitmap resolution stays
      // lazy: only maxSize/scale need it, targetSize does not.
      const bitmap = (opts.maxSize != null || opts.scale != null)
        ? (this.resolveSourceDimensions(src) ?? await this.loadSourceDimensions(src))
        : null;
      const extentW = targetRect ? targetRect.w : bitmap?.width ?? 0;
      const extentH = targetRect ? targetRect.h : bitmap?.height ?? 0;

      if (opts.maxSize != null) {
        const ratio = extentW / extentH;
        const ms = opts.maxSize;
        target = ratio > 1
          ? { w: Math.round(ms), h: Math.round(ms / ratio) }
          : { w: Math.round(ms * ratio), h: Math.round(ms) };
      } else if (opts.scale != null) {
        target = {
          w: Math.max(1, Math.round(extentW * opts.scale)),
          h: Math.max(1, Math.round(extentH * opts.scale)),
        };
      } else if (opts.targetSize) {
        target = opts.targetSize;
      } else {
        throw new Error('[ImageDispatcher] resample requires either targetSize, maxSize, or scale');
      }
    }

    const data = await this.dispatchResampleJob(src, {
      targetWidth: target.w,
      targetHeight: target.h,
      sourceGamut,
      targetRect,
      format,
      quality,
    });

    return {
      displayBlob: data.blob,
      width: data.width,
      height: data.height,
      // Worker gave no identity: fall back to the policy layer's weak-identity
      // normalizer (the same default `AssetService.register` applies) seeded
      // with the worker's own depth report — semantics identical to the
      // former inline `{gamut:'srgb', trc:'srgb-trc', bitDepth}` literal.
      colorIdentity: data.colorIdentity
        ?? normalizeIdentity({ bitDepth: (data.depth ?? 8) as ColorIdentity['bitDepth'] }),
      bounds: data.bounds,
      dimensions: { w: data.width, h: data.height },
      precomputedHash: data.hash,
      dprScale: data.dprScale,
      highDepthData: data.highDepthSource?.data,
    };
  }

  /**
   * Encode a paint-stroke increment (new-layer crop or pre-composed GPU
   * overwrite product) in the Worker (content bounds → crop → WebP encode →
   * hash), returning a two-phase PaintBakeHandoff. `strokeBitmap` is
   * TRANSFERRED (zero-copy, consumed by the job) — callers must not reuse it.
   *
   * Deferred jobs (`deferBlobEncode`) settle `blobPromise` when THIS
   * dispatcher later drives the encode: it sends `ENCODE_DEFERRED` (the
   * Worker encodes the parked handle and the blob rides the job's response).
   * Encodes are serialized on `encodeChain`, which yields the preemption
   * model: an encode request is only POSTED after the previous chain link
   * settles, so it always enters the Worker's event loop AFTER any hot-path
   * PAINT_BAKE that arrived in the meantime — background encodes can never
   * delay a gesture, and at most one encode is ever in flight on the Worker.
   * Non-deferred jobs resolve `blobPromise` with the synchronous blob
   * immediately and never touch the chain.
   */
  async paintBake(job: PaintBakeJob): Promise<PaintBakeHandoff> {
    const immediateResult = await this.bridge.request<PaintBakeResult>(job, [job.strokeBitmap]);
    const deferredId = immediateResult.deferredEncodeId;
    if (!deferredId) {
      // Protocol invariant: a non-deferred result ALWAYS carries the encoded
      // bytes — a missing blob is a broken response, never a legal state.
      if (!immediateResult.blob) {
        throw new Error('[ImageDispatcher] paintBake: non-deferred result is missing its blob');
      }
      return { immediateResult, blobPromise: Promise.resolve(immediateResult.blob) };
    }
    const blobPromise = this.encodeChain.then(
      () => this.encodeOneDeferred(deferredId),
      // A failed predecessor must not interrupt the queue: this link still
      // runs (its own guards decide whether to encode or skip).
      () => this.encodeOneDeferred(deferredId),
    );
    // Keep the chain itself permanently resolved — it is pure scheduling
    // state; the encode result (and its failure) belongs to `blobPromise`.
    this.encodeChain = blobPromise.catch(() => {});
    return { immediateResult, blobPromise };
  }

  // ── Private helpers ──

  /**
   * One link of the deferred encode chain: send `ENCODE_DEFERRED` for a
   * parked Worker handle, or drop it when the asset no longer exists.
   *
   * Cancellation short-circuit: an asset revoked before its turn would have
   * its blob discarded by the persist guards anyway — drop the parked handle
   * instead of paying the encode, and fail this blobPromise with a clear
   * reason (the persist side already settled via revoke; no waiter is harmed).
   */
  private async encodeOneDeferred(id: string): Promise<Blob> {
    if (!this.assets.get(id)) {
      void this.bridge.request({ type: 'DROP_DEFERRED', id }).catch(() => {});
      throw new Error(`[ImageDispatcher] deferred encode skipped: asset ${id} was revoked before its turn`);
    }
    return this.bridge.request<Blob>({ type: 'ENCODE_DEFERRED', id });
  }

  /**
   * Bring one content-hashed asset to a readable state in the Worker cache:
   * first gate on the AssetService persist (`ensureStored`), then warm the
   * Worker cache from the entry's display bytes when they exist.
   *
   * Deferred-window gate: for a deferred-registered paint asset the Worker
   * cache is still cold (its warm rides the commit-time onLoaded seam, once
   * the background WebP lands), so reading pixels without this gate would
   * fast-fail with "bitmap not found" mid-window. Awaiting disk-truth turns
   * that into "wait a moment, then get the correct result". For non-deferred
   * assets no persist is in flight — this resolves immediately at zero cost.
   *
   * Warm semantics: `AssetService.onLoaded → ensureAsset` warms WorkerCache
   * on register, but the bitmap may have been LRU-evicted during long
   * sessions, so the warm re-runs whenever display bytes exist —
   * `workerCache.ingest()` is idempotent (immediate no-op on cache hit). A
   * deferred-encode pool entry has NO display bytes yet — the warm is skipped
   * there; the commit-time onLoaded seam naturally re-warms the cache once
   * the encoded blob lands.
   */
  private async ensureWorkerAssetReady(hash: string): Promise<void> {
    await this.assets.ensureStored(hash);
    const entry = this.assets.get(hash);
    if (entry?.blob) {
      await this.ensureAsset(hash, entry.blob);
    }
  }

  /**
   * Send one RESAMPLE job, bridging the `paint:` virtual URL scheme.
   *
   * A deferred-registered paint bake owns a virtual `paint:${id}` src (its
   * URL stays stable across the deferred window and the commit), but the
   * Worker's ResampleHandler resolves sources with plain `fetch(src)` — a
   * virtual URL is unfetchable both mid-window (no bytes exist yet) and
   * after the commit (the pool URL STAYS `paint:` forever; there is no
   * ObjectURL to hand over). Bridge it: gate on the deferred persist, mint
   * a temporary ObjectURL over the committed blob, and send THAT as the job
   * src. try/finally guarantees the temporary URL is revoked on every path,
   * including a failed or rejected job. Non-`paint:` sources dispatch
   * unchanged.
   */
  private async dispatchResampleJob(
    src: string,
    job: {
      targetWidth: number;
      targetHeight: number;
      sourceGamut?: GamutId;
      targetRect?: Rect;
      format?: 'image/png' | 'image/webp';
      quality?: number;
    },
  ): Promise<PixelResultData> {
    if (!src.startsWith('paint:')) {
      return this.bridge.request<PixelResultData>({ type: 'RESAMPLE', src, ...job });
    }
    const assetId = src.slice('paint:'.length);
    // Deferred-window gate: wait until the background encode has landed (or
    // learn about its failure right here — the shared persist promise rejects).
    await this.assets.ensureStored(assetId);
    const blob = this.assets.get(assetId)?.blob;
    if (!blob) {
      throw new Error(`[ImageDispatcher] resample: deferred paint asset ${assetId} has no encoded bytes`);
    }
    const borrowedUrl = URL.createObjectURL(blob);
    try {
      return await this.bridge.request<PixelResultData>({ type: 'RESAMPLE', src: borrowedUrl, ...job });
    } finally {
      URL.revokeObjectURL(borrowedUrl);
    }
  }

  /** Sync probe: returns cached bitmap or null (zero cost). */
  private resolveSourceDimensions(src: string): ImageBitmap | null {
    return imageBitmapCache.get(src) ?? null;
  }

  /** Async fallback: triggers decode if not in cache. */
  private async loadSourceDimensions(src: string): Promise<ImageBitmap> {
    return this.loadBitmap(src);
  }
}
