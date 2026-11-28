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
 * shared/confinementClip.ts — Pure selection-confinement box arithmetic shared
 * by the texture-stamp (dab) gesture. Three concerns, all side-effect-free so
 * they unit-test against an independent oracle:
 *
 *   1. {@link selectionClipRect} — expand the frozen selection's rect by its
 *      feather radius (plus a 1px AA margin) into the outermost rect where the
 *      rasterized coverage can still be non-zero. A feathered edge falls off
 *      across ±feather around the ring boundary, so coverage at distance
 *      beyond `feather` outside the rect is exactly zero.
 *
 *   2. {@link clipBoxToRect} — intersect a stroke box with that clip rect.
 *      Clipping the BAKE BOX to the selection (instead of trimming the point
 *      stream) keeps the frozen trajectory intact — the points stay the full
 *      gesture stream (undo/redo replay determinism), and the stamps outside
 *      the box simply rasterize outside the target, where the coverage
 *      multiply would have zeroed them anyway.
 *
 *   3. {@link rebaseConfinement} — shift the frozen polygon into a box's local
 *      space with the SAME (dx, dy) the trajectory re-basing uses, so points
 *      and snapshot land in one coordinate frame (the pairing invariant).
 *
 * @module plugins/base/overlays/BrushOverlay/interactions/shared/confinementClip
 */

import type { LocalPolygon } from '@opengpex/editor/core/types';

/** Outermost rect where one selection's rasterized coverage can be non-zero. */
export interface ClipRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** GPU-side confinement snapshot carried with a dab bake (rings box-local). */
export interface ConfinementCoverage {
  readonly rings: readonly (readonly (readonly [number, number])[])[];
  readonly antiAliased: boolean;
  readonly feather?: number;
}

/**
 * Expand a frozen selection polygon by its feather radius plus a 1px margin
 * into the clip rect. The margin covers the anti-aliased edge ramp: coverage
 * at the exact rect boundary is already zero (or one texel into the
 * feather falloff), so any stamp rasterized outside this rect would multiply
 * to nothing and clipping the bake box here loses no visible pixel.
 * `undefined` when there is no selection (unconstrained stroke).
 */
export function selectionClipRect(confinement: LocalPolygon | undefined): ClipRect | undefined {
  if (!confinement) return undefined;
  const featherPad = confinement.feather ? Math.ceil(confinement.feather) : 0;
  return {
    x: confinement.rect.x - featherPad - 1,
    y: confinement.rect.y - featherPad - 1,
    w: confinement.rect.w + 2 * featherPad + 2,
    h: confinement.rect.h + 2 * featherPad + 2,
  };
}

/**
 * Intersect a stroke box with the selection clip rect. Returns `undefined`
 * when the intersection is empty or degenerate — the stroke paints nothing
 * visible and the commit can bail before allocating any GPU work.
 */
export function clipBoxToRect(
  box: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
  clip: ClipRect | undefined,
): { x: number; y: number; w: number; h: number } | undefined {
  if (!clip) return { x: box.x, y: box.y, w: box.w, h: box.h };
  const x = Math.max(box.x, clip.x);
  const y = Math.max(box.y, clip.y);
  const right = Math.min(box.x + box.w, clip.x + clip.w);
  const bottom = Math.min(box.y + box.h, clip.y + clip.h);
  const w = right - x;
  const h = bottom - y;
  if (w <= 0 || h <= 0) return undefined;
  return { x, y, w, h };
}

/**
 * Re-base a frozen selection polygon into a box's local space: rings shift by
 * the negated box origin (the same shift the trajectory points use) and the
 * result carries the polygon's own AA/feather flags. The GPU fragment samples
 * the rasterized coverage 1:1 via normalized uv over a texture sized exactly
 * like the box, so box-local rings are the coordinate frame it expects.
 */
export function rebaseConfinement(
  confinement: LocalPolygon,
  dx: number,
  dy: number,
): ConfinementCoverage {
  return {
    rings: confinement.rings.map((ring) =>
      ring.map((p) => [p.x + dx, p.y + dy] as [number, number]),
    ),
    antiAliased: confinement.antiAliased !== false,
    feather: confinement.feather,
  };
}
