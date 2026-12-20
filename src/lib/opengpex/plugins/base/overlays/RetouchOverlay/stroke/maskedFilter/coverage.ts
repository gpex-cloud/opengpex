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
 * coverage.ts — the coverage-synthesis machinery of the filter-mask paint
 * session, split out of `session.ts` so the session keeps only the filter
 * ORCHESTRATION (op channels, feed lifecycle, volatile dispatch, commit)
 * while this module owns everything between "a coverage flight landed" and
 * "the mask canvas pixels changed":
 *
 *  - the PRE-STROKE baseline snapshot (`captureBaseline`) and its texel
 *    origin-shift tracking through bounds growth (`noteOriginShift`);
 *  - the flight-to-mask mapping: the landing's canvas-space rect maps into
 *    layer-local logical px through the inverse pose, grows the mask canvas
 *    through the host, then resolves to a mask-texel destination patch and
 *    a DST→SRC affine (the identity affine skips the resample);
 *  - the per-op composite routing: paint (`add`) re-composites the whole
 *    stroke every flight at `max(pre-stroke baseline, whole-stroke weights)`
 *    (`compositePatchBaselineMax`), Alt-erase (`remove`) replays the
 *    per-flight delta through destination-out (`compositePatchErase`), and
 *    a baseline-less add degrades to `compositePatchLocalMax`;
 *  - the landing queue that parks flights while the committed-mask gate is
 *    open, so the gate resolution replays them in flight order.
 *
 * The compositor never touches the volatile channel or the coverage feeds:
 * `applyLanding` returns the dirty rect (or null) and the SESSION runs the
 * mutation tail (medium flush, preview dispatch, dirty-rect publication,
 * version bump) identically for fresh and replayed landings. The mask
 * canvas itself (bounds + surface + growth + confinement rasterization) is
 * shared with the legacy stamp route, so it stays with the session and the
 * compositor reaches it through the narrow closure set on its config.
 *
 * THREE-LAYER SPLIT of the mask pipeline: `algebra.ts` is the PURE pixel
 * math (TypedArray in / TypedArray out, no DOM or WebGPU, Node-testable);
 * THIS module is the stateful synthesis between the layers — baseline
 * snapshot state, flight→patch mapping, per-op routing of that math —
 * holding state but owning no I/O; `session.ts` is the filter
 * ORCHESTRATION on top (op channels, feed lifecycle, volatile dispatch,
 * commit, and the mask canvas shared with the legacy stamp route).
 *
 * @module plugins/base/overlays/RetouchOverlay/stroke/maskedFilter/coverage
 */

import type { Point2D } from '../types';
import type { CoverageLanding } from '../shared/coverageFeed';
import {
  compositePatchBaselineMax,
  compositePatchErase,
  compositePatchLocalMax,
  isIdentityAffine,
  resamplePatchAffine,
  type Affine2D,
  type DirtyRect,
  type MaskBaseline,
  type MaskPatch,
} from './algebra';

/** Integer-aligned layer-local logical bounds of the mask canvas. */
export interface MaskCoverageBounds {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/**
 * The compositor's view of the mask surface: just the pixel grid it
 * composites into. Structurally satisfied by the session's
 * `MaskedFilterSurface` without importing the session module.
 */
export interface MaskCoverageSurfaceRef {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8ClampedArray;
}

/**
 * Compositor construction parameters (all static session facts): the
 * session-owned mask canvas (bounds + surface + growth + confinement —
 * shared with the legacy stamp route) is reached through the individual
 * closures instead of a host object, so the compositor initializes or grows
 * it without owning it.
 */
export interface MaskCoverageCompositorConfig {
  /** Host raster texels per logical px (the mask bitmap's density). */
  readonly texelsPerLogical: number;
  /** Maps a canvas point into layer-local logical space (inverse pose). */
  readonly canvasToLocal: (p: Point2D) => Point2D;
  /**
   * The forward layer pose probe (the coverage config's `localToCanvas`),
   * or null on legacy-stamp sessions where no landing is ever applied.
   */
  readonly localToCanvas: ((p: Point2D) => Point2D) | null;
  /**
   * Gate: true when a landing may composite into the mask right now (the
   * session's committed-mask gate resolved AND coverage has not degraded).
   * False while loading/ended/failed or after a degradation fallback.
   */
  readonly canApply: () => boolean;
  /**
   * Reads the mask bounds (layer-local logical px); null until the first
   * flight or stamp initializes them.
   */
  readonly getBounds: () => MaskCoverageBounds | null;
  /** Assigns the initial bounds derived from a flight's rect. */
  readonly setBounds: (bounds: MaskCoverageBounds) => void;
  /** Reads the mask surface; null until materialized. */
  readonly getSurface: () => MaskCoverageSurfaceRef | null;
  /** Materializes the scratch surface for the current bounds. */
  readonly ensureSurface: () => void;
  /** Grows bounds + surface so `rect` (layer-local logical px) is covered. */
  readonly ensureBoundsCover: (rect: MaskCoverageBounds) => void;
  /** Selection coverage map in mask-texel space, or null when unconfined. */
  readonly ensureCoverage: () => Uint8Array | null;
}

/**
 * Synthesizes coverage-flight landings into the filter mask surface: owns
 * the pre-stroke baseline snapshot state and routes each flight's patch
 * through the per-op composite algebra. Stateless beyond the baseline —
 * every session fact it needs arrives through the config and the canvas
 * host.
 */
export class MaskCoverageCompositor {
  private readonly texelsPerLogical: number;
  private readonly canvasToLocal: (p: Point2D) => Point2D;
  private readonly canApply: () => boolean;
  private readonly getBounds: () => MaskCoverageBounds | null;
  private readonly setBounds: (bounds: MaskCoverageBounds) => void;
  private readonly getSurface: () => MaskCoverageSurfaceRef | null;
  private readonly ensureSurface: () => void;
  private readonly ensureBoundsCover: (rect: MaskCoverageBounds) => void;
  private readonly ensureCoverage: () => Uint8Array | null;

  /** The forward layer pose's linear part + translation, probed once from
   * the coverage config's `localToCanvas` closure (three pure evaluations). */
  private readonly forwardPose: { a: number; b: number; c: number; d: number; tx: number; ty: number }
    | null = null;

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

  /** Landings that arrived before the committed-mask gate resolved. */
  private pendingLandings: Array<{ landing: CoverageLanding; isRemove: boolean }> = [];

  constructor(config: MaskCoverageCompositorConfig) {
    this.texelsPerLogical = config.texelsPerLogical;
    this.canvasToLocal = config.canvasToLocal;
    this.canApply = config.canApply;
    this.getBounds = config.getBounds;
    this.setBounds = config.setBounds;
    this.getSurface = config.getSurface;
    this.ensureSurface = config.ensureSurface;
    this.ensureBoundsCover = config.ensureBoundsCover;
    this.ensureCoverage = config.ensureCoverage;
    if (config.localToCanvas) {
      const o = config.localToCanvas({ x: 0, y: 0 });
      const ex = config.localToCanvas({ x: 1, y: 0 });
      const ey = config.localToCanvas({ x: 0, y: 1 });
      this.forwardPose = {
        a: ex.x - o.x, b: ex.y - o.y,
        c: ey.x - o.x, d: ey.y - o.y,
        tx: o.x, ty: o.y,
      };
    }
  }

  /**
   * Copies the freshly materialized surface's pixels into the pre-stroke
   * snapshot (every add flight's re-composite floor). Called exactly once
   * per session, at the moment the scratch canvas first exists (warm: right
   * after the committed seed lands, before any buffered point or queued
   * coverage landing replays; cold: on the first stamp/landing's bounds
   * init).
   */
  captureBaseline(surface: MaskCoverageSurfaceRef): void {
    if (this.baseline) return;
    this.baseline = {
      pixels: new Uint8ClampedArray(surface.pixels),
      width: surface.width,
      height: surface.height,
    };
    this.baselineShiftX = 0;
    this.baselineShiftY = 0;
  }

  /**
   * The pre-stroke snapshot stays in its captured grid; track the origin
   * shift so the final rewrite can address baseline texels from current
   * surface coordinates (outside the captured grid the floor reads 0).
   * Called by the session's bounds growth with the texel offset the growth
   * moved the surface origin by.
   */
  noteOriginShift(shiftX: number, shiftY: number): void {
    this.baselineShiftX += shiftX;
    this.baselineShiftY += shiftY;
  }

  /** Parks one landing until the committed-mask gate resolves. */
  queueLanding(landing: CoverageLanding, isRemove: boolean): void {
    this.pendingLandings.push({ landing, isRemove });
  }

  /** Takes every parked landing (clearing the queue) for the caller to
   * replay in flight order once the gate resolved. */
  takePendingLandings(): Array<{ landing: CoverageLanding; isRemove: boolean }> {
    if (this.pendingLandings.length === 0) return [];
    const queued = this.pendingLandings;
    this.pendingLandings = [];
    return queued;
  }

  /**
   * Applies one coverage flight's delta into the mask surface. The flight
   * rect (canvas space) maps into the mask's layer-local texel space through
   * the compositor's pose basis: the destination AABB comes from transforming
   * the rect corners into local logical px and scaling by texels-per-logical;
   * the source affine is the forward layer pose composed with the same
   * scale/translation, so a rotated/scaled layer resamples the canvas-space
   * coverage into mask space exactly (and the identity pose skips the
   * resample entirely — the common case composites 1:1).
   *
   * Returns the dirty rect actually touched, or null when the gate is shut,
   * the canvas did not materialize, the patch landed nowhere, or nothing
   * changed — the caller runs the mutation tail only on a dirty rect.
   */
  applyLanding(landing: CoverageLanding, isRemove: boolean): DirtyRect | null {
    if (!this.canApply()) return null;
    const tPL = this.texelsPerLogical;
    const { rect } = landing;

    // Destination extent in local logical px (the rect corners' AABB under
    // the inverse pose), then grow the mask canvas to contain it.
    const corners = [
      { x: rect.x, y: rect.y },
      { x: rect.x + rect.w, y: rect.y },
      { x: rect.x, y: rect.y + rect.h },
      { x: rect.x + rect.w, y: rect.y + rect.h },
    ].map((p) => this.canvasToLocal(p));
    const minX = Math.min(...corners.map((p) => p.x));
    const minY = Math.min(...corners.map((p) => p.y));
    const maxX = Math.max(...corners.map((p) => p.x));
    const maxY = Math.max(...corners.map((p) => p.y));
    const localRect = { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
    if (!this.getBounds()) {
      this.setBounds({
        x: Math.floor(localRect.x),
        y: Math.floor(localRect.y),
        w: Math.ceil(localRect.x + localRect.w) - Math.floor(localRect.x),
        h: Math.ceil(localRect.y + localRect.h) - Math.floor(localRect.y),
      });
      this.ensureSurface();
    } else {
      this.ensureBoundsCover(localRect);
    }
    const surface = this.getSurface();
    if (!surface) return null;

    // Destination patch AABB in mask-texel coordinates.
    const b = this.getBounds()!;
    const dstX = Math.floor((localRect.x - b.x) * tPL);
    const dstY = Math.floor((localRect.y - b.y) * tPL);
    const dstW = Math.ceil((localRect.x + localRect.w - b.x) * tPL) - dstX;
    const dstH = Math.ceil((localRect.y + localRect.h - b.y) * tPL) - dstY;
    if (dstW <= 0 || dstH <= 0) return null;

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
    const baseline: MaskBaseline | null = !isRemove && this.baseline
      ? {
        pixels: this.baseline.pixels,
        width: this.baseline.width,
        height: this.baseline.height,
        shiftX: this.baselineShiftX,
        shiftY: this.baselineShiftY,
      }
      : null;
    return isRemove
      ? compositePatchErase(surface.pixels, surface.width, surface.height, patch, confinement, surface.width)
      : baseline
        ? compositePatchBaselineMax(surface.pixels, surface.width, surface.height, baseline, patch, confinement, surface.width)
        : compositePatchLocalMax(surface.pixels, surface.width, surface.height, patch, confinement, surface.width);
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
}
