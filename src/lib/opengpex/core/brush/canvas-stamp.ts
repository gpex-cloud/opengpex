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

import type { Point2D } from '@opengpex/editor/core/types';
import { dabJitterUnit, DAB_SPACING_MAX, DAB_SPACING_MIN } from '@opengpex/editor/core/brush/dab-sampler';

/**
 * Texture-stamp dab source (Batch 3b): when the ACTIVE eraser-slot brush is a
 * dab-engine definition, the pre-rendered dab comes from the registered
 * grayscale tip bitmap instead of the analytic radial gradient, at the
 * definition's spacing, with deterministic per-stamp jitter. All fields
 * optional except the decoded bitmap (callers fall back to the analytic dab
 * while the bitmap is still decoding).
 */
export interface TexturedDabSource {
  bitmap: ImageBitmap;
  /** Stamp spacing as a fraction of the diameter (clamped to sampler bounds). */
  spacing: number;
  sizeJitter?: number;
  angleJitterDeg?: number;
  scatter?: number;
  seed: number;
}

// ─── StampEngine ───────────────────────────────────────────────────────────────

/**
 * StampEngine: Encapsulates a pre-rendered brush dab and provides stamping along paths.
 *
 * Usage:
 * 1. Create at stroke start with brush parameters
 * 2. Call stampAt() for the initial point
 * 3. Call stampAlongPath() for smooth segments (handles spacing automatically)
 */
export class StampEngine {
  /** Pre-rendered brush dab (full opacity, gradient baked in) */
  private readonly dab: OffscreenCanvas;
  private readonly radius: number;
  private readonly opacity: number;
  /** Frozen flat-tip shape; null = round dab (unrotated hot path). */
  private readonly tip: DabTipShape | null;
  /** Base tip rotation in radians (pre-computed once per stroke). */
  private readonly tipAngleRad: number;
  /** Texture-stamp source; null = analytic dab (legacy path, zero jitter). */
  private readonly textured: TexturedDabSource | null;
  /** Max diameter multiplier the jitter can reach (dirty-rect safety bound). */
  private readonly maxScale: number;
  /** Per-stamp jitter stream position (increments on every emitted stamp). */
  private stampIndex = 0;

  /** Stamp spacing state (mutable, updated by stampAlongPath) */
  lastStampX = 0;
  lastStampY = 0;
  accDistance = 0;
  readonly stampSpacing: number;

  /** Dirty rect tracking — tracks the bounding box of all stamped pixels */
  dirtyMinX = Infinity;
  dirtyMinY = Infinity;
  dirtyMaxX = -Infinity;
  dirtyMaxY = -Infinity;

  /**
   * @param size Brush diameter in pixels
   * @param hardness Hardness 0-100
   * @param color Brush color (hex format, e.g. '#FF0000')
   * @param opacity Opacity 0-100
   * @param binaryDab Threshold the dab alpha to {0,1} (hard masks)
   * @param tip Optional flat-tip shape (squash + base rotation)
   * @param textured Optional texture-stamp source — when present the dab is
   *        rendered from the registered tip bitmap and stamps carry
   *        deterministic size/angle/scatter jitter (Batch 3b)
   */
  constructor(
    size: number,
    hardness: number,
    color: string,
    opacity: number,
    binaryDab = false,
    tip?: DabTipShape,
    textured?: TexturedDabSource,
  ) {
    this.radius = size / 2;
    this.opacity = opacity / 100;
    this.textured = textured ?? null;
    this.tip = tip && tip.roundness < 1 ? tip : null;
    this.tipAngleRad = ((this.tip ? this.tip.angleDeg : 0) * Math.PI) / 180;
    if (textured) {
      const spacing = Math.min(Math.max(textured.spacing, DAB_SPACING_MIN), DAB_SPACING_MAX);
      this.stampSpacing = Math.max(size * spacing, 1);
      this.maxScale = 1 + Math.min(Math.max(textured.sizeJitter ?? 0, 0), 1);
      this.dab = createTexturedDab(size, binaryDab, textured.bitmap, tip);
    } else {
      this.stampSpacing = Math.max(size * 0.15, 1);
      this.maxScale = 1;
      this.dab = createDab(size, hardness, color, binaryDab, tip);
    }
  }

  /**
   * One stamp's jitter triple, derived deterministically from (seed, index):
   * [diameter multiplier, extra rotation in radians, scatter distance in px].
   * All zeros when no texture source is configured.
   */
  private jitterFor(index: number): { scale: number; angle: number; offset: number; theta: number } {
    const t = this.textured;
    if (!t) return { scale: 1, angle: 0, offset: 0, theta: 0 };
    const sizeJitter = Math.min(Math.max(t.sizeJitter ?? 0, 0), 1);
    const angleJitter = Math.max(t.angleJitterDeg ?? 0, 0);
    const scatter = Math.max(t.scatter ?? 0, 0);
    return {
      scale: sizeJitter > 0 ? 1 + (dabJitterUnit(t.seed, index * 3) * 2 - 1) * sizeJitter : 1,
      angle: angleJitter > 0 ? (dabJitterUnit(t.seed, index * 3 + 1) * 2 - 1) * ((angleJitter * Math.PI) / 180) : 0,
      // sqrt(uniform) radius: uniform-DISK density (same fix as the dab
      // sampler) — a linear radius piles stamps on the path line.
      offset: scatter > 0 ? Math.sqrt(dabJitterUnit(t.seed, index * 3 + 2)) * scatter * this.radius * 2 : 0,
      theta: scatter > 0 ? dabJitterUnit(t.seed, index * 3 + 7777) * Math.PI * 2 : 0,
    };
  }

  /**
   * Returns the dirty rect (bounding box of all stamps placed so far).
   * Returns null if no stamps have been placed.
   */
  getDirtyRect(): { x: number; y: number; w: number; h: number } | null {
    if (this.dirtyMinX > this.dirtyMaxX) return null;
    return {
      x: Math.floor(this.dirtyMinX),
      y: Math.floor(this.dirtyMinY),
      w: Math.ceil(this.dirtyMaxX) - Math.floor(this.dirtyMinX),
      h: Math.ceil(this.dirtyMaxY) - Math.floor(this.dirtyMinY),
    };
  }

  /**
   * Stamps the pre-rendered dab at a single position.
   *
   * Caller is responsible for setting globalCompositeOperation before calling.
   * This method only sets globalAlpha.
   */
  stampAt(ctx: OffscreenCanvasRenderingContext2D, x: number, y: number): void {
    ctx.globalAlpha = this.opacity;
    const j = this.jitterFor(this.stampIndex++);
    const ox = x + Math.cos(j.theta) * j.offset;
    const oy = y + Math.sin(j.theta) * j.offset;
    if (this.tip || this.textured) {
      // Flat tip / textured stamp, single point: no segment direction exists
      // yet, so the base tip angle applies as-is (tangent-follow only kicks
      // in along a path); jitter rides on top of it.
      this.drawDabRotated(ctx, ox, oy, this.tipAngleRad + j.angle, j.scale);
    } else {
      ctx.drawImage(this.dab, ox - this.radius, oy - this.radius);
    }
    this.expandDirty(ox, oy, this.textured ? j.scale : 1);
  }

  /** Blit the pre-rendered dab rotated by angleRad and scaled by `scale`
   *  around its center. The dab is square (size × size) and the ellipse stays
   *  inside the inscribed circle, so rotation alone leaves the dirty
   *  footprint unchanged; a jitter scale > 1 expands it (tracked by the
   *  caller through the scaled radius). */
  private drawDabRotated(
    ctx: OffscreenCanvasRenderingContext2D,
    x: number,
    y: number,
    angleRad: number,
    scale = 1,
  ): void {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(angleRad);
    const r = this.radius * scale;
    ctx.drawImage(this.dab, -r, -r, r * 2, r * 2);
    ctx.restore();
  }

  /**
   * Stamps along a smooth path at spacing intervals.
   *
   * Starts from lastStampX/Y, placing stamps along points path at spacing intervals.
   * Updates lastStampX/Y and accDistance (mutable state).
   *
   * Caller is responsible for setting globalCompositeOperation + globalAlpha context.
   *
   * @param ctx Target drawing context
   * @param points Smooth path point sequence (from Catmull-Rom interpolation)
   */
  stampAlongPath(ctx: OffscreenCanvasRenderingContext2D, points: Point2D[]): void {
    const { stampSpacing, radius, opacity } = this;
    let { lastStampX, lastStampY, accDistance } = this;

    // Local dirty tracking (batch-expand at end to avoid per-stamp method call overhead)
    let localMinX = this.dirtyMinX;
    let localMinY = this.dirtyMinY;
    let localMaxX = this.dirtyMaxX;
    let localMaxY = this.dirtyMaxY;

    // Set alpha once for the entire batch (avoids per-stamp overhead)
    ctx.globalAlpha = opacity;

    // Flat-tip stamping: the dab is rotated per stamp. With tangent-follow the
    // stamp angle is the local segment direction plus the base tip angle; with
    // a fixed angle every stamp shares the base rotation. The round-tip hot
    // path below stays branch-free as before.
    const tip = this.tip;
    const follow = tip ? tip.followDirection : false;
    const baseAngle = this.tipAngleRad;

    for (let i = 0; i < points.length; i++) {
      const pt = points[i];
      const dx = pt.x - lastStampX;
      const dy = pt.y - lastStampY;
      const segDist = Math.sqrt(dx * dx + dy * dy);

      if (segDist < 0.001) continue;

      // Unit vector along the segment direction
      const invDist = 1 / segDist;
      const ux = dx * invDist;
      const uy = dy * invDist;

      let remaining = segDist;
      let distToNext = stampSpacing - accDistance;

      while (remaining >= distToNext) {
        // Advance to the next stamp position
        lastStampX += ux * distToNext;
        lastStampY += uy * distToNext;
        remaining -= distToNext;

        // Deterministic per-stamp jitter (texture source only; identity when
        // absent) — scatter offsets the center, angle rides on the policy
        // rotation, scale grows the footprint.
        const j = this.jitterFor(this.stampIndex++);
        const sx = lastStampX + Math.cos(j.theta) * j.offset;
        const sy = lastStampY + Math.sin(j.theta) * j.offset;

        // Single blit — the hot path. Flat tips and textured stamps pay a
        // transform per stamp; round analytic tips keep the unrotated
        // drawImage fast path.
        if (tip || this.textured) {
          this.drawDabRotated(
            ctx,
            sx,
            sy,
            (follow ? Math.atan2(uy, ux) + baseAngle : baseAngle) + j.angle,
            j.scale,
          );
        } else {
          ctx.drawImage(this.dab, sx - radius, sy - radius);
        }

        // Expand dirty rect (inlined for hot path performance; the radius
        // scales with the jitter multiplier)
        const r = radius * j.scale;
        const left = sx - r;
        const top = sy - r;
        const right = sx + r;
        const bottom = sy + r;
        if (left < localMinX) localMinX = left;
        if (top < localMinY) localMinY = top;
        if (right > localMaxX) localMaxX = right;
        if (bottom > localMaxY) localMaxY = bottom;

        accDistance = 0;
        distToNext = stampSpacing;
      }

      // Consume remaining distance (less than spacing, accumulated to next time)
      lastStampX += ux * remaining;
      lastStampY += uy * remaining;
      accDistance += remaining;
    }

    // Write back mutable state
    this.lastStampX = lastStampX;
    this.lastStampY = lastStampY;
    this.accDistance = accDistance;
    this.dirtyMinX = localMinX;
    this.dirtyMinY = localMinY;
    this.dirtyMaxX = localMaxX;
    this.dirtyMaxY = localMaxY;
  }

  // ─── Private ─────────────────────────────────────────────────────────────────

  /** Expand dirty rect to include a stamp centered at (x, y), scaled by the
   *  stamp's jitter multiplier (1 for analytic dabs). */
  private expandDirty(x: number, y: number, scale = 1): void {
    const r = this.radius * scale;
    const left = x - r;
    const top = y - r;
    const right = x + r;
    const bottom = y + r;
    if (left < this.dirtyMinX) this.dirtyMinX = left;
    if (top < this.dirtyMinY) this.dirtyMinY = top;
    if (right > this.dirtyMaxX) this.dirtyMaxX = right;
    if (bottom > this.dirtyMaxY) this.dirtyMaxY = bottom;
  }
}

// ─── Dab Creation ──────────────────────────────────────────────────────────────

/**
 * Creates a pre-rendered dab from a REGISTERED TIP BITMAP (texture-stamp
 * brush): the grayscale tip (white rgb, density in alpha) is drawn into the
 * size × size dab square — squashed by the tip roundness and rotated by the
 * tip angle exactly like the analytic flat-tip branch — and binarized under
 * the same hard-mask 0.5 threshold. Shape-blind to the source: a grainy
 * texture binarizes to its own speckle support, which keeps dest-out
 * idempotent under repeated hard stamps (see createDab's note).
 */
function createTexturedDab(
  size: number,
  binaryDab: boolean,
  bitmap: ImageBitmap,
  tip?: DabTipShape,
): OffscreenCanvas {
  const canvasSize = Math.max(Math.ceil(size), 1);
  const canvas = new OffscreenCanvas(canvasSize, canvasSize);
  const ctx = canvas.getContext('2d')!;
  const radius = size / 2;
  const flat = !!tip && tip.roundness < 1;
  if (flat) {
    ctx.save();
    ctx.translate(canvasSize / 2, canvasSize / 2);
    ctx.rotate((tip!.angleDeg * Math.PI) / 180);
    ctx.scale(1, Math.max(tip!.roundness, 0.05));
    ctx.drawImage(bitmap, -radius, -radius, radius * 2, radius * 2);
    ctx.restore();
  } else {
    ctx.drawImage(bitmap, 0, 0, canvasSize, canvasSize);
  }

  if (binaryDab && typeof ctx.getImageData === 'function') {
    const img = ctx.getImageData(0, 0, canvasSize, canvasSize);
    const data = img.data;
    for (let i = 3; i < data.length; i += 4) {
      data[i] = data[i] >= 128 ? 255 : 0;
    }
    ctx.putImageData(img, 0, 0);
  }
  return canvas;
}

/** Tip shape for a flat/calligraphic dab (mirrors `StrokeData.tip`). */
export interface DabTipShape {
  /** Minor-to-major axis ratio, 0.05..1 (1 = circle). */
  roundness: number;
  /** Base tip rotation in degrees (0..180). */
  angleDeg: number;
  /** Rotate the tip along the stamp direction instead of staying fixed. */
  followDirection: boolean;
}

/**
 * Creates a pre-rendered brush dab (stamp shape) as an OffscreenCanvas.
 *
 * The dab is rendered at full alpha (opacity = 1). Actual brush opacity is applied
 * via ctx.globalAlpha during stamping. This allows the same dab to be reused
 * if only opacity changes (not currently exploited but ready for future use).
 *
 * With a tip shape the dab is a ROTATED ELLIPSE (major axis = size, minor
 * axis = size × roundness) so a flat eraser tip is visually consistent with
 * the vector brush renderer's elliptical distance field. The dab always fits
 * inside the size × size square (major radius = size/2), so downstream dirty
 * tracking needs no change. The hard-mask binarization below is shape-blind:
 * it thresholds whatever alpha the ellipse produced.
 *
 * @param size Brush diameter (major axis) in pixels
 * @param hardness Hardness 0-100
 * @param color Brush color hex
 * @param binaryDab Threshold the rendered dab's alpha to {0,1} (hard masks)
 * @param tip Optional flat-tip shape; omitted/undefined = round dab
 * @returns OffscreenCanvas containing the dab (size × size pixels)
 */
function createDab(
  size: number,
  hardness: number,
  color: string,
  binaryDab = false,
  tip?: DabTipShape,
): OffscreenCanvas {
  // Ensure minimum size of 1px (avoid 0-size canvas)
  const canvasSize = Math.max(Math.ceil(size), 1);
  const canvas = new OffscreenCanvas(canvasSize, canvasSize);
  const ctx = canvas.getContext('2d')!;
  const radius = size / 2;
  const cx = canvasSize / 2;
  const cy = canvasSize / 2;

  // Flat tip: draw the unit circle in a transformed frame — rotate by the tip
  // angle, then squash the y axis by roundness. Transforming the context (not
  // the path) also distorts the radial gradient correctly into the ellipse.
  const flat = !!tip && tip.roundness < 1;
  if (flat) {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate((tip!.angleDeg * Math.PI) / 180);
    ctx.scale(1, Math.max(tip!.roundness, 0.05));
  }
  const drawCx = flat ? 0 : cx;
  const drawCy = flat ? 0 : cy;

  if (hardness >= 99) {
    // Hard brush: solid circle (fast path)
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(drawCx, drawCy, radius, 0, Math.PI * 2);
    ctx.fill();
  } else {
    // Soft brush: radial gradient
    const innerRadius = Math.max(radius * (hardness / 100), 0.1);
    const gradient = ctx.createRadialGradient(drawCx, drawCy, innerRadius, drawCx, drawCy, radius);
    gradient.addColorStop(0, colorWithAlpha(color, 1));
    gradient.addColorStop(1, colorWithAlpha(color, 0));

    ctx.fillStyle = gradient;
    ctx.beginPath();
    ctx.arc(drawCx, drawCy, radius, 0, Math.PI * 2);
    ctx.fill();
  }

  if (flat) ctx.restore();

    // Environment guard: every WebGPU-capable browser implements getImageData
    // on OffscreenCanvas2D; minimal test doubles may not — skip binarization
    // there (irrelevant to what those tests assert).
    if (binaryDab && typeof ctx.getImageData === 'function') {
    // HARD-MASK IDEMPOTENCE — why the dab must be binary:
    // dest-out accumulates multiplicatively (`α ← α·(1−dab)`). With an
    // antialiased dab, every re-stamp of the IDENTICAL dab re-multiplies the
    // edge ramp, so the GPU's hard-edge 0.5 threshold boundary walks outward
    // across the ramp each click (0.5 → 0.293 → 0.129 contours…) — repeated
    // clicks at one spot visibly GROW the hole. A binary dab makes dest-out
    // idempotent (`α ← 0` or `α ← α`): the erased region is exactly the dab's
    // support, pixel-stable across any number of stamps. The 0.5 cut of the
    // same rasterizer matches the edge the GPU threshold was already showing,
    // so the rendered shape is unchanged.
    const img = ctx.getImageData(0, 0, canvasSize, canvasSize);
    const data = img.data;
    for (let i = 3; i < data.length; i += 4) {
      data[i] = data[i] >= 128 ? 255 : 0;
    }
    ctx.putImageData(img, 0, 0);
  }

  return canvas;
}

/**
 * Parses hex color to rgba string (with specified alpha).
 * Used to create correct radial gradient stops.
 */
function colorWithAlpha(hexColor: string, alpha: number): string {
  const hex = hexColor.startsWith('#') ? hexColor.slice(1) : hexColor;
  const r = parseInt(hex.slice(0, 2), 16) || 0;
  const g = parseInt(hex.slice(2, 4), 16) || 0;
  const b = parseInt(hex.slice(4, 6), 16) || 0;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}
