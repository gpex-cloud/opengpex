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

import type { Frame, Layer, LocalPolygon, LocalShape, Dimensions } from '@opengpex/editor/core/types';
import { asLocalShape } from '@opengpex/editor/core/types';
import { geometry } from '@opengpex/editor/core/geometry';

/**
 * getRegularClipShape — convenience wrapper over `getClipBox` that returns
 * the active selection ONLY when it is a regular LocalPolygon (i.e. the
 * 4-point rect polygon produced by the rect tool).
 *
 * Delegates entirely to `getClipBox(frame)` which reads the frame-level
 * `confinement` entity. No more blind-scanning of slot arrays.
 *
 * Returns `undefined` when no valid clip polygon is active (no selection).
 */
export function getRegularClipShape(frame: { confinement: LocalPolygon | null }): LocalPolygon | undefined {
  return getClipBox(frame as Frame) ?? undefined;
}

/**
 * getClipBox — unified selection resolver for clip commands.
 *
 * Returns the frame-level selection entity (`frame.confinement`) directly.
 * The selection is a property of the document, not of the tool that drew
 * it — `latestClipTool` is pure UI memory and does NOT route storage.
 *
 * All tool types (rect, pathellipse, lasso, wand, sam) store a
 * `LocalPolygon`. Consumers that need a `LocalShape` for the rendering
 * pipeline should call `polygonToShape(box)` from
 * `@opengpex/editor/core/geometry/operators/polygon`.
 *
 * Returns `null` when no selection exists.
 *
 * @example
 * ```ts
 * const box = getClipBox(frame);
 * if (!box) return; // no active selection
 * // box is LocalPolygon — use rings for mask, or polygonToShape for rendering
 * applyPolygonMask(box.rings);
 * ```
 */
export function getClipBox(frame: Frame): LocalPolygon | null {
  // Guard: legacy imported data may not have been normalized yet.
  return frame.confinement ?? null;
}

/**
 * getClipSelectionDims: The display dimensions of the active selection.
 *
 * For a RECTANGULAR selection (a 4-corner single ring) the TRUE edge
 * lengths are the adjacent-vertex distances — exact integers whenever the
 * user drew integer dims, at ANY rotation. This is the semantically right
 * "Selection size" readout: the rect the user drew, not the axis-aligned
 * bounding box (which is fractional and inflated for every tilted
 * selection).
 *
 * Any other shape (freeform, wand, ellipse approximations, multi-ring)
 * falls back to the polygon's bounding rect — the only size notion those
 * have, fractional when tilted. `orientationDeg` rides along for readouts
 * that annotate the tilt (0 = axis-aligned, nothing to annotate).
 */
export function getClipSelectionDims(
  box: LocalPolygon,
): { w: number; h: number; orientationDeg: number } {
  const ring = box.rings[0];
  if (box.rings.length === 1 && ring && ring.length === 4) {
    const d = (a: { x: number; y: number }, b: { x: number; y: number }) =>
      Math.hypot(b.x - a.x, b.y - a.y);
    // Adjacent-corner distances: ring order traces the rect perimeter.
    const w = Math.round(d(ring[0], ring[1]));
    const h = Math.round(d(ring[1], ring[2]));
    return { w, h, orientationDeg: box.orientationDeg ?? 0 };
  }
  return { w: box.rect.w, h: box.rect.h, orientationDeg: 0 };
}

// ─── Re-Canvas Default ClipBox ──────────────────────────────────────────────────

/**
 * Re-Canvas default scale factor relative to canvas dimensions.
 * 1.0 = the clip box starts equal to the canvas; the user grows it outward
 * from there. (Anchor presets below only matter for scales > 1.)
 */
const RE_CANVAS_DEFAULT_SCALE = 1.0;

/**
 * Alignment anchor for the default Re-Canvas clip box.
 *
 * Determines where the original canvas sits within the enlarged clip box:
 *   - `tl` — top-left: expansion goes right and down
 *   - `tr` — top-right: expansion goes left and down
 *   - `bl` — bottom-left: expansion goes right and up (DEFAULT)
 *   - `br` — bottom-right: expansion goes left and up
 *   - `ct` — center: expansion is equal on all sides
 */
export type ClipBoxAnchor = 'tl' | 'tr' | 'bl' | 'br' | 'ct';

/**
 * getDefaultCanvasClipBox — computes the default Re-Canvas clip box for a
 * given canvas dimension.
 *
 * The clip box is sized to `RE_CANVAS_DEFAULT_SCALE` (currently 1.0× — equal
 * to the canvas) of the canvas dimensions.
 *
 * @param dim - Canvas dimensions `{ w, h }`
 * @param anchor - Alignment anchor (default: `'bl'` — bottom-left)
 * @returns A `LocalShape` representing the default Re-Canvas clip box.
 */
export function getDefaultCanvasClipBox(dim: Dimensions, anchor: ClipBoxAnchor = 'bl'): LocalShape {
  const scale = RE_CANVAS_DEFAULT_SCALE;
  // Pixel editor invariant: clip box must have integer dimensions and position.
  // scale (1.1) applied to arbitrary canvas sizes can produce non-integers.
  const newW = Math.round(dim.w * scale);
  const newH = Math.round(dim.h * scale);

  let x: number;
  let y: number;

  switch (anchor) {
    case 'tl': // original canvas top-left = clip box top-left
      x = 0;
      y = 0;
      break;
    case 'tr': // original canvas top-right = clip box top-right
      x = dim.w - newW;
      y = 0;
      break;
    case 'bl': // original canvas bottom-left = clip box bottom-left
      x = 0;
      y = dim.h - newH;
      break;
    case 'br': // original canvas bottom-right = clip box bottom-right
      x = dim.w - newW;
      y = dim.h - newH;
      break;
    case 'ct': // centered
    default:
      x = Math.round((dim.w - newW) / 2);
      y = Math.round((dim.h - newH) / 2);
      break;
  }

  return asLocalShape({ x, y, w: newW, h: newH });
}


// ─── Selection Convergence ──────────────────────────────────────────────────────

/**
 * Project the frame's active selection (`frame.confinement`) into `layer`'s
 * local coordinate space via `geometry.polygon.frameLocalToLayerLocal`.
 * Returns `undefined` when no selection is active, the polygon carries no
 * rings, or its projected total area is degenerate (`<= 0.5`).
 */
export function selectionShapeToLayerLocal(
  frame: Frame,
  layer: Layer,
): LocalPolygon | undefined {
  const selection = getClipBox(frame);
  if (
    !selection ||
    selection.rect.w <= 0 ||
    selection.rect.h <= 0 ||
    selection.rings.length === 0
  ) {
    return undefined;
  }
  const layerPoly = geometry.polygon.frameLocalToLayerLocal(selection, frame, layer);
  const totalArea = layerPoly.rings.reduce(
    (sum, ring) => sum + geometry.polygon.computeRingArea(ring),
    0,
  );
  if (!(totalArea > 0.5)) return undefined;
  return layerPoly;
}
