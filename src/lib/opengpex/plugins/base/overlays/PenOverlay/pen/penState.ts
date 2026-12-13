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
 * toolState.ts — Pure pen-tool state machine.
 *
 * Every transition of the pen drawing session is a pure function over an
 * immutable-ish `PenToolState`, so the whole interaction grammar (place,
 * drag handles, close, end, undo-pop, delete, smooth/corner toggle) is
 * unit-testable without any DOM, React or store. The live instance lives in
 * a module-level volatile store (see `interactions.ts`); React and the
 * interaction handlers read it through the same accessors.
 *
 * Coordinate contract: DRAFT anchors are FRAME-LOCAL (canvas) points. The
 * draft is a volatile in-progress session that must survive active-layer
 * switches and must not need a layer transform to render, so it is kept in
 * the same space the pointer reports; conversion to layer-local happens once
 * at commit time. COMMITTED paths (`PenPathData` on a layer) are
 * LAYER-LOCAL, per the payload's own contract.
 */

import type { Point2D } from '@opengpex/editor/core/types';
import type { PenAnchor, PenPathData, PenSubPath } from './types';
import { splitCubic } from './bezier';

// ─── State shape ───────────────────────────────────────────────────────────────

/**
 * One in-progress subpath of the drawing session. Anchors are frame-local.
 */
export interface PenDraftSubPath {
  anchors: PenAnchor[];
  closed: boolean;
}

/** The volatile drawing session (`null` = no active session). */
export interface PenDraft {
  subpaths: PenDraftSubPath[];
}

/** Which subpath/anchor of a path is selected, and what part of the anchor. */
export interface PenSelection {
  /** Owning layer id (committed pen layers are the edit targets). */
  layerId: string;
  pathIdx: number;
  anchorIdx: number;
  kind: 'anchor' | 'handleIn' | 'handleOut';
}

export interface PenToolState {
  draft: PenDraft | null;
  /**
   * Selection on a COMMITTED path (layer's `penData`). Only meaningful while
   * `draft === null` — during a drawing session every click belongs to the
   * draft, so the selection is cleared whenever a session starts.
   */
  selected: PenSelection | null;
  /**
   * Freeze intent — Enter/Esc ended the receptive subpath and the NEXT
   * placed anchor must open a fresh one. This is tool-session memory, NOT
   * draft data: it never enters the draft payload, never persists across
   * frame swaps, and is stored as a flag instead of the empty "marker"
   * subpath the payload used to carry (a marker wrote an invisible undo
   * step every time the user pressed Enter). The flag rides the state
   * machine so the whole freeze grammar stays pure and testable; the
   * session layer keeps it alive across gestures and clears it on any
   * external draft change (undo, frame switch, another tool's commit).
   */
  frozen: boolean;
}

export const emptyPenToolState = (): PenToolState => ({ draft: null, selected: null, frozen: false });

/**
 * The pen tool's coarse phase, published as the scoped public `pen_phase`
 * signal. 'drawing' = a draft session holds the scratch slot; 'editing' is
 * reserved for the committed-path editing batch (Phase 3).
 */
export type PenPhase = 'idle' | 'drawing' | 'editing';

/** Draft-anchor selection (tool state, never enters a slot or undo stack). */
export interface PenDraftSelection {
  pathIdx: number;
  anchorIdx: number;
}

// ─── Draft session lifecycle ───────────────────────────────────────────────────

/** Opens a drawing session with one empty, open subpath ready for anchors. */
export function startDraft(state: PenToolState): PenToolState {
  return { draft: { subpaths: [{ anchors: [], closed: false }] }, selected: null, frozen: state.frozen };
}

export function cancelDraft(state: PenToolState): PenToolState {
  return { ...state, draft: null, selected: null, frozen: false };
}

/**
 * The last subpath is "receptive" when it is open (its next anchor continues
 * it). After close/end, `advanceToReceptive` lazily opens a fresh subpath so
 * the next click starts a new one — holes come from drawing several closed
 * subpaths in one session (committed as evenodd rings).
 */
function receptive(draft: PenDraft): PenDraftSubPath {
  const last = draft.subpaths[draft.subpaths.length - 1];
  if (last && !last.closed) return last;
  const next: PenDraftSubPath = { anchors: [], closed: false };
  draft.subpaths.push(next);
  return next;
}


/**
 * Places a sharp anchor at `pt`. Continues the receptive subpath; a pending
 * freeze intent is CONSUMED here — the anchor opens a fresh subpath instead
 * of extending the frozen one, and the intent clears (the marker subpath is
 * created and consumed inside the same gesture's write, never as a step of
 * its own). No-op without a session (handlers call `startDraft` first).
 */
export function placeAnchor(state: PenToolState, pt: Point2D): PenToolState {
  if (!state.draft) return state;
  let frozen = state.frozen;
  if (frozen) {
    state.draft.subpaths.push({ anchors: [], closed: false });
    frozen = false;
  }
  const sub = receptive(state.draft);
  sub.anchors.push({ x: pt.x, y: pt.y, handleIn: null, handleOut: null });
  return { ...state, frozen };
}

/**
 * Drag-follow for the freshly placed anchor: pulls its outgoing handle toward
 * `cursor` (relative offset) and mirrors it into the incoming handle for a
 * smooth anchor. While `altKey` is held MID-DRAG (Photoshop's corner-fold
 * gesture) the outgoing handle keeps following the cursor but the incoming
 * handle is FROZEN — the previous segment keeps its curvature bit-for-bit
 * while the next segment turns toward a new direction. A near-zero drag
 * retracts the outgoing handle; the incoming handle only collapses with it
 * in the plain symmetric path (where both sides were set together) — an
 * Alt-frozen incoming handle always survives the collapse.
 */
export function dragNewHandles(
  state: PenToolState,
  cursor: Point2D,
  altKey: boolean,
): PenToolState {
  const draft = state.draft;
  if (!draft) return state;
  const sub = draft.subpaths[draft.subpaths.length - 1];
  const anchor = sub?.anchors[sub.anchors.length - 1];
  if (!anchor) return state;

  const out = { x: cursor.x - anchor.x, y: cursor.y - anchor.y };
  if (Math.hypot(out.x, out.y) < 1) {
    anchor.handleOut = null;
    if (!altKey) anchor.handleIn = null;
  } else {
    anchor.handleOut = out;
    // `|| 0` normalizes -0 so structural equality in tests/logs stays sane.
    anchor.handleIn = altKey ? anchor.handleIn : { x: -out.x || 0, y: -out.y || 0 };
  }
  return { ...state };
}

/**
 * Gesture-end settle for the freshly placed anchor: a click without a real
 * drag leaves no outgoing handle (a sharp anchor); a real drag keeps its
 * handles EXACTLY as the last move left them. The incoming handle is never
 * touched here: in the plain symmetric path it is already null whenever the
 * outgoing one retracts, and an Alt-frozen incoming handle (the previous
 * segment's curvature) must survive even when the outgoing side collapses.
 */
export function settleNewHandles(state: PenToolState): PenToolState {
  const draft = state.draft;
  if (!draft) return state;
  const sub = draft.subpaths[draft.subpaths.length - 1];
  const anchor = sub?.anchors[sub.anchors.length - 1];
  if (!anchor) return state;
  const out = anchor.handleOut;
  if (!out || Math.hypot(out.x, out.y) < 1) {
    anchor.handleOut = null;
  }
  return { ...state };
}

/**
 * Closes the receptive subpath back onto its first anchor (click on the first
 * anchor). Requires ≥3 anchors so a closed ring is geometrically meaningful.
 * The session stays alive; the next click starts a new subpath.
 */
export function closeActiveSubpath(state: PenToolState): PenToolState {
  const draft = state.draft;
  if (!draft) return state;
  const sub = draft.subpaths[draft.subpaths.length - 1];
  if (!sub || sub.closed || sub.anchors.length < CLOSE_MIN_ANCHORS) return state;
  sub.closed = true;
  return { ...state };
}

/**
 * Enter/Esc freeze of the receptive open subpath. The pure freeze (2+
 * anchors) changes NO draft data — it only sets the freeze intent, so a
 * pure freeze costs zero writes and never materializes as an invisible
 * undo step. Dropping a lone dangling anchor IS a geometry change (the
 * caller persists it as an undoable step). Either way the next placement
 * opens a fresh subpath via the intent, not via a marker subpath stored
 * in the payload.
 */
export function endActiveSubpath(state: PenToolState): PenToolState {
  const draft = state.draft;
  if (!draft) return state;
  const sub = draft.subpaths[draft.subpaths.length - 1];
  if (!sub || sub.closed) return { ...state, frozen: true };
  if (sub.anchors.length < 2) {
    // A lone dangling anchor carries no geometry — drop it.
    if (sub.anchors.length === 1 && draft.subpaths.length === 1) {
      return cancelDraft(state);
    }
    draft.subpaths.pop();
    return { ...state, frozen: true };
  }
  // Pure freeze: the polyline stays exactly as drawn; only the intent moves.
  return { ...state, frozen: true };
}

/**
 * Index of the FROZEN open subpath whose END anchor lies within `tol` of
 * `pt`, or -1. A subpath is frozen when it is open, non-empty, and not the
 * receptive tail — with one refinement: while the freeze intent is pending
 * (nothing placed after Enter yet), the LAST subpath is itself the frozen
 * polyline and its endpoint is a resume target. Hit from the newest subpath
 * backwards so overlapping endpoints resolve to the most recent one.
 */
export function hitFrozenSubpathEnd(state: PenToolState, pt: Point2D, tol: number): number {
  const subs = state.draft?.subpaths;
  if (!subs) return -1;
  // The receptive tail is only out of bounds when no freeze intent is
  // pending: with intent ON the tail IS a frozen polyline (Enter froze it
  // and no new subpath exists yet), so its endpoint is a resume target.
  const receptiveIdx = state.frozen ? -1 : subs.length - 1;
  for (let pi = subs.length - 1; pi >= 0; pi--) {
    if (pi === receptiveIdx) continue;
    const sub = subs[pi];
    if (sub.closed || sub.anchors.length === 0) continue;
    const end = sub.anchors[sub.anchors.length - 1];
    if (Math.hypot(end.x - pt.x, end.y - pt.y) <= tol) return pi;
  }
  return -1;
}

/**
 * Resumes a frozen open subpath (Photoshop's "click the endpoint to continue
 * the path"): it becomes the receptive subpath again so the next placement
 * extends it and clicking its first anchor closes it. Implemented by moving
 * it to the end of the list (subpath order carries no geometric meaning —
 * fill/mask classification is containment-based) and clearing any pending
 * freeze intent (continuing the subpath IS its unfreeze). Pure bookkeeping
 * with no visible change: callers must NOT persist it as a step.
 */
export function resumeFrozenSubpath(state: PenToolState, pathIdx: number): PenToolState {
  const draft = state.draft;
  if (!draft) return state;
  const sub = draft.subpaths[pathIdx];
  if (!sub || sub.closed || sub.anchors.length === 0) return state;
  draft.subpaths.splice(pathIdx, 1);
  while (draft.subpaths.length > 0 && draft.subpaths[draft.subpaths.length - 1].anchors.length === 0) {
    draft.subpaths.pop();
  }
  draft.subpaths.push(sub);
  return { ...state, frozen: false };
}

/**
 * In-session undo: pops the last placed anchor. When its subpath empties and
 * it is not the only subpath, the husk is removed too. Empties to
 * `draft: null` when nothing is left (session over).
 */
export function popLastAnchor(state: PenToolState): PenToolState {
  const draft = state.draft;
  if (!draft) return state;
  for (let i = draft.subpaths.length - 1; i >= 0; i--) {
    const sub = draft.subpaths[i];
    if (sub.anchors.length === 0) continue;
    sub.anchors.pop();
    // Popping a closed ring below its 3-anchor minimum reopens it so the
    // session continues placing instead of holding a dead husk.
    if (sub.closed && sub.anchors.length < MIN_CLOSED_ANCHORS) sub.closed = false;
    if (sub.anchors.length === 0 && draft.subpaths.length > 1) draft.subpaths.splice(i, 1);
    break;
  }
  const alive = draft.subpaths.some((s) => s.anchors.length > 0);
  return alive ? { ...state } : cancelDraft(state);
}

/** Deletes one anchor from the draft; an anchor-less subpath is removed. */
export function deleteDraftAnchor(state: PenToolState, pathIdx: number, anchorIdx: number): PenToolState {
  const draft = state.draft;
  if (!draft) return state;
  const sub = draft.subpaths[pathIdx];
  if (!sub) return state;
  sub.anchors.splice(anchorIdx, 1);
  // Below the 2-anchor geometric minimum a subpath carries nothing — drop it
  // (mirrors deleteCommittedAnchor's lifetime rule).
  if (sub.anchors.length < (sub.closed ? MIN_CLOSED_ANCHORS : MIN_OPEN_ANCHORS)) {
    draft.subpaths.splice(pathIdx, 1);
  }
  const alive = draft.subpaths.some((s) => s.anchors.length > 0);
  return alive ? { ...state, selected: null } : cancelDraft(state);
}

/**
 * Deletes the WHOLE draft path `pathIdx` — keyboard Delete with no anchor
 * selection, or the panel's Clear Selected Path. The removal is a pure
 * splice: the surviving paths' geometry is neither joined nor renumbered;
 * their indices shift down by one wholesale, so callers own invalidating any
 * selection index that could now point past the removal at a DIFFERENT
 * curve. Without a live session, or when `pathIdx` names no path, the
 * state returns untouched. When nothing survives, the session ends through
 * {@link cancelDraft} (draft dropped, selections and freeze cleared),
 * mirroring deleteDraftAnchor's lifetime rule.
 */
export function deleteDraftPath(state: PenToolState, pathIdx: number): PenToolState {
  const draft = state.draft;
  if (!draft || !draft.subpaths[pathIdx]) return state;
  draft.subpaths.splice(pathIdx, 1);
  const alive = draft.subpaths.some((s) => s.anchors.length > 0);
  return alive ? { ...state, selected: null } : cancelDraft(state);
}

/** Moves a draft anchor (its relative handles travel with it). */
function moveDraftAnchor(
  state: PenToolState,
  pathIdx: number,
  anchorIdx: number,
  pt: Point2D,
): PenToolState {
  const anchor = state.draft?.subpaths[pathIdx]?.anchors[anchorIdx];
  if (!anchor) return state;
  anchor.x = pt.x;
  anchor.y = pt.y;
  return { ...state };
}

/**
 * Drags ONE PART of a draft anchor: 'anchor' moves the anchor itself (its
 * relative handles travel along); 'handleIn'/'handleOut' moves that handle
 * to `pt` (absolute), mirroring the opposite handle unless `breakSymmetry`
 * (Alt) — the mirror only applies when the opposite side has a handle.
 * Mutates the draft in place, mirroring `dragCommittedAnchor`'s contract.
 */
export function dragDraftAnchorPart(
  state: PenToolState,
  pathIdx: number,
  anchorIdx: number,
  kind: PenSelection['kind'],
  pt: Point2D,
  breakSymmetry: boolean,
): PenToolState {
  const anchor = state.draft?.subpaths[pathIdx]?.anchors[anchorIdx];
  if (!anchor) return state;
  if (kind === 'anchor') return moveDraftAnchor(state, pathIdx, anchorIdx, pt);
  const rel = { x: pt.x - anchor.x, y: pt.y - anchor.y };
  const otherKey = kind === 'handleIn' ? 'handleOut' : 'handleIn';
  const other = anchor[otherKey];
  anchor[kind] = rel;
  if (!breakSymmetry && other) {
    anchor[otherKey] = { x: -rel.x || 0, y: -rel.y || 0 };
  }
  return { ...state };
}

/**
 * Toggles an anchor between sharp (both handles null) and smooth (symmetric
 * auto handles along the neighbor chord). Draft variant.
 */
export function toggleDraftAnchorSmooth(
  state: PenToolState,
  pathIdx: number,
  anchorIdx: number,
): PenToolState {
  const sub = state.draft?.subpaths[pathIdx];
  const anchor = sub?.anchors[anchorIdx];
  if (!sub || !anchor) return state;
  applySmoothToggle(anchor, sub.anchors, anchorIdx, sub.closed);
  return { ...state };
}

/**
 * Retracts ONLY the outgoing handle of a draft anchor (Photoshop's "click
 * the anchor you just placed": the previous segment keeps its curvature via
 * the untouched incoming handle, the next segment leaves as a straight
 * line). Returns the same state object when there was nothing to retract so
 * callers can skip persisting a no-op.
 */
export function retractDraftOutHandle(
  state: PenToolState,
  pathIdx: number,
  anchorIdx: number,
): PenToolState {
  const anchor = state.draft?.subpaths[pathIdx]?.anchors[anchorIdx];
  if (!anchor || !anchor.handleOut) return state;
  anchor.handleOut = null;
  return { ...state };
}

// ─── Commit-shaped outputs ─────────────────────────────────────────────────────

/**
 * Minimum anchors for a closed ring to carry geometry. Two is enough (two
 * arcs = a lens/ellipse); the Schneider fit legitimately emits 2-anchor
 * closed rings for near-circular imported holes, and those must survive
 * projection and commit.
 */
const MIN_CLOSED_ANCHORS = 2;
/**
 * Interactive gate for clicking an open subpath shut: three anchors, so an
 * accidental double-click can never produce a degenerate 2-anchor loop while
 * drawing (imports are not gated — their ring came from real geometry).
 */
const CLOSE_MIN_ANCHORS = 3;
/** Minimum anchors for an open subpath to carry geometry (a segment). */
const MIN_OPEN_ANCHORS = 2;

/**
 * True when an OPEN subpath encloses area once implicitly closed: 3+ anchors
 * form a real polygon with the closing chord, but exactly 2 anchors only do
 * so when at least one bézier handle bows the segment away from the chord —
 * a 2-anchor straight polyline closes to zero area (an invisible shape
 * layer / empty selection), so it is NOT committable.
 */
export function openSubpathHasArea(sub: PenDraftSubPath): boolean {
  if (sub.anchors.length >= 3) return true;
  if (sub.anchors.length < 2) return false;
  return sub.anchors.some((a) => !!a.handleIn || !!a.handleOut);
}

/**
 * True when ONE draft subpath carries committable geometry: a closed ring of
 * 2+ anchors, or an open polyline that encloses area once implicitly closed
 * (see {@link openSubpathHasArea}). The single-curve commit path ('selected'
 * scope on the panel's commit targets) validates its focus curve through
 * this exact predicate, so a per-curve commit accepts precisely what the
 * whole-session commit would.
 */
export function isCommittableSubpath(sub: PenDraftSubPath): boolean {
  return sub.closed ? sub.anchors.length >= MIN_CLOSED_ANCHORS : openSubpathHasArea(sub);
}

/** True when the session holds at least one committable closed ring. */
export function hasClosedSubpath(state: PenToolState): boolean {
  return !!state.draft?.subpaths.some((s) => s.closed && s.anchors.length >= MIN_CLOSED_ANCHORS);
}

/** True when the session holds anything committable at all. */
export function hasCommittableGeometry(state: PenToolState): boolean {
  return !!state.draft?.subpaths.some(isCommittableSubpath);
}

/** Total anchors across the draft (HUD diagnostics). */
export function draftAnchorCount(state: PenToolState): number {
  return state.draft?.subpaths.reduce((sum, s) => sum + s.anchors.length, 0) ?? 0;
}

/** Projects the draft into the persistent `PenPathData` shape (empties dropped). */
export function draftToPenPathData(state: PenToolState): PenPathData {
  const paths: PenSubPath[] = (state.draft?.subpaths ?? [])
    .filter(isCommittableSubpath)
    .map((s) => ({ anchors: s.anchors.map((a) => ({ ...a })), closed: s.closed }));
  return { paths };
}

/**
 * Flattened ring extraction happens on the commit side (needs the bézier
 * service); this returns the committable subpaths in session order.
 */
export function committableSubpaths(state: PenToolState): PenDraftSubPath[] {
  return (state.draft?.subpaths ?? []).filter(isCommittableSubpath);
}

// ─── Segment insertion (click on a committed path's curve) ────────────────────

/**
 * Splits the segment `segIdx` of an anchor chain at parameter `t` and returns
 * the REWRITTEN anchor array with the new anchor spliced in. Both halves keep
 * the original curve shape bit-for-bit (de Casteljau: the outer control
 * points become the anchors' new handles, the split point B(t) becomes the
 * new anchor with collinear handles). Closed chains address their closing
 * segment as `segIdx === anchors.length`; the new anchor then appends at the
 * end and `anchorIdx` reflects that. When the ORIGINAL side had no handle the
 * incoming geometry was straight: the new handle is nulled when it is
 * collinear with the (anchor → split point) chord — same shape, no spurious
 * handle lines on straight segments. Returns null when the indices are out
 * of range or the chain is too short to carry a segment.
 */
function splitAnchorSegment(
  anchors: PenAnchor[],
  closed: boolean,
  segIdx: number,
  t: number,
): { anchors: PenAnchor[]; anchorIdx: number } | null {
  const a = anchors;
  if (a.length < 2) return null;
  const count = closed ? a.length : a.length - 1;
  if (segIdx < 0 || segIdx >= count) return null;

  const from = a[segIdx];
  const to = a[(segIdx + 1) % a.length];
  const c1 = from.handleOut ? { x: from.x + from.handleOut.x, y: from.y + from.handleOut.y } : from;
  const c2 = to.handleIn ? { x: to.x + to.handleIn.x, y: to.y + to.handleIn.y } : to;
  const [left, right] = splitCubic(
    { x: from.x, y: from.y }, c1, c2, { x: to.x, y: to.y }, t,
  );
  // The halves join exactly at B(t): left.p3 === right.p0 is the split point.
  const m = left.p3;

  const rel = (base: Point2D, pt: Point2D): { x: number; y: number } | null => {
    const v = { x: pt.x - base.x, y: pt.y - base.y };
    return Math.hypot(v.x, v.y) < 1e-9 ? null : v;
  };

  // left.p1 / left.p2 and right.p1 / right.p2 are the de Casteljau inner
  // control points: the outer ones become the anchors' new handles.
  const collinear = (base: Point2D, ctrl: Point2D, tip: Point2D): boolean => {
    const v1x = ctrl.x - base.x, v1y = ctrl.y - base.y;
    const v2x = tip.x - base.x, v2y = tip.y - base.y;
    return Math.abs(v1x * v2y - v1y * v2x) < 1e-9;
  };
  const nextFrom = { ...from };
  nextFrom.handleOut = from.handleOut
    ? rel(from, left.p1)
    : collinear(from, left.p1, m) ? null : rel(from, left.p1);
  const nextTo = { ...to };
  nextTo.handleIn = to.handleIn
    ? rel(to, right.p2)
    : collinear(to, right.p2, m) ? null : rel(to, right.p2);
  const inserted: PenAnchor = {
    x: m.x, y: m.y,
    handleIn: rel(m, left.p2) ?? null,
    handleOut: rel(m, right.p1) ?? null,
  };

  const out = a.slice();
  out[segIdx] = nextFrom;
  let anchorIdx: number;
  if (segIdx === count - 1 && closed) {
    // The closing segment: `to` is anchor 0; the new anchor appends at the end.
    out[0] = nextTo;
    out.push(inserted);
    anchorIdx = out.length - 1;
  } else {
    out[segIdx] = nextFrom;
    out[segIdx + 1] = nextTo;
    out.splice(segIdx + 1, 0, inserted);
    anchorIdx = segIdx + 1;
  }
  return { anchors: out, anchorIdx };
}

/**
 * Inserts an anchor into subpath `pathIdx` at parameter `t` of its segment
 * `segIdx` (de Casteljau split; both halves keep the original curve shape
 * bit-for-bit). Returns the new path and the new anchor index, or null when
 * the indices are out of range.
 */
export function insertAnchorOnSegment(
  path: PenPathData,
  pathIdx: number,
  segIdx: number,
  t: number,
): { path: PenPathData; anchorIdx: number } | null {
  const sub = path.paths[pathIdx];
  if (!sub) return null;
  const split = splitAnchorSegment(sub.anchors, sub.closed, segIdx, t);
  if (!split) return null;
  const paths = path.paths.slice();
  paths[pathIdx] = { ...sub, anchors: split.anchors };
  return { path: { paths }, anchorIdx: split.anchorIdx };
}

/**
 * Draft variant of {@link insertAnchorOnSegment}: inserts an anchor into the
 * draft subpath `pathIdx` at parameter `t` of its segment `segIdx`, in place
 * on the gesture working copy (same bit-for-bit de Casteljau contract).
 * Returns the new anchor index, or null when the indices are out of range.
 */
export function insertDraftSegmentAnchor(
  state: PenToolState,
  pathIdx: number,
  segIdx: number,
  t: number,
): { state: PenToolState; anchorIdx: number } | null {
  const sub = state.draft?.subpaths[pathIdx];
  if (!sub) return null;
  const split = splitAnchorSegment(sub.anchors, sub.closed, segIdx, t);
  if (!split) return null;
  state.draft!.subpaths[pathIdx] = { ...sub, anchors: split.anchors };
  return { state: { ...state }, anchorIdx: split.anchorIdx };
}

/**
 * Closing-seam handle drag (Photoshop's "hover the start anchor and DRAG to
 * close"): the subpath has just been closed and the drag pulls the FIRST
 * anchor's incoming handle toward `cursor`, mirroring it into the outgoing
 * handle so the seam between the closing segment and the first drawn segment
 * reads as one smooth curve. `breakSymmetry` (Alt) turns only the incoming
 * handle, leaving the outgoing side as it was. A near-zero offset leaves the
 * handles untouched (a plain click closed the path sharp, as before).
 */
export function dragCloseSeamHandles(
  state: PenToolState,
  cursor: Point2D,
  breakSymmetry: boolean,
): PenToolState {
  const draft = state.draft;
  if (!draft) return state;
  const sub = draft.subpaths[draft.subpaths.length - 1];
  const anchor = sub?.closed ? sub.anchors[0] : undefined;
  if (!anchor) return state;
  const rel = { x: cursor.x - anchor.x, y: cursor.y - anchor.y };
  if (Math.hypot(rel.x, rel.y) < 1) return state;
  anchor.handleIn = rel;
  if (!breakSymmetry) {
    anchor.handleOut = { x: -rel.x || 0, y: -rel.y || 0 };
  }
  return { ...state };
}

// ─── Committed-path selection helpers ─────────────────────────────────────────

export function selectCommittedAnchor(
  state: PenToolState,
  sel: PenSelection | null,
): PenToolState {
  return { ...state, selected: sel };
}

/** Removes an anchor from a committed path (pure; caller persists via tx). */
export function deleteCommittedAnchor(
  path: PenPathData,
  sel: PenSelection,
): PenPathData | null {
  const sub = path.paths[sel.pathIdx];
  if (!sub) return path;
  const anchors = sub.anchors.slice();
  anchors.splice(sel.anchorIdx, 1);
  if (anchors.length < (sub.closed ? MIN_CLOSED_ANCHORS : MIN_OPEN_ANCHORS)) {
    // The subpath dies below its geometric minimum; delete it entirely.
    const paths = path.paths.filter((_, i) => i !== sel.pathIdx);
    return paths.length > 0 ? { paths } : null;
  }
  const paths = path.paths.slice();
  paths[sel.pathIdx] = { ...sub, anchors };
  return { paths };
}

// ─── Shared geometry primitives (pure; service-free on purpose) ────────────────

/**
 * Sharp ↔ smooth toggle for one anchor inside an anchor chain. Sharp → smooth
 * generates symmetric handles along the chord between the two ring neighbors
 * (a quarter of the chord each side — a stable, scale-free default that reads
 * as "gently rounded" whatever the path). Smooth → sharp nulls both handles.
 */
export function applySmoothToggle(
  anchor: PenAnchor,
  anchors: readonly PenAnchor[],
  idx: number,
  closed: boolean,
): void {
  const isSmooth = anchor.handleIn != null || anchor.handleOut != null;
  if (isSmooth) {
    anchor.handleIn = null;
    anchor.handleOut = null;
    return;
  }
  const n = anchors.length;
  if (n < 2) return;
  const prev = anchors[closed ? (idx - 1 + n) % n : Math.max(0, idx - 1)];
  const next = anchors[closed ? (idx + 1) % n : Math.min(n - 1, idx + 1)];
  if (prev === anchor || next === anchor) return;
  const dx = next.x - prev.x;
  const dy = next.y - prev.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return;
  anchor.handleIn = { x: (-dx / len) * len * 0.25, y: (-dy / len) * len * 0.25 };
  anchor.handleOut = { x: (dx / len) * len * 0.25, y: (dy / len) * len * 0.25 };
}


/**
 * Moving one part of an anchor produces the next anchor state. `kind`
 * 'anchor' moves the anchor itself (handles travel along, they are relative);
 * 'handleIn'/'handleOut' moves that handle to `pt` (absolute), mirroring the
 * opposite handle unless `breakSymmetry` (Alt) — the mirror is only applied
 * when the opposite side actually had a handle.
 */
export function dragCommittedAnchor(
  path: PenPathData,
  sel: PenSelection,
  pt: Point2D,
  breakSymmetry: boolean,
): PenPathData {
  const sub = path.paths[sel.pathIdx];
  if (!sub) return path;
  const anchor = sub.anchors[sel.anchorIdx];
  if (!anchor) return path;

  if (sel.kind === 'anchor') {
    return replaceAnchor(path, sel, { ...anchor, x: pt.x, y: pt.y });
  }

  const rel = { x: pt.x - anchor.x, y: pt.y - anchor.y };
  const next = { ...anchor };
  const otherKey = sel.kind === 'handleIn' ? 'handleOut' : 'handleIn';
  const other = anchor[otherKey];
  next[sel.kind] = rel;
  if (!breakSymmetry && other) {
    next[otherKey] = { x: -rel.x || 0, y: -rel.y || 0 };
  }
  return replaceAnchor(path, sel, next);
}

function replaceAnchor(path: PenPathData, sel: PenSelection, anchor: PenAnchor): PenPathData {
  const sub = path.paths[sel.pathIdx];
  if (!sub) return path;
  const anchors = sub.anchors.slice();
  anchors[sel.anchorIdx] = anchor;
  const paths = path.paths.slice();
  paths[sel.pathIdx] = { ...sub, anchors };
  return { paths };
}
