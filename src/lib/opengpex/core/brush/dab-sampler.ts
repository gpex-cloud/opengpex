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
 * dab-sampler.ts — the texture-stamp (dab) brush's pure instance sampler.
 *
 * Walks a stroke trajectory by ARC LENGTH and emits one stamp instance every
 * `spacing × size` px. Pure and deterministic: every jittered quantity derives
 * from a hash of (seed, stamp index), so the same input list always produces
 * byte-identical output — the live GPU preview and the CPU bitmap bake can
 * sample the same stream and land the same stamps (preview/commit parity),
 * and golden tests can pin the whole stream.
 *
 * ANGLE MODEL: each stamp is oriented by the tangent-follow policy. The raw
 * per-segment chord direction is jittery at hand speeds, so the tangent is
 * measured over a fixed ARC-LENGTH WINDOW (walking back and forward from the
 * stamp point until the window arc is consumed, then taking the window-end
 * chord) — the same smoothing model the vector extrude compute uses for
 * tangent-follow tips. On straight runs the windowed tangent is constant;
 * through a corner it rotates continuously, so adjacent stamps never snap.
 * When follow is off every stamp keeps the fixed base angle.
 *
 * @module core/brush/dab-sampler
 */

/** One input trajectory sample (canvas or layer-local px). */
export interface DabSamplePoint {
  readonly x: number;
  readonly y: number;
  /** 0..1 pen pressure; drives the per-stamp ink alpha lane. */
  readonly pressure?: number;
  /** Pre-composed per-point paint opacity multiplier (defaults to 1). */
  readonly alpha?: number;
  /**
   * Milliseconds since the stroke started. Optional: legacy trajectories
   * (and every non-airbrush consumer) carry no timestamps, and a time-less
   * stream derives ZERO dwell stamps — the pre-airbrush stream is
   * byte-identical to before.
   */
  readonly t?: number;
  /**
   * Marks this point as an airbrush DWELL tick: the pointer held still and
   * the gesture appended a station timestamp at the anchor position. Only a
   * zero-length segment whose LATER point carries this marker (with `t` on
   * both ends) derives dwell stamps; a bare duplicate point without the
   * marker derives none.
   */
  readonly dwell?: true;
}

/** One emitted stamp instance. Angle in radians. */
export interface DabStamp {
  readonly x: number;
  readonly y: number;
  /** Stamp rotation in radians (tangent + base angle when following). */
  readonly angle: number;
  /** Diameter multiplier after size jitter (1 = the configured diameter). */
  readonly scale: number;
  /** Per-stamp straight-alpha ink multiplier 0..1. */
  readonly alpha: number;
  /**
   * 0..1 raw pen pressure at the stamp — the accumulation-CEILING lane's
   * input. The rate lane does NOT read it: the per-stamp alpha is fully
   * composed at sampling time from the point alpha × flow × the
   * flow-transfer factor. Only the ceiling consumers (`transferCeilingOf` /
   * `packDabCapInstances`) re-read this value to derive the per-stamp
   * accumulation ceiling, so the ceiling dial can change semantics without
   * ever touching the packed ink stream.
   */
  readonly pressure: number;
  /** Deterministic per-stamp jitter seed (hash of stream seed + index). */
  readonly seed: number;
}

export interface DabSamplerOptions {
  /** Stamp spacing as a fraction of the tip diameter (0.02..2.0, clamped). */
  readonly spacing: number;
  /** Tip diameter at pressure 1, px (the spacing unit and jitter radius unit). */
  readonly size: number;
  /** Fixed base rotation in degrees (the tip's authored angle). */
  readonly baseAngleDeg?: number;
  /** Rotate each stamp along the smoothed local tangent before the base angle. */
  readonly followDirection?: boolean;
  /** Deterministic jitter stream seed (any u32-ish integer). */
  readonly seed: number;
  /** Diameter jitter amplitude 0..1 (0 = exact diameter every stamp). */
  readonly sizeJitter?: number;
  /** Rotation jitter amplitude in degrees (0 = exact policy angle). */
  readonly angleJitterDeg?: number;
  /**
   * Positional scatter amplitude as a fraction of the diameter (0 = on-path).
   * The offset direction is a full-circle uniform; the magnitude is uniform in
   * [0, scatter × size].
   */
  readonly scatter?: number;
  /**
   * Per-stamp ink fraction 0..1 ("flow"): every stamp's straight alpha is the
   * trajectory point's alpha multiplied by this. Overlapping stamps rebuild
   * full ink through the renderer's straight source-over accumulation, so a
   * low flow paints slowly and buildable while a flow of 1 reproduces the
   * legacy per-stamp alpha exactly (multiplication by 1 is exact).
   */
  readonly flow?: number;
  /**
   * Pressure-transfer strength for the per-stamp FLOW lane, 0..1 (0 = off).
   * When armed, every stamp's ink fraction is additionally scaled by
   * `mix(1, p, transferFlow)` where `p` is the RAW pen pressure interpolated
   * at the stamp's position — a separate lane from the point `alpha` (which
   * the pressureOpacity toggle composes): Transfer keeps responding to
   * pressure even with pressureOpacity off.
   */
  readonly transferFlow?: number;
}

/**
 * Arc-length window (px) over which the tangent is smoothed. Mirrors the
 * vector extrude's smoothing window so both engines feel the same through
 * corners. Large enough to swallow chord jitter, small enough to track
 * real curvature at typical brush sizes.
 */
export const DAB_TANGENT_SMOOTH_ARC_PX = 16;

/** Spacing bounds (fraction of the diameter) — pathological values clamp. */
export const DAB_SPACING_MIN = 0.02;
export const DAB_SPACING_MAX = 2.0;

/**
 * Dwell-stamp cadence for airbrush (`dynamics.airbrush`) brushes, in
 * milliseconds: while the pointer holds still, the gesture appends one
 * timestamped dwell tick roughly every interval and the sampler derives
 * `floor(dt / AIRBRUSH_DWELL_INTERVAL_MS)` stamps per tick, so the paint rate
 * stays interval-driven even when frames are late. This is a REAL-HAND-FEEL
 * tuning constant — recalibrate on device by spraying and judging buildup
 * speed, nothing else in the pipeline depends on its exact value.
 */
export const AIRBRUSH_DWELL_INTERVAL_MS = 50;

/**
 * A 32-bit integer hash (mulberry-style avalanche). Deterministic across
 * platforms (plain u32 arithmetic, no Math.random anywhere in this module).
 */
function hash2(a: number, b: number): number {
  let h = (a ^ 0x9e3779b9) >>> 0;
  h = (Math.imul(h ^ b, 0x85ebca6b) ^ (h >>> 13)) >>> 0;
  h = (Math.imul(h, 0xc2b2ae35) ^ (h >>> 16)) >>> 0;
  return h >>> 0;
}

/** Map a u32 hash to a uniform float in [0, 1). */
function unit(h: number): number {
  return h / 4294967296;
}

/**
 * Deterministic jitter stream shared with every consumer that must reproduce
 * the sampler's randomness off-stream (the Eraser's incremental StampEngine
 * draws stamps in move order but must stay seed-stable). Returns a uniform
 * float in [0, 1) for (seed, salt) — the same hash family the sampler uses.
 */
export function dabJitterUnit(seed: number, salt: number): number {
  return unit(hash2(seed, salt));
}

/**
 * Smoothed tangent direction at trajectory point `i`, measured over the
 * arc-length window: walk back and forward from `i` until each side has
 * consumed up to the window arc (capped by the trajectory ends), then return
 * the unit chord between the window ends. Degenerate (all points coincident)
 * falls back to +x. Mirrors the WGSL tangentAt model so the vector and dab
 * engines agree on what "the local direction" means.
 */
function smoothedTangentAt(points: readonly DabSamplePoint[], i: number): { x: number; y: number } {
  const n = points.length;
  let back = i;
  let backAcc = 0;
  while (back > 0 && backAcc < DAB_TANGENT_SMOOTH_ARC_PX) {
    backAcc += Math.hypot(points[back].x - points[back - 1].x, points[back].y - points[back - 1].y);
    back--;
  }
  let fwd = i;
  let fwdAcc = 0;
  while (fwd < n - 1 && fwdAcc < DAB_TANGENT_SMOOTH_ARC_PX) {
    fwdAcc += Math.hypot(points[fwd + 1].x - points[fwd].x, points[fwd + 1].y - points[fwd].y);
    fwd++;
  }
  const cx = points[fwd].x - points[back].x;
  const cy = points[fwd].y - points[back].y;
  const len = Math.hypot(cx, cy);
  if (len > 1e-6) return { x: cx / len, y: cy / len };
  return { x: 1, y: 0 };
}

/**
 * Sample the stamp stream along the trajectory.
 *
 * The FIRST stamp lands exactly on the first point (a tap must mark, even a
 * zero-length drag). Each later stamp advances exactly `step` px of arc length
 * from the previous stamp (carry kept across segment boundaries), so stamps are
 * equidistant along the path regardless of the input sampling density.
 *
 * AIRBRUSH DWELL: a zero-length segment whose later point is a `dwell` tick
 * with timestamps on BOTH ends derives `floor(dt / AIRBRUSH_DWELL_INTERVAL_MS)`
 * stamps stacked on the anchor position (the pointer is spraying while held
 * still), each at the point alpha × flow × the flow-transfer factor read from
 * the dwell point's own raw pressure. The arc-length carry is untouched by
 * a dwell, so motion after a hold resumes the spacing exactly where it paused.
 * Points without timestamps or without the dwell marker derive zero dwell
 * stamps — legacy streams are byte-identical to the pre-airbrush sampler.
 */
export function sampleDabStamps(
  points: readonly DabSamplePoint[],
  opts: DabSamplerOptions,
): DabStamp[] {
  const out: DabStamp[] = [];
  if (points.length === 0) return out;

  const spacing = Math.min(Math.max(opts.spacing, DAB_SPACING_MIN), DAB_SPACING_MAX);
  const step = Math.max(spacing * Math.max(opts.size, 1e-3), 1e-3);
  const baseAngle = ((opts.baseAngleDeg ?? 0) * Math.PI) / 180;
  const follow = opts.followDirection === true;
  const sizeJitter = Math.min(Math.max(opts.sizeJitter ?? 0, 0), 1);
  const angleJitter = Math.max(opts.angleJitterDeg ?? 0, 0);
  const scatter = Math.max(opts.scatter ?? 0, 0);
  const flow = Math.min(Math.max(opts.flow ?? 1, 0), 1);
  // Pressure-transfer strength (0 = off). `mix(1, p, amount)` at amount 0 is
  // exactly 1 for any finite pressure, so the disabled factor is a no-op and
  // the legacy stream is reproduced byte-for-byte (multiplication by 1).
  // NOTE: this is the RATE lane's only pressure dial — the former opacity
  // transfer moved to the accumulation-ceiling lane and every stamp carries
  // its raw pressure out of the sampler (`DabStamp.pressure`) for it.
  const transferFlow = Math.min(Math.max(opts.transferFlow ?? 0, 0), 1);
  // The transfer deposition factor for one stamp: raw pressure `p` pulled
  // toward 1 by the dial strength (`1 + (p - 1) * amount`, amount 0 = 1).
  const transferFactor = (p: number, amount: number): number => 1 + (p - 1) * amount;

  // Stamp 0: on the first point, tangent of the first window. `pressure` is
  // the stamp's raw pen pressure — carried through verbatim for the ceiling
  // lane, never mixed into the rate lane's alpha here.
  const emit = (
    index: number,
    x: number,
    y: number,
    tangentIdx: number,
    alpha: number,
    pressure: number,
  ): void => {
    const tangent = smoothedTangentAt(points, tangentIdx);
    const policyAngle = follow ? Math.atan2(tangent.y, tangent.x) + baseAngle : baseAngle;
    // Per-stamp jitter stream: three independent lanes off (seed, index).
    const s0 = hash2(opts.seed, index * 3);
    const s1 = hash2(opts.seed, index * 3 + 1);
    const s2 = hash2(opts.seed, index * 3 + 2);
    const scale = sizeJitter > 0 ? 1 + (unit(s0) * 2 - 1) * sizeJitter : 1;
    const angle = policyAngle + (angleJitter > 0 ? (unit(s1) * 2 - 1) * ((angleJitter * Math.PI) / 180) : 0);
    let sx = x;
    let sy = y;
    if (scatter > 0) {
      const theta = unit(s2) * Math.PI * 2;
      // Uniform-DISK sampling: the radius must be sqrt(uniform) so point
      // density stays constant per unit area. A linear radius biases density
      // ~1/r toward the path line — splats visibly pile on the centerline
      // instead of scattering naturally.
      const mag = Math.sqrt(unit(hash2(opts.seed, index * 3 + 7777))) * scatter * Math.max(opts.size, 1e-3);
      sx += Math.cos(theta) * mag;
      sy += Math.sin(theta) * mag;
    }
    out.push({ x: sx, y: sy, angle, scale, alpha, pressure, seed: hash2(opts.seed, index * 7 + 5) });
  };

  // Stamp 0 sits on the first point: its pressure is that point's own (a
  // pressure-less legacy point reads as full pressure = no transfer effect).
  const p0Pressure = points[0].pressure ?? 1;
  emit(
    0,
    points[0].x,
    points[0].y,
    0,
    (points[0].alpha ?? 1) * flow * transferFactor(p0Pressure, transferFlow),
    p0Pressure,
  );
  if (points.length === 1) return out;

  let stampIdx = 1;
  // Distance still owed before the next stamp fires (carry across segments).
  let carry = step;
  for (let i = 1; i < points.length; i++) {
    const ax = points[i - 1].x;
    const ay = points[i - 1].y;
    const bx = points[i].x;
    const by = points[i].y;
    const segLen = Math.hypot(bx - ax, by - ay);
    if (segLen < 1e-9) {
      // Airbrush dwell derivation (see the function doc). Both ends need
      // timestamps and the later point the dwell marker; anything else keeps
      // the legacy skip (a duplicate point paints nothing).
      const t0 = points[i - 1].t;
      const t1 = points[i].t;
      if (points[i].dwell === true && t0 !== undefined && t1 !== undefined) {
        const dwellCount = Math.max(0, Math.floor((t1 - t0) / AIRBRUSH_DWELL_INTERVAL_MS));
        // The dwell stamp's transfer factors come from the DWELL POINT's own
        // recorded raw pressure (the pointer held still — there is nothing to
        // interpolate along).
        const dwellPressure = points[i].pressure ?? 1;
        const dwellAlpha = (points[i].alpha ?? 1) * flow
          * transferFactor(dwellPressure, transferFlow);
        for (let k = 0; k < dwellCount; k++) {
          emit(stampIdx, bx, by, i, dwellAlpha, dwellPressure);
          stampIdx++;
        }
      }
      continue;
    }
    let traveled = 0;
    while (carry <= segLen - traveled + 1e-9) {
      traveled += carry;
      const t = traveled / segLen;
      const px = ax + (bx - ax) * t;
      const py = ay + (by - ay) * t;
      // Alpha interpolates along the segment like the vector width lane does,
      // then scales by flow (the per-stamp ink fraction) and by the flow
      // pressure-transfer factor. The transfer pressure interpolates through
      // the SAME lerp the alpha lane uses, but over the RAW pressure lane —
      // fully independent of the pressureOpacity toggle that composes `alpha`.
      // The interpolated raw pressure ALSO rides the stamp verbatim (`p`) so
      // the ceiling lane can derive the per-stamp accumulation ceiling from
      // exactly the pressure this deposit was sampled at.
      const a0 = points[i - 1].alpha ?? 1;
      const a1 = points[i].alpha ?? 1;
      const pr0 = points[i - 1].pressure ?? 1;
      const pr1 = points[i].pressure ?? 1;
      const p = pr0 + (pr1 - pr0) * t;
      emit(
        stampIdx,
        px,
        py,
        i,
        (a0 + (a1 - a0) * t) * flow * transferFactor(p, transferFlow),
        p,
      );
      stampIdx++;
      carry = step;
    }
    carry -= segLen - traveled;
  }
  return out;
}

/**
 * Pack a stamp stream into the GPU instance buffer layout the DabBrushRenderer
 * binds: [x, y, cos(angle), sin(angle), halfSize, alpha] per instance (24-byte
 * stride). `diameter` is the configured tip diameter (scale applied here).
 */
export function packDabInstances(stamps: readonly DabStamp[], diameter: number): Float32Array {
  const buf = new Float32Array(stamps.length * 6);
  for (let i = 0; i < stamps.length; i++) {
    const s = stamps[i];
    const base = i * 6;
    buf[base + 0] = s.x;
    buf[base + 1] = s.y;
    buf[base + 2] = Math.cos(s.angle);
    buf[base + 3] = Math.sin(s.angle);
    buf[base + 4] = (diameter * s.scale) / 2;
    buf[base + 5] = s.alpha;
  }
  return buf;
}

/**
 * The per-stamp ACCUMULATION CEILING for one stamp: the raw pen pressure
 * `pressure` pulled toward 1 by the ceiling dial `amount`
 * (`1 + (p - 1) * amount`, both inputs clamped into 0..1). This is the whole
 * ceiling-lane model — the dial no longer scales the per-stamp deposit rate
 * (that lane reads only `transferFlow`); instead each stamp's ink footprint
 * records this value into the stroke's cap map and the finished stroke's
 * accumulated alpha clamps to it, so light-pressure build-up converges to a
 * low ceiling and never exceeds it.
 *
 * BOUNDARIES: `amount` 0 returns exactly 1 for any pressure — the identity
 * that switches the ceiling path off (the byte baseline: the cap stream is
 * simply not produced while the dial reads 0). `amount` 1 with pressure 0
 * returns 0 — that stamp's region records a ZERO ceiling, so nothing can
 * accumulate there (the same outcome the retired rate-lane factor produced
 * at zero pressure). Out-of-range inputs clamp first, so a hostile payload
 * can never push a ceiling above 1 or below 0.
 */
export function transferCeilingOf(pressure: number, amount: number): number {
  const p = Math.min(Math.max(pressure, 0), 1);
  const a = Math.min(Math.max(amount, 0), 1);
  return 1 + (p - 1) * a;
}

/**
 * Pack the ceiling lane's instance buffer: the SAME 6-float layout as
 * {@link packDabInstances} — [x, y, cos(angle), sin(angle), halfSize,
 * ceiling] per instance — with the alpha slot replaced by the per-stamp
 * accumulation ceiling `transferCeilingOf(s.pressure, amount)`.
 *
 * GEOMETRY CONTRACT: the first five slots come from exactly the same
 * expressions as `packDabInstances` for the same (stamps, diameter), so the
 * two buffers' geometry/orientation lanes are byte-identical — the cap pass
 * reuses the ink pass's vertex stage to rasterize the same quads, and its
 * contour discard only carves the stamp's REAL ink footprint because the
 * cap quad coincides with it (a half-size or orientation drift would record
 * ceilings outside the ink or miss ink inside it). Callers re-base slots
 * 0/1 by the same box-origin shift applied to the ink stream.
 *
 * Produced only while the ceiling dial is armed (amount > 0); the off
 * baseline omits the whole stream (`DabParams.capInstances` absent).
 */
export function packDabCapInstances(
  stamps: readonly DabStamp[],
  diameter: number,
  amount: number,
): Float32Array {
  const buf = new Float32Array(stamps.length * 6);
  for (let i = 0; i < stamps.length; i++) {
    const s = stamps[i];
    const base = i * 6;
    buf[base + 0] = s.x;
    buf[base + 1] = s.y;
    buf[base + 2] = Math.cos(s.angle);
    buf[base + 3] = Math.sin(s.angle);
    buf[base + 4] = (diameter * s.scale) / 2;
    buf[base + 5] = transferCeilingOf(s.pressure, amount);
  }
  return buf;
}
