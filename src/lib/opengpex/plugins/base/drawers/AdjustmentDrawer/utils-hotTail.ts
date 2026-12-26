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

'use client';

/**
 * utils-hotTail.ts — the adjustment drawer's SHARED PURE READ-SIDE module,
 * consumed by the commands (write side) and the panels/hooks (read side)
 * alike. Three rule families live here:
 *
 * 1. THE HOT TAIL (below): which chain entry a panel of category C displays
 *    and edits — the last mask of the chain when it is enabled, of that
 *    category, and coverage-matched against the current selection.
 * 2. THE CATEGORY ↔ TOOL MAPPING and the chain-entry summaries/predicates
 *    derived from it (`collectHotTailAdjustedCategories`'s presence dots,
 *    `resolvePanelEditBanner`'s editing banner).
 * 3. THE SELECTION SNAPSHOT geometry helpers the writes need
 *    (`projectSelectionToLayer`, `selectionMatchesShape`).
 *
 * THE HOT-TAIL MODEL. A layer's grade is an ordered chain of adjustment masks
 * (`Layer.adjustMasks`); every panel commit is one single-category entry
 * appended to the chain, and the chain order is the render order. The one
 * exception is the HOT TAIL: while the user keeps working in the same
 * category, on the same layer, against the same selection, the panel edits
 * the LAST entry in place instead of stacking a new one — so "pull the curve
 * a little more" refines the last step rather than applying it twice (an
 * absolute-value slider stacked on itself would double the effect).
 *
 * The hot tail is DERIVED FROM DATA, never stored: the last mask of the chain
 * is the hot tail of category C iff it is enabled, its category is C, and its
 * coverage matches the current selection state (both whole-layer, or both the
 * same frozen polygon). Leaving the layer and coming back keeps the tail
 * editable (Photoshop: returning to an adjustment layer still edits it);
 * committing another category, changing or clearing the selection, or
 * disabling the tail freezes it — the next commit appends.
 *
 * @module plugins/base/drawers/AdjustmentDrawer/hotTail
 */

import type {
  AdjustmentMask,
  Frame,
  GeometryService,
  GradeCategory,
  GradeState,
  Layer,
  LocalPolygon,
} from '@opengpex/editor/core/types';
import { getClipBox } from '@opengpex/editor/core/helpers/selection';
import {
  isIdentityBasicColor,
  isIdentityColorBalance,
  isIdentityCurves,
  isIdentityHslBands,
  isIdentityChannelMix,
  isIdentityLevels,
} from '@opengpex/editor/core/helpers/adjustments';
import type { GradingTool } from './protocols';

/** Grading tool (panel id) → grade category (chain discriminator). */
export function toolCategory(tool: GradingTool): GradeCategory {
  // The presets panel writes across several categories; its reset semantics
  // are handled by the preset commands, so the generic panel-reset path maps
  // it onto the basic arm (the category every preset rewrites).
  if (tool === 'presets') return 'basic';
  return tool === 'mixer' ? 'channelMix' : tool;
}

/**
 * Whether one category's grade arm sits at its identity — the per-category
 * dispatch behind the presence-dot truth. The basic arm tests
 * `isIdentityBasicColor` (the PANEL-visible scalars) because blur/edgeFeather
 * are not sliders in this drawer: a blur-only mask must never light a dot.
 */
function isCategoryIdentity(category: GradeCategory, grade: GradeState): boolean {
  switch (category) {
    case 'basic': return isIdentityBasicColor(grade.adjustments);
    case 'levels': return isIdentityLevels(grade.levels);
    case 'curves': return isIdentityCurves(grade.curves);
    case 'channelMix': return isIdentityChannelMix(grade.channelMix);
    case 'colorBalance': return isIdentityColorBalance(grade.colorBalance);
    case 'hsl': return isIdentityHslBands(grade.hsl);
  }
}

/**
 * The presence-dot truth for the header's panel buttons — scoped to the
 * EDITABLE HOT TAIL ONLY (ruling 2026-12-26, replacing the whole-chain
 * aggregation): a button lights its dot when the chain's editable tail IS
 * that category's live entry AND carries a non-identity arm — "this panel
 * would edit real committed values right now". Historical entries never
 * light a dot (their values live on the LayersDrawer rows, not on the
 * header), which also means at most ONE button carries a dot: only the
 * chain's last mask can be the editable tail. An identity or disabled tail,
 * a coverage mismatch, or an empty chain all read dark.
 */
export function collectHotTailAdjustedCategories(
  geometry: GeometryService,
  frame: Frame | undefined | null,
  layer: Layer | undefined | null,
): Set<GradeCategory> {
  const adjusted = new Set<GradeCategory>();
  const masks = layer?.adjustMasks ?? [];
  if (!frame || !layer || masks.length === 0) return adjusted;
  const tail = resolveEditableTail(geometry, frame, layer, masks[masks.length - 1].category);
  if (!tail || isCategoryIdentity(tail.category, tail.grade)) return adjusted;
  adjusted.add(tail.category);
  return adjusted;
}

/** Grade category → grading tool (panel id). */
export function categoryTool(category: GradeCategory): GradingTool {
  return category === 'channelMix' ? 'mixer' : category;
}

/**
 * The chain entry the CURRENT panel's edit banner should name: the edit
 * target when it is live on this layer, of THIS panel's category, and its
 * entry still exists on the chain. A stale target is inert by construction
 * on every read path — here it must not show either. `null` = no banner
 * (tail mode: the panel edits the latest step, nothing to announce).
 */
export function resolvePanelEditBanner(
  editTarget: { layerId: string; maskId: string; category: GradeCategory } | null | undefined,
  activeLayer: Layer | undefined | null,
  activeTool: GradingTool,
): AdjustmentMask | null {
  if (!editTarget || !activeLayer) return null;
  if (editTarget.layerId !== activeLayer.id) return null;
  if (categoryTool(editTarget.category) !== activeTool) return null;
  return (activeLayer.adjustMasks ?? []).find((m) => m.id === editTarget.maskId) ?? null;
}

/**
 * Project the frame's active selection into `layer`'s local space, or
 * `undefined` when there is no selection or it is degenerate (zero area —
 * a single click or collinear points would otherwise freeze an empty mask
 * that silently confines the grade to nothing).
 */
export function projectSelectionToLayer(
  geometry: GeometryService,
  frame: Frame,
  layer: Layer,
): LocalPolygon | undefined {
  const selection = getClipBox(frame);
  if (!selection) return undefined;
  const layerPoly = geometry.polygon.frameLocalToLayerLocal(selection, frame, layer);
  const ringArea = (ring: readonly { x: number; y: number }[]) => {
    let a = 0;
    for (let i = 0; i < ring.length; i++) {
      const p = ring[i];
      const q = ring[(i + 1) % ring.length];
      a += p.x * q.y - q.x * p.y;
    }
    return Math.abs(a) / 2;
  };
  const totalArea = layerPoly.rings.reduce((sum, ring) => sum + ringArea(ring), 0);
  if (!(totalArea > 0.5)) return undefined;
  return layerPoly;
}

const SHAPE_EPS = 1e-3;

/**
 * Whether a mask's frozen shape matches a (projected) selection: both absent,
 * or ring-for-ring, point-for-point equal within `SHAPE_EPS` px.
 */
export function selectionMatchesShape(
  selection: LocalPolygon | undefined,
  shape: LocalPolygon | undefined,
): boolean {
  if (!selection && !shape) return true;
  if (!selection || !shape) return false;
  if (selection.rings.length !== shape.rings.length) return false;
  for (let r = 0; r < selection.rings.length; r++) {
    const a = selection.rings[r];
    const b = shape.rings[r];
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (Math.abs(a[i].x - b[i].x) > SHAPE_EPS || Math.abs(a[i].y - b[i].y) > SHAPE_EPS) return false;
    }
  }
  return true;
}

/**
 * The EDITABLE hot tail for `category` on `layer`: the chain's last mask when
 * it is enabled, of that category, and its coverage matches the current
 * selection. `undefined` ⇒ cold start (the panel shows defaults and the next
 * write appends a new mask).
 */
export function resolveEditableTail(
  geometry: GeometryService,
  frame: Frame,
  layer: Layer,
  category: GradeCategory,
): AdjustmentMask | undefined {
  const masks = layer.adjustMasks;
  if (!masks || masks.length === 0) return undefined;
  const tail = masks[masks.length - 1];
  // The tail must be enabled and of the panel's category, and its coverage
  // must match the current selection. A disabled tail never counts (a hidden
  // entry must not be edited silently); a coverage mismatch means the user
  // re-confined — cold start, the next write appends a new mask.
  //
  // A GRADIENT-bearing tail stays EDITABLE: after the gradient re-scope the
  // tail IS this panel session's entity ("this adjustment now applies along
  // the gradient"), so further slider writes keep patching it in place — the
  // tail-patch path rewrites only the grade arm and preserves the gradient
  // term. To open a NEW same-category step, disable the entry first (a
  // disabled tail is always cold); a changed selection cold-starts through
  // the ordinary shape-match rule below.
  if (!tail.enabled || tail.category !== category) return undefined;
  const selection = projectSelectionToLayer(geometry, frame, layer);
  return selectionMatchesShape(selection, tail.shape) ? tail : undefined;
}
