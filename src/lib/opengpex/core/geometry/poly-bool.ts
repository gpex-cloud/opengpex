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
 * Pure boolean-geometry core shared by invert.worker.ts and its tests.
 *
 * The polygon-clipping library instance is injected: the worker loads the
 * browser bundle via importScripts (classic worker), while tests inject the
 * npm package directly. Keeping this module free of any library import is
 * what lets both entry points share one implementation.
 */

export interface Point2DLike { x: number; y: number }

/**
 * polygon-clipping API surface (subset used here). All operands and results
 * are MultiPolygons: Polygon = Ring[] = [x,y][][], MultiPolygon = Polygon[].
 */
export interface PolygonClippingLib {
  difference(
    subject: [number, number][][][],
    ...clips: [number, number][][][][]
  ): [number, number][][][];
  union(
    subject: [number, number][][][],
    ...clips: [number, number][][][][]
  ): [number, number][][][];
  intersection(
    subject: [number, number][][][],
    ...clips: [number, number][][][][]
  ): [number, number][][][];
}


export type PolyBoolOp = 'union' | 'intersection' | 'difference';

type ClippingRing = [number, number][];
type ClippingPolygon = ClippingRing[];

// ─── toClippingMultiPolygon: even-odd topology classifier ───────────────────

/** Unsigned shoelace area of an open ring (no closing duplicate required). */
function ringAreaShoelace(pts: Point2DLike[]): number {
  let area = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    area += (pts[j].x + pts[i].x) * (pts[j].y - pts[i].y);
  }
  return Math.abs(area) / 2;
}

/**
 * Even-odd ray-cast containment test against one open ring.
 *
 * NOTE: this is a third copy of the G3 "point in polygon (even-odd)"
 * contract from the geometry↔pixel translator inventory. poly-bool.ts must
 * stay import-free (the worker loads it via importScripts while tests inject
 * the npm library), so the copy lives here until the worker import seam is
 * dismantled and the contract can be shared.
 */
function evenOddContains(ring: Point2DLike[], px: number, py: number): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i].x, yi = ring[i].y;
    const xj = ring[j].x, yj = ring[j].y;
    if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

/**
 * Parametric window for a "proper" crossing. t/u must sit strictly inside
 * both segments, so endpoint touches, T-junctions and collinear overlaps
 * never count as self-intersections.
 */
const CROSS_EPS = 1e-9;
/** Denominator below this means the segments are (near) parallel. */
const PARALLEL_DEN_EPS = 1e-12;

interface SelfCrossing { x: number; y: number }

/**
 * Collect all proper self-crossing points of an open ring: every pair of
 * non-adjacent edges whose interiors cross. Adjacent edges sharing an
 * endpoint are skipped (including the wrap-around pair of the implicit ring
 * closure), as are zero-length edges. Each pair is bbox-rejected before the
 * line-line solve; the solve yields parameters t and u which must both fall
 * strictly inside (CROSS_EPS, 1 - CROSS_EPS).
 */
function findProperSelfCrossings(pts: Point2DLike[]): SelfCrossing[] {
  const n = pts.length;
  const crossings: SelfCrossing[] = [];
  for (let i = 0; i < n; i++) {
    const a1 = pts[i];
    const b1 = pts[(i + 1) % n];
    if (a1.x === b1.x && a1.y === b1.y) continue;
    const minX1 = Math.min(a1.x, b1.x), maxX1 = Math.max(a1.x, b1.x);
    const minY1 = Math.min(a1.y, b1.y), maxY1 = Math.max(a1.y, b1.y);
    for (let j = i + 2; j < n; j++) {
      // The pair (first edge, last edge) shares the implicit closure vertex.
      if (i === 0 && j === n - 1) continue;
      const a2 = pts[j];
      const b2 = pts[(j + 1) % n];
      if (a2.x === b2.x && a2.y === b2.y) continue;
      if (maxX1 < Math.min(a2.x, b2.x) || minX1 > Math.max(a2.x, b2.x)) continue;
      if (maxY1 < Math.min(a2.y, b2.y) || minY1 > Math.max(a2.y, b2.y)) continue;

      const d1x = b1.x - a1.x, d1y = b1.y - a1.y;
      const d2x = b2.x - a2.x, d2y = b2.y - a2.y;
      const den = d1x * d2y - d1y * d2x;
      if (Math.abs(den) < PARALLEL_DEN_EPS) continue; // parallel / collinear
      const wx = a2.x - a1.x, wy = a2.y - a1.y;
      const t = (wx * d2y - wy * d2x) / den;
      const u = (wx * d1y - wy * d1x) / den;
      if (t > CROSS_EPS && t < 1 - CROSS_EPS && u > CROSS_EPS && u < 1 - CROSS_EPS) {
        crossings.push({ x: a1.x + t * d1x, y: a1.y + t * d1y });
      }
    }
  }
  return crossings;
}

interface ActiveEdge {
  ax: number; ay: number; bx: number; by: number;
  ymin: number; ymax: number;
}

/** Linear x of an edge at height y (edge is never horizontal here). */
function activeEdgeXAt(e: ActiveEdge, y: number): number {
  return e.ax + ((y - e.ay) * (e.bx - e.ax)) / (e.by - e.ay);
}

/**
 * Rewrite a self-crossing ring into its even-odd-equivalent set of simple
 * trapezoid quads via slab (scanline) decomposition.
 *
 * TOLERANCE CONTRACT: every generated vertex lies ON an original ring edge.
 * Event ys are original vertex ys or crossing ys (crossings themselves lie
 * on the ring), and each quad corner x is the linear interpolation of an
 * original edge at one of those event ys — so downstream consumers (e.g. the
 * mask-fill normalization) can treat the decomposition as
 * geometry-preserving, up to plain float rounding of those interpolations.
 *
 * Why the per-slab pairing is stable: the event ys already include every
 * vertex y and every crossing y, so inside a slab no edge starts, ends, or
 * crosses another edge. Horizontal edges (y0 === y1) never cross a slab
 * interior and are excluded from the active set. The active edge set is
 * therefore constant across a slab and its x-order at the slab's mid line
 * matches its order at both slab boundaries, so pairing crossings by rank
 * (odd-even) yields non-twisting trapezoids.
 */
function decomposeSelfCrossingRing(pts: Point2DLike[], crossings: SelfCrossing[]): Point2DLike[][] {
  const edges: ActiveEdge[] = [];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    if (a.x === b.x && a.y === b.y) continue;
    if (a.y === b.y) continue; // horizontal: bounds events, never spans a slab
    edges.push({
      ax: a.x, ay: a.y, bx: b.x, by: b.y,
      ymin: Math.min(a.y, b.y), ymax: Math.max(a.y, b.y),
    });
  }

  const events = [...pts.map(p => p.y), ...crossings.map(c => c.y)].sort((a, b) => a - b);
  const uniq: number[] = [];
  for (const y of events) {
    if (uniq.length === 0 || y !== uniq[uniq.length - 1]) uniq.push(y);
  }

  // Active edge table: edges sorted by ymin enter as slabs advance; edges
  // whose ymax lies at or before the slab top leave. Endpoints are events,
  // so an edge active anywhere in a slab spans the whole slab.
  const byYmin = [...edges].sort((a, b) => a.ymin - b.ymin || a.ymax - b.ymax);
  let ptr = 0;
  const active: ActiveEdge[] = [];
  const quads: Point2DLike[][] = [];
  for (let s = 0; s < uniq.length - 1; s++) {
    const y0 = uniq[s];
    const y1 = uniq[s + 1];
    while (ptr < byYmin.length && byYmin[ptr].ymin <= y0) active.push(byYmin[ptr++]);
    for (let k = active.length - 1; k >= 0; k--) {
      if (active[k].ymax <= y0) active.splice(k, 1);
    }
    const ym = (y0 + y1) / 2;
    const withX = active
      .filter(e => e.ymax > y0 && e.ymin < y1)
      .map(e => ({ e, xm: activeEdgeXAt(e, ym) }));
    withX.sort((p, q) => p.xm - q.xm);
    if (withX.length % 2 !== 0) continue; // defensive: closed rings pair evenly
    for (let k = 0; k + 1 < withX.length; k += 2) {
      const left = withX[k].e;
      const right = withX[k + 1].e;
      const quad: Point2DLike[] = [
        { x: activeEdgeXAt(left, y0), y: y0 },
        { x: activeEdgeXAt(right, y0), y: y0 },
        { x: activeEdgeXAt(right, y1), y: y1 },
        { x: activeEdgeXAt(left, y1), y: y1 },
      ];
      // Collapse duplicate corners (trapezoids degenerating to triangles at
      // V-tips) so downstream consumers never see zero-length edges.
      const deduped: Point2DLike[] = [];
      for (const p of quad) {
        const last = deduped[deduped.length - 1];
        if (!last || last.x !== p.x || last.y !== p.y) deduped.push(p);
      }
      if (deduped.length >= 3 && ringAreaShoelace(deduped) > 0) quads.push(deduped);
    }
  }
  return quads;
}

/**
 * REPRESENTATIVE POINT RULE
 *
 * The classifier needs, per candidate region, a point guaranteed to lie
 * strictly INSIDE that region. The centroid must NOT be used: for a concave
 * or spiral ring the centroid can fall outside the ring, which flips an
 * island into a hole (or the reverse) and yields an illegal MultiPolygon
 * that the boolean library then re-fragments.
 *
 * Construction:
 * 1. Pick the extreme vertex: maximum y, ties broken by minimum x.
 * 2. No point of the ring lies below that vertex, so no interior point can
 *    exist on the far side of it either — the interior wedge at the vertex
 *    is provably the wedge spanned by its two incident edge directions, and
 *    their sum (the internal angle bisector) points into the ring. This also
 *    holds at reflex-looking spikes: a downward-pointing wedge at the global
 *    y-extreme would be entirely outside the ring (a horizontal slice below
 *    the extreme crosses nothing), so the interior wedge is always the one
 *    the bisector bisects.
 * 3. Offset the vertex by epsilon = 1e-9 × bounding-box diagonal along the
 *    bisector — small enough to stay inside at any canvas scale, large
 *    enough to survive float rounding.
 * 4. Degenerate corners: zero-length incident edges (duplicate vertices) are
 *    walked over to the nearest distinct neighbours; if the bisector itself
 *    degenerates (collinear neighbours), rotated fallback directions are
 *    tried. Every candidate is verified with the even-odd ray cast and
 *    epsilon shrinks per round, so a verified-interior point always wins.
 *    A region with no verifiable interior point (fully degenerate, e.g.
 *    zero-area) is dropped by the caller.
 *
 * Cooperation with the descending-area order: a candidate's representative
 * point is only ever containment-tested against LARGER, already-accepted
 * rings, so the epsilon offset can never leak across the boundary of a
 * region that has not been classified yet.
 */
function representativeInteriorPoint(pts: Point2DLike[]): Point2DLike | null {
  let vi = 0;
  for (let i = 1; i < pts.length; i++) {
    const p = pts[i];
    const v = pts[vi];
    if (p.y > v.y || (p.y === v.y && p.x < v.x)) vi = i;
  }
  const v = pts[vi];
  // Walk past zero-length incident edges (duplicate vertices).
  let pi = vi;
  let ni = vi;
  for (let k = 0; k < pts.length; k++) {
    pi = (pi - 1 + pts.length) % pts.length;
    if (pts[pi].x !== v.x || pts[pi].y !== v.y) break;
  }
  for (let k = 0; k < pts.length; k++) {
    ni = (ni + 1) % pts.length;
    if (pts[ni].x !== v.x || pts[ni].y !== v.y) break;
  }
  const prev = pts[pi];
  const next = pts[ni];

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  const diag = Math.hypot(maxX - minX, maxY - minY) || 1;

  const unit = (dx: number, dy: number): Point2DLike | null => {
    const len = Math.hypot(dx, dy);
    return len === 0 ? null : { x: dx / len, y: dy / len };
  };
  const u1 = unit(prev.x - v.x, prev.y - v.y);
  const u2 = unit(next.x - v.x, next.y - v.y);
  if (!u1 || !u2) return null;

  const directions: Point2DLike[] = [];
  const bisector = unit(u1.x + u2.x, u1.y + u2.y);
  if (bisector) directions.push(bisector);
  if (bisector) {
    for (const angle of [Math.PI / 4, -Math.PI / 4, Math.PI / 2, -Math.PI / 2, Math.PI]) {
      const c = Math.cos(angle);
      const s = Math.sin(angle);
      directions.push({ x: bisector.x * c - bisector.y * s, y: bisector.x * s + bisector.y * c });
    }
  }
  directions.push({ x: 0, y: -1 });

  let eps = diag * 1e-9;
  for (let round = 0; round < 5; round++) {
    for (const dir of directions) {
      const candidate = { x: v.x + dir.x * eps, y: v.y + dir.y * eps };
      if (evenOddContains(pts, candidate.x, candidate.y)) return candidate;
    }
    eps *= 0.01;
  }
  return null;
}

/** A ring (or decomposed quad) awaiting island/hole classification. */
interface RingCandidate {
  /** Open ring points (closing duplicate removed). */
  open: Point2DLike[];
  area: number;
}

/**
 * Build classification candidates from raw input rings: simple rings pass
 * through verbatim (fast path, coordinates untouched), self-crossing rings
 * are replaced by their even-odd-equivalent slab quads. Degenerate input
 * (< 3 points) is skipped.
 */
function buildRingCandidates(rings: Point2DLike[][]): RingCandidate[] {
  const candidates: RingCandidate[] = [];
  for (const ring of rings) {
    const pts = ring.map(p => ({ x: p.x, y: p.y }));
    if (pts.length > 1) {
      const first = pts[0];
      const last = pts[pts.length - 1];
      if (first.x === last.x && first.y === last.y) pts.pop();
    }
    if (pts.length < 3) continue;
    const crossings = findProperSelfCrossings(pts);
    if (crossings.length === 0) {
      candidates.push({ open: pts, area: ringAreaShoelace(pts) });
    } else {
      for (const quad of decomposeSelfCrossingRing(pts, crossings)) {
        candidates.push({ open: quad, area: ringAreaShoelace(quad) });
      }
    }
  }
  return candidates;
}

/** An already-classified region kept for the containment scan. */
interface AcceptedRegion {
  /** Open ring points, for even-odd containment tests of later candidates. */
  open: Point2DLike[];
  /** The clipping polygon the region's coords belong to. */
  polygon: ClippingPolygon;
  /** False for holes — holes still count toward nesting depth. */
  isIsland: boolean;
}

/**
 * Classify candidates into a legal MultiPolygon.
 *
 * Candidates are processed by DESCENDING area — an outer ring always has
 * more area than the holes nested inside it, so input order never matters.
 * For each candidate, its representative point (REPRESENTATIVE POINT RULE
 * above) is even-odd-tested against every already-accepted region — ISLANDS
 * AND HOLES ALIKE — and the parity of that containment depth decides island
 * vs hole: even depth → new top-level island; odd depth → hole of the
 * innermost containing island (the last containing island in the descending
 * list: a hole is always strictly smaller than its island). Counting only
 * islands would read an island nested inside a hole (depth 2) as a second
 * hole of the outer island, and every boolean would then destroy it — the
 * island-in-hole structure is exactly why holes participate in the depth
 * scan. Because every candidate is itself the even-odd region of (a piece
 * of) an input ring, this parity classification reproduces flat even-odd
 * semantics exactly. Candidates without a verifiable interior point (fully
 * degenerate) are skipped.
 */
function classifyRingCandidates(candidates: RingCandidate[]): ClippingPolygon[] {
  candidates.sort((a, b) => b.area - a.area);
  const accepted: AcceptedRegion[] = [];
  for (const candidate of candidates) {
    if (candidate.area <= 0) continue;
    const rep = representativeInteriorPoint(candidate.open);
    if (!rep) continue;
    const coords: ClippingRing = candidate.open.map(p => [p.x, p.y]);
    coords.push([coords[0][0], coords[0][1]]);
    let depth = 0;
    let innermostIsland: AcceptedRegion | null = null;
    for (const region of accepted) {
      if (evenOddContains(region.open, rep.x, rep.y)) {
        depth++;
        if (region.isIsland) innermostIsland = region;
      }
    }
    if (depth % 2 === 1 && innermostIsland) {
      innermostIsland.polygon.push(coords);
      // Holes join the scan list: regions inside them carry extra nesting
      // depth even though they attach to the same island polygon.
      accepted.push({ open: candidate.open, polygon: innermostIsland.polygon, isIsland: false });
    } else {
      accepted.push({ open: candidate.open, polygon: [coords], isIsland: true });
    }
  }
  return accepted.filter(region => region.isIsland).map(region => region.polygon);
}

/**
 * Convert Point2D rings to a polygon-clipping MultiPolygon with EVEN-ODD
 * semantics: returns one Polygon (outer ring + holes) per island.
 *
 * PITFALL this converter exists for: polygon-clipping@0.15.7 interprets a
 * SELF-CROSSING input ring by NON-ZERO winding, not even-odd (measured on a
 * one-stroke pentagram: the library reads a solid star of ~1455 px² where
 * the even-odd truth is the 5-arm region of ~1005 px²). Every other
 * geometry consumer in the pipeline (ants path, vmask shader, hit tests,
 * path serialization) is even-odd, so a raw self-crossing ring handed to the
 * library silently switches fill semantics. This converter therefore runs a
 * per-ring proper-crossing detection first; a clean ring passes through
 * verbatim (fast path, zero behavioural change), a self-crossing ring is
 * rewritten into its even-odd-equivalent set of simple slab quads (see
 * decomposeSelfCrossingRing) BEFORE the library sees it.
 *
 * Island/hole classification contract: see classifyRingCandidates (area
 * descending, representative-point containment, parity nesting). Rings with
 * fewer than 3 points are skipped; an empty or fully degenerate input
 * yields []. All output rings are closed (first == last point) as the
 * library requires.
 */
export function toClippingMultiPolygon(rings: Point2DLike[][]): [number, number][][][] {
  if (!rings || rings.length === 0) return [];
  return classifyRingCandidates(buildRingCandidates(rings));
}

/**
 * Flatten a polygon-clipping MultiPolygon result into Point2D rings
 * (closing duplicate points removed, degenerate rings dropped).
 */
export function flattenResult(result: [number, number][][][]): Point2DLike[][] {
  const outputRings: Point2DLike[][] = [];
  for (const polygon of result) {
    for (const ring of polygon) {
      const pts = ring.map(([x, y]) => ({ x, y }));
      if (pts.length > 1) {
        const first = pts[0];
        const last = pts[pts.length - 1];
        if (first.x === last.x && first.y === last.y) {
          pts.pop();
        }
      }
      if (pts.length >= 3) {
        outputRings.push(pts);
      }
    }
  }
  return outputRings;
}

/**
 * Boolean combine between two ring sets sharing one coordinate space:
 * union, difference or intersection.
 *
 * OPERAND CONTRACT: each ring set goes through toClippingMultiPolygon before
 * the library sees it, so every island stays a top-level polygon of a
 * MultiPolygon operand. Stuffing all rings into ONE polygon instead makes
 * the library read islands after the first as holes (measured: a figure-8
 * selection halves its area on union, and inverting it backfills the lost
 * island as a hole).
 *
 * NULL CONTRACT — null has two distinct meanings, and callers separate them
 * through the worker protocol's `error` field (never by treating every null
 * as "clear the selection"):
 *   1. Legal EMPTY result (e.g. Alt-subtract removed everything): this
 *      module returns null WITHOUT raising. The worker reports
 *      `rings: null` with no `error`; that is a true empty result and the
 *      caller may legitimately clear the selection.
 *   2. LIBRARY FAILURE: the lib.* call threw; this module catches the
 *      exception and folds it into null so no exception ever crosses the
 *      module boundary. Failure = null = the caller must keep the existing
 *      selection unchanged — a failed combine must never masquerade as an
 *      empty result and wipe the user's selection. Exceptions that still
 *      reach the worker handler (worker-side surprises outside this
 *      module's lib calls) surface in the protocol's `error` field.
 *
 * Degenerate operands short-circuit without invoking the library:
 *   union with no base = the incoming ring set as-is
 *   difference with no base = nothing to subtract from → empty
 *   empty incoming = no-op (union keeps base, difference/intersection → empty)
 */
export function computeBooleanRings(
  lib: PolygonClippingLib,
  op: PolyBoolOp,
  base: Point2DLike[][],
  incoming: Point2DLike[][]
): Point2DLike[][] | null {
  if (!incoming || incoming.length === 0) {
    return op === 'union' ? base.map(r => r.map(p => ({ ...p }))) : null;
  }
  if (!base || base.length === 0) {
    return op === 'difference' ? null : incoming.map(r => r.map(p => ({ ...p })));
  }

  const baseMulti = toClippingMultiPolygon(base);
  const incomingMulti = toClippingMultiPolygon(incoming);

  let result: [number, number][][][];
  try {
    result =
      op === 'union'
        ? lib.union(baseMulti, incomingMulti)
        : op === 'intersection'
          ? lib.intersection(baseMulti, incomingMulti)
          : lib.difference(baseMulti, incomingMulti);
  } catch {
    // Library failure: null = caller keeps the existing selection. Never
    // let this read as an empty result that clears the selection.
    return null;
  }

  if (!result || result.length === 0) return null;

  const outputRings = flattenResult(result);
  return outputRings.length > 0 ? outputRings : null;
}

/**
 * Invert a selection against the canvas rectangle: result = canvas − rings.
 *
 * The selection rings go through toClippingMultiPolygon (MultiPolygon clip
 * operand — see computeBooleanRings for why one stuffed Polygon is wrong);
 * the subject is the canvas rectangle. Empty input inverts to the full
 * canvas rect.
 *
 * NULL CONTRACT: same two meanings as computeBooleanRings — a legal empty
 * difference (selection covered the whole canvas) returns null without
 * raising, and a library throw is folded into null so the caller keeps the
 * existing selection instead of clearing it. Callers separate the two via
 * the worker protocol's `error` field.
 */
export function computeInvertRings(
  lib: PolygonClippingLib,
  rings: Point2DLike[][],
  canvasW: number,
  canvasH: number
): Point2DLike[][] | null {
  if (!rings || rings.length === 0) {
    return [
      [
        { x: 0, y: 0 },
        { x: canvasW, y: 0 },
        { x: canvasW, y: canvasH },
        { x: 0, y: canvasH },
      ],
    ];
  }

  const subject: ClippingRing[] = [
    [[0, 0], [canvasW, 0], [canvasW, canvasH], [0, canvasH], [0, 0]],
  ];
  const clip = toClippingMultiPolygon(rings);

  let result: [number, number][][][];
  try {
    result = lib.difference([subject], clip);
  } catch {
    // Library failure: null = caller keeps the existing selection.
    return null;
  }
  if (!result || result.length === 0) return null;

  const outputRings = flattenResult(result);
  return outputRings.length > 0 ? outputRings : null;
}
