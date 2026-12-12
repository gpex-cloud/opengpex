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
 * types.ts — the pen-path vocabulary's single home (mirroring the marker
 * domain's `marker/types.ts`): the anchor-based bézier payload types the pen
 * tool persists on `Layer.crafts`, plus their attachment to the core
 * craft-payload container by declaration merging.
 *
 * These types are PLUGIN property, not core vocabulary: core only ever sees
 * the flattened `Point2D[]` rings after the payload is flattened (mask
 * baking / selections / stroke rendering), so core has no reason to know the
 * anchor encoding. The persistence contract is the FIELD NAME
 * (`layer.crafts.penData` / `layer.crafts.penStyle`) — exactly the pattern
 * the marker payload established as the founding case.
 */

import type { ColorValue } from '@opengpex/editor/core/color';

/**
 * Pen-path anchor in layer-local coordinates. A run of anchors chained by
 * cubic segments defines a bézier path: segment i goes from anchor i to
 * anchor i+1 using `handleOut` of anchor i and `handleIn` of anchor i+1 as
 * its control points. Handles are stored RELATIVE to their anchor.
 *
 * `handleIn`/`handleOut` = `null` (or missing) means that side has no handle:
 * the adjacent segment's control point collapses onto the anchor itself, so
 * the curve arrives/leaves straight. Two non-collinear handles on one anchor
 * also read visually as a sharp corner; `null` is the canonical encoding for
 * a fresh corner anchor.
 */
export interface PenAnchor {
  x: number;
  y: number;
  /** Incoming control handle (relative to the anchor). null = sharp side. */
  handleIn?: { x: number; y: number } | null;
  /** Outgoing control handle (relative to the anchor). null = sharp side. */
  handleOut?: { x: number; y: number } | null;
}

/** One contiguous subpath: an anchor chain, optionally closed back to its start. */
export interface PenSubPath {
  anchors: PenAnchor[];
  closed: boolean;
}

/**
 * Pen-tool path payload — stored on `Layer.crafts.penData` for a
 * `type:'vector'` layer, sibling to the other craft payloads inside the
 * container. Persisted as curve data; consumers flatten it to plain point
 * rings before it enters mask baking, selections or stroke rendering.
 */
export interface PenPathData {
  paths: PenSubPath[];
}

/**
 * Pen shape layer style — one fill channel and one stroke channel, at the
 * same granularity as a marker layer (per-LAYER, not per-subpath). Absent or
 * null = the channel paints nothing; a layer with both absent maps to no
 * vector source.
 */
export interface PenLayerStyle {
  fill?: ColorValue | null;
  stroke?: { color: ColorValue; width: number } | null;
}

// Attach the payloads to the core craft-payload container by declaration
// merging. The field NAMES are the persistence contract (now at the container
// paths `layer.crafts.penData` / `layer.crafts.penStyle`); the TYPES are
// plugin property. Second case of the pattern (`markerData` was the founding
// case — see MarkerOverlay/marker/types.ts).
declare module '@opengpex/editor/core/types' {
  interface CraftPayloads {
    /**
     * Pen-tool bézier path payload — only present on `type:'vector'` layers whose
     * content came from the pen tool. Anchors are layer-local; consumers flatten
     * (PenOverlay/pen/bezier) before the geometry enters mask baking,
     * selections or rendering.
     */
    penData?: PenPathData;
    /**
     * Pen shape layer style. Absent/null channels render nothing for that
     * channel; a pen layer with neither fill nor stroke maps to no vector
     * source at all. Colours are ColorValue (TRC-encoded in `space`); the
     * face renderer linearizes on translate.
     */
    penStyle?: PenLayerStyle;
  }
}
