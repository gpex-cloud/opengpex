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

import { AssetRef } from '@opengpex/editor/core/types';
import { assetStore } from './AssetStore';
import type { StoredAsset, AssetEntry, ColorIdentity } from './AssetStore';
import { DEFAULT_COLOR_IDENTITY, normalizeIdentity } from '@opengpex/editor/core/color/policy';
import { resourceTracker } from '@opengpex/editor/core/advanced/ResourceTracker';
import { calculateContentHash } from '@opengpex/editor/core/helpers/hash';
import { PERF_MON } from '@opengpex/editor/core/helpers/config';
import type { ImageAssetInput, ImageAssetPayload } from './AssetStore';

/**
 * The weak-identity baseline and its per-axis normalizer live in the
 * dependency-free colour policy layer (`core/color/policy.ts`) — the default
 * is a colour judgement, and the dispatch side needs the same default without
 * importing this storage service. Re-exported here so the historical import
 * path (`StateStorage` and friends) is unchanged.
 */
export { DEFAULT_COLOR_IDENTITY };

/** How long a birth-protection stamp stays fresh (see `pendingRegistrations`). */
const PENDING_REGISTRATION_TTL_MS = 20_000;

/**
 * Age gate for the sweep's display-record orphan reclaim. A display record
 * that is store-orphaned (unreferenced by the document's frames + history)
 * is only auto-removed once it has ALSO been sitting in the store for at
 * least this long — the window covers import-in-flight registrations,
 * undo/redo transient reference gaps beyond the 2s GC debounce, and any
 * save-race the debounce cannot observe. Panel-side manual Purge bypasses
 * the gate (explicit user intent).
 */
const DISPLAY_ORPHAN_RECLAIM_AGE_MS = 10 * 60_000;

/**
 * Strips the `#pageIndex` suffix off a unified asset id to recover the physical
 * `raw:` key (the source-file hash). Imported ids are `${sourceHash}#${index}`;
 * `raw:` is stored once per physical file under `sourceHash` alone, so every
 * `raw:` consumer (getRaw, the sweep raw scan) must derive the file hash this
 * way. Ids with no `#` (non-import assets) pass through unchanged. `dec:` and
 * the light record key off the WHOLE id and must NOT use this.
 */
function fileHashOf(id: string): string {
  return id.split('#')[0];
}

/**
 * Result of `storeBundle` — everything a caller needs to point a layer at the
 * ingested page. `assetId` is the page's unified content address: when a source
 * file exists it is `${sourceHash}#${pageIndex}` (the light record and `dec:`
 * live under this whole id; `raw:` lives under its `#` prefix `sourceHash`);
 * with no source file it falls back to the display asset's own hash. No URL is
 * carried: UI-preview ObjectURLs are minted on demand via `getObjectURL(assetId)`
 * and internal consumers key everything off `assetId`.
 */
export interface AssetBundle {
  assetId: string;
  colorIdentity: ColorIdentity;
}

/**
 * AssetState: Asset state machine
 */
export enum AssetState {
  READY = 'ready',           // Ready, ObjectURL is valid
  STALE = 'stale'            // References reached zero, waiting for garbage collection
}

/**
 * InMemAsset — the in-memory active runtime asset (renamed from the former
 * `AssetEntry`, which named this the same as the shared base class and read
 * like an internal Map/Cache-entry implementation detail rather than "the
 * live in-memory state of an asset"). Extends the shared `AssetEntry` base
 * (geometry + colour identity + display blob) with GC/lifecycle tracking, so
 * it carries the colour identity that the persisted `StoredAsset` always had
 * but the old memory-side `AssetEntry` silently dropped.
 */
export interface InMemAsset extends AssetEntry {
  /**
   * Lazy-mint cache slot for the entry's UI-preview ObjectURL: `getObjectURL`
   * writes it once per entry lifetime and `revoke` reclaims it with the
   * entry. NOT an internal addressing credential — renders and workers
   * resolve pixels by `id`. `undefined` until some UI surface actually asked
   * for a preview (a deferred bake's window reports `undefined` until its
   * bytes land and a surface mints one).
   */
  url?: string;
  state: AssetState;
  owners: Set<string>;     // Reference holders (GC reference count)
  lastUsedAt: number;      // Last active timestamp (LRU eviction basis)
}

/**
 * DeferredAssetInput — the input shape for `registerDeferred`: a paint
 * bake whose display bytes are still being encoded in the background. Derives
 * from `ImageAssetInput` minus the three fields a deferred bake structurally
 * cannot supply: `displayBlob` (the bytes do not exist yet — that is the whole
 * point of the window), `precomputedHash` (the caller-minted `id` replaces
 * content addressing — brush bake products have no dedup scenario, so the
 * pen-up hot path must not pay a SHA-256 over the bitmap), and `highDepthData`
 * (the truth bytes do not ride the registration either: on a deferred 16-bit
 * bake the caller persists them separately via `storeBrew` on its background
 * chain — the identity's `dataFormat` here only DECLARES that truth, and is
 * what derives the entry's 'brew' channel). Geometry and the optional partial
 * colour identity inherit the base's contracts verbatim — omitted identity
 * axes normalize to the 8-bit sRGB baseline exactly like `register`'s weak
 * form, which a plain 8-bit paint bake genuinely is.
 */
export interface DeferredAssetInput extends Omit<ImageAssetInput, 'displayBlob' | 'precomputedHash' | 'highDepthData'> {
  /** Caller-minted id (UUID in Phase 1); doubles as the pool and cache key. */
  readonly id: string;
}

/**
 * DeferredAssetEntry — one in-flight deferred persistence. The promise is
 * resolved MANUALLY (out of band, from `commitDeferred` / `failDeferred`
 * / `revoke`), so every `ensureStored` awaiter shares one settle point
 * whether it subscribed before or after the background encode lands.
 * `cancelled` is the revoke-side flag: it lets an encode that lands AFTER the
 * asset was torn down detect the race and avoid writing an orphan blob to IDB.
 */
interface DeferredAssetEntry {
  promise: Promise<void>;
  resolve: () => void;
  reject: (err: unknown) => void;
  cancelled: boolean;
  /** The encode-side failure, recorded only for diagnostics before rejection. */
  failedError?: unknown;
}

/**
 * One audited entry of the persistent asset store (see {@link AssetService.auditStore}).
 * `kind: 'display'` keys by content hash and carries the light-record metadata;
 * `raw:` (encoded source file) / `dec:` (decoded high-depth pixels) /
 * `brew:` (16-bit paint-commit truth pixels) carry only their payload byte
 * size — they are bare payloads, not records.
 */
export interface AssetStoreAuditEntry {
  key: string;
  kind: 'display' | 'raw' | 'dec' | 'brew';
  size: number;
  width?: number;
  height?: number;
  timestamp?: number;
  sourceFileName?: string;
  dataFormat?: 'rgba16float' | 'rgba32float' | undefined;
}

/**
 * Lifecycle callbacks for decoupling AssetService from engine/worker layer.
 * Injected at construction time by EditorContext — AssetService itself has
 * zero knowledge of Worker, ImageDispatcher, or any engine internals.
 */
export interface AssetServiceCallbacks {
  /**
   * Fired EXACTLY WHEN a stored record materializes into a live pool entry
   * (register fresh write / register disk-cache hit / hydrate) — the name says
   * the pool-liveness semantic, not the register call: same-session dedup (the
   * entry is already live and the engine caches already warm) fires nothing,
   * and `warmByAssetId` fires only on non-low-memory devices. `highDepthData` is
   * carried ONLY when the ingest path already confirmed a successful `storeDec`
   * persistence (the write-ordering authority stays on the asset side — the
   * handler may warm its cache with `persisted: true` on that strength alone);
   * absent on storeDec-failure degradation, and absent on the hydrate/warmByAssetId
   * paths which deliberately skip the `dec:` re-fetch (the engine's cold
   * `getOrFetch` recovery self-heals on demand).
   */
  onLoaded?: (assetId: string, blob: Blob, highDepthData?: Uint16Array | Float32Array) => void;
  /**
   * Fired after a high-depth truth payload (`dec:`/`brew:`) is CONFIRMED
   * written to the store — channel-agnostic, it names no channel and carries
   * no bytes. The engine's cue to release its pen-up pinned cache entry
   * (HighDepthCache.markPersisted): bytes are durable, so the entry can
   * rejoin the byte-budget eviction pool. A failed store fires nothing (the
   * in-memory copy stays the only one, so the entry must stay pinned); an
   * engine that never pinned the id treats the event as a no-op.
   */
  onStored?: (assetId: string) => void;
  /** Fired when the asset is revoked (pool eviction / GC / clear). */
  onReleased?: (assetId: string) => void;
}

/**
 * AssetService: Physical asset management service
 * Core responsibilities: Blob-to-Hash mapping, IDB storage, ObjectURL management, reference-counting GC.
 *
 * Phase 7.1: Zero Worker dependency — all Worker communication is handled via
 * event callbacks injected from EditorContext. AssetService does not import any
 * engine/worker modules.
 */
export class AssetService {
  private pool: Map<string, InMemAsset> = new Map();
  // Birth-protection stamps: assetId → registration time. Protects the
  // register→commit window (asset stored, document not yet referencing it)
  // from a concurrent sweep. TTL-bounded by design (2026-11-14 finding): the
  // former immortal Set pinned assets that were never "seen active" by any
  // sweep — registered→abandoned within one debounce window made them
  // permanently un-reclaimable (16 days of accumulation, zero reclaims).
  // 20s covers the slowest real register→dispatch chain (~1s worst case) with
  // two orders of magnitude of margin; a genuinely committed asset leaves the
  // stamp's protection the moment the document references it (activeIds).
  private pendingRegistrations: Map<string, number> = new Map();
  // In-flight deferred persists: assetId → the settle handle. An entry exists
  // from `registerDeferred` until the background encode lands
  // (`commitDeferred`), fails (`failDeferred`), or the asset is torn
  // down (`revoke` flips `cancelled` first). `ensureStored` hands out
  // the shared promise so upper layers can await disk-truth without knowing
  // whether the encode already finished.
  private pendingPersists: Map<string, DeferredAssetEntry> = new Map();
  private activeSessions = 0; // Atomic session counter (used to suspend GC)
  private memoryClass: 'low' | 'mid' | 'high' = 'mid';
  private scanWarmTimeout: ReturnType<typeof setTimeout> | null = null;
  private callbacks: AssetServiceCallbacks;
  // UI-preview subscribers (hand-rolled Set — no event-emitter dependency):
  // notified whenever pool state a preview renderer reacts to changes (an
  // entry materializes, deferred bytes land, an entry is torn down).
  private listeners: Set<() => void> = new Set();
  // Monotonic epoch bumped by every actual teardown (`revoke`, and therefore
  // `clear` too). `ensureEntry` snapshots it before its async store read and
  // abandons the result if it moved: an asset revoked WHILE the read was in
  // flight must never be re-attached to the pool from the stale bytes — the
  // read result describes a world that no longer exists.
  private revokeGeneration = 0;

  constructor(callbacks: AssetServiceCallbacks = {}) {
    this.callbacks = callbacks;
    this.detectMemoryClass();
    this.registerTransparentPixel();
  }

  /**
   * Update lifecycle callbacks after construction (e.g. when bridge becomes available).
   */
  setCallbacks(callbacks: AssetServiceCallbacks): void {
    this.callbacks = callbacks;
  }

  /**
   * Registers a listener for pool-state changes relevant to preview
   * rendering. The returned function removes the listener. Pairs with
   * `getObjectURL` in a `useSyncExternalStore`: while a deferred bake's
   * bytes are in flight the snapshot is `undefined`, and the notification
   * fired by `commitDeferred` makes the store re-read and mint the real
   * preview URL.
   *
   * Arrow field, deliberately: UI code passes this method as a BARE
   * reference (`useSyncExternalStore(assets.listen, ...)`) and React
   * invokes it as a free function — a prototype method would run with
   * `this === undefined` and crash on the listener set. The arrow binds the
   * instance at construction and keeps the reference identity stable, so
   * React never resubscribes across renders.
   */
  listen = (cb: () => void): (() => void) => {
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  };

  private notify(): void {
    for (const cb of this.listeners) cb();
  }

  private detectMemoryClass(): void {
    if (typeof window === 'undefined') return;
    const mem = ('deviceMemory' in navigator ? (navigator as unknown as { deviceMemory: number }).deviceMemory : 4);
    if (mem <= 2) this.memoryClass = 'low';
    else if (mem >= 8) this.memoryClass = 'high';
  }

  private registerTransparentPixel() {
    const TRANSPARENT_PIXEL = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
    this.pool.set('asset-transparent-pixel', {
      id: 'asset-transparent-pixel',
      blob: new Blob([], { type: 'image/gif' }),
      url: TRANSPARENT_PIXEL,
      width: 1,
      height: 1,
      ...DEFAULT_COLOR_IDENTITY,
      state: AssetState.READY,
      owners: new Set(['system']),
      lastUsedAt: Date.now()
    });
  }

  /**
   * Compute content hash of a Blob for asset deduplication.
   * Delegates to the shared helper: SHA-256 (secure context) or MurmurHash3-128 (HTTP LAN fallback).
   */
  private calculateHash(blob: Blob): Promise<string> {
    return calculateContentHash(blob);
  }

  /**
   * Registers asset: calculates hash from the display blob and stores it in
   * the pool.
   *
   * @param input - `width`/`height` are required — callers must provide
   *   dimensions from their own decode context (e.g. DecodeResult, canvas
   *   size, resample output); AssetService no longer performs any image
   *   decoding internally. Also carries:
   *   - `dprScale`: Physical-to-logical pixel ratio for HiDPI assets.
   *   - `precomputedHash`: skip the content-hash computation.
   *   - `colorIdentity` (optional, partial): written into the light
   *     `StoredAsset`; omitted axes fall back to the 8-bit sRGB baseline (an
   *     ordinary 8-bit display asset). The heavy f16 payload itself is
   *     persisted separately via `storeDec`.
   */
  async register(input: ImageAssetInput): Promise<AssetRef> {
    const hash = input.precomputedHash ?? await this.calculateHash(input.displayBlob);
    this.pendingRegistrations.set(hash, Date.now());

    if (this.pool.has(hash)) {
      // Same-session dedup: the engine caches were warmed by the ORIGINAL
      // registration. No onLoaded re-fire — if the high-depth entry was
      // byte-budget-evicted since, the engine's cold getOrFetch recovery
      // rehydrates it from the persisted `dec:` payload on demand.
      const entry = this.pool.get(hash)!;
      entry.state = AssetState.READY;
      if (input.dprScale !== undefined) entry.dprScale = input.dprScale;
      if (input.sourceFileName !== undefined) entry.sourceFileName = input.sourceFileName;
      this.notify();
      return { assetId: hash, dimensions: { w: entry.width, h: entry.height } };
    }

    // ── Decide the record ──
    // Cached on disk: reuse it (patching dprScale/sourceFileName when this
    // registration carries fresher values). Not on disk: build it fresh and
    // persist. Both branches produce the SAME thing — one StoredAsset that
    // must become a live pool entry — so they fall through to the single
    // materialize + notify below.
    let record = await assetStore.get(hash);
    if (record) {
      const needsUpdate = (input.dprScale !== undefined && record.dprScale !== input.dprScale)
        || (input.sourceFileName !== undefined && record.sourceFileName !== input.sourceFileName);
      if (needsUpdate) {
        record = {
          ...record,
          ...(input.dprScale !== undefined ? { dprScale: input.dprScale } : {}),
          ...(input.sourceFileName !== undefined ? { sourceFileName: input.sourceFileName } : {}),
        };
        await assetStore.set(hash, record);
      }
    } else {
      const identity = normalizeIdentity(input.colorIdentity);
      record = {
        id: hash,
        width: input.width,
        height: input.height,
        dprScale: input.dprScale,
        sourceFileName: input.sourceFileName,
        // Per-axis weak-identity fallback: the policy layer's normalizer is
        // the single source of this default (verbatim-extracted from the
        // former inline per-axis `?? DEFAULT_COLOR_IDENTITY.x` chain).
        ...identity,
        // The synchronous registration path derives its truth channel
        // internally: a record that claims `dataFormat` here is backed by the
        // storeDec this path (or its storeBundle caller) performed in the same
        // breath, so the channel is always 'dec' — this API can never write
        // 'brew' (that channel belongs exclusively to the deferred window).
        ...(identity.dataFormat ? { hdChannel: 'dec' as const } : {}),
        blob: input.displayBlob,
        timestamp: Date.now(),
      };
      await assetStore.set(hash, record);
    }

    // ── Materialize + notify (ONE call, ONE onLoaded fire point) ──
    // Shared with hydrate/warmByAssetId; the confirmed-persisted high-depth payload
    // rides along to the engine cache-warm seam. No-op-safe: if a concurrent
    // register materialized the same hash in between, this is a no-op and the
    // engine caches were already warmed by that original registration.
    this.warmAsset(record, input.highDepthData);

    // No ObjectURL is minted here: registration is storage, not UI. Surfaces
    // that need a preview mint on demand via `getObjectURL`.
    return { assetId: hash, dimensions: { w: record.width, h: record.height } };
  }

  /**
   * Stores a raw source blob and returns its content hash as an independent ID.
   * Used for 16-bit TIFF/RAW imports and original GIF files — preserves
   * original data for lossless re-export. Stored under `raw:${hash}` key
   * in IDB, completely separate from any display asset's StoredAsset record.
   *
   * The returned hash is the source file's content address; `storeBundle` uses
   * it as the `#` prefix of `frame.assetId` (`${fileHash}#${pageIndex}`), so the
   * frame owns the reference to the source file. Lifecycle: source blob survives
   * layer deletion; only frame deletion triggers GC cleanup.
   */
  async storeRaw(rawBlob: Blob | undefined | null): Promise<string | undefined> {
    if (!rawBlob) return undefined;
    const hash = await this.calculateHash(rawBlob);
    await assetStore.setRaw(hash, rawBlob);
    return hash;
  }

  /**
   * Persists the DECODED high-depth naked pixels for `assetId` under `dec:${id}`
   * — the bare TypedArray, no wrapper: `Uint16Array` (f16) for
   * `dataFormat:'rgba16float'`, `Float32Array` for `'rgba32float'`. Used
   * by bake products (`PixelResult.toAsset`) and high-depth imports so a cold
   * reload/revert can warm `HighDepthCache` directly, without re-decoding
   * through vips. Geometry + colour identity are NOT stored here — they belong to
   * the light `StoredAsset` (the sole owner). Reclaimed by the grace-protected
   * `dec:` scan in `sweep`.
   *
   * Write ordering: callers persist `dec:` (heavy) BEFORE writing the light
   * record's `dataFormat`, so the predicate never claims a truth that is not yet
   * on disk.
   *
   * Private visibility: this is the internal write of `register`/`storeBundle`
   * (the synchronous ingest path's dedicated channel) — external writers must
   * go through those APIs, never around them.
   */
  private async storeDec(assetId: string, data: Uint16Array | Float32Array): Promise<void> {
    await assetStore.setDec(assetId, data);
    // Truth-persisted event: lets the engine flip its pinned cache entry to
    // evictable (HighDepthCache.markPersisted) the moment the bytes are
    // durable — whatever channel the payload landed on.
    this.callbacks.onStored?.(assetId);
  }

  /**
   * Persists the 16-bit paint-commit TRUTH pixels for `assetId` under
   * `brew:${assetId}` — the bare TypedArray (f16 `Uint16Array` or f32
   * `Float32Array`), same payload shape as `storeDec` but a dedicated key
   * space for the deferred high-depth paint-bake channel (stroke products have
   * no multi-page sharing scenario, so the key is the whole assetId, no
   * fileHash prefix). Used by the painting background chain so the f16 truth
   * lands on disk off the pen-up hot path; reclaimed by the grace-protected
   * `brew:` scan in `sweep`, the delete-ordering cascade in `revoke`, and
   * `purgeOrphans`.
   *
   * Write ordering (same discipline as `storeDec`): callers MUST complete this
   * call BEFORE any write that lets the light record claim `dataFormat` — on
   * the deferred path, before `commitDeferred` persists the record — so the
   * predicate never claims a truth that is not yet on disk. If this call
   * fails, the caller reports the failure to `commitDeferred` (its
   * `highDepthPersisted` option) instead of writing a record that promises
   * pixels no one can recover.
   */
  async storeBrew(assetId: string, data: Uint16Array | Float32Array): Promise<void> {
    await assetStore.setBrew(assetId, data);
    this.callbacks.onStored?.(assetId);
  }

  /**
   * Reads the persisted 16-bit paint-commit truth pixels by id, or null.
   * Facade over `assetStore.getBrew` (symmetry with `storeBrew`). The
   * caller reassembles a `HighDepthSource` using geometry + colour identity
   * from the light `StoredAsset` — whose `dataFormat` says which element type
   * this is; a `null` here when `dataFormat` said a truth should exist is a
   * persist failure / mis-GC to warn on, not a silent degrade.
   *
   * Private visibility: this is an internal routing target of `getHD` — all
   * external truth reads must go through `getHD`, never straight at a channel.
   */
  private async getBrew(id: string): Promise<Uint16Array | Float32Array | null> {
    return assetStore.getBrew(id);
  }

  /**
   * One-shot ingest of a single image asset payload (the Golden Path): register
   * the display asset, store the shared raw source blob, and — if the payload
   * carries pre-decoded high-depth naked pixels — warm `HighDepthCache`
   * and persist them under the same unified id. Replaces the register→storeRaw→
   * conditional-repoint sequence that `single.ts`'s `importSingleImage`/
   * `revertSingleImage` used to duplicate verbatim.
   *
   * Takes the storage layer's own `ImageAssetPayload` contract, NOT
   * `core/files`'s `DecodedImage` — this base storage service must not
   * reverse-depend on a producer-side type to know what it is being asked to
   * store. Any producer (file decode's `DecodedImage`, engine composite bake's
   * `CompositedImage`) implements the same shape and converges on this one call.
   *
   * Unified id: when a `sourceBlob` exists the id is
   * `${sourceHash}#${pageIndex}` — the source file's content address plus its
   * zero-based page index, taken from `options.pageIndex` or (for callers still
   * passing a `DecodedImage` positionally) duck-typed off its own `index` field.
   * The light record and `dec:` key off this whole id (per-page); `raw:` keys
   * off the `#` prefix `sourceHash` alone (one physical file, one raw copy).
   * Multi-page callers therefore pass the SAME `sourceBlob` for every page and
   * share one `raw:` automatically — this is guaranteed by the id derivation,
   * not by any "pass it only once" convention. With no source file, or no page
   * index, the id falls back to the payload's own `precomputedHash` (or calculates
   * `calculateHash(payload.displayBlob)` when omitted).
   *
   * Callers and contract for `payload.precomputedHash`:
   * 1. Background: performance optimization to avoid redundant SHA-256 calculation of large displayBlobs on the main thread.
   * 2. The caller in the codebase:
   *    - `layer/services/resizing.ts`: returned via `ImageDispatcher.resample()`, where the Web Worker computes `data.hash` during the RESAMPLE task.
   * 3. Other internal pixel operations (e.g. merge, peel, fragment, frame create):
   *    Passed `CompositedImage`s have no precomputed hash (undefined), falling back automatically to `calculateHash(payload.displayBlob)` below.
   */
  async storeBundle(
    payload: ImageAssetPayload,
    sourceBlob?: Blob | null,
    options?: { pageIndex?: number; sourceFileName?: string }
  ): Promise<AssetBundle> {
    // 1. raw first: storeRaw self-hashes the source blob → raw:${fileHash},
    //    one physical file one copy — no new parameter needed.
    const fileHash = await this.storeRaw(sourceBlob);

    // 2. Unified id:
    //    - External imported source: content-address by source file hash + page index (${fileHash}#${pageIndex});
    //    - Internally generated asset (merge/bake/rasterize): content-address by display blob hash (reuse precomputedHash if provided, else compute now).
    const pageIndex = options?.pageIndex ?? (payload as { index?: number }).index;
    const hasSourceFile = fileHash !== undefined && pageIndex !== undefined;
    const finalId = hasSourceFile
      ? `${fileHash}#${pageIndex}`
      : (payload.precomputedHash ?? await this.calculateHash(payload.displayBlob));

    // Early birth protection: protect finalId before any await in storeDec
    // or register so sweep() cannot mis-identify this in-flight asset as an orphan.
    this.pendingRegistrations.set(finalId, Date.now());

    // 3. High-depth (write ordering): persist dec: (heavy) BEFORE writing
    //    the light record's dataFormat, so the light record never claims a truth
    //    that is not yet on disk. If storeDec fails (e.g. IDB quota exceeded),
    //    degrade dataFormat to undefined and STRIP the payload — the confirmed-
    //    persisted bytes are forwarded to `register` as bare `highDepthData`
    //    that rides the `onLoaded` callback (the engine-side handler warms
    //    its cache `persisted: true` on it); this service never wraps or
    //    re-shapes the pixels, it only rules whether they are disk-backed.
    //    register fires synchronously at its tail, so the entry still lands
    //    before storeBundle returns (import first frame unaffected).
    let effectiveColorIdentity = payload.colorIdentity;
    let highDepthData: Uint16Array | Float32Array | undefined;
    if (payload.highDepthData && payload.colorIdentity.dataFormat) {
      try {
        await this.storeDec(finalId, payload.highDepthData);
        highDepthData = payload.highDepthData;
      } catch (err) {
        console.error('[AssetService] storeDec failed, degrading dataFormat for', finalId, err);
        effectiveColorIdentity = {
          ...payload.colorIdentity,
          dataFormat: undefined,
        };
      }
    }

    // 4. Light record: hand register the full input — the effective
    //    colorIdentity (incl. dataFormat, incl. the storeDec-failure degrade),
    //    the sourceFileName (payload-first with options override), and the
    //    high-depth data — pinning the id via precomputedHash: finalId. A
    //    payload IS an `ImageAssetInput` with the identity adjudicated, so the
    //    whole shape passes through verbatim.
    const sourceFileName = options?.sourceFileName ?? payload.sourceFileName;
    const { assetId } = await this.register({
      ...payload,
      sourceFileName,
      colorIdentity: effectiveColorIdentity,
      precomputedHash: finalId,
      ...(highDepthData ? { highDepthData } : {}),
    });

    return { assetId, colorIdentity: effectiveColorIdentity };
  }



  /**
   * Reads a raw ENCODED source blob (the original imported file) by id, or null.
   * Facade over `assetStore.getRaw`. The caller passes the WHOLE unified id
   * (`${fileHash}#${index}`); `raw:` is keyed by `fileHash` alone, so we strip
   * the `#index` via `fileHashOf` before the lookup. `getDec` deliberately
   * does NOT strip — `dec:` keys off the whole id.
   */
  async getRaw(id: string): Promise<Blob | null> {
    return assetStore.getRaw(fileHashOf(id));
  }

  /**
   * Reads the persisted DECODED high-depth naked pixels (a bare `Uint16Array` of
   * f16 patterns, or a `Float32Array` for a 32-bit float source) by id, or null.
   * Facade over `assetStore.getDec` (symmetry with `storeDec`). The caller
   * reassembles a `HighDepthSource` using geometry + colour identity from the
   * light `StoredAsset` — whose `dataFormat` says which element type this is; a
   * `null` here when `dataFormat` said a truth should exist is a persist failure /
   * mis-GC to warn on, not a silent degrade.
   *
   * Private visibility: this is an internal routing target of `getHD` — all
   * external truth reads must go through `getHD`, never straight at a channel.
   */
  private async getDec(id: string): Promise<Uint16Array | Float32Array | null> {
    return assetStore.getDec(id);
  }

  /**
   * Returns the asset's high-depth truth pixels as a BARE `Uint16Array` (f16
   * bit patterns) or `Float32Array`, or null when none is recoverable.
   *
   * The unified truth accessor: routes the heavy-payload read through the
   * light record's `hdChannel` field — pool entry first, persisted record on
   * a pool miss — instead of probing key spaces. `'brew'` reads the deferred
   * paint-truth channel (`getBrew`); `'dec'` (and an ABSENT field, i.e. a
   * legacy record from before the field existed) reads the decoded channel
   * (`getDec`). One deterministic dispatch per read, zero structural miss
   * probes. Callers reassemble a `HighDepthSource` using geometry + colour
   * identity from the same record that supplied the channel; a null return
   * when `dataFormat` said a truth should exist is a persist failure / mis-GC
   * to warn on, not a silent degrade.
   */
  async getHD(id: string): Promise<Uint16Array | Float32Array | null> {
    const record = this.pool.get(id) ?? await assetStore.get(id);
    return record?.hdChannel === 'brew' ? this.getBrew(id) : this.getDec(id);
  }

  /**
   * Injects asset: bypasses hash calculation, registers directly under a
   * caller-provided id (result provided by PixelResult, or a high-depth
   * import repointing its base layer at the source hash). Single-line proxy
   * onto `register` — passing `assetId` as `precomputedHash`
   * reuses `register`'s entire disk-write + pool-activation pipeline verbatim,
   * eliminating the 40+ lines that used to duplicate it line-for-line. Safe
   * because `assetId` here is always a content hash (from `PixelResult` or a
   * high-depth source hash), so a `register` cache-hit on that id is by
   * construction the same content, never a stale collision.
   */
  async inject(assetId: string, input: ImageAssetInput): Promise<AssetRef> {
    return this.register({ ...input, precomputedHash: assetId });
  }

  /**
   * Creates the manually-settled persist handle for `id` and registers it.
   * Split out so both `registerDeferred` paths (fresh + idempotent repair)
   * build the exact same shape.
   */
  private createPersistHandle(id: string): DeferredAssetEntry {
    let resolve!: () => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
    // A rejected persist with no awaiter must not surface as an unhandled
    // rejection: the background encode can fail while nothing is gating on
    // this asset (no export, no preview in flight). The no-op handler marks
    // the promise handled; real awaiters via `ensureStored` still receive the
    // throw — attaching a catch handler does not consume the rejection, it
    // only silences the "no handler" bookkeeping on the shared promise.
    promise.catch(() => {});
    const entry: DeferredAssetEntry = { promise, resolve, reject, cancelled: false };
    this.pendingPersists.set(id, entry);
    return entry;
  }

  /**
   * Registers a paint bake DEFERRED: the pool entry lands immediately with
   * `blob: undefined` and NO URL, but NOTHING touches IndexedDB and no
   * ObjectURL is minted. This is the pen-up fast path — the caller keys the
   * layer at the returned `assetId` in the same frame the stroke ends, while
   * the WebP encode runs in the background; `commitDeferred` backfills the
   * bytes onto the SAME pool entry and persists the record.
   *
   * Why memory-only is safe: during this window the in-memory bitmap the
   * caller holds is the only pixel copy in existence, and the pool slot is
   * what anchors the asset against the GC/revoke pipeline (the fresh
   * birth-protection stamp below covers the register→commit gap the same way
   * it covers register→dispatch). The id is stable by construction: downstream
   * layer records and render cache keys were minted against it at registration
   * and are never rewritten when real bytes land later.
   */
  registerDeferred(input: DeferredAssetInput): AssetRef {
    // Birth protection identical to `register`: the asset exists on the pool
    // but the document does not reference it yet, so a concurrent sweep must
    // not reclaim it mid-window (TTL-bounded like every other stamp).
    this.pendingRegistrations.set(input.id, Date.now());

    // Idempotent defense: a caller re-registering the same id (a UUID
    // collision is not a real scenario) must never clobber a live entry.
    // A missing persist handle is rebuilt so a late `ensureStored`
    // caller can never wait on a promise that does not exist.
    const existing = this.pool.get(input.id);
    if (existing) {
      if (!this.pendingPersists.has(input.id)) this.createPersistHandle(input.id);
      this.notify();
      return { assetId: input.id, dimensions: { w: existing.width, h: existing.height } };
    }

    const identity = normalizeIdentity(input.colorIdentity);
    this.pool.set(input.id, {
      id: input.id,
      url: undefined,
      blob: undefined,
      width: input.width,
      height: input.height,
      dprScale: input.dprScale,
      sourceFileName: input.sourceFileName,
      // Per-axis weak-identity fallback — same normalizer, same default, as
      // the synchronous `register` path (an 8-bit paint bake IS sRGB).
      ...identity,
      // The deferred window derives the 'brew' channel internally: a record
      // claiming `dataFormat` here holds truth pixels that land on disk later
      // on the caller's background chain (storeBrew), never through storeDec —
      // the mirror image of the synchronous path's 'dec' derivation.
      ...(identity.dataFormat ? { hdChannel: 'brew' as const } : {}),
      state: AssetState.READY,
      owners: new Set(),
      lastUsedAt: Date.now(),
    });

    this.createPersistHandle(input.id);
    this.notify();

    return { assetId: input.id, dimensions: { w: input.width, h: input.height } };
  }

  /**
   * Lands the background-encoded display bytes for a deferred bake: backfill
   * the pool entry, persist the light record to IDB, and fire `onLoaded` so
   * the engine caches warm off the gesture path. Resolve order matters for
   * the race below.
   *
   * `options.highDepthPersisted` (default true) carries the caller's verdict
   * on whether the truth pixels reached the store BEFORE this call. The
   * default keeps the record's `dataFormat`/`hdChannel` claims. Passing
   * `false` (truth persist failed — e.g. IDB quota) mirrors the synchronous
   * `register`'s internal storeDec-failure degrade: the display proxy lands
   * and works, but the record must not promise pixels nobody can recover, so
   * BOTH `dataFormat` and `hdChannel` are stripped from the POOL ENTRY and
   * the persisted record. The pool entry must be stripped in lockstep, not
   * just the record: the entry lives for the whole session and a stale
   * `dataFormat` there would keep the truth-readers' gate open, sending every
   * reader after bytes that do not exist. The two fields die together — a
   * channel marker without the truth predicate would be a dangling state.
   */
  async commitDeferred(
    id: string,
    blob: Blob,
    options?: { highDepthPersisted?: boolean },
  ): Promise<void> {
    const pending = this.pendingPersists.get(id);
    const mem = this.pool.get(id);
    if (!pending || pending.cancelled || !mem) {
      // The revoke pipeline already tore this asset down: persisting now would
      // write an orphan blob nothing references. Drop the handle and settle
      // idempotently — never touch the store on a cancelled window.
      this.pendingPersists.delete(id);
      pending?.resolve();
      return;
    }

    mem.blob = blob;
    if (options?.highDepthPersisted === false) {
      mem.dataFormat = undefined;
      mem.hdChannel = undefined;
    }

    // Explicit per-field construction: NEVER spread `mem` into the record —
    // the in-memory entry carries runtime-only fields (`state`, `owners`,
    // `lastUsedAt`, the cached preview `url`) that must not leak into IDB; a
    // later hydrate of such a record would resurrect dead GC bookkeeping.
    const record: StoredAsset = {
      id,
      width: mem.width,
      height: mem.height,
      dprScale: mem.dprScale,
      sourceFileName: mem.sourceFileName,
      gamut: mem.gamut,
      trc: mem.trc,
      bitDepth: mem.bitDepth,
      dataFormat: mem.dataFormat,
      hdChannel: mem.hdChannel,
      rawWhiteDomain: mem.rawWhiteDomain,
      blob,
      timestamp: Date.now(),
    };
    await assetStore.set(id, record);

    // Post-write double check — the revoke may have run WHILE the IDB write
    // was in flight. The bytes that just landed would be an orphan on disk
    // (nothing references the id anymore), so remove them and settle. This
    // check-after-write is what closes the check-before-write gap: the two
    // guards together make commit vs revoke safe in either interleaving.
    if (pending.cancelled || !this.pool.has(id)) {
      await assetStore.remove(id);
      this.pendingPersists.delete(id);
      pending.resolve();
      return;
    }

    resourceTracker.track(`asset:${id}`, 'image_decoded', blob.size, `Deferred-encoded ${id.slice(0, 8)}`);
    // Background cache-warm seam: fires AFTER persistence, off the pen-up
    // frame — the handler may warm its decode caches without competing with
    // the gesture that produced the stroke.
    this.callbacks.onLoaded?.(id, blob, undefined);
    // Preview self-heal seam: preview surfaces listening through
    // `listen` re-read `getObjectURL` and mint the real
    // ObjectURL now that bytes exist — the deferred window's fallback
    // rendering ends here.
    this.notify();

    this.pendingPersists.delete(id);
    pending.resolve();
  }

  /**
   * Settles a deferred bake as FAILED (encode error, worker crash). The pool
   * entry is deliberately left untouched: the in-memory bitmap is still the
   * only pixel copy, and dropping it would white-screen the layer — the upper
   * layer owns surfacing the failure to the user.
   */
  failDeferred(id: string, err: unknown): void {
    const pending = this.pendingPersists.get(id);
    if (!pending) return; // Already settled/cancelled — a late failure is a no-op.
    pending.failedError = err;
    console.error('[AssetService] Deferred blob encode failed for', id, err);
    this.pendingPersists.delete(id);
    pending.reject(err);
    this.notify();
  }

  /**
   * Resolves when the named asset has a persisted record (or never will):
   * the in-flight deferred persist's promise while one exists, an
   * already-resolved promise otherwise. Awaiters (export/pack paths) use this
   * to gate on disk-truth without polling.
   */
  ensureStored(id: string): Promise<void> {
    return this.pendingPersists.get(id)?.promise ?? Promise.resolve();
  }

  /** Synchronous probe: is a deferred persist still in flight for this id? */
  isDeferring(id: string): boolean {
    return this.pendingPersists.has(id);
  }

  /** Aggregate probe for the beforeunload guard: is ANY deferred persist still in flight? */
  hasPendingPersists(): boolean {
    return this.pendingPersists.size > 0;
  }

  /**
   * Warms up the assets named by `activeIds` (the document-referenced set the
   * caller derives from frames + history). IDENTITY SEMANTIC: the caller's set
   * is authoritative in BOTH directions — an EMPTY set warms NOTHING (an empty
   * document owns no pixels; full-pool enumeration here once decoded every
   * asset in the store on any 0-frame boot, the 2026-11-14 crash-storm
   * finding). Late cold loads of a named asset self-heal through the
   * render-loop's `getOrFetch` recovery path, so under-warming is safe by
   * construction.
   */
  async hydrate(activeIds: Set<string>): Promise<void> {
    if (activeIds.size === 0) return;
    const start = Date.now();
    let count = 0;

    for (const id of activeIds) {
      if (this.pool.has(id)) continue;
      const item = await assetStore.get(id); // light-path get; guards stale schema
      if (item) {
        this.warmAsset(item);
        count++;
      }
    }

    if (PERF_MON && count > 0) {
      console.debug(`[Assets] Hydrated ${count} active assets in ${Date.now() - start}ms`);
    }
  }

  /**
   * warmAsset — the SINGLE door from a stored record to a live pool asset:
   * pool set + resource tracking, then (by default) the ONE `onLoaded`
   * notification — the engine cache-warm seam. `highDepthData` is forwarded
   * when the caller re-hydrated from a confirmed `dec:` payload.
   *
   * No ObjectURL is minted here: hydration is storage materialization, not
   * UI. Preview surfaces mint on demand via `getObjectURL`, which
   * caches the URL on this pool entry — one mint per entry lifetime, revoked
   * with the entry.
   *
   * `notify: false` is the ONE deliberate bypass (predictive warm on
   * low-memory devices: skip the L3 decode cost, cold `getOrFetch` self-heals
   * on first read). The flag keeps the door singular — every materialization
   * in the service goes through this one function, so the runtime shape (and
   * the resourceTracker bookkeeping revoke depends on) can never drift the
   * way the former bypassed copy did.
   */
  private warmAsset(
    item: StoredAsset,
    highDepthData?: Uint16Array | Float32Array,
    options?: { notify?: boolean },
  ): void {
    if (this.pool.has(item.id)) return;
    // AssetEntry (id, blob, width, height, dprScale, gamut, trc, bitDepth,
    // dataFormat) is inherited straight off the persisted record — no
    // TileMetadata to rebuild (it is abolished; the WebGPU renderer has no
    // use for tiling).
    // A blob-less record is currently UNREACHABLE: every write path that
    // persists a display record carries its 8-bit bytes (register and
    // commitDeferred both write `blob`), so a record read back from the store
    // always materializes with pixels. The guard stays as pure defense (the
    // record type keeps `blob` optional, so a record could in principle land
    // without bytes) — such an entry hydrates without bytes and without a preview URL
    // (`getObjectURL` reports `undefined`), and the notification is
    // skipped (onLoaded IS the cache-warm seam; firing it without bytes
    // would lie).
    const blob = item.blob instanceof Blob ? item.blob : undefined;
    this.pool.set(item.id, {
      ...item,
      url: undefined,
      state: AssetState.READY,
      owners: new Set(),
      lastUsedAt: Date.now()
    });
    this.notify();
    if (!blob) return;

    resourceTracker.track(`asset:${item.id}`, 'image_decoded', blob.size, `Hydrated ${item.id.slice(0, 8)}`);

    if (options?.notify === false) return;
    this.callbacks.onLoaded?.(item.id, blob, highDepthData);
  }

  /**
   * warmByAssetId — predictive single-asset warm (L1-L3 pipeline): check the
   * pool, then the store, then bring the record live. The DEFAULT path is the
   * same `warmAsset` chokepoint as everywhere else; low-memory devices pass
   * `notify: false` (skip the L3 decode cost — the cold `getOrFetch` recovery
   * self-heals on first read instead).
   */
  async warmByAssetId(assetId: string) {
    if (this.pool.has(assetId)) return;
    const hasPhysical = await assetStore.has(assetId);
    if (!hasPhysical) return;

    const item = await assetStore.get(assetId); // light-path get; guards stale schema
    if (!item || this.pool.has(assetId)) return; // Double check
    // Elastic warmup: L3 decoding is disabled for low-end devices
    this.warmAsset(item, undefined, { notify: this.memoryClass !== 'low' });
  }

  /**
   * Background predictive scheduling and perception scanning (debounced)
   */
  scanAndPrewarm(context: { historyPast?: { undoPatches?: { value: unknown; path: string }[] }[], activeLayerAssetIds?: string[] }) {
    if (this.scanWarmTimeout) clearTimeout(this.scanWarmTimeout);
    this.scanWarmTimeout = setTimeout(() => {
      const idsToPrewarm = new Set<string>();

      // 1. History Depth Prediction (Top 3)
      if (context.historyPast && Array.isArray(context.historyPast)) {
        const recentSteps = context.historyPast.slice(0, 3);
        for (const step of recentSteps) {
          if (step.undoPatches) {
            for (const patch of step.undoPatches) {
              if (typeof patch.value === 'string' && 
                 (patch.path.endsWith('/assetId') || patch.path.endsWith('/src'))) {
                idsToPrewarm.add(patch.value);
              }
            }
          }
        }
      }

      // 2. Layer Prediction
      if (context.activeLayerAssetIds) {
        context.activeLayerAssetIds.forEach(id => {
          if (id) idsToPrewarm.add(id);
        });
      }

      idsToPrewarm.forEach(id => this.warmByAssetId(id));
    }, 150);
  }

  acquire(assetId: string, ownerId: string) {
    const asset = this.pool.get(assetId);
    if (asset) {
      asset.owners.add(ownerId);
      asset.state = AssetState.READY;
      asset.lastUsedAt = Date.now();
    }
  }

  release(assetId: string, ownerId: string) {
    const asset = this.pool.get(assetId);
    if (asset) {
      asset.owners.delete(ownerId);
      asset.lastUsedAt = Date.now();
      if (asset.owners.size === 0) asset.state = AssetState.STALE;
    }
  }

  /**
   * Synchronous pool-only probe: returns the in-memory pool entry or
   * `undefined`. Bytes go through `getBlob`, not here.
   */
  getPooled(assetId: string): InMemAsset | undefined {
    return this.pool.get(assetId);
  }

  /**
   * Synchronous UI-preview resolution, mint-on-first-use: returns the entry's
   * cached ObjectURL, or mints ONE from the entry's display blob and caches it
   * on the pool entry (idempotent — repeated calls return the same string
   * until the entry is revoked). `undefined` while the asset does not exist,
   * or its bytes are still in flight (deferred-encode window, blob-less
   * record) — never a fabricated placeholder: callers render a fallback
   * instead. The minted URL lives on the pool entry and is revoked with it,
   * so mint counts stay bounded at one per asset per session. A pool entry
   * therefore can never hand out a non-ObjectURL string here: `url` is either
   * a minted ObjectURL, the built-in transparent pixel's `data:` URL, or
   * `undefined`.
   */
  getObjectURL(assetId: string): string | undefined {
    const entry = this.pool.get(assetId);
    if (!entry) return undefined;
    if (entry.url) return entry.url;
    if (!entry.blob) return undefined;
    const url = URL.createObjectURL(entry.blob);
    entry.url = url;
    return url;
  }

  /**
   * Read-only display-blob resolution for the renderer's bitmap cache:
   * the in-memory pool first (covers the deferred-encode backfill the moment
   * it lands), then the persisted store (cold sessions, LRU-evicted entries).
   * Never mints URLs and never touches lifecycle state — a pure read for
   * main-thread decodes keyed by asset id.
   */
  async getBlob(id: string): Promise<Blob | undefined> {
    const pooled = this.pool.get(id);
    if (pooled?.blob) return pooled.blob;
    const record = await assetStore.get(id);
    return record?.blob instanceof Blob ? record.blob : undefined;
  }

  /**
   * Resolves an asset to a live pool entry, falling back to the persisted
   * store when the pool holds nothing usable. This is the pack path's
   * resolver (`Hydrating.dehydrate`): the pool is the fast path, but a pool
   * miss alone is NOT evidence of loss — after an HMR rebuild or a full page
   * reload the pool can be empty while IndexedDB still holds the complete
   * record, and reading only the pool misjudges that as "no stored bytes"
   * and aborts the save.
   *
   * Order of operations:
   * 1. Wait out an in-flight deferred encode (`ensureStored`). A rejection is
   *    swallowed — a failed encode must still let the caller see the pool
   *    metadata (or store bytes) instead of aborting.
   * 2. Pool fast path: an entry WITH bytes returns directly — zero extra IDB
   *    reads on the hot path (identical cost to the former gate+getPooled
   *    sequence for every healthy asset).
   * 3. Store fallback: read the persisted record. If a revoke landed while
   *    the read was in flight (`revokeGeneration` moved), the result is stale
   *    — return `undefined` rather than resurrecting a torn-down asset.
   * 4. Materialize: a pool-missing record is warmed in (no `onLoaded` —
   *    rehydration is storage recovery, not a fresh ingest worth cache
   *    warming for). An existing blob-less entry (a `failDeferred` leftover)
   *    has its bytes backfilled in place, provided it is still the live entry.
   *
   * `undefined` means the asset exists NOWHERE (neither pool nor store) —
   * the caller's signal to fail loudly rather than pack a blank layer.
   */
  async ensureEntry(id: string): Promise<InMemAsset | undefined> {
    try {
      await this.ensureStored(id);
    } catch {
      // Deferred encode failed (or the window was revoke-cancelled): keep
      // going — the pool metadata or the persisted store may still serve.
    }

    const pooled = this.pool.get(id);
    if (pooled?.blob) return pooled;

    const gen = this.revokeGeneration;
    const item = await assetStore.get(id);
    if (this.revokeGeneration !== gen) return undefined;

    if (!pooled && item?.blob instanceof Blob) {
      this.warmAsset(item, undefined, { notify: false });
      return this.pool.get(id);
    }
    if (pooled && item?.blob instanceof Blob && this.pool.get(id) === pooled) {
      pooled.blob = item.blob;
    }
    return pooled;
  }

  /**
   * Idempotent backfill of a salvage re-encode produced by the packer.
   *
   * When `dehydrate` re-encodes display bytes from the in-memory bitmap (a
   * deferred bake whose encode failed, or an asset whose pool entry was torn
   * down), those bytes exist only inside the returned pool — nothing on disk
   * holds them. The state shards written in the same save reference the
   * asset id, so BEFORE those shards land the bytes must reach the store;
   * otherwise the persisted document points at an id with no bytes anywhere
   * and every later save of the affected frames fails permanently.
   *
   * Idempotent by construction: a no-op when the pool entry already has
   * bytes or the store already holds the id, so a normal asset (whose pool
   * entry is byte-backed by `register`/`commitDeferred`) never pays a store
   * write or read here.
   *
   * The persisted record keeps the salvage's collected identity. When that
   * identity claims a high-depth truth, the channel is carried from the live
   * pool entry — the same registration-path derivation `register`/
   * `registerDeferred` use — so a post-reload `getHD` routes to the key
   * space the truth actually lives under (the salvage re-encode itself is an
   * 8-bit WebP display proxy; it neither replaces nor erases the truth).
   */
  async persistSalvaged(
    id: string,
    salvaged: {
      blob: Blob;
      width: number;
      height: number;
      dprScale?: number;
      sourceFileName?: string;
      colorIdentity?: ColorIdentity;
    },
  ): Promise<void> {
    if (this.pool.get(id)?.blob) return;
    if (await assetStore.has(id)) return;

    const identity = normalizeIdentity(salvaged.colorIdentity);
    // Explicit per-field construction, same discipline as `commitDeferred`:
    // no runtime-only field ever leaks into IDB.
    const record: StoredAsset = {
      id,
      width: salvaged.width,
      height: salvaged.height,
      dprScale: salvaged.dprScale,
      sourceFileName: salvaged.sourceFileName,
      ...identity,
      ...(identity.dataFormat ? { hdChannel: this.pool.get(id)?.hdChannel ?? 'dec' } : {}),
      blob: salvaged.blob,
      timestamp: Date.now(),
    };
    await assetStore.set(id, record);

    const pooled = this.pool.get(id);
    if (pooled && !pooled.blob) {
      // `failDeferred` leftover: backfill the surviving entry in place so the
      // session keeps its identity (and preview surfaces can mint now).
      pooled.blob = salvaged.blob;
      (pooled as InMemAsset & { timestamp?: number }).timestamp = record.timestamp;
      this.notify();
    } else if (!pooled) {
      // Entry torn down before the flush: bring the record back under pool
      // management silently (recovery, not a fresh ingest).
      this.warmAsset(record, undefined, { notify: false });
    }
  }

  private revoke(id: string) {
    const asset = this.pool.get(id);
    if (asset) {
      // Bump the epoch FIRST so any `ensureEntry` awaiting a store read for
      // this (or any) asset observes the change and abandons its stale result.
      this.revokeGeneration++;
      // Cancel any in-flight deferred persist FIRST: a background encode may
      // still be running against pixels this revoke is dropping. Resolving
      // (not rejecting) is deliberate — a teardown is not an error, and a
      // rejection would hang-or-noise every external `ensureStored`
      // waiter with an unhandled rejection. `commitDeferred`'s guards
      // observe `cancelled` (or the missing pool entry) and skip/remove the
      // store write, so no orphan blob lands on disk after this point.
      const pending = this.pendingPersists.get(id);
      if (pending) {
        pending.cancelled = true;
        this.pendingPersists.delete(id);
        pending.resolve();
      }
      // Reclaim the cached preview URL if one was minted. The entry's url is
      // by construction a minted ObjectURL (or the built-in transparent
      // pixel's `data:` URL, whose revoke is a harmless no-op at the DOM
      // boundary) — no prefix special-case is needed.
      if (asset.url) {
        URL.revokeObjectURL(asset.url);
      }
      this.pool.delete(id);
      this.notify();
      resourceTracker.release(`asset:${id}`);
      // Notify engine layer to evict its caches (Worker cache + high-depth
      // channel) — the eviction handlers live engine-side via this seam.
      this.callbacks.onReleased?.(id);
      // Delete ordering: erase the light record FIRST (so a concurrent
      // get() sees the asset as absent), THEN the heavy payloads in id order:
      // the `dec:` decoded pixels, then the `brew:` 16-bit paint-commit
      // truth; any residual dec:/brew: entry is a safety net for the
      // grace-protected reclaim scans. Raw blobs (raw:${hash}) are cleaned
      // separately by the raw orphan sweep.
      assetStore.remove(id)
        .then(() => assetStore.removeDec(id))
        .then(() => assetStore.removeBrew(id))
        .catch(err => {
          console.error(`[AssetService] Failed to remove physical asset ${id} from store:`, err);
        });
    }
  }

  beginSession() { this.activeSessions++; }
  endSession() { this.activeSessions = Math.max(0, this.activeSessions - 1); }
  async withSession<T>(task: () => Promise<T>): Promise<T> {
    try { this.beginSession(); return await task(); } finally { this.endSession(); }
  }

  sweep(activeIdsInState: Set<string>, force = false) {
    if (this.activeSessions > 0) return;
    const toRevoke: string[] = [];
    const now = Date.now();
    const GRACE_PERIOD = force ? 0 : 5000;

    for (const [id, asset] of this.pool.entries()) {
      if (id === 'asset-transparent-pixel') continue; // Protect built-in transparent pixel asset from garbage collection
      if (activeIdsInState.has(id)) {
        this.acquire(id, 'slow-track');
        this.pendingRegistrations.delete(id);
      } else {
        // Release WITHOUT the lastUsedAt refresh `release()` performs: the
        // grace period must measure the time since the last real USE (an
        // active sighting), not since the last sweep — the refresh made
        // `now - lastUsedAt > GRACE_PERIOD` permanently false for every
        // non-active asset, so the revoke pipeline below was unreachable.
        asset.owners.delete('slow-track');
        if (asset.owners.size === 0) asset.state = AssetState.STALE;
      }

      // 💡 If it is a forced GC (e.g. deleting an artboard), ignore the 5-second grace period and suspension protection, and reclaim directly
      const isGracePeriodExpired = force || (now - asset.lastUsedAt > GRACE_PERIOD);
      // TTL-aware birth protection: a stamp protects ONLY while fresh. An
      // expired stamp no longer pins — an asset registered more than
      // PENDING_REGISTRATION_TTL_MS ago that the document still has not
      // referenced is an orphan by definition (the legitimate register→commit
      // chain is milliseconds), so it falls through to the normal
      // STALE → grace → revoke pipeline like any other unreferenced asset.
      const stampTime = this.pendingRegistrations.get(id);
      const isNotProtected = force || stampTime === undefined || (now - stampTime > PENDING_REGISTRATION_TTL_MS);

      if (asset.owners.size === 0 && asset.state === AssetState.STALE && isNotProtected && isGracePeriodExpired) {
        toRevoke.push(id);
      }
    }
    toRevoke.forEach(id => this.revoke(id));

    // Build the protected set for the heavy-payload orphan-reclaim scan:
    //   protected = activeIdsInState ∪ fresh pendingRegistrations (new-asset grace)
    //             ∪ pool entries still inside their grace window.
    // A high-depth asset orphaned during a single reload never enters the pool
    // → is never revoke()'d → its ~192MB `dec:` would leak forever without this
    // independent scan. Grace protection ALSO covers the `raw:` scan now:
    // a just-written raw: has a naked window between storeRaw and the id landing
    // in activeIdsInState (addFrame commit + 2s debounce), so the raw branch must
    // consult pendingRegistrations too — its former "grace-free by design" was a hazard.
    const decGracePeriod = force ? 0 : GRACE_PERIOD;
    const protectedHeavyIds = new Set<string>(activeIdsInState);
    // Fresh stamps only — an expired stamp stops protecting the heavy
    // payloads too (same TTL rule as the pool revocation above).
    for (const [pid, stampTime] of this.pendingRegistrations) {
      if (now - stampTime <= PENDING_REGISTRATION_TTL_MS) protectedHeavyIds.add(pid);
    }
    for (const [id, asset] of this.pool.entries()) {
      if (now - asset.lastUsedAt <= decGracePeriod) protectedHeavyIds.add(id);
    }
    // Hygiene: drop expired stamps so the map stays bounded (a stamp whose
    // asset was never referenced is dead weight after its TTL anyway).
    for (const [pid, stampTime] of this.pendingRegistrations) {
      if (now - stampTime > PENDING_REGISTRATION_TTL_MS) this.pendingRegistrations.delete(pid);
    }
    // `raw:` is keyed by fileHash while the protected ids are `${fileHash}#${index}`,
    // so a precise `.has()` always misses — pre-extract the protected file hashes
    // once and test the raw scan by prefix membership against this set.
    const protectedFileHashes = new Set<string>();
    for (const pid of protectedHeavyIds) protectedFileHashes.add(fileHashOf(pid));

    // Clean up orphaned heavy payloads in IDB (not tracked by pool).
    // `raw:${fileHash}` = encoded source; `dec:${id}` = decoded f16 naked pixels;
    // `brew:${id}` = 16-bit paint-commit truth pixels.
    // When a frame is deleted, its frame.assetId disappears from activeIdsInState.
    assetStore.keys().then(async (allKeys) => {
      // Display records orphaned by the SAME protected set the raw:/dec:
      // scans trust — the third keyspace, closed into the same auto-reclaim
      // policy (the panel's manual Purge stays as the immediate bypass path).
      const displayCandidates: string[] = [];
      for (const key of allKeys) {
        if (key.startsWith('raw:')) {
          // Encoded source, keyed by fileHash (one physical file, one copy) and
          // shared by every page: alive ⟺ any protected id carries this fileHash
          // as its `#` prefix. Same-source multi-page survives while any one page
          // is still live; a just-imported raw: is grace-protected via a fresh pendingRegistrations stamp.
          const fileHash = key.slice(4);
          if (!protectedFileHashes.has(fileHash)) {
            assetStore.removeRaw(fileHash).catch(err => {
              console.error(`[AssetService] Failed to remove orphaned raw blob ${fileHash}:`, err);
            });
          }
        } else if (key.startsWith('dec:')) {
          // Decoded f16 naked pixels (bake products / high-depth imports).
          // Grace-protected: reclaim only when NOT in the protected set. Keyed by
          // the WHOLE id (per-page), so a precise `.has()` is correct here.
          const decId = key.slice(4);
          if (!protectedHeavyIds.has(decId)) {
            assetStore.removeDec(decId).catch(err => {
              console.error(`[AssetService] Failed to remove orphaned dec buffer ${decId}:`, err);
            });
          }
        } else if (key.startsWith('brew:')) {
          // 16-bit paint-commit truth pixels (deferred high-depth paint bakes).
          // Same grace-protected rule as the dec: scan above: reclaim only when
          // NOT in the protected set, keyed by the WHOLE id (a UUID on the
          // deferred paint path), so a precise `.has()` is correct here. This
          // branch MUST sit before the display fallback below — an unhandled
          // brew: key would otherwise be treated as a display-record candidate
          // and read as a (nonexistent) light record.
          const brewId = key.slice(5);
          if (!protectedHeavyIds.has(brewId)) {
            assetStore.removeBrew(brewId).catch(err => {
              console.error(`[AssetService] Failed to remove orphaned brew buffer ${brewId}:`, err);
            });
          }
        } else if (key !== 'asset-transparent-pixel' && !protectedHeavyIds.has(key)) {
          displayCandidates.push(key);
        }
      }
      // Display-record reclaim: the protected set answers "orphaned"; the
      // record's own persisted timestamp answers "aged" — BOTH must hold
      // before auto-removal. `force` (panel Force GC / artboard deletion)
      // bypasses the age gate; a missing timestamp on a legacy record is
      // never auto-removed (manual Purge handles those). Removing a display
      // record orphans its raw:/dec: companions, which the scans above (or
      // the next sweep) reclaim through the same protected set — no extra
      // cascade code.
      if (displayCandidates.length === 0) return;
      const removals: Array<Promise<unknown>> = [];
      let removed = 0;
      let bytes = 0;
      for (const key of displayCandidates) {
        const record = await assetStore.get(key);
        if (!record) continue;
        if (!force && (!record.timestamp || now - record.timestamp < DISPLAY_ORPHAN_RECLAIM_AGE_MS)) continue;
        bytes += record.blob instanceof Blob ? record.blob.size : 0;
        removals.push(assetStore.remove(key));
        this.callbacks.onReleased?.(key);
        removed++;
      }
      await Promise.all(removals);
      if (removed > 0) {
        // Non-silent by contract: one aggregated audit line per reclaim batch.
        console.info(`[AssetService] Display-orphan sweep: removed ${removed} store records (${(bytes / 1024).toFixed(1)} KB)`);
      }
    }).catch(err => {
      console.error('[AssetService] Heavy-payload GC scan failed:', err);
    });
  }

  async clear() {
    for (const [id] of this.pool) this.revoke(id);
    this.pool.clear();
    this.pendingRegistrations.clear();
    await assetStore.clear();
  }

  getPool(): Record<string, InMemAsset> {
    const obj: Record<string, InMemAsset> = {};
    for (const [id, entry] of this.pool.entries()) {
      obj[id] = entry;
    }
    return obj;
  }

  /**
   * Light-weight IDB audit for diagnostics UIs: scans the ENTIRE asset store
   * (display records + `raw:`/`dec:`/`brew:` heavy payloads) and returns per-entry
   * METADATA only — never blob bytes for display assets (a Blob reference
   * deserializes cheaply; `blob.size` is metadata, not a copy). `raw:`/`dec:`
   * values ARE their payloads, so they are read ONE AT A TIME sequentially to
   * cap peak memory, sized, and immediately released. The in-memory `pool`
   * only ever knows what THIS session hydrated; this method is the store-level
   * truth diagnostics need (orphan detection, dead-weight accounting).
   */
  async auditStore(): Promise<AssetStoreAuditEntry[]> {
    const entries: AssetStoreAuditEntry[] = [];
    const keys = await assetStore.keys();
    const displayKeys = keys.filter((k) => !k.startsWith('raw:') && !k.startsWith('dec:') && !k.startsWith('brew:'));
    // Display records first (cheap: Blob refs only), then heavy payloads one-by-one.
    for (const key of displayKeys) {
      const record = await assetStore.get(key);
      if (!record) continue;
      entries.push({
        key,
        kind: 'display',
        size: record.blob instanceof Blob ? record.blob.size : -1,
        width: record.width,
        height: record.height,
        timestamp: record.timestamp,
        sourceFileName: record.sourceFileName,
        dataFormat: record.dataFormat,
      });
    }
    for (const key of keys) {
      if (key.startsWith('raw:')) {
        const blob = await assetStore.getRaw(key.slice(4));
        if (blob) entries.push({ key, kind: 'raw', size: blob.size });
      } else if (key.startsWith('dec:')) {
        const data = await assetStore.getDec(key.slice(4));
        if (data) entries.push({ key, kind: 'dec', size: data.byteLength });
      } else if (key.startsWith('brew:')) {
        const data = await assetStore.getBrew(key.slice(5));
        if (data) entries.push({ key, kind: 'brew', size: data.byteLength });
      }
    }
    return entries;
  }

  /**
   * Purges every persisted entry NOT protected by `referencedIds` (the
   * document-referenced set the caller derives from the CURRENT state —
   * frames + history, the same authority as `sweep`). Protection is
   * deliberately OVER-broad (数据安全不对称: a falsely-kept entry wastes
   * space, a falsely-deleted one destroys user pixels):
   *   `referencedIds` ∪ fresh pendingRegistrations (birth grace) ∪ session pool ∪ the
   *   system placeholder. `raw:` blobs stay while ANY protected id carries
   *   their file-hash prefix (multi-page sharing).
   *
   * Unlike `sweep`, this scans the STORE keys directly, so it reaches
   * entries the session pool never hydrated (the class of dead weight
   * `sweep` structurally cannot see). Each purged display/dec/brew id fires
   * `onReleased` so engine-side caches (high-depth channel, worker cache)
   * evict through the sanctioned seam — this service stays engine-agnostic.
   * Callers should refresh their audit afterwards.
   */
  async purgeOrphans(referencedIds: Set<string>): Promise<{ removed: number; bytes: number }> {
    const protectedIds = new Set<string>(referencedIds);
    protectedIds.add('asset-transparent-pixel');
    // Fresh stamps only — an expired stamp no longer pins (TTL rule).
    for (const [pid, stampTime] of this.pendingRegistrations) {
      if (Date.now() - stampTime <= PENDING_REGISTRATION_TTL_MS) protectedIds.add(pid);
    }
    for (const id of this.pool.keys()) protectedIds.add(id);
    const protectedFileHashes = new Set<string>();
    for (const id of protectedIds) protectedFileHashes.add(fileHashOf(id));

    const keys = await assetStore.keys();
    const removals: Array<Promise<unknown>> = [];
    let removed = 0;
    let bytes = 0;
    for (const key of keys) {
      if (key.startsWith('raw:')) {
        if (protectedFileHashes.has(key.slice(4))) continue;
        removals.push(assetStore.removeRaw(key.slice(4)));
        removed++;
      } else if (key.startsWith('dec:')) {
        // `dec:` keys off the WHOLE bare asset id (no prefix) — strip before
        // testing the protected set. `removeDec` adds the prefix itself, so it
        // takes the bare id too; and the engine seam is released with the bare
        // id its caches are keyed by.
        const decId = key.slice(4);
        if (protectedIds.has(decId)) continue;
        removals.push(assetStore.removeDec(decId));
        removed++;
        this.callbacks.onReleased?.(decId);
      } else if (key.startsWith('brew:')) {
        // `brew:` keys off the WHOLE bare asset id exactly like `dec:` —
        // strip before testing the protected set, purge via `removeBrew`
        // (which re-adds the prefix), and release the engine seam with the
        // bare id its caches are keyed by.
        const brewId = key.slice(5);
        if (protectedIds.has(brewId)) continue;
        removals.push(assetStore.removeBrew(brewId));
        removed++;
        this.callbacks.onReleased?.(brewId);
      } else {
        if (protectedIds.has(key)) continue;
        const record = await assetStore.get(key);
        if (!record) continue;
        bytes += record.blob instanceof Blob ? record.blob.size : 0;
        removals.push(assetStore.remove(key));
        removed++;
        this.callbacks.onReleased?.(key);
      }
    }
    await Promise.all(removals);
    return { removed, bytes };
  }

  /**
   * Dedicated to the StorageInfoPanel diagnostics UI. On-demand preview URL
   * for ONE persisted entry. OWNERSHIP SPLIT by kind: a `raw:` result is a
   * fresh one-shot ObjectURL the caller must revoke; a `display` result is
   * the pool entry's shared cached preview (via `getObjectURL` — owned by the
   * pool, revoked with the entry, NEVER by the caller). `dec:` keys are
   * OUTSIDE this contract: naked float pixel arrays with no container are not
   * previewable without a full render pass, so callers must never invoke this
   * with a dec: key. A display key this session never hydrated reports null
   * rather than minting from the store: registration is storage, not UI, and
   * diagnostics surfaces treat "no preview" as an expected state for
   * unhydrated entries.
   */
  async getAssetPreviewUrl(key: string): Promise<string | null> {
    try {
      if (key.startsWith('raw:')) {
        const blob = await assetStore.getRaw(key.slice(4));
        return blob ? URL.createObjectURL(blob) : null;
      }
      // Display key: wait out a deferred-encode window first — without the
      // gate, the pool read below would see no bytes yet and report a false
      // "no preview" for an asset whose bytes are still being encoded. A
      // rejected gate (failed encode) falls into the catch → null, which the
      // diagnostics UI already treats as "no preview available".
      await this.ensureStored(key);
      return this.getObjectURL(key) ?? null;
    } catch {
      return null;
    }
  }
}

export const createAssetService = (callbacks?: AssetServiceCallbacks) => new AssetService(callbacks);
