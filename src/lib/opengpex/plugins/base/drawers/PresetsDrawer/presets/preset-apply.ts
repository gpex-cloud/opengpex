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
 * Preset application policy — how one look-swap lands on the layer's chain.
 *
 * @module plugins/base/drawers/PresetsDrawer/presets/preset-apply
 */

import type {
  AdjustmentMask,
  GradeCategory,
  GradeState,
  Layer,
  Frame,
  AdjustmentState,
} from '@opengpex/editor/core/types/models';
import { MAX_ADJUSTMENT_MASKS_PER_LAYER } from '@opengpex/editor/core/types/models';
import {
  createAdjustMask,
  dropPresetOwnedMasks,
  isPresetOwned,
} from '@opengpex/editor/core/layer/amask';
import {
  createFilterInstance,
  dropPresetOwnedFilters,
  isPresetOwnedFilter,
} from '@opengpex/editor/core/layer/filters';
import { LayerFactory } from '@opengpex/editor/core/layer/factory';
import {
  applyPresetChainStrength,
  applyPresetFiltersStrength,
  resolvePresetChain,
  type GradePreset,
} from './preset-chain';
import { capBlocked, type GradeArm } from '@opengpex/editor/plugins/base/drawers/AdjustmentDrawer/utils-apply';
import * as P from '@opengpex/editor/plugins/base/drawers/AdjustmentDrawer/protocols';
import { selectionShapeToLayerLocal } from '@opengpex/editor/core/helpers/selection';
import type { EditorContextValue } from '@opengpex/editor/core/types';

export { isPresetOwned };

/**
 * Build the next `adjustMasks` array for a grade-preset write.
 *
 * WRITE STRATEGY — PRESET-OWNED REPLACEMENT: a preset owns only the masks it
 * wrote itself (tagged `origin: 'preset'`). The returned chain keeps every
 * NON-preset mask in its original order (manual grades survive a look swap)
 * and appends the new preset's strength-resolved masks after them. A second
 * application therefore replaces the previous preset's masks without ever
 * touching the user's own grades. A frozen selection snapshot rides each new
 * mask, matching the single-category writeArm semantics, and each new mask is
 * stamped with the applied preset's id (`fromPreset`) so the presets panel
 * highlights the card by identity rather than inferring it from grade values.
 *
 * CHAIN MODEL: the preset normalizes through `resolvePresetChain` — built-ins
 * contribute their single state as one stage; saved customs contribute one
 * stage per extracted mask. EVERY stage becomes its own mask in chain order,
 * because the renderer applies stages sequentially: a stage pair like
 * saturation 81.8 then saturation 200 compounds differently than any merge,
 * so writing the stages verbatim is what makes a saved look reproduce the
 * screen. Stage grades are written as resolved: the basic / curves / hsl arms
 * stay partial (the translator defaults absent basic fields and absent band
 * trios to identity), while levels / colorBalance / channelMix arms are
 * completed with identity values and the `preserveLuminosity: true` default —
 * the translator reads those fields directly with no internal fallback.
 *
 * Returns `undefined` (no write) when the write would exceed the per-layer
 * mask cap.
 */

export function buildPresetMasks(
  ctx: EditorContextValue,
  frame: Frame,
  layer: Layer,
  preset: GradePreset,
  strength: number,
): AdjustmentMask[] | undefined {
  const resolved = applyPresetChainStrength(resolvePresetChain(preset), strength);
  const surviving = (layer.adjustMasks ?? []).filter((m) => !isPresetOwned(m));

  const shape = selectionShapeToLayerLocal(frame, layer);
  const newMasks: AdjustmentMask[] = [];
  const push = (category: GradeCategory, arm: GradeArm) => {
    const mask = createAdjustMask(category, arm as GradeState, {
      origin: 'preset',
      fromPreset: preset.id,
    });
    mask.id = LayerFactory.newAdjustMaskId();
    if (shape) mask.shape = shape;
    newMasks.push(mask);
  };

  for (const entry of resolved) {
    const g = entry.grade;
    if (g.adjustments) {
      // Verbatim partial basic arm (no identity fill): absent fields render
      // as identity, and extraction re-reads only the fields the mask
      // defines, so a saved stage round-trips exactly.
      push('basic', g.adjustments as AdjustmentState);
    }
    if (g.curves) push('curves', g.curves);
    if (g.levels) push('levels', { ...P.DEFAULT_LEVELS_STATE, ...g.levels });
    if (g.colorBalance) {
      push('colorBalance', { ...P.DEFAULT_COLOR_BALANCE_STATE, ...g.colorBalance });
    }
    if (g.channelMix) {
      push('channelMix', {
        red: g.channelMix.red ?? [1, 0, 0],
        green: g.channelMix.green ?? [0, 1, 0],
        blue: g.channelMix.blue ?? [0, 0, 1],
        constant: g.channelMix.constant ?? [0, 0, 0],
      });
    }
    if (g.hsl) {
      // Verbatim SPARSE arm (no identity fill): extraction only carries
      // non-identity bands with fully-filled trios, and the render translator
      // reads absent band/member values through its own `?? 0` fallbacks, so
      // the write round-trips byte-stably on re-extraction as-is.
      push('hsl', g.hsl);
    }
  }

  if (surviving.length + newMasks.length > MAX_ADJUSTMENT_MASKS_PER_LAYER) {
    capBlocked(ctx);
    return undefined;
  }
  return [...surviving, ...newMasks];
}

// ─── Atomic cross-domain look application ──────────────────────────────────────

/** One layer write of a look application or reset: a plain `updateLayer` patch. */
export interface LookLayerWrite {
  layerId: string;
  patch: Partial<Layer>;
}

/**
 * The scope selector of a look reset — the presets panel offers all three:
 * - `'grading'` — clear the look's grade masks only;
 * - `'filters'` — clear the look's filter instances only;
 * - `'both'`   — reset the whole look (the second-click reset).
 * Every scope removes ONLY preset-owned entries; hand-written grades and
 * hand-added filters survive all three.
 */
export type LookResetScope = 'grading' | 'filters' | 'both';

/**
 * Build the layer writes for applying ONE preset (pure grade or cross-domain
 * look) — the ATOMIC single-step apply contract: every write lands inside one
 * caller-owned checkpoint / gesture, so one click is exactly ONE undo step
 * regardless of how many filter entries the look carries (looping the
 * per-add filter command would leak one undoable step per entry).
 *
 * GRADING SIDE: `buildPresetMasks` — preset-owned replacement on
 * `adjustMasks`, cap-checked.
 *
 * FILTER SIDE (only when the layer carries preset-owned instances from a
 * previous look, or the preset has a filter segment): preset-owned
 * replacement on the HOST layer's `Layer.filters` — the previous look's
 * instances (`origin: 'preset'`) are dropped, hand-added instances survive
 * in chain order, and the new look's entries are strength-scaled
 * (`applyPresetFiltersStrength`: continuous `amount` fields follow the
 * tier, switches and geometry stay authored), normalized, and appended as
 * maskless whole-image instances stamped with the look's id. Per the look
 * contract no selection/gradient coverage rides the new instances — a look
 * is a whole-image style; localizing is post-apply editing.
 *
 * TYPICAL SHAPE: the grading layer and the filter host are the same layer,
 * so the result is a single write carrying both patch fields. When the
 * active layer renders through a host (`hostId`), the result splits into two
 * writes — still one undo step inside the caller's checkpoint.
 *
 * Returns `undefined` when the write is blocked (the per-layer mask cap —
 * the whole apply aborts, nothing partial lands).
 */
export function buildLookWrites(
  ctx: EditorContextValue,
  frame: Frame,
  gradingLayer: Layer,
  hostLayer: Layer,
  preset: GradePreset,
  strength: number,
): LookLayerWrite[] | undefined {
  const masks = buildPresetMasks(ctx, frame, gradingLayer, preset, strength);
  if (!masks) return undefined;

  const gradingPatch: Partial<Layer> = { adjustMasks: masks.length ? masks : undefined };

  const hostChain = hostLayer.filters ?? [];
  const surviving = hostChain.filter((f) => !isPresetOwnedFilter(f));
  const replaced = surviving.length !== hostChain.length;
  const entries =
    preset.origin === 'look' && preset.filters
      ? applyPresetFiltersStrength(preset.filters, strength)
      : [];
  const instances = entries.map((entry) =>
    createFilterInstance(entry.category, entry.params, {
      enabled: entry.enabled ?? true,
      origin: 'preset',
      fromPreset: preset.id,
    }),
  );

  // The filter arm lands only when it actually changes the chain: a previous
  // look's instances are being replaced, or this look writes new ones. A
  // pure grading preset over a filter-free host writes nothing here.
  if (!replaced && instances.length === 0) {
    return [{ layerId: gradingLayer.id, patch: gradingPatch }];
  }
  const filters = [...surviving, ...instances];
  const hostPatch: Partial<Layer> = { filters: filters.length ? filters : undefined };
  if (hostLayer.id === gradingLayer.id) {
    return [{ layerId: gradingLayer.id, patch: { ...gradingPatch, ...hostPatch } }];
  }
  return [
    { layerId: gradingLayer.id, patch: gradingPatch },
    { layerId: hostLayer.id, patch: hostPatch },
  ];
}

/**
 * Build the layer writes for one look reset (`scope`): the preset-owned
 * entries of the requested sides are removed, everything else survives. An
 * arm whose side carries no preset-owned entries contributes nothing (no
 * dead write), so a reset with nothing to remove returns an empty array and
 * the caller skips it entirely — no history entry for a no-op.
 */
export function buildLookResetWrites(
  gradingLayer: Layer,
  hostLayer: Layer,
  scope: LookResetScope,
): LookLayerWrite[] {
  const writes: LookLayerWrite[] = [];
  let gradingPatch: Partial<Layer> | null = null;
  let hostPatch: Partial<Layer> | null = null;

  if (scope === 'grading' || scope === 'both') {
    if ((gradingLayer.adjustMasks ?? []).some(isPresetOwned)) {
      gradingPatch = dropPresetOwnedMasks(gradingLayer);
    }
  }
  if (scope === 'filters' || scope === 'both') {
    if ((hostLayer.filters ?? []).some(isPresetOwnedFilter)) {
      hostPatch = dropPresetOwnedFilters(hostLayer);
    }
  }

  if (gradingLayer.id === hostLayer.id && (gradingPatch || hostPatch)) {
    return [{ layerId: gradingLayer.id, patch: { ...gradingPatch, ...hostPatch } }];
  }
  if (gradingPatch) writes.push({ layerId: gradingLayer.id, patch: gradingPatch });
  if (hostPatch) writes.push({ layerId: hostLayer.id, patch: hostPatch });
  return writes;
}
