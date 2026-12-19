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
 * MaskedFilterSession — brush painting of a non-destructive pixel filter's
 * coverage mask (`Layer.filters[].mask`).
 *
 * The session paints WEIGHTS, not pixels: an OffscreenCanvas in the
 * white-RGB + alpha-weight encoding (see `algebra.ts`) is mutated under
 * the pointer and streamed every mutation through the volatile
 * `fast.overrideFilterMask` channel as a `FilterMaskOverrideEntry`, so the
 * RenderGraph's masked-filter stage previews live. Redux is untouched until
 * pointer-up.
 *
 * COMMIT FLOW (one undo step per stroke, zero double-write, zero flash):
 *   1. `end()` encodes the canvas (WebP q1.0) and registers it as an asset.
 *   2. `flushSync(() => adv.layer.filter.setMask.execute(...))` lands the
 *      mask (and, on a cold stroke, materializes the filter instance with
 *      the SAME instance id the preview used — atomic, undoable).
 *   3. `fast.commit(hostLayerId)` clears the volatile draft; its landing
 *      patch is empty so this is only the safe deferred cleanup.
 * `end()` always resolves to null so the shared retouch handler skips its
 * paint-bake path — this session never produces a paint layer.
 *
 * SINGLE-SOURCE GATING: the committed mask asset is loaded with ONE
 * `loadBitmap` at session open. Until it resolves, every incoming point is
 * buffered (never applied); on resolution the buffer replays in order, each
 * point exactly once. A failed load fails the whole session instead of
 * painting — an `add` stroke onto an unloaded mask would silently wipe the
 * committed coverage on commit (the scratch replaces the whole mask), and an
 * `erase` stroke would act on unknown content. This closes the retired
 * v2.2.9 race class where an erase landing before its mask load "revived"
 * erased pixels.
 */

import { flushSync } from 'react-dom';
import type {
  FilterCategory,
  Frame,
  InteractionEvent,
  LayerFilterParams,
  LocalPolygon,
  LocalRect, FilterStrokeRect } from '@opengpex/editor/core/types';
import { asLocalRect } from '@opengpex/editor/core/types';
import { ensureFilterCategoryInstance } from '@opengpex/editor/core/layer/filters';
import { RETOUCH_MODE_DESCRIPTORS } from '../modes';
import type { Point2D, StrokeSession } from '../types';
import type { RetouchToolContext } from '../shared/context';
import { resolveMaskedFilterTarget } from './target';
import {
  buildStampWeights,
  buildMosaicStampWeights,
  compositeStampErase,
  compositeStampLocalMax,
  growMaskPixels,
  transformRingsToMaskSpace,
  unionLogicalRect,
  type DirtyRect,
  type StampWeights,
} from './algebra';

// ─── Surface seam ─────────────────────────────────────────────────────────────

/**
 * The display medium backing one mask canvas. Production uses an
 * OffscreenCanvas; tests substitute an in-memory store so the session's
 * gating, growth, and versioning run in plain Node. The pixel buffer is the
 * single source of truth — the medium is only a transfer format.
 */
export interface MaskedFilterSurface {
  /** Physical texels per side currently allocated. */
  readonly width: number;
  readonly height: number;
  /** The object handed to the volatile override channel as `entry.source`. */
  readonly source: OffscreenCanvas;
  /** Straight RGBA pixels (white RGB + weight alpha), `width * height * 4`. */
  readonly pixels: Uint8ClampedArray;
  /** Flushes a dirty rect of `pixels` into the medium. */
  sync(dirty: DirtyRect): void;
  /** Encodes the full surface for asset registration at commit time. */
  toBlob(): Promise<Blob>;
  /** Releases the medium. Idempotent. */
  destroy(): void;
}

/** Creates the production OffscreenCanvas-backed surface. */
export function createCanvasMaskSurface(width: number, height: number): MaskedFilterSurface {
  const canvas = new OffscreenCanvas(Math.max(1, width), Math.max(1, height));
  const ctx = canvas.getContext('2d') as OffscreenCanvasRenderingContext2D | null;
  if (!ctx) throw new Error('[MaskedFilterSession] OffscreenCanvas 2D context unavailable');
  const surface: MaskedFilterSurface = {
    width: canvas.width,
    height: canvas.height,
    source: canvas,
    get pixels(): Uint8ClampedArray {
      return surfacePixels;
    },
    sync(dirty: DirtyRect) {
      const x = Math.max(0, Math.floor(dirty.minX));
      const y = Math.max(0, Math.floor(dirty.minY));
      const w = Math.min(canvas.width - x, Math.ceil(dirty.maxX) - x + 1);
      const h = Math.min(canvas.height - y, Math.ceil(dirty.maxY) - y + 1);
      if (w <= 0 || h <= 0) return;
      const img = new ImageData(w, h);
      for (let row = 0; row < h; row++) {
        const srcStart = ((y + row) * canvas.width + x) * 4;
        img.data.set(
          surfacePixels.subarray(srcStart, srcStart + w * 4),
          row * w * 4,
        );
      }
      ctx.putImageData(img, x, y);
    },
    toBlob() {
      return canvas.convertToBlob({ type: 'image/png' });
    },
    destroy() {
      // OffscreenCanvas has no explicit dispose; kept for surface symmetry.
    },
  };
  const surfacePixels = new Uint8ClampedArray(surface.width * surface.height * 4);
  return surface;
}

/**
 * Rasterizes even-odd polygon rings (already in mask-texel space) into a
 * same-size coverage map. Production draws through a 2D canvas; tests
 * substitute analytic coverage so clipping stays testable without a canvas.
 */
export type CoverageRasterizer = (
  rings: number[][][],
  width: number,
  height: number,
) => Uint8Array | null;

function rasterizeCoverageWithCanvas(rings: number[][][], width: number, height: number): Uint8Array | null {
  if (width <= 0 || height <= 0 || rings.length === 0) return null;
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d') as OffscreenCanvasRenderingContext2D | null;
  if (!ctx) return null;
  ctx.beginPath();
  for (const ring of rings) {
    for (let i = 0; i < ring.length; i++) {
      const [x, y] = ring[i];
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
  }
  ctx.fill('evenodd');
  const data = ctx.getImageData(0, 0, width, height).data;
  const coverage = new Uint8Array(width * height);
  for (let i = 0, j = 3; i < coverage.length; i++, j += 4) coverage[i] = data[j];
  return coverage;
}

// ─── Session config ───────────────────────────────────────────────────────────

export interface MaskedFilterSessionConfig {
  /** Owning frame — the volatile override channel is keyed per frame. */
  readonly frameId: string;
  /** Host layer id (the id every command and override is keyed by). */
  readonly hostLayerId: string;
  /**
   * Target filter instance id, resolved by the factory through the same
   * tail-reuse/remove strategy the commit command uses, so the live preview
   * key and the landing instance always agree.
   */
  readonly instanceId: string;
  /** True when the stroke must materialize a brand-new instance at commit. */
  readonly cold: boolean;
  /** Filter category (blur / sharpen / mosaic) — decides the committed stage. */
  readonly category: FilterCategory;
  /** Filter parameters committed alongside a cold instance. */
  readonly params: LayerFilterParams;
  /**
   * Effective op AT GESTURE START only: `'add'` paints weight (local max),
   * `'remove'` erases (destination-out). It seeds the session's initial op
   * and the factory's remove-path target resolution; from the first move on,
   * the live op is re-read from the Alt spring channel per point — the field
   * is NOT a sticky stroke mode.
   */
  readonly maskAction: 'add' | 'remove';
  /** Brush radius in LAYER-LOCAL LOGICAL px (pose scale already divided out). */
  readonly brushRadiusLogical: number;
  /** Hardness dial in 0..100 (100 = flat plateau, 0 = softest ramp). */
  readonly hardness: number;
  /**
   * Host raster texels per logical px — the mask bitmap's density. Painting
   * at this density keeps the bitmap 1:1 with the host raster (crispest);
   * the compose fetches the mask through normalized bounds coordinates, so
   * density affects SHARPNESS only, never coverage.
   */
  readonly texelsPerLogical: number;
  /** Maps a canvas point into layer-local logical space (inverse layer pose). */
  readonly canvasToLocal: (p: Point2D) => Point2D;
  /** Committed mask to seed from, when the stroke continues painted coverage. */
  readonly committedMask: { assetId: string; bounds: LocalRect } | null;
  /** Selection polygon in CANVAS space, or null when unconstrained. */
  readonly confinement: LocalPolygon | null;
  /** The gesture-start event — actions channel + pointer device class. */
  readonly e: InteractionEvent;
}

// ─── Session ──────────────────────────────────────────────────────────────────

type SessionState = 'loading' | 'ready' | 'failed' | 'ended';

/**
 * Reads the committed mask's pixels for a warm stroke's seed. The production
 * implementation is the session's SINGLE `loadBitmap` call site (decode →
 * draw → white-RGB pin); tests substitute a controllable promise to exercise
 * the buffering gate.
 */
export type CommittedMaskReader = (
  /** The committed mask's cache key: its asset id. */
  assetId: string,
  width: number,
  height: number,
) => Promise<Uint8ClampedArray>;

export class MaskedFilterSession implements StrokeSession {
  private readonly config: MaskedFilterSessionConfig;
  private readonly stamp: StampWeights;
  private readonly makeSurface: (w: number, h: number) => MaskedFilterSurface;
  private readonly rasterizeCoverage: CoverageRasterizer;
  private readonly readCommittedPixels: CommittedMaskReader;

  private surface: MaskedFilterSurface | null = null;
  private bounds: { x: number; y: number; w: number; h: number } | null = null;
  private coverage: Uint8Array | null = null;
  private coverageDirty = true;

  private state: SessionState = 'loading';
  private pendingPoints: Array<{ point: Point2D; weight: number; isRemove: boolean }> = [];
  private readyPromise: Promise<void>;

  /**
   * The op the NEXT applied point uses. Seeded from the gesture-start config
   * and re-read from the Alt spring channel on every move — holding Alt
   * routes points into Restore and releasing snaps back to Paint mid-stroke.
   * Buffered points pin the op AT ENQUEUE TIME so a gate-window flip cannot
   * rewrite the op of already-captured points at replay.
   */
  private currentIsRemove: boolean;

  /** True once any mutation actually painted or erased weight. */
  private painted = false;
  private _version = 0;
  private placeholderCanvas: OffscreenCanvas | null = null;

  /**
   * Stamp-accumulation window for the per-frame transient dirty rect (batch
   * 7a): `bounds` unions every stamp footprint painted since the engine last
   * CONSUMED a published record of this stroke (layer-local logical px),
   * `fromVersion` pins the facade-issued override version the window started
   * at. Published through the volatile side-channel registry on every
   * dispatched preview and consumed once by the render graph's masked-filter
   * builder, so the Pass can compose only the freshly painted region. The
   * window restarts from the current stamp whenever the engine's
   * consumed-through version reaches its start — that keeps the rect equal to
   * "stamps since the last render", never "stamps since stroke start".
   */
  private dirtyAccum: { bounds: LocalRect; fromVersion: number } | null = null;

  constructor(
    config: MaskedFilterSessionConfig,
    deps?: {
      makeSurface?: (w: number, h: number) => MaskedFilterSurface;
      rasterizeCoverage?: CoverageRasterizer;
      readCommittedPixels?: CommittedMaskReader;
    },
  ) {
    this.config = config;
    this.currentIsRemove = config.maskAction === 'remove';
    this.makeSurface = deps?.makeSurface ?? createCanvasMaskSurface;
    this.rasterizeCoverage = deps?.rasterizeCoverage ?? rasterizeCoverageWithCanvas;
    this.readCommittedPixels =
      deps?.readCommittedPixels ??
      ((assetId: string, width: number, height: number) =>
        readCommittedPixelsDefault(config.e, assetId, width, height));
    this.stamp = config.category === 'mosaic'
      ? buildMosaicStampWeights(config.brushRadiusLogical * 2 * config.texelsPerLogical)
      : buildStampWeights(
          config.brushRadiusLogical * config.texelsPerLogical,
          config.hardness / 100,
        );

    const committed = config.committedMask;
    if (!committed) {
      // Cold stroke: nothing to load — the gate resolves immediately and the
      // scratch canvas materializes on the first stamp's bounds init.
      this.readyPromise = Promise.resolve().then(() => {
        if (this.state === 'loading') this.state = 'ready';
        this.replayPendingPoints();
      });
      return;
    }

    // Warm stroke: ONE committed-mask read gates the whole session. Points
    // arriving before resolution buffer; they replay in order once the seed
    // is in place.
    const tPL = this.config.texelsPerLogical;
    const w = Math.max(1, Math.ceil(Math.ceil(committed.bounds.w) * tPL));
    const h = Math.max(1, Math.ceil(Math.ceil(committed.bounds.h) * tPL));
    // The committed mask bitmap is keyed by its asset id — the internal
    // cache key the bake wrote it under.
    this.readyPromise = this.readCommittedPixels(committed.assetId, w, h)
      .then((seedPixels) => {
        if (this.state !== 'loading') return;
        this.bounds = {
          x: Math.floor(committed.bounds.x),
          y: Math.floor(committed.bounds.y),
          w: Math.ceil(committed.bounds.w),
          h: Math.ceil(committed.bounds.h),
        };
        this.surface = this.makeSurface(w, h);
        this.surface.pixels.set(seedPixels.subarray(0, w * h * 4));
        // Flush the loaded seed buffer into the medium before any later
        // stamp-local sync: the canvas is both the preview upload carrier and
        // the commit blob source, so an unsynced seed reads back transparent.
        this.surface.sync({ minX: 0, minY: 0, maxX: w - 1, maxY: h - 1 });
        this.coverageDirty = true;
        this.state = 'ready';
        this.replayPendingPoints();
      })
      .catch((err) => {
        console.warn('[MaskedFilterSession] Committed mask load failed — stroke aborted:', err);
        this.state = 'failed';
        this.pendingPoints = [];
      });
  }

  /** Preview-canvas seam of the StrokeSession interface. The mask preview
   * reaches the scene through the volatile override channel, so the shared
   * handler's paint-preview reader gets an inert 1x1 placeholder (the same
   * posture the eraser session uses). */
  get previewCanvas(): OffscreenCanvas {
    if (!this.placeholderCanvas) {
      this.placeholderCanvas = this.makeSurface(1, 1).source;
    }
    return this.placeholderCanvas;
  }

  /** Dirty counter (interface compliance; this session previews through the
   * filter-mask override stream, not the pixel-stamp GPU preview seam). */
  get version(): number {
    return this._version;
  }

  /** True while the committed-mask gate is still unresolved. */
  get isWaitingForSource(): boolean {
    return this.state === 'loading';
  }

  /** True when the gate failed and the stroke must not commit. */
  get isFailed(): boolean {
    return this.state === 'failed';
  }

  /** Points held back by the gate (exposed for tests). */
  get bufferedPointCount(): number {
    return this.pendingPoints.length;
  }

  begin(point: Point2D, pressure: number): void {
    // No event is available on the gesture's first dab — the op seeded from
    // the gesture-start config (Alt held at pointerdown = Restore) applies.
    if (this.state !== 'ready') {
      if (this.state === 'loading') {
        this.pendingPoints.push({ point, weight: this.resolveWeight(pressure), isRemove: this.currentIsRemove });
      }
      return;
    }
    this.applyPoint(point, this.resolveWeight(pressure), this.currentIsRemove);
    this._version++;
  }

  move(point: Point2D, pressure: number, e: InteractionEvent): void {
    // Per-move op re-read: Alt held routes this point into Restore, released
    // snaps back to Paint — a flip mid-stroke takes effect from this point on
    // (the eraser's same transient-restore contract). This runs before any
    // buffering or application so gated points pin the op at enqueue time.
    this.currentIsRemove = e.spring.alt === true;
    if (this.state !== 'ready') {
      if (this.state === 'loading') {
        this.pendingPoints.push({ point, weight: this.resolveWeight(pressure), isRemove: this.currentIsRemove });
      }
      return;
    }
    this.applyPoint(point, this.resolveWeight(pressure), this.currentIsRemove);
    this._version++;
  }

  /**
   * Commits the stroke: register the encoded mask, land it through ONE
   * undoable `adv.layer.filter.setMask` under `flushSync`, then clear the
   * volatile draft with `fast.commit`. Resolves to null so the shared
   * retouch handler skips its paint bake — this session owns its commit.
   */
  async end(_frame: Frame): Promise<null> {
    // Let the gate settle first: buffered points replay synchronously inside
    // the promise continuation (no user event can interleave), so a fast tap
    // that raced the committed-mask load still lands exactly once. Only then
    // is the session closed, which also silences any late preview dispatch.
    await this.readyPromise.catch(() => undefined);
    if (this.state !== 'failed') this.state = 'ended';
    if (this.state === 'failed' || !this.painted || !this.surface || !this.bounds) {
      return null;
    }

    const e = this.config.e;
    try {
      const blob = await this.surface.toBlob();
      const asset = await e.assets.register({
        displayBlob: blob,
        width: this.surface.width,
        height: this.surface.height,
      });
      // Pre-warm the decode cache so the next frame's committed-mask upload
      // resolves synchronously (the eraser bake's same discipline). Keyed by
      // the asset id — the same key the committed-mask reader resolves.
      await e.pixels.image.cacheBitmap(asset.assetId, blob);

      const { category, params, cold, instanceId, hostLayerId } = this.config;
      flushSync(() => {
        e.actions.adv.layer.filter.setMask.execute({
          layerId: hostLayerId,
          instanceId,
          mask: {
            assetId: asset.assetId,
            bounds: asLocalRect({
              x: this.bounds!.x,
              y: this.bounds!.y,
              w: this.bounds!.w,
              h: this.bounds!.h,
            }),
            painted: true,
          },
          // Cold strokes carry the instance metadata so setMask materializes
          // the brand-new instance atomically in the same undo step.
          ...(cold ? { category, params, enabled: true } : {}),
        });
      });
      // The draft's landing patch is empty — this only runs the deferred
      // buffer clear + version bump, without a duplicate UPDATE_LAYER.
      e.actions.fast.commit(hostLayerId, 'layer');
    } catch (err) {
      console.error('[MaskedFilterSession] Commit failed:', err);
    } finally {
      this.surface.destroy();
    }
    return null;
  }

  // ─── Internals ──────────────────────────────────────────────────────────────

  /**
   * Non-pen pointers paint at fixed full weight (their pressure is a binary
   * 0.5 placeholder); pen keeps its real pressure so stylus users can shade
   * mask weight directly.
   */
  private resolveWeight(pressure: number): number {
    if (this.config.e.pointer.pointerType !== 'pen') return 1;
    return Math.min(1, Math.max(0, pressure || 1));
  }

  private replayPendingPoints(): void {
    if (this.pendingPoints.length === 0) return;
    const buffered = this.pendingPoints;
    this.pendingPoints = [];
    for (const { point, weight, isRemove } of buffered) {
      this.applyPoint(point, weight, isRemove);
    }
    this._version++;
  }

  private applyPoint(point: Point2D, weight: number, isRemove: boolean): void {
    if (this.state !== 'ready') return;
    const tPL = this.config.texelsPerLogical;
    const local = this.config.canvasToLocal(point);
    const radiusLogical = this.config.brushRadiusLogical;

    // Bounds init / growth: the mask canvas always covers the committed seed
    // rect plus every stamp footprint, in integer-aligned logical px.
    const stampRect = {
      x: local.x - radiusLogical,
      y: local.y - radiusLogical,
      w: radiusLogical * 2,
      h: radiusLogical * 2,
    };
    if (!this.bounds) {
      this.bounds = {
        x: Math.floor(stampRect.x),
        y: Math.floor(stampRect.y),
        w: Math.ceil(stampRect.x + stampRect.w) - Math.floor(stampRect.x),
        h: Math.ceil(stampRect.y + stampRect.h) - Math.floor(stampRect.y),
      };
      this.ensureSurface();
    } else {
      this.ensureBoundsCover(stampRect);
    }
    if (!this.surface) return;

    // Selection coverage: rasterize the confinement polygon once per bounds
    // geometry into mask-texel space so stamps multiply against it 1:1.
    const coverage = this.ensureCoverage();

    const cx = (local.x - this.bounds.x) * tPL;
    const cy = (local.y - this.bounds.y) * tPL;
    const scaled = this.scaleStampToWeight(weight);

    // Per-point op: mid-stroke Alt flips (and op-pinned gate replays) mix
    // both ops inside one stroke, so the branch reads the explicit argument.
    const dirty = isRemove
      ? compositeStampErase(this.surface.pixels, this.surface.width, this.surface.height, scaled, cx, cy, coverage, this.surface.width)
      : compositeStampLocalMax(this.surface.pixels, this.surface.width, this.surface.height, scaled, cx, cy, coverage, this.surface.width);

    if (!dirty) return;
    this.painted = true;
    this.surface.sync(dirty);
    const issued = this.dispatchPreview();
    this.recordStrokeDirtyRect(dirty, issued);
    this._version++;
  }

  /**
   * Scales the stamp profile by the point's weight (pen pressure). Full
   * weight reuses the cached profile untouched.
   */
  private scaleStampToWeight(weight: number): StampWeights {
    if (weight >= 1) return this.stamp;
    const data = new Uint8Array(this.stamp.data.length);
    for (let i = 0; i < data.length; i++) {
      data[i] = Math.round(this.stamp.data[i] * weight);
    }
    return { size: this.stamp.size, data };
  }

  private ensureSurface(): void {
    if (!this.bounds || this.surface) return;
    const tPL = this.config.texelsPerLogical;
    const w = Math.max(1, Math.ceil(this.bounds.w * tPL));
    const h = Math.max(1, Math.ceil(this.bounds.h * tPL));
    this.surface = this.makeSurface(w, h);
    this.coverageDirty = true;
  }

  /**
   * Grows the mask canvas when a stamp extends past the current bounds.
   * Existing texels are preserved at their shifted positions; growth alone
   * paints no weight, so it never dispatches by itself.
   */
  private ensureBoundsCover(rect: { x: number; y: number; w: number; h: number }): void {
    if (!this.bounds || !this.surface) return;
    const b = this.bounds;
    const contained =
      rect.x >= b.x && rect.y >= b.y &&
      rect.x + rect.w <= b.x + b.w && rect.y + rect.h <= b.y + b.h;
    if (contained) return;

    const next = unionLogicalRect(b, rect);
    const tPL = this.config.texelsPerLogical;
    const w = Math.max(1, Math.ceil(next.w * tPL));
    const h = Math.max(1, Math.ceil(next.h * tPL));
    const grown = growMaskPixels(
      this.surface.pixels,
      this.surface.width,
      this.surface.height,
      w,
      h,
      Math.round((b.x - next.x) * tPL),
      Math.round((b.y - next.y) * tPL),
    );
    this.surface.destroy();
    this.bounds = next;
    this.surface = this.makeSurface(w, h);
    this.surface.pixels.set(grown);
    this.coverageDirty = true;
    this.surface.sync({ minX: 0, minY: 0, maxX: w - 1, maxY: h - 1 });
  }

  private ensureCoverage(): Uint8Array | null {
    if (!this.config.confinement || !this.bounds || !this.surface) return null;
    if (!this.coverageDirty && this.coverage && this.coverage.length === this.surface.width * this.surface.height) {
      return this.coverage;
    }
    const rings = transformRingsToMaskSpace(
      this.config.confinement.rings,
      this.config.canvasToLocal,
      this.bounds,
      this.config.texelsPerLogical,
    );
    this.coverage = this.rasterizeCoverage(rings, this.surface.width, this.surface.height);
    this.coverageDirty = false;
    return this.coverage;
  }

  /**
   * Streams the FULL single-entry override map through the volatile channel.
   * `category`/`params` ride only on cold strokes (the committed instance
   * already owns its metadata on warm strokes). The persisted entry version is
   * issued monotonically by `fast.overrideFilterMask`, which hands the issued
   * versions back so the dirty-rect record can carry the exact version the
   * engine will observe on this frame's override entry.
   */
  private dispatchPreview(): Record<string, number> | undefined {
    if (!this.surface || !this.bounds || this.state === 'ended' || this.state === 'failed') return undefined;
    const { category, params, cold, instanceId, hostLayerId, frameId } = this.config;
    const entry = {
      source: this.surface.source,
      bounds: asLocalRect({ x: this.bounds.x, y: this.bounds.y, w: this.bounds.w, h: this.bounds.h }),
      painted: true,
      ...(cold ? { category, params } : {}),
    };
    return this.config.e.actions.fast.overrideFilterMask(frameId, hostLayerId, {
      [instanceId]: entry,
    });
  }

  /**
   * Unions one stamp's touched region (a mask-texel rect from the compositing
   * op) into the accumulated dirty-rect window and publishes it on the
   * transient side-channel registry for the masked-filter builder. Coordinates
   * convert to LAYER-LOCAL LOGICAL px (bounds origin + texel/texelsPerLogical)
   * — the same frame the override entry's `bounds` uses — so the engine-side
   * consumer applies the identical logical→physical scaling it already applies
   * to mask bounds. Paint and erase feed the same path: erase's restore is
   * mathematically a weight change inside the touched rect, so the rect is the
   * exact delta either way.
   *
   * Skipped entirely when the channel returned no issued version (a test
   * double that ignores the return contract): without a version the record
   * could never pass the Pass's continuity check, so accumulating it would be
   * dead weight.
   */
  private recordStrokeDirtyRect(dirty: DirtyRect, issued: Record<string, number> | undefined): void {
    const version = issued?.[this.config.instanceId];
    if (version === undefined || !this.bounds) return;
    const tPL = this.config.texelsPerLogical;
    const stampRect = asLocalRect({
      x: this.bounds.x + dirty.minX / tPL,
      y: this.bounds.y + dirty.minY / tPL,
      w: (dirty.maxX - dirty.minX + 1) / tPL,
      h: (dirty.maxY - dirty.minY + 1) / tPL,
    });
    // Window restart: once the engine consumed through a version at or after
    // this window's start, every stamp the window covered is already handed
    // to the renderer — extend the old rect and it would grow to the whole
    // stroke, degrading the local compose back to the union path.
    const consumedThroughVersion = this.config.e.actions.fast.filterConsumedThrough(this.config.hostLayerId);
    const window = this.dirtyAccum && this.dirtyAccum.fromVersion > consumedThroughVersion
      ? { bounds: asLocalRect(unionLogicalRect(this.dirtyAccum.bounds, stampRect)), fromVersion: this.dirtyAccum.fromVersion }
      : { bounds: stampRect, fromVersion: version };
    this.dirtyAccum = window;
    this.config.e.actions.fast.publishFilterStrokeRect(this.config.hostLayerId, {
      instanceId: this.config.instanceId,
      bounds: window.bounds,
      fromVersion: window.fromVersion,
      toVersion: version,
    } satisfies FilterStrokeRect);
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Production committed-mask reader bound to the gesture event's pixel
 * service: the session's SINGLE `loadBitmap` call. Decodes the mask asset
 * once (keyed by its asset id), draws it at the seed size, and pins RGB to
 * the encoding white. A failed read rejects — the session then fails closed
 * instead of painting over unknown content.
 *
 * OWNERSHIP: `loadBitmap` is cache-first and returns the cache's SHARED
 * bitmap — the same instance the render path borrows every frame through
 * `getOrFetch`, and the same instance the next stroke's gate reads whenever
 * the committed mask resolves to it again (asset ids are content hashes, so
 * a byte-identical mask dedups to the SAME cache entry, and a no-op stroke
 * or an undo leaves `mask.assetId` pointing at a previously loaded entry).
 * This reader must therefore never `close()` the bitmap: closing detaches
 * the cache's entry, and every later reader of that id would then draw a
 * detached ImageBitmap and abort its stroke with InvalidStateError. The
 * bitmap's lifetime is owned by ImageBitmapCache; drawing here is a pure
 * borrow.
 */
function readCommittedPixelsDefault(
  e: InteractionEvent,
  assetId: string,
  width: number,
  height: number,
): Promise<Uint8ClampedArray> {
  return e.pixels.image.loadBitmap(assetId).then((bitmap) =>
    drawBitmapIntoBuffer(bitmap, width, height));
}

/** Draws a bitmap into a fresh straight-RGBA buffer at the given size. */
function drawBitmapIntoBuffer(
  bitmap: ImageBitmap,
  width: number,
  height: number,
): Uint8ClampedArray {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d') as OffscreenCanvasRenderingContext2D | null;
  const out = new Uint8ClampedArray(width * height * 4);
  if (!ctx) return out;
  ctx.drawImage(bitmap, 0, 0, width, height);
  const img = ctx.getImageData(0, 0, width, height);
  out.set(img.data);
  return forceWhiteRgb(out);
}

/**
 * Pins every texel's RGB to the encoding white (255,255,255), leaving alpha
 * untouched. The committed mask asset may have been resampled or encoded
 * with non-white RGB; the `maskAlphaToRed` upload only reads a source-over
 * result against black, where red = R * A — any R below 255 would darken
 * painted weights.
 */
function forceWhiteRgb(pixels: Uint8ClampedArray): Uint8ClampedArray {
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = 255;
    pixels[i + 1] = 255;
    pixels[i + 2] = 255;
  }
  return pixels;
}

// ─── Session factory ──────────────────────────────────────────────────────────

/**
 * Creates a filter-mask paint session for the active retouch mode, or null
 * (with a HUD hint) when the gesture cannot paint. Reasons:
 *
 *   - the active layer cannot host a filter (`target.ts` interception);
 *   - an erase stroke finds no painted instance of the category;
 *   - the mode is not a mask-painting mode (clone/heal keep their own
 *     stamp sessions).
 *
 * Instance targeting runs the SAME `ensureFilterCategoryInstance` strategy
 * the commit command will run, so the volatile preview key and the landing
 * instance id always agree. The instance id is passed to `setMask`
 * explicitly — with the cold-stroke metadata riding along — which makes the
 * landing reuse the previewed id instead of minting a fresh one.
 */
export function createMaskedFilterSession(ctx: RetouchToolContext): StrokeSession | null {
  const { e, frame, mode } = ctx;

  // RetouchMode spans all five retouch tools; only the filter-mask family
  // paints a filter mask (descriptor table = the single family whitelist).
  // For this family the category IS the mode name, so the narrowing cast is
  // exact.
  const category =
    RETOUCH_MODE_DESCRIPTORS[mode].family === 'filter-mask' ? (mode as FilterCategory) : null;
  if (!category) return null;

  const activeLayerId = frame.activeLayerId;
  const activeLayer = activeLayerId ? frame.layers.byId[activeLayerId] : null;
  if (!activeLayer) return null;

  const target = resolveMaskedFilterTarget(e, frame, activeLayer);
  if (!target) return null;

  // Layer-local basis: stamps and mask bounds live in the host layer's local
  // logical frame; the inverse pose maps every canvas point into it. The
  // pose scale also converts the canvas-space brush radius.
  const localMatrixInverse = e.geometry.transform.getLayerLocalMatrix(target.hostLayer, frame).inverse();
  const canvasToLocal = (p: Point2D): Point2D => localMatrixInverse.apply(p);
  const poseScale = Math.sqrt(
    localMatrixInverse.a * localMatrixInverse.a + localMatrixInverse.b * localMatrixInverse.b,
  ) || 1;
  const brushRadiusLogical = ctx.brushDiameter / 2 / poseScale;

  // Host raster density — the mask bitmap must match it 1:1 over its bounds.
  // The pooled record is keyed by the layer's persistent asset id (lazy
  // display-URL semantics: `src` is a display string that carries no asset
  // identity and stays empty for lazily registered layers).
  const hostAsset = target.hostLayer.assetId ? e.assets.getPooled(target.hostLayer.assetId) : undefined;
  const texelsPerLogical = hostAsset?.dprScale && hostAsset.dprScale > 0 ? hostAsset.dprScale : 1;

  const params = category === 'blur'
    ? { sigma: ctx.sigma }
    : category === 'sharpen'
      ? { strength: ctx.strength }
      : { blockSize: ctx.blockSize };

  const maskAction = ctx.maskAction ?? 'add';

  let instanceId: string;
  let cold: boolean;
  let committedMask: { assetId: string; bounds: LocalRect } | null = null;

  if (maskAction === 'remove') {
    // Erase never fabricates: target the most recent painted instance of the
    // category, or refuse the stroke with a hint.
    const ensured = ensureFilterCategoryInstance(target.hostLayer, category, { mode: 'remove' });
    if (!ensured.instance) {
      e.actions.notifyHUD(`No painted ${category} mask to erase yet`, 'error');
      return null;
    }
    instanceId = ensured.instance.id;
    cold = false;
    committedMask = resolveCommittedSeed(ensured.instance);
  } else {
    // Paint reuses the tail-most enabled same-category instance, or appends a
    // brand-new one (cold) — identical to the command's own 'add' strategy.
    const ensured = ensureFilterCategoryInstance(target.hostLayer, category, {
      mode: 'add',
      params,
    });
    instanceId = ensured.instance.id;
    cold = ensured.created;
    committedMask = ensured.created ? null : resolveCommittedSeed(ensured.instance);
  }

  return new MaskedFilterSession({
    frameId: frame.id,
    hostLayerId: target.hostLayerId,
    instanceId,
    cold,
    category,
    params,
    maskAction,
    brushRadiusLogical,
    hardness: ctx.hardness,
    texelsPerLogical,
    canvasToLocal,
    committedMask,
    confinement: ctx.confinement,
    e,
  });
}

/**
 * Resolves the committed seed a continuing stroke loads at session open:
 * only painted masks seed the scratch. Unpainted masks start from an empty
 * canvas — painting into an unpainted instance appends coverage without
 * losing anything, because the commit replaces the mask wholesale with
 * exactly what was previewed. The seed keys the mask bitmap by its asset id
 * (the internal cache key), so no ObjectURL resolution happens here.
 */
function resolveCommittedSeed(
  instance: { mask?: { painted?: boolean; assetId: string; bounds: LocalRect } },
): { assetId: string; bounds: LocalRect } | null {
  const mask = instance.mask;
  if (!mask || mask.painted !== true) return null;
  return { assetId: mask.assetId, bounds: mask.bounds };
}
