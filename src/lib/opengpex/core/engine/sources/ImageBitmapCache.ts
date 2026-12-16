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
 * ImageBitmapCache — the SINGLE main-thread cache for decoded asset bitmaps.
 *
 * Engine V2 version — reused from v1 with identical API.
 * This is the main-thread "truth source" for all decoded ImageBitmaps:
 *
 *   • Onscreen rendering (drawImage / tile fallback / bitmap mask)
 *   • FilterFastTrack preview
 *   • PixelFacade.decode.{bitmap, dimensions, contentBounds}
 *   • Plugin overlays (Brush, Clip wand, Adjustment histogram, AITools)
 *   • CanvasStage.subscribe → render loop redraw trigger
 *
 * Storage type is `ImageBitmap` because it is:
 *   - accepted directly by ctx.drawImage(...)
 *   - transferable to Web Workers with zero copy
 *   - decoded only once per asset id
 *
 * Invariant: ImageBitmapCache is the main-thread
 * ONLY bitmap truth source.
 */

import type { AssetService } from '@opengpex/editor/core/types';
import { recordCacheRead } from './cachePerf';

/**
 * Guard for non-browser (SSR / Node test) environments where
 * ImageBitmap APIs are absent.
 */
const isBitmapCapable =
  typeof globalThis !== 'undefined' &&
  typeof (globalThis as { createImageBitmap?: unknown }).createImageBitmap === 'function';

export class ImageBitmapCache {
  private cache: Map<string, ImageBitmap> = new Map();
  private pending: Map<string, Promise<ImageBitmap>> = new Map();
  /**
   * Pin refcounts per asset id. A pinned entry is protected from eviction:
   * during a deferred-encode window the in-memory ImageBitmap is the ONLY
   * complete pixel copy (the encoded bytes have been released and re-encoding
   * is pending), so dropping it would leave every later fetch of that asset
   * id missing forever. Pins guard against eviction, not against overwrite —
   * `set` may still replace the bitmap underneath a pin.
   */
  private pinned: Map<string, number> = new Map();
  private listeners: Set<() => void> = new Set();

  /** Byte source for internal-id misses; unassigned until bootstrap wiring. */
  private assets: Pick<AssetService, 'getBlob'> | undefined;

  constructor(assets?: Pick<AssetService, 'getBlob'>) {
    this.assets = assets;
  }

  // ────────────────────────────────────────────────────────────
  // Subscription
  // ────────────────────────────────────────────────────────────

  public subscribe(callback: () => void): () => void {
    this.listeners.add(callback);
    return () => {
      this.listeners.delete(callback);
    };
  }

  private notify(): void {
    this.listeners.forEach((cb) => cb());
  }

  // ────────────────────────────────────────────────────────────
  // Read API
  // ────────────────────────────────────────────────────────────

  /** Sync lookup — returns the cached bitmap or undefined. */
  public get(assetId: string): ImageBitmap | undefined {
    return this.cache.get(assetId);
  }

  /**
   * Sync-return + async-load contract:
   *   - Cached → return immediately.
   *   - Missing → kick off Blob resolution → createImageBitmap;
   *     subscribers notified when bitmap lands; returns undefined.
   *
   * SAFE INSIDE THE SCENE REDUCTION: `SceneAssembler.buildContent` (a
   * memoized-by-reference reduction) calls this through the injected
   * `getBitmapSource` seam on every content frame. The hidden I/O is sound
   * because a miss dedups through `pending` (never a repeat decode), the
   * landing `notify()` reaches the stage's dirty flag and forces a rebuild
   * next tick, and this frame simply renders the not-yet-loaded fallback —
   * degrade-then-upgrade, never a stale memo. Full contract narrative on
   * `SceneAssembler.buildContent` (HIDDEN-I/O CONTRACT).
   */
  public getOrFetch(assetId: string): ImageBitmap | undefined {
    const hit = this.cache.get(assetId);
    if (hit) {
      recordCacheRead('bitmapHits');
      return hit;
    }
    if (!isBitmapCapable) return undefined;
    if (this.pending.has(assetId)) return undefined;
    recordCacheRead('bitmapColdMisses');
    void this.startLoad(assetId);
    return undefined;
  }

  /**
   * Awaitable variant of getOrFetch: cache hit resolves immediately, a miss
   * resolves when the decode lands. Shares the SAME pending table as
   * getOrFetch, so a probe-then-await sequence (or two concurrent callers on
   * different APIs) dedups into ONE decode — there are no parallel loader
   * paths into this cache.
   */
  public load(assetId: string): Promise<ImageBitmap> {
    const hit = this.cache.get(assetId);
    if (hit) return Promise.resolve(hit);
    const pending = this.pending.get(assetId);
    if (pending) return pending;
    recordCacheRead('bitmapColdMisses');
    return this.startLoad(assetId);
  }

  // ────────────────────────────────────────────────────────────
  // Write API
  // ────────────────────────────────────────────────────────────

  /**
   * Directly install a bitmap (e.g. produced by Worker result or overlay bake).
   * Overwrites any previous entry and closes the old bitmap.
   */
  public set(assetId: string, bitmap: ImageBitmap): void {
    const prev = this.cache.get(assetId);
    if (prev && prev !== bitmap) {
      try { prev.close(); } catch { /* ignore */ }
    }
    this.cache.set(assetId, bitmap);
    this.notify();
  }

  /**
   * Warm cache from a Blob (e.g. after Worker produces a result blob).
   * Decodes the blob into an ImageBitmap and stores it.
   *
   * Skips decode when the cache already holds a bitmap for `assetId`.
   * This prevents a redundant decode + notify cycle when writeBitmap()
   * has already injected a pre-decoded bitmap (paint bake pipeline).
   */
  public async warmFromBlob(assetId: string, blob: Blob): Promise<void> {
    if (!isBitmapCapable) return;
    // Fast exit: another path (e.g. writeBitmap) already populated the cache.
    if (this.cache.has(assetId)) {
      return;
    }
    try {
      // Decode image blob using default color management so embedded ICC profiles
      // (e.g. Display P3) are preserved and correctly tagged on the ImageBitmap.
      // This ensures WebGPU's copyExternalImageToTexture performs an identity copy.
      const bitmap = await createImageBitmap(blob, {
        imageOrientation: 'from-image',
      });

      // Re-check after async gap — writeBitmap may have populated the entry
      // while createImageBitmap was in progress.
      if (this.cache.has(assetId)) {
        bitmap.close();
        return;
      }
      this.set(assetId, bitmap);
    } catch (err) {
      console.warn('[ImageBitmapCache] warmFromBlob failed for', assetId, err);
    }
  }

  /**
   * Return a caller-owned clone suitable for postMessage transfer.
   * Near-zero cost (GPU-side refcount, NOT full re-decode).
   */
  public async acquireOwned(assetId: string): Promise<ImageBitmap | null> {
    const hit = this.cache.get(assetId);
    if (!hit) return null;
    if (!isBitmapCapable) return null;
    try {
      return await createImageBitmap(hit);
    } catch (err) {
      console.warn('[ImageBitmapCache] acquireOwned failed for', assetId, err);
      return null;
    }
  }

  // ────────────────────────────────────────────────────────────
  // Eviction
  // ────────────────────────────────────────────────────────────

  /**
   * Pin an asset id with +1 refcount so `delete` refuses to evict it.
   *
   * Why pins exist: during a deferred-encode window the in-memory
   * ImageBitmap is the only complete pixel copy — the encoded bytes were
   * released and a re-encode is still pending — so evicting the bitmap here
   * would make every later fetch of that asset id miss permanently, with
   * no bytes on disk to recover from. Pinning is therefore allowed before the
   * entry exists (pin first, write later) and does NOT block `set`: pins
   * prevent eviction, not overwrite, so the writeBitmap overwrite path stays
   * fully usable while a pin is held.
   */
  public pin(assetId: string): void {
    this.pinned.set(assetId, (this.pinned.get(assetId) ?? 0) + 1);
  }

  /**
   * Release one pin refcount. Unknown keys are a silent no-op (no error, no
   * negative counts); reaching zero removes the key so the pin map cannot
   * accumulate stale entries.
   */
  public unpin(assetId: string): void {
    const count = this.pinned.get(assetId) ?? 0;
    if (count <= 0) return;
    if (count === 1) {
      this.pinned.delete(assetId);
    } else {
      this.pinned.set(assetId, count - 1);
    }
  }

  /**
   * Evict one entry, unless it is pinned (and `force` is not set). A refused
   * delete is a complete no-op: the bitmap is not closed, pending loads are
   * not cancelled, and subscribers are not notified. `force === true` deletes
   * unconditionally and drops the pin record too — once the bitmap is gone a
   * leftover pin is meaningless and would silently block future deletes.
   */
  public delete(assetId: string, force = false): void {
    if ((this.pinned.get(assetId) ?? 0) > 0 && !force) return;
    this.pinned.delete(assetId);
    const prev = this.cache.get(assetId);
    if (prev) {
      try { prev.close(); } catch { /* ignore */ }
    }
    this.cache.delete(assetId);
    this.pending.delete(assetId);
    this.notify();
  }

  /**
   * Full reset: close every bitmap, drop pending loads AND pin state. `clear`
   * is the user-driven "empty everything" reset (sole caller:
   * PixelFacade.clearCache), so pins must not survive it — otherwise a
   * cleared-then-repopulated entry could never be deleted again.
   */
  public clear(): void {
    for (const bmp of this.cache.values()) {
      try { bmp.close(); } catch { /* ignore */ }
    }
    this.cache.clear();
    this.pending.clear();
    this.pinned.clear();
    this.notify();
  }

  // ────────────────────────────────────────────────────────────
  // Internals
  // ────────────────────────────────────────────────────────────

  /**
   * Miss-path loader: resolve the asset's Blob through the injected
   * AssetService (asset pool → persisted store), decode to an ImageBitmap,
   * and land it in the cache. Keys are asset ids and are NEVER fetched — an
   * id is not a URL and a fetch would at best 404, at worst hit a wrong
   * resource.
   */
  /**
   * Bootstrap wiring of the byte source (composition root only, once, right
   * after the AssetService instance exists). The cache itself is eagerly
   * created, so direct-import consumers always hold a live instance; a cold
   * miss BEFORE wiring fails loudly in startLoad instead of silently
   * degrading.
   */
  public wireAssets(assets: Pick<AssetService, 'getBlob'>): void {
    this.assets = assets;
  }

  private startLoad(assetId: string): Promise<ImageBitmap> {
    const promise = (async (): Promise<ImageBitmap> => {
      if (!this.assets) {
        throw new Error(`[ImageBitmapCache] assets not wired; cannot resolve internal asset: ${assetId}`);
      }
      const blob = await this.assets.getBlob(assetId);
      if (!blob) {
        throw new Error(`[ImageBitmapCache] Blob not found for asset: ${assetId}`);
      }
      // Decode image blob using default color management so embedded ICC profiles
      // (e.g. Display P3) are respected and appropriately tagged for identity upload.
      return createImageBitmap(blob, {
        imageOrientation: 'from-image',
      });
    })();
    this.pending.set(assetId, promise);

    promise.then(
      (bmp) => {
        if (this.pending.get(assetId) !== promise) {
          try { bmp.close(); } catch { /* ignore */ }
          return;
        }
        this.pending.delete(assetId);
        const prev = this.cache.get(assetId);
        if (prev && prev !== bmp) {
          try { prev.close(); } catch { /* ignore */ }
        }
        this.cache.set(assetId, bmp);
        this.notify();
      },
      (err) => {
        if (this.pending.get(assetId) === promise) {
          this.pending.delete(assetId);
        }
        console.warn('[ImageBitmapCache] load failed for', assetId, err);
      },
    );
    return promise;
  }
}

// Eagerly self-created so every direct-import consumer always holds a live
// instance (no TDZ window, no undefined cache in tests or early imports).
// The BYTE SOURCE is wired later by the composition root via wireAssets —
// cold misses before wiring fail loudly in startLoad instead of silently
// degrading.
//
// Dev-mode HMR resilience: module re-evaluations (Fast Refresh after editing
// a neighbouring module) must not drop already-decoded bitmaps, so the
// instance is parked on globalThis and reused across re-evaluations. During
// a deferred-encode window those bitmaps are the ONLY pixel copy in
// existence — losing them turns every later save of the affected frames into
// a hard pack failure. Production evaluates the module once per page load
// and always constructs fresh. Byte-source rewiring is unaffected: the
// composition root calls `wireAssets` on whatever instance is live here, so
// an HMR-rebuilt AssetService re-binds automatically.
// NOTE: editing THIS class's method bodies still needs a manual page refresh
// — the cached instance keeps the previous prototype.
function resolveImageBitmapCacheSingleton(): ImageBitmapCache {
  if (process.env.NODE_ENV !== 'production') {
    const host = globalThis as typeof globalThis & { __gpexImageBitmapCache?: ImageBitmapCache };
    if (!host.__gpexImageBitmapCache) host.__gpexImageBitmapCache = new ImageBitmapCache();
    return host.__gpexImageBitmapCache;
  }
  return new ImageBitmapCache();
}

export const imageBitmapCache = resolveImageBitmapCacheSingleton();
