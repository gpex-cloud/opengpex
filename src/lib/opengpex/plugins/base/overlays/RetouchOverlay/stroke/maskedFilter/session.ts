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
 * MASK WEIGHT SOURCES (two, per category):
 *  - blur / sharpen (coverage route): the weight field IS the current
 *    stroke's brush-engine coverage (`coverage_tex.a`). A shared
 *    `CoverageFeed` samples the gesture through the retouch slot's own
 *    brush, publishes the whole-stroke payload to a `'coverage-source'` GPU
 *    session, and lands WHOLE-STROKE-BBOX alpha readbacks that re-composite
 *    into the mask canvas. Paint (`add`) rewrites the stroke's whole region
 *    at `max(pre-stroke snapshot, this flight's full-stroke weights)` EVERY
 *    flight: the stroke's own mid-stroke contribution is fully overwritten
 *    (never maxed against itself), while the snapshot — everything painted
 *    before this stroke — stays the floor. This makes each flight's
 *    composite formula IDENTICAL to the pen-up state's, only over a shorter
 *    arc, so the live preview cannot jump at pen-up: under the arc-fraction
 *    taper clamp a stretching zone re-shapes already-rendered texels, and a
 *    whole-stroke read is the only way an early flight's stale fat weights
 *    come down mid-stroke instead of snapping at pen-up. Alt-erase
 *    (`remove`) composites the per-flight delta through destination-out.
 *    One feed per op channel — Alt can flip the op mid-stroke, and each
 *    op's point sub-stream is its own coverage stroke. A mid-stroke
 *    degradation (no GPU) falls back to the legacy stamps from that point.
 *  - mosaic (legacy route, FROZEN): the all-or-nothing square stamp
 *    (`buildMosaicStampWeights`) — byte-identical to its adopted behavior.
 *  - blur / sharpen WITHOUT a producer (no GPU session gate, unit tests):
 *    the legacy parameterized circular stamps — also the degradation
 *    fallback's exact behavior.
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
import { createRasterPreviewId } from '@opengpex/editor/core/state/volatile';
import { ensureBuiltinTipsReady } from '@opengpex/editor/core/brush/tip-assets';
import { RETOUCH_MODE_DESCRIPTORS } from '../modes';
import type { Point2D, StrokeSession } from '../types';
import type { RetouchToolContext } from '../shared/context';
import { buildCloneCoverageParams } from '../clone';
import type { CloneCoverageParams } from '../clone/cloneSession';
import {
  CoverageFeed,
  buildCoverageGpuSeam,
  type CoverageGpuSeam,
  type CoverageLanding,
} from '../shared/coverageFeed';
import { resolveMaskedFilterTarget } from './target';
import {
  buildStampWeights,
  buildMosaicStampWeights,
  compositePatchBaselineMax,
  compositePatchErase,
  compositePatchLocalMax,
  compositeStampErase,
  compositeStampLocalMax,
  growMaskPixels,
  isIdentityAffine,
  resamplePatchAffine,
  transformRingsToMaskSpace,
  unionLogicalRect,
  type Affine2D,
  type DirtyRect,
  type MaskPatch,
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
  /**
   * COVERAGE MASK SOURCE (blur / sharpen only — never mosaic): when present,
   * the mask weights come from the current stroke's brush-engine coverage
   * (`coverage_tex.a`) instead of the parameterized circular stamp. The
   * producer is the shared coverage feed (the `'coverage-source'` GPU
   * session + ROI-bounded readbacks); a mid-stroke degradation (no GPU) falls
   * back to the legacy parametric stamps from that point on, and a session
   * constructed WITHOUT this member (mosaic, no-GPU hosts, unit tests) runs
   * the legacy stamps end to end.
   */
  readonly coverage?: {
    /** The gesture's namespaced preview id stem (each op channel derives its
     * own namespaced id from it — Alt can flip the op mid-stroke, and each
     * op's sub-stream is its own coverage stroke). */
    readonly previewId: string;
    readonly seam: CoverageGpuSeam;
    /** The retouch slot's frozen coverage-stroke params (definition-driven
     * + panel Diameter/Hardness overrides — the same mapping clone runs). */
    readonly params: CloneCoverageParams;
    /** The gesture-start pointer identity (the begin input's device class). */
    readonly gesture: { readonly pointerType: string };
    /** The host canvas extent (flight rects clamp against it). */
    readonly canvas: { w: number; h: number };
    /** Maps layer-local logical px back to canvas space (the forward layer
     * pose — the affine the mask-texel resample walks). */
    readonly localToCanvas: (p: Point2D) => Point2D;
    /** Bitmap-tip dab strokes: the best-effort tip decode prewarm awaited
     * before the final coverage flight at pen-up. */
    readonly tipsReady?: Promise<void>;
  };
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
  /** The legacy parametric stamp (null in coverage mode until a degradation
   * falls back — built lazily there so the fallback matches the legacy
   * profile exactly). Mosaic always builds its square stamp. */
  private stamp: StampWeights | null;
  private readonly makeSurface: (w: number, h: number) => MaskedFilterSurface;
  private readonly rasterizeCoverage: CoverageRasterizer;
  private readonly readCommittedPixels: CommittedMaskReader;

  /** The coverage mask source (blur/sharpen with a producer wired; null for
   * mosaic and for sessions running the legacy stamps). */
  private readonly coverageSource: NonNullable<MaskedFilterSessionConfig['coverage']> | null;
  /** One coverage feed per op channel (Alt can flip the op mid-stroke, and
   * each op's point sub-stream is its own coverage stroke). */
  private readonly coverageChannels = new Map<boolean, CoverageFeed>();
  /** Landings that arrived before the committed-mask gate resolved. */
  private pendingCoverageLandings: Array<{ landing: CoverageLanding; isRemove: boolean }> = [];
  /** True once the engine reported it cannot serve coverage — the session
   * falls back to the legacy stamps from that point on. */
  private coverageDegraded = false;
  /** The forward layer pose's linear part + translation, probed once from
   * the coverage config's `localToCanvas` closure (three pure evaluations). */
  private readonly forwardPose: { a: number; b: number; c: number; d: number; tx: number; ty: number }
    | null = null;

  private surface: MaskedFilterSurface | null = null;
  private bounds: { x: number; y: number; w: number; h: number } | null = null;
  private coverage: Uint8Array | null = null;
  private coverageDirty = true;

  /**
   * PRE-STROKE mask snapshot (every add flight's re-composite floor): the
   * surface pixels copied when the scratch canvas materialized — i.e. the
   * committed mask's seed for a warm stroke, all-zero for a cold one — in
   * that moment's texel grid. `baselineShiftX/Y` accumulate the texel
   * offsets every bounds growth moved the surface origin by, so surface
   * texel (mx, my) floors against baseline texel (mx − shiftX, my − shiftY)
   * (outside the captured grid the floor is 0 — nothing painted there
   * before this stroke). Flooring EVERY flight's whole-stroke rewrite at
   * this snapshot is what keeps the re-composite cross-stroke safe: the
   * stroke's own mid-stroke weights are fully overwritten (down as well as
   * up), while weights painted by EARLIER strokes (the committed mask) can
   * never be cleared — the multi-stroke max on the mask canvas survives
   * intact, and the preview state at any instant is exactly the pen-up
   * formula applied to the arc so far.
   */
  private baseline: { pixels: Uint8ClampedArray; width: number; height: number } | null = null;
  private baselineShiftX = 0;
  private baselineShiftY = 0;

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
    // COVERAGE ROUTE: blur/sharpen with a producer wired paint the current
    // stroke's coverage into the mask (mosaic NEVER takes this route — its
    // square stamp and golden face are frozen). Without a producer (mosaic,
    // no GPU session gate, unit tests) the legacy parametric stamps run.
    this.coverageSource = config.coverage && config.category !== 'mosaic' ? config.coverage : null;
    if (this.coverageSource) {
      const o = this.coverageSource.localToCanvas({ x: 0, y: 0 });
      const ex = this.coverageSource.localToCanvas({ x: 1, y: 0 });
      const ey = this.coverageSource.localToCanvas({ x: 0, y: 1 });
      this.forwardPose = {
        a: ex.x - o.x, b: ex.y - o.y,
        c: ey.x - o.x, d: ey.y - o.y,
        tx: o.x, ty: o.y,
      };
    } else {
      this.forwardPose = null;
    }
    this.stamp = this.coverageSource
      ? null
      : config.category === 'mosaic'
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
        this.drainCoverageLandings();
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
        // Freeze the pre-stroke state BEFORE any queued landing replays —
        // every add flight's re-composite floors against exactly this
        // snapshot.
        this.captureBaseline();
        this.coverageDirty = true;
        this.state = 'ready';
        this.replayPendingPoints();
        this.drainCoverageLandings();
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
    // COVERAGE ROUTE: the point feeds the op channel's stroke sampler (the
    // pressure response lives inside the brush engine — the per-stamp
    // resolveWeight scale does not apply); flights land their mask deltas
    // asynchronously, queueing behind the committed-mask gate when open.
    if (this.coverageSource && !this.coverageDegraded) {
      this.feedFor(this.currentIsRemove).begin(point, pressure);
      this._version++;
      return;
    }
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
    // The coverage route honors the same per-point op: the point joins the
    // op channel's own sub-stream.
    this.currentIsRemove = e.spring.alt === true;
    if (this.coverageSource && !this.coverageDegraded) {
      this.feedFor(this.currentIsRemove).move(point, pressure, e);
      this._version++;
      return;
    }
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
    // that raced the committed-mask load still lands exactly once. Then the
    // coverage feeds settle: their closing whole-stroke flights land the
    // complete stroke coverage over the final arc (a bitmap-tip decode still
    // in flight would make the final payload miss its tip — the clone
    // session's same prewarm await). Only then is the session closed, which
    // also silences any late preview dispatch.
    await this.readyPromise.catch(() => undefined);
    if (this.coverageSource) {
      if (this.config.coverage?.tipsReady) {
        await this.config.coverage.tipsReady.catch(() => undefined);
      }
      await this.settleCoverageFeeds();
    }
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
      this.disposeCoverageFeeds();
      this.surface.destroy();
    }
    return null;
  }

  // ─── Coverage internals ─────────────────────────────────────────────────────

  /** The op channel's feed, created lazily (an Alt-free gesture only ever
   * builds the add channel). */
  private feedFor(isRemove: boolean): CoverageFeed {
    let feed = this.coverageChannels.get(isRemove);
    if (!feed) {
      const cov = this.coverageSource!;
      feed = new CoverageFeed({
        // Namespace the op onto the gesture's id stem: both channels live at
        // most for this gesture and never collide with another session's.
        previewId: `${cov.previewId}:${isRemove ? 'remove' : 'add'}`,
        seam: cov.seam,
        params: cov.params,
        canvas: cov.canvas,
        gesture: cov.gesture,
        onLanding: (landing) => this.onCoverageLanding(landing, isRemove),
        onDegraded: () => this.onCoverageDegraded(),
      });
      this.coverageChannels.set(isRemove, feed);
    }
    return feed;
  }

  private onCoverageLanding(landing: CoverageLanding, isRemove: boolean): void {
    if (this.state !== 'ready') {
      // The committed-mask gate is still open: queue the delta so the
      // replay applies landings in flight order once the seed is loaded.
      this.pendingCoverageLandings.push({ landing, isRemove });
      return;
    }
    this.applyCoverageLanding(landing, isRemove);
  }

  private drainCoverageLandings(): void {
    if (this.pendingCoverageLandings.length === 0) return;
    const queued = this.pendingCoverageLandings;
    this.pendingCoverageLandings = [];
    for (const { landing, isRemove } of queued) {
      this.applyCoverageLanding(landing, isRemove);
    }
  }

  /** The engine cannot serve coverage (device loss / no GPU): fall back to
   * the legacy parametric stamps for the remainder of the stroke. */
  private onCoverageDegraded(): void {
    if (this.coverageDegraded) return;
    this.coverageDegraded = true;
    this.ensureLegacyStamp();
  }

  /** Settles every created feed (their closing whole-stroke flights) and
   * drains the landings — the pen-up mask state is the complete stroke
   * coverage over the final arc. */
  private async settleCoverageFeeds(): Promise<void> {
    for (const feed of this.coverageChannels.values()) {
      await feed.settle();
    }
    this.drainCoverageLandings();
  }

  private disposeCoverageFeeds(): void {
    for (const feed of this.coverageChannels.values()) {
      feed.dispose();
    }
    this.coverageChannels.clear();
  }

  /**
   * Applies one coverage flight's delta into the mask surface. The flight
   * rect (canvas space) maps into the mask's layer-local texel space through
   * the session's pose basis: the destination AABB comes from transforming
   * the rect corners into local logical px and scaling by texels-per-logical;
   * the source affine is the forward layer pose composed with the same
   * scale/translation, so a rotated/scaled layer resamples the canvas-space
   * coverage into mask space exactly (and the identity pose skips the
   * resample entirely — the common case composites 1:1).
   */
  private applyCoverageLanding(landing: CoverageLanding, isRemove: boolean): void {
    if (this.state !== 'ready' || this.coverageDegraded) return;
    const tPL = this.config.texelsPerLogical;
    const { rect } = landing;

    // Destination extent in local logical px (the rect corners' AABB under
    // the inverse pose), then grow the mask canvas to contain it.
    const corners = [
      { x: rect.x, y: rect.y },
      { x: rect.x + rect.w, y: rect.y },
      { x: rect.x, y: rect.y + rect.h },
      { x: rect.x + rect.w, y: rect.y + rect.h },
    ].map((p) => this.config.canvasToLocal(p));
    const minX = Math.min(...corners.map((p) => p.x));
    const minY = Math.min(...corners.map((p) => p.y));
    const maxX = Math.max(...corners.map((p) => p.x));
    const maxY = Math.max(...corners.map((p) => p.y));
    const localRect = { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
    if (!this.bounds) {
      this.bounds = {
        x: Math.floor(localRect.x),
        y: Math.floor(localRect.y),
        w: Math.ceil(localRect.x + localRect.w) - Math.floor(localRect.x),
        h: Math.ceil(localRect.y + localRect.h) - Math.floor(localRect.y),
      };
      this.ensureSurface();
    } else {
      this.ensureBoundsCover(localRect);
    }
    if (!this.surface) return;

    // Destination patch AABB in mask-texel coordinates.
    const b = this.bounds;
    const dstX = Math.floor((localRect.x - b.x) * tPL);
    const dstY = Math.floor((localRect.y - b.y) * tPL);
    const dstW = Math.ceil((localRect.x + localRect.w - b.x) * tPL) - dstX;
    const dstH = Math.ceil((localRect.y + localRect.h - b.y) * tPL) - dstY;
    if (dstW <= 0 || dstH <= 0) return;

    // Source affine: dst mask texel → landing-patch-local texel. Identity
    // affine (untransformed layer, aligned bounds) composites the patch
    // verbatim; anything else takes the nearest resample.
    const toSrc = this.coverageToSrcAffine(rect, b, tPL);

    // Per-op patch data (the ops consume DIFFERENT projections of the same
    // landing):
    //  - Paint (`add`) RE-COMPOSITES the whole stroke every flight: the
    //    landing carries the stroke's CURRENT full-stroke coverage, and the
    //    patch lands at `max(pre-stroke snapshot, weights)` — the stroke's
    //    own earlier flights' weights are fully overwritten (down as well as
    //    up), never maxed against themselves. This is what keeps the live
    //    preview identical to the pen-up state: under the arc-fraction taper
    //    clamp a stretching zone RE-SHAPES already-rendered texels, so an
    //    early flight's entry-ramp weights can sit ABOVE the current ones —
    //    a per-flight local-max ratchet would hold that overshoot until
    //    pen-up and show a visible jump (the mid-stroke fat head snapping to
    //    the final cone). Overwriting per flight makes each flight's
    //    composite formula the pen-up formula over a shorter arc — nothing
    //    snaps. A delta projection would not do: where the mask already sits
    //    between its old weight and the new total, dst ≥ delta yet
    //    dst < weights drops the increment (the blotchy-holes bug), and a
    //    pure overwrite without the snapshot floor would clear weights
    //    painted by EARLIER strokes — the snapshot is the floor that keeps
    //    the mask canvas's cross-stroke max semantics intact.
    //  - Alt-erase (`remove`) keeps the per-flight delta: the restore must
    //    subtract only the coverage THIS erase stroke has not already
    //    removed (previous flights of the same channel erased their deltas),
    //    so weight the stroke itself never newly covered — e.g. a committed
    //    mask painted by earlier gestures — stays untouched by re-reads of
    //    the same region.
    const patchData = isRemove ? landing.delta : landing.weights;
    const srcPatch = { width: rect.w, height: rect.h, data: patchData };
    const patch: MaskPatch = isIdentityAffine(toSrc)
      ? { x: dstX, y: dstY, width: dstW, height: dstH, data: patchData }
      : resamplePatchAffine(srcPatch, dstX, dstY, dstW, dstH, toSrc);

    // Selection coverage: the confinement multiplies on top of the pure
    // stroke product (the same decomposition the clone composite uses).
    const confinement = this.ensureCoverage();
    const baseline = !isRemove && this.baseline
      ? {
        pixels: this.baseline.pixels,
        width: this.baseline.width,
        height: this.baseline.height,
        shiftX: this.baselineShiftX,
        shiftY: this.baselineShiftY,
      }
      : null;
    const dirty = isRemove
      ? compositePatchErase(this.surface.pixels, this.surface.width, this.surface.height, patch, confinement, this.surface.width)
      : baseline
        ? compositePatchBaselineMax(this.surface.pixels, this.surface.width, this.surface.height, baseline, patch, confinement, this.surface.width)
        : compositePatchLocalMax(this.surface.pixels, this.surface.width, this.surface.height, patch, confinement, this.surface.width);

    if (!dirty) return;
    this.painted = true;
    this.surface.sync(dirty);
    const issued = this.dispatchPreview();
    this.recordStrokeDirtyRect(dirty, issued);
    this._version++;
  }

  /** The dst-texel → src-patch-texel affine for one landing: canvas = forward
   * pose(local = bounds origin + dstTexel/tPL), then minus the patch origin. */
  private coverageToSrcAffine(
    rect: CoverageLanding['rect'],
    bounds: { x: number; y: number },
    tPL: number,
  ): Affine2D {
    const fwd = this.forwardPose!;
    return {
      a: fwd.a / tPL,
      b: fwd.b / tPL,
      c: fwd.c / tPL,
      d: fwd.d / tPL,
      e: fwd.a * bounds.x + fwd.c * bounds.y + fwd.tx - rect.x,
      f: fwd.b * bounds.x + fwd.d * bounds.y + fwd.ty - rect.y,
    };
  }

  // ─── Legacy stamp internals (mosaic + no-GPU fallback) ──────────────────────

  /** Builds the legacy parametric stamp on first need (the degradation
   * fallback; mosaic builds its square stamp in the constructor). */
  private ensureLegacyStamp(): StampWeights {
    if (!this.stamp) {
      this.stamp = this.config.category === 'mosaic'
        ? buildMosaicStampWeights(this.config.brushRadiusLogical * 2 * this.config.texelsPerLogical)
        : buildStampWeights(
            this.config.brushRadiusLogical * this.config.texelsPerLogical,
            this.config.hardness / 100,
          );
    }
    return this.stamp;
  }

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

    // Per-point op: mid-stroke Alt flips (and op-pinned gate replays) mix
    // both ops inside one stroke, so the branch reads the explicit argument.
    const stamp = this.ensureLegacyStamp();
    const scaled = this.scaleStampToWeight(stamp, weight);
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
  private scaleStampToWeight(stamp: StampWeights, weight: number): StampWeights {
    if (weight >= 1) return stamp;
    const data = new Uint8Array(stamp.data.length);
    for (let i = 0; i < data.length; i++) {
      data[i] = Math.round(stamp.data[i] * weight);
    }
    return { size: stamp.size, data };
  }

  private ensureSurface(): void {
    if (!this.bounds || this.surface) return;
    const tPL = this.config.texelsPerLogical;
    const w = Math.max(1, Math.ceil(this.bounds.w * tPL));
    const h = Math.max(1, Math.ceil(this.bounds.h * tPL));
    this.surface = this.makeSurface(w, h);
    // Cold stroke: the pre-stroke state is the empty canvas — freeze it (the
    // per-flight re-composite floors at 0 outside a committed seed).
    this.captureBaseline();
    this.coverageDirty = true;
  }

  /**
   * Copies the freshly materialized surface's pixels into the pre-stroke
   * snapshot (every add flight's re-composite floor). Called exactly once
   * per session, at the moment the scratch canvas first exists (warm: right
   * after the committed seed lands, before any buffered point or queued
   * coverage landing replays; cold: on the first stamp/landing's bounds
   * init).
   */
  private captureBaseline(): void {
    if (!this.surface || this.baseline) return;
    this.baseline = {
      pixels: new Uint8ClampedArray(this.surface.pixels),
      width: this.surface.width,
      height: this.surface.height,
    };
    this.baselineShiftX = 0;
    this.baselineShiftY = 0;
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
    const shiftX = Math.round((b.x - next.x) * tPL);
    const shiftY = Math.round((b.y - next.y) * tPL);
    const grown = growMaskPixels(
      this.surface.pixels,
      this.surface.width,
      this.surface.height,
      w,
      h,
      shiftX,
      shiftY,
    );
    // The pre-stroke snapshot stays in its captured grid; track the origin
    // shift so the final rewrite can address baseline texels from current
    // surface coordinates (outside the captured grid the floor reads 0).
    this.baselineShiftX += shiftX;
    this.baselineShiftY += shiftY;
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

  // COVERAGE PRODUCER (blur / sharpen only — mosaic never takes the route):
  // wired when the factory resolved the retouch slot's brush and the pixel
  // facade hosts the generic GPU-session gate. Without either, the session
  // runs the legacy parametric stamps (the no-GPU degraded posture).
  const coverageConfig = category !== 'mosaic' && ctx.retouchBrush && e.pixels.session
    ? (() => {
      const coverageParams = buildCloneCoverageParams(
        ctx.retouchBrush.def,
        { size: ctx.brushDiameter, hardness: ctx.hardness / 100 },
        ctx.retouchBrush.dials,
        ctx.retouchBrush.seed,
      );
      const tipsReady = coverageParams.kind === 'dab' && coverageParams.params.tipAssetId
        ? ensureBuiltinTipsReady(e.assets)
        : undefined;
      return {
        previewId: createRasterPreviewId(),
        seam: buildCoverageGpuSeam(e),
        params: coverageParams,
        gesture: { pointerType: e.pointer.pointerType },
        canvas: { w: frame.canvas.w, h: frame.canvas.h },
        localToCanvas: (p: Point2D): Point2D => localMatrixInverse.inverse().apply(p),
        ...(tipsReady ? { tipsReady } : {}),
      };
    })()
    : undefined;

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
    ...(coverageConfig ? { coverage: coverageConfig } : {}),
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
