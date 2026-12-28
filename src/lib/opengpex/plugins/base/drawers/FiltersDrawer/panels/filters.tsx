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
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 *
 * SPDX-License-Identifier: GPL-3.0-only
 */

"use client";

/**
 * FiltersPanel — the pixel-filter home: the categories of ONE display group
 * (picked by the drawer header's button row; the groups live in the
 * panel-owned `FILTER_GROUPS` table), each category block bound to that
 * category's OWN MASKLESS instance (the whole-image
 * `mask === undefined` entry on `Layer.filters`, enabled or not — a disabled
 * maskless instance stays the row's binding so its params stay editable while
 * it renders nothing). Per the stacked-application ruling the panel and the
 * retouch overlay share ZERO state: retouch strokes produce PAINTED
 * application instances, which never enter this binding — a panel drag can
 * never retune a stroked application, and a stroke can never retune the
 * panel's whole-image instance (each side resolves its own target through the
 * core chain vocabulary).
 *
 * Mirrors the grade panels' write mechanics (the begin/fastUpdate/commit
 * trio on the shared gesture hook), with one difference: the notation is a
 * `LayerFilterInstance` on `Layer.filters` born WITHOUT a mask (whole-image
 * coverage) instead of an adjustment arm on a chain mask.
 *
 * Lifecycle of one dial gesture (the begin/fastUpdate/commit trio, see
 * `commands.ts`):
 * - READ — the maskless binding's parameter, or the core vocabulary default
 *   when the category has no maskless instance yet (a painted retouch
 *   application alone leaves the dials on their unborn display).
 * - BIRTH — each category designates ONE birth dial (`FILTER_BIRTH_KEYS`,
 *   leading its row list): the only dial that can drag an unborn category
 *   into existence. Its first move past the displayed default fires
 *   `fastUpdateFilter`, which appends a maskless instance carrying the
 *   moved value; every further move in the SAME gesture patches that
 *   instance. Side dials (motionBlur Angle, vignette Midpoint/Feather) are
 *   disabled while unborn — they show the value a birth will carry them to,
 *   so unlocking them after a birth is jump-free — and both write channels
 *   refuse them (the command's birth gate + the typed-commit gate), since a
 *   side dial alone cannot keep an instance alive past the identity sweep.
 *   The gesture parks the whole chain on the volatile layer
 *   draft per move (no Redux write, no React re-render per move — the
 *   engine's every-frame evaluation of the draft IS the live preview) and
 *   `commitFilter` lands it as ONE batched Redux write at release, so one
 *   drag = exactly one Undo step (the `beginFilterEdit` checkpoint).
 * - IDENTITY FALLBACK — the `updateParams` write policy's identity sweep
 *   runs on every parked write: a dial dragged back to its exact identity
 *   point (sharpen / clarity / texture 0%, noise 0%, vignette and dehaze
 *   amount 0, motionBlur distance 0) prunes the enabled instance, so
 *   birthing then dragging back to zero nets out to "chain never grew"
 *   inside one Undo step. Disabled instances survive unconditionally.
 *
 * One-shot writes (typed numeric commits) dispatch the undoable core
 * commands (`adv.layer.filter.updateParams` / `add`) directly — each is its
 * own undo boundary. Enable-toggle and delete do NOT live here: they belong
 * to the layers drawer's filter rows (the chain's derived management
 * surface), which lists the same instances with no further wiring.
 */

import React, { useCallback, useEffect, useMemo, useRef } from "react";
import { useEditorServices, useEditorState, usePluginCommands } from "@opengpex/editor/core/context";
import type {
  FilterCategory,
  Layer,
  LayerFilterInstance,
  LayerFilterParams,
  LocalPolygon,
} from "@opengpex/editor/core/types";
import { FILTER_CATEGORIES, isCanvasFilterCategory, type CanvasFilterCategory } from "@opengpex/editor/core/types";
import {
  BLUR_SIGMA_DEFAULT,
  BLUR_SIGMA_MAX,
  BLUR_SIGMA_MIN,
  CLARITY_STRENGTH_DEFAULT,
  DEHAZE_AMOUNT_DEFAULT,
  DEHAZE_AMOUNT_MAX,
  DEHAZE_AMOUNT_MIN,
  FILTER_CATEGORY_LABELS,
  MOTION_BLUR_ANGLE_DEFAULT,
  MOTION_BLUR_ANGLE_MAX,
  MOTION_BLUR_ANGLE_MIN,
  MOTION_BLUR_DISTANCE_DEFAULT,
  MOTION_BLUR_DISTANCE_MAX,
  MOTION_BLUR_DISTANCE_MIN,
  MOSAIC_BLOCK_SIZE_DEFAULT,
  MOSAIC_BLOCK_SIZE_MAX,
  MOSAIC_BLOCK_SIZE_MIN,
  NOISE_AMOUNT_DEFAULT,
  NOISE_AMOUNT_MAX,
  NOISE_AMOUNT_MIN,
  NOISE_MONOCHROME_DEFAULT,
  NOISE_SEED_DEFAULT,
  NOISE_SEED_MAX,
  NOISE_SEED_MIN,
  SHARPEN_STRENGTH_DEFAULT,
  TEXTURE_STRENGTH_DEFAULT,
  VIGNETTE_AMOUNT_DEFAULT,
  VIGNETTE_AMOUNT_MAX,
  VIGNETTE_AMOUNT_MIN,
  VIGNETTE_FEATHER_DEFAULT,
  VIGNETTE_FEATHER_MAX,
  VIGNETTE_FEATHER_MIN,
  VIGNETTE_OFFSET_DEFAULT,
  VIGNETTE_OFFSET_MAX,
  VIGNETTE_OFFSET_MIN,
  VIGNETTE_ROUNDNESS_DEFAULT,
  VIGNETTE_ROUNDNESS_MAX,
  VIGNETTE_ROUNDNESS_MIN,
  VIGNETTE_MIDPOINT_DEFAULT,
  VIGNETTE_MIDPOINT_MAX,
  VIGNETTE_MIDPOINT_MIN,
  defaultFilterParamsFor,
  isIdentityFilterParams,
  normalizeFilterParams,
  resolveEditableTail,
} from "@opengpex/editor/core/layer/filters";
import { selectionShapeToLayerLocal } from "@opengpex/editor/core/helpers/selection";
import {
  ParamSliderRow,
  ParamSwitchRow,
  resolveParams,
  type ParamSpec,
  type ResolvedNumericParamSpec,
  type ResolvedSwitchParamSpec,
} from "@opengpex/editor/core/helpers/param-engine";
import { useDragEditGesture } from "@opengpex/editor/widgets/hooks/useDragEditGesture";
import type { FiltersDrawerCommandsMap } from "../commands.d";
import type { FilterGroupKey } from "../protocols";
import { APPLY_FILTER_GRADIENT_UID, FILTERS_DRAWER_UID, PREVIEW_FILTER_GRADIENT_UID } from "../protocols";
import { GradientArmRow } from "@opengpex/editor/plugins/base/overlays/GradientOverlay/components/GradientArmRow";
import { GradientOverlayAPI, type GradientDrawState } from "@opengpex/editor/plugins/base/overlays/GradientOverlay/protocols";
import { useFilterPreviewCallback } from "../hooks";

// ─── Dial spec table (panel-owned) ────────────────────────────────────────────

/**
 * Row identity for the panel's spec table — the param FIELD each dial edits,
 * so the patch builder is a direct `{ [key]: value }` of the chain's own
 * parameter vocabulary (no maskXxx-style indirection).
 */
export type FilterRowKey =
  | 'sigma'
  | 'strength'
  | 'blockSize'
  | 'amount'
  | 'midpoint'
  | 'feather'
  | 'offsetX'
  | 'offsetY'
  | 'roundness'
  | 'monochrome'
  | 'distribution'
  | 'seed'
  | 'angle'
  | 'distance';

/**
 * What each dial reads while the category has NO instance: the value that
 * dial would carry the moment an instance is born. For the single-dial and
 * intensity rows (blur σ, sharpen, noise/vignette amount, mosaic block,
 * motion-blur distance) the birth value IS the drag, so they sit at 0 —
 * on standby, exactly like the basic panel's blur sits at 0 when no grade
 * exists.
 * The vignette shape rows (midpoint / feather) are never the dragged field
 * at birth — they resolve to their core defaults (50 / 50), so they DISPLAY
 * those defaults: dragging amount then births with zero jump on the shape
 * dials. The core defaults must still never masquerade as an applied value
 * on an intensity row (noise must not read 20 while nothing is applied).
 */
export const UNBORN_DIAL_VALUES: Readonly<Partial<Record<FilterRowKey, number>>> = {
  sigma: 0,
  strength: 0,
  blockSize: 0,
  amount: 0,
  distance: 0,
};

/**
 * The BIRTH dial per category — the ONLY dial allowed to drag a category
 * without a maskless instance into existence (the birth-dial ruling). Every
 * other dial of an unborn category is a SIDE dial: it stays disabled on the
 * panel (showing the value a birth will carry it to) and both write channels
 * (`fastUpdateFilter` and the typed one-shot commit) refuse to act, because a
 * side dial alone cannot keep an instance alive — motion-blur angle on its
 * own is distance 0, the exact identity, and the identity sweep would prune
 * the freshly born instance right back off (the "Distance jumps 0 → 20 while
 * I drag Angle" display jump this gate exists to kill; same story for
 * vignette midpoint/feather dragging Amount to the −30 default).
 *
 * Each entry is the intensity/quantity dial whose drag IS the birth value,
 * and each leads its category's row list in `FILTER_PANEL_PARAM_SPECS` (the
 * specs test pins both facts). Deleting the instance from the LayersDrawer
 * returns the category to the unborn, side-dials-locked state.
 */
/**
 * Categories exposed in the whole-image FiltersDrawer, derived from the
 * core-level per-category classification (`FILTER_DRAWER_EXPOSED`): brush-only
 * retouch tools stay owned by the RetouchOverlay and never appear here. The
 * type is re-exported for the drawer's consumers and tests.
 */
export type { CanvasFilterCategory } from '@opengpex/editor/core/types';

export const CANVAS_FILTER_CATEGORIES: readonly CanvasFilterCategory[] = FILTER_CATEGORIES.map(
  (entry) => entry.name,
).filter(isCanvasFilterCategory);

export const FILTER_BIRTH_KEYS: Readonly<Record<CanvasFilterCategory, FilterRowKey>> = {
  blur: 'sigma',
  sharpen: 'strength',
  mosaic: 'blockSize',
  noise: 'amount',
  vignette: 'amount',
  motionBlur: 'distance',
  clarity: 'strength',
  texture: 'strength',
  dehaze: 'amount',
};

/**
 * Whether one dial key may act while its category is UNBORN (no maskless
 * instance): true only for the category's birth dial. The panel uses this
 * single predicate on every path — the slider row's `disabled` prop, the
 * live-drag handler, and the typed numeric commit — so display, gesture, and
 * one-shot writes can never disagree about which dial births.
 */
export function isBirthDialKey(category: CanvasFilterCategory, key: FilterRowKey): boolean {
  return FILTER_BIRTH_KEYS[category] === key;
}

/**
 * One dial row per parameter, self-owned by this panel per the
 * atmosphere-filters ruling (the retouch tools' `MASKED_FILTER_PARAM_SPECS`
 * are NOT reused or imported — the retouch rows carry stamp extras like
 * Hardness this panel must not grow). Every bound, default, step, and unit
 * below is LIFTED from the core chain vocabulary (`core/layer/filters.ts`)
 * so the panel can never drift from the chain's own clamping ranges:
 *
 *   - blur       → Radius σ:      BLUR_SIGMA_*
 *   - sharpen    → Strength %:    SHARPEN_STRENGTH_* (0..1 stored, % shown)
 *   - mosaic     → Block Size px: MOSAIC_BLOCK_SIZE_*
 *   - noise      → Amount %:      NOISE_AMOUNT_*
 *   - vignette   → Amount / Midpoint / Feather: VIGNETTE_AMOUNT|MIDPOINT|FEATHER_*
 *   - motionBlur → Distance px / Angle °: MOTION_BLUR_DISTANCE|ANGLE_*
 *   - clarity    → Strength %:    CLARITY_STRENGTH_* (0..1 stored, % shown)
 *   - texture    → Strength %:    TEXTURE_STRENGTH_* (0..1 stored, % shown)
 *   - dehaze     → Amount %:      DEHAZE_AMOUNT_* (signed, vignette notation)
 *
 * The sharpen / clarity / texture rows are the display-scale conversions in
 * the table: the stored `strength` is a 0..1 fraction while the dial shows
 * whole percent (the exact convention the retouch rows use). Noise's
 * `monochrome` and `distribution` are SWITCH rows (booleans bypass the dial
 * machinery), rendered through the same spec-driven loop.
 *
 * Row order follows the birth-dial ruling: each category's BIRTH dial (the
 * only dial that can drag an unborn category into existence — see
 * {@link FILTER_BIRTH_KEYS}) leads its row list, so motionBlur reads
 * Distance → Angle.
 */
export const FILTER_PANEL_PARAM_SPECS: Readonly<
  Record<CanvasFilterCategory, readonly ParamSpec<undefined, FilterRowKey>[]>
> = {
  blur: [
    {
      kind: 'numeric',
      key: 'sigma',
      label: 'Radius',
      ariaLabel: 'Blur Radius',
      sliderMin: BLUR_SIGMA_MIN,
      sliderMax: BLUR_SIGMA_MAX,
      sliderStep: 0.1,
      valueMin: BLUR_SIGMA_MIN,
      valueMax: BLUR_SIGMA_MAX,
      precision: 1,
      unit: 'σ',
      numericField: true,
      defaultValue: BLUR_SIGMA_DEFAULT,
    },
  ],
  sharpen: [
    {
      kind: 'numeric',
      key: 'strength',
      label: 'Strength',
      ariaLabel: 'Sharpen Strength',
      // Percent display scale over the 0..1 stored fraction: 0% is the exact
      // identity (see `isIdentityFilterParams`), so dragging back to 0
      // unlinks the chain.
      sliderMin: 0,
      sliderMax: 100,
      sliderStep: 1,
      valueMin: 0,
      valueMax: 100,
      precision: 0,
      unit: '%',
      numericField: true,
      defaultValue: Math.round(SHARPEN_STRENGTH_DEFAULT * 100),
    },
  ],
  mosaic: [
    {
      kind: 'numeric',
      key: 'blockSize',
      label: 'Block Size',
      ariaLabel: 'Mosaic Block Size',
      sliderMin: MOSAIC_BLOCK_SIZE_MIN,
      sliderMax: MOSAIC_BLOCK_SIZE_MAX,
      sliderStep: 1,
      valueMin: MOSAIC_BLOCK_SIZE_MIN,
      valueMax: MOSAIC_BLOCK_SIZE_MAX,
      precision: 0,
      unit: 'px',
      numericField: true,
      defaultValue: MOSAIC_BLOCK_SIZE_DEFAULT,
    },
  ],
  noise: [
    {
      kind: 'numeric',
      key: 'amount',
      label: 'Amount',
      ariaLabel: 'Noise Amount',
      sliderMin: NOISE_AMOUNT_MIN,
      sliderMax: NOISE_AMOUNT_MAX,
      sliderStep: 1,
      valueMin: NOISE_AMOUNT_MIN,
      valueMax: NOISE_AMOUNT_MAX,
      precision: 0,
      unit: '%',
      numericField: true,
      defaultValue: NOISE_AMOUNT_DEFAULT,
    },
    {
      kind: 'switch',
      key: 'monochrome',
      label: 'Monochrome',
      ariaLabel: 'Monochrome Grain',
      defaultValue: NOISE_MONOCHROME_DEFAULT,
    },
    {
      kind: 'switch',
      key: 'distribution',
      label: 'Gaussian Grain',
      ariaLabel: 'Gaussian Grain Distribution',
      // On = the bell-shaped gaussian grain; off = the flat uniform film
      // grain. Both ride the same Amount scaling.
      defaultValue: false,
    },
    {
      kind: 'numeric',
      key: 'seed',
      label: 'Seed',
      ariaLabel: 'Noise Seed',
      // 0 = AUTO: the grain seed derives from the filter instance id.
      sliderMin: NOISE_SEED_MIN,
      sliderMax: NOISE_SEED_MAX,
      sliderStep: 1,
      valueMin: NOISE_SEED_MIN,
      valueMax: NOISE_SEED_MAX,
      precision: 0,
      unit: '',
      numericField: true,
      defaultValue: NOISE_SEED_DEFAULT,
    },
  ],
  vignette: [
    {
      kind: 'numeric',
      key: 'amount',
      label: 'Amount',
      ariaLabel: 'Vignette Amount',
      // Signed, Photoshop-style: negative darkens the corners, positive
      // lightens them. 0 is the exact identity.
      sliderMin: VIGNETTE_AMOUNT_MIN,
      sliderMax: VIGNETTE_AMOUNT_MAX,
      sliderStep: 1,
      valueMin: VIGNETTE_AMOUNT_MIN,
      valueMax: VIGNETTE_AMOUNT_MAX,
      precision: 0,
      unit: '%',
      numericField: true,
      defaultValue: VIGNETTE_AMOUNT_DEFAULT,
    },
    {
      kind: 'numeric',
      key: 'midpoint',
      label: 'Midpoint',
      ariaLabel: 'Vignette Midpoint',
      sliderMin: VIGNETTE_MIDPOINT_MIN,
      sliderMax: VIGNETTE_MIDPOINT_MAX,
      sliderStep: 1,
      valueMin: VIGNETTE_MIDPOINT_MIN,
      valueMax: VIGNETTE_MIDPOINT_MAX,
      precision: 0,
      unit: '%',
      numericField: true,
      defaultValue: VIGNETTE_MIDPOINT_DEFAULT,
    },
    {
      kind: 'numeric',
      key: 'feather',
      label: 'Feather',
      ariaLabel: 'Vignette Feather',
      sliderMin: VIGNETTE_FEATHER_MIN,
      sliderMax: VIGNETTE_FEATHER_MAX,
      sliderStep: 1,
      valueMin: VIGNETTE_FEATHER_MIN,
      valueMax: VIGNETTE_FEATHER_MAX,
      precision: 0,
      unit: '%',
      numericField: true,
      defaultValue: VIGNETTE_FEATHER_DEFAULT,
    },
    {
      kind: 'numeric',
      key: 'offsetX',
      label: 'Offset X',
      ariaLabel: 'Vignette Offset X',
      sliderMin: VIGNETTE_OFFSET_MIN,
      sliderMax: VIGNETTE_OFFSET_MAX,
      sliderStep: 1,
      valueMin: VIGNETTE_OFFSET_MIN,
      valueMax: VIGNETTE_OFFSET_MAX,
      precision: 0,
      unit: '%',
      numericField: true,
      defaultValue: VIGNETTE_OFFSET_DEFAULT,
    },
    {
      kind: 'numeric',
      key: 'offsetY',
      label: 'Offset Y',
      ariaLabel: 'Vignette Offset Y',
      sliderMin: VIGNETTE_OFFSET_MIN,
      sliderMax: VIGNETTE_OFFSET_MAX,
      sliderStep: 1,
      valueMin: VIGNETTE_OFFSET_MIN,
      valueMax: VIGNETTE_OFFSET_MAX,
      precision: 0,
      unit: '%',
      numericField: true,
      defaultValue: VIGNETTE_OFFSET_DEFAULT,
    },
    {
      kind: 'numeric',
      key: 'roundness',
      label: 'Roundness',
      ariaLabel: 'Vignette Roundness',
      sliderMin: VIGNETTE_ROUNDNESS_MIN,
      sliderMax: VIGNETTE_ROUNDNESS_MAX,
      sliderStep: 1,
      valueMin: VIGNETTE_ROUNDNESS_MIN,
      valueMax: VIGNETTE_ROUNDNESS_MAX,
      precision: 0,
      unit: '%',
      numericField: true,
      defaultValue: VIGNETTE_ROUNDNESS_DEFAULT,
    },
  ],
  motionBlur: [
    {
      kind: 'numeric',
      key: 'distance',
      label: 'Distance',
      ariaLabel: 'Motion Blur Distance',
      sliderMin: MOTION_BLUR_DISTANCE_MIN,
      sliderMax: MOTION_BLUR_DISTANCE_MAX,
      sliderStep: 1,
      valueMin: MOTION_BLUR_DISTANCE_MIN,
      valueMax: MOTION_BLUR_DISTANCE_MAX,
      precision: 0,
      unit: 'px',
      numericField: true,
      defaultValue: MOTION_BLUR_DISTANCE_DEFAULT,
    },
    {
      kind: 'numeric',
      key: 'angle',
      label: 'Angle',
      ariaLabel: 'Motion Blur Angle',
      sliderMin: MOTION_BLUR_ANGLE_MIN,
      sliderMax: MOTION_BLUR_ANGLE_MAX,
      sliderStep: 1,
      valueMin: MOTION_BLUR_ANGLE_MIN,
      valueMax: MOTION_BLUR_ANGLE_MAX,
      precision: 0,
      unit: '°',
      numericField: true,
      defaultValue: MOTION_BLUR_ANGLE_DEFAULT,
    },
  ],
  clarity: [
    {
      kind: 'numeric',
      key: 'strength',
      label: 'Strength',
      ariaLabel: 'Clarity Strength',
      // Sharpen's percent display convention: 0..1 stored fraction, whole
      // percent shown; 0% is the exact identity.
      sliderMin: 0,
      sliderMax: 100,
      sliderStep: 1,
      valueMin: 0,
      valueMax: 100,
      precision: 0,
      unit: '%',
      numericField: true,
      defaultValue: Math.round(CLARITY_STRENGTH_DEFAULT * 100),
    },
  ],
  texture: [
    {
      kind: 'numeric',
      key: 'strength',
      label: 'Strength',
      ariaLabel: 'Texture Strength',
      // Sharpen's percent display convention: 0..1 stored fraction, whole
      // percent shown; 0% is the exact identity.
      sliderMin: 0,
      sliderMax: 100,
      sliderStep: 1,
      valueMin: 0,
      valueMax: 100,
      precision: 0,
      unit: '%',
      numericField: true,
      defaultValue: Math.round(TEXTURE_STRENGTH_DEFAULT * 100),
    },
  ],
  dehaze: [
    {
      kind: 'numeric',
      key: 'amount',
      label: 'Amount',
      ariaLabel: 'Dehaze Amount',
      // Signed, vignette's notation: positive DEHAZES (removes the veil),
      // negative adds haze. 0 is the exact identity.
      sliderMin: DEHAZE_AMOUNT_MIN,
      sliderMax: DEHAZE_AMOUNT_MAX,
      sliderStep: 1,
      valueMin: DEHAZE_AMOUNT_MIN,
      valueMax: DEHAZE_AMOUNT_MAX,
      precision: 0,
      unit: '%',
      numericField: true,
      defaultValue: DEHAZE_AMOUNT_DEFAULT,
    },
  ],
};

/** Resolves one category's dial specs, keyed by row key, for `ParamSliderRow`. */
export function resolveFilterPanelSpecs(
  category: CanvasFilterCategory,
): Readonly<Record<FilterRowKey, ResolvedNumericParamSpec<FilterRowKey>>> {
  // Boolean rows (noise monochrome / distribution) resolve through the same
  // engine but render via dedicated ParamSwitchRow wiring below, so this
  // numeric-keyed map only carries the dial rows.
  return Object.fromEntries(
    resolveParams(FILTER_PANEL_PARAM_SPECS[category], undefined)
      .filter((s): s is ResolvedNumericParamSpec<FilterRowKey> => s.kind === 'numeric')
      .map((s) => [
        s.key,
        s as ResolvedNumericParamSpec<FilterRowKey>,
      ]),
  ) as Readonly<Record<FilterRowKey, ResolvedNumericParamSpec<FilterRowKey>>>;
}

// ─── Pure read / write helpers (exported for tests) ───────────────────────────

/**
 * The panel binding map: each category's active edit target or hot tail, keyed
 * by category, or `undefined` when the category is cold. Delegates hot-tail
 * lookup to {@link resolveEditableTail} so the read side and write side
 * always target the same entry.
 */
/**
 * Return true iff `state.interaction.activeEdit` explicitly targets the given
 * filter instance for editing in `FiltersDrawer`.
 */
export function isEditingFilterInstance(
  state: { interaction?: { activeEdit?: { owner: string; target?: string; payload?: unknown } | null } } | undefined,
  layerId: string,
  instanceId: string,
): boolean {
  const edit = state?.interaction?.activeEdit;
  if (!edit || edit.owner !== FILTERS_DRAWER_UID || edit.target !== instanceId) return false;
  const payload = edit.payload as { kind?: string; layerId?: string } | undefined;
  return payload?.kind === 'filter-instance' && payload.layerId === layerId;
}

/**
 * Resolve the explicitly targeted filter instance id for `layerId`, if any.
 */
export function resolveExplicitFilterInstanceId(
  state: { interaction?: { activeEdit?: { owner: string; target?: string; payload?: unknown } | null } } | undefined,
  layerId: string,
): string | undefined {
  const edit = state?.interaction?.activeEdit;
  if (!edit || edit.owner !== FILTERS_DRAWER_UID || !edit.target) return undefined;
  const payload = edit.payload as { kind?: string; layerId?: string } | undefined;
  return payload?.kind === 'filter-instance' && payload.layerId === layerId
    ? edit.target
    : undefined;
}

export function resolveCategoryMasklessBindings(
  layer: Pick<Layer, 'filters'>,
  selectionShape?: LocalPolygon | null,
  explicitInstanceId?: string,
): Readonly<Record<CanvasFilterCategory, LayerFilterInstance | undefined>> {
  const bindings = {} as Record<CanvasFilterCategory, LayerFilterInstance | undefined>;
  const explicit = explicitInstanceId
    ? (layer.filters ?? []).find((item) => item.id === explicitInstanceId && item.mask === undefined)
    : undefined;
  for (const category of CANVAS_FILTER_CATEGORIES) {
    if (explicit && explicit.category === category) {
      bindings[category] = explicit;
      continue;
    }
    bindings[category] = resolveEditableTail(layer, category, selectionShape ?? undefined);
  }
  return bindings;
}

/**
 * Which filter categories hold REAL panel-bound state on this layer — the
 * presence-dot truth for the drawer header's group buttons (the filter
 * chain's analogue of the adjustment header's hot-tail-only dots, with one
 * deliberate narrowing). A category qualifies when its
 * MASKLESS (whole-image, `mask === undefined`) instance is ENABLED and sits
 * off its identity point (`isIdentityFilterParams`) — the exact state the
 * panel's dials bind and edit, so the dot reads "this group's dials hold
 * real values" and never lies about it:
 *
 *   - a DISABLED maskless instance never counts (it renders nothing);
 *   - an identity-point instance never counts (it also renders nothing);
 *   - PAINTED RETOUCH applications (`mask !== undefined`) never count — the
 *     2026-12-25 panel-bound ruling: the dot mirrors the PANEL's own state,
 *     so a stroked local blur on an otherwise untouched layer leaves the
 *     Blur button dark (the retouch overlay owns that state, not this
 *     drawer's dials).
 *
 * blur / mosaic have no identity point in their clamped ranges, so any
 * enabled maskless instance of theirs qualifies — the same "real state"
 * standard as every other category.
 */
/**
 * Which filter categories hold REAL hot-tail state on this layer — the
 * presence-dot truth for the drawer header's group buttons (mirroring
 * `AdjustmentDrawer`'s hot-tail-only dots). Only the chain's last entry
 * qualifies, and only when it is enabled, maskless (`mask === undefined`),
 * belongs to a canvas filter category, and sits off its identity point.
 */
export function collectAdjustedFilterCategories(
  layer: Pick<Layer, 'filters'> | undefined | null,
): Set<CanvasFilterCategory> {
  const adjusted = new Set<CanvasFilterCategory>();
  const filters = layer?.filters;
  if (!filters || filters.length === 0) return adjusted;
  const tail = filters[filters.length - 1];
  if (!tail.enabled || tail.mask !== undefined) return adjusted;
  if (!isCanvasFilterCategory(tail.category)) return adjusted;
  if (isIdentityFilterParams(tail.category, tail.params)) return adjusted;
  adjusted.add(tail.category);
  return adjusted;
}

/**
 * The displayed value for one dial: the binding instance's normalized
 * parameter (sharpen converts its 0..1 fraction to whole percent, the exact
 * inverse of the patch builder below). With no maskless binding yet, an
 * intensity dial reads its `unbornValue` (the identity point 0 — the display
 * must never fake activity) and a geometry dial falls back to the spec's
 * core-vocabulary default. A stored value explicitly equal to any default
 * (including 0) still reads as set — null-checks, never truthiness.
 */
export function readFilterRowValue(
  category: FilterCategory,
  key: FilterRowKey,
  instance: Pick<LayerFilterInstance, 'params'> | undefined,
  specDefault: number,
  unbornValue?: number,
): number {
  if (!instance) return unbornValue ?? specDefault;
  const params = normalizeFilterParams(
    category,
    instance.params,
  ) as unknown as Record<string, number>;
  if (
    (category === 'sharpen' || category === 'clarity' || category === 'texture') &&
    key === 'strength'
  ) {
    return Math.round(params.strength * 100);
  }
  return params[key];
}

/**
 * The `LayerFilterParams` patch one committed dial value lands as, clamped
 * into the chain's own domain. The sharpen percent display converts back to
 * the 0..1 stored fraction (the single conversion site, mirroring the read).
 */
export function filterRowPatch(
  category: FilterCategory,
  key: FilterRowKey,
  value: number,
): Partial<LayerFilterParams> | null {
  const clamp = (v: number, lo: number, hi: number) =>
    Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo;
  if (category === 'blur' && key === 'sigma') {
    return { sigma: clamp(value, BLUR_SIGMA_MIN, BLUR_SIGMA_MAX) };
  }
  if (
    (category === 'sharpen' || category === 'clarity' || category === 'texture') &&
    key === 'strength'
  ) {
    return { strength: clamp(value, 0, 100) / 100 };
  }
  if (category === 'mosaic' && key === 'blockSize') {
    return { blockSize: clamp(value, MOSAIC_BLOCK_SIZE_MIN, MOSAIC_BLOCK_SIZE_MAX) };
  }
  if (category === 'noise' && key === 'amount') {
    return { amount: clamp(value, NOISE_AMOUNT_MIN, NOISE_AMOUNT_MAX) };
  }
  if (category === 'vignette' && key === 'amount') {
    return { amount: clamp(value, VIGNETTE_AMOUNT_MIN, VIGNETTE_AMOUNT_MAX) };
  }
  if (category === 'dehaze' && key === 'amount') {
    return { amount: clamp(value, DEHAZE_AMOUNT_MIN, DEHAZE_AMOUNT_MAX) };
  }
  if (category === 'vignette' && key === 'midpoint') {
    return { midpoint: clamp(value, VIGNETTE_MIDPOINT_MIN, VIGNETTE_MIDPOINT_MAX) };
  }
  if (category === 'vignette' && key === 'feather') {
    return { feather: clamp(value, VIGNETTE_FEATHER_MIN, VIGNETTE_FEATHER_MAX) };
  }
  if (category === 'motionBlur' && key === 'angle') {
    return { angle: clamp(value, MOTION_BLUR_ANGLE_MIN, MOTION_BLUR_ANGLE_MAX) };
  }
  if (category === 'motionBlur' && key === 'distance') {
    return { distance: clamp(value, MOTION_BLUR_DISTANCE_MIN, MOTION_BLUR_DISTANCE_MAX) };
  }
  return null;
}

// ─── Display grouping (panel-owned) ──────────────────────────────────────────

/**
 * One display group: the header button it renders under plus the filter
 * categories the body shows for it, in order. Purely presentational —
 * grouping NEVER reorders `Layer.filters` (the chain keeps its chronological
 * evaluation order) and every category stays bound to its own maskless
 * instance exactly as before.
 */
export interface FilterGroupSpec {
  /** Stable group identity — the header button key / config value. */
  id: FilterGroupKey;
  /** Group name shown on the header button's tooltip. */
  label: string;
  /** The categories inside the group, in display order. */
  categories: readonly CanvasFilterCategory[];
}

/**
 * The panel's display grouping: five thematic sections over the nine
 * categories. The drawer body renders ONE group at a time (the header
 * button row is the navigation, mirroring the AdjustmentDrawer tool row), so
 * order here IS the header button order; the members and their inner order
 * are pinned by `filters.specs.test.ts` (anti-drift, the same contract as
 * the dial spec table above). Every core category appears EXACTLY once — no
 * folding, no hiding.
 *
 * The sharpen group lists the detail ladder FINE to COARSE (texture σ1.0 <
 * sharpen σ2.5 < clarity σ20) — the same visual order the dials' effect
 * scales read in; lensCorrection is the optical/atmospheric-defect family
 * (vignette, dehaze).
 */
export const FILTER_GROUPS: readonly FilterGroupSpec[] = [
  { id: 'blur', label: 'Blur', categories: ['blur', 'motionBlur'] },
  { id: 'sharpen', label: 'Sharpen', categories: ['sharpen', 'texture', 'clarity'] },
  { id: 'noise', label: 'Noise', categories: ['noise'] },
  { id: 'pixelate', label: 'Pixelate', categories: ['mosaic'] },
  { id: 'lensCorrection', label: 'Lens Correction', categories: ['vignette', 'dehaze'] },
];

/**
 * The display group a header key resolves to. The `resolveActiveFilterGroup`
 * chain upstream already guarantees a valid key, so the fallback to the
 * first group is belt-and-suspenders only (it can never hide a group: the
 * ids and the `FilterGroupKey` union are pinned one-to-one in
 * `filters.specs.test.ts`).
 */
export function resolveVisibleGroup(group: FilterGroupKey): FilterGroupSpec {
  return FILTER_GROUPS.find((g) => g.id === group) ?? FILTER_GROUPS[0];
}

/** Resolve the header display group that contains a canvas filter category. */
export function resolveFilterGroupForCategory(category: CanvasFilterCategory): FilterGroupKey {
  return (
    FILTER_GROUPS.find((g) => g.categories.includes(category))?.id ?? FILTER_GROUPS[0].id
  );
}

/**
 * Build a concise human-readable summary of a filter instance including its
 * key parameter values (e.g. `Gaussian Blur 4.0`). When `includeScope` is
 * true (default) and a gradient is attached, prepends the gradient kind.
 */
export function summarizeFilterInstance(
  instance: LayerFilterInstance,
  options?: { includeScope?: boolean },
): string {
  const includeScope = options?.includeScope ?? true;
  const label = FILTER_CATEGORY_LABELS[instance.category];
  const p = instance.params as unknown as Record<string, unknown>;
  let body = label;

  switch (instance.category) {
    case 'blur':
      if (typeof p.sigma === 'number') body = `${label} ${p.sigma.toFixed(1)}`;
      break;
    case 'motionBlur':
      if (typeof p.distance === 'number') {
        const angle = typeof p.angle === 'number' ? ` ${Math.round(p.angle)}°` : '';
        body = `${label} ${Math.round(p.distance)}${angle}`;
      }
      break;
    case 'sharpen':
    case 'clarity':
    case 'texture':
      if (typeof p.strength === 'number') body = `${label} ${Math.round(p.strength * 100)}%`;
      break;
    case 'mosaic':
      if (typeof p.blockSize === 'number') body = `${label} ${Math.round(p.blockSize)}px`;
      break;
    case 'noise':
    case 'vignette':
    case 'dehaze':
      if (typeof p.amount === 'number') body = `${label} ${Math.round(p.amount)}%`;
      break;
    case 'dodge':
    case 'burn':
      if (typeof p.exposure === 'number') body = `${label} ${Math.round(p.exposure)}%`;
      break;
    case 'sponge':
      if (typeof p.flow === 'number') body = `${label} ${Math.round(p.flow)}%`;
      break;
    case 'redEye':
      if (typeof p.darken === 'number') body = `${label} ${Math.round(p.darken)}%`;
      break;
  }

  if (includeScope && instance.gradient) {
    const prefix = instance.gradient.kind === 'linear' ? 'Linear Gradient' : 'Radial Gradient';
    return `${prefix} · ${body}`;
  }
  return body;
}

// ─── Row chrome ───────────────────────────────────────────────────────────────

/**
 * Neutral quantity color for every dial (grade panels' rule: a dragged
 * quantity is not "better" or "worse", so no judgment tint — zinc-400 reads
 * consistently on both the dark and the light track).
 */

/**
 * The dial accent tint, direction-semantic (ruling 2026-12-26 — the filters
 * dials read DIRECTION, not judgment): green when the value sits right of
 * its identity (the default), amber when left of it, gray within the ±0.1
 * identity band. From-zero params (blur σ, block size, … — sliderMin ≥ 0 and
 * identity at the left end) can only nudge rightward, so they read green
 * while lifted and gray at rest; a bipolar param (if one ever joins) gets
 * both directions for free from the same comparison.
 */
function accentForFilterValue(
  spec: ResolvedNumericParamSpec<FilterRowKey>,
  value: number,
): string {
  // The ORIGIN is the dial's own resting value — the panel's birth/display
  // value (`UNBORN_DIAL_VALUES`, e.g. blur σ rests at 0), falling back to the
  // spec default for dials with a nonzero neutral point (vignette midpoint
  // rests at 50). NOT the core `*_DEFAULT` constants: a panel dial's neutral
  // point is where it sits before the user drags, and blur's is 0 — so
  // dragging σ out reads green the whole way, never amber.
  const identity = UNBORN_DIAL_VALUES[spec.key] ?? spec.defaultValue ?? 0;
  if (Math.abs(value - identity) < 0.1) return "#666666";
  return value > identity ? "#10b981" : "#f59e0b"; // emerald-500 : amber-500
}

/**
 * One category block: header row (label only) with its dials below. The
 * label dims while the binding instance is disabled — a status display only.
 * Lifecycle operations (enable toggle / delete) belong to the LayersDrawer
 * filter rows, the chain's derived management surface; this panel dials
 * values and nothing else. Dial liveness follows the birth-dial ruling: with
 * no maskless binding yet, only the category's BIRTH dial is live (dragging
 * it births the instance); the side dials render disabled — grayed, still
 * showing the value a birth will carry them to (`UNBORN_DIAL_VALUES` /
 * core defaults) so unlocking happens with zero display jump. Once born,
 * every dial of the block goes live again.
 */
function FilterCategoryBlock({
  category,
  binding,
  fastValue,
  gradientArm,
  onDragStart,
  onChange,
  onDragEnd,
  onFieldCommit,
  onSwitchChange,
}: {
  category: CanvasFilterCategory;
  binding: LayerFilterInstance | undefined;
  fastValue: { key: FilterRowKey; value: number } | null;
  /** The gradient arm row (inline cluster), rendered on the name row's right. */
  gradientArm?: React.ReactNode;
  onDragStart: () => void;
  onChange: (key: FilterRowKey, value: number, isLive: boolean) => void;
  onDragEnd: () => void;
  onFieldCommit: (key: FilterRowKey, value: number) => void;
  /** Boolean spec rows (noise monochrome / gaussian distribution). */
  onSwitchChange: (key: FilterRowKey, checked: boolean) => void;
}) {
  const specs = useMemo(() => resolveFilterPanelSpecs(category), [category]);
  const enabled = binding?.enabled !== false;
  // Boolean rows read through the same normalize the dials use — a bound
  // instance shows its stored flag; an unborn category shows the spec
  // default, disabled.
  const noiseFlags = binding
    ? (normalizeFilterParams(category, binding.params) as unknown as Record<string, unknown>)
    : null;
  const readChecked = (key: FilterRowKey, specDefault: boolean): boolean => {
    if (noiseFlags === null) return specDefault;
    if (category === 'noise' && key === 'distribution') {
      return noiseFlags.distribution === 'gaussian';
    }
    return noiseFlags[key] === true;
  };

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-1">
        <span
          className={`text-[10px] leading-none font-black uppercase tracking-[0.08em] ${enabled ? "text-[var(--text-main)]" : "text-[var(--text-muted)]"}`}
        >
          {FILTER_CATEGORY_LABELS[category]}
        </span>
        <span className="flex-1 min-w-0" />
        {gradientArm}
      </div>
      <div className="flex flex-col gap-2">
        {FILTER_PANEL_PARAM_SPECS[category].map((spec) =>
          spec.kind === 'switch' ? (
            <ParamSwitchRow
              key={spec.key}
              spec={spec as ResolvedSwitchParamSpec}
              checked={readChecked(
                spec.key,
                typeof spec.defaultValue === 'boolean' ? spec.defaultValue : false,
              )}
              disabled={!binding}
              onChange={(checked) => onSwitchChange(spec.key, checked)}
              layout="stacked"
              rowClassName="flex flex-col gap-1"
              labelClassName="block text-[9px] leading-none font-medium text-[var(--text-muted)] tracking-tight"
            />
          ) : (
          <ParamSliderRow
            key={spec.key}
            spec={specs[spec.key]}
            value={
              fastValue?.key === spec.key
                ? fastValue.value
                : readFilterRowValue(
                    category,
                    spec.key,
                    binding,
                    specs[spec.key].defaultValue ?? 0,
                    UNBORN_DIAL_VALUES[spec.key],
                  )
            }
            accentColor={accentForFilterValue(
              specs[spec.key],
              fastValue?.key === spec.key
                ? fastValue.value
                : readFilterRowValue(
                    category,
                    spec.key,
                    binding,
                    specs[spec.key].defaultValue ?? 0,
                    UNBORN_DIAL_VALUES[spec.key],
                  ),
            )}
            // Birth-dial gate: an unborn category locks its side dials (the
            // numeric field rides the same `disabled` pathway inside
            // ParamSliderRow); the birth dial stays live as the only entrance.
            disabled={!binding && !isBirthDialKey(category, spec.key)}
            liveBuffer={false}
            layout="stacked"
            rowClassName="flex flex-col gap-1"
            labelClassName="block text-[9px] leading-none font-medium text-[var(--text-muted)] tracking-tight"
            onDragStart={onDragStart}
            onChange={(value, isLive) => onChange(spec.key, value, isLive === true)}
            onDragEnd={onDragEnd}
            onFieldCommit={(value) => onFieldCommit(spec.key, value)}
          />
          )
        )}
      </div>
    </div>
  );
}

// ─── Panel ────────────────────────────────────────────────────────────────────

/**
 * Monotonic nonce source for filter-owned gradient arm writes — kept at module
 * scope so render bodies stay pure while the projection effect stamps each
 * newly projected arm deterministically.
 */
let filterGradientArmNonceSeq = 0;
const nextFilterGradientArmNonce = () => ++filterGradientArmNonceSeq;

const GRADIENT_DRAW_UID = GradientOverlayAPI.signals.gradientDraw;

export function FiltersPanel({ group }: { group: FilterGroupKey }) {
  const { activeLayer, activeFrame, state } = useEditorState();
  const { actions } = useEditorServices();
  const { beginFilterEditCmd, fastUpdateFilterCmd, commitFilterCmd } =
    usePluginCommands<FiltersDrawerCommandsMap>();

  // Drag-lifecycle preview seam (identical to the grade panels): the
  // gesture hook transports begin/end; the shared callback parks the layer id
  // on the volatile preview flag while a drag is in flight on a layer
  // carrying an expensive filter chain, and clears unconditionally on release.
  const setFilterPreview = useFilterPreviewCallback();
  const gesture = useDragEditGesture(beginFilterEditCmd, setFilterPreview);

  // Filters live on the HOST layer (a fragment inherits its host's chain) —
  // the same id every `adv.layer.filter.*` write resolves to.
  const hostId = activeLayer ? (activeLayer.hostId ?? activeLayer.id) : null;
  const hostLayer = activeFrame && hostId ? (activeFrame.layers.byId[hostId] ?? activeLayer) : activeLayer;
  const activeSelectionShape = useMemo(
    () => (activeFrame && hostLayer ? selectionShapeToLayerLocal(activeFrame, hostLayer) : undefined),
    [activeFrame, hostLayer],
  );

  const explicitInstanceId = hostId ? resolveExplicitFilterInstanceId(state, hostId) : undefined;
  const bindings = useMemo(
    () => resolveCategoryMasklessBindings(hostLayer ?? {}, activeSelectionShape ?? null, explicitInstanceId),
    [hostLayer, activeSelectionShape, explicitInstanceId],
  );

  // Which category (if any) is currently being dragged. Guards against
  // re-entrant begin() calls so one interaction stays ONE undo checkpoint.
  const dragRef = useRef<CanvasFilterCategory | null>(null);

  // Fast-track drag display mirror: while a dial drags, its value rides the
  // volatile draft (no Redux write → no re-render from the store), so the
  // thumb is fed from THIS local state until the gesture's single commit
  // lands the final chain in Redux. Local state re-renders only this panel.
  const [fastDrag, setFastDrag] = React.useState<{
    category: CanvasFilterCategory;
    key: FilterRowKey;
    value: number;
  } | null>(null);

  // ── Session projection: the gradient overlay's lifecycle ────────────────
  // Mirrors the AdjustmentDrawer projection model: mutual exclusion lives in
  // `state.interaction.activeEdit`. When the active edit explicitly targets a
  // filter instance on the active host layer and that instance carries a
  // gradient, project the canvas overlay from it; otherwise withdraw any
  // filter-owned arm.
  React.useEffect(() => {
    const target =
      explicitInstanceId && hostLayer
        ? (hostLayer.filters ?? []).find((item) => item.id === explicitInstanceId)
        : undefined;
    const gradient = target?.gradient;
    const arm = state.getStateSignal<GradientDrawState | null>(GRADIENT_DRAW_UID, null);
    const ours = !!arm && arm.commit.cmdUid === APPLY_FILTER_GRADIENT_UID;
    if (target && gradient && activeLayer) {
      if (
        ours &&
        arm.layerId === activeLayer.id &&
        arm.armKey === target.id &&
        arm.editGradient === gradient
      ) {
        return;
      }
      actions.setStateSignal(GRADIENT_DRAW_UID, {
        kind: gradient.kind,
        mode: "edit",
        layerId: activeLayer.id,
        armKey: target.id,
        editGradient: gradient,
        preset: true,
        sticky: true,
        commit: {
          cmdUid: APPLY_FILTER_GRADIENT_UID,
          base: { instanceId: target.id, editing: true },
          previewCmdUid: PREVIEW_FILTER_GRADIENT_UID,
        },
        nonce: nextFilterGradientArmNonce(),
      } as unknown as Parameters<typeof actions.setStateSignal>[1]);
      return;
    }
    if (ours) {
      actions.setStateSignal(GRADIENT_DRAW_UID, null);
    }
  }, [explicitInstanceId, hostLayer, activeLayer, actions, state]);

  // Layer-switch / deleted-target / panel-switch / craft-mode guard: explicit
  // filter editing is bound to its live instance on the active host layer and
  // its owning display group. Clearing `activeEdit` withdraws any projected
  // gradient overlay via the effect above.
  React.useEffect(() => {
    const edit = state.interaction.activeEdit;
    if (!edit || edit.owner !== FILTERS_DRAWER_UID || !edit.target) return;
    const payload = edit.payload as { kind?: string; layerId?: string } | undefined;
    if (payload?.kind !== "filter-instance") return;
    const target = hostLayer
      ? (hostLayer.filters ?? []).find((item) => item.id === edit.target)
      : undefined;
    const valid =
      state.interaction.interactionMode !== "craft" &&
      !!hostId &&
      payload.layerId === hostId &&
      !!target &&
      isCanvasFilterCategory(target.category) &&
      resolveFilterGroupForCategory(target.category) === group;
    if (!valid) {
      actions.setActiveEdit(null);
    }
  }, [state.interaction.activeEdit, state.interaction.interactionMode, hostId, hostLayer, group, actions]);


  const handleDragStart = useCallback(
    (category: CanvasFilterCategory) => () => {
      if (!activeLayer) return;
      if (dragRef.current) return; // ignore re-entrant begins
      dragRef.current = category;
      gesture.begin();
    },
    [activeLayer, gesture],
  );

  const handleChange = useCallback(
    (category: CanvasFilterCategory) => (key: FilterRowKey, value: number, isLive: boolean) => {
      // The trailing release emission (`isLive === false`) is a no-op here —
      // `onDragEnd` owns the commit; a typed numeric commit arrives through
      // `onFieldCommit` instead. Only live moves park drafts.
      if (!isLive) return;
      if (dragRef.current !== category) return;
      // Display lockstep with the command's birth gate: a side dial on an
      // unborn category must not even move its local thumb (the command
      // refuses the write — mirroring the refusal here keeps the mirrored
      // fast value honest if a disabled row ever emits).
      if (!bindings[category] && !isBirthDialKey(category, key)) return;
      const params = filterRowPatch(category, key, value);
      if (!params) return;
      fastUpdateFilterCmd?.execute({ category, params });
      setFastDrag({ category, key, value });
    },
    [fastUpdateFilterCmd, bindings],
  );

  const handleDragEnd = useCallback(
    (category: FilterCategory) => () => {
      if (dragRef.current !== category) return;
      dragRef.current = null;
      // Land the fast-tracked draft as ONE Redux write (the checkpoint from
      // gesture.begin owns the history step), then hand display back to the
      // store — the committed chain equals the last parked draft, so there is
      // no flicker at the handoff. No trailing exact write is needed: dial
      // motion is unquantized, so the last parked draft already holds the
      // exact final value.
      commitFilterCmd?.execute();
      setFastDrag(null);
      gesture.end();
    },
    [commitFilterCmd, gesture],
  );

  // Typed numeric commit: a ONE-SHOT undoable core-command dispatch — its own
  // undo boundary, no gesture bookending. Birth (no maskless binding) never
  // creates an identity instance (the core `add` has no identity interception
  // by design): typing the identity point on an unbound category is a no-op,
  // the same "nothing to write" contract the drag path's sweep gives. The
  // birth-dial gate holds here too — typing into a side dial of an unborn
  // category is a no-op, so the numeric field cannot bypass the slider's
  // disabled state.
  const handleFieldCommit = useCallback(
    (category: CanvasFilterCategory) => (key: FilterRowKey, value: number) => {
      if (dragRef.current) return;
      if (!activeLayer || !hostId) return;
      const params = filterRowPatch(category, key, value);
      if (!params) return;
      const binding = bindings[category];
      if (!binding && !isBirthDialKey(category, key)) return;
      if (binding) {
        actions.adv.layer.filter.updateParams.execute({
          layerId: hostId,
          instanceId: binding.id,
          params,
        });
        return;
      }
      const merged = normalizeFilterParams(category, {
        ...defaultFilterParamsFor(category),
        ...params,
      });
      if (isIdentityFilterParams(category, merged)) return;
      actions.adv.layer.filter.add.execute({ layerId: hostId, category, params });
    },
    [activeLayer, hostId, bindings, actions],
  );

  // Boolean spec rows (noise monochrome / gaussian distribution): a ONE-SHOT
  // undoable updateParams per toggle — instant switches, no drag lifecycle.
  // Unborn categories render these rows disabled, so a stray event is a
  // no-op (same gate the numeric side dials enforce).
  const handleSwitchChange = useCallback(
    (category: CanvasFilterCategory) => (key: FilterRowKey, checked: boolean) => {
      if (!activeLayer || !hostId) return;
      const binding = bindings[category];
      if (!binding) return;
      const params =
        key === 'monochrome'
          ? { monochrome: checked }
          : key === 'distribution'
            ? { distribution: checked ? ('gaussian' as const) : ('uniform' as const) }
            : null;
      if (!params) return;
      actions.adv.layer.filter.updateParams.execute({
        layerId: hostId,
        instanceId: binding.id,
        params,
      });
    },
    [activeLayer, hostId, bindings, actions],
  );

  // Belt-and-suspenders: if the panel unmounts mid-drag (drawer close), close
  // the gesture cleanly and land the pending draft — the same guardrail the
  // grade panels use.
  useEffect(() => {
    return () => {
      if (!dragRef.current) return;
      dragRef.current = null;
      commitFilterCmd?.execute();
      setFastDrag(null);
      gesture.end();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="flex flex-col">
      {resolveVisibleGroup(group).categories.map((category, index) => (
        <React.Fragment key={category}>
          {index > 0 && (
            <div
              aria-hidden="true"
              className="my-3 border-t border-[var(--border-subtle)]/70 dark:border-white/[0.06]"
            />
          )}
          {/* The gradient arm cluster renders ALWAYS (non-vignette): gray
              and inert while the category is unborn (no carrier entry to
              write a gradient onto), live once the birth dial creates the
              instance. commitOnCreate mirrors AdjustmentDrawer: clicking a
              kind writes the preset and enters activeEdit, and the panel's
              projection effect owns showing/hiding the canvas overlay. */}
          <FilterCategoryBlock
            category={category}
            binding={bindings[category]}
            fastValue={fastDrag?.category === category ? fastDrag : null}
            gradientArm={
              category !== 'vignette' ? (
                <GradientArmRow
                  inline
                  disabled={!bindings[category]}
                  armKey={bindings[category]?.id ?? category}
                  resolveGradient={() => bindings[category]?.gradient}
                  commit={{
                    cmdUid: APPLY_FILTER_GRADIENT_UID,
                    base: { instanceId: bindings[category]?.id },
                    previewCmdUid: PREVIEW_FILTER_GRADIENT_UID,
                  }}
                  commitOnCreate
                />
              ) : undefined
            }
            onDragStart={handleDragStart(category)}
            onChange={handleChange(category)}
            onDragEnd={handleDragEnd(category)}
            onFieldCommit={handleFieldCommit(category)}
            onSwitchChange={handleSwitchChange(category)}
          />
        </React.Fragment>
      ))}
    </div>
  );
}
