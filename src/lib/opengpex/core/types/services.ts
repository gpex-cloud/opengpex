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

import type {
  CompositeRequest,
  CompositedImage,
  PaintingCompositeRequest,
  PaintingCompositeResult,
  ResampledImage,
  SampledPixels,
  GpuInfo,
} from '../engine/types';
import type { PaintBakeJob } from '../engine/protocol/jobs';
import type { PaintBakeHandoff } from '../engine/protocol/results';
import type { HighDepthSource } from '../engine/sources/HighDepthCache';
import type {
  GpuIntRect,
  GpuSessionReadback,
  GpuSessionSetup,
  GpuSessionBatch,
} from '../engine/dispatch/SessionedDispatcher';
import type { LayerHistogramData } from '../color/histograms';
import type { AssetStoreAuditEntry } from '../storage/asset/AssetService';

import {
  Frame,
  Layer,
  AdjustmentState,
  CurvesState,
  LevelsState,
  ChannelMixState,
  ColorBalanceState,
  VectorMask,
  BitmapMask,
  LayerBlendMode,
} from './models';
import {
  Dimensions, Shape, LocalShape, WorldShape, GamutId, Rect
} from './primitives';
import type { LayerPoseOverride } from './geometry';
import { EditorData } from './state';
import type { ImageMetadata, EncodeSource, GainMapData } from '../files/types';
import type { ImageAssetPayload } from '../storage/asset/AssetStore';
// ColorIdentity is NOT re-exported from here: its definition moved to
// `./primitives` (the colour vocabulary home) and the barrel already exports
// it via `export * from './primitives'` — re-exporting it here too would make
// the barrel's star exports ambiguous.
import type { AssetEntry } from '../storage/asset/AssetStore';
import type { InMemAsset, AssetBundle, DeferredAssetInput } from '../storage/asset/AssetService';
import type { ImageAssetInput } from '../storage/asset/AssetStore';
import type { GpexAssetManifest } from '../helpers/gpex-format';

export type { AssetEntry, InMemAsset, AssetBundle, DeferredAssetInput };
export type { ImageAssetInput } from '../storage/asset/AssetStore';

// ═══════════════════════════════════════════════════════════════════════════
// Frame command contracts — .gpex project container
//
// The payload/result shapes of `adv.gpex.pack` / `adv.gpex.unpack`. They live
// here, not next to the command implementation, because `types/actions.ts` and
// `state/useEditorStore.ts` both need them and neither may import upwards from
// `core/advanced/commands/*`.
// ═══════════════════════════════════════════════════════════════════════════

/**
 * FrameExportResult — what `StateStorage.export` hands the .gpex container
 * writer. Beyond the 8-bit display blobs it carries everything needed to
 * reproduce the project losslessly:
 *   - `assets`     display bitmaps keyed by AUTHORITATIVE asset id;
 *   - `manifest`   per-asset geometry + colour identity + provenance;
 *   - `rawBlobs`   category-② source files, keyed (and thereby deduplicated)
 *                  by content hash — a multi-page import ships one copy;
 *   - `decBuffers` category-③ bake products' naked high-depth pixels, keyed by
 *                  asset id; nothing else can regenerate those.
 */
export interface FrameExportResult {
  state: unknown;
  assets: Record<string, Blob>;
  manifest: GpexAssetManifest;
  rawBlobs: Record<string, Blob>;
  decBuffers: Record<string, Uint16Array | Float32Array>;
}

/**
 * FrameUnpackPayload — the full contents of a .gpex payload ZIP, as consumed
 * by the `adv.gpex.unpack` command. Everything past `assetBlobs` is optional
 * so legacy containers (state.json + assets/ only) still load.
 */
export interface FrameUnpackPayload {
  state: unknown;
  /** `assets/{id}` — 8-bit display bitmaps, keyed by AUTHORITATIVE asset id. */
  assetBlobs: Record<string, Blob>;
  /** `raw/{fileHash}` — original source files, deduplicated by content hash. */
  rawBlobs?: Record<string, Blob>;
  /** `dec/{id}.bin` — bake products' naked high-depth pixels. */
  decBuffers?: Record<string, Uint16Array | Float32Array>;
  /** `assets-manifest.json` — absent in legacy containers. */
  manifest?: GpexAssetManifest;
  replaceId?: string;
  switchFrame?: boolean;
}

// ═══════════════════════════════════════════════════════════════════════════
// Frame command contracts — export to file
//
// The payload/result shapes of `adv.frame.export.encode`. `FrameExportEncode-
// Config` is the core half of the plugin-local `ExportConfig`
// (ImageInfoDrawer/protocols.ts), which `extends` it with UI-only fields; a
// caller passes its own config object as-is and core never imports a plugin
// type. Keep it FLAT — one interface, fields grouped by comment section — so
// the value shape stays a plain bag the encoder can read directly.
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Encode-time export config. A new format's knobs get their own comment
 * section below; every field here must be forwarded by
 * `commands/frame/export.ts` or it is silently dropped before the encoder.
 */
export interface FrameExportEncodeConfig {
  // ─── Container — apply to every output format ─────────────────────────
  /** Output MIME type, e.g. `'image/png'`. */
  format: string;
  /** 0-100 UI slider; the JPEG/WebP/AVIF CONTAINER quality. */
  quality?: number;
  /** Carry the source's EXIF block into the output. */
  keepExif?: boolean;
  /** Pending DPI override; `0`/omitted = use the frame's own dpi. */
  dpi?: number;

  // ─── Colour — drives the egest decision and ICC attachment ────────────
  /**
   * Desired OUTPUT gamut. When omitted the command defaults it to the
   * DOCUMENT's own gamut, which keeps plain sRGB docs on the identity path.
   */
  targetGamut?: GamutId;
  /** PNG/TIFF output bit depth; defaults to 16 when the source is high-depth. */
  exportBitDepth?: 8 | 16;
  /** Force-embed (or force-suppress) the ICC profile, overriding the decision. */
  embedIccOverride?: boolean;

  // ─── TIFF — read only when `format === 'image/tiff'` ──────────────────
  tiffCompression?: 'none' | 'lzw' | 'zip' | 'jpeg';
  /**
   * Quality (1-100) of the JPEG codec INSIDE a TIFF; only used when
   * `tiffCompression === 'jpeg'`. Distinct from `quality`, which is the
   * container quality of a standalone JPEG/WebP/AVIF.
   */
  tiffJpegQuality?: number;
  tiffPredictor?: 'none' | 'horizontal' | 'float';
  /** Emit a BigTIFF (64-bit offsets) instead of classic TIFF. */
  tiffBigtiff?: boolean;
  /** Write tiled rather than stripped layout. */
  tiffTile?: boolean;
  tiffTileWidth?: number;
  tiffTileHeight?: number;

  // ─── PNG — read only when `format === 'image/png'` ────────────────────
  /** Deflate level: 0 = none/fastest, 6 = default, 9 = max/slowest. */
  pngCompression?: 0 | 6 | 9;
}

// ─── Export command payload / result ───────────────────────────────────────

export interface FrameExportEncodePayload {
  exportWidth: number;
  exportHeight: number;
  /** Clip rect (world/local); undefined = the full frame. */
  region?: Rect;
  config: FrameExportEncodeConfig;
}

export interface FrameExportEncodeResult {
  blob: Blob;
  filename: string;
}

export interface WorkerResult {
  blob?: Blob;
  bitmap?: ImageBitmap;
  hash?: string;
}

export interface LayerItemForWorker {
  hash: string;
  boundingRect: Dimensions;
  visibleShape?: LocalShape;
  opacity: number;
  blendMode?: LayerBlendMode;
  fill?: number;
  /**
   * Layer type — forwarded from `Layer.type` so the Worker merger can
   * dispatch non-bitmap layers (color → fillRect) without a bitmap.
   * Defaults to `'image'` when absent (backward-compatible).
   * Color layers skip bitmap lookup entirely.
   */
  type?: 'image' | 'color' | 'text';
  /** Layer metadata — forwarded from `Layer.metadata`. */
  metadata?: { [key: string]: unknown };
  adjustments?: AdjustmentState;
  /**
   * Advanced tone-adjustment state.
   *
   * These three fields are forwarded to `worker/handlers/merger.ts` so the export
   * layer loop can reproduce the on-screen grade. Any missing field on the
   * exported layer produces an unfiltered output — every producer site MUST copy
   * these when it builds a `LayerItemForWorker`.
   *
   * ⚠️ v2 status: the ON-SCREEN grade is evaluated on the GPU (`adjust.wgsl`)
   * from `AdjustmentDesc[]`, not by any CPU descriptor chain. These fields remain
   * the EXPORT-side carrier only; unifying export onto the same compiled
   * RenderGraph (so "preview === export" is structural rather than reproduced) is
   * still future work.
   *
   * Kept as optional plain JSON (not `Pick<Layer, ...>`) so producers
   * don't have to import the full Layer union just to satisfy the type.
   */
  curves?: CurvesState;
  levels?: LevelsState;
  channelMix?: ChannelMixState;
  colorBalance?: ColorBalanceState;
  vectorMasks?: VectorMask[];
  bitmapMasks?: BitmapMask[];
  matrix: {
    a: number; b: number; c: number; d: number; tx: number; ty: number;
  };
  dprScale?: number;
}

/**
 * AssetRef: Lightweight reference to a registered asset.
 * Returned by `assets.register()` and `PixelResult.toAsset()`.
 * Contains just enough info for callers to use the asset (set on layer, build visibleShape, etc.).
 *
 * No URL is carried: registration is storage, not UI — mint a preview
 * ObjectURL on demand via `assets.getObjectURL(assetId)`, and key everything
 * internal off `assetId`.
 */
export interface AssetRef {
  assetId: string;
  dimensions: { w: number; h: number };
}

/**
 * AssetInfo: Public read-only view of an in-memory asset (excludes GC-private
 * state — `owners`, `lastUsedAt`). Renamed from `AssetEntryInfo` — `Entry` +
 * `Info` was a redundant doubled suffix. Extends the shared `AssetEntry` base
 * (geometry + colour identity + display blob), so consumers of this DTO see
 * the same colour identity as the persisted and in-memory shapes. `url`
 * inherits the pool entry's lazy preview-URL semantics: `undefined` until a
 * UI surface minted one.
 */
export interface AssetInfo extends AssetEntry {
  url?: string;
  state: string;
}

/**
 * AssetService: Physical asset management and lifecycle service (Domain: Assets)
 * Core responsibilities: Blob-to-Hash mapping, IDB storage, ObjectURL management, reference-counting GC.
 */
export interface AssetService {
  /** Registers asset: computes content hash, creates an InMemAsset, and persists a StoredAsset. Always triggers rendering cache pre-warm. */
  register: (input: ImageAssetInput) => Promise<AssetRef>;
  /** Stores a raw source blob, returns its content hash. Returns undefined if rawBlob is null/undefined. */
  storeRaw: (rawBlob: Blob | undefined | null) => Promise<string | undefined>;
  /**
   * Persists the deferred 16-bit paint-commit TRUTH pixels (bare TypedArray)
   * under `brew:${assetId}` — the dedicated key space for the high-depth
   * paint-bake background chain (bare TypedArray payload, whole assetId key,
   * no fileHash prefix). This is the ONLY public channel-scoped write on the
   * interface: the synchronous path's `dec:` write is an internal of
   * `register`/`storeBundle`.
   *
   * Write ordering: callers MUST complete this call BEFORE any write that lets
   * the light record claim `dataFormat` — on the deferred path, before
   * `commitDeferred` persists the record. If this call fails, the caller
   * reports the failure to `commitDeferred` via its `highDepthPersisted` option
   * instead of writing a record that promises pixels no one can recover.
   */
  storeBrew: (assetId: string, data: Uint16Array | Float32Array) => Promise<void>;
  /** Reads a raw source blob (original imported file) by id, or null. Facade over the storage singleton (symmetry with storeRaw). */
  getRaw: (id: string) => Promise<Blob | null>;
  /**
   * Returns the asset's high-depth truth pixels as a BARE `Uint16Array` (f16
   * bit patterns) or `Float32Array`, or null when none is recoverable.
   *
   * The unified truth accessor for every high-depth reader: routes the
   * heavy-payload read through the light record's `hdChannel` field (pool
   * entry first, persisted record on a pool miss) — `'brew'` reads the
   * deferred paint-truth channel, `'dec'` or an absent field reads the
   * decoded channel. One deterministic dispatch, zero probing. Callers
   * reassemble a `HighDepthSource` using geometry + colour identity from the
   * same record; a null return when `dataFormat` said a truth should exist is
   * a persist failure / mis-GC to warn on, not a silent degrade.
   */
  getHD: (id: string) => Promise<Uint16Array | Float32Array | null>;
  /**
   * Injects asset: directly stores under a caller-provided id (PixelResult bake
   * output, or a high-depth import repointing its base layer at the source hash),
   * bypassing hash calculation. Takes the same single-input `ImageAssetInput` shape as
   * `register` and returns the same `AssetRef` shape — full signature symmetry
   * between the two registration paths.
   */
  inject: (assetId: string, input: ImageAssetInput) => Promise<AssetRef>;
  /**
   * Registers a paint bake DEFERRED (pen-up hot path): creates the pool entry
   * memory-only with `blob: undefined` and no URL — no IDB write, no
   * ObjectURL, no onLoaded. The in-memory bitmap is the only pixel copy
   * during this window. `id` is caller-minted (a UUID — brush bakes have no
   * content-dedup scenario, so the hot path skips SHA-256). Land the bytes
   * later with `commitDeferred`.
   */
  registerDeferred: (input: DeferredAssetInput) => AssetRef;
  /**
   * Lands the background-encoded display bytes for a deferred bake: backfills
   * the pool entry (the `assetId` key stays stable for existing layer records
   * / cache keys), persists the light record to IDB, and fires `onLoaded`.
   * Resolves immediately as a no-op when the asset was revoked in the meantime
   * (no orphan blob is persisted). On a revoke racing the IDB write, the just
   * written record is removed before resolve.
   *
   * `options.highDepthPersisted` (default true) is the caller's verdict on
   * whether the truth pixels reached the store before this call; `false`
   * strips `dataFormat`/`hdChannel` from BOTH the pool entry and the
   * persisted record (the display proxy still lands and works — the record
   * just never claims a truth nobody can recover).
   */
  commitDeferred: (id: string, blob: Blob, options?: { highDepthPersisted?: boolean }) => Promise<void>;
  /**
   * Settles a deferred bake as FAILED (encode error). The pool entry survives
   * (its in-memory bitmap is still the only pixel copy — no white screen);
   * the failure is surfaced to the user by the upper layer.
   */
  failDeferred: (id: string, err: unknown) => void;
  /**
   * Resolves when the asset has a persisted record (or never will): shares the
   * in-flight deferred persist's promise, or resolves immediately when none is
   * in flight. Awaiters gate on disk-truth without polling.
   */
  ensureStored: (id: string) => Promise<void>;
  /** Synchronous probe: is a deferred persist still in flight for this id? */
  isDeferring: (id: string) => boolean;
  /** Aggregate probe for the beforeunload guard: true while ANY deferred persist is in flight. */
  hasPendingPersists: () => boolean;
  /**
   * One-shot ingest of a single image asset payload (the Golden Path): register
   * the display asset, store the shared raw source blob, and warm the high-depth
   * cache if the payload carries pre-decoded naked pixels. Takes the general
   * `ImageAssetPayload` contract — both file-decode's `DecodedImage` (which
   * extends it) and engine composite bake's `CompositedImage` converge on this
   * one call. `sourceBlob` is shared across all pages of a multi-page decode —
   * pass it once (e.g. only on the first page) to avoid redundant re-hashing.
   */
  storeBundle: (page: ImageAssetPayload, sourceBlob?: Blob | null) => Promise<AssetBundle>;

  /** Sync pool-only probe; bytes go through `getBlob`. */
  getPooled: (assetId: string) => InMemAsset | undefined;
  /**
   * Synchronous UI-preview resolution, mint-on-first-use: cached ObjectURL,
   * or mint ONE from the entry's display blob and cache it (idempotent per
   * entry, revoked with it). `undefined` for unknown ids and while bytes are
   * still in flight (deferred-encode window) — never a fabricated placeholder.
   * Pairs with `listen` in a `useSyncExternalStore` so preview surfaces
   * self-heal when a deferred commit lands.
   */
  getObjectURL: (assetId: string) => string | undefined;
  /** Registers a listener for pool-state changes a preview renderer reacts to (register / deferred commit-fail / revoke / hydrate); returns the listener-removal function. */
  listen: (cb: () => void) => () => void;
  /** Read-only blob resolution for the renderer's bitmap cache: pool first, persisted store fallback. */
  getBlob: (id: string) => Promise<Blob | undefined>;
  withSession: <T>(task: () => Promise<T>) => Promise<T>;
  sweep: (activeIds: Set<string>, force?: boolean) => void;
  hydrate: (activeIds: Set<string>) => Promise<void>;
  clear: () => void;
  getPool: () => Record<string, InMemAsset>;
  /** Store-level audit (diagnostics): light metadata for EVERY persisted entry incl. raw:/dec:, independent of the session pool. */
  auditStore: () => Promise<AssetStoreAuditEntry[]>;
  /**
   * On-demand preview URL for one persisted store entry (diagnostics).
   * Ownership split: a `raw:` result is a one-shot ObjectURL the caller
   * revokes; a `display` result is the pool's shared cached preview (never
   * caller-revoked); `dec:` is null. Unhydrated display entries report null.
   */
  getAssetPreviewUrl: (key: string) => Promise<string | null>;
  /** Purge every persisted entry NOT protected by the given document-referenced ids (over-broad protection; store-key scan reaches unhydrated entries). */
  purgeOrphans: (referencedIds: Set<string>) => Promise<{ removed: number; bytes: number }>;
  /** Wire lifecycle callbacks (engine layer subscribes to asset events). `highDepthData` rides only when the ingest path confirmed a successful `storeDec` persistence — the write-ordering authority stays on the asset side. `onStored` fires after a high-depth truth payload (`dec:`/`brew:`) is CONFIRMED written to the store — the engine's cue to release its pinned cache entry (channel-agnostic; it names no channel). */
  setCallbacks: (callbacks: { onLoaded?: (assetId: string, blob: Blob, highDepthData?: Uint16Array | Float32Array) => void; onReleased?: (assetId: string) => void; onStored?: (assetId: string) => void }) => void;
}

/**
 * WorkerProxy: Image processing proxy (Domain: Image Processing)
 * Core responsibilities: Acts as main thread proxy, scheduling Worker for heavy pixel calculations.
 */
export interface WorkerProxy {
  /** Flatten merge: synthesizes multiple layers into a new image */
  mergeLayersToLayer: (canvasDim: Dimensions, items: LayerItemForWorker[], options?: { targetDpr?: number }) => Promise<WorkerResult>;
  /** Bake mask: applies logical mask to physical pixels */
  bakeMasks: (assetId: string, masks: VectorMask[]) => Promise<WorkerResult>;
  /** Resample: adjusts image size in background */
  resampleImage: (src: string, targetSize: { w: number; h: number }, options?: { format?: string; quality?: number }) => Promise<WorkerResult>;
  /** Shape clip: clips multiple layers to specified shape and synthesizes new image */
  mergeLayersWithShape: (canvasDim: Dimensions, shape: LocalShape, items: LayerItemForWorker[], options?: { format?: string; quality?: number; targetDpr?: number }) => Promise<WorkerResult>;
  /**
   * Ensures asset blob is decoded in Worker cache and returns a WorkerResult (blob + hash).
   * options.hash: used directly as Worker cache key when provided; otherwise Worker computes it via HASH_ASSET.
   * Always stores the decoded bitmap mipmap in Worker LRU (for render-path assets).
   * For one-shot export blobs that should NOT enter LRU, use `computeBlobMetadata` instead.
   * Callers that only need the side-effect (cache warm-up) can ignore the return value.
   */
  ensureAssetInWorker: (blob: Blob, options?: { hash?: string }) => Promise<WorkerResult>;
  /**
   * Computes hash for a one-shot blob WITHOUT storing anything in Worker LRU.
   * Use for Lane A/B vips export output — the blob is returned to the caller directly and
   * never rendered again, so LRU storage would only waste Worker memory.
   */
  computeBlobMetadata: (blob: Blob) => Promise<WorkerResult>;
  /** Transcodes TIFF blob to PNG raster via wasm-vips in Worker */
  transcodeTiff: (blob: Blob) => Promise<Blob>;
  /** Encodes RGBA ImageData to TIFF blob via wasm-vips in Worker */
  encodeTiff: (imageData: ImageData, options: { compression: string; dpi: number }) => Promise<Blob>;
}

/**
 * PixelService: Pixel facade service
 * Exposure of inspection (Eyes) and processing (Hands) capabilities.
 */
export interface PixelService {
  /**
   * Image namespace: decode, analyze, and cache bitmap assets.
   * Consolidates the former `decode`, `process.thumbnail`, and `cache.clear` into one cohesive surface.
   */
  image: {
    /**
     * Asynchronously load (decode) the asset `assetId` into the shared
     * main-thread `ImageBitmap` cache and return it. Guaranteed to resolve
     * with a valid bitmap (or reject on decode failure).
     *
     * Flow: cache hit → return | in-flight dedup → share | miss → Blob
     * resolution through the AssetService → decode on the main thread →
     * cache → return.
     *
     * Callers must NOT close the returned bitmap; it is owned by
     * ImageBitmapCache and shared across every consumer (render engine,
     * BrushOverlay, ClipTool wand, Adjustment histogram, BgRemoval, …).
     */
    loadBitmap: (assetId: string) => Promise<ImageBitmap>;

    /**
     * Pre-warm the bitmap cache from a Blob you already hold in memory.
     * Decodes via the browser's internal thread pool (NOT Worker round-trip).
     *
     * Typical use: after bake/composite produces a new Blob, call this so
     * the next render frame hits cache immediately (no flash/flicker).
     */
    cacheBitmap: (assetId: string, blob: Blob) => Promise<void>;

    /**
     * Synchronous cache probe + background fetch trigger.
     *
     * - Cache hit → returns the `ImageBitmap` immediately (zero cost).
     * - Cache miss → returns `undefined` AND fires a background decode
     *   (fire-and-forget). Next call will likely hit cache.
     *
     * Use on gesture hot-paths (BrushOverlay mask init, render loop)
     * where `await` is not acceptable. Caller should degrade gracefully
     * when `undefined` is returned.
     */
    ensureBitmap: (assetId: string) => ImageBitmap | undefined;

    /**
     * Extract raw RGBA pixel data via Worker (zero main-thread blocking).
     */
    imageData: (assetId: string, rect?: { x: number; y: number; w: number; h: number }) => Promise<ImageData>;

    /**
     * Compute the full-resolution layer histograms via Worker (zero main-thread
     * blocking). Returns five 256-bin segments (r/g/b/luma/composite) —
     * composite is the per-bin r+g+b sum matching Photoshop's Levels dialog
     * "RGB" channel histogram.
     */
    histogram: (assetId: string) => Promise<LayerHistogramData>;

    /**
     * Resample (resize) an image to the given target dimensions.
     * Delegates to the Worker for high-quality bicubic downsampling.
     *
     * Accepts `targetSize` (exact dimensions), `maxSize` (scale longest edge,
     * maintain aspect ratio), or `scale` (uniform factor applied to the source's
     * TRUE pixel dimensions). When `maxSize` is provided, `targetSize` is ignored;
     * when `scale` is provided, `targetSize` is ignored (but `maxSize` still wins).
     *
     * `sourceGamut` (optional) is the source's gamut, resolved by the caller from
     * its light asset record — threaded to the Worker so the OffscreenCanvas
     * colorSpace matches instead of defaulting to sRGB and clamping wide-gamut sources.
     *
     * `targetRect` (optional) is a SOURCE-space crop window applied before
     * scaling: the output shows only that window, and `maxSize`/`scale` resolve
     * against the window's own dimensions (paste's slice thumbnails).
     *
     * `format` (optional, default 'image/png') picks the terminal encode.
     * Thumbnails pass 'image/webp' so the Worker emits the storage format
     * directly — the returned `precomputedHash` then describes the final
     * artifact and callers skip their own transcode pass.
     */
    resample: (assetId: string, options: { targetSize?: { w: number; h: number }; maxSize?: number; scale?: number; sourceGamut?: GamutId; targetRect?: Rect; format?: 'image/png' | 'image/webp'; quality?: number }) => Promise<ResampledImage>;

    /**
     * Clear all bitmap caches (ImageBitmapCache).
     */
    clearCache: () => void;

    /**
     * Return a caller-owned clone of a cached bitmap, safe for postMessage transfer.
     * Near-zero cost (GPU-side refcount, NOT full re-decode).
     * Returns null if the asset id is not in cache.
     */
    acquireOwned: (assetId: string) => Promise<ImageBitmap | null>;

    /**
     * Write a pre-decoded ImageBitmap directly into the cache.
     * Use when caller already holds a decoded bitmap (e.g. from Worker transfer).
     * Skips the blob→decode round-trip that cacheBitmap() performs.
     */
    writeBitmap: (assetId: string, bitmap: ImageBitmap) => void;

    /**
     * Pin a cache entry against eviction (+1 refcount) while its encoded bytes
     * are not yet on disk (deferred-encode window — the pinned bitmap is the
     * only pixel copy in existence). Pins guard against eviction, not
     * overwrite, and are honored before the entry exists (pin first, write
     * later).
     */
    pinBitmap: (assetId: string) => void;

    /** Release one pinBitmap refcount (unknown keys are a silent no-op). */
    unpinBitmap: (assetId: string) => void;

    /**
     * Composite a paint-stroke increment into a target layer's pixels entirely
     * in the Worker: existing layer + stroke composite, content-bounds crop,
     * WebP encode, content hash. Returns a two-phase PaintBakeHandoff:
     * `immediateResult` is the ready bitmap + crop geometry available right
     * now (the gesture hot path stops here), and `blobPromise` settles with
     * the encoded storage bytes — immediately for synchronous bakes, or when
     * the Worker's background deferred encode lands for `deferBlobEncode`
     * jobs (rejected with the encode error on failure).
     *
     * Both bitmaps are TRANSFERRED (zero-copy, consumed by the job) — callers
     * must not reuse them afterwards. This is the per-stroke gesture commit
     * path (retouch stamps, dab brush, programmatic paint) where main-thread
     * blocking is unacceptable; it is NOT the merge/rasterize pipeline, which
     * composites whole layers through the main-thread 16-bit render spine.
     */
    paintBake: (job: PaintBakeJob) => Promise<PaintBakeHandoff>;

    /**
     * Cache the main-thread high-depth truth bytes already in hand at pen-up.
     * ORIGIN: a seam FOR the deferred 16-bit paint mechanism — the sync
     * ingest paths warm this same cache through the `onLoaded` callback, but
     * a deferred commit cannot fire it (no display bytes yet), while the
     * committed layer must render at full precision from its first frame.
     * The entry lands `persisted: false` (pinned against eviction) until the
     * disk truth is confirmed — the asset side announces the confirmation
     * via its `onStored` callback, which releases the pin. The pool entry's
     * `dataFormat` gates the cache write (no identity, no cache entry —
     * never a half-identity slot); a missing or non-high-depth pool entry is
     * a silent no-op.
     */
    cacheHighDepth: (assetId: string, source: HighDepthSource) => void;

    /**
     * Read-only borrow of an asset's hot bitmap from the main-thread
     * ImageBitmapCache: ZERO ownership (never close it, never transfer it)
     * and zero I/O — a pure cache probe. Returns undefined on a cache miss
     * (no background fetch is triggered; pair with `ensureBitmap` when a
     * miss should warm the cache). Peek thumbnails / read-only previews use
     * this so inspecting pixels never duplicates GPU-resident bitmaps.
     */
    peekBitmap: (assetId: string) => ImageBitmap | undefined;
  };

  render: {
    /**
     * compositeFrame — Composite a frame's visible layers within a given region.
     *
     * This is the standard entry point for "render the frame (or a sub-region of it)
     * as a flattened composite". Extracts visible layers from the frame, composites
     * them within the given ROI (defaults to full canvas if omitted).
     *
     * @param frame   - Target frame (provides layer graph + canvas size).
     * @param roi     - Region of interest (LocalShape). Defaults to the full canvas if omitted.
     * @returns CompositedImage — pass to `assets.storeBundle()` to persist.
     */
    compositeFrame: (frame: Frame, roi?: LocalShape) => Promise<CompositedImage>;
    /**
     * compositeLayers — Computes the union bounding shape of the given layers
     * (or uses `roi` when provided) and composites them via the unified pipeline.
     *
     * When `roi` is provided, it is used as the composite region directly
     * (the effective output is the intersection of layer pixels and roi).
     * When omitted, the union bounding of all layers is used as the roi.
     *
     * `options.poseOverrides` carries explicit GESTURE-TIME pose overrides
     * (scale slots) keyed by layer id — the same seam the live preview uses,
     * so bake pixels ≡ preview pixels. See `CompositeRequest.poseOverrides`.
     */
    compositeLayers: (
      layers: Layer[],
      frame: Frame,
      roi?: Shape,
      options?: { poseOverrides?: Record<string, LayerPoseOverride> },
    ) => Promise<CompositedImage>;
    /**
     * compositeResizedLayers — Composites the given layers at their natural bounds,
     * then outputs at the specified `outputSize` (single Worker round-trip).
     *
     * Use this when you need to bake + scale in one step (e.g. non-uniform resample).
     * Unlike `compositeLayers`, this method does NOT accept an roi parameter —
     * it always uses the union bounding of all layers as the composite region.
     */
    compositeResizedLayers: (
      layers: Layer[],
      frame: Frame,
      outputSize: { w: number; h: number },
    ) => Promise<CompositedImage>;
    /**
     * Registers an external encoder for a MIME type that FileService does not natively support
     * (e.g. AVIF, which physically lives in a plugin worker).
     * When the composite pipeline encounters a matching `format`, it delegates to the registered encoder.
     * Returns a disposer.
     */
    registerEncoder: (
      mimeType: string,
      encoder: (bitmap: ImageBitmap, options: { quality?: number; metadata?: ImageMetadata }) => Promise<Blob>,
    ) => () => void;
    /**
     * capture — Pure-memory pixel snapshot: the WebGPU colour
     * sampler / mosaic hot path. Shares the composite GPU-readback core but SKIPS
     * `canvasToBlob`/`blobToImageData` AND the terminal encode, returning the raw
     * premultiplied-linear working-gamut readback (`linearPixels`). Callers decode
     * the region they care about with `engine/utils/sample-utils.ts::sampleGpuRawData`
     * — encoding the whole ROI up front cost 1.3s per 16MP capture. No persistence.
     *
     * @param frame       Document frame (supplies `assetId` for gamut arbitration).
     * @param opts.roi    World-space coverage region. Defaults to the full artboard.
     * @param opts.layers Pre-filtered layer list to composite in draw order.
     * @param opts.scale  Snapshot texels per world pixel (default 1 = document
     *                    pixels). `min(1, camera.k)` snapshots at DISPLAY
     *                    resolution — coverage equals the viewport at any zoom for
     *                    a viewport-sized cost. Read it back off `result.scale`.
     */
    capture: (
      frame: Frame,
      opts: { layers: Layer[]; roi?: WorldShape; scale?: number },
    ) => Promise<SampledPixels>;
    /**
     * compositeOffscreen — Composite a layer subset into a RETAINED GPU texture
     * parked under an opaque string id (the non-readback twin of
     * `capture`: same ONE-PIPELINE synthetic-frame composite, so the retained
     * pixels ≡ preview pixels for the same subset). The raw texture never
     * leaves the engine; the caller owns only the id and MUST retire it
     * through one of: `pixels.session.attach` (adopt into a live GPU
     * session) or `render.releaseOffscreen` (discard). Returns null
     * when WebGPU is unavailable.
     *
     * @param frame       Document frame (ROI resolution + gamut arbitration).
     * @param opts.layers Layer subset composited in draw order.
     * @param opts.roi    World-space coverage region. Defaults to the full artboard.
     */
    compositeOffscreen: (
      frame: Frame,
      opts: { layers: Layer[]; roi?: WorldShape },
    ) => Promise<{ sourceId: string; region: Rect } | null>;
    /**
     * Release a still-hosted `compositeOffscreen` id (idempotent: an id
     * already adopted by a GPU session is a no-op — the session's own
     * teardown owns the texture from that point).
     */
    releaseOffscreen: (sourceId: string) => void;
    /**
     * renderSidePreview — the FILTER PREVIEW WINDOW's per-tick render:
     * composite the layer subset over the locked crop window through the same
     * synthetic-scene pipeline as `capture` (so the window shows the canvas
     * release render at 1:1, only cropped) and present it GPU-DIRECT onto
     * `opts.canvas` — the swapchain's own present terminal, ZERO readback.
     * The canvas's WebGPU context is configured with the engine's own device
     * and surface-mode pair (`GpuDevice.configureAuxCanvas`) — never a second
     * GPUDevice. Latest-wins: only the newest call's frame presents.
     * Returns the rendered texel dims, or null when the GPU is unavailable
     * or a newer request superseded this one (the canvas keeps its previous
     * frame in both cases).
     *
     * @param frame       Document frame (ROI resolution + gamut arbitration).
     * @param opts.layers Layer subset composited in draw order (the freshest
     *                    draft of the edited host layer).
     * @param opts.roi    World-space crop window (locked at gesture start).
     * @param opts.canvas The aux presentation canvas (drawer preview window).
     */
    renderSidePreview: (
      frame: Frame,
      opts: { layers: Layer[]; roi: WorldShape; canvas: HTMLCanvasElement | OffscreenCanvas },
    ) => Promise<{ width: number; height: number } | null>;
    /** Subscribe to source-bitmap / high-depth cache arrivals so preview windows repaint after cold loads. */
    subscribeSidePreview: (listener: () => void) => () => void;
    /**
     * export — Render `request.frame` on the SAME WebGPU pipeline the
     * on-screen preview uses (ONE PIPELINE EQUIVALENCE) and return an
     * `EncodeSource` ready for `files.encode()`.
     *
     * Unlike `compositeFrame`/`compositeLayers` (internal layer-subset bake,
     * no format/ICC axis), this is the EXPORT-TO-FILE path: the caller has
     * already resolved the egest decision (`core/files/strategy/egest.ts`) and
     * passes its `targetGamut` / `channel` / `canvasColorSpace` fields straight
     * through — this method does no colour decision-making of its own, only the
     * GPU readback + terminal gamut encode. The readback's own (source) gamut is
     * the engine invariant `WORKING_GAMUT` and is therefore not a parameter.
     */
    export: (request: {
      frame: Frame;
      viewportDim: Dimensions;
      targetWidth: number;
      targetHeight: number;
      region?: Rect;
      targetGamut: GamutId;
      channel: 'canvas-8' | 'raw-8' | 'raw-10' | 'raw-16' | 'exr-half';
      canvasColorSpace: PredefinedColorSpace;
      /**
       * Per-document HDR presentation switch (WYSIWYG): when false, the
       * HDR export lanes ship the white-clamped SDR rendition instead of the
       * full scene-referred headroom.
       */
      hdrSemantics?: boolean;
      /**
       * UltraHDR lane input: the document source's decoded gain map
       * (`files.decodeGainMap`). Present + the `'canvas-8'` lane + a
       * quantizable (SDR, HDR) pair → the result carries `gainMap` to
       * assemble beside the base JPEG; absent or null-quantized → the plain
       * lane answers (an honest non-gain-map file). Other channels ignore it.
       */
      sourceGainMap?: GainMapData | null;
    }) => Promise<{ encodeSource: EncodeSource; gainMap?: GainMapData }>;
    /**
     * compositePainting — Internal composite in FULLY PREMULTIPLIED LINEAR
     * domain, exiting UN-premultiplied: an 8-bit display bitmap plus a
     * straight linear rgba16float master when (and only when) the document's
     * own depth baseline is > 8 (the depth-baseline gate — the same
     * `frame.assetId -> assets.getPooled().bitDepth` authority as export).
     * Returns null when WebGPU is unavailable (caller falls back to the
     * Worker 2D track).
     */
    compositePainting: (request: PaintingCompositeRequest) => Promise<PaintingCompositeResult | null>;
  };

  /**
   * Sessions namespace: the GENERIC GPU-session gate (sibling of `render`)
   * over the engine's session dispatcher — live tool-session accumulation
   * keyed by the caller's namespaced preview id, with the pass work routed
   * by the setup's `kind` through the dispatcher's pass-runner registry
   * (kind extensions register a runner; this contract never grows methods).
   * Plugins never import the engine singleton or transit a raw GPUTexture:
   * a frozen input window arrives as the `render.compositeOffscreen` string id
   * and is resolved (and adopted) engine-side on `attach`. The batch
   * payload type is named after the CURRENT registered kind's member
   * ('clone-composite'); a new kind extends `GpuSessionSetup` + registers its own
   * runner, and this submit signature widens with it.
   */
  session: {
    /**
     * Create the GPU accumulation host for one session (idempotent per id).
     * The id is the caller's namespaced preview id — the resident
     * accumulator registers under it so the composite previews the session
     * while it runs. A declining runner (no device) parks nothing.
     */
    begin: (previewId: string, setup: GpuSessionSetup) => void;
    /**
     * Adopt a `compositeOffscreen` result as the session's frozen INPUT window:
     * the engine resolves `sourceId`, takes ownership of the texture, and
     * covers the canvas-space `region`. A later attach replaces the previous
     * window (the engine releases it). An invalid id or an already
     * retired session releases the adopted texture immediately — the texture
     * cannot leak through either path.
     */
    attach: (previewId: string, sourceId: string, region: GpuIntRect) => void;
    /** Dispatch one ordered work batch (the runner encodes the GPU passes;
     * a genuine encode bumps the id's asset epoch). */
    submit: (previewId: string, batch: GpuSessionBatch) => void;
    /**
     * Pen-up readback of the accumulated STRAIGHT working-linear pixels over
     * a canvas-space rect. Returns null when the session is unknown or the
     * device was lost.
     */
    read: (previewId: string, rect: GpuIntRect) => Promise<GpuSessionReadback | null>;
    /**
     * Tear the session down (accumulators + input window + registry entry).
     * Idempotent. Cancel / failure / zero-stroke paths MUST call this: the
     * RenderController's frame-end release backstop only covers ids that
     * were published into the render bridge, so an unpublished session would
     * otherwise leak its textures.
     */
    end: (previewId: string) => void;
  };

  utils: {
    download: (blob: Blob, filename: string) => Promise<void>;
  };

  /**
   * System namespace: read-only engine/device diagnostics.
   */
  system: {
    /**
     * Synchronous GPU diagnostics snapshot: adapter identity + allocation-ceiling
     * limits + engine memory book-keeping (pool + composite target). Returns
     * `{ ready:false, … }` with placeholder statics before the engine is `init`ed.
     *
     * ⚠️ WebGPU has NO "true VRAM total" API: `limits` are allocation
     * ceilings and `memory` is the engine's OWN accounting — NEITHER is a real
     * hardware-memory figure. See {@link GpuInfo}. Do not present as "VRAM usage".
     */
    gpuInfo: () => GpuInfo;
  };

  /**
   * Unified composite pipeline entry point.
   *
   * Replaces the old lane-detection logic (render.flatten / shapeToBlob / flattenLayers / worker.mergeLayersWithShape).
   * Callers describe "what to compose" via a CompositeRequest; the pipeline internally resolves
   * the document-anchored gamut and auto-adaptive precision and returns a plain-data
   * CompositedImage — pass it to `assets.storeBundle()` to persist.
   *
   */
  composite: (request: CompositeRequest) => Promise<CompositedImage>;
}

/**
 * StateStorage: Editor state (JSON) persistence service (Domain: Persistence)
 */
export interface StateStorage {
  save: (state: EditorData) => Promise<void>;
  restore: () => Promise<EditorData | null>;
  gc: (state: EditorData, force?: boolean) => Promise<void>;
  clear: () => Promise<void>;
  /** Sanction the next empty-index save (see the EMPTY-INDEX GUARD in StateStorage.save). */
  authorizeEmptyIndexSave: () => void;

  /**
   * Exports artboards to portable serialized form (dehydration + asset
   * collection). Beyond the display blobs this yields the per-asset manifest
   * plus the category-②/③ heavy payloads (`rawBlobs` / `decBuffers`) that make
   * the container a lossless snapshot — see `FrameExportResult`.
   */
  export: (frame: Frame) => Promise<FrameExportResult>;
  /** Imports and hydrates artboard from serialized form (assuming assets already injected in AssetService) */
  import: (state: unknown) => Frame;
}

/**
 * ClipboardLayerMetadata: Clipboard layer metadata protocol
 */
export interface ClipboardLayerMetadata {
  assetId?: string;
  src?: string;
  name?: string;
  w?: number;
  h?: number;
  visibleShape?: LocalShape;
  scale?: number;
  rotation?: number;
  flip?: { h: boolean; v: boolean };
  originalCx?: number;
  originalCy?: number;
  /** Direct carriage of complete layer object on internal paste */
  layer?: Layer;
  /** Frame ID where the copy originated — used to detect cross-frame paste */
  sourceFrameId?: string;
}

/**
 * ClipboardService: System clipboard interaction driver (without business logic)
 */
export interface ClipboardService {
  /** Writes to system clipboard (Blob + metadata) */
  writeBlob: (blob: Blob, metadata: ClipboardLayerMetadata) => Promise<void>;
  /** Writes to system clipboard (downloaded via URL then written) */
  writeByUrl: (url: string, metadata: ClipboardLayerMetadata) => Promise<void>;
  /** Reads data from system clipboard */
  read: (e?: ClipboardEvent) => Promise<{ blob?: Blob; metadata?: ClipboardLayerMetadata } | null>;
}


export * from '../layer/types';

