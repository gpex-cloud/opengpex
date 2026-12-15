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

import {
  InteractionHandler,
  LocalPoint,
  LocalPolygon,
  Frame,
  GeometryService,
  Point2D,
  Rect,
  PolygonFlags,
  asLocalPoint,
  asLocalPolygon,
  asLocalRect,
} from '@opengpex/editor/core/types';
import { getClipBox } from '@opengpex/editor/core/helpers/selection';
import { ClipOptionsAPI } from '../../../../options/ClipOptions/protocols';
import type { ClipToolAAMap } from '../../../../options/ClipOptions/protocols';
import { makeClipToolGuard, commitPeelOnFreshDraw } from '../guard';
import { booleanOpFromModifiers, combineWithSelection, intersectPolygonWithCanvas } from '../boolean';


/**
 * lassoPreviewPathRef
 *
 * Module-level shared ref slot for the live lasso preview SVG <path>. The
 * ClipOverlay component (`components.tsx`) installs the DOM element here on
 * mount, and `createLassoHandler` reads it during `onStart` / `onMove` / `onEnd`
 * to update the screen-space `d` attribute **without going through React or
 * the redux store**.
 *
 * Rationale: the lasso trail is a high-frequency, throwaway visual — pushing
 * it through `setIrregularCropBox` per pointermove would (a) spam the undo
 * stack, (b) re-render the entire React tree, (c) defeat fast-track. Mirrors
 * the BrushOverlay's "draw on offscreen canvas, commit on pointerup" pattern.
 */
export const lassoPreviewPathRef: { current: SVGPathElement | null } = { current: null };

// ─── Internal Helpers ──────────────────────────────────────────────────────────

/**
 * Encode a frame-local LocalPoint trail into a screen-space SVG `d` attribute.
 * The lasso preview path lives at viewport (0, 0) (no group transform), so we
 * project frame-local → screen on every emit.
 *
 * We deliberately do NOT append a trailing `Z` here: while the user is still
 * dragging, the polygon is unfinished and a closing segment would spuriously
 * connect the cursor back to the start point.
 */
function buildScreenPathD(
  trail: LocalPoint[],
  e: { activeFrame: Frame; geometry: GeometryService }
): string {
  if (trail.length < 2) return '';
  const segs: string[] = [];
  for (let i = 0; i < trail.length; i++) {
    const p = trail[i];
    const sp = e.geometry.space.localToScreen(p.x, p.y, e.activeFrame.camera);
    segs.push(`${i === 0 ? 'M' : 'L'} ${sp.x} ${sp.y}`);
  }
  return segs.join(' ');
}

// ─── Commit Hygiene (module-level pure helpers, buildScreenPathD precedent) ────

/**
 * Commit-time area thresholds (document-coordinate px², like every selection
 * area in this codebase — canvas px, not screen px):
 *
 * - MIN_RING_AREA: micro-fragment rings at or below this area are clipping
 *   noise, not user intent. A self-crossing trail is split by the clipper
 *   into several rings, and the crossing seams routinely shed slivers of a
 *   fraction of a pixel — those slivers would otherwise poison downstream
 *   boolean/invert classification for zero visual benefit. 1 px² is the
 *   smallest area a pixel-aligned selection edge loop can meaningfully
 *   enclose.
 * - MIN_LASSO_AREA: the whole committed selection (total of surviving rings)
 *   must exceed this, otherwise the gesture is an accidental micro-drag and
 *   is discarded. Dropping it is normal UX, not a failure: no HUD.
 */
const MIN_RING_AREA = 1;
const MIN_LASSO_AREA = 8;

/**
 * Remove degenerate geometry from a finished lasso trail BEFORE the canvas
 * clip sees it. Hand-drawn trails accumulate three kinds of junk on the
 * integer pixel grid, and every one of them feeds the clipper degenerate
 * overlapping edges that raise the odds of spurious clipping failures and
 * micro-fragment shedding:
 *
 *   1. adjacent duplicate vertices — a freehand pause samples the same
 *      pixel cell repeatedly (snapToPixel quantizes nearby moves identically),
 *      producing zero-length edges;
 *   2. zero-area backtracking spikes — a round trip A→B→A encloses nothing
 *      but self-touches the trail at A. Chained spikes (A→B→A→C→A) collapse
 *      the same way once the first round trip is gone, so the scan repeats
 *      until the trail is stable (removals can expose new spikes);
 *   3. a trailing repeat of the start vertex — a hand-drawn closure (or the
 *      snap-to-start release) re-emits the start point; the polygon closes
 *      implicitly, so the duplicate is dropped.
 *
 * Pure: the input trail is never mutated; a fresh array is returned.
 *
 * Scope: this is lasso-specific input hygiene for hand-drawn trails, not a
 * shared geometry operator — callers elsewhere never have raw pointer trails,
 * so it lives here rather than in core/geometry.
 */
export function pruneDegenerateSegments(trail: LocalPoint[]): LocalPoint[] {
  // Repeat until stable: collapsing one round trip can bring a previously
  // separated pair of points into adjacency or expose a further spike, so
  // every shortening pass triggers a fresh scan over the shortened trail.
  let pts = trail;
  let changed = true;
  while (changed) {
    changed = false;
    // Stack scan: `out` holds the kept prefix. A point is dropped when it
    // duplicates the last kept point (zero-length edge) or duplicates the
    // second-to-last kept point — the latter is the returning leg A→B→A,
    // where the intermediate B is popped and the returning A is skipped.
    const out: LocalPoint[] = [];
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const prev = out[out.length - 1];
      if (prev && prev.x === p.x && prev.y === p.y) {
        changed = true;
        continue;
      }
      const beforePrev = out[out.length - 2];
      if (beforePrev && beforePrev.x === p.x && beforePrev.y === p.y) {
        out.pop(); // drop the excursion vertex B; skip the returning A
        changed = true;
        continue;
      }
      out.push(p);
    }
    pts = out;
  }
  // Closure duplicate: with the trail stable, an endpoint equal to the start
  // vertex is a redundant closing repeat. Removing only the tail cannot
  // expose new duplicates or spikes (the interior triples were just
  // validated), so a single trim here is sufficient.
  if (pts.length > 1) {
    const first = pts[0];
    const last = pts[pts.length - 1];
    if (first.x === last.x && first.y === last.y) pts = pts.slice(0, -1);
  }
  return pts;
}

/** Result of {@link filterFragmentRings} (kept geometry + trace counters). */
interface FragmentFilterResult {
  /** Rebuilt polygon over the surviving rings (bounds recomputed). */
  polygon: LocalPolygon;
  /** How many rings survived the per-ring area filter. */
  keptCount: number;
  /** How many micro-fragment rings were removed. */
  droppedCount: number;
}

/**
 * Per-ring micro-fragment filter + total-area verdict for a clipped lasso
 * result. The clipper splits a self-crossing trail into several rings, and
 * the caller must judge the WHOLE ring set — not just rings[0], which may
 * itself be a seam sliver while rings[1] is the region the user actually
 * drew (judging rings[0] alone discarded valid selections).
 *
 * Semantics:
 *   - rings below MIN_RING_AREA are dropped individually (clipping noise);
 *   - if nothing survives or the surviving total area is below
 *     MIN_LASSO_AREA, the whole gesture is discarded → null;
 *   - otherwise the surviving rings are assembled into a fresh LocalPolygon
 *     with bounds recomputed over SURVIVING rings only (a dropped fragment
 *     outside the main shape otherwise leaves a stale, inflated bbox — the
 *     same assembly contract as intersectPolygonWithCanvas /
 *     combineWithSelection, with the gesture's AA/feather flags preserved).
 *
 * Pure: the input rings are never mutated; area and bounds math is injected
 * (the GeometryService methods) so this stays a unit-testable decision core.
 * Returns null on discard — a normal-UX drop for micro-drags, NOT a failure
 * (callers must not surface a HUD for it).
 */
export function filterFragmentRings(
  rings: LocalPoint[][],
  computeRingArea: (ring: Point2D[]) => number,
  computePolygonBounds: (rings: Point2D[][]) => Rect,
  flags?: PolygonFlags
): FragmentFilterResult | null {
  const kept: LocalPoint[][] = [];
  let droppedCount = 0;
  let totalArea = 0;
  for (const ring of rings) {
    const area = computeRingArea(ring);
    if (area < MIN_RING_AREA) {
      droppedCount++;
      continue;
    }
    kept.push(ring);
    totalArea += area;
  }
  if (kept.length === 0 || totalArea < MIN_LASSO_AREA) return null;
  const bounds = computePolygonBounds(kept);
  return {
    polygon: asLocalPolygon(kept, asLocalRect(bounds), flags),
    keptCount: kept.length,
    droppedCount,
  };
}

// Dev-only trace for debugging lasso event dispatch issues.
const LASSO_TRACE = false;
function lassoTrace(...args: unknown[]) {
  if (LASSO_TRACE) console.info('[Lasso]', ...args);
}

function clearPreview() {
  if (lassoPreviewPathRef.current) {
    lassoPreviewPathRef.current.setAttribute('d', '');
  }
}

// ─── Handler ───────────────────────────────────────────────────────────────────

/**
 * createLassoHandler — free-form polygon selection
 *
 * Lifecycle:
 *   onStart     start trail with first frame-local point + clear preview
 *   onMove      append point (skipping duplicates), repaint preview path d
 *               (screen space, no redux)
 *   onEnd       prune degenerate segments → (≥3 points) → canvas clip →
 *               fragment filter + total-area verdict → write clip slot
 *               always clear preview + reset trail
 */
/**
 * Snap-to-start threshold in screen pixels.
 * Uses the same dynamic-threshold concept from core/geometry/operators/snapping.ts:
 *   screenThreshold / cameraScale → constant visual radius regardless of zoom.
 */
const SNAP_TO_START_SCREEN_PX = 10;

export const createLassoHandler = (): InteractionHandler => {
  let trail: LocalPoint[] = [];
  let active = false;
  // Cached AA state for the current gesture — read once at onStart.
  let gestureAA = true;
  // Cached toolbar feather for the current gesture — a fresh (replacing)
  // draw bakes the current slider value into the new selection; a boolean
  // combine ignores this (the result inherits the BASE selection's flags).
  let gestureFeather = 0;
  // Selection entity present when the gesture started. Boolean combine
  // (Shift/Alt) folds the freshly drawn polygon into this base instead of
  // replacing it. Immutable store updates keep the captured reference intact
  // while the gesture runs.
  let gestureBase: LocalPolygon | null = null;
  // Whether the current pointer is snapped to start (within threshold).
  let snappedToStart = false;

  return {
    id: 'clip-lasso',
    priority: 110,
    // Shift/Alt spring channels: lasso drawing claims them for boolean
    // union/difference (see the rect handler for the full rationale).
    springOverride: ['shift', 'alt'],

    test: (e) => {
      if (!makeClipToolGuard('lasso')(e)) return false;

      const me = e.nativeEvent as MouseEvent;
      const target = me.target as HTMLElement;
      if (target.closest('button, a, input, [data-role="ui"], [contenteditable]')) return false;

      // Accept clicks outside canvas — onStart will clamp to canvas edge.
      // This allows starting a lasso selection from the canvas border
      // (Photoshop-style edge-aligned selection workflow).
      // Bare spring fallback: Shift/Alt held with no selection to combine
      // into → yield the press to the global layer-move spring. The handler
      // declares the channels via springOverride (boolean union/difference).
      if ((e.spring.shift || e.spring.alt) && !getClipBox(e.activeFrame)) return false;
      return true;
    },

    onStart: (e) => {
      // A fresh plain draw while a peel session is undecided is an
      // implicit COMMIT with slot handoff (ruling 2026-12-06, A2-parallel
      // amendment): the settle bakes async and never touches the slot, so
      // the trail starts right away and the pointer-up write replaces the
      // old ants — draw and bake run in parallel.
      commitPeelOnFreshDraw(e);
      active = true;
      const clipBox = getClipBox(e.activeFrame);
      // Fresh gesture with no selection on canvas: inherit the lasso tool's
      // persistent AA preset; an existing selection keeps its own entity flag.
      const toolAAMap = e.state.getStateSignal<ClipToolAAMap | undefined>(ClipOptionsAPI.signals.clipToolAA);
      gestureAA = clipBox ? (clipBox.antiAliased ?? true) : (toolAAMap?.lasso ?? false);
      gestureFeather = e.state.getStateSignal<number | undefined>(ClipOptionsAPI.signals.clipFeather) ?? 0;
      gestureBase = clipBox;

      let { x: clampedX, y: clampedY } = e.geometry.space.clampPointToRect(e.point.canvas, e.activeFrame.canvas);
      // Always snap to pixel grid — ensures integer coordinates regardless of AA mode.
      // This aligns lasso behavior with rect/wand (always pixel-aligned vertices),
      // fixes floating-point dimensions in LayerDimensionsPanel, and guarantees
      // correct stair-stepping when AA is toggled off after drawing.
      const snappedStart = e.geometry.snapping.snapToPixel({ x: clampedX, y: clampedY });
      clampedX = snappedStart.x;
      clampedY = snappedStart.y;
      trail = [asLocalPoint({ x: clampedX, y: clampedY })];
      if (lassoPreviewPathRef.current) {
        const sp = e.geometry.space.localToScreen(clampedX, clampedY, e.activeFrame.camera);
        lassoPreviewPathRef.current.setAttribute('d', `M ${sp.x} ${sp.y}`);
      }
      lassoTrace('onStart', 'trail=', trail.length, 'previewRef=', !!lassoPreviewPathRef.current, 'aa=', gestureAA);
    },

    onMove: (e) => {
      if (!active) return;
      // Drag-time freedom: the trail may wander outside the canvas (the
      // preview line draws into the workspace — accepted display state). The
      // canvas constraint applies at COMMIT time (onEnd intersects the ring
      // with the canvas). The start point stays edge-clamped in onStart: an
      // outside-canvas press begins the trail at the nearest canvas edge
      // (Photoshop Marquee behavior).
      const snappedMove = e.geometry.snapping.snapToPixel({ x: e.point.canvas.x, y: e.point.canvas.y });
      const pointX = snappedMove.x;
      const pointY = snappedMove.y;

      // ── Snap-to-start: dynamic threshold (constant screen px regardless of zoom) ──
      // Mirrors the pattern from core/geometry/operators/snapping.ts:
      //   dynamicThreshold = screenThreshold / cameraScale
      const start = trail[0];
      if (trail.length >= 8 && start) {
        const startScreen = e.geometry.space.localToScreen(start.x, start.y, e.activeFrame.camera);
        const curScreen = e.geometry.space.localToScreen(pointX, pointY, e.activeFrame.camera);
        const screenDist = Math.hypot(curScreen.x - startScreen.x, curScreen.y - startScreen.y);

        if (screenDist < SNAP_TO_START_SCREEN_PX) {
          // Snap: don't append the wobbly point, just show closed preview
          snappedToStart = true;
          if (lassoPreviewPathRef.current) {
            lassoPreviewPathRef.current.setAttribute('d', buildScreenPathD(trail, e) + ' Z');
          }
          return;
        }
      }

      // Not snapped — reset flag and append normally, but skip consecutive
      // duplicates: a freehand pause re-samples the same integer pixel cell
      // (snapToPixel quantizes nearby moves identically), and every repeated
      // vertex adds a zero-length degenerate edge. Those degenerate overlap
      // edges raise the odds of clipping trouble at commit time and change
      // nothing about the preview, so drop them at the source.
      const lastPoint = trail[trail.length - 1];
      if (lastPoint && lastPoint.x === pointX && lastPoint.y === pointY) {
        return;
      }
      const p = asLocalPoint({ x: pointX, y: pointY });
      trail.push(p);
      if (lassoPreviewPathRef.current) {
        lassoPreviewPathRef.current.setAttribute('d', buildScreenPathD(trail, e));
      }
      if (trail.length % 5 === 0) {
        lassoTrace('onMove', 'trail=', trail.length);
      }
    },

    onEnd: (e) => {
      let committed = false;
      // Dev-trace bookkeeping for the cleanup pipeline: trail size before/
      // after degeneracy pruning and ring count before/after fragment
      // filtering. Logged from `finally` so every exit path reports what ran.
      let pointsBeforePrune = 0;
      let pointsAfterPrune = 0;
      let ringsBeforeFilter = 0;
      let ringsAfterFilter = 0;
      try {
        if (!active) return;

        // Static click (no meaningful drag) = clear selection (Photoshop behavior).
        // Unified with clipbox: single click dismisses, no double-click needed.
        if (trail.length < 3) {
          e.actions.executeCommand(ClipOptionsAPI.commands.resetBox.uid);
          return;
        }

        // ── Snap-to-start spike trim ──
        // If the user released while snapped to start, trim trailing points
        // that wandered into the snap radius. This removes the V-shaped spike
        // that forms when the cursor oscillates near the start point.
        if (snappedToStart && trail.length > 3) {
          const start = trail[0];
          // Use canvas-local distance with a generous radius (dynamic threshold
          // converted to local space). We trim from the end while points are
          // within 2× the snap threshold in local coords.
          const cameraScale = e.activeFrame.camera?.k || 1;
          const localThreshold = (SNAP_TO_START_SCREEN_PX * 2) / cameraScale;
          while (trail.length > 3) {
            const last = trail[trail.length - 1];
            const dist = Math.hypot(last.x - start.x, last.y - start.y);
            if (dist < localThreshold) {
              trail.pop();
            } else {
              break;
            }
          }
        }

        // ── Degeneracy pruning (BEFORE the canvas clip) ──
        // Drop duplicate vertices, zero-area round trips and the closure
        // repeat so the clipper only ever sees a degeneracy-free ring (see
        // pruneDegenerateSegments for why each shape is harmful).
        pointsBeforePrune = trail.length;
        const ring = pruneDegenerateSegments(trail);
        pointsAfterPrune = ring.length;
        // A trail that collapses below a triangle is a static click under a
        // different name — same resetBox semantics as the raw trail.length<3
        // guard above.
        if (ring.length < 3) {
          e.actions.executeCommand(ClipOptionsAPI.commands.resetBox.uid);
          return;
        }

        // ── Draw-entry canvas intersection ──
        // The draw entry is the one canvas-constrained entry: the committed
        // ring is intersected with the canvas first. A ring entirely outside
        // clips to nothing → discard the write ("drawn outside the canvas =
        // nothing drawn"). Area validation runs AFTER the clip so a huge
        // sweep that lands entirely outside the canvas is not counted as a
        // valid selection.
        const clipped = intersectPolygonWithCanvas([ring], e.activeFrame.canvas, e.geometry, {
          antiAliased: gestureAA,
          feather: gestureFeather,
        });
        if (!clipped) {
          return;
        }

        // ── Fragment filter + whole-selection area verdict ──
        // Judge the WHOLE ring set, not rings[0]: a self-crossing trail is
        // split into several rings and rings[0] may itself be a seam sliver
        // while rings[1] is the region the user actually drew (the old
        // rings[0]-only check discarded such valid selections). Micro
        // fragment rings are dropped individually; the gesture survives when
        // the surviving total area is meaningful. A discard here is normal
        // UX (an accidental micro-drag) — no HUD.
        ringsBeforeFilter = clipped.rings.length;
        const filtered = filterFragmentRings(
          clipped.rings,
          (ring) => e.geometry.polygon.computeRingArea(ring),
          (rings) => e.geometry.polygon.computePolygonBounds(rings),
          { antiAliased: gestureAA, feather: gestureFeather }
        );
        if (!filtered) {
          return;
        }
        ringsAfterFilter = filtered.keptCount;

        // Only rebuild when fragments were actually dropped: the clipped
        // polygon's bounds cover ALL result rings, so dropping a fragment
        // invalidates them and the polygon must be reassembled over the
        // surviving rings (filterFragmentRings already did, bounds included).
        let polygon = clipped;
        if (filtered.droppedCount > 0) {
          polygon = filtered.polygon;
        }

        // Boolean combine (P5): Shift unions / Alt subtracts the new lasso
        // into the selection that existed when the gesture started. The
        // worker roundtrip is awaited in a detached async block — onEnd's
        // return value is ignored by the dispatcher, and the single
        // updateFrame below (whether raw or combined) keeps one undo step.
        //
        // Three-state handling: `error` must NOT touch confinement (the
        // existing selection stays as-is — a failed combine never wipes it)
        // and surfaces a HUD error; `empty` is a legal clear (Alt subtracted
        // everything); `ok` writes the combined polygon.
        const op = booleanOpFromModifiers(e.spring.shift, e.spring.alt);
        if (op && gestureBase) {
          const base = gestureBase;
          void combineWithSelection(base, polygon, op, e.geometry).then((combined) => {
            if (combined.status === 'error') {
              e.actions.setInteraction({
                hud: { message: 'Selection combine failed; the existing selection is kept.', type: 'error' },
              });
              return;
            }
            e.actions.updateFrame(
              e.activeFrame.id,
              { confinement: combined.status === 'ok' ? combined.polygon : null }
            );
          });
        } else {
          e.actions.updateFrame(e.activeFrame.id, { confinement: polygon });
        }
        committed = true;

      } finally {
        lassoTrace(
          'onEnd  ',
          'trail=', trail.length,
          'pruned=', pointsBeforePrune, '->', pointsAfterPrune,
          'rings=', ringsBeforeFilter, '->', ringsAfterFilter,
          'committed=', committed, 'snapped=', snappedToStart
        );
        trail = [];
        active = false;
        gestureAA = true;
        gestureFeather = 0;
        gestureBase = null;
        snappedToStart = false;
        clearPreview();
      }
    },
  };
};
