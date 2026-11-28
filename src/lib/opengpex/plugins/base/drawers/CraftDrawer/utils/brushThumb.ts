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

'use client';

import type { BrushDefinition } from '@opengpex/editor/core/types/brush';

/**
 * brushThumb.ts — Canvas2D brush thumbnail painter, rendered with the SAME per-pixel semantics as the
 * GPU stroke pipeline so the five factory brushes actually read differently:
 *
 * - The S-curve is sampled into a polyline whose radius follows the real
 *   taper envelope (sin^1.6 head / sin^2.2 tail, 0.06 tip floor — the same
 *   curve family as `BrushOverlay/geometry.ts applyTaper`).
 * - Every pixel computes the minimum normalized tip distance `dn` across the
 *   polyline, in the local tip frame (flat tips: rotate to the segment
 *   tangent + tip angle, divide the minor axis by roundness). Coverage is
 *   then `1 - smoothstep(hardness, 1, dn)` for AA tips (the GPU formula) and
 *   a binary `dn <= 1` for AA-off tips — taking the MINIMUM dn over segments
 *   reproduces the pipeline's MAX-blend union, so overlapping dabs never
 *   accumulate into a solid blob.
 * - Pixel Pencil additionally snaps the query grid, so its binary edge is a
 *   visibly stepped (pixelated) boundary instead of Canvas2D's always-AA path.
 * - Defaults' opacity participates (Soft Airbrush draws at 0.6), and the
 *   buffer is rendered at devicePixelRatio for crisp Retina output.
 */

const THUMB_INK_R = 113;
const THUMB_INK_G = 113;
const THUMB_INK_B = 122;

const CURVE_SAMPLES = 40;
/** Half-stroke width range in CSS px (log-mapped from defaults.size). */
const HALF_WIDTH_MIN = 1.5;
const HALF_WIDTH_MAX = 6.5;
/** Query-grid snap for binary (AA-off) tips — the visible "pixel" step. */
const PIXEL_SNAP = 2;

/** Sample the fixed S-curve at parameter t (0..1). */
function curvePoint(t: number): { x: number; y: number } {
  const p0 = { x: 0.1, y: 0.78 };
  const p1 = { x: 0.45, y: 0.78 };
  const p2 = { x: 0.55, y: 0.22 };
  const p3 = { x: 0.9, y: 0.22 };
  const u = 1 - t;
  const a = u * u * u;
  const b = 3 * u * u * t;
  const c = 3 * u * t * t;
  const d = t * t * t;
  return {
    x: a * p0.x + b * p1.x + c * p2.x + d * p3.x,
    y: a * p0.y + b * p1.y + c * p2.y + d * p3.y,
  };
}

/** The real taper family: sin^power ramps with a findable tip floor. */
const TAPER_HEAD_POWER = 1.6;
const TAPER_TAIL_POWER = 2.2;
const TAPER_TIP_FLOOR = 0.06;

function taperFactor(t: number, taperStart: number, taperEnd: number): number {
  let f = 1;
  if (taperStart > 0 && t < taperStart) {
    f = Math.min(f, Math.max(Math.sin((t / taperStart) * (Math.PI / 2)) ** TAPER_HEAD_POWER, TAPER_TIP_FLOOR));
  }
  if (taperEnd > 0 && t > 1 - taperEnd) {
    const u = (1 - t) / taperEnd;
    f = Math.min(f, Math.max(Math.sin(u * (Math.PI / 2)) ** TAPER_TAIL_POWER, TAPER_TIP_FLOOR));
  }
  return f;
}

/** Defaults' size → thumbnail half width, log-mapped and clamped (a 4px
 *  pencil and a 500px airbrush differ 100×; direct scaling would vanish or
 *  overflow a 20px canvas, so only the ORDER OF MAGNITUDE is shown). */
function baseHalfWidth(size: number | undefined): number {
  const s = Math.max(size ?? 12, 1);
  const t = Math.min(Math.max(Math.log(s / 4) / Math.log(500 / 4), 0), 1);
  return HALF_WIDTH_MIN + (HALF_WIDTH_MAX - HALF_WIDTH_MIN) * t;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.min(Math.max((x - edge0) / (edge1 - edge0), 0), 1);
  return t * t * (3 - 2 * t);
}

interface StrokeSample {
  /** Center in CSS px. */
  x: number;
  y: number;
  /** Local tip frame angle (radians). */
  angle: number;
  /** Tip half width at this sample (taper applied), CSS px. */
  halfWidth: number;
}

/** Build the polyline samples: position + local tip frame + tapered radius. */
function buildSamples(def: BrushDefinition, width: number, height: number): StrokeSample[] {
  const tip = def.tip.kind === 'analytic'
    ? def.tip
    : // Bitmap tips arrive with the dab engine (Stage 3): round AA placeholder.
      { kind: 'analytic' as const, roundness: 1, angleDeg: 0, followDirection: false, hardness: 1, antiAliased: true };
  const halfWidth = baseHalfWidth(def.defaults.size);
  const dynamics = def.defaults.dynamics;

  const samples: StrokeSample[] = [];
  let prev: { x: number; y: number } | null = null;
  for (let i = 0; i <= CURVE_SAMPLES; i++) {
    const t = i / CURVE_SAMPLES;
    const point = curvePoint(t);
    const tangent = prev
      ? Math.atan2(point.y - prev.y, point.x - prev.x)
      : 0;
    const angleDeg = tip.followDirection ? (tangent * 180) / Math.PI + tip.angleDeg : tip.angleDeg;
    samples.push({
      x: point.x * width,
      y: point.y * height,
      angle: (angleDeg * Math.PI) / 180,
      halfWidth: halfWidth * taperFactor(t, dynamics.taperStart, dynamics.taperEnd),
    });
    prev = point;
  }
  return samples;
}

/**
 * Paint the thumbnail for one brush definition into a canvas context, using
 * a brute-force distance-field rasterization (a 60×24 CSS px canvas is a few
 * thousand pixels × ~40 segments — trivially cheap per redraw).
 */
export function paintBrushThumb(
  ctx: CanvasRenderingContext2D,
  def: BrushDefinition,
  cssWidth: number,
  cssHeight: number,
): void {
  const dpr = Math.min(Math.max(window.devicePixelRatio || 1, 1), 3);
  const bufWidth = Math.max(1, Math.round(cssWidth * dpr));
  const bufHeight = Math.max(1, Math.round(cssHeight * dpr));
  const canvas = ctx.canvas;
  if (canvas.width !== bufWidth || canvas.height !== bufHeight) {
    canvas.width = bufWidth;
    canvas.height = bufHeight;
  }

  const tip = def.tip.kind === 'analytic'
    ? def.tip
    : { kind: 'analytic' as const, roundness: 1, angleDeg: 0, followDirection: false, hardness: 1, antiAliased: true };
  const samples = buildSamples(def, cssWidth, cssHeight);
  const opacity = Math.min(Math.max(def.defaults.opacity ?? 1, 0), 1);
  // Normalized AA edge width (~1 CSS px in dn units at the widest sample).
  const aaFade = tip.antiAliased ? 1.5 / (baseHalfWidth(def.defaults.size) * 2) : 0;
  const binary = !tip.antiAliased;
  const invRoundness = 1 / Math.min(Math.max(tip.roundness, 0.05), 1);

  const image = ctx.createImageData(bufWidth, bufHeight);
  const data = image.data;

  for (let py = 0; py < bufHeight; py++) {
    for (let px = 0; px < bufWidth; px++) {
      // Binary tips snap the query grid so the edge reads as pixel steps.
      const x = binary
        ? (Math.round((px / dpr) / PIXEL_SNAP) * PIXEL_SNAP)
        : px / dpr;
      const y = binary
        ? (Math.round((py / dpr) / PIXEL_SNAP) * PIXEL_SNAP)
        : py / dpr;

      // MIN normalized distance over segments == MAX-blend coverage union.
      let minDn = Infinity;
      for (let i = 1; i < samples.length; i++) {
        const a = samples[i - 1];
        const b = samples[i];
        // Project the pixel onto the segment; interpolate radius/taper there.
        const bax = b.x - a.x;
        const bay = b.y - a.y;
        const denom = bax * bax + bay * bay;
        let t = denom > 1e-6 ? ((x - a.x) * bax + (y - a.y) * bay) / denom : 0;
        t = Math.min(Math.max(t, 0), 1);
        const cx = a.x + bax * t;
        const cy = a.y + bay * t;
        const angle = a.angle;
        const r = Math.max(a.halfWidth + (b.halfWidth - a.halfWidth) * t, 0.15);
        // Distance in the local tip frame: rotate by -angle, squash minor axis.
        const dx = x - cx;
        const dy = y - cy;
        const cos = Math.cos(angle);
        const sin = Math.sin(angle);
        const lx = dx * cos + dy * sin;
        const ly = (-dx * sin + dy * cos) * invRoundness;
        const dn = Math.sqrt(lx * lx + ly * ly) / r;
        if (dn < minDn) minDn = dn;
      }

      // GPU coverage semantics: 1 - smoothstep(hardness, 1, dn) for AA tips,
      // binary threshold for AA-off tips (already grid-snapped above).
      let coverage = binary
        ? (minDn <= 1 ? 1 : 0)
        : 1 - smoothstep(Math.min(tip.hardness, 1 - aaFade), 1, minDn);
      if (coverage <= 0) continue;
      coverage *= opacity;

      const idx = (py * bufWidth + px) * 4;
      data[idx] = THUMB_INK_R;
      data[idx + 1] = THUMB_INK_G;
      data[idx + 2] = THUMB_INK_B;
      data[idx + 3] = Math.round(coverage * 255);
    }
  }

  ctx.putImageData(image, 0, 0);
}

/** Small canvas that (re)paints the thumbnail whenever the definition changes. */
