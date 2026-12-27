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
 * translators/filters.ts — the non-destructive pixel-filter arm of the
 * business → engine translation seam: `Layer.filters` + volatile `fmask`
 * overrides → declarative `MaskedFilterStageDesc[]`.
 *
 * CONTRACT:
 *   • Emits one stage per ENABLED filter instance. The stage's spatial scope
 *     follows the instance's coverage state (two-state model):
 *     - `mask === undefined` → a MASKLESS stage (no `mask` field): the B2
 *       whole-image semantics — the filter acts on the entire layer.
 *     - a live volatile override or a committed `FilterMask` → a localized
 *       stage scoped to that mask (a mask whose asset is still empty carries
 *       weight 0 and thus filters nothing).
 *     Disabled instances contribute no stage and trigger no texture upload.
 *   • Preserves the exact chain array order (sequential evaluation order), with
 *     cold-stroke overrides (live strokes whose filter instance has not yet
 *     been committed to `Layer.filters`) appended after committed stages in
 *     override insertion order.
 *   • Parameters are normalized and clamped to each category's valid range so
 *     the render side always receives resolved, schema-exact payloads.
 *   • Pure and stateless: same layer + same overrides ⇒ deep-equal output, with
 *     no DOM handles or object URLs leaking into the scene descriptor.
 *
 * @module core/engine/pipeline/scene/translators/filters
 */

import type {
  FilterMaskOverrideMap,
  Layer,
} from '@opengpex/editor/core/types';
import {
  getFilterChain,
  normalizeFilterParams,
} from '@opengpex/editor/core/layer/filters';
import type { MaskedFilterStageDesc } from '../Scene';

/** Key prefix for live mid-stroke filter mask resident textures. */
export const FILTER_MASK_LIVE_PREFIX = 'fltmask-live:';

/**
 * Build the resident texture key for a live mid-stroke filter mask override.
 * Scoped by both layer id and filter instance id so concurrent or sequential
 * live strokes across layers never collide in the engine's asset registry.
 */
export function filterMaskLiveKey(layerId: string, instanceId: string): string {
  return `${FILTER_MASK_LIVE_PREFIX}${layerId}:${instanceId}`;
}

/** Return true iff `assetId` identifies a live mid-stroke filter mask override. */
export function isFilterMaskLiveKey(assetId: string): boolean {
  return assetId.startsWith(FILTER_MASK_LIVE_PREFIX);
}

/**
 * Translate a layer's non-destructive pixel-filter chain (`Layer.filters`)
 * overlaid with optional volatile live mask previews (`fmask`) into declarative
 * {@link MaskedFilterStageDesc} stages.
 *
 * Returns an empty array when no enabled stage-producing instance exists so
 * the caller can leave `LayerNode.maskedFilters` absent (zero signature
 * contribution, zero mask uploads).
 */
export function translateLayerFilters(
  layer: Pick<Layer, 'id' | 'filters'>,
  maskOverrides?: FilterMaskOverrideMap,
): MaskedFilterStageDesc[] {
  const chain = getFilterChain(layer);
  const stages: MaskedFilterStageDesc[] = [];
  const seenIds = new Set<string>();

  for (const instance of chain) {
    seenIds.add(instance.id);
    if (!instance.enabled) continue;

    const override = maskOverrides?.[instance.id];
    if (override && override.source) {
      // A live override IS the stroke's active coverage: publish the localized
      // stage directly (no separate painted gate — the two-state model treats
      // any present mask/override as live coverage).
      stages.push({
        instanceId: instance.id,
        category: instance.category,
        params: normalizeFilterParams(instance.category, instance.params),
        enabled: true,
        mask: {
          assetId: filterMaskLiveKey(layer.id, instance.id),
          bounds: {
            x: override.bounds.x,
            y: override.bounds.y,
            w: override.bounds.w,
            h: override.bounds.h,
          },
          version: override.version,
        },
      });
      continue;
    }

    const shapeRings = instance.shape?.rings.length ? instance.shape : undefined;
    if (shapeRings) {
      // A parametric coverage term IS the instance's confinement — the same
      // scene coverage the adjustment entries carry, with the terms
      // MULTIPLIED in the bake: a frozen selection snapshot (shape) and a
      // gradient coexist as rings × gradient (selection ∩ gradient), while
      // EITHER term wins over a committed painted mask on the same instance
      // (the two-state model carries ONE confinement per stage; a parametric
      // term composes through the baked coverage weight, not the painted
      // bitmap), and a live mid-stroke override above wins over both. The
      // rings conversion mirrors the adjustment side's shape→coverage
      // extraction ({x,y} samples → [x,y] tuples, AA and feather frozen with
      // the snapshot).
      stages.push({
        instanceId: instance.id,
        category: instance.category,
        params: normalizeFilterParams(instance.category, instance.params),
        enabled: true,
        coverage: {
          rings: shapeRings.rings.map((ring) =>
            ring.map((p) => [p.x, p.y] as const),
          ),
          antiAliased: shapeRings.antiAliased !== false,
          featherPx: shapeRings.feather ?? 0,
          ...(instance.gradient ? { gradient: instance.gradient } : {}),
        },
      });
      continue;
    }
    if (instance.gradient) {
      stages.push({
        instanceId: instance.id,
        category: instance.category,
        params: normalizeFilterParams(instance.category, instance.params),
        enabled: true,
        coverage: {
          antiAliased: true,
          featherPx: 0,
          gradient: instance.gradient,
        },
      });
      continue;
    }

    const committedMask = instance.mask;
    if (!committedMask) {
      // B2 whole-image semantics: an enabled instance born without a mask
      // (the filter panel's maskless birth) applies to the ENTIRE layer. The
      // stage carries no `mask` field — the render side routes it to the
      // whole-image evaluation and never uploads a mask bitmap for it.
      stages.push({
        instanceId: instance.id,
        category: instance.category,
        params: normalizeFilterParams(instance.category, instance.params),
        enabled: true,
      });
      continue;
    }
    if (!committedMask.assetId) {
      continue;
    }

    stages.push({
      instanceId: instance.id,
      category: instance.category,
      params: normalizeFilterParams(instance.category, instance.params),
      enabled: true,
      mask: {
        assetId: committedMask.assetId,
        bounds: {
          x: committedMask.bounds.x,
          y: committedMask.bounds.y,
          w: committedMask.bounds.w,
          h: committedMask.bounds.h,
        },
      },
    });
  }

  // Cold-stroke overrides: live strokes painting a brand-new filter instance
  // that has not yet been committed to `Layer.filters`. Metadata (`category`,
  // optional `params`) rides on the override entry; entries missing `category`
  // or `source` are skipped safely.
  if (maskOverrides) {
    for (const [instanceId, entry] of Object.entries(maskOverrides)) {
      if (seenIds.has(instanceId)) continue;
      if (!entry || !entry.source || !entry.category) {
        continue;
      }
      stages.push({
        instanceId,
        category: entry.category,
        params: normalizeFilterParams(entry.category, entry.params),
        enabled: true,
        mask: {
          assetId: filterMaskLiveKey(layer.id, instanceId),
          bounds: {
            x: entry.bounds.x,
            y: entry.bounds.y,
            w: entry.bounds.w,
            h: entry.bounds.h,
          },
          version: entry.version,
        },
      });
    }
  }

  return stages;
}
