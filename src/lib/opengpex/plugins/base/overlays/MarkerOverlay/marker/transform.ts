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
 * transform.ts — the marker transform domain's single home. Three pieces of
 * marker geometry transformation live here because they share ONE contract:
 * whatever is stored in layer-local px coordinates tracks the bounding box
 * through the shared `rescaleLocalGeometry` core (one contract, one
 * implementation). The consumers:
 *
 *   • the live resize gesture (interactions.ts) calls the core directly;
 *   • the document uniform-resample adapter (`markerResizingScaler`) is
 *     contributed through `contributions.layer.resizingScaler`
 *     (consumed by the layer service's `resampleUniform`);
 *   • the regularize fit (`squareizeMarker`) backs the quick-reset affordances
 *     (double-click a corner handle, panel Regular button).
 *
 * Pure math only — no React, no store access. The callers own the transaction
 * and any world-space write-back.
 *
 * @module plugins/base/overlays/MarkerOverlay/marker/transform
 */

import type { CraftPayloads } from '@opengpex/editor/core/types';
import type { MarkerData } from './types';
import { hasCornerRadius } from './types';
import {
  isSegmentData,
  segmentLayoutOf,
  segmentContainment,
  shiftSegmentEndpoints,
} from './shapes/line-segment/geometry';
import { radialNaturalRatio } from './shapes/polygon-family/geometry';

// ─── Shared geometry core: the one rescale contract ──────────────────────────

/**
 * Rescale the layer-local geometry a marker stores (segment endpoints, callout
 * body + tip) by the bounding box's resize factors so the shape keeps tracking
 * the box. Kinds whose geometry is fully implied by the bounding (rect /
 * ellipse / radial families) pass through. Shared by the live resize gesture,
 * the regularize (squareize) fit and the document resample adapter — one
 * contract, one implementation.
 */
export function rescaleLocalGeometry(data: MarkerData, sx: number, sy: number): MarkerData {
  const pt = (p: { x: number; y: number }) => ({ x: p.x * sx, y: p.y * sy });
  switch (data.kind) {
    case 'arrow':
    case 'line':
    case 'darrow':
      // One shared endpoint model for the whole segment family.
      return { ...data, a: pt(data.a), b: pt(data.b) };
    case 'callout':
      return {
        ...data,
        body: { x: data.body.x * sx, y: data.body.y * sy, w: data.body.w * sx, h: data.body.h * sy },
        tip: pt(data.tip),
      };
    default:
      return data;
  }
}

// ─── Document uniform-resample adapter (resizingScaler slot) ────────────────

/**
 * WHY THE PAYLOAD MUST SCALE — a marker's geometry has two halves: the layer
 * `bounding` (scaled by the core resample path itself) and the layer-local px
 * quantities stored INSIDE `markerData`. Without scaling the payload, a
 * uniform document resize doubles the box while endpoints/corner radii/stroke
 * widths keep their old absolute px values, so the marker renders wrong at its
 * new size. This adapter owns the payload half; the core owns the box half.
 *
 * FIELD CONTRACT (complete inventory, per kind):
 *   • px quantities that SCALE:
 *       - `stroke.width` (every kind — scalar radius convention: × sx)
 *       - `cornerRadius` (rect / callout — × sx)
 *       - segment-family endpoints `a` / `b` (arrow / line / darrow —
 *         layer-local coordinates, × sx / × sy per axis)
 *       - callout `body` (x/y/w/h) and `tip` (x/y) — × sx / × sy per axis
 *   • dimensionless quantities that ride through UNSCALED:
 *       - `headScale` (arrow / darrow): a multiplier OF the stroke width, so
 *         the head length scales implicitly through `stroke.width`
 *       - `points` / `sides` (star / polygon): tip counts
 *       - `sharpness` (star, legacy-only): a DIMENSIONLESS shape parameter —
 *         the SDF valley radius is derived from it via trig (`tan(π/m)`), so
 *         it tunes the silhouette, not the size
 *       - `bounding` (star / polygon): the fill-regime boolean flag
 *       - `stroke.color`, `fill.color`, `fill.opacity`, `antiAliased`: style
 *   • kinds whose ONLY px quantity is `stroke.width` (rect / ellipse / star /
 *     polygon): their geometry is fully implied by the scaled bounding.
 *
 * Pure: the input container slice and its `markerData` are never mutated; the
 * returned fragment always carries a fresh object (with fresh nested `stroke` /
 * endpoint / body objects where a px quantity changed).
 */

/**
 * Resize a marker layer's `markerData` px quantities for a uniform document
 * resample. Takes the CRAFT-PAYLOAD CONTAINER SLICE (the `ResizingScaler`
 * contract) and returns the `{ markerData }` fragment to merge into the one
 * container update, or `undefined` when the container carries no marker
 * payload (the non-overlap contract every resizing scaler honours).
 */
export function markerResizingScaler(
  crafts: CraftPayloads | undefined,
  sx: number,
  sy: number,
): Partial<CraftPayloads> | undefined {
  const data = crafts?.markerData;
  if (!data) return undefined;

  // Stored layer-local geometry (segment endpoints, callout body + tip) scales
  // per axis through the shared rescale contract; kinds with box-implied
  // geometry pass through unchanged.
  const next = rescaleLocalGeometry(data, sx, sy);

  // Scalar px quantities follow the resample orchestrator's convention (× sx;
  // the uniform branch guarantees sx ≈ sy). `headScale`, `points`, `sides`,
  // `sharpness`, `bounding`, colours, `fill` and `antiAliased` are not px
  // quantities and ride through the spreads untouched.
  const scaled: MarkerData = {
    ...next,
    stroke: { ...next.stroke, width: next.stroke.width * sx },
  };
  if (hasCornerRadius(scaled)) {
    return {
      markerData: {
        ...scaled,
        cornerRadius: scaled.cornerRadius * sx,
      },
    };
  }
  return { markerData: scaled };
}

// ─── Regularize fit: one-shot bounding regularization ────────────────────────

/**
 * One-shot "regularize the marker's bounding box" geometry for the
 * quick-reset affordances. Pure math only; the callers (interaction handler /
 * panel command) own the transaction and the world-space centre write-back.
 *
 * REGULARIZE semantics, not "square": the target box ratio is the shape's
 * canonical regular-form aspect (per `naturalRatio` below). For box-derived
 * shapes that ratio is 1:1 (square rect, circle, square segment/callout box),
 * which is exactly the old square behaviour; for radial shapes (polygon /
 * star) it is the regular n-gon's natural silhouette aspect — squaring the
 * box would squash a triangle AWAY from equilateral, not towards it.
 *
 * The fit is a TIGHTENING gesture: the uniform scale s = min(w/rw, h/rh)
 * keeps the target box fully inside the old one — it never grows the marker
 * over its neighbours. Layer-local geometry that is not implied by the
 * bounding (segment endpoints, callout body + tip) rescales with the box
 * through the shared core above, and the segment family then runs the same
 * ink-growth containment pass so fixed-size heads and round caps can never
 * poke outside the new (smaller) box.
 */

/** Minimum bounding side — the marker must never collapse below the resize floor. */
export const SQUAREIZE_MIN_SIDE_PX = 8;

/** Which corner handle was double-clicked (the OPPOSITE corner becomes the anchor). */
export type CornerHandle = 'nw' | 'ne' | 'sw' | 'se';

export type SquareizeAnchor =
  | { kind: 'center' }
  | { kind: 'corner'; handle: CornerHandle };

export interface SquareizeResult {
  /** Rescaled marker payload (endpoints / body / tip track the box). */
  markerData: MarkerData;
  /**
   * New bounding-centre offset from the OLD centre, in LAYER-LOCAL axes.
   * Callers rotate this through the gesture-start world matrix's rotation
   * columns to get the world centre delta (zero for the centre anchor and
   * for unrotated marker boxes when the containment pass is a no-op).
   */
  centerDelta: { x: number; y: number };
  /**
   * Final bounding after the segment containment pass (equals the target box
   * for every family except the segments, where fixed-size ink may force a
   * minimal expansion — same contract as the resize gesture).
   */
  bounding: { w: number; h: number };
}

/**
 * The canonical regular-form bounding ratio for a marker datum.
 *
 * Radial shapes (polygon / star): the regular n-gon's natural silhouette
 * aspect, from the same unit-circle vertex angular set the renderer maps —
 * one closed form covers both fill regimes and odd/even side counts alike.
 * Every other kind: 1:1 (square rect, circle; segments and callout carry no
 * "regular" notion beyond the square box, matching the previous behaviour).
 */
function naturalRatio(data: MarkerData): { w: number; h: number } {
  if (data.kind === 'polygon') return radialNaturalRatio(data.sides);
  if (data.kind === 'star') return radialNaturalRatio(data.points);
  return { w: 1, h: 1 };
}

/**
 * Compute the regularized marker geometry.
 *
 * Local-axes model (same as the orientation-aware resize): the bounding rect
 * is (0,0,w,h) in layer-local axes. The target box (natural ratio at scale s)
 * keeps the requested anchor fixed — the centre for the panel entry, or the
 * corner OPPOSITE the double-clicked handle for the handle entry — under the
 * tightening fit s = min(w/rw, h/rh) (floor: the longer target side never
 * drops below the resize floor).
 *
 * Returns null when the bounding is degenerate (nothing to regularize).
 */
export function squareizeMarker(
  data: MarkerData,
  bounding: { w: number; h: number },
  anchor: SquareizeAnchor,
): SquareizeResult | null {
  if (!(bounding.w > 0 && bounding.h > 0)) return null;

  const ratio = naturalRatio(data);
  if (!(ratio.w > 0 && ratio.h > 0)) return null;

  let s = Math.min(bounding.w / ratio.w, bounding.h / ratio.h);
  s = Math.max(s, SQUAREIZE_MIN_SIDE_PX / Math.max(ratio.w, ratio.h));
  const newW = ratio.w * s;
  const newH = ratio.h * s;
  const sx = newW / bounding.w;
  const sy = newH / bounding.h;

  // Anchor-aligned placement of the target box inside the old local rect.
  // Centre anchor: the box is centred in the old rect, so its centre (the
  // layer's cx/cy anchor) stays put. Corner anchor: keep the OPPOSITE corner's
  // edges fixed and grow the box back towards the dragged side.
  let x = 0;
  let y = 0;
  if (anchor.kind === 'center') {
    x = (bounding.w - newW) / 2;
    y = (bounding.h - newH) / 2;
  } else {
    if (anchor.handle.includes('w')) x = bounding.w - newW; // anchor on the right edge
    if (anchor.handle.includes('n')) y = bounding.h - newH; // anchor on the bottom edge
  }
  const centerDelta = {
    x: x + newW / 2 - bounding.w / 2,
    y: y + newH / 2 - bounding.h / 2,
  };

  let nextData = rescaleLocalGeometry(data, sx, sy);
  let finalW = newW;
  let finalH = newH;

  // Segment family containment: heads and round caps paint at FIXED pixel
  // sizes, so a shrunken box can leave ink outside the bounding. Expand the
  // committed box minimally to contain the paint (identical to the resize
  // gesture's containment tail); the centre follows the containment delta.
  if (isSegmentData(nextData)) {
    const seg = segmentLayoutOf(nextData);
    if (seg) {
      const sw = Math.max(0, nextData.stroke.width);
      const layout = segmentContainment(
        seg.a, seg.b,
        sw / 2, seg.headLen, seg.headA, seg.headB,
        finalW, finalH,
      );
      nextData = shiftSegmentEndpoints(nextData, layout.shiftX, layout.shiftY);
      finalW = layout.bounding.w;
      finalH = layout.bounding.h;
      centerDelta.x += layout.centerDeltaX;
      centerDelta.y += layout.centerDeltaY;
    }
  }

  return { markerData: nextData, centerDelta, bounding: { w: finalW, h: finalH } };
}
