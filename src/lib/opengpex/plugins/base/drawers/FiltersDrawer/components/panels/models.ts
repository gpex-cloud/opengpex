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

/**
 * FiltersDrawer panel model — pure data tables and chain read/write bindings,
 * ZERO React. Consumed by the drawer shell, the panel, the drawer commands,
 * and LayersDrawer's mask group rows.
 *
 * Organized into two sections:
 *   1. Panel presentation data (dial specs, display scale, groups, summaries)
 *   2. Chain bindings & value conversion (edit target, presence, read/patch)
 *
 * @module plugins/base/drawers/FiltersDrawer/components/panels/models
 */

import {
  FILTER_CATEGORIES,
  isCanvasFilterCategory,
  type CanvasFilterCategory,
  type FilterCategory,
  type Layer,
  type LayerFilterInstance,
  type LayerFilterParams,
  type LocalPolygon,
} from '@opengpex/editor/core/types';
import {
  FILTER_CATEGORY_LABELS,
  FILTER_PARAM_DOMAINS,
  NOISE_MONOCHROME_DEFAULT,
  isIdentityFilterParams,
  normalizeFilterParams,
  resolveEditableTail,
  type FilterParamDomain,
} from '@opengpex/editor/core/layer/filters';
import type {
  ResolvedNumericParamSpec,
  ResolvedSwitchParamSpec,
} from '@opengpex/editor/core/helpers/param-engine';
import { FILTERS_DRAWER_UID, type FilterGroupKey } from '../../protocols';

// ═════════════════════════════════════════════════════════════════════════════
// 1. Panel presentation data
// ═════════════════════════════════════════════════════════════════════════════

/**
 * Row identity for the panel's spec table — the param FIELD each dial edits,
 * so the patch builder is a direct `{ [key]: value }` of the chain's own
 * parameter vocabulary.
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
  | 'size'
  | 'roughness'
  | 'angle'
  | 'distance';

/**
 * Displayed values for dials whose category has NO maskless instance yet.
 * Intensity / birth rows sit at 0 (standby); geometry rows omit entries here
 * and display their core defaults so birthing happens with zero jump.
 */
export const UNBORN_DIAL_VALUES: Readonly<Partial<Record<FilterRowKey, number>>> = {
  sigma: 0,
  strength: 0,
  blockSize: 0,
  amount: 0,
  distance: 0,
};

/**
 * Categories exposed in the whole-image FiltersDrawer, derived from the
 * core-level per-category classification. Brush-only retouch tools stay owned
 * by RetouchOverlay and never appear here.
 */
export type { CanvasFilterCategory } from '@opengpex/editor/core/types';

export const CANVAS_FILTER_CATEGORIES: readonly CanvasFilterCategory[] = FILTER_CATEGORIES.map(
  (entry) => entry.name,
).filter(isCanvasFilterCategory);

/**
 * The BIRTH dial per category — the only dial allowed to drag an unborn
 * category into existence. Every other dial stays disabled while unborn.
 */
export const FILTER_BIRTH_KEYS: Readonly<Record<CanvasFilterCategory, FilterRowKey>> = {
  blur: 'sigma',
  sharpen: 'strength',
  mosaic: 'blockSize',
  noise: 'amount',
  filmGrain: 'amount',
  vignette: 'amount',
  motionBlur: 'distance',
  clarity: 'strength',
  texture: 'strength',
  dehaze: 'amount',
};

/** True iff `key` may act while its category has no maskless instance. */
export function isBirthDialKey(category: CanvasFilterCategory, key: FilterRowKey): boolean {
  return FILTER_BIRTH_KEYS[category] === key;
}

/**
 * Stored-to-display multipliers for filter fields whose dial shows a scaled
 * unit (e.g. 0..1 stored fraction shown as 0..100%). Single source of truth
 * shared by `numericDialSpec`, `readFilterRowValue`, and `filterRowPatch`.
 */
const DISPLAY_SCALE: Partial<
  Record<CanvasFilterCategory, Partial<Record<FilterRowKey, number>>>
> = {
  sharpen: { strength: 100 },
  clarity: { strength: 100 },
  texture: { strength: 100 },
};

/** Display multiplier from stored domain units to dial units (1 when unscaled). */
export function filterDisplayScale(
  category: CanvasFilterCategory | string,
  key: FilterRowKey,
): number {
  return DISPLAY_SCALE[category as CanvasFilterCategory]?.[key] ?? 1;
}

/**
 * Project one numeric field's CORE domain directly into a resolved static
 * `ParamSliderRow` spec — no runtime `resolveParams(..., undefined)` pass.
 * Keeps `sliderMin === valueMin === domain.min * scale`,
 * `sliderMax === valueMax === domain.max * scale`, and
 * `defaultValue === domain.default * scale` guaranteed by construction.
 */
function numericDialSpec<C extends CanvasFilterCategory>(
  category: C,
  key: FilterRowKey & keyof (typeof FILTER_PARAM_DOMAINS)[C],
  opts: {
    label: string;
    ariaLabel: string;
    step: number;
    precision: number;
    unit: string;
  },
): ResolvedNumericParamSpec<FilterRowKey> {
  const domain = FILTER_PARAM_DOMAINS[category][key] as FilterParamDomain;
  const scale = filterDisplayScale(category, key);
  return {
    kind: 'numeric',
    key,
    label: opts.label,
    ariaLabel: opts.ariaLabel,
    disabled: false,
    sliderMin: domain.min * scale,
    sliderMax: domain.max * scale,
    sliderStep: opts.step,
    valueMin: domain.min * scale,
    valueMax: domain.max * scale,
    precision: opts.precision,
    unit: opts.unit,
    numericField: true,
    defaultValue: scale === 1 ? domain.default : Math.round(domain.default * scale),
  };
}

export type FilterPanelRowSpec =
  | ResolvedNumericParamSpec<FilterRowKey>
  | ResolvedSwitchParamSpec<FilterRowKey>;

/**
 * Resolved static dial/switch specs per whole-image filter category.
 * Row order places each category's birth dial first.
 */
export const FILTER_PANEL_PARAM_SPECS: Readonly<
  Record<CanvasFilterCategory, readonly FilterPanelRowSpec[]>
> = {
  blur: [
    numericDialSpec('blur', 'sigma', {
      label: 'Radius',
      ariaLabel: 'Blur Radius',
      step: 0.1,
      precision: 1,
      unit: 'σ',
    }),
  ],
  sharpen: [
    numericDialSpec('sharpen', 'strength', {
      label: 'Strength',
      ariaLabel: 'Sharpen Strength',
      step: 1,
      precision: 0,
      unit: '%',
    }),
  ],
  mosaic: [
    numericDialSpec('mosaic', 'blockSize', {
      label: 'Block Size',
      ariaLabel: 'Mosaic Block Size',
      step: 1,
      precision: 0,
      unit: 'px',
    }),
  ],
  noise: [
    numericDialSpec('noise', 'amount', {
      label: 'Amount',
      ariaLabel: 'Noise Amount',
      step: 1,
      precision: 0,
      unit: '%',
    }),
    {
      kind: 'switch',
      key: 'monochrome',
      label: 'Monochrome',
      ariaLabel: 'Monochrome Grain',
      disabled: false,
      defaultValue: NOISE_MONOCHROME_DEFAULT,
    },
    {
      kind: 'switch',
      key: 'distribution',
      label: 'Gaussian Grain',
      ariaLabel: 'Gaussian Grain Distribution',
      disabled: false,
      defaultValue: false,
    },
    numericDialSpec('noise', 'seed', {
      label: 'Seed',
      ariaLabel: 'Noise Seed',
      step: 1,
      precision: 0,
      unit: '',
    }),
  ],
  filmGrain: [
    numericDialSpec('filmGrain', 'amount', {
      label: 'Amount',
      ariaLabel: 'Film Grain Amount',
      step: 1,
      precision: 0,
      unit: '%',
    }),
    numericDialSpec('filmGrain', 'size', {
      label: 'Size',
      ariaLabel: 'Film Grain Size',
      step: 0.1,
      precision: 1,
      unit: 'px',
    }),
    numericDialSpec('filmGrain', 'roughness', {
      label: 'Roughness',
      ariaLabel: 'Film Grain Roughness',
      step: 1,
      precision: 0,
      unit: '%',
    }),
    numericDialSpec('filmGrain', 'seed', {
      label: 'Seed',
      ariaLabel: 'Film Grain Seed',
      step: 1,
      precision: 0,
      unit: '',
    }),
  ],
  vignette: [
    numericDialSpec('vignette', 'amount', {
      label: 'Amount',
      ariaLabel: 'Vignette Amount',
      step: 1,
      precision: 0,
      unit: '%',
    }),
    numericDialSpec('vignette', 'midpoint', {
      label: 'Midpoint',
      ariaLabel: 'Vignette Midpoint',
      step: 1,
      precision: 0,
      unit: '%',
    }),
    numericDialSpec('vignette', 'feather', {
      label: 'Feather',
      ariaLabel: 'Vignette Feather',
      step: 1,
      precision: 0,
      unit: '%',
    }),
    numericDialSpec('vignette', 'offsetX', {
      label: 'Offset X',
      ariaLabel: 'Vignette Offset X',
      step: 1,
      precision: 0,
      unit: '%',
    }),
    numericDialSpec('vignette', 'offsetY', {
      label: 'Offset Y',
      ariaLabel: 'Vignette Offset Y',
      step: 1,
      precision: 0,
      unit: '%',
    }),
    numericDialSpec('vignette', 'roundness', {
      label: 'Roundness',
      ariaLabel: 'Vignette Roundness',
      step: 1,
      precision: 0,
      unit: '%',
    }),
  ],
  motionBlur: [
    numericDialSpec('motionBlur', 'distance', {
      label: 'Distance',
      ariaLabel: 'Motion Blur Distance',
      step: 1,
      precision: 0,
      unit: 'px',
    }),
    numericDialSpec('motionBlur', 'angle', {
      label: 'Angle',
      ariaLabel: 'Motion Blur Angle',
      step: 1,
      precision: 0,
      unit: '°',
    }),
  ],
  clarity: [
    numericDialSpec('clarity', 'strength', {
      label: 'Strength',
      ariaLabel: 'Clarity Strength',
      step: 1,
      precision: 0,
      unit: '%',
    }),
  ],
  texture: [
    numericDialSpec('texture', 'strength', {
      label: 'Strength',
      ariaLabel: 'Texture Strength',
      step: 1,
      precision: 0,
      unit: '%',
    }),
  ],
  dehaze: [
    numericDialSpec('dehaze', 'amount', {
      label: 'Amount',
      ariaLabel: 'Dehaze Amount',
      step: 1,
      precision: 0,
      unit: '%',
    }),
  ],
};

/** Index one category's static numeric dial specs by row key for `ParamSliderRow`. */
export function resolveFilterPanelSpecs(
  category: CanvasFilterCategory,
): Readonly<Record<FilterRowKey, ResolvedNumericParamSpec<FilterRowKey>>> {
  return Object.fromEntries(
    FILTER_PANEL_PARAM_SPECS[category]
      .filter((s): s is ResolvedNumericParamSpec<FilterRowKey> => s.kind === 'numeric')
      .map((s) => [s.key, s]),
  ) as Readonly<Record<FilterRowKey, ResolvedNumericParamSpec<FilterRowKey>>>;
}

// ─── Display grouping (panel-owned) ──────────────────────────────────────────

export interface FilterGroupSpec {
  id: FilterGroupKey;
  label: string;
  categories: readonly CanvasFilterCategory[];
}

export const FILTER_GROUPS: readonly FilterGroupSpec[] = [
  { id: 'blur', label: 'Blur', categories: ['blur', 'motionBlur'] },
  { id: 'sharpen', label: 'Sharpen', categories: ['sharpen', 'texture', 'clarity'] },
  { id: 'noise', label: 'Noise', categories: ['noise', 'filmGrain'] },
  { id: 'pixelate', label: 'Pixelate', categories: ['mosaic'] },
  { id: 'lensCorrection', label: 'Lens Correction', categories: ['vignette', 'dehaze'] },
];

export function resolveVisibleGroup(group: FilterGroupKey): FilterGroupSpec {
  return FILTER_GROUPS.find((g) => g.id === group) ?? FILTER_GROUPS[0];
}

export function resolveFilterGroupForCategory(category: CanvasFilterCategory): FilterGroupKey {
  return (
    FILTER_GROUPS.find((g) => g.categories.includes(category))?.id ?? FILTER_GROUPS[0].id
  );
}

/**
 * Build a concise human-readable summary of a filter instance including its
 * key parameter values (e.g. `Gaussian Blur 4.0`).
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
    case 'filmGrain':
      if (typeof p.amount === 'number') {
        const size = typeof p.size === 'number' ? p.size.toFixed(1) : '?';
        body = `${label} ${Math.round(p.amount)}% ${size}px`;
      }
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

// ═════════════════════════════════════════════════════════════════════════════
// 2. Chain bindings & value conversion
// ═════════════════════════════════════════════════════════════════════════════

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

/** Resolve the explicitly targeted filter instance id for `layerId`, if any. */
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

/** Map each canvas filter category to its explicit edit target or editable hot tail. */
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
 * Presence-dot truth for header group buttons: only the chain's last entry
 * qualifies, when enabled, maskless, canvas-exposed, and off identity.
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
 * Read one dial's displayed value from a binding instance (applying
 * `filterDisplayScale`), falling back to `unbornValue ?? specDefault`.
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
  const scale = filterDisplayScale(category, key);
  return scale === 1 ? params[key] : Math.round(params[key] * scale);
}

/**
 * Convert one committed dial value into a clamped `LayerFilterParams` patch
 * using `FILTER_PARAM_DOMAINS` and `filterDisplayScale`.
 */
export function filterRowPatch(
  category: FilterCategory,
  key: FilterRowKey,
  value: number,
): Partial<LayerFilterParams> | null {
  const clamp = (v: number, lo: number, hi: number) =>
    Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo;
  const domains = FILTER_PARAM_DOMAINS[category] as Readonly<Record<string, FilterParamDomain>>;
  const domain = domains[key];
  if (!domain) return null;
  const scale = filterDisplayScale(category, key);
  if (scale !== 1) {
    return { [key]: clamp(value, domain.min * scale, domain.max * scale) / scale } as Partial<LayerFilterParams>;
  }
  const next = domain.integer && Number.isFinite(value) ? Math.round(value) : value;
  return { [key]: clamp(next, domain.min, domain.max) } as Partial<LayerFilterParams>;
}
