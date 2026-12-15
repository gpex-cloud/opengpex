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
 * poly-clip.ts — Polygon ∩ Polygon intersection using polygon-clipping library.
 *
 * Handles the general case: arbitrary polygon ∩ arbitrary polygon (including rect,
 * which is just a 4-point polygon), enabling exact geometric intersection for both
 * simple selections and holed/multi-ring shapes. `intersectWithLayer` (shape.ts)
 * routes every non-trivial case here; the former dedicated rect-clipper (`sut-hod.ts`,
 * Sutherland-Hodgman) was retired because it couldn't represent hole topology and
 * produced illegal double-ring output.
 *
 * Algorithm: Martinez-Rueda-Feito (via polygon-clipping@0.15.7)
 * Time complexity: O((n + k) log n) where n = total vertices, k = intersections.
 *
 * Public API:
 *   intersectPathWithPath(pathDataA, pathDataB)  → { pathData, rect } | null
 *   differencePathWithPath(pathDataA, pathDataB) → { pathData, rect } | null
 */

/**
 * SELF-CROSSING NORMALIZATION CONTRACT (entry-side mirror of the PITFALL
 * block on `toClippingMultiPolygon` in poly-bool.ts — read that block for
 * the full implementation story; this block states what every consumer in
 * THIS file must uphold).
 *
 * 1. EVERY ring set handed to a polygon-clipping call below must come out of
 *    `toClippingMultiPolygon` (poly-bool.ts) first. Measured pitfall:
 *    polygon-clipping@0.15.7 interprets a SELF-CROSSING input ring by
 *    NON-ZERO winding — a one-stroke pentagram is read as a solid ~1455 px²
 *    star where the pipeline-wide even-odd truth is the 5-arm ~1005 px²
 *    region. The classifier detects proper crossings per ring and rewrites
 *    a self-crossing ring into its even-odd-equivalent set of simple slab
 *    quads before the library sees it (clean rings pass through verbatim).
 * 2. Converted-vertex tolerance: the classifier's output vertices (slab
 *    trapezoid corners and self-intersection points) all lie ON the original
 *    ring edges — event ys are original vertex ys or exact segment-crossing
 *    ys, and each corner x is the linear interpolation of an original edge at
 *    such a y. The converted geometry therefore carries the same numeric
 *    tolerance as the original rings (up to plain float rounding of those
 *    interpolations). This file RELIES on that guarantee as a consumer; it is
 *    provided by the decomposition in poly-bool.ts and must not be re-guessed
 *    here.
 * 3. Feeding a raw ring set straight into polygonClipping.* bypasses the
 *    classifier and silently switches fill semantics back to non-zero —
 *    this is exactly how the a10 self-crossing mask-fill defect class
 *    recurs. Every NEW library consumption point in this file must run its
 *    operands through `toClippingMultiPolygon`; the static guard test
 *    (tests/.../poly-clip.normalization-guard.test.ts) enforces it.
 *
 * Consumers bound by this contract: unionRingsMulti, intersectRingsWithRect,
 * unionRings, intersectPathWithPath, differencePathWithPath,
 * classifyRegionOverlap.
 */

import type { Rect } from '@opengpex/editor/core/types';
import { parsePathDataToRings } from './operators/point2d';
import { toClippingMultiPolygon } from './poly-bool';
import polygonClipping from 'polygon-clipping';

type Pt = { x: number; y: number };
type Ring = [number, number][];
type Polygon = Ring[];
type MultiPolygon = Polygon[];


/** Shoelace area (unsigned) of an open ring (no closing duplicate required). */
function ringAreaPts(pts: Pt[]): number {
  let area = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    area += (pts[j].x + pts[i].x) * (pts[j].y - pts[i].y);
  }
  return Math.abs(area) / 2;
}

/** Shoelace area (unsigned) of a closed `Ring` (polygon-clipping coord format). */
function ringAreaFromCoords(coords: Ring): number {
  const pts = coords.map(([x, y]) => ({ x, y }));
  if (pts.length > 1) {
    const first = pts[0], last = pts[pts.length - 1];
    if (first.x === last.x && first.y === last.y) pts.pop();
  }
  return ringAreaPts(pts);
}

/**
 * Convert polygon-clipping result back to pathData string and compute tight bounding rect.
 */
function multiPolygonToPathData(result: MultiPolygon): { pathData: string; rect: Rect } | null {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const parts: string[] = [];

  for (const polygon of result) {
    for (const ring of polygon) {
      // polygon-clipping outputs closed rings; remove closing duplicate
      const pts: Pt[] = ring.map(([x, y]) => ({ x, y }));
      if (pts.length > 1) {
        const first = pts[0];
        const last = pts[pts.length - 1];
        if (first.x === last.x && first.y === last.y) {
          pts.pop();
        }
      }
      if (pts.length < 3) continue;

      // Build path segment and track bounds
      const segs: string[] = [];
      for (let i = 0; i < pts.length; i++) {
        const { x, y } = pts[i];
        segs.push(`${i === 0 ? 'M' : 'L'} ${x} ${y}`);
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
      segs.push('Z');
      parts.push(segs.join(' '));
    }
  }

  if (parts.length === 0 || minX >= maxX || minY >= maxY) return null;

  return {
    pathData: parts.join(' '),
    rect: { x: minX, y: minY, w: maxX - minX, h: maxY - minY },
  };
}

/**
 * Compute the geometric union of N ring sets.
 *
 * Each ring set is a Point2D[][] (as produced by `shapeToPoint2D`).
 * polygon-clipping.union() natively supports multi-polygon input.
 *
 * @param ringSets - One or more ring sets (each Point2D[][]) to union together
 * @returns Combined pathData and tight bounding rect, or null if result is empty
 */
/**
 * Compute the geometric union of N ring sets, returning STRUCTURED geometry.
 *
 * Identical semantics to {@link unionRings} (Martinez-Rueda-Feito union of the
 * ring sets; degenerate inputs yield null) but instead of serializing to a flat
 * even-odd pathData string it returns the polygon-clipping MultiPolygon as
 * `Pt[][][]`: one entry per result polygon, each `Pt[][]` = `[outer, hole1, …]`
 * in the library's own nesting order. Consumers that need the hole STRUCTURE
 * (CPU tessellation for GPU area fill) use this; consumers that feed an
 * even-odd path consumer keep using {@link unionRings}.
 *
 * Bound by the SELF-CROSSING NORMALIZATION CONTRACT (module head): operands
 * go through `toClippingMultiPolygon` before the library call.
 */
export function unionRingsMulti(...ringSets: Pt[][][]): Pt[][][] | null {
  if (ringSets.length === 0) return null;

  const multiPolygons = ringSets
    .filter(rs => rs.length > 0)
    .map(rs => toClippingMultiPolygon(rs));

  if (multiPolygons.length === 0) return null;

  let result: MultiPolygon;
  try {
    result = (polygonClipping.union as (...args: MultiPolygon[]) => MultiPolygon)(...multiPolygons);
  } catch {
    return null;
  }

  if (!result || result.length === 0) return null;

  // Back to open Point2D rings (drop the closing duplicate the library appends).
  return result.map(poly =>
    poly.map(ring => {
      const pts = ring.map(([x, y]) => ({ x, y }));
      if (pts.length > 1) {
        const first = pts[0], last = pts[pts.length - 1];
        if (first.x === last.x && first.y === last.y) pts.pop();
      }
      return pts;
    })
  );
}

// ─── Manual Rect-Clip Fallback (Sutherland–Hodgman, per ring) ────────────────

/**
 * Clip ONE open ring against the four half-planes of an axis-aligned rect
 * anchored at the origin ([0,0]–[rect.w, rect.h]) — the classic
 * Sutherland–Hodgman polygon clip, run independently per ring.
 *
 * Pure geometry, no library dependency: this is the fallback used ONLY when
 * the boolean library throws (see intersectRingsWithRect). Degraded,
 * best-effort semantics:
 *   - each input ring is clipped as-is; a self-intersecting ring is NOT
 *     topologically re-resolved (no even-odd reclassification), so lobes
 *     that even-odd semantics would cancel may survive — a slightly-too-large
 *     selection beats a lost selection;
 *   - boundary points count as inside (>= / <=), so a ring flush with the
 *     canvas edge survives;
 *   - a ring wholly outside the rect clips to an empty list.
 * The input ring is never mutated.
 */
function clipRingToRectHalfPlanes(ring: Pt[], rect: Rect): Pt[] {
  // One pass per canvas edge. `inside` is the kept half-plane test; `cross`
  // is the segment intersection with that edge's boundary line. `cross` is
  // only ever invoked when one endpoint is strictly inside and the other is
  // not, so the denominators below cannot be zero.
  const planes: { inside: (p: Pt) => boolean; cross: (a: Pt, b: Pt) => Pt }[] = [
    { // left edge: x >= 0
      inside: p => p.x >= 0,
      cross: (a, b) => {
        const t = (0 - a.x) / (b.x - a.x);
        return { x: 0, y: a.y + t * (b.y - a.y) };
      },
    },
    { // right edge: x <= rect.w
      inside: p => p.x <= rect.w,
      cross: (a, b) => {
        const t = (rect.w - a.x) / (b.x - a.x);
        return { x: rect.w, y: a.y + t * (b.y - a.y) };
      },
    },
    { // top edge: y >= 0
      inside: p => p.y >= 0,
      cross: (a, b) => {
        const t = (0 - a.y) / (b.y - a.y);
        return { x: a.x + t * (b.x - a.x), y: 0 };
      },
    },
    { // bottom edge: y <= rect.h
      inside: p => p.y <= rect.h,
      cross: (a, b) => {
        const t = (rect.h - a.y) / (b.y - a.y);
        return { x: a.x + t * (b.x - a.x), y: rect.h };
      },
    },
  ];
  let poly = ring;
  for (const plane of planes) {
    const input = poly;
    poly = [];
    for (let i = 0; i < input.length; i++) {
      const cur = input[i];
      const prev = input[i === 0 ? input.length - 1 : i - 1];
      const curIn = plane.inside(cur);
      const prevIn = plane.inside(prev);
      if (curIn) {
        if (!prevIn) poly.push(plane.cross(prev, cur));
        poly.push(cur);
      } else if (prevIn) {
        poly.push(plane.cross(prev, cur));
      }
    }
    if (poly.length === 0) return poly;
  }
  return poly;
}

/**
 * Best-effort manual clip of a whole ring list against the canvas rect —
 * the level-1 fallback for intersectRingsWithRect when the boolean library
 * throws. Each ring is clipped independently (rings with fewer than three
 * vertices are skipped outright); rings that collapse below a triangle or
 * degenerate to non-finite vertices (NaN inputs poison the crossing math)
 * are dropped. Returns null when nothing survives.
 */
function manualClipRingsWithRect(rings: Pt[][], rect: Rect): Pt[][] | null {
  const out: Pt[][] = [];
  for (const ring of rings) {
    if (ring.length < 3) continue;
    const clipped = clipRingToRectHalfPlanes(ring, rect);
    if (clipped.length < 3) continue;
    let finite = true;
    for (const p of clipped) {
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) {
        finite = false;
        break;
      }
    }
    if (finite) out.push(clipped);
  }
  return out.length > 0 ? out : null;
}

/**
 * Intersect Point2D rings with an axis-aligned rectangle anchored at the
 * origin (e.g. the canvas), returning the clipped rings in the same open
 * Point2D format. Hole structure is preserved (toClippingMultiPolygon nests
 * holes into their outers); the result flattens the library's polygon
 * nesting back into one flat ring list, matching the even-odd ring list
 * convention of LocalPolygon consumers. Returns null when nothing of the
 * rings lies inside the rect.
 *
 * Two-level fallback contract (library failure must not read as "empty
 * selection" — dropping a whole lasso stroke on a library hiccup is worse
 * than committing a degraded clip):
 *   1. If the boolean library throws on degenerate input, the failure
 *      degrades to a MANUAL per-ring Sutherland–Hodgman clip against the
 *      rect (clipRingToRectHalfPlanes). That path is best-effort: no
 *      even-odd topological re-resolution, so a self-crossing ring's
 *      overlapping lobes may survive in the result (the selection can
 *      cover slightly more than the true even-odd intersection); every
 *      output vertex still lies within the rect.
 *   2. Only when the manual fallback also yields nothing (all rings wholly
 *      outside the rect, or degenerate input) does the function return
 *      null. The non-exception library path keeps full even-odd topology.
 *
 * Bound by the SELF-CROSSING NORMALIZATION CONTRACT (module head): the
 * subject goes through `toClippingMultiPolygon` before the library call
 * (the canvas rect clip operand is itself a clean ring).
 */
export function intersectRingsWithRect(rings: Pt[][], rect: Rect): Pt[][] | null {
  const subject = toClippingMultiPolygon(rings);
  if (subject.length === 0) return null;

  const clipRing: Ring = [[0, 0], [rect.w, 0], [rect.w, rect.h], [0, rect.h], [0, 0]];
  let result: MultiPolygon;
  try {
    result = (polygonClipping.intersection as (...args: MultiPolygon[]) => MultiPolygon)(
      subject,
      [[clipRing]]
    );
  } catch (err) {
    // ── Level 1: manual per-ring clip ──
    // polygon-clipping can throw on degenerate hand-drawn input that survives
    // upstream trail hygiene (collinear / overlapping edges cannot be fully
    // excluded). A throw here used to be silently translated into "discard
    // the whole selection" — a lasso stroke vanishing mid-draw. Re-clip each
    // input ring against the canvas rect instead.
    console.warn(
      '[poly-clip] rect intersection fell back to manual clipping:',
      err instanceof Error ? err.message : String(err)
    );
    const manual = manualClipRingsWithRect(rings, rect);
    if (manual) return manual;
    // ── Level 2: nothing survived the fallback ──
    console.warn(
      '[poly-clip] manual rect clipping fallback produced no geometry; dropping the selection'
    );
    return null;
  }

  if (!result || result.length === 0) return null;

  const outputRings: Pt[][] = [];
  for (const polygon of result) {
    for (const ring of polygon) {
      const pts: Pt[] = ring.map(([x, y]) => ({ x, y }));
      if (pts.length > 1) {
        const first = pts[0], last = pts[pts.length - 1];
        if (first.x === last.x && first.y === last.y) pts.pop();
      }
      if (pts.length >= 3) outputRings.push(pts);
    }
  }
  return outputRings.length > 0 ? outputRings : null;
}

/**
 * Geometric union of N ring sets serialized to even-odd pathData.
 *
 * Bound by the SELF-CROSSING NORMALIZATION CONTRACT (module head): every
 * ring set goes through `toClippingMultiPolygon` before the library call.
 */
export function unionRings(...ringSets: Pt[][][]): { pathData: string; rect: Rect } | null {
  if (ringSets.length === 0) return null;

  const multiPolygons = ringSets
    .filter(rs => rs.length > 0)
    .map(rs => toClippingMultiPolygon(rs));

  if (multiPolygons.length === 0) return null;

  let result: MultiPolygon;
  try {
    // polygon-clipping.union accepts variadic multi-polygons
    result = (polygonClipping.union as (...args: MultiPolygon[]) => MultiPolygon)(...multiPolygons);
  } catch {
    // polygon-clipping can throw on degenerate inputs
    return null;
  }

  if (!result || result.length === 0) return null;

  return multiPolygonToPathData(result);
}

/**
 * Compute the geometric intersection of two paths (both defined by pathData strings).
 *
 * @param pathDataA - SVG-like M/L/Z path string (e.g. layer's visibleShape pathData)
 * @param pathDataB - SVG-like M/L/Z path string (e.g. selection's pathData)
 * @returns New pathData representing A ∩ B and its tight bounding rect, or null if empty
 *
 * Bound by the SELF-CROSSING NORMALIZATION CONTRACT (module head): both
 * parsed ring sets go through `toClippingMultiPolygon` before the library
 * call.
 */
export function intersectPathWithPath(
  pathDataA: string,
  pathDataB: string
): { pathData: string; rect: Rect } | null {
  const ringsA = parsePathDataToRings(pathDataA);
  const ringsB = parsePathDataToRings(pathDataB);

  if (!ringsA.length || !ringsB.length) return null;

  const multiPolyA = toClippingMultiPolygon(ringsA);
  const multiPolyB = toClippingMultiPolygon(ringsB);

  let result: MultiPolygon;
  try {
    result = polygonClipping.intersection(multiPolyA, multiPolyB) as MultiPolygon;
  } catch {
    // polygon-clipping can throw on degenerate inputs (e.g. collinear edges)
    return null;
  }

  if (!result || result.length === 0) return null;

  return multiPolygonToPathData(result);
}

/**
 * Compute A − B (subtract path B from path A) using polygon-clipping.difference.
 *
 * Used to punch hole masks (inverted vectorMasks) out of a layer's effective
 * visible shape. The result may be a multi-ring polygon with holes; the shared
 * `multiPolygonToPathData` serializer already emits multi-ring pathData that the
 * tile renderer clips with even-odd fill.
 *
 * @param pathDataA - SVG-like M/L/Z path string (the minuend, e.g. current effective shape)
 * @param pathDataB - SVG-like M/L/Z path string (the subtrahend, e.g. hole mask shape)
 * @returns New pathData representing A − B and its tight bounding rect, or null if
 *          the result is empty (A fully covered by B).
 *
 * Bound by the SELF-CROSSING NORMALIZATION CONTRACT (module head): both
 * parsed ring sets (and the no-subtrahend passthrough) go through
 * `toClippingMultiPolygon` before the library call / serializer.
 */
export function differencePathWithPath(
  pathDataA: string,
  pathDataB: string
): { pathData: string; rect: Rect } | null {
  const ringsA = parsePathDataToRings(pathDataA);
  const ringsB = parsePathDataToRings(pathDataB);

  if (!ringsA.length) return null;
  if (!ringsB.length) {
    // Nothing to subtract — return A unchanged (normalized through the same serializer)
    return multiPolygonToPathData(toClippingMultiPolygon(ringsA));
  }

  const multiPolyA = toClippingMultiPolygon(ringsA);
  const multiPolyB = toClippingMultiPolygon(ringsB);

  let result: MultiPolygon;
  try {
    result = polygonClipping.difference(multiPolyA, multiPolyB) as MultiPolygon;
  } catch {
    // polygon-clipping can throw on degenerate inputs (e.g. collinear edges)
    return null;
  }

  if (!result || result.length === 0) return null; // A fully covered by B → empty

  return multiPolygonToPathData(result);
}

// ─── Selection ↔ Region Overlap ─────────────────────────────────────────────

/**
 * How a selection relates to a region it is applied to.
 * - `full`: the region lies entirely inside the selection AND every point of
 *   the region is at least `featherPx` away from the selection boundary, so
 *   the soft transition band never touches the region.
 * - `partial`: any other non-empty overlap — the region pokes outside the
 *   selection, or the feather band crosses into the region. A selection that
 *   sits wholly inside the region is also `partial`: the result is cropped to
 *   the selection either way.
 * - `none`: the interiors do not overlap.
 */
export type RegionOverlap = 'full' | 'partial' | 'none';

/**
 * Overlap area below this (square pixels) is treated as empty. Rigid
 * transforms between coordinate spaces leave floating-point slivers along
 * coincident edges; anything this small cannot affect a single rendered pixel.
 */
const OVERLAP_AREA_EPSILON = 1e-3;

function multiPolygonArea(mp: MultiPolygon): number {
  let area = 0;
  for (const polygon of mp) {
    for (let k = 0; k < polygon.length; k++) {
      const ringArea = ringAreaFromCoords(polygon[k]);
      area += k === 0 ? ringArea : -ringArea;
    }
  }
  return area;
}

function pointSegmentDistance(p: Pt, a: Pt, b: Pt): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  const t = lenSq === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function segmentsCross(a: Pt, b: Pt, c: Pt, d: Pt): boolean {
  const orient = (p: Pt, q: Pt, r: Pt) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  const o1 = orient(a, b, c), o2 = orient(a, b, d), o3 = orient(c, d, a), o4 = orient(c, d, b);
  return o1 * o2 < 0 && o3 * o4 < 0;
}

/** Smallest distance between any edge of `ringsA` and any edge of `ringsB`. */
function minBoundaryDistance(ringsA: Pt[][], ringsB: Pt[][]): number {
  let best = Infinity;
  for (const ra of ringsA) {
    for (let i = 0; i < ra.length; i++) {
      const a = ra[i], b = ra[(i + 1) % ra.length];
      for (const rb of ringsB) {
        for (let j = 0; j < rb.length; j++) {
          const c = rb[j], d = rb[(j + 1) % rb.length];
          if (segmentsCross(a, b, c, d)) return 0;
          best = Math.min(
            best,
            pointSegmentDistance(a, c, d),
            pointSegmentDistance(b, c, d),
            pointSegmentDistance(c, a, b),
            pointSegmentDistance(d, a, b),
          );
        }
      }
    }
  }
  return best;
}

/**
 * Classify how `selection` overlaps `region` (both even-odd ring lists in ONE
 * coordinate space, outer rings before their holes).
 *
 * The `full` test is deliberately strict: a feathered selection only counts
 * as covering the region when the whole feather band stays outside it,
 * measured as the boundary-to-boundary distance against `featherPx` (the band
 * is taken to extend `featherPx` on both sides of the selection edge). With no
 * feather, a region exactly flush with the selection edge is `full`.
 *
 * When the boolean library rejects degenerate input the result is `partial`:
 * that routes the caller onto the per-selection fragment path, which is
 * correct for any real overlap, whereas a wrong `full` would hand back the
 * whole layer untouched.
 *
 * Bound by the SELF-CROSSING NORMALIZATION CONTRACT (module head): both ring
 * sets go through `toClippingMultiPolygon` before the library calls.
 */
export function classifyRegionOverlap(selection: Pt[][], region: Pt[][], featherPx = 0): RegionOverlap {
  const sel = toClippingMultiPolygon(selection);
  const reg = toClippingMultiPolygon(region);
  if (sel.length === 0 || reg.length === 0) return 'none';

  let intersection: MultiPolygon;
  let outside: MultiPolygon;
  try {
    intersection = polygonClipping.intersection(reg, sel) as MultiPolygon;
    outside = polygonClipping.difference(reg, sel) as MultiPolygon;
  } catch {
    return 'partial';
  }

  if (multiPolygonArea(intersection) < OVERLAP_AREA_EPSILON) return 'none';
  // Region ⊆ selection: the selection covers the region (equality included —
  // a flush cut is a covering cut). The feather check guards the soft band
  // overhanging the region edge.
  if (multiPolygonArea(outside) < OVERLAP_AREA_EPSILON) {
    if (featherPx <= 0) return 'full';
    return minBoundaryDistance(region, selection) >= featherPx ? 'full' : 'partial';
  }
  // A fully interior selection (the region's boundary is never cut) is also
  // 'partial': every cut edge is the selection's own contour either way, so
  // the routing and the vs2/vs plane formula are identical.
  return 'partial';
}
