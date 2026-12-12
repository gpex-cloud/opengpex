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
 * voidProber.ts — the pen family's contribution to the layer void probe
 * (`contributions.layer.voidProber`): is the point over empty ink of a
 * committed pen layer? The slot speaks VOID semantics — the verdict is the
 * FINAL picking answer, no inversion downstream:
 *   - `true`  → the point pierces (over empty ink of this family's payload);
 *   - `false` → the point is over painted content, the pick must stop here;
 *   - `undefined` → not this family's payload (no `penData`) or nothing
 *     paintable (both style channels null) — the core probe keeps its
 *     built-in verdict or degrades to the geometric hit. `undefined` never
 *     means "no hit".
 *
 * Internally the judgment runs in the renderer-shaped HIT semantics
 * (`isPointInPenLayer`: does the point lie on a painted channel?) because
 * that mirrors the vector renderer's channel model directly:
 *   - fill channel → even-odd containment over the flattened rings;
 *   - stroke channel → capsule band riding the path (distance to the nearest
 *     flattened chain ≤ half the stroke width plus the shared hit tolerance).
 * The exit inverts the HIT verdict into VOID (`undefined` stays `undefined`
 * — a decline must not become a pierce).
 *
 * Flatten memo: WeakMap keyed on the PenPathData reference. Pen paths are
 * committed payloads (immutable after submission), so reference identity
 * implies content identity — a pure memo, same argument as the shape-rings
 * cache in geometry. Flattening (adaptive sampling per cubic) costs far more
 * than the SVG parse, which makes the memo load-bearing.
 *
 * Geometry primitives arrive from `core/geometry/public` — the sanctioned
 * import surface for plugin code (the internal `operators/…` modules are
 * ESLint-forbidden; the whitelist exists precisely for context-free pure
 * helpers like this probe). The segment-distance primitive and the shared
 * hit tolerance come from the void probe module itself, so the plugin
 * capsule keeps the same on-edge semantics as the core's stroke branch.
 *
 * @module plugins/base/overlays/PenOverlay/pen/voidProber
 */

import type { Layer, Point2D } from '@opengpex/editor/core/types';
import type { PenPathData, PenLayerStyle } from './types';
import { flattenCubicChain, penPathToCubicSegments } from './bezier';
import { isPointInPathRings } from '@opengpex/editor/core/geometry/public';
import {
  HIT_TOLERANCE_PX,
  pointSegmentDistanceSq,
} from '@opengpex/editor/core/layer/void-probe';

/**
 * Flatten memo for pen paths: WeakMap keyed on the PenPathData reference
 * (see the module doc for why reference identity is a safe memo key).
 */
const penRingsCache = new WeakMap<PenPathData, Point2D[][]>();

/** Flatten a pen path to per-subpath point rings (memoized by reference). */
function penRings(path: PenPathData): Point2D[][] {
  const cached = penRingsCache.get(path);
  if (cached) return cached;
  const rings: Point2D[][] = [];
  // Flatten each subpath independently so the fill test can apply even-odd
  // across rings (subpath holes) exactly like the renderer's fill rule.
  // penPathToCubicSegments concatenates every subpath's segments in order
  // without tagging them; rebuild the boundaries from anchor counts
  // (open subpath: n-1 segments, closed: n; degenerate single-anchor
  // subpaths contribute none).
  const segments = penPathToCubicSegments(path);
  let cursor = 0;
  for (const sub of path.paths) {
    const a = sub.anchors;
    if (a.length < 2) continue;
    const count = sub.closed ? a.length : a.length - 1;
    const chain = segments.slice(cursor, cursor + count);
    cursor += count;
    const polyline = flattenCubicChain(chain, 0.5);
    // A closed subpath's flattened chain does not repeat the first point;
    // the ring test closes implicitly (isPointInPathRings wraps edges).
    if (polyline.length >= 2) rings.push(polyline);
  }
  penRingsCache.set(path, rings);
  return rings;
}

/**
 * isPointInPenLayer: Does the point lie on a pen layer's painted channels?
 * The renderer-shaped HIT judgment feeding {@link penVoidProber}'s exit
 * inversion. Mirrors the vector-render semantics for pen sources (see module
 * doc). Returns `undefined` when the layer paints nothing (both channels
 * null) — no content exists to adjudicate.
 */
function isPointInPenLayer(
  penData: PenPathData,
  style: PenLayerStyle | undefined,
  p: Point2D,
): boolean | undefined {
  const hasFill = !!style?.fill;
  const strokeWidth = style?.stroke?.width ?? 0;
  const hasStroke = !!style?.stroke && strokeWidth > 0;
  if (!hasFill && !hasStroke) return undefined;

  const rings = penRings(penData);

  if (hasFill && isPointInPathRings(p, rings)) return true;

  if (hasStroke) {
    const half = strokeWidth / 2 + HIT_TOLERANCE_PX;
    for (const ring of rings) {
      const n = ring.length;
      if (n < 2) continue;
      for (let i = 0; i < n; i++) {
        if (pointSegmentDistanceSq(p, ring[i], ring[(i + 1) % n]) <= half * half) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * penVoidProber — the slot entry: the pen family's VOID verdict for the layer
 * void probe. Declines (`undefined`) for layers without a `penData` payload;
 * otherwise answers the channel tests above with the HIT verdict inverted
 * into VOID (`undefined` passes through — decline stays decline).
 */
export function penVoidProber(layer: Layer, p: Point2D): boolean | undefined {
  const penData = layer.crafts?.penData;
  if (!penData) return undefined;
  const hit = isPointInPenLayer(penData, layer.crafts?.penStyle, p);
  return hit === undefined ? undefined : !hit;
}
