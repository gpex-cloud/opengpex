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
 * CloneStrokeSession — the GPU clone-stroke gesture state machine (coverage
 * architecture).
 *
 * PURE: zero GPU device access. Every GPU effect goes through the injected
 * {@link CloneGpuSeam} (the engine's generic GPU-session gate, surfaced
 * through `pixels.session` with the 'clone-composite' kind). The session
 * samples the pointer trajectory through the SHARED core stroke session (the
 * same sampler the Brush gestures run), publishes the growing stroke payload
 * to the engine each dispatch, and the engine re-renders the whole-stroke
 * COVERAGE and composites `(src.rgb, min(src.a, cov))` — the frozen source
 * window sampled at the stroke-fixed integer offset — straight into the
 * volatile accumulator. All brush-shape math (tip, spacing, jitter, scatter,
 * flow, taper, airbrush dwell) lives in the brush engine; this session owns
 * only the clone-specific gesture semantics: the aligned source offset, the
 * frozen-source window plan, selection confinement hand-off, the dirty-rect
 * bookkeeping, and the pen-up commit encode.
 *
 * FROZEN-SOURCE contract (unchanged): the source is a composite of the
 * gesture-start layer subset and cannot contain the in-flight stroke, so the
 * window rendered once at gesture start (full canvas when the device budget
 * allows) is pixel-for-pixel what any lazy capture would have returned.
 * Over-budget devices work in a bounded region window re-rendered on demand
 * (still zero readback).
 *
 * SOURCE ALIGNMENT (the zero-drift red line): `srcOffset` is
 * `round(cloneSource − strokeStart)`, frozen ONCE at begin — an integer
 * canvas-space translation the composite applies with pure texel loads. A
 * cloned pixel IS the source pixel; nothing in the chain re-rounds or
 * resamples.
 *
 * PIXEL DOMAIN LEDGER: the accumulator holds STRAIGHT working-gamut linear
 * light (the commit master's domain, `encodeHighDepthMaster` parity). The
 * pen-up readback packs it verbatim into the f16 master and encodes the
 * sRGB stroke bitmap through the SAME single working→sRGB matrix+TRC encode
 * the CPU flush used — one encode point, unchanged `PaintBakeRequest` shape.
 */

import type { DabStrokeData, Frame, InteractionEvent, LocalPolygon, StrokeData, StrokePoint } from '@opengpex/editor/core/types';
import type { LayerService } from '@opengpex/editor/core/layer/types';
import type { HighDepthSource } from '@opengpex/editor/core/engine/sources/HighDepthCache';
import type { GpuConfinementMask } from '@opengpex/editor/core/engine/dispatch/SessionedDispatcher';
import type { CloneSourcePlan, CloneIntRect } from './sourcePlan';
import {
  DabStrokeSampler,
  VectorStrokeSampler,
  buildStrokeData,
  type DabStrokeCoverageParams,
  type StrokeSampleInput,
  type VectorSamplingParams,
} from '@opengpex/editor/core/brush/strokeSampling';
import { buildDabStrokePayload } from '@opengpex/editor/core/brush/strokePayload';
import { builtinTexturePatternName } from '@opengpex/editor/core/brush/texture-assets';
import { getConversionMatrix } from '@opengpex/editor/core/color';
import { WORKING_GAMUT, deriveMatrix64 } from '@opengpex/editor/core/color/gamut';
import { linearFloatToFloat16 } from '@opengpex/editor/core/color/float16';
import { encodeTrcForGamut } from '@opengpex/editor/core/color/trc';
import {
  type BakeRequest,
  type Point2D,
  type PreviewEncoding,
  type PreviewFlush,
  type PreviewFlushRect,
  type StrokeSession,
} from '../types';
import { beginCloneStroke, getCloneOriginFor } from './cloneSource';
import { findOrCreateRetouchPaintLayer } from '../shared/paintLayer';

// The integer canvas-space rectangle (the source window's coverage) moved to
// the planning module where its geometry helpers live; re-exported so the
// session's existing import surface stays unchanged.
export type { CloneIntRect } from './sourcePlan';

/**
 * The whole-stroke coverage payload in its business form: the exact shapes
 * the live brush preview and the coverage consumers carry — the engine maps
 * them through the scene translator's data-level functions.
 */
export type CoverageStrokePayload =
  | { readonly kind: 'stroke'; readonly data: StrokeData; readonly width: number; readonly height: number }
  | { readonly kind: 'dab'; readonly data: DabStrokeData; readonly width: number; readonly height: number };

/** The dab route's coverage margin: max stamp radius (with size jitter) +
 * scatter reach + 2px AA — the same pad formula the Brush gesture's bake box
 * and this session's dirty rect use. */
function dabCoveragePad(params: DabStrokeCoverageParams): number {
  return (params.size * (1 + params.sizeJitter)) / 2 + params.scatter * params.size + 2;
}

/** The coverage route's reach pad in canvas px (every flight's rect grows by
 * it, so a read always contains the full new coverage). Shared with the CPU
 * coverage consumers (blur / sharpen / heal) through the coverage feed.
 *
 * The pad is an INTEGRAL canvas px count: the heal chapter atlas packs slot
 * rects as kernel span + pad×2 and those slots are `CoverageIntRect`s (integer
 * rects by contract — a fractional pad once fractionated the pack cursor, the
 * flight read rect, and the patch walk's array indices, landing NaN patches in
 * the solver). The exact dab reach is ceiled up: a pad is a safety margin, so
 * the at-most-1px overshoot only widens read rects and dirty rects, which
 * floor/ceil their margins anyway and lose nothing. */
export function coverageStrokePad(params: CloneCoverageParams): number {
  return params.kind === 'dab'
    ? Math.ceil(dabCoveragePad(params.params))
    : Math.ceil((params.params.size) / 2) + 2;
}

/**
 * The whole-stroke coverage payload builder — the single coverage entry the
 * GPU dispatches and the CPU consumers' `'coverage-source'` publishes alike,
 * so the same params + point stream always produce byte-identical payloads.
 * BOTH routes delegate to the ONE shared core producers
 * (`core/brush/strokePayload` / `strokeSampling`): this wrapper only adapts
 * the coverage params' texture/noise lanes (already resolved to registry ids
 * by the definition-driven derivation) into the producer's name-domain dials
 * — an exact `builtinTextureAssetId` round trip — and carries the route
 * selection.
 *
 * The input-RESPONSE lanes (transfer / colour dynamics) are structurally
 * ABSENT from `DabStrokeCoverageParams`, so the producer's optional response
 * fields stay unarmed on every coverage payload: coverage consumers read the
 * alpha channel only, and the asymmetry against the Brush tool is the
 * documented policy (the parity matrix asserts it per definition).
 *
 * VECTOR ROUTE TAPER MODE: the shared Brush-commit contract, verbatim — the
 * arc-fraction clamp (`taperZones` caps every zone at 40% of the current
 * total arc, and the half-arc ceiling keeps short strokes' mid-sections at
 * full width). There is deliberately NO per-consumer shape override: a
 * never-arc-clamped requested-zone variant once produced stroke-length-
 * dependent geometry — any stroke shorter than twice the requested zone had
 * its head+tail ramps overlap and its middle pinched into a filament. The
 * cost of the shared clamp lands on the mask-painting consumers (blur /
 * sharpen): a stretching zone RESHAPES already-rendered texels (an entry-
 * ramp texel's weight decreases as the zone grows past it), so a per-flight
 * local-max accumulation would ratchet an early, less-tapered state in
 * permanently. Those consumers heal that at their accumulation layer — every
 * coverage flight reads the WHOLE-STROKE bbox and its add-channel landing is
 * re-composited `max(pre-stroke state, full-stroke coverage)` instead of
 * local-max (see `MaskedFilterSession`), which converges the mask to exactly
 * the Brush-shaped current coverage mid-stroke (preview == pen-up) without
 * ever dropping weights painted by earlier strokes. The clone composite is
 * unaffected either way (each dispatch REPLACES its accumulator with the
 * whole current coverage).
 */
export function buildCoverageStrokePayload(
  params: CloneCoverageParams,
  points: readonly StrokePoint[],
  canvas: { w: number; h: number },
): CoverageStrokePayload | null {
  const box = { x: 0, y: 0, w: canvas.w, h: canvas.h };
  if (params.kind === 'dab') {
    const p = params.params;
    // The shared producer assembles the payload; the coverage params' recipe
    // maps onto its dial domain verbatim. The texture/noise lanes arrive as
    // resolved objects (the definition-driven derivation's output shape) and
    // travel as the producer's name-domain dials — the id↔name helpers are
    // exact inverses, so the producer re-resolves the identical registry id.
    const data = buildDabStrokePayload(
      {
        color: p.color,
        size: p.size,
        spacing: p.spacing,
        tipAssetId: p.tipAssetId,
        tipHardness: p.tipHardness,
        tipAntiAliased: p.tipAntiAliased,
        flow: p.flow,
        wetEdges: p.wetEdges,
        textureDepth: p.texture?.depth ?? 0,
        textureScale: p.texture?.scale ?? 100,
        texturePattern: p.texture ? builtinTexturePatternName(p.texture.assetId) : 'canvas_weave',
        noise: p.noise?.amount ?? 0,
        roundness: p.roundness,
        angleDeg: p.angleDeg,
        followDirection: p.followDirection,
        sizeJitter: p.sizeJitter,
        angleJitterDeg: p.angleJitterDeg,
        scatter: p.scatter,
        seed: p.seed,
      },
      points,
      canvas,
    );
    return { kind: 'dab', data, width: box.w, height: box.h };
  }
  const p = params.params;
  const data: StrokeData = buildStrokeData(p, [...points], box, undefined);
  return { kind: 'stroke', data, width: box.w, height: box.h };
}

/**
 * One landed source window: the retained texture now lives on the engine
 * side (hosted under the opaque `sourceId` until the gesture adopts it),
 * and this binding only records WHERE it covers (canvas space) plus that
 * id transit for `attach`. The session never sees a GPUTexture —
 * re-render landing routes through the engine, which recycles the previous
 * window; an orphaned landing (gesture already gone) is released by the
 * engine too.
 */
export interface CloneSourceBinding {
  /** The opaque id minted by `pixels.render.renderOffscreen`. */
  readonly sourceId: string;
  readonly region: CloneIntRect;
  readonly width: number;
  readonly height: number;
}

/**
 * The coverage stroke's frozen sampling parameters: the definition-driven
 * payload params the shared session builders produced (the retouch panel's
 * Diameter/Hardness already applied), tagged with the engine route the
 * definition resolved to.
 */
export type CloneCoverageParams =
  | { readonly kind: 'vector'; readonly params: VectorSamplingParams }
  | { readonly kind: 'dab'; readonly params: DabStrokeCoverageParams };

/**
 * One dispatch payload (structurally the engine's 'clone-composite' batch —
 * the session stays GPU-object-free and engine-import-free; the facade
 * checks assignability). `coverage` re-sends the WHOLE stroke payload so
 * far (the sampler is deterministic — the pixels are a pure function of it);
 * `dirtyRect` is the canvas-space composite domain; `srcOffset` is the
 * stroke-fixed integer source offset.
 */
export interface CloneDispatch {
  readonly coverage?: CloneDispatchCoverage;
  readonly dirtyRect?: CloneIntRect;
  readonly srcOffset: Point2D;
}

/** The coverage payload variants: the business stroke payload types verbatim
 * (the exact shapes the live brush preview carries — the engine maps them
 * through the scene translator's data-level functions). */
export type CloneDispatchCoverage =
  | { readonly kind: 'stroke'; readonly data: StrokeData; readonly width: number; readonly height: number }
  | { readonly kind: 'dab'; readonly data: DabStrokeData; readonly width: number; readonly height: number };

/**
 * The engine seam this session drives (the volatile-discipline public exit —
 * the session is GPU-object-free end to end: it only transits opaque string
 * ids and plain payloads into the seam).
 */
export interface CloneGpuSeam {
  /**
   * Freeze: renders the frozen source window covering `rect` (canvas space) and
   * returns the retained-texture binding, or null when the GPU is
   * unavailable (the session degrades to a no-draw stroke, matching the
   * retired CPU capture's failure posture). Never throws on device loss.
   */
  freeze(rect: CloneIntRect): Promise<CloneSourceBinding | null>;
  /** Creates the GPU accumulation host under the gesture's preview id. The
   * setup mirrors the facade's 'clone-composite' member (kind included — the seam
   * forwards verbatim). The confinement arrives PRE-RASTERIZED (alpha
   * coverage bytes, canvas space) — the engine uploads them, it never
   * rasterizes. */
  begin(previewId: string, setup: {
    readonly kind: 'clone-composite';
    width: number;
    height: number;
    confinementMask?: GpuConfinementMask;
  }): void;
  /** Adopts a landed binding as the current source window. */
  attach(previewId: string, binding: CloneSourceBinding): void;
  /** Appends one dispatch in stroke order (the engine encodes the passes). */
  append(previewId: string, dispatch: CloneDispatch): void;
  /** Pen-up readback of the accumulated straight-linear pixels. */
  read(previewId: string, rect: CloneIntRect): Promise<{ data: Float32Array; width: number; height: number } | null>;
  /**
   * Tears the gesture's GPU resources down (accumulators + coverage machine
   * + adopted source window + registry entry). Idempotent — the
   * cancel/failure/zero-stroke paths call it; the commit path leaves the
   * teardown to the render bridge's handover (which lands on the same
   * idempotent engine end).
   */
  end(previewId: string): void;
  /**
   * Releases a landed binding's hosted texture WITHOUT adopting it — the
   * defensive path for a landing the session can no longer use (superseded).
   * Idempotent.
   */
  releaseSource(sourceId: string): void;
}

export interface CloneSessionConfig {
  /** The frozen coverage-stroke params (definition-driven + panel overrides). */
  readonly coverage: CloneCoverageParams;
  readonly cloneSource: Point2D;
  readonly cloneFrameId?: string;
  readonly canvasSize: { w: number; h: number };
  readonly layers: LayerService;
  /** The gesture's namespaced preview id (the GPU accumulator's key). */
  readonly previewId: string;
  readonly seam: CloneGpuSeam;
  /** The pure frozen-source plan (mode + region cap) resolved from the GPU
   * diagnostics at construction. */
  readonly sourcePlan: CloneSourcePlan;
  readonly confinement: LocalPolygon | null;
  /**
   * The confinement polygon PRE-RASTERIZED to canvas-space alpha coverage
   * bytes (the factory's even-odd fill). Rides the seam into the engine's
   * setup so the composite can clamp the patch per-pixel; omitted = no
   * selection clamp.
   */
  readonly confinementMask?: GpuConfinementMask;
  /**
   * The gesture-start pointer identity (pen vs mouse/touch drives the
   * pressure tracker); per-move samples carry the live event's own identity.
   */
  readonly gesture: { readonly pointerType: string };
  /**
   * Best-effort tip-asset decode promise (bitmap-tip dab strokes only): the
   * pen-up path awaits it before the final coverage dispatch, so a decode
   * still in flight can never produce an empty committed stroke. Absent for
   * analytic/vector strokes (nothing to await).
   */
  readonly tipsReady?: Promise<void>;
}

/** Reuse margin grown around a region window so neighboring dispatches hit it. */
const REGION_MARGIN = 64;

/** The GPU preview's color identity: the accumulator holds working-gamut
 * linear light directly, so the node's gamut→working conversion is identity. */
const GPU_PREVIEW_ENCODING: PreviewEncoding = { trc: 'linear', gamut: WORKING_GAMUT };

/**
 * Aligned clone-stroke session over a GPU-frozen source. Each pointer sample
 * advances the shared stroke sampler; every dispatch publishes the whole
 * stroke payload so far and the engine regenerates the volatile content from
 * it. The frozen window is resident before the first dispatch draws, and a
 * re-render (over-budget region mode) briefly delays dispatches, replaying
 * the LATEST state when it lands (the coverage is a pure function of the
 * payload, so only the newest state ever needs to land).
 */
export class CloneStrokeSession implements StrokeSession {
  private readonly config: CloneSessionConfig;
  private readonly sampler: VectorStrokeSampler | DabStrokeSampler;
  private readonly dabParams: DabStrokeCoverageParams | null;
  private readonly vectorParams: VectorSamplingParams | null;
  private strokeStart: Point2D | null = null;
  /**
   * Stroke-fixed INTEGER source offset: `round(cloneSource − strokeStart)`,
   * frozen once at `begin`. The composite samples the frozen source at
   * `px + srcOffset` — both terms integers, so the translation is exact and
   * the nearest-neighbor source index can never drift against the
   * destination lattice.
   */
  private srcOffset: Point2D = { x: 0, y: 0 };
  private _version = 0;

  /** The current source window's canvas-space coverage (null until landed). */
  private binding: CloneSourceBinding | null = null;
  /** The in-flight source render (one at a time; the landing dispatches). */
  private sourceInFlight: Promise<void> | null = null;
  /** A dispatch is owed once a landing lands (the stroke advanced meanwhile). */
  private dispatchOwed = false;
  /** A render already came back null (no GPU) — degraded no-draw posture. */
  private degraded = false;
  /** The newest sample input (the pen-up settle reuses its clock/identity). */
  private lastInput: StrokeSampleInput | null = null;

  private dirtyMinX = Infinity;
  private dirtyMinY = Infinity;
  private dirtyMaxX = -Infinity;
  private dirtyMaxY = -Infinity;
  /** Union dirty rect of the flushes not yet consumed by the preview seam. */
  private pendingFlushRect: PreviewFlushRect | null = null;

  readonly previewId: string;
  readonly previewEncoding: PreviewEncoding = GPU_PREVIEW_ENCODING;

  constructor(config: CloneSessionConfig) {
    this.config = config;
    this.previewId = config.previewId;
    this.dabParams = config.coverage.kind === 'dab' ? config.coverage.params : null;
    this.vectorParams = config.coverage.kind === 'vector' ? config.coverage.params : null;
    this.sampler = config.coverage.kind === 'dab'
      ? new DabStrokeSampler({
        stabilizer: config.coverage.params.stabilizer,
        pressureOpacity: config.coverage.params.pressureOpacity,
        airbrushDwell: config.coverage.params.airbrushDwell,
      })
      : new VectorStrokeSampler(config.coverage.params);
    this.config.seam.begin(config.previewId, {
      kind: 'clone-composite',
      width: config.canvasSize.w,
      height: config.canvasSize.h,
      ...(config.confinementMask ? { confinementMask: config.confinementMask } : {}),
    });
  }

  /** Dirty-version counter (the GPU preview payload's dedup version). */
  get version(): number {
    return this._version;
  }

  /**
   * Consume the preview-flush dirty window (the union rect of every dispatch
   * since the last call). The GPU payload carries it for parity with the
   * canvas variant's wire shape; the engine host needs no upload.
   */
  consumePreviewFlush(): PreviewFlush {
    const rect = this.pendingFlushRect;
    this.pendingFlushRect = null;
    return { version: this._version, rect };
  }

  begin(point: Point2D, pressure: number): void {
    const frameId = this.config.cloneFrameId ?? '';
    beginCloneStroke(frameId, point);
    this.strokeStart = getCloneOriginFor(frameId) ?? { x: point.x, y: point.y };
    // Freeze the integer source offset for the whole stroke.
    this.srcOffset = {
      x: Math.round(this.config.cloneSource.x - this.strokeStart.x),
      y: Math.round(this.config.cloneSource.y - this.strokeStart.y),
    };
    const input: StrokeSampleInput = {
      x: point.x,
      y: point.y,
      rawPressure: pressure,
      pointerType: this.config.gesture.pointerType,
      cameraK: 1,
      nowMs: performance.now(),
    };
    this.lastInput = input;
    this.sampler.begin(input);
    // The origin paints DIRECTLY (the first coverage dispatch covers it).
    this.requestDispatch();
  }

  move(point: Point2D, pressure: number, e: InteractionEvent): void {
    const input: StrokeSampleInput = {
      x: point.x,
      y: point.y,
      rawPressure: pressure,
      pointerType: e.pointer.pointerType,
      cameraK: e.activeFrame.camera.k,
      nowMs: performance.now(),
    };
    this.lastInput = input;
    this.sampler.advance(input);
    this.requestDispatch();
  }

  /**
   * Pen-up: settle the sampler (rope semantics), await any in-flight source
   * render, run the FINAL coverage dispatch (so the accumulator carries the
   * settled stroke), then ONE readback over the stroke's dirty rect and the
   * unchanged dual-track commit (sRGB stroke bitmap + f16 working-linear
   * master). Null when nothing painted or the GPU session is gone.
   */
  async end(frame: Frame): Promise<BakeRequest | null> {
    if (this.lastInput) {
      this.sampler.settleEnd(this.lastInput);
    }
    // Bitmap-tip dab strokes: a decode still in flight would make the final
    // coverage dispatch paint nothing (the renderer skips un-decoded tips).
    // Await the best-effort prewarm before committing.
    if (this.config.tipsReady) {
      await this.config.tipsReady;
    }
    if (this.sourceInFlight) {
      await this.sourceInFlight;
    } else {
      // No flight pending: the final dispatch runs now (a landing would have
      // dispatched the owed state, but the settled stroke is NEWER).
      this.dispatchCoverage();
    }
    if (this.dirtyMinX > this.dirtyMaxX) return null;

    const sx = Math.max(0, Math.floor(this.dirtyMinX));
    const sy = Math.max(0, Math.floor(this.dirtyMinY));
    const sw = Math.min(this.config.canvasSize.w, Math.ceil(this.dirtyMaxX)) - sx;
    const sh = Math.min(this.config.canvasSize.h, Math.ceil(this.dirtyMaxY)) - sy;
    if (sw <= 0 || sh <= 0) return null;

    const read = await this.config.seam.read(this.previewId, { x: sx, y: sy, w: sw, h: sh });
    if (!read) return null;

    const targetInfo = findOrCreateRetouchPaintLayer(this.config.layers, frame, 'clone');
    // ① sRGB stroke bitmap — the SAME single working→sRGB encode the CPU
    // flush used (one matrix + one TRC), ② f16 working-linear master — the
    // readback packed verbatim (encodeHighDepthMaster's exact domain).
    if (targetInfo.isNew) {
      // Pre-cropped new-layer commit: tight bitmap plus matching strokeOffset
      // hits PaintBakeHandler's verbatim pre-cropped passthrough (the canvas
      // is exactly the dirty rect, like the CPU path's dirty-rect bitmap).
      const tight = this.encodeSrgbCanvas(read.data, read.width, read.height, 0, 0, read.width, read.height);
      const strokeBitmap = await createImageBitmap(tight);
      return {
        type: 'image',
        strokeBitmap,
        strokeOffset: { x: sx, y: sy },
        targetLayer: targetInfo.layer,
        isNewLayer: true,
        canvasSize: this.config.canvasSize,
        strokeDirtyRect: { x: sx, y: sy, w: sw, h: sh },
        highDepthSource: this.encodeHighDepthMaster(read.data, read.width, read.height),
      };
    }

    // Overwrite commit: a FULL-canvas bitmap (the reused layer's composite
    // draw spans the document), pixels only in the dirty rect.
    const full = this.encodeSrgbCanvas(
      read.data, read.width, read.height,
      sx, sy,
      this.config.canvasSize.w, this.config.canvasSize.h,
    );
    const strokeBitmap = await createImageBitmap(full);
    return {
      type: 'image',
      strokeBitmap,
      targetLayer: targetInfo.layer,
      isNewLayer: targetInfo.isNew,
      canvasSize: this.config.canvasSize,
      strokeDirtyRect: {
        x: Math.floor(this.dirtyMinX),
        y: Math.floor(this.dirtyMinY),
        w: Math.ceil(this.dirtyMaxX) - Math.floor(this.dirtyMinX),
        h: Math.ceil(this.dirtyMaxY) - Math.floor(this.dirtyMinY),
      },
    };
  }

  // ── gesture state machine ──────────────────────────────────────────────────

  /**
   * Requests one coverage dispatch. When the frozen window covers the
   * dispatch's source reach the dispatch goes out immediately; otherwise the
   * request is parked and one demand render covers the whole stroke, with
   * the landing dispatching the LATEST state (intermediate states are
   * obsolete the moment a newer sample lands — the coverage is a pure
   * function of the payload).
   */
  private requestDispatch(): void {
    if (this.degraded) return;
    const dirty = this.strokeDirtyRect();
    if (!dirty) return;
    if (this.binding && this.covers(this.sourceReachOf(dirty))) {
      this.dispatchCoverage();
      return;
    }
    this.dispatchOwed = true;
    this.startSourceRender(this.sourceReachOf(dirty));
  }

  /**
   * Encodes one dispatch onto the GPU + advances the dirty/version state.
   * The dispatch carries the WHOLE stroke payload (a pure function of the
   * frozen stream), so the engine's regeneration is idempotent and always
   * current.
   */
  private dispatchCoverage(): void {
    if (this.degraded) return;
    const dirty = this.strokeDirtyRect();
    if (!dirty) return;
    const coverage = this.buildCoveragePayload();
    if (!coverage) return;
    this.config.seam.append(this.previewId, {
      coverage,
      dirtyRect: dirty,
      srcOffset: this.srcOffset,
    });
    this.trackDirty(dirty);
    this.dispatchOwed = false;
  }

  /** The dispatch's SOURCE-side reach: the dirty rect translated by the
   * stroke-fixed integer offset (the composite reads exactly this region). */
  private sourceReachOf(dirty: CloneIntRect): CloneIntRect {
    return {
      x: dirty.x + this.srcOffset.x,
      y: dirty.y + this.srcOffset.y,
      w: dirty.w,
      h: dirty.h,
    };
  }

  /**
   * The stroke's canvas-space dirty rect so far: the trajectory bbox grown by
   * the route's coverage reach, clamped to the canvas. Null before the first
   * sample. (Generous margins are harmless: the composite writes alpha 0
   * where the coverage is 0.)
   */
  private strokeDirtyRect(): CloneIntRect | null {
    const points = this.sampler.points;
    if (points.length === 0) return null;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const p of points) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
    const pad = this.dabParams
      ? coverageStrokePad({ kind: 'dab', params: this.dabParams })
      : Math.ceil((this.vectorParams?.size ?? 0) / 2) + 2;
    const x = Math.max(0, Math.floor(minX - pad));
    const y = Math.max(0, Math.floor(minY - pad));
    const w = Math.min(this.config.canvasSize.w, Math.ceil(maxX + pad)) - x;
    const h = Math.min(this.config.canvasSize.h, Math.ceil(maxY + pad)) - y;
    if (w <= 0 || h <= 0) return null;
    return { x, y, w, h };
  }

  /** The whole-stroke coverage payload in its business form (the shared
   * builder every coverage consumer runs — byte-identical payloads from the
   * same params + point stream). The frozen config params ARE the sampler's
   * params (the dab/vector fields are their projections), so the payload
   * builder takes them directly. */
  private buildCoveragePayload(): CloneDispatchCoverage | null {
    return buildCoverageStrokePayload(this.config.coverage, this.sampler.points, this.config.canvasSize);
  }

  private trackDirty(rect: CloneIntRect): void {
    this.dirtyMinX = Math.min(this.dirtyMinX, rect.x);
    this.dirtyMinY = Math.min(this.dirtyMinY, rect.y);
    this.dirtyMaxX = Math.max(this.dirtyMaxX, rect.x + rect.w);
    this.dirtyMaxY = Math.max(this.dirtyMaxY, rect.y + rect.h);
    const union: PreviewFlushRect = {
      x: Math.max(0, Math.floor(this.dirtyMinX)),
      y: Math.max(0, Math.floor(this.dirtyMinY)),
      w: Math.max(0, Math.min(this.config.canvasSize.w, Math.ceil(this.dirtyMaxX)) - Math.max(0, Math.floor(this.dirtyMinX))),
      h: Math.max(0, Math.min(this.config.canvasSize.h, Math.ceil(this.dirtyMaxY)) - Math.max(0, Math.floor(this.dirtyMinY))),
    };
    this.pendingFlushRect = this.pendingFlushRect
      ? unionRect(this.pendingFlushRect, union)
      : union;
    this._version++;
  }

  private covers(rect: CloneIntRect): boolean {
    const b = this.binding;
    if (!b) return false;
    return rect.x >= b.region.x
      && rect.y >= b.region.y
      && rect.x + rect.w <= b.region.x + b.region.w
      && rect.y + rect.h <= b.region.y + b.region.h;
  }

  /**
   * Launches the frozen-source render for the dispatch's source reach. Fast
   * plan (whole canvas fits the device budget): exactly ONE full-canvas
   * render at gesture start, after which every dispatch is always covered.
   * Bounded plan: a demand window grown around the reach, capped to the
   * plan's region side. One render in flight at a time; while it runs the
   * sampler keeps advancing and only the dispatch parks.
   */
  private startSourceRender(reach: CloneIntRect): void {
    if (this.sourceInFlight) return;
    const plan = this.config.sourcePlan;
    const target = plan.mode === 'full'
      ? { x: 0, y: 0, w: this.config.canvasSize.w, h: this.config.canvasSize.h }
      : growRegionRect([reach], this.config.canvasSize, REGION_MARGIN, plan.maxRegionSide);
    const flight = this.config.seam.freeze(target).then((binding) => {
      if (this.sourceInFlight !== flight) {
        // Session superseded: this landing can never be attached, so its
        // hosted texture must go back now (unreachable today — one flight at
        // a time per session — but the release keeps the invariant local).
        if (binding) this.config.seam.releaseSource(binding.sourceId);
        return;
      }
      this.sourceInFlight = null;
      if (!binding) {
        // No GPU: degrade once — the stroke draws nothing, matching the
        // retired CPU capture's failure posture (no new crash surface).
        this.degraded = true;
        return;
      }
      this.binding = binding;
      this.config.seam.attach(this.previewId, binding);
      // Dispatch the LATEST state (intermediate parked states are obsolete —
      // the coverage is a pure function of the whole payload).
      if (this.dispatchOwed) this.dispatchCoverage();
    }).catch((err) => {
      if (this.sourceInFlight !== flight) return;
      this.sourceInFlight = null;
      this.degraded = true;
      console.warn('[CloneStrokeSession] source render failed:', err);
    });
    this.sourceInFlight = flight;
  }

  // ── commit encode (the single explicit exit) ──────────────────────────────

  /**
   * Encodes straight working-linear pixels into an sRGB-tagged canvas at the
   * requested offset — the flushPreview encode verbatim: one
   * working→sRGB matrix plus the sRGB transfer curve; alpha is coverage
   * (clamp only, no matrix, no TRC). `canvasW/canvasH` size the canvas
   * (tight dirty crop for a new layer, full document for an overwrite).
   */
  private encodeSrgbCanvas(
    linear: Float32Array,
    width: number,
    height: number,
    offsetX: number,
    offsetY: number,
    canvasW: number,
    canvasH: number,
  ): OffscreenCanvas {
    const matrix = getConversionMatrix(WORKING_GAMUT, 'srgb')
      ?? new Float32Array(deriveMatrix64(WORKING_GAMUT, 'srgb'));
    if (!matrix) {
      throw new Error(`[CloneStrokeSession] No conversion matrix ${WORKING_GAMUT}→srgb`);
    }
    const encode = encodeTrcForGamut('srgb');
    const canvas = new OffscreenCanvas(canvasW, canvasH);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('[CloneStrokeSession] Failed to get 2D context');
    const img = ctx.createImageData(width, height);
    const out = img.data;
    const m0 = matrix[0], m1 = matrix[1], m2 = matrix[2];
    const m3 = matrix[3], m4 = matrix[4], m5 = matrix[5];
    const m6 = matrix[6], m7 = matrix[7], m8 = matrix[8];
    for (let i = 0, j = 0; i < linear.length; i += 4, j += 4) {
      const lr = linear[i], lg = linear[i + 1], lb = linear[i + 2];
      out[j] = encode(clamp01(m0 * lr + m1 * lg + m2 * lb)) * 255;
      out[j + 1] = encode(clamp01(m3 * lr + m4 * lg + m5 * lb)) * 255;
      out[j + 2] = encode(clamp01(m6 * lr + m7 * lg + m8 * lb)) * 255;
      out[j + 3] = clamp01(linear[i + 3]) * 255;
    }
    ctx.putImageData(img, offsetX, offsetY);
    return canvas;
  }

  /**
   * Packs the readback verbatim into the working-gamut rgba16float master —
   * the accumulator IS working-gamut straight linear, so there is no matrix
   * hop in either direction (the CPU master's exact domain).
   */
  private encodeHighDepthMaster(linear: Float32Array, width: number, height: number): HighDepthSource {
    return {
      data: linearFloatToFloat16(linear),
      width,
      height,
      dataFormat: 'rgba16float',
    };
  }
}

function clamp01(x: number): number {
  if (!(x > 0)) return 0;
  return x > 1 ? 1 : x;
}

function unionRect(a: PreviewFlushRect, b: PreviewFlushRect): PreviewFlushRect {
  const x0 = Math.min(a.x, b.x);
  const y0 = Math.min(a.y, b.y);
  const x1 = Math.max(a.x + a.w, b.x + b.w);
  const y1 = Math.max(a.y + a.h, b.y + b.h);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** Grows a union of rects by `margin`, clamps to the canvas, and caps each
 * axis at `maxSide` (re-centered on the union) — the bounded source plan's
 * demand window. Pure. */
function growRegionRect(
  rects: readonly CloneIntRect[],
  canvas: { w: number; h: number },
  margin: number,
  maxSide: number,
): CloneIntRect {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const r of rects) {
    x0 = Math.min(x0, r.x);
    y0 = Math.min(y0, r.y);
    x1 = Math.max(x1, r.x + r.w);
    y1 = Math.max(y1, r.y + r.h);
  }
  if (x0 === Infinity) return { x: 0, y: 0, w: 0, h: 0 };
  const grow = (lo: number, hi: number, limit: number): [number, number] => {
    const l = Math.max(0, Math.floor(lo - margin));
    const hRaw = Math.min(limit, Math.ceil(hi + margin));
    let w = Math.max(0, hRaw - l);
    if (w > maxSide) {
      const center = l + w / 2;
      const nl = Math.max(0, Math.min(limit - maxSide, Math.round(center - maxSide / 2)));
      w = Math.min(maxSide, limit - nl);
      return [nl, w];
    }
    return [l, w];
  };
  const [x, w] = grow(x0, x1, canvas.w);
  const [y, h] = grow(y0, y1, canvas.h);
  return { x, y, w, h };
}
