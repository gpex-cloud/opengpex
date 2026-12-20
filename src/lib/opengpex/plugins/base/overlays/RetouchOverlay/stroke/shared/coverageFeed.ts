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
 * coverageFeed.ts — the shared CPU-side driver that lets a CPU weight-field
 * retouch tool CONSUME the brush engine's stroke coverage.
 *
 * The retouch tools whose effect math runs on the CPU (the filter-mask
 * painting of blur/sharpen, and heal) cannot sample a GPU texture inline.
 * This module is the bridge, built on the Batch 2 architecture: the stroke is
 * sampled through the SHARED core stroke session (the same samplers the
 * Brush gesture and the clone GPU path run), the growing business payload is
 * published to a `'coverage-source'` GPU session (the engine re-renders the
 * whole-stroke COVERAGE — its straight-alpha texture's `.a` channel is the
 * exact stroke coverage), and this class reads that alpha back ROI-BOUNDED:
 *
 * FLIGHT DISCIPLINE (the re-composite contract): at most ONE readback in
 * flight; while one is outstanding further samples coalesce and a single
 * follow-up flight covers them. EVERY flight reads the WHOLE-STROKE bbox
 * grown by the route's coverage pad — not an increment over the new samples.
 * This is what makes the consumer's live preview identical to its pen-up
 * state: the coverage is a pure function of the whole payload (the engine
 * re-renders the full stroke on every submit anyway), and under the shared
 * arc-fraction taper clamp a stretching zone re-shapes already-rendered
 * texels, so only a whole-stroke read lets a consumer REWRITE its own
 * earlier contribution instead of ratcheting an early flight's stale weights
 * in forever. The cost is readback volume proportional to the stroke bbox
 * per flight (rgba16float); the phase-2 incremental-solidification item
 * covers shrinking it back. `settle()` runs the pen-up flight so the emitted
 * state covers every sampled point regardless of coalescing.
 *
 * LANDING SHAPE: every landing carries the read region's FULL weights plus
 * the per-flight DELTA against this feed's applied bookkeeping (clamped at
 * zero — a deterministic re-render makes unchanged texels byte-identical, so
 * unchanged deltas are exactly zero). Consumers pick the projection their
 * op needs: a mask painter composites the ABSOLUTE whole-stroke weights at
 * `max(its pre-stroke baseline, weights)` — the stroke's own contribution is
 * fully overwritten each flight while other strokes' committed weights stay
 * floored — a destination-out eraser replays the deltas (each flight
 * de-weights only what the stroke has not already erased), and patch
 * consumers use the full weights. All consume the SAME stream.
 *
 * PURE SEAM: the feed is GPU-object-free end to end (the overlay layering
 * guard) — it transits opaque string ids and plain payloads through the
 * injected {@link CoverageGpuSeam} only.
 *
 * @module plugins/base/overlays/RetouchOverlay/stroke/shared/coverageFeed
 */

import type { InteractionEvent } from '@opengpex/editor/core/types';
import {
  DabStrokeSampler,
  VectorStrokeSampler,
  type DabStrokeCoverageParams,
  type StrokeSampleInput,
} from '@opengpex/editor/core/brush/strokeSampling';
import {
  buildCoverageStrokePayload,
  coverageStrokePad,
  type CloneCoverageParams,
  type CoverageStrokePayload,
} from '../clone/cloneSession';

// The whole-stroke coverage payload builder and the route's reach pad are
// SHARED with the clone GPU session. The payload ASSEMBLY itself is the single
// core producer (`core/brush/strokePayload` — the same function the Brush
// gesture's preview runs); the builder lives in the clone session module where
// the coverage contract is anchored and only adapts the coverage params onto
// the producer's dial domain. Re-exported so the CPU consumers' import surface
// stays on the feed.
export { buildCoverageStrokePayload, coverageStrokePad };
export type { CoverageStrokePayload };

/** Integer canvas-space rectangle (a flight's read region). */
export interface CoverageIntRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** One ATLAS slot submission: an isolated coverage payload rendered into a
 * caller-chosen rect of the session texture. The payload's geometry must
 * already be expressed in atlas coordinates (its `box` origin places it
 * inside `rect`) — the engine renders it like any coverage payload, only
 * zero-filling the rect first and drawing with a load pass so sibling slots
 * survive. */
export interface CoverageSlotPayload {
  /** Atlas-space rect the slot occupies (clamped by the engine). */
  readonly rect: CoverageIntRect;
  /** The isolated payload (per-stamp impression for the heal chapters). */
  readonly coverage: CoverageStrokePayload;
}

/** One submit batch: either a whole-stroke coverage re-render (`coverage`,
 * the blur/sharpen/clone supply) or a flight of isolated atlas slots
 * (`slots`, the heal chapter supply) — never both in one batch. */
export type CoverageSubmitBatch = {
  readonly coverage?: CoverageStrokePayload;
  readonly slots?: readonly CoverageSlotPayload[];
};

/**
 * The engine seam a coverage feed drives (the volatile-discipline public
 * exit — plain payloads and opaque ids only, never a GPU object).
 */
export interface CoverageGpuSeam {
  /** Creates the GPU coverage host under the gesture's preview id. */
  begin(previewId: string, setup: {
    readonly kind: 'coverage-source';
    readonly width: number;
    readonly height: number;
  }): void;
  /** Publishes a coverage batch (whole-stroke re-render or atlas slots). */
  submit(previewId: string, batch: CoverageSubmitBatch): void;
  /** ROI-bounded readback of the coverage texture's straight linear texels. */
  read(previewId: string, rect: CoverageIntRect): Promise<{
    readonly data: Float32Array;
    readonly width: number;
    readonly height: number;
  } | null>;
  /** Tears the gesture's GPU coverage host down. Idempotent. */
  end(previewId: string): void;
}

/** One landed flight: the read region (always the whole-stroke bbox grown
 * by the route pad), its full coverage weights, and the monotone delta
 * against everything this feed has already emitted. */
export interface CoverageLanding {
  /** Canvas-space rect the arrays cover. */
  readonly rect: CoverageIntRect;
  /** Full straight coverage weights 0..255, row-major, `rect.w × rect.h`.
   * The projection a mask painter re-composites: these are the stroke's
   * CURRENT whole-stroke coverage, so overwriting the stroke's own
   * contribution with them makes the live preview identical to the pen-up
   * state (only the arc length differs between flights). */
  readonly weights: Uint8Array;
  /** `max(0, weights − previously emitted)` for the same rect — the exact
   * increment a destination-out eraser replays so repeated flights of one
   * erase stroke subtract each region exactly once. */
  readonly delta: Uint8Array;
}

/** Builds the facade seam behind the narrow {@link CoverageGpuSeam}
 * contract: the engine's generic GPU-session gate with the
 * `'coverage-source'` kind. */
export function buildCoverageGpuSeam(e: InteractionEvent): CoverageGpuSeam {
  const session = e.pixels.session;
  if (!session) {
    throw new Error('[CoverageFeed] pixels.session unavailable — coverage production needs the GPU session gate');
  }
  return {
    begin: (previewId, setup) =>
      session.begin(previewId, { kind: 'coverage-source', width: setup.width, height: setup.height }),
    submit: (previewId, batch) => session.submit(previewId, batch),
    read: async (previewId, rect) => {
      const read = await session.read(previewId, rect);
      return read ? { data: read.data, width: read.width, height: read.height } : null;
    },
    end: (previewId) => session.end(previewId),
  };
}

/** Grows a union of rects by `margin` and clamps to the canvas. Pure. */
function growRect(
  rects: readonly CoverageIntRect[],
  canvas: { w: number; h: number },
  margin: number,
): CoverageIntRect | null {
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
  if (x0 === Infinity) return null;
  const x = Math.max(0, Math.floor(x0 - margin));
  const y = Math.max(0, Math.floor(y0 - margin));
  const w = Math.min(canvas.w, Math.ceil(x1 + margin)) - x;
  const h = Math.min(canvas.h, Math.ceil(y1 + margin)) - y;
  if (w <= 0 || h <= 0) return null;
  return { x, y, w, h };
}

/** Extracts the straight-alpha weights (0..255) from a straight linear f32
 * RGBA readback. The coverage texture's RGB is opaque white ink; only the
 * alpha channel is stroke coverage. */
function weightsFromReadback(data: Float32Array): Uint8Array {
  const out = new Uint8Array(data.length / 4);
  for (let i = 0, j = 0; i < data.length; i += 4, j++) {
    const a = data[i + 3];
    out[j] = a <= 0 ? 0 : a >= 1 ? 255 : Math.round(a * 255);
  }
  return out;
}

/**
 * One coverage feed: the retouch slot's stroke sampled through the shared
 * core samplers, published to a `'coverage-source'` GPU session, and read
 * back per flight through the injected seam. All callbacks fire from the
 * feed's own async continuations — consumers keep their ordering promises by
 * replaying landings in emission order (one flight at a time makes that
 * order total).
 */
export class CoverageFeed {
  readonly previewId: string;
  private readonly seam: CoverageGpuSeam;
  private readonly params: CloneCoverageParams;
  private readonly canvas: { w: number; h: number };
  private readonly pad: number;
  private readonly sampler: VectorStrokeSampler | DabStrokeSampler;
  private readonly dabParams: DabStrokeCoverageParams | null;
  private readonly onLanding: (landing: CoverageLanding) => void;
  private readonly onDegraded: () => void;

  /** The last sample input (the settle reuses its clock/identity). */
  private lastInput: StrokeSampleInput | null = null;
  /** The gesture-start pointer identity (the begin input's identity). */
  private readonly beginPointerType: string;
  /** Index of the last point already covered by a requested flight. */
  private requestedThrough = 0;
  /** The one outstanding flight (a landing re-requests when owed). */
  private flight: Promise<void> | null = null;
  private flightOwed = false;
  /** A read already came back null (no GPU) — degraded no-feed posture. */
  private degraded = false;
  /** True once settle() ran (the closing whole-stroke flight). */
  private settled = false;
  /** The applied bookkeeping the per-flight delta diffs against. */
  private applied: Uint8Array | null = null;
  private appliedBounds: CoverageIntRect | null = null;

  constructor(config: {
    readonly previewId: string;
    readonly seam: CoverageGpuSeam;
    readonly params: CloneCoverageParams;
    readonly canvas: { w: number; h: number };
    /** The gesture-start pointer identity (pen vs mouse/touch pressure). */
    readonly gesture: { readonly pointerType: string };
    readonly onLanding: (landing: CoverageLanding) => void;
    /** Fired once when the engine cannot serve coverage (no GPU): the
     * consumer keeps its non-coverage fallback posture. */
    readonly onDegraded?: () => void;
  }) {
    this.previewId = config.previewId;
    this.seam = config.seam;
    this.params = config.params;
    this.canvas = config.canvas;
    this.pad = coverageStrokePad(config.params);
    this.onLanding = config.onLanding;
    this.onDegraded = config.onDegraded ?? (() => {});
    this.beginPointerType = config.gesture.pointerType;
    this.dabParams = config.params.kind === 'dab' ? config.params.params : null;
    this.sampler = config.params.kind === 'dab'
      ? new DabStrokeSampler({
        stabilizer: config.params.params.stabilizer,
        pressureOpacity: config.params.params.pressureOpacity,
        airbrushDwell: config.params.params.airbrushDwell,
      })
      : new VectorStrokeSampler(config.params.params);
    this.seam.begin(config.previewId, {
      kind: 'coverage-source',
      width: config.canvas.w,
      height: config.canvas.h,
    });
  }

  begin(point: { x: number; y: number }, pressure: number): void {
    const input: StrokeSampleInput = {
      x: point.x,
      y: point.y,
      rawPressure: pressure,
      pointerType: this.beginPointerType,
      cameraK: 1,
      nowMs: performance.now(),
    };
    this.lastInput = input;
    this.sampler.begin(input);
    this.requestFlight();
  }

  move(point: { x: number; y: number }, pressure: number, e: InteractionEvent): void {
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
    this.requestFlight();
  }

  /**
   * Pen-up: settle the sampler (rope semantics), then run the closing
   * whole-stroke flight so the emitted state covers every sampled point
   * regardless of which intermediate flights coalesced away. Since every
   * flight already reads the whole stroke, this closing landing is just the
   * same formula over the final arc — a normal flight, nothing special.
   * Resolves when the closing landing has fired (or the feed degraded).
   */
  async settle(): Promise<void> {
    if (this.degraded) return;
    if (this.lastInput) {
      this.sampler.settleEnd(this.lastInput);
    }
    this.settled = true;
    if (this.flight) {
      // The outstanding flight was requested before the settle: let it land
      // first so landing order stays total, then run the closing flight
      // (requestFlight is closed for new requests once settled).
      await this.flight.catch(() => undefined);
    }
    await this.runFlight();
  }

  /** Tears the GPU coverage host down. Idempotent. */
  dispose(): void {
    this.seam.end(this.previewId);
  }

  /**
   * Requests one whole-stroke flight when new samples exist. Coalesces:
   * while a flight is outstanding the request parks and the landing
   * re-requests — the LATEST state is what any flight publishes (the
   * coverage is a pure function of the whole payload, and the read rect is
   * the whole-stroke bbox regardless of which samples triggered it).
   */
  private requestFlight(): void {
    if (this.degraded || this.settled) return;
    if (this.flight) {
      this.flightOwed = true;
      return;
    }
    if (this.sampler.points.length <= this.requestedThrough) return;
    this.requestedThrough = this.sampler.points.length;
    this.flight = this.runFlight()
      .catch(() => undefined)
      .then(() => {
        this.flight = null;
        if (this.flightOwed && !this.degraded) {
          this.flightOwed = false;
          this.requestFlight();
        }
      });
  }

  /** The whole stroke's reach rect (every flight's read region): the full
   * point bbox grown by the route pad. */
  private wholeReachRect(): CoverageIntRect | null {
    const points = this.sampler.points;
    if (points.length === 0) return null;
    return growRect(
      points.map((p) => ({ x: p.x, y: p.y, w: 0, h: 0 })),
      this.canvas,
      this.pad,
    );
  }

  /**
   * Publishes the whole payload and reads the WHOLE-STROKE rect's coverage
   * back, then emits the landing (full weights + delta against the applied
   * bookkeeping). A null read degrades the feed once — the consumer keeps
   * its fallback.
   */
  private async runFlight(): Promise<void> {
    if (this.degraded) return;
    const target = this.wholeReachRect();
    if (!target) return;
    const payload = buildCoverageStrokePayload(this.params, this.sampler.points, this.canvas);
    if (!payload) return;
    this.seam.submit(this.previewId, { coverage: payload });
    const read = await this.seam.read(this.previewId, target);
    if (!read) {
      this.degraded = true;
      this.onDegraded();
      return;
    }
    const weights = weightsFromReadback(read.data);
    const delta = this.mergeApplied(target, weights);
    this.onLanding({ rect: target, weights, delta });
  }

  /** Merges the landed weights into the applied bookkeeping and returns the
   * clamped per-flight delta. Bookkeeping bounds grow rect-union style. */
  private mergeApplied(rect: CoverageIntRect, weights: Uint8Array): Uint8Array {
    const delta = new Uint8Array(weights.length);
    if (!this.applied || !this.appliedBounds) {
      this.applied = new Uint8Array(weights.length);
      this.appliedBounds = { ...rect };
      delta.set(weights);
      this.applied.set(weights);
      return delta;
    }
    const b = this.appliedBounds;
    const nx = Math.min(b.x, rect.x);
    const ny = Math.min(b.y, rect.y);
    const nx2 = Math.max(b.x + b.w, rect.x + rect.w);
    const ny2 = Math.max(b.y + b.h, rect.y + rect.h);
    const nextBounds = { x: nx, y: ny, w: nx2 - nx, h: ny2 - ny };
    // Re-base the bookkeeping when the union outgrew it (rare: overlapping
    // reaches usually nest); otherwise reuse the buffer.
    const rebase = nextBounds.w !== b.w || nextBounds.h !== b.h || nextBounds.x !== b.x || nextBounds.y !== b.y;
    const applied = rebase
      ? new Uint8Array(nextBounds.w * nextBounds.h)
      : this.applied;
    if (rebase) {
      for (let y = 0; y < b.h; y++) {
        const from = (b.x - nx) + (y + b.y - ny) * nextBounds.w;
        applied.set(this.applied.subarray(y * b.w, (y + 1) * b.w), from);
      }
    }
    for (let y = 0; y < rect.h; y++) {
      const ar = rect.y + y - ny;
      for (let x = 0; x < rect.w; x++) {
        const ac = rect.x + x - nx;
        const ri = y * rect.w + x;
        const ai = ar * nextBounds.w + ac;
        const prev = applied[ai];
        const next = weights[ri];
        delta[ri] = next > prev ? next - prev : 0;
        applied[ai] = Math.max(prev, next);
      }
    }
    this.applied = applied;
    this.appliedBounds = nextBounds;
    return delta;
  }
}
