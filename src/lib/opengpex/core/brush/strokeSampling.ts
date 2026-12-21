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
 * strokeSampling.ts — the shared pointer-trajectory sampling session behind
 * BOTH brush engines (the vector ribbon engine and the texture-stamp dab
 * engine).
 *
 * WHY A SHARED SESSION: "collect the pointer trajectory / sample the stroke
 * / produce the stroke payload" is ONE pure pipeline that every painting
 * surface consumes — the Brush overlay gestures and the retouch tools that
 * render stroke coverage through the brush engine (the clone stamp's
 * coverage-texture production is the first consumer). The module is
 * deliberately FREE of layer writes, history commits, preview streaming and
 * DOM access: the caller feeds plain per-sub-event samples
 * ({@link StrokeSampleInput}) and reads back landed points or a finished
 * payload. Nothing here touches a GPU, a layer, or the volatile state.
 *
 * BYTE-PARITY CONTRACT: the state machines below are the verbatim extraction
 * of the Brush overlay's gesture math (rope stabilizer, pen-pressure
 * tracking, velocity dynamics, airbrush dwell, point caps, taper envelopes).
 * The Brush handlers consume the SAME classes the retouch coverage session
 * does, so the two surfaces cannot drift: a brush stroke and a retouch
 * coverage stroke with the same definition and the same pointer stream are
 * the same stroke by construction.
 *
 * @module core/brush/strokeSampling
 */

import type { StrokePoint, StrokeTipShape } from '@opengpex/editor/core/types';
import type { ColorValue } from '@opengpex/editor/core/color';
import type { BrushDefinition, BrushDynamics } from '@opengpex/editor/core/types/brush';
import { fromHex } from '@opengpex/editor/core/color';
import {
  IncrementalStrokeTrajectory,
  advanceRope,
  applyTaper,
  densifyTaperZones,
  taperZones,
  type StrokeBox,
} from './strokeGeometry';
import { AIRBRUSH_DWELL_INTERVAL_MS as AIRBRUSH_DWELL_INTERVAL } from './dab-sampler';
import { builtinTextureAssetId } from './texture-assets';

// ─── Gesture constants (the shared sampling vocabulary) ───────────────────────

/**
 * Minimum distance (logical px) between two LANDED trajectory samples: the
 * rope's sampling threshold. Below it a sample stays a sub-threshold preview
 * tail and the landing anchor does not move.
 */
export const MIN_SAMPLE_DISTANCE_PX = 2;

/**
 * Hard point cap for one stroke's trajectory (both engines). At
 * `MIN_SAMPLE_DISTANCE_PX`, this is a ≥80,000 logical-px cumulative path —
 * far past any hand gesture; the cap is a renderer-buffer safety bound, hit
 * only by pathological programmatic input.
 */
export const MAX_STROKE_POINTS = 40_000;

/**
 * Velocity dynamics: hand speed (screen px per ms) that maps to the
 * reference factor 1.0 (no width change).
 */
export const VELOCITY_REFERENCE_PXMS = 1.2;

/**
 * Velocity dynamics: the width floor for arbitrarily fast strokes
 * (fast-thin saturates here instead of collapsing to zero).
 */
export const VELOCITY_MIN_FACTOR = 0.35;

/**
 * Velocity dynamics: the normalized-speed floor of the adaptive smoothing
 * factor (the GIMP-style `min(SMOOTHING, normV)` input clamp).
 */
export const VELOCITY_MIN_NORM = 0.05;

/**
 * Velocity dynamics: the two-stage EMA smoothing constant (both the time
 * delta blend and the speed blend).
 */
export const VELOCITY_SMOOTHING = 0.3;

/**
 * Pen pressure seeded at gesture start while the digitizer still reports 0
 * (the first-contact artifact): a small fixed fallback so the first tip
 * segment never collapses to zero width.
 */
export const PEN_INITIAL_FALLBACK_PRESSURE = 0.1;

// ─── Sample input + pressure tracking ─────────────────────────────────────────

/**
 * One per-sub-event pointer sample, already projected into canvas pixels.
 * The caller expands coalesced pointermove batches (a DOM concern) and
 * supplies the camera zoom plus a millisecond clock, so the session itself
 * stays DOM-free and deterministic under test.
 */
export interface StrokeSampleInput {
  /** Canvas-space pointer position (raw, pre-rope). */
  readonly x: number;
  readonly y: number;
  /** The event's raw pen pressure (mouse pins inside the tracker). */
  readonly rawPressure: number;
  /** Pointer type ('pen' | 'touch' | 'mouse' | …). */
  readonly pointerType: string;
  /** Camera zoom (screen px per canvas px) — velocity measures SCREEN speed. */
  readonly cameraK: number;
  /** Monotonic ms clock (performance.now() at the event). */
  readonly nowMs: number;
}

/**
 * Pen pressure tracker (verbatim semantics of the overlay's shared tracker):
 * mouse input pins to 1 (the PointerEvent spec reports 0.5 for a held button,
 * which would silently halve the tip); pen and touch keep their reported
 * pressure; a mid-stroke 0 report reuses the last known good pressure.
 */
export const makeSamplePressure = (): ((
  rawPressure: number,
  pointerType: string,
  isStart: boolean,
) => number) => {
  let lastPenPressure = PEN_INITIAL_FALLBACK_PRESSURE;
  return (rawPressure: number, pointerType: string, isStart: boolean): number => {
    if (pointerType !== 'pen' && pointerType !== 'touch') return 1;
    if (rawPressure > 0) {
      const clamped = Math.min(1, rawPressure);
      lastPenPressure = clamped;
      return clamped;
    }
    return isStart ? PEN_INITIAL_FALLBACK_PRESSURE : lastPenPressure;
  };
};

/** Result of one raw pointer sample run through the rope + threshold. */
export interface RopeSample {
  /** true = the sample escaped the sampling threshold and must LAND (be appended). */
  landed: boolean;
  /** The rope's post-advance position (canvas px) — the sample coordinates. */
  x: number;
  y: number;
}

export interface RopeSampler {
  /** Seed the rope and the sampling anchor at the gesture's first contact point. */
  reset(x: number, y: number): void;
  /** Current rope position — the stroke's effective end point (stabilizer semantics). */
  readonly rope: { x: number; y: number };
  /**
   * Advance the rope toward `raw` with the given slack (canvas px) and decide
   * landing. A sub-threshold result keeps the rope state but does NOT move the
   * anchor: the threshold accumulates against the last LANDED sample, not the
   * transient rope, so slow drags still land once the rope escapes far enough.
   */
  advance(raw: { x: number; y: number }, slack: number, minSampleDistancePx: number): RopeSample;
}

export const createRopeSampler = (): RopeSampler => {
  let ropeX = 0;
  let ropeY = 0;
  let anchorX = 0;
  let anchorY = 0;
  return {
    reset(x: number, y: number): void {
      ropeX = x;
      ropeY = y;
      anchorX = x;
      anchorY = y;
    },
    get rope() {
      return { x: ropeX, y: ropeY };
    },
    advance(raw: { x: number; y: number }, slack: number, minSampleDistancePx: number): RopeSample {
      const rp = advanceRope({ x: ropeX, y: ropeY }, raw, slack);
      ropeX = rp.x;
      ropeY = rp.y;
      if (Math.hypot(rp.x - anchorX, rp.y - anchorY) < minSampleDistancePx) {
        return { landed: false, x: rp.x, y: rp.y };
      }
      anchorX = rp.x;
      anchorY = rp.y;
      return { landed: true, x: rp.x, y: rp.y };
    },
  };
};

// ─── Vector (ribbon) sampling params ──────────────────────────────────────────

/**
 * The vector engine's frozen sampling parameters (the stroke-shape subset of
 * the brush gesture's paint params — colour/opacity ride the payload the
 * caller builds). Everything here is frozen at gesture start so mid-stroke
 * edits cannot split a stroke.
 */
export interface VectorSamplingParams {
  color: ColorValue;
  /** Tip diameter at pressure 1, logical px. */
  size: number;
  /** 0..1 soft-edge hardness. */
  hardness: number;
  /** Edge AA toggle (frozen with the rest of the params at gesture start). */
  antiAliased: boolean;
  /** Rope-model stabilizer slack in SCREEN px (0 = off). */
  stabilizer: number;
  /** Pen pressure → per-point ink opacity (the width lane always follows pressure). */
  pressureOpacity: boolean;
  /** Taper fraction per end (0..1; 0 = that end keeps its round cap). */
  taperHead: number;
  taperTail: number;
  /** Fast-thin/slow-thick velocity dynamics toggle. */
  velocity: boolean;
  /**
   * Frozen tip shape (calligraphic flat). `undefined` = round tip (the
   * payload omits the field so round strokes stay indistinguishable from
   * legacy ones).
   */
  tip?: StrokeTipShape;
}

/**
 * The vector engine's pointer session: rope stabilizer + pen-pressure
 * tracking + velocity dynamics + the incremental taper trajectory, extracted
 * verbatim from the Brush gesture so every consumer shares one sampler.
 *
 * Per move, the caller runs every coalesced sub-event through {@link advance};
 * a sub-threshold sample parks a preview tail ({@link previewTail}) that the
 * caller may render, and a landed sample extends the trajectory. On release,
 * {@link settleEnd} snaps the stroke to its effective end (rope semantics)
 * and hands back the raw trajectory for commit-time tightening.
 */
export class VectorStrokeSampler {
  private readonly params: VectorSamplingParams;
  private readonly minSampleDistancePx: number;
  private readonly maxStrokePoints: number;
  private readonly rope = createRopeSampler();
  private readonly samplePressure = makeSamplePressure();
  private readonly trajectory: IncrementalStrokeTrajectory;
  private tail: StrokePoint | undefined = undefined;

  // Velocity-dynamics reference state (see the class doc on why both are EMAs).
  private lastRawX = 0;
  private lastRawY = 0;
  private lastRawT = 0;
  private velocityReady = false;
  private smoothDtMs = 1;
  private smoothV = 0;

  constructor(
    params: VectorSamplingParams,
    opts: { minSampleDistancePx?: number; maxStrokePoints?: number } = {},
  ) {
    this.params = params;
    this.minSampleDistancePx = opts.minSampleDistancePx ?? MIN_SAMPLE_DISTANCE_PX;
    this.maxStrokePoints = opts.maxStrokePoints ?? MAX_STROKE_POINTS;
    const maxTaperLen = params.size * TAPER_LENGTH_PER_SIZE;
    this.trajectory = new IncrementalStrokeTrajectory(
      maxTaperLen * params.taperHead,
      maxTaperLen * params.taperTail,
      params.pressureOpacity === true,
      this.minSampleDistancePx,
      TAPER_MIN_TIP_RATIO,
    );
  }

  get length(): number {
    return this.trajectory.length;
  }

  get rawPoints(): readonly StrokePoint[] {
    return this.trajectory.rawPoints;
  }

  /** The landed trajectory (the same stream `rawPoints` exposes — the shared
   * session vocabulary the dab sampler uses, so route-agnostic consumers can
   * read either sampler uniformly). */
  get points(): readonly StrokePoint[] {
    return this.trajectory.rawPoints;
  }

  /**
   * Build the O(1) tapered preview view (solidified prefix + dynamic tail)
   * for the current frame — a passthrough of the incremental trajectory's
   * builder so preview consumers never touch the trajectory object itself.
   */
  buildPointsView(previewTail?: StrokePoint): {
    readonly points: readonly StrokePoint[];
    readonly solidifiedCount: number;
  } {
    return this.trajectory.buildPointsView(previewTail);
  }

  /** The current sub-threshold preview tail (cleared once a sample lands). */
  get previewTail(): StrokePoint | undefined {
    return this.tail;
  }

  /** Current rope position — the stabilizer guide's anchor for the pull-string overlay. */
  get ropePosition(): { x: number; y: number } {
    return this.rope.rope;
  }

  /** Seeds the gesture at its first contact point (the start sample lands). */
  begin(input: StrokeSampleInput): void {
    this.tail = undefined;
    this.velocityReady = false;
    this.smoothV = 0;
    this.lastRawX = input.x;
    this.lastRawY = input.y;
    this.lastRawT = input.nowMs;
    this.rope.reset(input.x, input.y);
    this.trajectory.push(this.samplePoint(input, true));
  }

  /**
   * One sub-event step: advance the rope, land the sample when it escapes
   * the sampling threshold, otherwise keep it as the preview tail. Re-entry
   * is guarded so a coalesced batch cannot overshoot the trajectory's hard
   * point cap.
   */
  advance(input: StrokeSampleInput): void {
    if (this.trajectory.length >= this.maxStrokePoints) return;
    const slack = this.params.stabilizer > 0 ? this.params.stabilizer / (input.cameraK || 1) : 0;
    const s = this.rope.advance({ x: input.x, y: input.y }, slack, this.minSampleDistancePx);
    if (!s.landed) {
      if (this.trajectory.length >= 1) {
        // Sub-threshold tail: previews the rope position but never feeds the
        // velocity estimator (0.1px-per-event pseudo speeds would drag the
        // smoothed velocity far below the real hand speed).
        this.tail = this.samplePoint(input, false, s.x, s.y);
      }
      return;
    }
    this.trajectory.push(this.samplePoint(input, false, s.x, s.y));
    this.tail = undefined;
  }

  /**
   * Snap the stroke to its effective end and return the raw trajectory.
   * Stabilizer on: end at the rope — the last point the drag preview actually
   * painted — so the committed stroke stays continuous with the final preview
   * frame. Stabilizer off: the raw release point (a duplicate of the last
   * landed sample adds nothing and is skipped).
   */
  settleEnd(input: StrokeSampleInput): readonly StrokePoint[] {
    const last = this.trajectory.lastPoint;
    if (this.params.stabilizer > 0) {
      const rp = this.rope.rope;
      if (!last || Math.hypot(rp.x - last.x, rp.y - last.y) > 0.5) {
        this.trajectory.push(this.samplePoint(input, false, rp.x, rp.y));
      }
    } else {
      const x = input.x;
      const y = input.y;
      if (!last || x !== last.x || y !== last.y) {
        this.trajectory.push(this.samplePoint(input, false, x, y));
      }
    }
    return this.trajectory.rawPoints;
  }

  /**
   * One trajectory sample: rope position + pressure composed from the input
   * dynamics (the verbatim extraction of the gesture's sample composition).
   * `advanceVelocity` gates whether this sample advances the velocity
   * estimator's reference frame; `isStart` feeds the pressure tracker's
   * first-contact fallback.
   */
  private samplePoint(
    input: StrokeSampleInput,
    isStart: boolean,
    x: number = input.x,
    y: number = input.y,
    advanceVelocity = true,
  ): StrokePoint {
    const params = this.params;
    const base = this.samplePressure(input.rawPressure, input.pointerType, isStart);

    let velocityFactor = 1;
    if (params.velocity) {
      if (advanceVelocity) {
        const now = input.nowMs;
        const rawDt = Math.max(1, now - this.lastRawT);
        // Speed must be measured in SCREEN pixels — the hand moves the screen,
        // not the canvas. Multiply by camera zoom to recover the true speed.
        const dist = Math.hypot(x - this.lastRawX, y - this.lastRawY) * (input.cameraK || 1);
        this.lastRawX = x;
        this.lastRawY = y;
        this.lastRawT = now;
        if (!this.velocityReady) {
          // The very first pair of samples has no history to blend against —
          // seed the EMAs with the raw values and keep the stroke at full width.
          this.smoothDtMs = rawDt;
          this.smoothV = dist / rawDt / VELOCITY_REFERENCE_PXMS;
          this.velocityReady = true;
        } else {
          // Two-stage exponential smoothing: blend the time delta first (the
          // dominant noise source), then the speed derived from the blended
          // delta, both normalized by the reference speed.
          this.smoothDtMs = this.smoothDtMs * (1 - VELOCITY_SMOOTHING) + rawDt * VELOCITY_SMOOTHING;
          const normV = dist / this.smoothDtMs / VELOCITY_REFERENCE_PXMS;
          const f = Math.min(VELOCITY_SMOOTHING, Math.max(VELOCITY_MIN_NORM, normV));
          this.smoothV = this.smoothV * (1 - f) + normV * f;
        }
      }
      // Progressive fast-thin curve: `1 / normalized speed`, exactly 1 at the
      // reference speed, decaying smoothly above it (no threshold step).
      velocityFactor =
        this.smoothV <= 1
          ? 1
          : Math.max(VELOCITY_MIN_FACTOR, 1 / this.smoothV);
    }

    const pressure = Math.min(1, base * velocityFactor);
    return {
      x,
      y,
      pressure,
      alpha: params.pressureOpacity ? pressure : 1,
    };
  }
}

/**
 * Taper zone cap as a multiple of the tip diameter: the slider's 100% maps to
 * this many diameters. One diameter (the pre-20261028 mapping) is same scale
 * as the round end cap it replaces, so the taper was invisible on small tips;
 * five diameters gives a clearly readable calligraphic tip at any size.
 */
export const TAPER_LENGTH_PER_SIZE = 5;

/** Minimum width fraction the taper envelope keeps at the very tip. */
export const TAPER_MIN_TIP_RATIO = 0.06;

/**
 * Build the committed vector stroke payload for a trajectory: one zone set
 * for BOTH passes (the densifier and the envelope must agree on where each
 * taper zone ends), then the envelope applied over the densified stream. The
 * taper is applied HERE — not on the raw point stream — so the live preview
 * and the committed stroke share one code path.
 *
 * The taper zones always ride the Brush commit's arc-fraction clamp (see
 * `taperZones`): the ONE stroke-shape contract for every producer of this
 * payload — the Brush gesture, the retouch coverage sessions (clone / filter
 * masks / heal) all get identical geometry from identical params + points.
 * There is deliberately NO mode switch: a shape-semantics knob on a shared
 * producer is how the retouch coverage stroke once drifted into unbounded
 * taper zones (a short stroke's head+tail overlap pinching its middle into a
 * filament). Consumers that accumulate per-flight reads (the blur/sharpen
 * mask's local-max) handle the stretching-zone reshaping at their own
 * accumulation layer (a pen-up baseline-max rewrite), never by reshaping the
 * stroke itself.
 *
 * Shallow-copies `points` so state freezing of committed layer payloads never
 * freezes the mutable trajectory array still being extended on move (when
 * taper is off, the densifier/envelope return their input as-is).
 */
export function buildStrokeData(
  params: VectorSamplingParams,
  points: StrokePoint[],
  box: StrokeBox,
  confinement?: import('@opengpex/editor/core/types').StrokeData['confinement'],
): import('@opengpex/editor/core/types').StrokeData {
  const srcPoints = [...points];
  const { head, tail } = taperZones(
    srcPoints,
    params.size * TAPER_LENGTH_PER_SIZE,
    params.taperHead,
    params.taperTail,
  );
  return {
    points: applyTaper(
      densifyTaperZones(srcPoints, head, tail, MIN_SAMPLE_DISTANCE_PX),
      head,
      tail,
      params.pressureOpacity === true,
      TAPER_MIN_TIP_RATIO,
    ),
    box,
    color: params.color,
    size: params.size,
    hardness: params.hardness,
    antiAliased: params.antiAliased,
    confinement,
    // Tip shape only when non-round: keeps legacy payloads byte-identical in
    // shape (round strokes omit the field) and minimizes persisted volume.
    tip: params.tip,
  };
}

// ─── Dab (texture-stamp) sampling ─────────────────────────────────────────────

/**
 * The dab engine's frozen sampling parameters (the trajectory-collection
 * subset). Tip identity, spacing, flow and the jitter dials ride the payload
 * the caller builds from these params; the session owns only the pointer
 * stream.
 */
export interface DabSamplingParams {
  stabilizer: number;
  /** Pen pressure → per-point ink opacity. */
  pressureOpacity: boolean;
  /** Airbrush dwell-spray dynamics (definition-frozen at gesture start). */
  airbrushDwell: boolean;
}

/**
 * Milliseconds a stationary pointer must hold before the airbrush dwell
 * anchor appends (the deterministic sampler derives the stacked stamps from
 * the timestamp deltas). The constant lives in the dab sampler module — the
 * single authority the gesture, the session and the sampler all share.
 */
const AIRBRUSH_DWELL_INTERVAL_MS = AIRBRUSH_DWELL_INTERVAL;

/**
 * The dab engine's pointer session: rope stabilizer + pen-pressure tracking +
 * stroke-relative timestamps + airbrush dwell anchors, extracted verbatim
 * from the Brush gesture. The dwell loop's rAF scheduling stays with the
 * caller (a DOM concern); the session owns the dwell DECISION — call
 * {@link dwellTick} from the frame callback and stream a preview when it
 * reports an appended anchor.
 */
export class DabStrokeSampler {
  private readonly params: DabSamplingParams;
  private readonly rope = createRopeSampler();
  private readonly samplePressure = makeSamplePressure();
  private readonly minSampleDistancePx: number;
  private readonly maxStrokePoints: number;
  private readonly stream: StrokePoint[] = [];
  private strokeStartMs = 0;
  private lastInk: { x: number; y: number; pressure: number; alpha: number } | null = null;
  private lastInkAtMs = 0;

  constructor(
    params: DabSamplingParams,
    opts: { minSampleDistancePx?: number; maxStrokePoints?: number } = {},
  ) {
    this.params = params;
    this.minSampleDistancePx = opts.minSampleDistancePx ?? MIN_SAMPLE_DISTANCE_PX;
    this.maxStrokePoints = opts.maxStrokePoints ?? MAX_STROKE_POINTS;
  }

  get points(): readonly StrokePoint[] {
    return this.stream;
  }

  get length(): number {
    return this.stream.length;
  }

  /** Seeds the gesture at its first contact point and freezes the stroke clock. */
  begin(input: StrokeSampleInput): void {
    this.strokeStartMs = input.nowMs;
    this.lastInkAtMs = input.nowMs;
    this.rope.reset(input.x, input.y);
    const pressure = this.samplePressure(input.rawPressure, input.pointerType, true);
    const alpha = this.params.pressureOpacity ? pressure : 1;
    const first: StrokePoint = { x: input.x, y: input.y, pressure, alpha, t: 0 };
    this.stream.push(first);
    this.lastInk = { x: first.x, y: first.y, pressure: first.pressure, alpha: first.alpha ?? 1 };
  }

  /**
   * One sub-event step: advance the rope and land the sample when it escapes
   * the sampling threshold. A newly landed point IS the airbrush's stationary
   * anchor candidate — the dwell loop sprays from the newest landed geometry.
   */
  advance(input: StrokeSampleInput): void {
    if (this.stream.length >= this.maxStrokePoints) return;
    const slack = this.params.stabilizer > 0 ? this.params.stabilizer / (input.cameraK || 1) : 0;
    const s = this.rope.advance({ x: input.x, y: input.y }, slack, this.minSampleDistancePx);
    if (!s.landed) return;
    const pressure = this.samplePressure(input.rawPressure, input.pointerType, false);
    const alpha = this.params.pressureOpacity ? pressure : 1;
    const landedAt = input.nowMs;
    this.stream.push({ x: s.x, y: s.y, pressure, alpha, t: landedAt - this.strokeStartMs });
    this.lastInk = { x: s.x, y: s.y, pressure, alpha };
    this.lastInkAtMs = landedAt;
  }

  /**
   * One airbrush dwell tick: the pointer held still for the dwell interval,
   * so re-anchor the last landed position with a timestamped dwell point. The
   * sampler derives the stacked stamps from the timestamp delta; one tick
   * appends exactly one point (late frames catch up sampler-side). The
   * interval rides the call (the caller passes the shared cadence constant
   * explicitly — the gesture module imports it as its own tunable). Returns
   * true when a dwell point was appended (the caller re-streams its preview).
   */
  dwellTick(nowMs: number, intervalMs: number = AIRBRUSH_DWELL_INTERVAL_MS): boolean {
    if (!this.lastInk || this.stream.length >= this.maxStrokePoints) return false;
    if (nowMs - this.lastInkAtMs < intervalMs) return false;
    this.stream.push({
      x: this.lastInk.x,
      y: this.lastInk.y,
      pressure: this.lastInk.pressure,
      alpha: this.lastInk.alpha,
      t: nowMs - this.strokeStartMs,
      dwell: true,
    });
    this.lastInkAtMs = nowMs;
    return true;
  }

  /**
   * Snap the end to the rope (stabilizer semantics match the vector engine:
   * ending at the last painted point avoids a hard straight-line snap).
   */
  settleEnd(input: StrokeSampleInput): void {
    const last = this.stream[this.stream.length - 1];
    const rp = this.rope.rope;
    if (last && Math.hypot(rp.x - last.x, rp.y - last.y) > 0.5) {
      const pressure = this.samplePressure(input.rawPressure, input.pointerType, false);
      this.stream.push({
        x: rp.x,
        y: rp.y,
        pressure,
        alpha: this.params.pressureOpacity ? pressure : 1,
        t: input.nowMs - this.strokeStartMs,
      });
    }
  }
}

// ─── Definition-driven coverage params (the retouch consumer) ────────────────

/**
 * The retouch-side tip dials (the Retouch panel's Brush Tip Parameters row
 * set), already converted to the library units the coverage builders consume:
 * flow / jitter / scatter / spacing as fractions in the same domains the dab
 * engine consumes, angles in degrees, texture scale in percent.
 *
 * The four original dab dials are always present. Every other field is
 * OPTIONAL and its absence means "ride the definition's own default": the
 * retouch resolver sets a field only for a row the panel both SHOWS and
 * leaves ENABLED for the active definition, so a hidden or greyed dial never
 * overrides the definition (a bitmap tip keeps its authored shape, a dab
 * stroke carries no taper). Each optional field is named after the
 * tuned-ledger field its dial snapshots into.
 */
export interface RetouchTipDials {
  /** Per-stamp ink fraction 0..1. */
  readonly flow: number;
  /** Diameter jitter amplitude 0..1. */
  readonly sizeJitter: number;
  /** Rotation jitter amplitude in degrees. */
  readonly angleJitterDeg: number;
  /** Positional scatter amplitude as a fraction of the diameter. */
  readonly scatter: number;
  /**
   * Stamp spacing as a fraction of the tip diameter, within the engine
   * sampler's own clamp 0.02..2.0 (dab route only; the vector ribbon has no
   * stamp stream); absent = the tip's authored spacing / the engine's
   * analytic default.
   */
  readonly spacing?: number;
  /** Head taper fraction 0..1 (the vector route's `taperHead`; absent = definition default). */
  readonly taperStart?: number;
  /** Tail taper fraction 0..1 (the vector route's `taperTail`; absent = definition default). */
  readonly taperEnd?: number;
  /** Tip minor-to-major axis ratio 0.05..1 (analytic tips; absent = definition default). */
  readonly roundness?: number;
  /** Fixed tip rotation in degrees 0..180 (analytic tips; absent = definition default). */
  readonly angleDeg?: number;
  /** Rotate a BITMAP tip along the stroke tangent (absent = the tip's authored flag). */
  readonly followDirection?: boolean;
  /** Dab wet-edges remodulation (absent = the definition default; `false` = off). */
  readonly wetEdges?: boolean;
  /** Texture-carve depth 0..1 (absent = the definition default; the lane arms iff depth > 0). */
  readonly textureDepth?: number;
  /** Texture repeat scale in percent 10..400 (absent = the definition default). */
  readonly textureScale?: number;
  /** Noise-dissolve fraction 0..1 (absent = the definition default; the lane arms iff > 0). */
  readonly noise?: number;
  /** Pressure-transfer strength for the per-stamp FLOW lane 0..1 (absent = the definition default; the lane arms iff > 0). */
  readonly transferFlow?: number;
  /** Pressure-transfer strength for the accumulation CEILING 0..1 (absent = the definition default; the lane arms iff > 0). */
  readonly transferOpacity?: number;
}

/**
 * The vector-route subset of {@link RetouchTipDials}: the per-end taper plus
 * the tip's roundness and angle — the only dial fields the vector sampling
 * params consume. The full dial set is assignable to it, so callers hand the
 * resolved dials straight through.
 */
export type RetouchVectorTipDials = Pick<RetouchTipDials, 'taperStart' | 'taperEnd' | 'roundness' | 'angleDeg'>;

/** Per-stroke jitter seed source for retouch coverage strokes. */
let coverageStrokeSeq = 0;

/** The white opaque ink the coverage producer renders with (consumers read .a only). */
function coverageColor(): ColorValue {
  return { ...fromHex('#FFFFFF'), alpha: 1 };
}

/**
 * The vector engine's sampling params for a retouch coverage stroke: every
 * stroke feature the section does not dial rides the DEFINITION's own
 * defaults (velocity, stabilizer, pressure opacity, AA — and tangent-follow,
 * which stays a texture-stamp capability), the Retouch panel owns two
 * overrides — the Diameter and Hardness — and the section's vector-route
 * dials override the definition when the resolver supplied them: the two
 * taper ends, plus the tip's roundness and angle on an analytic tip (an
 * absent dial rides the definition default, so an undialed stroke is exactly
 * the stroke the definition describes). The ink is the opaque white coverage
 * colour (consumers read the alpha channel only).
 */
export function vectorStrokeParamsFromDefinition(
  def: BrushDefinition,
  overrides: { readonly size: number; readonly hardness: number },
  dials?: RetouchVectorTipDials,
): VectorSamplingParams {
  const dynamics = def.defaults.dynamics;
  const tip = def.tip.kind === 'analytic' ? def.tip : null;
  // Dialed shape overrides the authored tip; an absent dial rides the tip.
  const roundness = dials?.roundness ?? tip?.roundness ?? 1;
  const angleDeg = dials?.angleDeg ?? tip?.angleDeg ?? 0;
  const followDirection = tip?.followDirection ?? false;
  // Round dialed shapes normalize to `undefined` so round coverage strokes
  // omit the payload field entirely (the same legacy contract the brush
  // gesture applies).
  const shape =
    tip && (roundness !== 1 || angleDeg !== 0 || followDirection)
      ? { roundness, angleDeg, followDirection }
      : undefined;
  return {
    color: coverageColor(),
    size: overrides.size,
    hardness: overrides.hardness,
    antiAliased: tip ? tip.antiAliased !== false : true,
    stabilizer: dynamics.stabilizer ?? 0,
    pressureOpacity: dynamics.pressureOpacity === true,
    taperHead: dials?.taperStart ?? dynamics.taperStart ?? 0,
    taperTail: dials?.taperEnd ?? dynamics.taperEnd ?? 0,
    velocity: dynamics.velocity === true,
    ...(shape ? { tip: shape } : {}),
  };
}

/**
 * The dab engine's payload params for a retouch coverage stroke: the tip
 * identity rides the definition's own tip, and so does the stamp spacing
 * UNLESS the retouch Spacing dial supplied one (`dials.spacing` overrides a
 * bitmap tip's authored spacing and the engine's analytic default alike — an
 * undialed stroke keeps the definition's own); the Retouch panel owns the
 * Diameter (size override) and Hardness (analytic tips only — a bitmap tip's
 * edge is the texture's own); the retouch dials carry flow and the jitter
 * trio, plus every optional dial the resolver supplied.
 *
 * DEPOSITION MODULATIONS ARM FROM THE DEFINITION'S OWN DEFAULTS UNLESS THE
 * RETOUCH DIAL OVERRIDES THEM (the same defaults the Brush gesture seeds its
 * dials with): `wetEdges`, the texture carve and the noise dissolve ride the
 * definition verbatim while undialed, so a coverage stroke is the SAME stroke
 * shape the Brush tool paints with that definition — a watercolor clone keeps
 * its wet rim, a canvas-texture clone keeps its weave. The tip SHAPE follows
 * the same rule on analytic tips (the dialed roundness / angle win); a bitmap
 * tip's registered texture rules its own shape, so its roundness and angle
 * always stay tip-authored, and its one dialable shape lane is
 * tangent-follow. The input-RESPONSE lanes split in two: the pressure-transfer
 * pair arms exactly like the deposition lanes above (the retouch dial when
 * the resolver supplied one, else the definition's own dynamic, else off) —
 * Transfer Flow rides the sampler's per-stamp ink lane and Transfer Opacity
 * the engine's accumulation ceiling, and both act on the stroke's ALPHA
 * alone, so a coverage stroke damps under light pressure exactly like a
 * Brush stroke. Colour dynamics, the third response lane, never arms here:
 * a per-stamp RGB re-tint is a dead value for consumers that read the alpha
 * channel only.
 */
export function dabStrokeParamsFromDefinition(
  def: BrushDefinition,
  overrides: { readonly size: number; readonly hardness?: number },
  dials: RetouchTipDials,
  seed: number,
): DabStrokeCoverageParams {
  const dynamics = def.defaults.dynamics;
  const bitmapTip = def.tip.kind === 'bitmap' ? def.tip : null;
  const analyticTip = def.tip.kind === 'analytic' ? def.tip : null;
  const modulations = coverageModulations(def, dials);
  const transfer = coverageTransfer(dials, dynamics);
  if (bitmapTip) {
    return {
      color: coverageColor(),
      size: overrides.size,
      // The dialed spacing wins over the tip's authored value; an absent
      // dial rides it (an undialed stroke is byte-identical to the authored
      // stamp stream).
      spacing: dials.spacing ?? bitmapTip.spacing,
      tipAssetId: bitmapTip.tipAssetId,
      flow: dials.flow,
      sizeJitter: dials.sizeJitter,
      angleJitterDeg: dials.angleJitterDeg,
      scatter: dials.scatter,
      // The registered texture rules a bitmap tip's shape: its roundness and
      // angle stay tip-authored (the panel greys both dials in place and the
      // resolver leaves them absent). Follow is the dialable lane — discrete
      // stamps turn cleanly along the tangent.
      roundness: bitmapTip.roundness,
      angleDeg: bitmapTip.angleDeg,
      followDirection: dials.followDirection ?? bitmapTip.followDirection,
      stabilizer: dynamics.stabilizer ?? 0,
      pressureOpacity: dynamics.pressureOpacity === true,
      airbrushDwell: dynamics.airbrush === true,
      seed,
      ...modulations,
      ...transfer,
    };
  }
  if (!analyticTip) {
    // Unreachable over BrushTip's two-member union; a defensive guard keeps
    // the narrowing honest without a runtime throw on legacy payloads.
    throw new Error('Dab coverage stroke started with an unknown tip kind');
  }
  return {
    color: coverageColor(),
    size: overrides.size,
    // No authored texture spacing to inherit — the engine's tight analytic
    // default, unless the retouch Spacing dial supplied one.
    spacing: dials.spacing ?? DEFAULT_ANALYTIC_DAB_SPACING,
    // Payload convention: absent tipAssetId = analytic mode; the Retouch
    // panel's Hardness dial overrides the tip's authored edge fraction.
    tipAssetId: undefined,
    tipHardness: overrides.hardness ?? analyticTip.hardness,
    tipAntiAliased: analyticTip.antiAliased !== false,
    flow: dials.flow,
    sizeJitter: dials.sizeJitter,
    angleJitterDeg: dials.angleJitterDeg,
    scatter: dials.scatter,
    // The dialed shape wins over the authored analytic tip; an absent dial
    // rides it. Tangent-follow stays the tip's own flag (the panel greys the
    // switch for analytic tips — a rotating soft round has no axis to follow).
    roundness: dials.roundness ?? analyticTip.roundness,
    angleDeg: dials.angleDeg ?? analyticTip.angleDeg,
    followDirection: analyticTip.followDirection,
    stabilizer: dynamics.stabilizer ?? 0,
    pressureOpacity: dynamics.pressureOpacity === true,
    airbrushDwell: dynamics.airbrush === true,
    seed,
    ...modulations,
    ...transfer,
  };
}

/**
 * The pressure-transfer pair in the payload's absent-means-off shape, for
 * both tip modes. Precedence per lane: the retouch dial when the resolver
 * supplied one, else the definition's own dynamic — the same fallback the
 * Brush gesture's read chain applies to an absent transfer key — so an
 * undialed coverage stroke and a brush stroke of one definition respond to
 * pressure identically. A lane is finite-checked and clamped into 0..1 (a
 * malformed value must never reach the sampler's alpha lane or the engine's
 * cap stream), and it is PRESENT ONLY WHEN ARMED: at 0 both keys stay absent,
 * so an unarmed coverage params object keeps exactly the key set it carried
 * before the transfer lanes existed. A dialed 0 is a real value that rides
 * `??` ahead of the definition's default — dialing a transfer brush down to
 * zero disarms it on coverage, exactly as an explicit 0 does in the Brush
 * tool.
 */
function coverageTransfer(
  dials: Pick<RetouchTipDials, 'transferFlow' | 'transferOpacity'>,
  dynamics: BrushDynamics,
): Pick<DabStrokeCoverageParams, 'transferFlow' | 'transferOpacity'> {
  const rawFlow = dials.transferFlow ?? dynamics.transferFlow ?? 0;
  const transferFlow = Number.isFinite(rawFlow) ? Math.min(Math.max(rawFlow, 0), 1) : 0;
  const rawCeiling = dials.transferOpacity ?? dynamics.transferOpacity ?? 0;
  const transferOpacity = Number.isFinite(rawCeiling) ? Math.min(Math.max(rawCeiling, 0), 1) : 0;
  return {
    ...(transferFlow > 0 ? { transferFlow } : {}),
    ...(transferOpacity > 0 ? { transferOpacity } : {}),
  };
}

/**
 * The projection of the three deposition modulations the coverage producer
 * arms (wet edges / texture carve / noise dissolve), in the payload's own
 * shape and absent-means-off convention. Precedence per lane: the retouch
 * dial when the resolver supplied one, else the definition default — exactly
 * the lanes the Brush gesture's payload carries for the same definition at
 * its factory defaults, so an undialed coverage stroke and a brush stroke of
 * one definition are the same stroke, and a dialed stroke matches what the
 * same dial does in the Brush tool.
 *
 * Each lane is finite-checked and clamped like the Brush panel's read chain
 * (a malformed definition default OR dial value must never reach the GPU
 * uniform block or the post-pass inputs). `wetEdges` normalizes through
 * `=== true` (a malformed truthy payload can never arm the shader lane),
 * texture depth clamps to 0..1 (0 omits the whole field — the
 * multiply-identity baseline) and scale clamps to the 10..400 percent
 * domain, noise clamps to 0..1 (0 omits the field — the byte-identity
 * baseline). The texture asset id always comes from the definition's pattern
 * name: the dial carries no pattern of its own.
 */
function coverageModulations(
  def: BrushDefinition,
  dials: Pick<RetouchTipDials, 'wetEdges' | 'textureDepth' | 'textureScale' | 'noise'>,
): Pick<DabStrokeCoverageParams, 'wetEdges' | 'texture' | 'noise'> {
  const defaults = def.defaults;
  const wetEdges = dials.wetEdges ?? (defaults.wetEdges === true);
  const wetEdgesLane = wetEdges === true ? ({ wetEdges: true } as const) : {};
  const rawDepth = dials.textureDepth ?? defaults.texture?.depth ?? 0;
  const depth = Number.isFinite(rawDepth) ? Math.min(Math.max(rawDepth, 0), 1) : 0;
  const rawScale = dials.textureScale ?? defaults.texture?.scale ?? 100;
  const scale = Number.isFinite(rawScale) ? Math.min(Math.max(Math.round(rawScale), 10), 400) : 100;
  const texture =
    depth > 0
      ? {
        texture: {
          assetId: builtinTextureAssetId(defaults.texture?.pattern ?? 'canvas_weave'),
          depth,
          scale,
        },
      }
      : {};
  const rawNoise = dials.noise ?? defaults.noise ?? 0;
  const noiseAmount = Number.isFinite(rawNoise) ? Math.min(Math.max(rawNoise, 0), 1) : 0;
  const noise = noiseAmount > 0 ? ({ noise: { amount: noiseAmount } } as const) : {};
  return { ...wetEdgesLane, ...texture, ...noise };
}

/**
 * Stamp spacing (fraction of the diameter) for ANALYTIC dab tips. Bitmap tips
 * carry their own authored `spacing`; analytic tips have no texture whose
 * grain could suggest one, so the engine fixes a tight default — dense enough
 * that a low flow rebuilds a smooth soft edge through stamp overlaps (the
 * airbrush look depends on this density).
 */
export const DEFAULT_ANALYTIC_DAB_SPACING = 0.25;

/**
 * The dab coverage stroke's frozen payload params — the subset of the dab
 * engine's paint parameters the coverage producer consumes. The three
 * DEPOSITION modulations (wet edges / texture carve / noise dissolve) and the
 * two input-RESPONSE lanes coverage may arm (the pressure-transfer pair,
 * `transferFlow` / `transferOpacity` below) ride the definition's own
 * defaults unless the retouch dial overrides them (see
 * {@link dabStrokeParamsFromDefinition}). The third response lane, colour
 * dynamics, is deliberately absent from the interface: coverage consumers
 * read the alpha channel only, so per-stamp RGB re-tints must never arm
 * here.
 */
export interface DabStrokeCoverageParams {
  color: ColorValue;
  size: number;
  spacing: number;
  /** Registered bitmap tip asset; `undefined` = analytic soft-round tip mode. */
  tipAssetId: string | undefined;
  tipHardness?: number;
  tipAntiAliased?: boolean;
  flow: number;
  /** Dab wet edges (absent = off; the definition default unless the retouch dial overrides it). */
  wetEdges?: boolean;
  /**
   * Texture-carve dials (absent = off; the definition default unless the
   * retouch dial overrides it, the asset id resolved through the builtin
   * pattern-name convention). Same shape the `DabStrokeData.texture` payload
   * field carries.
   */
  texture?: {
    /** Registered pattern asset id (`brush.texture.<name>` convention). */
    readonly assetId: string;
    /** Carve depth 0..1 (0 = the multiply identity). */
    readonly depth: number;
    /** Pattern repeat scale in percent (10..400; 100 = one tile per 64 canvas px). */
    readonly scale: number;
  };
  /** Noise-dissolve fraction (absent = off; the definition default unless the retouch dial overrides it). */
  noise?: {
    /** Dissolve fraction 0..1: the pixel share below the threshold hash. */
    readonly amount: number;
  };
  /**
   * Pressure-transfer strength for the per-stamp FLOW lane, 0..1. PRESENT
   * ONLY WHEN ARMED (> 0): the retouch dial's value, else the definition's
   * own dynamic, else absent — so an unarmed coverage params object keeps
   * exactly the key set it carried before the transfer lanes existed.
   */
  transferFlow?: number;
  /**
   * Pressure-transfer strength for the accumulation CEILING, 0..1 (the
   * payload's `transferOpacity` lane, which the scene translator turns into
   * the engine's `transferCeiling` + parallel cap stream). Same
   * present-only-when-armed rule as `transferFlow`.
   */
  transferOpacity?: number;
  roundness: number;
  angleDeg: number;
  followDirection: boolean;
  sizeJitter: number;
  angleJitterDeg: number;
  scatter: number;
  stabilizer: number;
  pressureOpacity: boolean;
  airbrushDwell: boolean;
  seed: number;
}

/** Allocates the next deterministic per-stroke jitter seed for coverage strokes. */
export function nextCoverageStrokeSeed(): number {
  return ++coverageStrokeSeq;
}

/** Convenience re-export: the payload box type the stroke payloads carry. */
export type { StrokeBox };
