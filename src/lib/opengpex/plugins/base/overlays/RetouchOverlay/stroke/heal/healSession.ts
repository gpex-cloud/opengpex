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

import type { Frame, InteractionEvent, LocalPolygon } from '@opengpex/editor/core/types';
import type { LayerService } from '@opengpex/editor/core/layer/types';
import {
  VectorStrokeSampler,
  type StrokeSampleInput,
  type VectorSamplingParams,
} from '@opengpex/editor/core/brush/strokeSampling';
import { ArcLengthFollower } from './follow';
import { BaseTiledStrokeSession, type RetouchSourceWindow } from './baseSession';
import type { CoverageGpuSeam } from '../shared/coverageFeed';
import type { FloatPatch } from './tiledBuffer';
import type { CloneCoverageParams } from '../clone/cloneSession';
import { RETOUCH_HARD_SPACING_RATIO, RETOUCH_SPACING_RATIO, type BakeRequest } from '../types';
import { healStamp } from './healKernel';
import { StrokeRadiusProfile, chapterStepFor } from './strokeRadius';
import {
  HealChapterAtlasFeed,
  type ChapterCoverage,
  type PendingChapter,
} from './chapterAtlas';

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
 * Spot-heal stroke session: harmonic fill + ring-band texture residual
 * transfer. With a coverage producer wired, every stamp solves over its own
 * isolated brush-tip impression (rendered per chapter into an atlas slot —
 * the kernel is a per-chapter solver and must never see a neighbor's
 * coverage inside its window); without one, the parametric disk.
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
export class HealStrokeSession extends BaseTiledStrokeSession {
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

  constructor(
    config: HealSessionConfig,
    compositePromise: Promise<RetouchSourceWindow | ImageData>,
    confinement: LocalPolygon | null = null,
  ) {
    const hard = (config.hardness ?? 75) / 100 >= 0.9;
    const ratio = hard ? RETOUCH_HARD_SPACING_RATIO : RETOUCH_SPACING_RATIO;
    const baseSpacing = Math.max(1, config.brushDiameter * ratio);
    const follower = new ArcLengthFollower(baseSpacing);
    super(
      {
        mode: 'heal',
        canvasSize: config.canvasSize,
        layers: config.layers,
        sampleScale: config.sampleScale,
      },
      compositePromise,
      confinement,
      follower,
    );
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

  /** Pressure is captured before the base runs (its synchronous stampAt
   * queues chapters that carry it); the radius lane is fed first so the
   * profile is current when the chapters queue. */
  override begin(point: { x: number; y: number }, pressure: number): void {
    this.currentPressure = pressure;
    this.feedRadiusLane(point, pressure, 1);
    super.begin(point, pressure);
  }

  override move(point: { x: number; y: number }, pressure: number, e: InteractionEvent): void {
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
      (this.follower as ArcLengthFollower).setSpacing(chapterStepFor(r, this.baseSpacing, this.spacingRatio));
    }
    super.move(point, pressure, e);
  }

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

  /**
   * Pen-up: the base's source gate resolves first (its replay queues any
   * stamps captured before the capture landed), then the chapter feed
   * settles — the final flights land and flush every queued stamp — and
   * only then does the bake read the buffer. The feed's GPU host tears down
   * with the gesture.
   */
  override async end(frame: Frame): Promise<BakeRequest | null> {
    await this.sourceReady;
    if (this.coverageConfig) {
      if (this.coverageConfig.tipsReady) {
        await this.coverageConfig.tipsReady.catch(() => undefined);
      }
      if (this.chapterFeed) {
        await this.chapterFeed.settle();
      }
    }
    const request = await super.end(frame);
    this.chapterFeed?.dispose();
    this.chapterFeed = null;
    return request;
  }

  protected stampAt(cx: number, cy: number, arc?: number): void {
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

  /** Runs one stamp's kernel + composite (split out so a coverage landing
   * can flush queued stamps through the same body). `radius` is the
   * chapter's effective radius: it sizes the kernel window AND the blended
   * stamp. */
  private applyHealStamp(cx: number, cy: number, radius: number, coveragePatch?: Float32Array): void {
    const sourceData = this.sourceWindow!;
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
      BaseTiledStrokeSession.decodePerceptualPatch(patch.data, patch.size, this.sourceGamut),
      targetSize,
    );
    this.blendPatch(cx - targetSize / 2, cy - targetSize / 2, linearPatch);
  }

  // ─── Coverage internals ─────────────────────────────────────────────────────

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
   * pointer call stack (the deferred-draw seam the base provides). */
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
