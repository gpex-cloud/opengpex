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

import type { Frame, LocalPolygon } from '@opengpex/editor/core/types';
import type { LayerService } from '@opengpex/editor/core/layer/types';
import type { BakeRequest } from '../types';
import { ArcLengthFollower } from '../shared/follow';
import { BaseTiledStrokeSession } from '../shared/baseSession';
import { RETOUCH_HARD_SPACING_RATIO, RETOUCH_SPACING_RATIO, type Point2D } from '../types';
import { cloneStamp } from './cloneKernel';
import { beginCloneStroke, getCloneOriginFor } from './cloneSource';
import type { CloneSourceSurface, IntRect } from './sourceSurface';

export interface CloneSessionConfig {
  readonly brushDiameter: number;
  readonly hardness?: number;
  readonly cloneSource: Point2D;
  readonly cloneFrameId?: string;
  readonly canvasSize: { w: number; h: number };
  readonly layers: LayerService;
  /** The incremental GPU source surface (ROI capture + LRU cache + throttle). */
  readonly sourceSurface: CloneSourceSurface;
  readonly tipFootprint?: { data: Float32Array; side: number };
}

/**
 * Aligned clone-stamp stroke session sampling from a user-picked source
 * anchor. Source sampling is per-rect and 1:1: each stamp asks the
 * {@link CloneSourceSurface} for its sample rectangle; a cache miss queues
 * the stamp (in stroke order) behind an ROI capture, and the queue drains
 * strictly from the head so source-over layering stays true to the stroke.
 */
export class CloneStrokeSession extends BaseTiledStrokeSession {
  private readonly config: CloneSessionConfig;
  private strokeStart: Point2D | null = null;
  /** Stamps awaiting their source window, in emission order. */
  private readonly pendingStamps: Point2D[] = [];

  constructor(
    config: CloneSessionConfig,
    confinement: LocalPolygon | null = null,
  ) {
    const hard = (config.hardness ?? 75) / 100 >= 0.9;
    const ratio = hard ? RETOUCH_HARD_SPACING_RATIO : RETOUCH_SPACING_RATIO;
    const follower = new ArcLengthFollower(Math.max(1, config.brushDiameter * ratio));
    super(
      {
        mode: 'clone',
        canvasSize: config.canvasSize,
        layers: config.layers,
        // Incremental ROI capture is always 1:1 document pixels — no
        // sample-space rescaling anywhere in this session.
        sampleScale: 1,
      },
      // No global source window: the per-rect surface owns source readiness.
      Promise.resolve(null),
      confinement,
      follower,
    );
    this.config = config;
    // Every capture landing drains head-ordered stamps whose source landed.
    config.sourceSurface.setOnBlocksReady(() => this.drainPendingStamps());
  }

  protected override isSourceReady(): boolean {
    // The clone source is never globally "ready" or "absent" — each stamp's
    // sample rectangle is either cached (draw now) or queued behind an ROI
    // capture (drain in order when it lands). Bypassing the base's global
    // window gate is what keeps clone latency proportional to one capture,
    // not to a whole-canvas snapshot.
    return true;
  }

  protected override onBeforeBegin(point: Point2D): void {
    const frameId = this.config.cloneFrameId ?? '';
    beginCloneStroke(frameId, point);
    this.strokeStart = getCloneOriginFor(frameId) ?? { x: point.x, y: point.y };
  }

  protected stampAt(cx: number, cy: number): void {
    const { cloneSource, hardness, sourceSurface } = this.config;
    const radius = this.config.brushDiameter / 2;
    if ((hardness ?? 75) / 100 >= 0.9) {
      cx = Math.round(cx);
      cy = Math.round(cy);
    }

    if (this.outsideConfinement(cx, cy, radius)) return;

    const start = this.strokeStart ?? { x: cx, y: cy };
    const srcX = cloneSource.x + (cx - start.x);
    const srcY = cloneSource.y + (cy - start.y);
    const rect = this.sampleRectFor(srcX, srcY, radius);
    if (rect.w <= 0 || rect.h <= 0) return; // sample window entirely off-canvas

    const window = sourceSurface.query(rect);
    // Order discipline: a stamp draws immediately ONLY when its source is
    // resident AND no older stamp is still queued — drawing over a pending
    // predecessor would let later source-over content land underneath it.
    if (window && this.pendingStamps.length === 0) {
      this.emitStamp(window, cx, cy, srcX, srcY, radius);
      return;
    }

    // Source not resident (or older stamps pending): register the ROI capture
    // if needed, queue the stamp, and drain whatever the head can release —
    // still strictly in stroke order.
    if (!window) {
      sourceSurface.request(rect, radius * radius * 4);
    }
    this.pendingStamps.push({ x: cx, y: cy });
    this.drainPendingStamps();
  }

  /**
   * The stamp's captured window: ONLY the SAMPLE square (floored/ceiled onto
   * whole pixels, clamped to the canvas) plus the capture margin the surface
   * adds for neighbor reuse. The destination grid needs no pixels — the
   * kernel takes an explicit `destBounds` (the document canvas) so the
   * captured window stays a small, constant-size ROI no matter how far the
   * landing site sits from the source; a union window would have made one
   * far-offset stamp read back an (|Δ|+2r)² region — snapshot economics
   * sneaking back in through the boundary check.
   */
  private sampleRectFor(srcX: number, srcY: number, radius: number): IntRect {
    const half = Math.ceil(radius);
    const x0 = Math.floor(srcX - half);
    const y0 = Math.floor(srcY - half);
    const x1 = Math.ceil(srcX + half);
    const y1 = Math.ceil(srcY + half);
    const x = Math.max(0, x0);
    const y = Math.max(0, y0);
    return {
      x,
      y,
      w: Math.max(0, Math.min(this.canvasSize.w, x1) - x),
      h: Math.max(0, Math.min(this.canvasSize.h, y1) - y),
    };
  }

  /**
   * Runs the clone kernel for one stamp against a resident source window and
   * blends it straight into the buffer. Coordinates: the SAMPLE grid is
   * window-relative (the window holds the source pixels), while the
   * DESTINATION grid stays in CANVAS coordinates and the kernel clamps it
   * against `destBounds` — the canvas — so the captured window remains a
   * small sample-only ROI regardless of the source→destination distance.
   * The patch needs no exit decode and no upscale: the window is
   * working-linear at 1:1, so verbatim passthrough is what keeps cloned
   * pixels bitwise equal to their source.
   */
  private emitStamp(
    window: { data: Float32Array; width: number; height: number; originX: number; originY: number },
    cx: number,
    cy: number,
    srcX: number,
    srcY: number,
    radius: number,
  ): void {
    const { hardness } = this.config;
    const patch = cloneStamp({
      source: window,
      cx, // destination grid: canvas coordinates, clamped by destBounds
      cy,
      sx: srcX - window.originX, // sample grid: window-relative
      sy: srcY - window.originY,
      radius: Math.max(1, radius),
      hardness: (hardness ?? 75) / 100,
      footprint: this.config.tipFootprint,
      destBounds: { w: this.canvasSize.w, h: this.canvasSize.h },
    });
    if (patch.size <= 0) return;

    const targetSize = Math.ceil(radius) * 2;
    this.blendPatch(cx - targetSize / 2, cy - targetSize / 2, patch);
  }

  /**
   * Redraws queued stamps whose source has landed. Strictly head-ordered: if
   * the oldest queued stamp's window is still missing, later stamps wait —
   * drawing out of order would put later source-over content underneath.
   */
  private drainPendingStamps(): void {
    const { cloneSource, sourceSurface } = this.config;
    let drew = false;
    while (this.pendingStamps.length > 0) {
      const { x: cx, y: cy } = this.pendingStamps[0];
      const start = this.strokeStart ?? { x: cx, y: cy };
      const srcX = cloneSource.x + (cx - start.x);
      const srcY = cloneSource.y + (cy - start.y);
      const radius = this.config.brushDiameter / 2;
      const rect = this.sampleRectFor(srcX, srcY, radius);
      if (rect.w <= 0 || rect.h <= 0) {
        this.pendingStamps.shift(); // fully outside the canvas — nothing to draw
        continue;
      }
      const window = sourceSurface.query(rect);
      if (!window) {
        // Head's source is not resident (its capture may have landed with a
        // smaller snapped coverage): re-register the need so a follow-up
        // capture is scheduled, then stop — order stays intact.
        sourceSurface.request(rect, radius * radius * 4);
        break;
      }
      this.pendingStamps.shift();
      if (this.outsideConfinement(cx, cy, radius)) continue;
      this.emitStamp(window, cx, cy, srcX, srcY, radius);
      drew = true;
    }
    // Deferred stamps landed outside the begin/move call stack: repaint the
    // preview now, or the deferred pixels stay invisible while the pointer
    // rests (the next move would flush them, but a paused stroke never moves).
    if (drew) this.refreshAfterDeferredDraw();
  }

  async end(frame: Frame): Promise<BakeRequest | null> {
    // Final flush + every queued capture landed + full orderly drain before
    // the bake reads the buffer (the base's sourceReady await keeps its
    // semantics for the shared path; the surface settle extends it).
    await this.config.sourceSurface.settle();
    this.drainPendingStamps();
    return super.end(frame);
  }
}
