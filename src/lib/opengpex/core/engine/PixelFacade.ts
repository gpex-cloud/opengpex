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
 * PixelFacade — the SINGLE external entry point for all pixel operations.
 *
 * Replaces v1 `createPixelService` (549 lines, 8 namespaces) with a thin
 * (<100 line) facade that delegates to specialized dispatchers.
 *
 * Architecture: external callers → PixelFacade → Dispatchers → Worker
 *
 * Design principles (from architecture doc):
 *   1. Main thread zero heavy computation
 *   2. Pure data boundaries (serializable descriptors across threads)
 *   3. Backend autonomy (degradation transparent to callers)
 *   4. Isomorphic rendering (painter shared between Worker and main thread)
 *   5. Unidirectional dependency (facade → dispatch → worker, no cycles)
 */

import { WorkerBridge } from './dispatch/bridge/WorkerBridge';
import { PERF_MON } from '@opengpex/editor/core/helpers/config';
import { cachePerfSnapshot } from './sources/cachePerf';
import { getGpuEngine } from './pipeline/WebGpuEngine';
import { ImageDispatcher } from './dispatch/ImageDispatcher';
import { CompositeDispatcher } from './dispatch/CompositeDispatcher';
import { ExportDispatcher } from './dispatch/ExportDispatcher';
import { SessionedDispatcher } from './dispatch/SessionedDispatcher';
import { CloneCompositeRunner } from './gpu/passes/CloneCompositeRunner';
import { CoverageSourceRunner } from './gpu/passes/CoverageSourceRunner';
import type { ExportRequest } from './dispatch/ExportDispatcher';
import { imageBitmapCache } from './sources/ImageBitmapCache';
import { highDepthCache } from './sources/HighDepthCache';
import { download, resolveCompositeBakeRoi } from './utils/pixel-utils';
import { unpackLayerHistogramBuffer } from '@opengpex/editor/core/color/histograms';
import type { LayerHistogramData } from '@opengpex/editor/core/color/histograms';
import type {
  CompositeRequest,
  CompositedImage,
  PaintingCompositeRequest,
  PaintingCompositeResult,
  SampledPixels,
} from './types';
import type { PaintBakeJob } from './protocol/jobs';
import type { PaintBakeHandoff } from './protocol/results';
import type { HighDepthSource } from './sources/HighDepthCache';
import type {
  PixelService,
  AssetService,
  Layer,
  LayerPoseOverride,
  Frame,
  Shape,
  WorldShape,
  LocalShape,
  Rect,
  GamutId,
} from '@opengpex/editor/core/types';
import { geometry } from '@opengpex/editor/core/geometry';
import { asWorldShape } from '@opengpex/editor/core/types';
import type {
  GpuIntRect,
  GpuSessionReadback,
  GpuSessionSetup,
  GpuSessionBatch,
} from './dispatch/SessionedDispatcher';
import type { ImageMetadata, FileService } from '@opengpex/editor/core/files';

export interface PixelFacadeDeps {
  assets: AssetService;
  bridge: WorkerBridge;
  files: FileService;
}

/**
 * createPixelFacade — Factory function creating the unified PixelService.
 *
 * Target: < 100 lines of facade logic (the rest is type annotations).
 * All real work is delegated to specialized dispatchers.
 */
export function createPixelFacade(deps: PixelFacadeDeps): PixelService {
  const { assets, bridge, files } = deps;

  // ── Dispatcher instances ──
  const imageDispatcher = new ImageDispatcher(imageBitmapCache, bridge, assets);
  // Internal composite runs on the main-thread GPU engine (no WorkerBridge).
  // `files` is injected directly so the dispatcher can call `files.recover` for
  // cold high-depth recovery — plain constructor DI, no post-construction setter.
  const compositeDispatcher = new CompositeDispatcher(assets, files);
  // Unified document export, symmetric to composite.
  const exportDispatcher = new ExportDispatcher(assets, files);
  // The GENERIC GPU-session dispatcher (lifecycle + registry wiring) —
  // sibling of Composite/Export/Image. The facade is the composition root:
  // this registerPassRunner block is the single authoritative inventory of
  // GPU session kinds; a new kind = its contract+runner pair under
  // gpu/passes/ plus one registration line here.
  const sessionDispatcher = new SessionedDispatcher();
  sessionDispatcher.registerPassRunner('clone-composite', new CloneCompositeRunner());
  sessionDispatcher.registerPassRunner('coverage-source', new CoverageSourceRunner());
  // Wire the engine's offscreen-source id resolution to the dispatcher
  // that mints the ids: `render.compositeOffscreen` parks a retained GPU
  // texture under an opaque string id here, and the engine resolves
  // (and takes ownership of) such an id when a GPU session adopts its
  // frozen input window — the raw texture never crosses to plugins.
  // ICC colour conversion (and all other vips-backed file transcoding) now lives
  // in the files-layer shared lib-vips worker (`core/files/shared/lib-vips.ts`).
  // The engine Worker no longer loads wasm-vips at all (20260912 migration).

  // ── (removed in v2) FilterDispatcher + FilterCache DI ──
  //
  // v1 wired `filterCache.initialize({ keyFn, normalizerFn, dispatchFn })` here
  // so a cache miss would fire a FILTER job at the Worker and notify subscribers
  // when the bitmap came back. The entire chain — FilterDispatcher →
  // WorkerBridge → FilterHandler → Canvas2dFilterBackend → filter2d — has been
  // deleted. Adjustments are shader state in v2: no descriptor
  // normalization, no cache key, no round-trip.

  // ── Wire AssetService lifecycle → Rendering cache warming/eviction ──
  //
  // AssetService handles registration + IDB persistence + pool lifecycle.
  // It knows nothing about rendering caches. These callbacks bridge the gap:
  //
  // onLoaded: Pre-warm ALL rendering caches so the asset renders immediately
  //   without a flash/decode delay on first frame:
  //   1. Worker-side: ensureAsset → ENSURE_ASSET job → workerCache.ingest (bitmapCache + blobCache)
  //   2. Main-thread: imageBitmapCache.warmFromBlob → decode blob → ImageBitmap
  //      cache, keyed by the asset id (the same key every internal reader uses)
  //   3. High-depth channel: the confirmed-persisted naked pixels ride the
  //      callback as BARE `highDepthData` (AssetService only rules "disk-backed
  //      or not" — the write-ordering authority; the ENGINE-side shape assembly
  //      lives here). Geometry + colour identity are read synchronously from the
  //      just-registered pool entry (register fires only after pool.set), so no
  //      IDB re-read is ever needed.
  //
  // onReleased: Evict from the Worker cache AND the high-depth channel when
  //   AssetService revokes the asset (GC).
  //
  // Note: source assets (noCache) never trigger onLoaded — they are stored
  // in IDB for lossless re-export only, never displayed or rendered.
  //
  // The bitmap cache keys on asset ids and resolves cold-miss bytes through
  // this same service — wire it here, beside the callbacks above, so the
  // asset→cache binding lives in one place.
  imageBitmapCache.wireAssets(assets);
  assets.setCallbacks({
    // Truth-persisted event: the storage layer confirmed a high-depth payload
    // landed on disk, so the pen-up pinned entry (cacheHighDepth) can
    // rejoin the byte-budget eviction pool. Idempotent: the sync paths never
    // pin in the first place (their warm already lands persisted).
    onStored: (assetId) => {
      highDepthCache.markPersisted(assetId);
    },
    onLoaded: (assetId, blob, highDepthData) => {
      imageDispatcher.ensureAsset(assetId, blob).catch(() => { /* non-fatal */ });
      imageBitmapCache.warmFromBlob(assetId, blob).catch(() => { /* non-fatal */ });
      if (highDepthData) {
        const meta = assets.getPooled(assetId);
        // dataFormat is guaranteed present whenever highDepthData is (a
        // storeDec failure degrades BOTH on the asset side) — guard anyway so
        // a malformed registration can never mint a half-identity cache entry.
        if (meta?.dataFormat) {
          highDepthCache.set(
            assetId,
            {
              data: highDepthData,
              width: meta.width,
              height: meta.height,
              dataFormat: meta.dataFormat,
            },
            { persisted: true },
          );
        }
      }
    },
    onReleased: (assetId) => {
      imageDispatcher.evict(assetId).catch(() => { /* non-fatal */ });
      highDepthCache.delete(assetId);
      // The painting-side wiring only unpins a deferred-encode bitmap when its
      // persist settles; a revoke (GC sweep / clear / force purge) landing
      // MID-window must release the pin too, or the bitmap leaks for the whole
      // session. Unknown keys are a silent no-op, so non-paint assets pay
      // nothing here. Key shape matches finalizeCommit's asset-id-keyed pin.
      imageBitmapCache.unpin(assetId);
    },
  });

  // ── DEV AUDIT (debt ⑧a): console hook for real-machine cache-perf sessions.
  // PERF_MON-gated; read via `await __gpexCachePerf()` in the page console.
  if (PERF_MON) {
    (globalThis as unknown as Record<string, unknown>).__gpexCachePerf = async () => ({
      main: cachePerfSnapshot(),
      worker: await imageDispatcher.workerCachePerf().catch(() => ({ error: 'worker unreachable' })),
    });
  }

  // ── External encoders registry ──
  const externalEncoders = new Map<
    string,
    (bitmap: ImageBitmap, options: { quality?: number; metadata?: ImageMetadata }) => Promise<Blob>
  >();

  const service: PixelService = {
    // ════════════════════════════════════════════════════════════
    // 1. Image namespace (decode + analyze + cache)
    // ════════════════════════════════════════════════════════════
    image: {
      /** Async load + decode → guaranteed ImageBitmap (cache-first, in-flight dedup). */
      async loadBitmap(assetId: string): Promise<ImageBitmap> {
        return imageDispatcher.loadBitmap(assetId);
      },
      /** Pre-warm cache from a Blob (no Worker round-trip). Use after bake/composite. */
      async cacheBitmap(assetId: string, blob: Blob): Promise<void> {
        await imageBitmapCache.warmFromBlob(assetId, blob);
      },
      /** Sync probe: returns cached bitmap or undefined (fires background decode on miss). */
      ensureBitmap(assetId: string): ImageBitmap | undefined {
        return imageDispatcher.ensureBitmap(assetId);
      },
      /** Extract raw RGBA ImageData via Worker (zero main-thread blocking). */
      async imageData(assetId: string, rect?: Rect): Promise<ImageData> {
        return imageDispatcher.imageData(assetId, rect);
      },
      /** Compute the full-resolution layer histograms via Worker (zero main-thread blocking). */
      async histogram(assetId: string): Promise<LayerHistogramData> {
        return unpackLayerHistogramBuffer(await imageDispatcher.histogram(assetId));
      },
      /** Resample (resize) an image. Accepts targetSize, maxSize, or scale. */
      async resample(assetId: string, options: { targetSize?: { w: number; h: number }; maxSize?: number; scale?: number; sourceGamut?: GamutId }) {
        return imageDispatcher.resample(assetId, options);
      },
      /** Clear all bitmap caches. */
      clearCache() {
        imageBitmapCache.clear();
      },
      /** Return a caller-owned clone suitable for postMessage transfer (GPU refcount, near-zero cost). */
      async acquireOwned(assetId: string): Promise<ImageBitmap | null> {
        return imageBitmapCache.acquireOwned(assetId);
      },
      /** Write a pre-decoded ImageBitmap directly into the cache (skip blob→decode). */
      writeBitmap(assetId: string, bitmap: ImageBitmap): void {
        imageBitmapCache.set(assetId, bitmap);
      },
      /**
       * Protect a cache entry from eviction (+1 refcount) while its encoded
       * bytes are not yet on disk (deferred-encode window). Pins guard against
       * eviction, not overwrite, and are honored before the entry exists.
       */
      pinBitmap(assetId: string): void {
        imageBitmapCache.pin(assetId);
      },
      /** Release one pinBitmap refcount (unknown keys are a silent no-op). */
      unpinBitmap(assetId: string): void {
        imageBitmapCache.unpin(assetId);
      },
      /** Two-phase paint-stroke commit (immediate bitmap + deferred-bytes promise). */
      async paintBake(job: PaintBakeJob): Promise<PaintBakeHandoff> {
        return imageDispatcher.paintBake(job);
      },
      /**
       * Cache the 16-bit truth bytes already in hand at pen-up.
       *
       * ORIGIN — this seam exists FOR the deferred mechanism, deliberately
       * NOT riding the onLoaded callback like every sync ingest path: a
       * deferred commit has no display bytes yet, and onLoaded requires them
       * to fire honestly (no bytes, no warm). The sync paths warm this same
       * cache through onLoaded (`persisted: true`, storeDec already durable);
       * here the disk truth is still pending, so the entry lands
       * `persisted: false` (pinned against eviction) until the asset side
       * confirms the disk truth via its `onStored` callback (see the
       * setCallbacks wiring above). Volatile-cache seam: the pool entry's
       * `dataFormat` gates the cache write (no identity, no entry); unknown
       * ids are a silent no-op.
       */
      cacheHighDepth(assetId: string, source: HighDepthSource): void {
        const meta = assets.getPooled(assetId);
        // Same guard as the onLoaded seam below: a malformed registration
        // must never mint a half-identity cache entry.
        if (meta?.dataFormat) {
          highDepthCache.set(assetId, source, { persisted: false });
        }
      },
      /**
       * Read-only borrow of an asset's hot bitmap (zero ownership — never
       * close or transfer the result). Pure cache probe keyed by the asset
       * id (the internal cache key space); undefined on miss, no background
       * fetch.
       */
      peekBitmap(assetId: string): ImageBitmap | undefined {
        return imageBitmapCache.get(assetId);
      },
    },

    // ════════════════════════════════════════════════════════════
    // 3. Render namespace (high-level composite APIs)
    // ════════════════════════════════════════════════════════════
    render: {
      async compositeFrame(frame: Frame, roi?: LocalShape): Promise<CompositedImage> {
        const layers = frame.layers.order
          .map(id => frame.layers.byId[id])
          .filter(l => !l.hostId && l.visible !== false && l.type !== 'group');

        const worldRoi: WorldShape = roi
          ? geometry.shape.localToWorldShape(roi, frame)
          : asWorldShape({ x: -frame.canvas.w / 2, y: -frame.canvas.h / 2, w: frame.canvas.w, h: frame.canvas.h });

        return compositeDispatcher.composite({ layers, roi: worldRoi, frame });
      },
      async compositeLayers(
        layers: Layer[],
        frame: Frame,
        roi?: Shape,
        options?: { poseOverrides?: Record<string, LayerPoseOverride> },
      ): Promise<CompositedImage> {
        // Bake ROI: with no explicit roi, use the pad-aware resolver — GPU
        // feather/blur lanes render a beyondSource halo past the bounding box
        // that the raw bbox union would clip off the baked asset. An explicit
        // roi keeps the caller's exact window verbatim.
        const effectiveRoi = roi
          ? geometry.shape.localToWorldShape(roi, frame)
          : resolveCompositeBakeRoi(layers);
        if (!effectiveRoi) throw new Error('Could not calculate bounding union');

        return compositeDispatcher.composite({
          layers,
          roi: effectiveRoi,
          frame,
          ...(options?.poseOverrides ? { poseOverrides: options.poseOverrides } : {}),
        });
      },
      async compositeResizedLayers(layers: Layer[], frame: Frame, outputSize: { w: number; h: number }): Promise<CompositedImage> {
        // Same pad-aware bake ROI as compositeLayers: the resized bake must
        // keep the beyondSource halo (feather/blur) the raw bbox union clips.
        const effectiveRoi = resolveCompositeBakeRoi(layers);
        if (!effectiveRoi) throw new Error('Could not calculate bounding union');

        return compositeDispatcher.composite({ layers, roi: effectiveRoi, frame, outputSize });
      },
      registerEncoder(mimeType, encoder) {
        externalEncoders.set(mimeType, encoder);
        return () => { externalEncoders.delete(mimeType); };
      },
      /**
       * Pure-memory pixel capture — the WebGPU colour sampler /
       * mosaic hot path. Skips `canvasToBlob`/`blobToImageData` AND the terminal
       * encode: returns the raw premultiplied-linear readback for the caller to
       * decode per-sample via `sampleGpuRawData`.
       */
      capture: (
        frame: Frame,
        opts: { layers: Layer[]; roi?: WorldShape; scale?: number },
      ): Promise<SampledPixels> => {
        return compositeDispatcher.capture(frame, opts);
      },
      /**
       * Composite a layer subset into a RETAINED GPU texture parked under an
       * opaque string id (symmetric with `capture`: same synthetic-frame
       * composite path, but the result never leaves the GPU and never
       * crosses this facade as a raw texture). The caller owns the ID:
       * pass it to `pixels.session.attach` to adopt the texture
       * into a live GPU session, or to `releaseOffscreen` to discard it.
       * Null when WebGPU is unavailable.
       */
      compositeOffscreen: (
        frame: Frame,
        opts: { layers: Layer[]; roi?: WorldShape },
      ): Promise<{ sourceId: string; region: Rect } | null> => {
        return compositeDispatcher.compositeOffscreen(frame, opts);
      },
      /**
       * Release a still-hosted offscreen render id (idempotent — an
       * id already adopted by a GPU session is a no-op here; the
       * session's own teardown owns the texture from that point). Routed
       * through the engine's registry hand-out (the volatile family owns the
       * hosted map).
       */
      releaseOffscreen: (sourceId: string): void => {
        compositeDispatcher.releaseOffscreen(sourceId);
      },
      /**
       * The filter preview window's per-tick GPU-direct render (see
       * CompositeDispatcher.renderSidePreview): the crop-window subset
       * composite presented straight onto the drawer's aux canvas through the
       * swapchain's own present terminal — zero readback, engine device only.
       */
      renderSidePreview: (
        frame: Frame,
        opts: { layers: Layer[]; roi: WorldShape; canvas: HTMLCanvasElement | OffscreenCanvas },
      ): Promise<{ width: number; height: number } | null> => {
        return compositeDispatcher.renderSidePreview(frame, opts);
      },
      subscribeSidePreview: (listener: () => void): (() => void) => {
        const unsubBitmap = imageBitmapCache.subscribe(listener);
        const unsubHighDepth = highDepthCache.subscribe(listener);
        return () => {
          unsubBitmap();
          unsubHighDepth();
        };
      },
      export: (request: ExportRequest) => {
        return exportDispatcher.export(request);
      },
      /** Premultiplied-linear internal composite, dual-track un-premultiplied exit. */
      compositePainting: (request: PaintingCompositeRequest): Promise<PaintingCompositeResult | null> => {
        return compositeDispatcher.compositePainting(request);
      },
    },

    // ════════════════════════════════════════════════════════════
    // 4. Sessions namespace (the generic GPU-session gate)
    // ════════════════════════════════════════════════════════════
    /**
     * The generic GPU-session gate (see the PixelService contract): pass
     * work routes by the setup's `kind` through the dispatcher's pass-runner
     * registry. Deliberately a sub-service and NOT part of the IEngine
     * contract: tool-specific session hosting lives behind this facade so
     * plugins never touch the engine singleton or a raw GPUTexture — the
     * input window arrives as the `compositeOffscreen` string id and is
     * resolved (and adopted) engine-side.
     */
    session: {
      /** Create the GPU accumulation host for one session (idempotent). */
      begin: (previewId: string, setup: GpuSessionSetup): void => {
        sessionDispatcher.begin(previewId, setup);
      },
      /**
       * Adopt a `compositeOffscreen` result as the session's frozen input
       * window: the engine resolves `sourceId`, takes ownership of the
       * texture, and covers the canvas-space `region`. An invalid id or
       * a session that already retired resolves to an immediate engine-side
       * release (the texture cannot leak through either path).
       */
      attach: (previewId: string, sourceId: string, region: GpuIntRect): void => {
        sessionDispatcher.attach(previewId, sourceId, region);
      },
      /** Dispatch one ordered work batch (encodes the GPU passes). */
      submit: (previewId: string, batch: GpuSessionBatch): void => {
        sessionDispatcher.submit(previewId, batch);
      },
      /** Pen-up readback of the accumulated straight-linear pixels. */
      read: (previewId: string, rect: GpuIntRect): Promise<GpuSessionReadback | null> => {
        return sessionDispatcher.read(previewId, rect);
      },
      /**
       * Tear the session down (accumulators + input window + registry
       * entry). Idempotent. Cancel/failure/zero-stroke paths MUST call this —
       * the RenderController's frame-end backstop only fires for ids that
       * were published into the render bridge, so an unpublished session
       * would otherwise leak its textures.
       */
      end: (previewId: string): void => {
        sessionDispatcher.end(previewId);
      },
    },

    // ════════════════════════════════════════════════════════════
    // 5. Utils namespace
    // ════════════════════════════════════════════════════════════
    utils: {
      download,
    },

    // ════════════════════════════════════════════════════════════
    // 6. System namespace (read-only engine/device diagnostics)
    // ════════════════════════════════════════════════════════════
    system: {
      // GPU info service. Reads the resident
      // main-thread engine singleton synchronously — no cross-thread pipeline.
      // See `GpuInfo` for the WebGPU "no true VRAM total" contract.
      gpuInfo: () => getGpuEngine().getGpuInfo(),
    },

    // ════════════════════════════════════════════════════════════
    // 8. Unified composite pipeline entry point
    // ════════════════════════════════════════════════════════════
    composite: (request: CompositeRequest): Promise<CompositedImage> => {
      return compositeDispatcher.composite(request);
    },

  };

  return service;
}
