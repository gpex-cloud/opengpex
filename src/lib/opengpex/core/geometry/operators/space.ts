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

import { Matrix3x3 } from '../matrix';
import {
  CameraState, Dimensions, WorldPoint, ViewportPoint, LocalPoint,
  LocalRect, WorldRect, Rect, asWorldPoint, asViewportPoint,
  asLocalPoint, asLocalRect, asWorldRect, Layer, IMatrix3x3, Point2D, Shape,
} from '@opengpex/editor/core/types';
import { getCameraMatrix } from './camera';
import { getLayerWorldMatrix, getOrientationMatrix } from './transform';
import { ringsForShape, isPointInPathRings } from './point2d';

/**
 * Viewport physical coordinates -> World absolute coordinates (offset from center)
 */
export function screenToWorld(
  v_x: number, v_y: number,
  cam: CameraState,
  canvasDim: Dimensions
): WorldPoint {
  const invM = getCameraMatrix(cam, canvasDim).inverse();
  return asWorldPoint(invM.apply({ x: v_x, y: v_y }));
}

/**
 * World absolute coordinates -> Viewport physical coordinates
 */
export function worldToScreen(
  w_x: number, w_y: number,
  cam: CameraState,
  canvasDim: Dimensions
): ViewportPoint {
  const M = getCameraMatrix(cam, canvasDim);
  return asViewportPoint(M.apply({ x: w_x, y: w_y }));
}

/**
 * [Space Conversion] World absolute coordinates -> Local relative coordinates
 */
export function worldToLocal(
  w_x: number, w_y: number,
  canvasDim: Dimensions
): LocalPoint {
  return asLocalPoint(Matrix3x3.translate(canvasDim.w / 2, canvasDim.h / 2).apply({ x: w_x, y: w_y }));
}

/**
 * [Space Conversion] Local relative coordinates -> World absolute coordinates
 */
export function localToWorld(
  l_x: number, l_y: number,
  canvasDim: Dimensions
): WorldPoint {
  return asWorldPoint(Matrix3x3.translate(-canvasDim.w / 2, -canvasDim.h / 2).apply({ x: l_x, y: l_y }));
}

/**
 * [Space Conversion] World coordinate rectangle -> Local relative coordinate rectangle
 */
export function worldToLocalRect(w_rect: WorldRect, canvasDim: Dimensions): LocalRect {
  const l_pos = worldToLocal(w_rect.x, w_rect.y, canvasDim);
  return asLocalRect({ ...l_pos, w: w_rect.w, h: w_rect.h });
}

/**
 * [Space Conversion] Local relative coordinate rectangle -> World coordinate rectangle
 */
export function localToWorldRect(l_rect: Rect, canvasDim: Dimensions): WorldRect {
  const w_pos = localToWorld(l_rect.x, l_rect.y, canvasDim);
  return asWorldRect({ ...w_pos, w: l_rect.w, h: l_rect.h });
}

/**
 * [Space Conversion] Object-LOCAL-axes rect centre -> World centre (cx, cy).
 *
 * The inverse of the pose half of `computeWorldMatrix`
 * (`Translate(cx,cy) × O × Translate(-w/2,-h/2)`), used by the orientation-aware
 * resize path: while a rotated layer is being resized the math runs in the
 * object's OWN axes, so the resulting rect is local. To write the layer back we
 * need its new world centre.
 *
 * Derivation — during a resize the anchored (opposite) corner must stay pinned in
 * world space, so the bounding centre moves by exactly the local centre delta,
 * rotated into world space:
 *
 *   worldCentre = startCentre + O × (newLocalCentre − startLocalCentre)
 *
 * Uses `getOrientationMatrix` (O = R × F) so the sign convention is shared with
 * the renderer by construction — this function exists precisely so callers stop
 * hand-rolling sin/cos and risking a mirrored result.
 *
 * @param startCenter    World centre at gesture start (layer.cx / layer.cy).
 * @param startLocalRect The LOCAL-axes rect at gesture start.
 * @param nextLocalRect  The LOCAL-axes rect produced by the resize math.
 * @param orientation    The layer's pose; constant for the whole gesture.
 * @returns The layer's new world centre.
 */
export function localToWorldCenter(
  startCenter: { cx: number; cy: number },
  startLocalRect: Rect,
  nextLocalRect: Rect,
  orientation: { rotation: number; flip?: { h: boolean; v: boolean } }
): Point2D {
  const startLocalCx = startLocalRect.x + startLocalRect.w / 2;
  const startLocalCy = startLocalRect.y + startLocalRect.h / 2;
  const nextLocalCx = nextLocalRect.x + nextLocalRect.w / 2;
  const nextLocalCy = nextLocalRect.y + nextLocalRect.h / 2;

  const O = getOrientationMatrix(orientation.rotation, orientation.flip);
  const delta = O.apply({ x: nextLocalCx - startLocalCx, y: nextLocalCy - startLocalCy });

  return { x: startCenter.cx + delta.x, y: startCenter.cy + delta.y };
}

/**
 * Viewport physical coordinates -> Local relative coordinates
 */
export function screenToLocal(
  v_x: number, v_y: number,
  cam: CameraState
): LocalPoint {
  const invM = Matrix3x3.translate(cam.x, cam.y)
    .multiply(Matrix3x3.scale(cam.k))
    .inverse();
  return asLocalPoint(invM.apply({ x: v_x, y: v_y }));
}

/**
 * Local relative coordinates -> Viewport physical coordinates
 */
export function localToScreen(
  l_x: number, l_y: number,
  cam: CameraState
): ViewportPoint {
  const M = Matrix3x3.translate(cam.x, cam.y)
    .multiply(Matrix3x3.scale(cam.k));
  return asViewportPoint(M.apply({ x: l_x, y: l_y }));
}

/**
 * Calculate projection of selection in layer local space (AABB)
 * [Internal] Used for worldToLocalShape
 */
export function getLayerLocalAABB(layer: Layer, worldRect: WorldRect, w_matrix?: IMatrix3x3): LocalRect {
  // Force converting to Matrix3x3 instance as we need to call the inverse method
  const M = w_matrix instanceof Matrix3x3 ? w_matrix : (w_matrix ? new Matrix3x3(w_matrix.a, w_matrix.b, w_matrix.c, w_matrix.d, w_matrix.tx, w_matrix.ty) : getLayerWorldMatrix(layer));
  const invM = M.inverse();

  const corners = [
    { x: worldRect.x, y: worldRect.y },
    { x: worldRect.x + worldRect.w, y: worldRect.y },
    { x: worldRect.x, y: worldRect.y + worldRect.h },
    { x: worldRect.x + worldRect.w, y: worldRect.y + worldRect.h }
  ];

  const localCorners = corners.map(p => invM.apply(p));

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  localCorners.forEach(p => {
    minX = Math.min(minX, p.x);
    maxX = Math.max(maxX, p.x);
    minY = Math.min(minY, p.y);
    maxY = Math.max(maxY, p.y);
  });

  const x1 = Math.floor(minX);
  const y1 = Math.floor(minY);
  const x2 = Math.ceil(maxX);
  const y2 = Math.ceil(maxY);

  return asLocalRect({
    x: x1,
    y: y1,
    w: Math.max(1, x2 - x1),
    h: Math.max(1, y2 - y1)
  });
}

// --- The following content is merged from layout.ts ---

/**
 * Core geometric algorithm: calculates the scaled rectangle
 * Using Math.min/Math.abs scheme, naturally supports reverse expansion across anchors, with highly stable logic.
 */
export function calculateResizedRect(
  curPoint: WorldPoint,
  anchor: WorldPoint,
  aspect?: number,
  dragType: string = 'se',
  startDim: Dimensions = { w: 0, h: 0 }
): WorldRect {
  let nw: number = 0, nh: number = 0;
  const isEdge = ['n', 's', 'e', 'w'].includes(dragType);

  // 1. Calculate absolute value of original offset
  let dw = Math.abs(curPoint.x - anchor.x);
  let dh = Math.abs(curPoint.y - anchor.y);

  // 2. If it is a single-sided handle, lock dimensions of the other dimension
  if (isEdge && !aspect) {
    if (dragType === 'n' || dragType === 's') dw = startDim.w;
    if (dragType === 'w' || dragType === 'e') dh = startDim.h;
  }

  // 3. Handle proportion constraints
  if (aspect) {
    if (isEdge) {
      if (dragType === 'w' || dragType === 'e') {
        nw = dw;
        nh = nw / aspect;
      } else {
        nh = dh;
        nw = nh * aspect;
      }
    } else {
      if (dw / (dh || 0.001) > aspect) {
        nw = dw;
        nh = nw / aspect;
      } else {
        nh = dh;
        nw = nh * aspect;
      }
    }
  } else {
    nw = dw;
    nh = dh;
  }

  // 4. Anchor-side placement: the rectangle grows AWAY from the fixed anchor
  //    on both axes. In free mode (nw=|Δx|, nh=|Δy|) this is byte-identical
  //    to the previous per-axis min() formula. In aspect mode the projected
  //    dimension decouples from the pointer's off-axis offset (nh = dw/aspect
  //    ≠ |Δy| in general), so min(anchor, cur) would let the anchored corner
  //    drift — the whole rect slides as the pointer crosses the anchor's axis.
  //    Placing the rect on the anchor's far side keeps the anchor corner
  //    pinned for every mode and every pointer position, including crossings.
  return asWorldRect({
    x: curPoint.x >= anchor.x ? anchor.x : anchor.x - nw,
    y: curPoint.y >= anchor.y ? anchor.y : anchor.y - nh,
    w: nw,
    h: nh
  });
}

/**
 * Proportion-aware boundary truncation
 */
export function clampRectWithAspect(
  rect: Rect,
  bounds: Dimensions,
  w_anchor: WorldPoint,
  aspect?: number
): Rect {
  const { x, y, w, h } = rect;
  const { w: bw, h: bh } = bounds;

  if (!aspect) {
    const nextW = Math.min(w, (x < w_anchor.x) ? w_anchor.x : bw - w_anchor.x);
    const nextH = Math.min(h, (y < w_anchor.y) ? w_anchor.y : bh - w_anchor.y);
    return asWorldRect({
      x: Math.min(w_anchor.x, x < w_anchor.x ? w_anchor.x - nextW : w_anchor.x),
      y: Math.min(w_anchor.y, y < w_anchor.y ? w_anchor.y - nextH : w_anchor.y),
      w: nextW,
      h: nextH
    });
  }

  let ratio = 1;
  const maxW = (x < w_anchor.x) ? w_anchor.x : bw - w_anchor.x;
  const maxH = (y < w_anchor.y) ? w_anchor.y : bh - w_anchor.y;

  if (w > maxW) ratio = Math.min(ratio, maxW / w);
  if (h > maxH) ratio = Math.min(ratio, maxH / h);

  const finalW = w * ratio;
  const finalH = h * ratio;

  return asWorldRect({
    x: Math.min(w_anchor.x, x < w_anchor.x ? w_anchor.x - finalW : w_anchor.x),
    y: Math.min(w_anchor.y, y < w_anchor.y ? w_anchor.y - finalH : w_anchor.y),
    w: finalW,
    h: finalH
  });
}

/**
 * Constrain point within rectangle and return overflow vector (Delta)
 */
export function clampPointToRect(
  p: Point2D,
  rect: Dimensions
): { x: number, y: number, dx: number, dy: number } {
  const nextX = Math.max(0, Math.min(p.x, rect.w));
  const nextY = Math.max(0, Math.min(p.y, rect.h));
  return {
    x: nextX,
    y: nextY,
    dx: p.x - nextX,
    dy: p.y - nextY
  };
}

/**
 * Balance displacement vector according to proportion
 */
export function balanceVectorByAspect(
  v: Point2D,
  aspect: number,
  direction: Point2D // 1 or -1 for each axis
): Point2D {
  const absX = Math.abs(v.x);
  const absY = Math.abs(v.y);

  if (absX / aspect > absY) {
    return {
      x: v.x,
      y: direction.y * (absX / aspect)
    };
  } else {
    return {
      x: direction.x * (absY * aspect),
      y: v.y
    };
  }
}

/**
 * Constrain rectangle to maintain minimum intersection (Overlap) with container rectangle
 * Prevents selection or layer from moving completely out of visible area.
 */
export function clampRectWithOverlap<T extends Rect>(
  rect: T,
  boundary: Dimensions,
  minOverlap = 1
): T {
  const next = { ...rect };
  next.x = Math.max(minOverlap - next.w, Math.min(next.x, boundary.w - minOverlap));
  next.y = Math.max(minOverlap - next.h, Math.min(next.y, boundary.h - minOverlap));
  return next;
}

/**
 * Calculate intersection of two coordinate rectangles (Rect Intersection)
 */
export function getRectIntersection<T extends Rect>(r1: T, r2: T, minSize = 0.5): T | null {
  const x1 = Math.max(r1.x, r2.x);
  const y1 = Math.max(r1.y, r2.y);
  const x2 = Math.min(r1.x + r1.w, r2.x + r2.w);
  const y2 = Math.min(r1.y + r1.h, r2.y + r2.h);

  const width = x2 - x1;
  const height = y2 - y1;

  if (width < minSize || height < minSize) return null;

  return { x: x1, y: y1, w: width, h: height } as T;
}

/**
 * Calculate physical bounding box (AABB) of layer in world coordinates
 * 
 * [Bounding Box Calculation]
 * The world matrix M centers the layer's BOUNDING BOX at (cx, cy):
 *   M = translate(cx, cy) * orient * translate(-bounding.w/2, -bounding.h/2)
 *
 * The painter renders content at `visibleShape.rect` offset (vx, vy) within bounding-local coordinate space.
 * To compute the screen bounding box of the VISIBLE content (not the full bounding), we translate M by the
 * visibleShape center offset `(rect.x + rect.w/2, rect.y + rect.h/2)` to obtain the world center of the content,
 * then extract the AABB with the visibleShape dimensions. This ensures frustum culling and hit-testing
 * operate on the actual pixel footprint rather than the full bounding rectangle.
 */
export function getLayerBoundingBox(l: Layer, w_matrix?: IMatrix3x3): WorldRect {
  const rect = l.visibleShape?.rect || { x: 0, y: 0, w: l.bounding.w, h: l.bounding.h };
  const M = w_matrix instanceof Matrix3x3 ? w_matrix : (w_matrix ? new Matrix3x3(w_matrix.a, w_matrix.b, w_matrix.c, w_matrix.d, w_matrix.tx, w_matrix.ty) : getLayerWorldMatrix(l));

  const centerMatrix = M.translate(rect.x + rect.w / 2, rect.y + rect.h / 2);
  // Always the EXACT continuous bounds. The document texel lattice's phase
  // depends on the canvas dimension's parity (odd width ⇒ half-integer
  // boundaries), so this pure geometry operator must not pick an integer
  // snap: consumers that need a pixel window align it through the snap
  // single source (snapWorldRectToLatticeExpanded), which knows the lattice phase.
  return asWorldRect(Matrix3x3.extractAABBRaw({ w: rect.w, h: rect.h }, centerMatrix));
}

/**
 * Calculate four rectangular areas around the center hole (top, bottom, left, right)
 */
export function getSurroundingRects<T extends Rect>(outer: T, hole: T): { top: T, bottom: T, left: T, right: T } {
  const intersect = {
    top: Math.max(outer.y, hole.y),
    bottom: Math.min(outer.y + outer.h, hole.y + hole.h),
    left: Math.max(outer.x, hole.x),
    right: Math.min(outer.x + outer.w, hole.x + hole.w)
  };

  const topH = Math.max(0, intersect.top - outer.y);
  const bottomH = Math.max(0, (outer.y + outer.h) - intersect.bottom);
  const midH = Math.max(0, intersect.bottom - intersect.top);

  const leftW = Math.max(0, intersect.left - outer.x);
  const rightW = Math.max(0, (outer.x + outer.w) - intersect.right);

  return {
    top: { ...outer, x: outer.x, y: outer.y, w: outer.w, h: topH } as T,
    bottom: { ...outer, x: outer.x, y: intersect.bottom, w: outer.w, h: bottomH } as T,
    left: { ...outer, x: outer.x, y: intersect.top, w: leftW, h: midH } as T,
    right: { ...outer, x: intersect.right, y: intersect.top, w: rightW, h: midH } as T
  };
}

/**
 * Determine if rectangle contains point
 */
export function isPointInRect(p: Point2D, r: Rect): boolean {
  return p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
}

/**
 * Determine if shape contains point
 */
export function isPointInShape(p: Point2D, shape: Shape): boolean {
  if (shape.type === 'circle') {
    const rx = shape.rect.w / 2;
    const ry = shape.rect.h / 2;
    const cx = shape.rect.x + rx;
    const cy = shape.rect.y + ry;
    if (rx === 0 || ry === 0) return false;
    return Math.pow(p.x - cx, 2) / Math.pow(rx, 2) + Math.pow(p.y - cy, 2) / Math.pow(ry, 2) <= 1;
  }
  if (shape.type === 'path' && shape.pathData) {
    // Bounding-box fast screen first: the rect is declared as the shape's
    // bounding box, so a point outside it can never be inside the path. Only
    // surviving points pay the ring test (with its WeakMap-memoized parsing).
    if (!isPointInRect(p, shape.rect)) return false;
    return isPointInPathRings(p, ringsForShape(shape));
  }
  // Default to rectangle (type === 'rect')
  return isPointInRect(p, shape.rect);
}

/**
 * layerHitLocal: Pure geometric layer test. Maps a world coordinate point
 * into the layer's local space and tests it against the layer's declared
 * visible shape. Returns the layer-local point when the geometry hits
 * (callers may then run content probes on it), `null` when it does not.
 * Purely geometric: visibility/interactivity gating and any painted-content
 * probing live with the callers (the layer service owns the hit policy).
 */
export function layerHitLocal(w_pos: WorldPoint, layer: Layer): Point2D | null {
  if (!layer.visible || layer.interactive === false) return null;

  const w_matrix = getLayerWorldMatrix(layer);
  const invM = w_matrix.inverse();
  const localP = invM.apply(w_pos) as LocalPoint;

  const geometricHit = layer.visibleShape
    ? isPointInShape(localP, layer.visibleShape)
    // Defensive fallback: if the layer does not define visibleShape (e.g., newly created or special layer), default to its full bounding rectangle
    : isPointInRect(localP, { x: 0, y: 0, w: layer.bounding.w, h: layer.bounding.h });

  return geometricHit ? (localP as Point2D) : null;
}

/**
 * Calculate minimum bounding box of two rectangles (Rect Union)
 */
export function getRectUnion<T extends Rect>(r1: T, r2: T): T {
  const minX = Math.min(r1.x, r2.x);
  const minY = Math.min(r1.y, r2.y);
  const maxX = Math.max(r1.x + r1.w, r2.x + r2.w);
  const maxY = Math.max(r1.y + r1.h, r2.y + r2.h);
  return {
    x: minX,
    y: minY,
    w: maxX - minX,
    h: maxY - minY
  } as T;
}

/**
 * inflateRect — edge-based rect inflation: each of the four edges moves
 * OUTWARD by `margin`, so width and height each grow by `2 * margin` while
 * the center stays pinned. A negative `margin` DEflates (edges move inward);
 * a margin larger than half the extent pushes the rect through its own
 * center, which is a legal (if usually useless) negative-sized result —
 * this operator is pure geometry and does NOT police it.
 *
 * Purity contract (same stance as `getRectUnion`): no clamping, no rounding,
 * no degeneracy checks, no null return — clamping, lattice snapping and
 * degenerate-to-null decisions are the CALLER's composition responsibility.
 *
 * The canonical composition is with `snapLocalRectToLatticeExpanded`
 * (floor origin / ceil extent): with an INTEGER margin the two operations
 * commute — floor(a − m) = floor(a) − m and ceil(b + m) = ceil(b) + m — so
 * inflate-then-snap is bit-identical to snap the raw rect's floor/ceil first
 * and shift by the margin afterwards. That identity is what lets the paint
 * commit-box derivation replace its hand-rolled floor/ceil + margin
 * arithmetic with this operator without moving a single pixel.
 */
export function inflateRect<T extends Rect>(rect: T, margin: number): T {
  return {
    x: rect.x - margin,
    y: rect.y - margin,
    w: rect.w + 2 * margin,
    h: rect.h + 2 * margin,
  } as T;
}

/**
 * Calculate unified minimum bounding box of multiple rectangles (Multi-Rect Union)
 */
export function getMultiRectUnion<T extends Rect>(rects: T[]): T | null {
  if (rects.length === 0) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const r of rects) {
    minX = Math.min(minX, r.x);
    minY = Math.min(minY, r.y);
    maxX = Math.max(maxX, r.x + r.w);
    maxY = Math.max(maxY, r.y + r.h);
  }
  return {
    x: minX,
    y: minY,
    w: maxX - minX,
    h: maxY - minY
  } as T;
}

/**
 * Calculate absolute geometric center point of rectangle
 */
export function getLocalRectCenter(rect: Rect): Point2D {
  return {
    x: rect.x + rect.w / 2,
    y: rect.y + rect.h / 2
  };
}

/**
 * getWorldRectCenter — center of a CANVAS-LOCAL rect, resolved to world
 * coordinates in one step. The local/world pair makes the coordinate space
 * explicit at the call site: `getLocalRectCenter` stays the pure local-space
 * center; callers that need the layer-record anchor (cx/cy are world-space,
 * canvas-center origin) go through this one instead of center + localToWorld
 * by hand.
 */
export function getWorldRectCenter(rect: Rect, canvasDim: Dimensions): Point2D {
  const c = getLocalRectCenter(rect);
  return localToWorld(c.x, c.y, canvasDim);
}

/**
 * Compute an integer-aligned, aspect-preserving clip rectangle of at most
 * `maxArea` pixels inside `canvas`, centered on `anchor` (in canvas px,
 * falling back to the canvas center when omitted or non-finite) and clamped
 * within the canvas bounds. Returns the result in world coordinates (canvas
 * center origin). When the entire canvas fits within `maxArea`, the full
 * canvas rectangle is returned regardless of `anchor`.
 *
 * Integer rounding expands outward (floor origin / ceil extent, re-clamped)
 * so the target area stays covered inside the returned bounds.
 */
export function computeAnchoredClipWindow(
  canvas: Dimensions,
  maxArea: number,
  aspect: number,
  anchor?: { readonly x: number; readonly y: number },
): WorldRect {
  const halfW = canvas.w / 2;
  const halfH = canvas.h / 2;

  const validAnchor = anchor && Number.isFinite(anchor.x) && Number.isFinite(anchor.y);
  const anchorX = validAnchor ? Math.max(0, Math.min(canvas.w, anchor.x)) : halfW;
  const anchorY = validAnchor ? Math.max(0, Math.min(canvas.h, anchor.y)) : halfH;

  const safeArea = maxArea > 0 && Number.isFinite(maxArea) ? maxArea : canvas.w * canvas.h;
  const safeAspect = aspect > 0 && Number.isFinite(aspect) ? aspect : canvas.w / Math.max(1, canvas.h);
  let w = Math.min(canvas.w, Math.sqrt(safeArea * safeAspect));
  let h = Math.min(canvas.h, Math.sqrt(safeArea / safeAspect));
  // If clamping one axis hits the canvas extent, shrink the paired axis so
  // total area stays within `safeArea`.
  if (w * h > safeArea) {
    if (w >= canvas.w - 0.5 && h > 0) h = Math.min(h, safeArea / w);
    else w = Math.min(w, safeArea / Math.max(1, h));
  }

  const x0 = Math.min(Math.max(0, anchorX - w / 2), Math.max(0, canvas.w - w));
  const y0 = Math.min(Math.max(0, anchorY - h / 2), Math.max(0, canvas.h - h));

  const rx0 = Math.max(0, Math.floor(x0));
  const ry0 = Math.max(0, Math.floor(y0));
  const rw = Math.min(canvas.w - rx0, Math.ceil(x0 + w) - rx0);
  const rh = Math.min(canvas.h - ry0, Math.ceil(y0 + h) - ry0);
  return asWorldRect({
    x: rx0 - halfW,
    y: ry0 - halfH,
    w: Math.max(1, rw),
    h: Math.max(1, rh),
  });
}

