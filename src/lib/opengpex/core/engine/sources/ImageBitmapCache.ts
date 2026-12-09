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
 *   - decoded only once per URL
 *
 * Invariant: ImageBitmapCache is the main-thread
 * ONLY bitmap truth source.
 */

import { recordCacheRead } from './cachePerf';

/**
 * Guard for non-browser (SSR / Node test) environments where
 * ImageBitmap APIs are absent.
 */
const isBitmapCapable =
  typeof globalThis !== 'undefined' &&
  typeof (globalThis as { createImageBitmap?: unknown }).createImageBitmap === 'function';

class ImageBitmapCache {
  private static instance: ImageBitmapCache;
  private cache: Map<string, ImageBitmap> = new Map();
  private pending: Map<string, Promise<ImageBitmap>> = new Map();
  /**
   * Pin refcounts per source key. A pinned entry is protected from eviction:
   * during a deferred-encode window the in-memory ImageBitmap is the ONLY
   * complete pixel copy (the encoded bytes have been released and re-encoding
   * is pending), so dropping it would leave every later fetch of the virtual
   * URL missing forever. Pins guard against eviction, not against overwrite —
   * `set` may still replace the bitmap underneath a pin.
   */
  private pinned: Map<string, number> = new Map();
  private listeners: Set<() => void> = new Set();

  private constructor() {}

  static getInstance(): ImageBitmapCache {
    if (!ImageBitmapCache.instance) {
      ImageBitmapCache.instance = new ImageBitmapCache();
    }
    return ImageBitmapCache.instance;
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
  public get(src: string): ImageBitmap | undefined {
    return this.cache.get(src);
  }

  /**
   * Sync-return + async-load contract:
   *   - Cached → return immediately.
   *   - Missing → kick off fetch → blob → createImageBitmap;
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
  public getOrFetch(src: string): ImageBitmap | undefined {
    const hit = this.cache.get(src);
    if (hit) {
      recordCacheRead('bitmapHits');
      return hit;
    }
    if (!isBitmapCapable) return undefined;
    if (this.pending.has(src)) return undefined;
    recordCacheRead('bitmapColdMisses');
    this.startLoad(src);
    return undefined;
  }

  // ────────────────────────────────────────────────────────────
  // Write API
  // ────────────────────────────────────────────────────────────

  /**
   * Directly install a bitmap (e.g. produced by Worker result or overlay bake).
   * Overwrites any previous entry and closes the old bitmap.
   */
  public set(src: string, bitmap: ImageBitmap): void {
    const prev = this.cache.get(src);
    if (prev && prev !== bitmap) {
      try { prev.close(); } catch { /* ignore */ }
    }
    this.cache.set(src, bitmap);
    this.notify();
  }

  /**
   * Warm cache from a Blob (e.g. after Worker produces a result blob).
   * Decodes the blob into an ImageBitmap and stores it.
   *
   * Skips decode when the cache already holds a bitmap for `src`.
   * This prevents a redundant decode + notify cycle when writeBitmap()
   * has already injected a pre-decoded bitmap (paint bake pipeline).
   */
  public async warmFromBlob(src: string, blob: Blob): Promise<void> {
    if (!isBitmapCapable) return;
    // Fast exit: another path (e.g. writeBitmap) already populated the cache.
    if (this.cache.has(src)) {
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
      if (this.cache.has(src)) {
        bitmap.close();
        return;
      }
      this.set(src, bitmap);
    } catch (err) {
      console.warn('[ImageBitmapCache] warmFromBlob failed for', src, err);
    }
  }

  /**
   * Return a caller-owned clone suitable for postMessage transfer.
   * Near-zero cost (GPU-side refcount, NOT full re-decode).
   */
  public async acquireOwned(src: string): Promise<ImageBitmap | null> {
    const hit = this.cache.get(src);
    if (!hit) return null;
    if (!isBitmapCapable) return null;
    try {
      return await createImageBitmap(hit);
    } catch (err) {
      console.warn('[ImageBitmapCache] acquireOwned failed for', src, err);
      return null;
    }
  }

  // ────────────────────────────────────────────────────────────
  // Eviction
  // ────────────────────────────────────────────────────────────

  /**
   * Pin a source key with +1 refcount so `delete` refuses to evict it.
   *
   * Why pins exist: during a deferred-encode window the in-memory
   * ImageBitmap is the only complete pixel copy — the encoded bytes were
   * released and a re-encode is still pending — so evicting the bitmap here
   * would make every later fetch of the (virtual) URL miss permanently, with
   * no bytes on disk to recover from. Pinning is therefore allowed before the
   * entry exists (pin first, write later) and does NOT block `set`: pins
   * prevent eviction, not overwrite, so the writeBitmap overwrite path stays
   * fully usable while a pin is held.
   */
  public pin(src: string): void {
    this.pinned.set(src, (this.pinned.get(src) ?? 0) + 1);
  }

  /**
   * Release one pin refcount. Unknown keys are a silent no-op (no error, no
   * negative counts); reaching zero removes the key so the pin map cannot
   * accumulate stale entries.
   */
  public unpin(src: string): void {
    const count = this.pinned.get(src) ?? 0;
    if (count <= 0) return;
    if (count === 1) {
      this.pinned.delete(src);
    } else {
      this.pinned.set(src, count - 1);
    }
  }

  /**
   * Evict one entry, unless it is pinned (and `force` is not set). A refused
   * delete is a complete no-op: the bitmap is not closed, pending loads are
   * not cancelled, and subscribers are not notified. `force === true` deletes
   * unconditionally and drops the pin record too — once the bitmap is gone a
   * leftover pin is meaningless and would silently block future deletes.
   */
  public delete(src: string, force = false): void {
    if ((this.pinned.get(src) ?? 0) > 0 && !force) return;
    this.pinned.delete(src);
    const prev = this.cache.get(src);
    if (prev) {
      try { prev.close(); } catch { /* ignore */ }
    }
    this.cache.delete(src);
    this.pending.delete(src);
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

  private startLoad(src: string): void {
    const promise = (async (): Promise<ImageBitmap> => {
      const response = await fetch(src, { credentials: 'omit' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const blob = await response.blob();
      // Decode image blob using default color management so embedded ICC profiles
      // are respected and appropriately tagged for identity upload.
      const bitmap = await createImageBitmap(blob, {
        imageOrientation: 'from-image',
      });

      return bitmap;
    })();
    this.pending.set(src, promise);

    promise.then(
      (bmp) => {
        if (this.pending.get(src) !== promise) {
          try { bmp.close(); } catch { /* ignore */ }
          return;
        }
        this.pending.delete(src);
        const prev = this.cache.get(src);
        if (prev && prev !== bmp) {
          try { prev.close(); } catch { /* ignore */ }
        }
        this.cache.set(src, bmp);
        this.notify();
      },
      (err) => {
        if (this.pending.get(src) === promise) {
          this.pending.delete(src);
        }
        console.warn('[ImageBitmapCache] fetch failed for', src, err);
      },
    );
  }
}

export const imageBitmapCache = ImageBitmapCache.getInstance();
