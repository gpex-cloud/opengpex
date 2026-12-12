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
 * transform.ts — the pen transform domain's single home (mirroring the marker
 * domain's `marker/transform.ts`): whole-layer transform helpers, the
 * document-resize scalers and their container-slice adapter.
 *
 * The layer model has no scale channel (`Layer.scale` is deprecated at 1.0),
 * so a whole-layer resize must BAKE into `penData`: every anchor coordinate
 * is scaled by the resize factors, the layer's `bounding` is updated to the
 * scaled extents, and the world centre is re-derived by the caller. Anchors
 * stay layer-local with the origin at the bounding top-left (the commit
 * convention), so the bake is a straight multiply with no origin juggling.
 *
 * Bézier handles are stored RELATIVE to their anchor (`PenAnchor.handleIn/
 * handleOut` are offset vectors). Under a scale, an offset vector must be
 * scaled by the same factors — this is the same affine mapping semantics as
 * the overlay renderer's point map (absolute endpoint mapped, then re-based
 * against the mapped anchor).
 */

import type { CraftPayloads } from '@opengpex/editor/core/types';
import type { PenAnchor, PenLayerStyle, PenPathData } from './types';
import { flattenCubicChain, penPathToCubicSegments } from './bezier';

// ─── Anchor-edit bounds rebase ─────────────────────────────────────────────────

/**
 * The bounding pad a pen layer carries around its flattened path extents:
 * half the stroke width (the boundary band extrudes that far beyond the
 * centerline) plus 1px of AA headroom — fill-only layers keep a minimal rim
 * for the same reason. The commit command inflates by exactly this pad and
 * shifts the anchors so the layer-local origin stays the INFLATED bounds'
 * top-left; anchor edits must re-apply the same convention or the scene
 * assembler's crop (visibleShape) clips the moved geometry.
 */
export function penBoundsPad(style: PenLayerStyle | undefined | null): number {
  return Math.ceil((style?.stroke ? style.stroke.width / 2 : 0.375) + 1);
}

export interface PenDataRebase {
  /** The payload re-anchored so its flattened extents start at (pad, pad). */
  penData: PenPathData;
  /** Layer-local shift from the OLD origin to the NEW origin. */
  shift: { x: number; y: number };
  /** New bounding: flattened extents inflated by `pad` per side. */
  bounding: { w: number; h: number };
}

/**
 * Re-anchors an edited pen payload to the commit convention: the flattened
 * curve's extents are measured exactly (adaptive flattening, the same L0
 * flattener the commit path uses — `flattenCubicChain` from the
 * `core/geometry/public` whitelist, over the plugin-local
 * `penPathToCubicSegments` converter), every anchor is shifted so the extents
 * start at (pad, pad) inside the layer-local frame, and the bounding is the
 * inflated extents. `pad` comes from {@link penBoundsPad}.
 * Returns null for a payload with no flattenable geometry (nothing to bound).
 * Pure.
 */
export function rebasePenDataToBounds(penData: PenPathData, pad: number): PenDataRebase | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const seg of penPathToCubicSegments(penData)) {
    for (const pt of flattenCubicChain([seg], 0.25)) {
      if (pt.x < minX) minX = pt.x;
      if (pt.y < minY) minY = pt.y;
      if (pt.x > maxX) maxX = pt.x;
      if (pt.y > maxY) maxY = pt.y;
    }
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;

  const shift = { x: minX - pad, y: minY - pad };
  return {
    penData: {
      paths: penData.paths.map((sub) => ({
        closed: sub.closed,
        anchors: sub.anchors.map((a) => ({ ...a, x: a.x - shift.x, y: a.y - shift.y })),
      })),
    },
    shift,
    bounding: {
      w: Math.max(1, maxX - minX + pad * 2),
      h: Math.max(1, maxY - minY + pad * 2),
    },
  };
}

// ─── Document uniform-resample scaling (the resizingScaler slot) ───────────────

/**
 * The pen-path family's document-resize scalers. A `type:'vector'` layer
 * created by the pen tool renders LIVE from its `penData`/`penStyle`
 * payloads, so a document resize must rescale every pixel quantity they
 * carry:
 *   - `PenPathData`: anchors are layer-local px, so `anchors[].x/y` scale
 *     per-axis by (sx, sy). Handles are stored RELATIVE to their anchor
 *     (the offset to the curve's control point), and a linear map moves the
 *     control point exactly as much as it moves the anchor — so non-null
 *     handle offsets scale by the same factors. Null handles stay null (a
 *     sharp side has no offset to scale).
 *   - `PenLayerStyle`: `stroke.width` is a px quantity and scales by the
 *     uniform factor; `stroke.color` and `fill` are resolution-independent
 *     and pass through verbatim. Absent/null channels stay absent/null —
 *     an absent channel paints nothing before the resize and must still
 *     paint nothing after it.
 *
 * Pure: inputs are never mutated; the returned objects share nothing with
 * the input beyond immutable colour values, so undo steps and snapshots
 * stay intact.
 */

/**
 * Scales a pen path payload's geometry by (sx, sy), per axis.
 *
 * Anchors and relative handles scale; the `closed` flag and the subpath
 * structure ride through verbatim. Handles that are absent stay absent and
 * handles that are null stay null (the canonical sharp-side encodings).
 */
export function scalePenData(penData: PenPathData, sx: number, sy: number): PenPathData {
  // A relative handle offset is the anchor→control-point vector; both the
  // anchor and the control point are px coordinates mapped by the same
  // per-axis multiply, so the offset between them scales by the same factors.
  const scaleHandle = (h: { x: number; y: number } | null): { x: number; y: number } | null =>
    h === null ? null : { x: h.x * sx, y: h.y * sy };

  return {
    paths: penData.paths.map((sub) => ({
      closed: sub.closed,
      anchors: sub.anchors.map((a): PenAnchor => {
        const next: PenAnchor = { x: a.x * sx, y: a.y * sy };
        if (a.handleIn !== undefined) next.handleIn = scaleHandle(a.handleIn);
        if (a.handleOut !== undefined) next.handleOut = scaleHandle(a.handleOut);
        return next;
      }),
    })),
  };
}

/**
 * Scales a pen shape layer style's pixel quantity by the uniform factor `s`.
 *
 * Only the stroke channel's `width` is a px quantity; the stroke/fill colours
 * and the channel presence encoding (absent vs null) pass through unchanged.
 */
export function scalePenStyle(penStyle: PenLayerStyle, s: number): PenLayerStyle {
  return {
    ...(penStyle.fill !== undefined ? { fill: penStyle.fill } : {}),
    ...(penStyle.stroke !== undefined
      ? {
          stroke:
            penStyle.stroke === null
              ? null
              : { ...penStyle.stroke, width: penStyle.stroke.width * s },
        }
      : {}),
  };
}

/**
 * Resize a pen layer's `penData`/`penStyle` px quantities for a uniform
 * document resample. Takes the CRAFT-PAYLOAD CONTAINER SLICE (the
 * `ResizingScaler` contract) and returns the fragments to merge into the one
 * container update, or `undefined` when the container carries no pen payload.
 *
 * The two channels scale independently — a container slice with only
 * `penData` yields no `penStyle` key and vice versa (sibling payloads in the
 * same container are never touched: the orchestrator merges every scaler's
 * fragment into ONE container update and applies it with a single
 * `LayerUtils.patchCraft` call). Scalar px quantities follow the orchestrator
 * convention of scaling by `sx` (the uniform branch guarantees `sx ≈ sy`).
 */
export function penResizingScaler(
  crafts: CraftPayloads | undefined,
  sx: number,
  sy: number,
): Partial<CraftPayloads> | undefined {
  if (!crafts?.penData && !crafts?.penStyle) return undefined;
  return {
    ...(crafts.penData ? { penData: scalePenData(crafts.penData, sx, sy) } : {}),
    ...(crafts.penStyle ? { penStyle: scalePenStyle(crafts.penStyle, sx) } : {}),
  };
}
