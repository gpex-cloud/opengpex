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
 * HealStrokeSession — the spot-heal stroke session as a SINGLE class: the
 * heal-side tiled linear-float accumulation, preview projection, selection
 * confinement, and bake commit shell, plus the heal orchestration on top of
 * it — kernel invocation, spacing follower, arc-position radius, and the
 * chapter atlas coverage flights. (The tiled shell was formerly an abstract
 * base class with exactly one production subclass — this one; it is folded
 * in here. The other retouch modes — clone, the masked-filter family — run
 * GPU-accumulator sessions that never touch this shell.)
 *
 * PIXEL DOMAIN LEDGER (one buffer domain, explicit encodes at every seam):
 * - The tile buffer is STRAIGHT LINEAR-LIGHT pixels in the ENGINE WORKING
 *   gamut. Every producer lands patches here through its exit decode:
 *   perceptual-encoded kernel output goes through
 *   `decodePerceptualPatch` (clamp01 → source-proxy TRC decode →
 *   proxy→working matrix). A linear-passthrough kernel would copy
 *   already-working-linear values and blend with no decode at all; no
 *   current producer takes that route.
 * - The preview canvas is an sRGB-tagged 8-bit raster and the stroke bitmap
 *   committed from it must stay in that SAME encoding, because the overwrite
 *   composite drawImages the bitmap into a document-proxy-tagged context
 *   (letting the browser perform exactly that one conversion) and the paint
 *   bake encodes it verbatim into the layer's 8-bit product. `flushPreview`
 *   therefore performs the single explicit encode: working-linear →
 *   matrix(WORKING→sRGB) → sRGB transfer curve → 0..255 bytes.
 * - The f16 master for new-layer commits is WORKING-gamut linear naked
 *   pixels, so it is the buffer read back verbatim and half-float packed —
 *   no matrix hop in either direction.
 */

import type { Frame, InteractionEvent, GamutId, Layer, LocalPolygon } from '@opengpex/editor/core/types';
import type { LayerService } from '@opengpex/editor/core/layer/types';
import type { HighDepthSource } from '@opengpex/editor/core/engine/sources/HighDepthCache';
import {
  VectorStrokeSampler,
  type StrokeSampleInput,
  type VectorSamplingParams,
} from '@opengpex/editor/core/brush/strokeSampling';
import { getConversionMatrix } from '@opengpex/editor/core/color';
import { WORKING_GAMUT, deriveMatrix64 } from '@opengpex/editor/core/color/gamut';
import { linearFloatToFloat16 } from '@opengpex/editor/core/color/float16';
import { decodeTrcForGamut, encodeTrcForGamut } from '@opengpex/editor/core/color/trc';
import { confinementToCoverage } from '@opengpex/editor/core/engine/utils/pixel-utils';
import { StrokeFollower } from './strokeFollower';
import { TiledFloatBuffer, TILE_SIZE, type FloatPatch } from './tiledBuffer';
import {
  RETOUCH_HARD_SPACING_RATIO,
  RETOUCH_SPACING_RATIO,
  type BakeRequest,
  type PaintBakeRequest,
  type Point2D,
  type PreviewEncoding,
  type PreviewFlush,
  type PreviewFlushRect,
  type StrokeSession,
} from '../types';
import { findOrCreateRetouchPaintLayer } from '../shared/paintLayer';
import type { CoverageGpuSeam } from '../shared/coverageFeed';
import type { CloneCoverageParams } from '../clone/cloneSession';
import { healStamp } from './healKernel';
import { StrokeRadiusProfile, chapterStepFor } from './strokeRadius';
import {
  HealChapterAtlasFeed,
  type ChapterCoverage,
  type PendingChapter,
} from './chapterAtlas';

/**
 * The captured source window a stroke session samples from — the kernel
 * entry contract: straight alpha, transfer-encoded (perceptual) pixels in
 * `sourceGamut`, scaled 0..255.
 * - u8 storage: an 8-bit document's already-encoded bytes (`sampleImageData`
 *   product, proxy-folded gamut) — they feed the kernel VERBATIM; applying
 *   another entry encode would double-apply the curve.
 * - f32 storage: a high-depth document's full-precision producer encode
 *   (native document gamut, no byte floor). Same numeric scale and gate
 *   semantics, so kernels are storage-type agnostic.
 */
export interface RetouchSourceWindow {
  data: Uint8ClampedArray | Uint8Array | Float32Array;
  width: number;
  height: number;
  /** Gamut the window's TRC encoding targets ('srgb' | 'display-p3' for u8
   * proxy-folded windows; the native document gamut for f32 windows). */
  sourceGamut: GamutId;
}

/** Normalizes a legacy ImageData-like capture product into a source window
 * (its colorSpace tag is the proxy-folded encoding gamut). */
function normalizeSourceWindow(source: RetouchSourceWindow | ImageData): RetouchSourceWindow {
  if ('sourceGamut' in source) return source;
  return {
    data: source.data,
    width: source.width,
    height: source.height,
    sourceGamut: source.colorSpace === 'display-p3' ? 'display-p3' : 'srgb',
  };
}

/**
 * The preview canvas (and thus every committed stroke bitmap) keeps the
 * default sRGB canvas tag, so the preview encode must target exactly this
 * gamut: the bitmap's bytes must genuinely match their tag, because the
 * overwrite composite drawImages the sRGB-tagged bitmap into the document
 * proxy gamut's context — that browser conversion is the intended single
 * hop — and decode there inverts it. Encoding document-proxy bytes under an
 * sRGB tag (the historical behaviour) is what made wide-gamut overlays shift.
 */
const PREVIEW_GAMUT: GamutId = 'srgb';

/**
 * The preview canvas' color identity — the session's SINGLE encoding
 * authority, exposed verbatim through `previewEncoding`. Both consumers of
 * the same canvas bytes derive from this one declaration:
 *   • the GPU volatile preview seam tags its node from it (the resident
 *     texture is `rgba8unorm-srgb`, so the hardware sampler performs this
 *     TRC decode and the node's shader-side trc is 'linear' — that mapping
 *     lives at the assembly site, documented there);
 *   • the commit path's decode of the stroke bitmap inverts exactly this
 *     encode (sRGB transfer curve, `PREVIEW_GAMUT` chromaticities).
 * Nothing else may hard-code a second assumption about these bytes.
 */
const PREVIEW_ENCODING: PreviewEncoding = { trc: 'srgb-trc', gamut: PREVIEW_GAMUT };

export interface HealSessionConfig {
  readonly brushDiameter: number;
  readonly hardness?: number;
  readonly canvasSize: { w: number; h: number };
  readonly layers: LayerService;
  readonly sampleScale: number;
  /**
   * COVERAGE STROKE SHAPE (when the factory wired the retouch slot's brush
   * and the GPU session gate is hosted): every stamp's solve shape comes
   * from the brush engine — an isolated per-stamp impression rendered into
   * its own atlas slot (`chapterAtlas.ts`) — instead of the parametric
   * disk. Absent (no GPU, unit tests) the session keeps the exact
   * historical disk behavior.
   */
  readonly coverage?: {
    readonly previewId: string;
    readonly seam: CoverageGpuSeam;
    readonly params: CloneCoverageParams;
    /** The gesture-start pointer identity (the radius lane's pressure
     * tracker keys its pen/mouse posture off it). */
    readonly gesture?: { readonly pointerType: string };
    /** Bitmap-tip dab strokes: the best-effort tip decode prewarm awaited
     * before the final coverage flight at pen-up. */
    readonly tipsReady?: Promise<void>;
  };
}

/**
 * Spot-heal stroke session: harmonic fill + band-measured texture grain.
 * With a coverage producer wired, every stamp solves over its own
 * isolated brush-tip impression (rendered per chapter into an atlas slot —
 * the kernel is a per-chapter solver and must never see a neighbor's
 * coverage inside its window); without one, the parametric disk.
 *
 * The session is backed by a lazy 256x256 straight linear-light
 * `TiledFloatBuffer` and an sRGB `OffscreenCanvas` preview (the folded
 * tiled shell above).
 *
 * ARC-POSITION RADIUS: a chapter's stamp (its impression AND its kernel
 * window) takes the stroke's effective radius at the chapter's arc — the
 * same width the Brush tool paints there. The session mirrors the coverage
 * stroke's sampler (the shared vector sampler, fed the same inputs) purely
 * as the width oracle: its landed points carry the composed pressure lane
 * (pen pressure + velocity dynamics) and the profile multiplies the taper
 * envelope's factor at the chapter's arc (see `strokeRadius.ts`). Dab-route
 * brushes have no arc-position width in the brush engine (stamp size never
 * follows pressure), so they keep the nominal radius; the chapter spacing
 * then also stays the historical constant. A variable-radius stroke
 * additionally tightens the follower's step to the local radius (Photoshop's
 * spacing-is-a-fraction-of-the-current-diameter semantic); a constant
 * radius keeps the exact historical step.
 */
export class HealStrokeSession implements StrokeSession {
  // ─── Tiled shell state (the folded base) ────────────────────────────────────

  private readonly canvas: OffscreenCanvas;
  private readonly ctx: OffscreenCanvasRenderingContext2D;
  private readonly buffer: TiledFloatBuffer;
  private readonly follower: StrokeFollower | null;
  private readonly confinement: LocalPolygon | null;

  /**
   * The FROZEN gesture-start capture this session samples from (straight
   * alpha, transfer-encoded pixels in `sourceGamut`). Never mutated: it may
   * alias producer/cache-owned memory, and it stays the stroke's fixed
   * reference for the whole gesture.
   */
  private sourceWindow: RetouchSourceWindow | null = null;
  /**
   * The session-PRIVATE working copy of the source window: the frozen
   * capture cloned lazily on the first chapter write-back. Every stamp
   * solves from it, and each solved chapter's patch is composited
   * source-over back into it (CHAINED SOLVE) so a dragged stroke's later
   * chapters see the pixels earlier chapters already healed — without the
   * write-back every chapter re-samples the original's untouched
   * high-contrast edges and prints a row of repeated crescent ghosts along
   * the drag. The frozen capture itself is never written.
   */
  private workingSource: RetouchSourceWindow | null = null;
  /**
   * Gamut the captured source window is TRC-encoded in. Exit decodes convert
   * FROM this gamut into the working space; set once the source lands,
   * defaults to 'srgb' before that.
   */
  private sourceGamut: GamutId = 'srgb';
  private sourceReady: Promise<void>;

  private dirtyMinX = Infinity;
  private dirtyMinY = Infinity;
  private dirtyMaxX = -Infinity;
  private dirtyMaxY = -Infinity;

  private bufferedPoints: Array<{ x: number; y: number }> = [];
  private confinementMask: Uint8Array | null = null;
  private _version = 0;
  /**
   * Union dirty rect of the preview flushes that have not been consumed by
   * the GPU preview seam yet (canvas pixels). Accumulated by `flushPreview`,
   * consumed (and cleared) by `consumePreviewFlush` — so a deferred draw
   * landing outside the begin/move call stack (heal's chapter atlas flights)
   * still reaches the next published payload instead of silently lagging
   * behind.
   */
  private pendingFlushRect: PreviewFlushRect | null = null;

  // The capture-provision facts the old base kept in a config holder object,
  // flattened to direct fields (`sampleScale` is rewritten once the source
  // window lands, everything else is construction-fixed).
  private readonly canvasSize: { w: number; h: number };
  private readonly layers: LayerService;
  private sampleScale: number;

  // ─── Heal orchestration state ───────────────────────────────────────────────

  private readonly brushDiameter: number;
  private readonly coverageConfig: NonNullable<HealSessionConfig['coverage']> | null;
  private chapterFeed: HealChapterAtlasFeed | null = null;
  private coverageDegraded = false;
  /** The live pointer pressure, captured per stamp so a chapter queued for
   * its coverage flight carries the impression's pressure response. */
  private currentPressure = 1;
  /** The historical (constant-radius) spacing step the follower was built with. */
  private readonly baseSpacing: number;
  /** The follower's spacing ratio (hardness-derived) — the adaptive step's scale. */
  private readonly spacingRatio: number;
  /**
   * The radius oracle for VECTOR-route brushes: the shared sampler (the same
   * class the coverage feed runs) plus the arc-indexed profile. `null` for
   * dab-route brushes and unwired sessions — the constant nominal radius.
   */
  private readonly radiusSampler: VectorStrokeSampler | null;
  private readonly radiusProfile: StrokeRadiusProfile | null;
  /** The gesture-start pointer identity for the radius sampler's inputs. */
  private readonly gesturePointerType: string;
  /** How many of the radius sampler's landed points the profile consumed. */
  private radiusLaneFed = 0;

  get previewCanvas(): OffscreenCanvas { return this.canvas; }
  get version(): number { return this._version; }
  get previewEncoding(): PreviewEncoding { return PREVIEW_ENCODING; }

  constructor(
    config: HealSessionConfig,
    compositePromise: Promise<RetouchSourceWindow | ImageData>,
    confinement: LocalPolygon | null = null,
  ) {
    const hard = (config.hardness ?? 75) / 100 >= 0.9;
    const ratio = hard ? RETOUCH_HARD_SPACING_RATIO : RETOUCH_SPACING_RATIO;
    const baseSpacing = Math.max(1, config.brushDiameter * ratio);
    const follower = new StrokeFollower(baseSpacing);

    // Folded base-constructor body (execution order preserved): shell state,
    // canvas, then the source gate's buffered-stamp replay.
    this.canvasSize = config.canvasSize;
    this.layers = config.layers;
    this.sampleScale = config.sampleScale;
    this.confinement = confinement;
    this.follower = follower;

    const { w, h } = config.canvasSize;
    this.buffer = new TiledFloatBuffer(w, h);
    this.canvas = new OffscreenCanvas(w, h);
    const ctx = this.canvas.getContext('2d');
    if (!ctx) throw new Error('[RetouchStrokeSession] Failed to get 2D context');
    this.ctx = ctx;

    this.sourceReady = compositePromise.then((captured) => {
      this.sourceWindow = normalizeSourceWindow(captured);
      this.sourceGamut = this.sourceWindow.sourceGamut;
      if (this.canvasSize.w > 0) {
        this.sampleScale = this.sourceWindow.width / this.canvasSize.w;
      }

      if (this.bufferedPoints.length > 0) {
        const [origin, ...rest] = this.bufferedPoints;
        this.stampAt(origin.x, origin.y);
        for (const pt of rest) {
          this.feedStamp(pt);
        }
        this.flushPreview();
        this._version++;
        this.bufferedPoints = [];
      }
    }).catch(err => {
      console.warn('[RetouchStrokeSession] Failed to load composite source:', err);
    });

    this.brushDiameter = config.brushDiameter;
    this.coverageConfig = config.coverage ?? null;
    this.baseSpacing = baseSpacing;
    this.spacingRatio = ratio;
    this.gesturePointerType = config.coverage?.gesture?.pointerType ?? 'mouse';
    // The radius oracle exists only for vector-route brushes: the dab engine's
    // stamp size never follows the point stream, so those strokes have no
    // arc-position width and keep the nominal radius (and the constant step).
    const vectorParams: VectorSamplingParams | null =
      config.coverage && config.coverage.params.kind === 'vector'
        ? config.coverage.params.params
        : null;
    this.radiusSampler = vectorParams ? new VectorStrokeSampler(vectorParams) : null;
    this.radiusProfile = vectorParams
      ? new StrokeRadiusProfile(
          config.brushDiameter,
          vectorParams.taperHead,
          vectorParams.taperTail,
        )
      : null;
  }

  /**
   * Consume the preview-flush dirty window: the union rect of every flush
   * since the last call plus the current version. The gesture loop publishes
   * a volatile preview payload from this after every move/end, so the engine
   * uploads exactly the fresh pixels per frame (the FIRST publish of a
   * gesture carries no rect and uploads the full canvas).
   */
  consumePreviewFlush(): PreviewFlush {
    const rect = this.pendingFlushRect;
    this.pendingFlushRect = null;
    return { version: this._version, rect };
  }

  /**
   * Pressure is captured before the stamp pass runs (its synchronous stampAt
   * queues chapters that carry it); the radius lane is fed first so the
   * profile is current when the chapters queue.
   */
  begin(point: Point2D, pressure: number): void {
    this.currentPressure = pressure;
    this.feedRadiusLane(point, pressure, 1);
    this.follower?.reset(point);
    if (this.isSourceReady()) {
      this.stampAt(point.x, point.y);
      this.flushPreview();
    } else {
      this.bufferedPoints.push({ x: point.x, y: point.y });
    }
    this._version++;
  }

  move(point: Point2D, pressure: number, e: InteractionEvent): void {
    this.currentPressure = pressure;
    // The velocity lane reads SCREEN speed; a bare test harness event may
    // carry no camera, and velocity measures at unit zoom then.
    this.feedRadiusLane(point, pressure, e?.activeFrame?.camera?.k ?? 1);
    // Adaptive chapter step: the follower's spacing follows the CURRENT
    // effective radius (PS spacing = a fraction of the current diameter).
    // Constant-radius flows compute exactly the constructed step — zero
    // stream change.
    if (this.radiusProfile) {
      const r = this.radiusProfile.radiusAt();
      (this.follower as StrokeFollower).setSpacing(chapterStepFor(r, this.baseSpacing, this.spacingRatio));
    }
    if (this.isSourceReady()) {
      this.feedStamp(point);
      this.flushPreview();
    } else {
      this.bufferedPoints.push({ x: point.x, y: point.y });
    }
    this._version++;
  }

  /**
   * Pen-up: the source gate resolves first (its replay queues any stamps
   * captured before the capture landed), then the chapter feed settles —
   * the final flights land and flush every queued stamp — and only then
   * does the bake read the buffer. The feed's GPU host tears down with the
   * gesture.
   */
  async end(frame: Frame): Promise<BakeRequest | null> {
    await this.sourceReady;
    if (this.coverageConfig) {
      if (this.coverageConfig.tipsReady) {
        await this.coverageConfig.tipsReady.catch(() => undefined);
      }
      if (this.chapterFeed) {
        await this.chapterFeed.settle();
      }
    }
    const request = await this.bakeStroke(frame);
    this.chapterFeed?.dispose();
    this.chapterFeed = null;
    return request;
  }

  /**
   * The exit decode for PERCEPTUAL-domain kernel output (the heal sandwich's
   * exit leg): straight transfer-encoded 0..255-scale pixels in
   * `sourceGamut` become straight linear-light pixels in the working gamut:
   *
   *     clamp01(v/255) → source TRC decode → source→working matrix
   *
   * `clamp01` owns the value clamp the kernel's old u8 container used to
   * provide (its round was the 8-bit floor this contract removed — values
   * stay float end to end). Alpha is coverage: clamp only, no TRC, no matrix.
   */
  static decodePerceptualPatch(data: Float32Array, size: number, sourceGamut: GamutId): FloatPatch {
    // The kernel patch alpha is already straight coverage in 0..1.
    return {
      data: decodePerceptualRgba(data, sourceGamut, 1),
      size,
    };
  }

  // ─── Heal orchestration internals ───────────────────────────────────────────

  /**
   * Feeds the radius lane's sampler with the same input shape the coverage
   * feed builds (one step per pointer event; the gesture's begin call has no
   * event, so it rides the gesture-start pointer identity and unit zoom),
   * then drains every newly landed point into the profile.
   */
  private feedRadiusLane(point: { x: number; y: number }, pressure: number, cameraK: number): void {
    if (!this.radiusSampler || !this.radiusProfile) return;
    const input: StrokeSampleInput = {
      x: point.x,
      y: point.y,
      rawPressure: pressure,
      pointerType: this.gesturePointerType,
      cameraK,
      nowMs: performance.now(),
    };
    if (this.radiusSampler.length === 0) this.radiusSampler.begin(input);
    else this.radiusSampler.advance(input);
    const points = this.radiusSampler.points;
    while (this.radiusLaneFed < points.length) {
      this.radiusProfile.push(points[this.radiusLaneFed++]);
    }
  }

  private feedStamp(point: Point2D): void {
    if (this.follower) {
      for (const p of this.follower.feed(point)) {
        this.stampAt(p.x, p.y, p.arc);
      }
    } else {
      this.stampAt(point.x, point.y);
    }
  }

  /**
   * Whether stamps can run NOW: the global source-window gate. Stamps that
   * land before the capture resolves are buffered and replayed in order once
   * it lands; a rejected capture leaves the gate closed for the gesture and
   * the bake commits nothing.
   */
  private isSourceReady(): boolean {
    return this.sourceWindow !== null;
  }

  /**
   * One stamp landing. `arc` is the stamp's cumulative path arc length when
   * the follower placed it (undefined for the gesture's origin stamp and for
   * follower-less sessions) — consumers that need arc-position stroke
   * properties (the heal chapters' effective radius) read it.
   */
  private stampAt(cx: number, cy: number, arc?: number): void {
    const radius = this.chapterRadius(arc);
    if (this.outsideConfinement(cx, cy, radius)) return;

    const targetSize = Math.ceil(radius) * 2;
    if (targetSize <= 0) return;

    // COVERAGE ROUTE: the stamp's isolated impression renders asynchronously
    // (one atlas flight per coalesced batch), so the chapter queues and its
    // solve runs on landing — kept in stroke order, which the chained
    // solve semantics depend on.
    if (this.coverageConfig && !this.coverageDegraded) {
      this.ensureChapterFeed().queue({
        x: cx,
        y: cy,
        pressure: this.currentPressure,
        radius,
      });
      return;
    }

    this.applyHealStamp(cx, cy, radius);
  }

  /**
   * The chapter's effective radius at its arc position. Vector-route strokes
   * read the mirrored sampler's profile (taper envelope + the composed
   * pressure lane — pen pressure and the velocity dynamics); everything else
   * keeps the nominal radius. An unknown arc (the origin stamp, follower-less
   * replay) reads the profile's current end.
   */
  private chapterRadius(arc?: number): number {
    if (!this.radiusProfile) return this.brushDiameter / 2;
    return this.radiusProfile.radiusAt(arc);
  }

  /** Runs one stamp's kernel + composite + chained-solve write-back (split
   * out so a coverage landing can flush queued stamps through the same
   * body). `radius` is the chapter's effective radius: it sizes the kernel
   * window AND the blended stamp. */
  private applyHealStamp(cx: number, cy: number, radius: number, coveragePatch?: Float32Array): void {
    // CHAINED SOLVE: the kernel reads the working window, which carries
    // every earlier chapter's healed pixels; the frozen capture only seeds
    // it (identical content until the first write-back clones it).
    const sourceData = this.workingSource ?? this.sourceWindow!;
    // Perceptual sandwich: the kernel runs its calibrated math on the
    // transfer-encoded source (8-bit bytes feed verbatim — they are already
    // encoded), and this exit leg decodes the patch into the buffer's
    // working-gamut linear domain.
    const patch = healStamp({
      source: sourceData,
      cx: cx * this.sampleScale,
      cy: cy * this.sampleScale,
      radius: radius * this.sampleScale,
      ...(coveragePatch ? { coverage: { data: coveragePatch } } : {}),
    });
    if (patch.size <= 0) return;

    const targetSize = Math.max(1, Math.ceil(radius) * 2);
    const linearPatch = upscalePatchBilinear(
      HealStrokeSession.decodePerceptualPatch(patch.data, patch.size, this.sourceGamut),
      targetSize,
    );
    this.blendPatch(cx - targetSize / 2, cy - targetSize / 2, linearPatch);
    // Feed the chapter's own result back so the NEXT chapter's solve sees
    // these pixels healed (the repeated-crescent fix). Runs strictly after
    // blendPatch, in stroke order — the chapters land and solve in queue
    // order, so the chain is coherent.
    this.writeBackPatch(cx, cy, radius, patch);
  }

  /**
   * The lazily cloned session-private working window. The frozen capture
   * may alias producer/cache-owned memory, so the FIRST write-back clones
   * its buffer once and every later write lands on the private copy; the
   * capture itself stays pristine for the whole gesture.
   */
  private ensureWorkingSource(): RetouchSourceWindow {
    if (!this.workingSource) {
      const frozen = this.sourceWindow!;
      this.workingSource = {
        // Typed-array slice: a same-type deep copy for every storage class
        // (u8 stores and f32 producer encodes alike).
        data: frozen.data.slice() as RetouchSourceWindow['data'],
        width: frozen.width,
        height: frozen.height,
        sourceGamut: frozen.sourceGamut,
      };
    }
    return this.workingSource;
  }

  /**
   * CHAINED SOLVE write-back: composites one solved chapter's RAW kernel
   * patch (source-over) into the session-private working source window, so
   * the next chapter's solve — boundary ring and residual band alike —
   * reads the pixels this chapter already healed instead of the original's
   * untouched high-contrast edges (the repeated-crescent artifact a drag
   * printed along the stroke).
   *
   * The patch is in the window's OWN domain — straight alpha, transfer-
   * encoded 0..255-scale RGB, the kernel's raw output BEFORE the exit
   * decode into working-linear — so this is a pure same-domain composite
   * with no colorimetry involved; the buffer keeps its own decoded copy.
   * Patch alpha is multiplied by the confinement mask (mapped window to
   * canvas through sampleScale) exactly like the buffer composite, so
   * unconfined pixels never enter the chain either. Pixels outside the
   * window bounds are skipped (the kernel only clamps its reads).
   */
  private writeBackPatch(cx: number, cy: number, radius: number, patch: { data: Float32Array; size: number }): void {
    if (patch.size <= 0) return;
    const target = this.ensureWorkingSource();
    const scale = this.sampleScale;
    const half = patch.size / 2;
    const cxS = cx * scale;
    const cyS = cy * scale;
    const mask = this.ensureConfinementMask();
    for (let y = 0; y < patch.size; y++) {
      const wy = Math.round(cyS - half + y);
      if (wy < 0 || wy >= target.height) continue;
      // Window pixel -> canvas pixel for the confinement mask (round-trip
      // through sampleScale; exact at scale 1, sub-pixel-accurate otherwise).
      // Clamped: the capture's rounded dims can drift one pixel from the
      // canvas dims, and an unclamped index would read past the mask.
      const canvasY = Math.min(this.canvasSize.h - 1, Math.max(0, Math.round(wy / scale)));
      for (let x = 0; x < patch.size; x++) {
        const pi = (y * patch.size + x) * 4;
        const pa = patch.data[pi + 3];
        if (pa <= 0) continue;
        const wx = Math.round(cxS - half + x);
        if (wx < 0 || wx >= target.width) continue;
        const effPa = mask
          ? pa * (mask[canvasY * this.canvasSize.w + Math.min(this.canvasSize.w - 1, Math.max(0, Math.round(wx / scale)))] / 255)
          : pa;
        if (effPa <= 0) continue;
        const si = (wy * target.width + wx) * 4;
        // Straight-alpha source-over, the same operator the tile buffer
        // applies: oa = pa + sa*(1-pa); out = (p.rgb*pa + s.rgb*sa*(1-pa))/oa.
        // oa > 0 whenever effPa > 0, so the divide is always safe.
        const sa = target.data[si + 3] / 255;
        const oa = effPa + sa * (1 - effPa);
        const wSrc = (sa * (1 - effPa)) / oa;
        const wPatch = effPa / oa;
        target.data[si] = patch.data[pi] * wPatch + target.data[si] * wSrc;
        target.data[si + 1] = patch.data[pi + 1] * wPatch + target.data[si + 1] * wSrc;
        target.data[si + 2] = patch.data[pi + 2] * wPatch + target.data[si + 2] * wSrc;
        // Window alpha storage is 0..255 for both u8 bytes and f32 encodes.
        target.data[si + 3] = oa * 255;
      }
    }
  }

  /** The gesture's single chapter atlas feed (heal has no Alt op split). */
  private ensureChapterFeed(): HealChapterAtlasFeed {
    if (!this.chapterFeed) {
      const cov = this.coverageConfig!;
      this.chapterFeed = new HealChapterAtlasFeed({
        previewId: cov.previewId,
        seam: cov.seam,
        params: cov.params,
        canvas: this.canvasSize,
        sampleScale: this.sampleScale,
        onChapters: (chapters) => this.onChaptersLanded(chapters),
        onDegraded: (chapters) => {
          // No GPU: the remaining chapters (the landed flight's plus any
          // queued ones) keep the historical parametric-disk behavior.
          this.coverageDegraded = true;
          this.applyDiskFallback(chapters);
          this.refreshAfterDeferredDraw();
        },
      });
    }
    return this.chapterFeed;
  }

  /** Applies one flight's solved chapters in order (the chained solve
   * semantics depend on it), then refreshes the preview once outside the
   * pointer call stack (the deferred-draw seam). */
  private onChaptersLanded(chapters: readonly ChapterCoverage[]): void {
    if (chapters.length === 0) return;
    for (const chapter of chapters) {
      this.applyHealStamp(chapter.center.x, chapter.center.y, chapter.radius, chapter.patch);
    }
    this.refreshAfterDeferredDraw();
  }

  /** The degradation fallback: every handed-back chapter solves over the
   * historical parametric disk (at the chapter's own effective radius)
   * instead of a coverage impression. */
  private applyDiskFallback(chapters: readonly PendingChapter[]): void {
    for (const p of chapters) this.applyHealStamp(p.x, p.y, p.radius, undefined);
  }

  // ─── Tiled shell internals (the folded base) ────────────────────────────────

  /**
   * Bumps the dirty-version counter and repaints the preview from the tile
   * buffer's dirty set — the deferred-draw seam for stamps that land OUTSIDE
   * the begin/move call stack (heal's chapter atlas flights drain
   * asynchronously when a coverage flight lands; without this the deferred
   * pixels would sit in the buffer until the next pointer move).
   */
  private refreshAfterDeferredDraw(): void {
    this.flushPreview();
    this._version++;
  }

  private ensureConfinementMask(): Uint8Array | null {
    if (!this.confinement) return null;
    if (this.confinementMask) return this.confinementMask;
    // Binary pixel-center coverage from the shared even-odd scanline
    // rasterizer. The previous OffscreenCanvas fill was antialiased, so the
    // confinement blend (the mask/255 multiplier in the buffer composite and
    // the chained-solve write-back) softened the selection boundary; coverage
    // is now hard-edged 0/255 — an expected sharpening of the heal stroke's
    // edge. Null (empty rings / non-positive dims) degrades to unmasked
    // blending exactly like the old missing-context path.
    const { w, h } = this.canvasSize;
    const mask = confinementToCoverage(this.confinement.rings, w, h);
    if (!mask) return null;
    this.confinementMask = mask;
    return mask;
  }

  private flushPreview(): void {
    // Single explicit encode: the buffer is working-gamut linear, the preview
    // canvas (and every stroke bitmap produced from it) is an sRGB-tagged
    // 8-bit raster, so the exit must land exactly that encoding — one
    // working→sRGB matrix plus the sRGB transfer curve. Reusing the matrix
    // object across tiles keeps a drag-sized flush allocation-free.
    const matrix = getConversionMatrix(WORKING_GAMUT, PREVIEW_GAMUT);
    if (!matrix) {
      throw new Error(`[RetouchStrokeSession] No conversion matrix ${WORKING_GAMUT}→${PREVIEW_GAMUT}`);
    }
    const encode = encodeTrcForGamut(PREVIEW_GAMUT);
    const m0 = matrix[0], m1 = matrix[1], m2 = matrix[2];
    const m3 = matrix[3], m4 = matrix[4], m5 = matrix[5];
    const m6 = matrix[6], m7 = matrix[7], m8 = matrix[8];
    this.buffer.consumeDirtyTiles(({ tile, tileX, tileY, rect }) => {
      const rw = rect.x1 - rect.x0;
      const rh = rect.y1 - rect.y0;
      if (rw <= 0 || rh <= 0) return;
      // Union this tile's painted rect into the pending flush window (the
      // GPU preview seam consumes it per published payload).
      const wx = tileX + rect.x0;
      const wy = tileY + rect.y0;
      if (this.pendingFlushRect) {
        const p = this.pendingFlushRect;
        const x0 = Math.min(p.x, wx);
        const y0 = Math.min(p.y, wy);
        const x1 = Math.max(p.x + p.w, wx + rw);
        const y1 = Math.max(p.y + p.h, wy + rh);
        this.pendingFlushRect = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
      } else {
        this.pendingFlushRect = { x: wx, y: wy, w: rw, h: rh };
      }
      const img = new ImageData(new Uint8ClampedArray(rw * rh * 4), rw, rh);
      const out = img.data;
      for (let y = 0; y < rh; y++) {
        for (let x = 0; x < rw; x++) {
          const si = ((rect.y0 + y) * TILE_SIZE + (rect.x0 + x)) * 4;
          const di = (y * rw + x) * 4;
          const lr = tile[si], lg = tile[si + 1], lb = tile[si + 2];
          out[di] = encode(clamp01(m0 * lr + m1 * lg + m2 * lb)) * 255;
          out[di + 1] = encode(clamp01(m3 * lr + m4 * lg + m5 * lb)) * 255;
          out[di + 2] = encode(clamp01(m6 * lr + m7 * lg + m8 * lb)) * 255;
          // Alpha is coverage, not light — clamp only, no matrix, no TRC.
          out[di + 3] = clamp01(tile[si + 3]) * 255;
        }
      }
      this.ctx.putImageData(img, tileX + rect.x0, tileY + rect.y0);
    });
  }

  private blendPatch(dx: number, dy: number, patch: FloatPatch): void {
    this.buffer.blendPatchSourceOver(Math.floor(dx), Math.floor(dy), patch, this.ensureConfinementMask());
    const r = patch.size;
    this.dirtyMinX = Math.min(this.dirtyMinX, Math.max(0, dx));
    this.dirtyMinY = Math.min(this.dirtyMinY, Math.max(0, dy));
    this.dirtyMaxX = Math.max(this.dirtyMaxX, Math.min(this.canvasSize.w, dx + r));
    this.dirtyMaxY = Math.max(this.dirtyMaxY, Math.min(this.canvasSize.h, dy + r));
  }

  private outsideConfinement(cx: number, cy: number, radius: number): boolean {
    if (!this.confinement) return false;
    const r = this.confinement.rect;
    if (cx + radius <= r.x || cx - radius >= r.x + r.w) return true;
    if (cy + radius <= r.y || cy - radius >= r.y + r.h) return true;
    return false;
  }

  /**
   * The bake half of pen-up (the folded base's `end` body): reads the
   * accumulated buffer through the preview canvas and produces the bake
   * request. Split from `end` so the chapter feed's settle/dispose brackets
   * it without re-implementing its early-return control flow.
   */
  private async bakeStroke(frame: Frame): Promise<BakeRequest | null> {
    await this.sourceReady;
    this.flushPreview();

    if (this.dirtyMinX > this.dirtyMaxX) return null;

    const sx = Math.max(0, Math.floor(this.dirtyMinX));
    const sy = Math.max(0, Math.floor(this.dirtyMinY));
    const sw = Math.min(this.canvasSize.w, Math.ceil(this.dirtyMaxX)) - sx;
    const sh = Math.min(this.canvasSize.h, Math.ceil(this.dirtyMaxY)) - sy;
    if (sw <= 0 || sh <= 0) return null;
    if (!this.buffer.hasAlphaInRect(sx, sy, sw, sh)) return null;

    const targetInfo = this.findOrCreatePaintLayer(frame);
    if (targetInfo.isNew) {
      // Pre-cropped new-layer commit: tight bitmap plus matching strokeOffset
      // hits PaintBakeHandler's verbatim pre-cropped passthrough so the
      // product rect equals the dirty rect and matches the f16 master 1:1.
      const highDepthSource = this.encodeHighDepthMaster(sx, sy, sw, sh);
      const strokeBitmap = await createImageBitmap(this.canvas, sx, sy, sw, sh);
      return {
        type: 'image',
        strokeBitmap,
        strokeOffset: { x: sx, y: sy },
        targetLayer: targetInfo.layer,
        isNewLayer: true,
        canvasSize: this.canvasSize,
        strokeDirtyRect: { x: sx, y: sy, w: sw, h: sh },
        highDepthSource,
      };
    }

    const strokeBitmap = await createImageBitmap(this.canvas);

    const request: PaintBakeRequest = {
      type: 'image',
      strokeBitmap,
      targetLayer: targetInfo.layer,
      isNewLayer: targetInfo.isNew,
      canvasSize: this.canvasSize,
      strokeDirtyRect: {
        x: Math.floor(this.dirtyMinX),
        y: Math.floor(this.dirtyMinY),
        w: Math.ceil(this.dirtyMaxX) - Math.floor(this.dirtyMinX),
        h: Math.ceil(this.dirtyMaxY) - Math.floor(this.dirtyMinY),
      },
    };

    return request;
  }

  /**
   * Encodes the accumulated straight-alpha linear buffer rect into a
   * working-gamut `rgba16float` master for new-layer commits.
   *
   * The tiled buffer already holds straight LINEAR pixels in the engine
   * working gamut — every producer's exit decode lands them there — so the
   * master is the rect read back verbatim and half-float packed. No gamut
   * matrix hop in either direction: the historical proxy-linear buffer
   * (which needed a proxy→working lift here, and whose preview/master pair
   * could disagree for wide-gamut documents) no longer exists.
   */
  private encodeHighDepthMaster(sx: number, sy: number, sw: number, sh: number): HighDepthSource {
    const linear = this.buffer.readRect(sx, sy, sw, sh);
    return {
      data: linearFloatToFloat16(linear),
      width: sw,
      height: sh,
      dataFormat: 'rgba16float',
    };
  }

  private findOrCreatePaintLayer(frame: Frame): { layer: Layer; isNew: boolean } {
    return findOrCreateRetouchPaintLayer(this.layers, frame, 'heal');
  }
}

function clamp01(x: number): number {
  if (!(x > 0)) return 0;
  return x > 1 ? 1 : x;
}

/**
 * Shared per-pixel exit ledger for transfer-encoded RGBA buffers (any length
 * that is a multiple of 4): `clamp01(v/255) → source TRC decode →
 * source→working matrix`. RGB always arrives in the perceptual 0..255 scale;
 * `alphaScale` converts the incoming alpha to coverage (1 for kernel patches,
 * which emit 0..1 directly; 1/255 for captured u8 source windows). Pure and
 * allocation-light; the heal exit runs this so there is exactly ONE
 * definition of the perceptual→working conversion.
 */
function decodePerceptualRgba(data: Float32Array, sourceGamut: GamutId, alphaScale: number): Float32Array {
  const decode = decodeTrcForGamut(sourceGamut);
  // rec2020 pairs have no f32 registry key (see the MATRIX_REGISTRY note);
  // derive at f64 precision for that one gamut, everything else hits the registry.
  const matrix = getConversionMatrix(sourceGamut, WORKING_GAMUT)
    ?? new Float32Array(deriveMatrix64(sourceGamut, WORKING_GAMUT));
  const out = new Float32Array(data.length);
  for (let i = 0; i < out.length; i += 4) {
    const lr = decode(clamp01(data[i] / 255));
    const lg = decode(clamp01(data[i + 1] / 255));
    const lb = decode(clamp01(data[i + 2] / 255));
    out[i] = matrix[0] * lr + matrix[1] * lg + matrix[2] * lb;
    out[i + 1] = matrix[3] * lr + matrix[4] * lg + matrix[5] * lb;
    out[i + 2] = matrix[6] * lr + matrix[7] * lg + matrix[8] * lb;
    out[i + 3] = clamp01(data[i + 3] * alphaScale);
  }
  return out;
}

/**
 * Bilinearly upscales a sample-space square patch back to canvas-space
 * `targetSize` when `sampleScale < 1`, keeping the stamp centered on `(cx, cy)`
 * at its full brush diameter.
 */
function upscalePatchBilinear(patch: FloatPatch, targetSize: number): FloatPatch {
  const srcSize = patch.size;
  if (srcSize === targetSize || srcSize <= 0 || targetSize <= 0) return patch;
  const src = patch.data;
  const out = new Float32Array(targetSize * targetSize * 4);
  const scale = srcSize / targetSize;
  const maxCoord = srcSize - 1;
  for (let y = 0; y < targetSize; y++) {
    const sy = Math.min(maxCoord, Math.max(0, (y + 0.5) * scale - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(maxCoord, y0 + 1);
    const fy = sy - y0;
    for (let x = 0; x < targetSize; x++) {
      const sx = Math.min(maxCoord, Math.max(0, (x + 0.5) * scale - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(maxCoord, x0 + 1);
      const fx = sx - x0;
      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;
      const i00 = (y0 * srcSize + x0) * 4;
      const i10 = (y0 * srcSize + x1) * 4;
      const i01 = (y1 * srcSize + x0) * 4;
      const i11 = (y1 * srcSize + x1) * 4;
      const di = (y * targetSize + x) * 4;
      out[di] = src[i00] * w00 + src[i10] * w10 + src[i01] * w01 + src[i11] * w11;
      out[di + 1] = src[i00 + 1] * w00 + src[i10 + 1] * w10 + src[i01 + 1] * w01 + src[i11 + 1] * w11;
      out[di + 2] = src[i00 + 2] * w00 + src[i10 + 2] * w10 + src[i01 + 2] * w01 + src[i11 + 2] * w11;
      out[di + 3] = src[i00 + 3] * w00 + src[i10 + 3] * w10 + src[i01 + 3] * w01 + src[i11 + 3] * w11;
    }
  }
  return { data: out, size: targetSize };
}
