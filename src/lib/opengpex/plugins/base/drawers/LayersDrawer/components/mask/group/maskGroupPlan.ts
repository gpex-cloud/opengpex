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

import type {
  Layer,
  VectorMask,
  BitmapMask,
  AdjustmentMask,
} from "@opengpex/editor/core/types";

/**
 * Display-level auto-grouping of a layer's mask families. When one family
 * (vector / bitmap / adjust) holds two or more masks, the flat per-mask rows
 * collapse into a single group row. The grouping is purely derived from the
 * mask arrays — nothing is stored, persisted, or undo-tracked.
 */
export type MaskFamily = "vector" | "bitmap" | "adjust";

export type AnyLayerMask = VectorMask | BitmapMask | AdjustmentMask;

export interface MaskGroupPlanEntry {
  family: MaskFamily;
  /** "flat" = render the single mask row as before, "group" = render a group row */
  mode: "flat" | "group";
}

const FAMILY_ORDER: MaskFamily[] = ["vector", "bitmap", "adjust"];

/** Plural family name shown on the collapsed group row. */
export const MASK_FAMILY_PLURAL: Record<MaskFamily, string> = {
  vector: "Vectors",
  bitmap: "BitmapMasks",
  adjust: "Adjustments",
};

/** Masks of one family, in storage order (oldest first, same as the model). */
export function familyMasks(
  layer: Pick<Layer, "vectorMasks" | "bitmapMasks" | "adjustMasks">,
  family: MaskFamily,
): AnyLayerMask[] {
  switch (family) {
    case "vector":
      return layer.vectorMasks ?? [];
    case "bitmap":
      return layer.bitmapMasks ?? [];
    case "adjust":
      return layer.adjustMasks ?? [];
  }
}

/**
 * Bitmap member list in DISPLAY order: each eraser/restore PAIR stays
 * adjacent with the eraser below the restore, and a soft (AA-on) pair is
 * separated from a hard (AA-off) pair. Storage order is preserved inside
 * each sub-group; the model array itself is never reordered.
 */
export function bitmapMasksDisplayOrder(masks: readonly AnyLayerMask[]): AnyLayerMask[] {
  const asBitmap = (m: AnyLayerMask): BitmapMask => m as BitmapMask;
  const withIdx = masks.map((m, i) => ({ m, i }));
  const newestOfPair = (hard: boolean) =>
    withIdx.reduce(
      (acc, x) => (!!asBitmap(x.m).hard === hard && x.i > acc ? x.i : acc),
      -1,
    );
  return [...withIdx]
    .sort((A, B) => {
      const pairA = newestOfPair(!!asBitmap(A.m).hard);
      const pairB = newestOfPair(!!asBitmap(B.m).hard);
      if (pairA !== pairB) return pairA - pairB;
      const famA = asBitmap(A.m).inverted ? 1 : 0;
      const famB = asBitmap(B.m).inverted ? 1 : 0;
      if (famA !== famB) return famA - famB;
      return A.i - B.i;
    })
    .map((x) => x.m);
}

/**
 * Per-family render plan in display order: families with masks either keep
 * their single flat row or collapse into one group row (count >= 2).
 */
export function planMaskGroups(
  layer: Pick<Layer, "vectorMasks" | "bitmapMasks" | "adjustMasks">,
): MaskGroupPlanEntry[] {
  const plan: MaskGroupPlanEntry[] = [];
  for (const family of FAMILY_ORDER) {
    const count = familyMasks(layer, family).length;
    if (count === 0) continue;
    plan.push({ family, mode: count >= 2 ? "group" : "flat" });
  }
  return plan;
}

/**
 * Collapsed group row's coverage-tint indicator treatment:
 *   - inactive -> null;
 *   - bitmap group uniformly one sub-family -> erase pink / restore blue;
 *   - mixed or non-bitmap -> neutral muted dot.
 */
export function maskGroupTintIndicatorClass(
  family: MaskFamily,
  masks: readonly AnyLayerMask[],
  anyTintActive: boolean,
): string | null {
  if (!anyTintActive) return null;
  const NEUTRAL = "bg-[var(--text-muted)]";
  if (family !== "bitmap" || masks.length === 0) return NEUTRAL;
  const allRestore = masks.every((m) => (m as BitmapMask).inverted === true);
  const allErase = masks.every((m) => (m as BitmapMask).inverted !== true);
  if (allRestore) return "bg-blue-500";
  if (allErase) return "bg-pink-500";
  return NEUTRAL;
}
