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
 * scale-strokes.ts — the vector-brush stroke family's document-resize scaler.
 *
 * A committed vector-brush layer renders LIVE from its `strokes` payload
 * (there is no baked bitmap behind it), so a document resize must rescale
 * every payload quantity that is expressed in pixels: the stroke-box-local
 * trajectory, the stroke's own bounding box, the tip diameter, and the frozen
 * selection-confinement snapshot. Everything else on a `StrokeData` is
 * dimensionless (ratios, colours, flags, indices) and must ride through
 * untouched.
 *
 * The scaling knowledge lives HERE, in the stroke domain — the resize
 * orchestrator only calls these pure functions and never learns which fields
 * a stroke carries. Per-field semantics (the resize contract):
 *   - `points[].x/y` and `box.x/y/w/h` scale per-axis by (sx, sy): they are
 *     coordinates and pixel extents of the stroke's geometry.
 *   - `size` (tip diameter in px) scales by the UNIFORM factor `sx`. The
 *     resize pipeline only invokes this path for uniform (aspect-preserving)
 *     resizes; a non-uniform resize bakes the layer to pixels through the
 *     flatten path instead, so a per-axis diameter cannot occur here.
 *   - `confinement` scales as a whole polygon — rings by (sx, sy) with the
 *     bounding rect re-derived from the scaled rings — by delegating to the
 *     geometry domain's `scalePolygon` (hand-rolling the ring loop risks a
 *     stale rect and rings/rect data mismatch). `feather` is a pixel radius
 *     the polygon scaler passes through untouched, so it is scaled here, the
 *     same treatment the resize pipeline gives mask feathers.
 *   - `pressure`/`alpha` (per point), `hardness`, `antiAliased`, `tip`
 *     (shape ratios, an angle and a boolean), `color`, and `solidifiedCount`
 *     (an index into the untrimmed point array — its length never changes)
 *     carry no pixel quantity and pass through verbatim.
 *
 * Legacy tolerance: the single pre-collection `strokeData` payload may lack
 * `box` entirely (its points are then layer-local). Such a stroke is scaled
 * on its points alone and the result carries no `box` either — mirroring the
 * renderer's own defensive handling of box-less strokes.
 *
 * Pure: inputs are never mutated; fresh objects are returned so gesture
 * snapshots, undo steps and cached fingerprints stay intact.
 *
 * @module core/brush/scale-strokes
 */

import type { LocalPolygon, StrokeData, StrokePoint } from '@opengpex/editor/core/types';
import { scalePolygon } from '@opengpex/editor/core/geometry/operators/polygon';

/**
 * Scales one committed stroke's pixel quantities by (sx, sy).
 *
 * See the module doc for the per-field resize contract. The input is never
 * mutated; the returned stroke shares nothing with it (the confinement
 * polygon in particular is a fully rebuilt object, never a shared reference).
 */
export function scaleStroke(stroke: StrokeData, sx: number, sy: number): StrokeData {
  const scaledPoints: StrokePoint[] = stroke.points.map((p) => ({
    x: p.x * sx,
    y: p.y * sy,
    pressure: p.pressure,
    ...(p.alpha !== undefined ? { alpha: p.alpha } : {}),
  }));

  // The confinement snapshot travels with the stroke in the SAME coordinate
  // frame as `points` (stroke-box-local), so it scales by the same factors.
  // scalePolygon multiplies every ring vertex relative to the given anchor
  // and re-derives the bounding rect from the scaled rings, keeping the
  // rings/rect pairing self-consistent; anchor (0,0) makes that a plain
  // per-axis multiply of the box-local coordinates.
  let confinement: LocalPolygon | undefined;
  if (stroke.confinement) {
    const scaledPoly = scalePolygon(stroke.confinement, { x: 0, y: 0 }, sx, sy);
    // The polygon scaler carries flags (feather included) through verbatim —
    // feather is a pixel radius, so it scales by the uniform factor here.
    confinement =
      scaledPoly.feather !== undefined
        ? { ...scaledPoly, feather: scaledPoly.feather * sx }
        : scaledPoly;
  }

  // Legacy box-less strokes keep their legacy shape: points scale in place,
  // no box materializes (the renderer treats box-less points as layer-local).
  // Such a stroke intentionally violates the declared `StrokeData` shape at
  // runtime, so the assembled result is pinned to the declared type here.
  const box = stroke.box
    ? { x: stroke.box.x * sx, y: stroke.box.y * sy, w: stroke.box.w * sx, h: stroke.box.h * sy }
    : undefined;

  return {
    points: scaledPoints,
    ...(box !== undefined ? { box } : {}),
    color: stroke.color,
    // Tip diameter is a px quantity and scales by the uniform factor. The
    // resize pipeline only routes uniform resizes here (non-uniform bakes to
    // pixels), so a single factor is the whole contract.
    size: stroke.size * sx,
    hardness: stroke.hardness,
    ...(stroke.antiAliased !== undefined ? { antiAliased: stroke.antiAliased } : {}),
    ...(confinement !== undefined ? { confinement } : {}),
    ...(stroke.solidifiedCount !== undefined ? { solidifiedCount: stroke.solidifiedCount } : {}),
    ...(stroke.tip !== undefined ? { tip: stroke.tip } : {}),
  } as StrokeData;
}

/**
 * Scales every stroke of a collection — the layer-level entry the resize
 * orchestrator calls for `Layer.crafts.strokes`. Returns a fresh array of fresh
 * strokes; the input collection is untouched.
 */
export function scaleStrokes(strokes: readonly StrokeData[], sx: number, sy: number): StrokeData[] {
  return strokes.map((stroke) => scaleStroke(stroke, sx, sy));
}
