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
 * CloneSourceSurface — the clone stroke's incremental GPU source surface.
 *
 * WHY INCREMENTAL ROI CAPTURE: the clone kernel copies pixels verbatim, so a
 * stamp only needs the SOURCE rectangle its sample grid covers — never the
 * whole composite. Capturing those rectangles on demand at a constant 1:1
 * scale keeps high-depth documents bit-exact (no downsampling, no decode
 * round trip) and makes resident memory proportional to the STROKE FOOTPRINT
 * instead of the canvas.
 *
 * FROZEN-SOURCE CONTRACT (architectural, no snapshotting): the GPU composite
 * that `capture` reads never contains the in-flight stroke — live dabs exist
 * only in the session's tile buffer and preview canvas until the bake commit.
 * Earlier stamps of the same stroke therefore can never be re-cloned, and an
 * evicted-and-recaptured block holds the same pixels it held the first time,
 * which is what makes LRU eviction correctness-preserving (it only costs a
 * re-capture, never a content change).
 *
 * SCHEDULING: captures are far more expensive per call than per pixel
 * (synthetic frame + scene assemble dominate at ROI sizes), so requests are
 * throttled: at most one capture in flight; a minimum interval between
 * captures; an area-based early trigger so a fast stroke is never starved.
 * Pending request rectangles merge into capture groups — the bounding union
 * when it is not too much bigger than the rectangles it covers, otherwise
 * greedy runs of nearby rectangles — bounding the "empty hole" readback cost.
 *
 * CACHE: each landed capture group becomes one block of straight
 * working-gamut LINEAR f32 pixels (the clone kernel's passthrough domain).
 * Blocks are evicted LRU-first once the total exceeds the device-tier budget.
 */

import { derivePoolBudget, POOL_BUDGET_DISCRETE } from '@opengpex/editor/core/engine/gpu/resources/poolBudget';
import type { SampledPixels } from '@opengpex/editor/core/engine/types';

/** Integer canvas-space rectangle. */
export interface IntRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Minimum interval between capture launches (ms). In-band with the 50-80ms
 * design window: big enough to merge a fast drag's stamps, small enough that
 * the source lands well inside the pointer-stall perception threshold. */
const MIN_CAPTURE_INTERVAL_MS = 60;

/** Pending union area (px²) at which a capture fires regardless of the
 * interval timer — stops a fast wide stroke from starving on stamps. */
const EARLY_TRIGGER_AREA_FACTOR = 4;

/** A pending group's bounding union may exceed the sum of its member areas by
 * at most this factor; beyond it the group splits (bounding boxes over sparse
 * rectangles would read mostly empty pixels). */
const UNION_SPLIT_FACTOR = 3;

/** Margin added around a requested source rectangle so neighboring stamps of
 * the same stroke reuse the same block instead of re-capturing. */
const CAPTURE_MARGIN = 32;

/** Hard ceiling for one capture group's area (px²) — a defensive bound
 * against pathological unions on huge canvases. */
const MAX_CAPTURE_GROUP_AREA = 8192 * 8192;

/** Upper bound on settle's launch rounds (the re-request-after-miss self-heal
 * must not spin a broken backend forever). */
const MAX_SETTLE_ROUNDS = 8;

/** Hard ceiling on the whole settle wait: the caller's end() holds the
 * gesture pipeline's pendingBake lock until it returns, so an indefinitely
 * pending GPU capture would permanently reject every following stroke. */
const SETTLE_TIMEOUT_MS = 15000;

function sleepUntil(atMs: number): Promise<void> {
  const wait = Math.max(0, atMs - Date.now());
  return new Promise((r) => setTimeout(r, wait));
}

/** Clone cache budgets by device tier: the ROI footprint grows with stroke
 * area, so the retained ceiling stays a fraction of the pool tier budget. */
export const CLONE_CACHE_BUDGET_DISCRETE_BYTES = 128 * 1024 * 1024;
export const CLONE_CACHE_BUDGET_INTEGRATED_BYTES = 48 * 1024 * 1024;

/** The subset of the system diagnostics snapshot the cache budget reads. */
interface GpuTierFacts {
  readonly adapterInfo: { readonly vendor: string; readonly architecture: string };
  readonly limits: { readonly maxBufferSize: number };
}

/** Resolves the clone ROI cache budget from the device tier (pure; exported
 * for the unit test). Absent diagnostics take the larger default, matching
 * the tier helper's unknown-adapter posture. */
export function resolveCloneCacheBudgetBytes(info: GpuTierFacts | null | undefined): number {
  if (!info) return CLONE_CACHE_BUDGET_DISCRETE_BYTES;
  return derivePoolBudget({
    adapterInfo: { vendor: info.adapterInfo.vendor, architecture: info.adapterInfo.architecture },
    limits: { maxBufferSize: info.limits.maxBufferSize },
  }) === POOL_BUDGET_DISCRETE
    ? CLONE_CACHE_BUDGET_DISCRETE_BYTES
    : CLONE_CACHE_BUDGET_INTEGRATED_BYTES;
}

/**
 * Decodes a GPU ROI readback (premultiplied LINEAR working-gamut f32) into a
 * straight, working-gamut LINEAR f32 window — un-premultiply ONLY, no TRC and
 * no gamut matrix, because the clone kernel copies values verbatim and the
 * commit pipeline consumes working-linear. Any transfer curve round trip here
 * would break the bit-exact cloned-pixels-equal-source-pixels contract, so
 * this is the clone producer's whole body.
 */
export function decodeCaptureToLinearWindow(snap: SampledPixels): Float32Array {
  const src = snap.linearPixels;
  const out = new Float32Array(src.length);
  for (let i = 0; i < out.length; i += 4) {
    const a = src[i + 3];
    if (a <= 0) continue; // fully transparent stays exact (0,0,0,0)
    const invA = 1 / a;
    out[i] = src[i] * invA;
    out[i + 1] = src[i + 1] * invA;
    out[i + 2] = src[i + 2] * invA;
    out[i + 3] = a > 1 ? 1 : a;
  }
  return out;
}

/** A landed capture block: one contiguous straight-linear window. */
interface CacheBlock {
  rect: IntRect;
  data: Float32Array;
  bytes: number;
  /** Monotonic LRU clock; bumped on every query hit. */
  lastUse: number;
}

/** A pending source request (one stamp's sample rectangle). */
interface PendingRequest {
  rect: IntRect;
  area: number;
}

/** The capture backend: one straight-linear window for one canvas-space
 * rectangle (the rect it actually covered — clamped/lattice-snapped — rides
 * back alongside the pixels). */
export type CaptureFn = (rect: IntRect) => Promise<{
  rect: IntRect;
  data: Float32Array;
}>;

export class CloneSourceSurface {
  private readonly capture: CaptureFn;
  private readonly budgetBytes: number;
  private onBlocksReady: () => void = () => {};

  private readonly blocks = new Map<string, CacheBlock>();
  private readonly pending: PendingRequest[] = [];
  private totalBytes = 0;
  private lruClock = 0;

  private inFlight: Promise<void> | null = null;
  private lastCaptureAt = -Infinity;

  constructor(deps: {
    capture: CaptureFn;
    budgetBytes: number;
  }) {
    this.capture = deps.capture;
    this.budgetBytes = deps.budgetBytes;
  }

  /**
   * Registers the landing callback (invoked after every capture lands so the
   * session can drain stamps whose source became available, in queue-head
   * order). The session wires this after construction — the surface exists
   * before the session does.
   */
  setOnBlocksReady(cb: () => void): void {
    this.onBlocksReady = cb;
  }

  /** Resident bytes across all cached blocks (memory probe for tests). */
  get cacheBytes(): number {
    return this.totalBytes;
  }

  /** Number of resident blocks (probe for tests). */
  get blockCount(): number {
    return this.blocks.size;
  }

  /** True while a capture is awaiting its GPU readback (probe for tests). */
  get hasInFlight(): boolean {
    return this.inFlight !== null;
  }

  /**
   * Queries a cached source window. Returns null when no resident block fully
   * covers `rect` — the caller must then route the stamp through
   * {@link request} and its pending queue. A hit refreshes the block's LRU
   * stamp and returns a COPY of the window (blocks merge over time, so
   * handing out views of the block storage would alias later rewrites).
   */
  query(rect: IntRect): { data: Float32Array; width: number; height: number; originX: number; originY: number } | null {
    for (const block of this.blocks.values()) {
      if (!covers(block.rect, rect)) continue;
      block.lastUse = ++this.lruClock;
      const data = new Float32Array(rect.w * rect.h * 4);
      for (let y = 0; y < rect.h; y++) {
        const from = ((y + rect.y - block.rect.y) * block.rect.w + (rect.x - block.rect.x)) * 4;
        data.set(block.data.subarray(from, from + rect.w * 4), y * rect.w * 4);
      }
      return { data, width: rect.w, height: rect.h, originX: rect.x, originY: rect.y };
    }
    return null;
  }

  /**
   * Registers a source rectangle the next capture must cover, then schedules
   * a capture under the throttle rules: immediately when the interval has
   * elapsed, early when the pending union has grown past the starvation
   * threshold, otherwise on the interval timer (or the in-flight landing's
   * re-evaluation).
   */
  request(rect: IntRect, stampWindowArea: number): void {
    this.pending.push({ rect, area: rect.w * rect.h });
    this.lastStampWindowArea = Math.max(this.lastStampWindowArea, stampWindowArea);
    this.maybeLaunch(false);
  }

  /**
   * Final flush used by gesture end: captures whatever is still pending
   * (ignoring the interval timer) and awaits the in-flight chain until the
   * surface is quiescent. Bounded to a handful of launch rounds — a backend
   * that keeps landing blocks which do not cover the requested rects must not
   * spin the flush forever (leftover stamps simply stay undrawn, as before).
   * Never rejects.
   */
  async settle(): Promise<void> {
    const deadline = Date.now() + SETTLE_TIMEOUT_MS;
    for (let round = 0; round < MAX_SETTLE_ROUNDS && (this.pending.length > 0 || this.inFlight); round++) {
      this.maybeLaunch(true);
      if (this.inFlight) {
        // Race the in-flight capture against a hard ceiling: a GPU capture
        // that never settles must not hold the session's bake (and thereby
        // the gesture pipeline's pendingBake lock) forever — undrawn stamps
        // stay undrawn, which is the graceful degradation.
        const flight = this.inFlight;
        await Promise.race([
          flight,
          sleepUntil(Math.max(0, deadline - Date.now())),
        ]);
        if (this.inFlight === flight && Date.now() > deadline) {
          console.warn('[CloneSourceSurface] settle timed out waiting for an in-flight capture');
          break;
        }
      }
    }
    if (this.pending.length > 0) {
      console.warn(`[CloneSourceSurface] settle gave up on ${this.pending.length} uncovered rect(s) after ${MAX_SETTLE_ROUNDS} rounds`);
      this.pending.length = 0;
    }
    this.pending.length = 0;
  }

  // ── internals ────────────────────────────────────────────────────────────────

  private timerHandle: ReturnType<typeof setTimeout> | null = null;
  /** Largest recent stamp window area — the starvation trigger's yardstick. */
  private lastStampWindowArea = 0;

  private maybeLaunch(ignoreInterval: boolean): void {
    if (this.inFlight || this.pending.length === 0) return;
    const due = ignoreInterval || Date.now() - this.lastCaptureAt >= MIN_CAPTURE_INTERVAL_MS;
    const starving = this.lastStampWindowArea > 0
      && this.pendingUnionArea() >= EARLY_TRIGGER_AREA_FACTOR * this.lastStampWindowArea;
    if (due || starving) this.launchCapture();
    else this.scheduleTimer();
  }

  private scheduleTimer(): void {
    if (this.timerHandle !== null) return;
    const elapsed = Date.now() - this.lastCaptureAt;
    const wait = Math.max(0, MIN_CAPTURE_INTERVAL_MS - elapsed);
    this.timerHandle = setTimeout(() => {
      this.timerHandle = null;
      this.maybeLaunch(false);
    }, wait);
  }

  private pendingUnionArea(): number {
    if (this.pending.length === 0) return 0;
    const u = boundingUnion(this.pending.map((p) => p.rect));
    return u.w * u.h;
  }

  private launchCapture(): void {
    if (this.timerHandle !== null) {
      clearTimeout(this.timerHandle);
      this.timerHandle = null;
    }
    const rects = this.takeMergeableRects();
    if (rects.length === 0) return;
    this.lastCaptureAt = Date.now();
    const promise = (async () => {
      try {
        for (const group of rects) {
          const expanded = expandAndClamp(group, this.canvasClamp);
          if (expanded.w <= 0 || expanded.h <= 0) continue;
          const { rect, data } = await this.capture(expanded);
          this.storeBlock(rect, data);
        }
      } catch (err) {
        console.warn('[CloneSourceSurface] ROI capture failed:', err);
      } finally {
        this.inFlight = null;
        // Re-launch first so a burst that accumulated mid-flight starts
        // immediately, then let the session drain stamps whose source landed.
        this.maybeLaunch(false);
        this.onBlocksReady();
      }
    })();
    this.inFlight = promise;
  }

  /** Canvas bounds the surface clamps capture rects to (set at construction). */
  private canvasClamp: IntRect = { x: 0, y: 0, w: 0, h: 0 };

  /**
   * Drains the pending queue into capture GROUPS: a single bounding union
   * while that union stays within both the hole-tolerance and the hard area
   * ceiling, otherwise greedy merge runs of the sorted rectangles.
   */
  private takeMergeableRects(): IntRect[] {
    if (this.pending.length === 0) return [];
    const rects = this.pending.map((p) => p.rect);
    this.pending.length = 0;
    const all = boundingUnion(rects);
    const sumAreas = rects.reduce((a, r) => a + r.w * r.h, 0);
    const unionArea = all.w * all.h;
    if (unionArea <= UNION_SPLIT_FACTOR * sumAreas && unionArea <= MAX_CAPTURE_GROUP_AREA) {
      return [all];
    }
    // Split: sweep left-to-right, greedily extending the current run while it
    // keeps within the hole tolerance and the area ceiling.
    const sorted = [...rects].sort((a, b) => a.x - b.x || a.y - b.y);
    const groups: IntRect[] = [];
    let run: IntRect[] = [];
    let runArea = 0;
    const flushRun = () => {
      if (run.length > 0) groups.push(boundingUnion(run));
      run = [];
      runArea = 0;
    };
    for (const r of sorted) {
      const merged = run.length > 0 ? boundingUnion([...run, r]) : r;
      const mergedArea = merged.w * merged.h;
      if (run.length > 0 && (mergedArea > UNION_SPLIT_FACTOR * (runArea + r.w * r.h) || mergedArea > MAX_CAPTURE_GROUP_AREA)) {
        flushRun();
      }
      run.push(r);
      runArea += r.w * r.h;
    }
    flushRun();
    return groups;
  }

  private storeBlock(rect: IntRect, data: Float32Array): void {
    const block: CacheBlock = {
      rect,
      data,
      bytes: data.byteLength,
      lastUse: ++this.lruClock,
    };
    this.blocks.set(blockKey(rect), block);
    this.totalBytes += block.bytes;
    this.evictOverBudget();
  }

  /** LRU eviction: whole blocks, oldest use first, until under budget. The
   * frozen-source contract makes re-reading an evicted block content-safe. */
  private evictOverBudget(): void {
    while (this.totalBytes > this.budgetBytes && this.blocks.size > 1) {
      let oldestKey: string | null = null;
      let oldestUse = Infinity;
      for (const [key, block] of this.blocks) {
        if (block.lastUse < oldestUse) {
          oldestUse = block.lastUse;
          oldestKey = key;
        }
      }
      if (oldestKey === null) break;
      const victim = this.blocks.get(oldestKey)!;
      this.totalBytes -= victim.bytes;
      this.blocks.delete(oldestKey);
    }
  }

  /** Factory helper wiring the canvas bounds for capture clamping. */
  static create(deps: {
    canvas: { w: number; h: number };
    capture: CaptureFn;
    budgetBytes: number;
  }): CloneSourceSurface {
    const surface = new CloneSourceSurface(deps);
    surface.canvasClamp = { x: 0, y: 0, w: deps.canvas.w, h: deps.canvas.h };
    return surface;
  }
}

// ─── rect helpers ────────────────────────────────────────────────────────────────

function blockKey(rect: IntRect): string {
  return `${rect.x},${rect.y},${rect.w},${rect.h}`;
}

function covers(outer: IntRect, inner: IntRect): boolean {
  return inner.x >= outer.x
    && inner.y >= outer.y
    && inner.x + inner.w <= outer.x + outer.w
    && inner.y + inner.h <= outer.y + outer.h;
}

function boundingUnion(rects: IntRect[]): IntRect {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const r of rects) {
    if (r.x < x0) x0 = r.x;
    if (r.y < y0) y0 = r.y;
    if (r.x + r.w > x1) x1 = r.x + r.w;
    if (r.y + r.h > y1) y1 = r.y + r.h;
  }
  return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
}

/** Expands a group by the reuse margin, then clamps to the canvas so a
 * canvas-edge stroke neither captures out-of-document pixels nor wraps. */
function expandAndClamp(rect: IntRect, clamp: IntRect): IntRect {
  const x = Math.max(clamp.x, rect.x - CAPTURE_MARGIN);
  const y = Math.max(clamp.y, rect.y - CAPTURE_MARGIN);
  const x1 = Math.min(clamp.x + clamp.w, rect.x + rect.w + CAPTURE_MARGIN);
  const y1 = Math.min(clamp.y + clamp.h, rect.y + rect.h + CAPTURE_MARGIN);
  return { x, y, w: Math.max(0, x1 - x), h: Math.max(0, y1 - y) };
}
