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
 * Pure domain definitions and helpers for the non-destructive pixel filter
 * chain stored on `Layer.filters`.
 *
 * Organized into four sections:
 *   1. Per-filter definitions & registry (single source of truth)
 *   2. Core parameter & instance helpers
 *   3. Core chain queries & immutable mutations
 *   4. Cross-plugin domain helpers (UI / Retouch / Presets)
 *
 * Every mutation helper is pure and returns either a value or a `Partial<Layer>`
 * patch suitable for the standard layer update channel without performing any
 * store writes directly.
 *
 * @module core/layer/filters
 */

import {
  asLocalRect,
  type FilterCategory,
  type FilterMask,
  type FilterParamsByCategory,
  type Layer,
  type LayerFilterInstance,
  type LayerFilterParams,
  type LocalPolygon,
  type NoiseDistribution,
  type SpongeMode,
  type DodgeBurnRange,
} from '@opengpex/editor/core/types';
import { geometry } from '@opengpex/editor/core/geometry';

// ═════════════════════════════════════════════════════════════════════════════
// 1. Per-filter definitions & registry
// ═════════════════════════════════════════════════════════════════════════════

/**
 * Numeric parameter domain descriptor.
 * Exposed as a public contract so UI layers can project `min / max / default`
 * into slider specs without re-declaring bounds.
 */
export interface FilterParamDomain {
  /** Inclusive clamp lower bound. */
  readonly min: number;
  /** Inclusive clamp upper bound. */
  readonly max: number;
  /** Freshly-born value and invalid-input clamp fallback. */
  readonly default: number;
  /** When true, finite values round to the integer grid during normalization. */
  readonly integer?: boolean;
}

/** Spatial scaling rule for resolution-dependent numeric fields. */
export type FilterParamScale = 'float' | 'round';

export interface NumberParamDef extends FilterParamDomain {
  readonly kind: 'number';
  /** When set, `scaleFilterParams` multiplies this field by the layer scale. */
  readonly scale?: FilterParamScale;
}

export interface BooleanParamDef {
  readonly kind: 'boolean';
  readonly default: boolean;
}

export interface EnumParamDef<T extends string = string> {
  readonly kind: 'enum';
  readonly values: readonly T[];
  readonly default: T;
}

export type FilterParamDef = NumberParamDef | BooleanParamDef | EnumParamDef;

/** One self-contained pixel-filter domain definition. */
export interface FilterDefinition<C extends FilterCategory = FilterCategory> {
  readonly category: C;
  readonly label: string;
  readonly params: { readonly [K in keyof FilterParamsByCategory[C]]: FilterParamDef };
  /** Exact visual no-op predicate over normalized params (used by identity sweep). */
  readonly isIdentity: (params: FilterParamsByCategory[C]) => boolean;
}

// ─── Shared enum vocabularies ────────────────────────────────────────────────

export const NOISE_MONOCHROME_DEFAULT = true;
export const NOISE_DISTRIBUTION_DEFAULT: NoiseDistribution = 'uniform';

export const DODGE_BURN_RANGES: readonly DodgeBurnRange[] = ['shadows', 'midtones', 'highlights'];
export const DODGE_BURN_RANGE_DEFAULT: DodgeBurnRange = 'midtones';
export const DODGE_BURN_PROTECT_TONES_DEFAULT = true;

export const SPONGE_MODES: readonly SpongeMode[] = ['desaturate', 'saturate'];
export const SPONGE_MODE_DEFAULT: SpongeMode = 'desaturate';
export const SPONGE_VIBRANCE_DEFAULT = true;

// ─── Per-filter definitions (UI concerns stay in plugin layers) ──────────────

export const blurFilterDef = {
  category: 'blur',
  label: 'Gaussian Blur',
  params: {
    sigma: { kind: 'number', min: 0, max: 40, default: 4, scale: 'float' },
  },
  isIdentity: (p) => p.sigma === 0,
} satisfies FilterDefinition<'blur'>;

export const sharpenFilterDef = {
  category: 'sharpen',
  label: 'Sharpen',
  params: {
    strength: { kind: 'number', min: 0, max: 1, default: 0.6 },
  },
  isIdentity: (p) => p.strength === 0,
} satisfies FilterDefinition<'sharpen'>;

export const mosaicFilterDef = {
  category: 'mosaic',
  label: 'Mosaic',
  params: {
    blockSize: { kind: 'number', min: 2, max: 128, default: 16, scale: 'round' },
  },
  isIdentity: () => false,
} satisfies FilterDefinition<'mosaic'>;

export const noiseFilterDef = {
  category: 'noise',
  label: 'Add Noise',
  params: {
    amount: { kind: 'number', min: 0, max: 100, default: 20 },
    monochrome: { kind: 'boolean', default: NOISE_MONOCHROME_DEFAULT },
    distribution: {
      kind: 'enum',
      values: ['uniform', 'gaussian'] as const,
      default: NOISE_DISTRIBUTION_DEFAULT,
    },
    seed: { kind: 'number', min: 0, max: 999999, default: 0, integer: true },
  },
  isIdentity: (p) => p.amount === 0,
} satisfies FilterDefinition<'noise'>;

export const filmGrainFilterDef = {
  category: 'filmGrain',
  label: 'Film Grain',
  params: {
    amount: { kind: 'number', min: 0, max: 100, default: 30 },
    // Relative to the texture's short edge (scaled in MaskedFilterPass via
    // filmGrainCellPx), so omit `scale` here to avoid double-scaling on resize.
    size: { kind: 'number', min: 1, max: 3, default: 2 },
    roughness: { kind: 'number', min: 0, max: 100, default: 50 },
    seed: { kind: 'number', min: 0, max: 999999, default: 0, integer: true },
  },
  isIdentity: (p) => p.amount === 0,
} satisfies FilterDefinition<'filmGrain'>;

export const vignetteFilterDef = {
  category: 'vignette',
  label: 'Vignette',
  params: {
    amount: { kind: 'number', min: -100, max: 100, default: -30 },
    midpoint: { kind: 'number', min: 0, max: 100, default: 50 },
    feather: { kind: 'number', min: 0, max: 100, default: 50 },
    offsetX: { kind: 'number', min: -100, max: 100, default: 0 },
    offsetY: { kind: 'number', min: -100, max: 100, default: 0 },
    roundness: { kind: 'number', min: 0, max: 100, default: 0 },
  },
  isIdentity: (p) => p.amount === 0,
} satisfies FilterDefinition<'vignette'>;

export const motionBlurFilterDef = {
  category: 'motionBlur',
  label: 'Motion Blur',
  params: {
    angle: { kind: 'number', min: 0, max: 360, default: 0 },
    distance: { kind: 'number', min: 0, max: 120, default: 20, scale: 'round' },
  },
  isIdentity: (p) => p.distance === 0,
} satisfies FilterDefinition<'motionBlur'>;

export const clarityFilterDef = {
  category: 'clarity',
  label: 'Clarity',
  params: {
    strength: { kind: 'number', min: 0, max: 1, default: 0.5 },
  },
  isIdentity: (p) => p.strength === 0,
} satisfies FilterDefinition<'clarity'>;

export const textureFilterDef = {
  category: 'texture',
  label: 'Texture',
  params: {
    strength: { kind: 'number', min: 0, max: 1, default: 0.5 },
  },
  isIdentity: (p) => p.strength === 0,
} satisfies FilterDefinition<'texture'>;

export const dehazeFilterDef = {
  category: 'dehaze',
  label: 'Dehaze',
  params: {
    amount: { kind: 'number', min: -100, max: 100, default: 0 },
  },
  isIdentity: (p) => p.amount === 0,
} satisfies FilterDefinition<'dehaze'>;

export const dodgeFilterDef = {
  category: 'dodge',
  label: 'Dodge',
  params: {
    exposure: { kind: 'number', min: 0, max: 100, default: 25 },
    range: {
      kind: 'enum',
      values: DODGE_BURN_RANGES,
      default: DODGE_BURN_RANGE_DEFAULT,
    },
    protectTones: { kind: 'boolean', default: DODGE_BURN_PROTECT_TONES_DEFAULT },
  },
  isIdentity: (p) => p.exposure === 0,
} satisfies FilterDefinition<'dodge'>;

export const burnFilterDef = {
  category: 'burn',
  label: 'Burn',
  params: {
    exposure: { kind: 'number', min: 0, max: 100, default: 25 },
    range: {
      kind: 'enum',
      values: DODGE_BURN_RANGES,
      default: DODGE_BURN_RANGE_DEFAULT,
    },
    protectTones: { kind: 'boolean', default: DODGE_BURN_PROTECT_TONES_DEFAULT },
  },
  isIdentity: (p) => p.exposure === 0,
} satisfies FilterDefinition<'burn'>;

export const spongeFilterDef = {
  category: 'sponge',
  label: 'Sponge',
  params: {
    flow: { kind: 'number', min: 0, max: 100, default: 50 },
    mode: {
      kind: 'enum',
      values: SPONGE_MODES,
      default: SPONGE_MODE_DEFAULT,
    },
    vibrance: { kind: 'boolean', default: SPONGE_VIBRANCE_DEFAULT },
  },
  isIdentity: (p) => p.flow === 0,
} satisfies FilterDefinition<'sponge'>;

export const redEyeFilterDef = {
  category: 'redEye',
  label: 'Red Eye',
  params: {
    darken: { kind: 'number', min: 0, max: 100, default: 50 },
    sensitivity: { kind: 'number', min: 0, max: 100, default: 50 },
  },
  isIdentity: (p) => p.darken === 0,
} satisfies FilterDefinition<'redEye'>;

// ─── Registry & derived lookup tables ────────────────────────────────────────

/** Exhaustive per-category definition registry (compile-time checked). */
export const FILTER_DEFS = {
  blur: blurFilterDef,
  sharpen: sharpenFilterDef,
  mosaic: mosaicFilterDef,
  noise: noiseFilterDef,
  filmGrain: filmGrainFilterDef,
  vignette: vignetteFilterDef,
  motionBlur: motionBlurFilterDef,
  clarity: clarityFilterDef,
  texture: textureFilterDef,
  dehaze: dehazeFilterDef,
  dodge: dodgeFilterDef,
  burn: burnFilterDef,
  sponge: spongeFilterDef,
  redEye: redEyeFilterDef,
} as const satisfies { readonly [C in FilterCategory]: FilterDefinition<C> };

type NumericFieldsOf<T> = {
  readonly [K in keyof T as T[K] extends NumberParamDef ? K : never]: FilterParamDomain;
};

export type FilterParamDomainsMap = {
  readonly [C in FilterCategory]: NumericFieldsOf<(typeof FILTER_DEFS)[C]['params']>;
};

/** Numeric parameter domains per category -> field, derived from `FILTER_DEFS`. */
export const FILTER_PARAM_DOMAINS: FilterParamDomainsMap = Object.fromEntries(
  Object.entries(FILTER_DEFS).map(([category, def]) => [
    category,
    Object.fromEntries(
      Object.entries(def.params)
        .filter(([, p]) => (p as FilterParamDef).kind === 'number')
        .map(([field, p]) => {
          const num = p as NumberParamDef;
          return [
            field,
            {
              min: num.min,
              max: num.max,
              default: num.default,
              ...(num.integer ? { integer: true } : {}),
            } satisfies FilterParamDomain,
          ];
        }),
    ),
  ]),
) as unknown as FilterParamDomainsMap;

/** Display labels per pixel filter category, derived from `FILTER_DEFS`. */
export const FILTER_CATEGORY_LABELS: Readonly<Record<FilterCategory, string>> =
  Object.fromEntries(
    Object.entries(FILTER_DEFS).map(([category, def]) => [category, def.label]),
  ) as Readonly<Record<FilterCategory, string>>;

// ═════════════════════════════════════════════════════════════════════════════
// 2. Core parameter & instance helpers
// ═════════════════════════════════════════════════════════════════════════════

/** Normalize an unknown value into a valid `DodgeBurnRange`, falling back to midtones. */
export function normalizeTonalRange(value: unknown): DodgeBurnRange {
  if (value === 'shadows' || value === 'midtones' || value === 'highlights') {
    return value;
  }
  return DODGE_BURN_RANGE_DEFAULT;
}

/** Normalize an unknown value into a valid `SpongeMode`, falling back to desaturate. */
export function normalizeSpongeMode(value: unknown): SpongeMode {
  if (value === 'saturate' || value === 'desaturate') {
    return value;
  }
  return SPONGE_MODE_DEFAULT;
}

function clampFinite(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function cloneFilterMask(mask: FilterMask): FilterMask {
  return {
    assetId: mask.assetId,
    bounds: asLocalRect({
      x: mask.bounds.x,
      y: mask.bounds.y,
      w: mask.bounds.w,
      h: mask.bounds.h,
    }),
  };
}

/**
 * Single default-params factory, derived directly from `FILTER_DEFS`:
 * every numeric, boolean, and enum field projects its declared default.
 */
export function defaultFilterParamsFor<C extends FilterCategory>(category: C): FilterParamsByCategory[C] {
  const def = FILTER_DEFS[category];
  const out: Record<string, unknown> = {};
  for (const [field, paramDef] of Object.entries(def.params)) {
    out[field] = (paramDef as FilterParamDef).default;
  }
  return out as unknown as FilterParamsByCategory[C];
}

/**
 * Sanitize and clamp filter parameters for `category`, stripping any keys that
 * do not belong to the category's schema. Non-finite or invalid values fall
 * back to the field's declared default in `FILTER_DEFS`.
 */
export function normalizeFilterParams<C extends FilterCategory>(
  category: C,
  params?: Partial<LayerFilterParams> | null,
): FilterParamsByCategory[C];
export function normalizeFilterParams(
  category: FilterCategory,
  params?: Partial<LayerFilterParams> | null,
): LayerFilterParams {
  const raw = (params ?? {}) as Record<string, unknown>;
  const def = FILTER_DEFS[category] ?? FILTER_DEFS.mosaic;
  const out: Record<string, unknown> = {};
  for (const [field, paramDef] of Object.entries(def.params)) {
    const spec = paramDef as FilterParamDef;
    if (spec.kind === 'number') {
      const candidate =
        spec.integer && typeof raw[field] === 'number' ? Math.round(raw[field]) : raw[field];
      out[field] = clampFinite(candidate, spec.min, spec.max, spec.default);
    } else if (spec.kind === 'boolean') {
      out[field] = typeof raw[field] === 'boolean' ? raw[field] : spec.default;
    } else {
      out[field] =
        typeof raw[field] === 'string' && spec.values.includes(raw[field])
          ? raw[field]
          : spec.default;
    }
  }
  return out as unknown as LayerFilterParams;
}

/**
 * Scale resolution-dependent filter parameters (`scale: 'float' | 'round'` in
 * `FILTER_DEFS`) by a uniform spatial `scale` factor and clamp them back into
 * each field's valid range. Unitless fields pass through normalization intact.
 */
export function scaleFilterParams(
  category: FilterCategory,
  params: LayerFilterInstance['params'],
  scale: number,
): LayerFilterInstance['params'] {
  const def = FILTER_DEFS[category];
  if (!def) return normalizeFilterParams(category, params);
  const src = params as unknown as Record<string, unknown>;
  const scaled: Record<string, unknown> = { ...src };
  for (const [field, paramDef] of Object.entries(def.params)) {
    const spec = paramDef as FilterParamDef;
    if (spec.kind !== 'number' || !spec.scale) continue;
    const raw = src[field];
    if (typeof raw !== 'number') continue;
    scaled[field] = spec.scale === 'round' ? Math.round(raw * scale) : raw * scale;
  }
  return normalizeFilterParams(category, scaled as Partial<LayerFilterParams>);
}

/**
 * Whether `params` (schema-complete, as produced by `normalizeFilterParams`)
 * renders nothing for `category` — delegates to the filter's own `isIdentity`
 * predicate in `FILTER_DEFS`.
 */
export function isIdentityFilterParams(
  category: FilterCategory,
  params: LayerFilterInstance['params'],
): boolean {
  const def = FILTER_DEFS[category];
  if (!def) return false;
  return (def.isIdentity as (p: LayerFilterParams) => boolean)(params);
}

/**
 * Deep parameter equality for one filter category: both sides run through
 * `normalizeFilterParams` and compare field by field, so semantically equal
 * payloads match regardless of key order, missing keys, or clamping.
 */
export function filterParamsEqual(
  category: FilterCategory,
  a: Partial<LayerFilterParams> | null | undefined,
  b: Partial<LayerFilterParams> | null | undefined,
): boolean {
  const na = normalizeFilterParams(category, a) as unknown as Record<string, unknown>;
  const nb = normalizeFilterParams(category, b) as unknown as Record<string, unknown>;
  const keys = Object.keys(na);
  if (keys.length !== Object.keys(nb).length) return false;
  for (const key of keys) {
    if (na[key] !== nb[key]) return false;
  }
  return true;
}

/**
 * Generate a unique filter instance identifier using a base-36 timestamp prefix
 * plus random suffix to avoid collisions within the same millisecond.
 */
export function newFilterInstanceId(category?: FilterCategory): string {
  const prefix = category ? `filter-${category}` : 'filter';
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/** Create one detached filter instance with normalized parameters. */
export function createFilterInstance(
  category: FilterCategory,
  params?: Partial<LayerFilterParams>,
  opts?: {
    id?: string;
    enabled?: boolean;
    mask?: FilterMask;
    shape?: LocalPolygon;
    /** Marks the instance as written by a preset application (with its id). */
    origin?: 'preset';
    /** The applying preset's id — present only alongside `origin: 'preset'`. */
    fromPreset?: string;
  },
): LayerFilterInstance {
  const instance: LayerFilterInstance = {
    id: opts?.id ?? newFilterInstanceId(category),
    category,
    enabled: opts?.enabled ?? true,
    params: normalizeFilterParams(category, params),
  };
  if (opts?.mask) {
    instance.mask = cloneFilterMask(opts.mask);
  }
  if (opts?.shape) {
    instance.shape = opts.shape;
  }
  if (opts?.origin) {
    instance.origin = opts.origin;
  }
  if (opts?.fromPreset) {
    instance.fromPreset = opts.fromPreset;
  }
  return instance;
}

// ═════════════════════════════════════════════════════════════════════════════
// 3. Core chain queries & immutable mutations
// ═════════════════════════════════════════════════════════════════════════════

/** Return the layer's filter chain (empty array when absent). */
export function getFilterChain(layer: Pick<Layer, 'filters'>): readonly LayerFilterInstance[] {
  return layer.filters ?? [];
}

/** Find one filter instance by id, or undefined when absent. */
export function findFilterInstance(
  layer: Pick<Layer, 'filters'>,
  instanceId: string,
): LayerFilterInstance | undefined {
  return getFilterChain(layer).find((item) => item.id === instanceId);
}

/**
 * Return true iff the layer has at least one enabled filter instance —
 * whole-image (maskless) and localized (masked) alike. Disabled filters
 * never count.
 *
 * Whole-image maskless instances count as active filters because logical cuts
 * cannot represent spatial filters (blur, vignette, noise, etc.), so a clipped
 * layer with live filters must always bake physically.
 */
export function hasActivePixelFilters(layer: Pick<Layer, 'filters'>): boolean {
  return getFilterChain(layer).some((item) => item.enabled);
}

export interface EnsureFilterCategoryOptions {
  mode?: 'add' | 'remove';
  preferredInstanceId?: string;
  params?: Partial<LayerFilterParams>;
}

export interface EnsureFilterCategoryResult {
  instance: LayerFilterInstance | null;
  filters: LayerFilterInstance[];
  created: boolean;
}

export interface EnsureFilterCategoryAddResult {
  instance: LayerFilterInstance;
  filters: LayerFilterInstance[];
  created: boolean;
}

/**
 * Resolve the target filter instance for a painting (`'add'`) or mask-erasing
 * (`'remove'`) stroke on `layer`.
 */
export function ensureFilterCategoryInstance(
  layer: Pick<Layer, 'filters'>,
  category: FilterCategory,
  opts?: { mode?: 'add'; preferredInstanceId?: string; params?: Partial<LayerFilterParams> },
): EnsureFilterCategoryAddResult;
export function ensureFilterCategoryInstance(
  layer: Pick<Layer, 'filters'>,
  category: FilterCategory,
  opts: { mode: 'remove'; preferredInstanceId?: string; params?: Partial<LayerFilterParams> },
): EnsureFilterCategoryResult;
export function ensureFilterCategoryInstance(
  layer: Pick<Layer, 'filters'>,
  category: FilterCategory,
  opts?: EnsureFilterCategoryOptions,
): EnsureFilterCategoryResult;
export function ensureFilterCategoryInstance(
  layer: Pick<Layer, 'filters'>,
  category: FilterCategory,
  opts?: EnsureFilterCategoryOptions,
): EnsureFilterCategoryResult {
  const chain = getFilterChain(layer);
  const mode = opts?.mode ?? 'add';

  if (opts?.preferredInstanceId) {
    const preferred = chain.find(
      (item) => item.id === opts.preferredInstanceId && item.category === category,
    );
    if (preferred) {
      if (mode === 'remove' || preferred.enabled) {
        return { instance: preferred, filters: [...chain], created: false };
      }
    }
  }

  if (mode === 'remove') {
    for (let i = chain.length - 1; i >= 0; i--) {
      const candidate = chain[i];
      if (candidate.category === category && candidate.enabled && candidate.mask !== undefined) {
        return { instance: candidate, filters: [...chain], created: false };
      }
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      const candidate = chain[i];
      if (candidate.category === category && candidate.mask !== undefined) {
        return { instance: candidate, filters: [...chain], created: false };
      }
    }
    return { instance: null, filters: [...chain], created: false };
  }

  const tail = chain.length > 0 ? chain[chain.length - 1] : undefined;
  if (tail && tail.category === category && tail.enabled) {
    return { instance: tail, filters: [...chain], created: false };
  }

  const created = createFilterInstance(category, opts?.params, { enabled: true });
  return { instance: created, filters: [...chain, created], created: true };
}

/**
 * Update parameters on an existing filter instance by exact id. Returns `null`
 * when `instanceId` does not exist so stale edits never resurrect deleted
 * instances.
 */
export function updateFilterParams(
  layer: Pick<Layer, 'filters'>,
  instanceId: string,
  params: Partial<LayerFilterParams>,
): Partial<Layer> | null {
  const chain = getFilterChain(layer);
  const at = chain.findIndex((item) => item.id === instanceId);
  if (at < 0) return null;

  const existing = chain[at];
  const merged = normalizeFilterParams(existing.category, { ...existing.params, ...params });
  const next = [...chain];
  next[at] = { ...existing, params: merged };
  return { filters: next };
}

/**
 * Update parameters on a targeted instance or the tail-most matching category
 * instance (preferring enabled entries), appending a new enabled instance when
 * no instance of `category` exists yet.
 */
export function upsertFilterParams(
  layer: Pick<Layer, 'filters'>,
  category: FilterCategory,
  params: Partial<LayerFilterParams>,
  instanceId?: string,
): Partial<Layer> {
  if (instanceId) {
    const targeted = updateFilterParams(layer, instanceId, params);
    if (targeted) return targeted;
  }

  const chain = getFilterChain(layer);
  let targetIdx = -1;
  for (let i = chain.length - 1; i >= 0; i--) {
    if (chain[i].category === category && chain[i].enabled) {
      targetIdx = i;
      break;
    }
  }
  if (targetIdx < 0) {
    for (let i = chain.length - 1; i >= 0; i--) {
      if (chain[i].category === category) {
        targetIdx = i;
        break;
      }
    }
  }

  if (targetIdx >= 0) {
    const existing = chain[targetIdx];
    const merged = normalizeFilterParams(existing.category, { ...existing.params, ...params });
    const next = [...chain];
    next[targetIdx] = { ...existing, params: merged };
    return { filters: next };
  }

  const created = createFilterInstance(category, params, {
    id: instanceId,
    enabled: true,
  });
  return { filters: [...chain, created] };
}

/**
 * Replace the spatial mask of `instanceId`. When the instance does not exist
 * yet (e.g. first stroke committed from a volatile override), `fallbackMeta`
 * materializes and appends it in the same patch; without `fallbackMeta`,
 * missing ids return `null` so deleted instances are never resurrected.
 */
export function updateFilterMask(
  layer: Pick<Layer, 'filters'>,
  instanceId: string,
  mask: FilterMask,
  fallbackMeta?: {
    category: FilterCategory;
    params?: Partial<LayerFilterParams>;
    enabled?: boolean;
  },
): Partial<Layer> | null {
  const chain = getFilterChain(layer);
  const clonedMask = cloneFilterMask(mask);
  const at = chain.findIndex((item) => item.id === instanceId);
  if (at >= 0) {
    const next = [...chain];
    next[at] = { ...next[at], mask: clonedMask };
    return { filters: next };
  }

  if (!fallbackMeta) return null;

  const created = createFilterInstance(fallbackMeta.category, fallbackMeta.params, {
    id: instanceId,
    enabled: fallbackMeta.enabled ?? true,
    mask: clonedMask,
  });
  return { filters: [...chain, created] };
}

/**
 * Toggle one filter instance's enabled flag while preserving its parameters and
 * mask. Returns `null` when `instanceId` is absent or already has `enabled`.
 */
export function setFilterInstanceEnabled(
  layer: Pick<Layer, 'filters'>,
  instanceId: string,
  enabled: boolean,
): Partial<Layer> | null {
  const chain = getFilterChain(layer);
  const at = chain.findIndex((item) => item.id === instanceId);
  if (at < 0 || chain[at].enabled === enabled) return null;

  const next = [...chain];
  next[at] = { ...next[at], enabled };
  return { filters: next };
}

/**
 * Remove one filter instance by id. Removing the last instance clears
 * `Layer.filters` to `undefined`. Returns `null` for an unknown id.
 */
export function removeFilterInstance(
  layer: Pick<Layer, 'filters'>,
  instanceId: string,
): Partial<Layer> | null {
  const chain = getFilterChain(layer);
  const at = chain.findIndex((item) => item.id === instanceId);
  if (at < 0) return null;

  const next = chain.filter((item) => item.id !== instanceId);
  return { filters: next.length > 0 ? next : undefined };
}

/**
 * Remove every filter instance at once. Returns `null` when the chain is
 * already empty so callers can skip no-op undo entries.
 */
export function clearFilterInstances(
  layer: Pick<Layer, 'filters'>,
): Partial<Layer> | null {
  const chain = getFilterChain(layer);
  if (chain.length === 0) return null;
  return { filters: undefined };
}

/**
 * Append a brand-new maskless whole-image filter instance to the chain with
 * normalized parameters.
 */
export function appendFilterInstance(
  layer: Pick<Layer, 'filters'>,
  category: FilterCategory,
  opts?: { params?: Partial<LayerFilterParams>; enabled?: boolean; shape?: LocalPolygon },
): Partial<Layer> {
  const instance = createFilterInstance(category, opts?.params, {
    enabled: opts?.enabled ?? true,
    ...(opts?.shape ? { shape: opts.shape } : {}),
  });
  return { filters: [...getFilterChain(layer), instance] };
}

/**
 * Prune enabled instances parked on their exact identity point while keeping
 * disabled instances untouched. Returns `undefined` when the chain empties.
 */
export function pruneIdentityFilterInstances(
  chain: readonly LayerFilterInstance[],
): LayerFilterInstance[] | undefined {
  const pruned = chain.filter(
    (item) => item.enabled === false || !isIdentityFilterParams(item.category, item.params),
  );
  return pruned.length > 0 ? pruned : undefined;
}

/**
 * Deep-clone a layer's filter chain for duplicated or inherited layers: mints
 * fresh unique ids and clones mutable params, mask bounds, and provenance
 * while keeping each content-addressed `mask.assetId` shared.
 */
export function cleanInheritedFilters(
  filters?: readonly LayerFilterInstance[],
): LayerFilterInstance[] | undefined {
  if (!filters || filters.length === 0) return undefined;

  const usedIds = new Set<string>(filters.map((item) => item.id));
  return filters.map((item) => {
    let nextId = newFilterInstanceId(item.category);
    while (usedIds.has(nextId)) {
      nextId = newFilterInstanceId(item.category);
    }
    usedIds.add(nextId);

    const cloned: LayerFilterInstance = {
      id: nextId,
      category: item.category,
      enabled: item.enabled,
      params: normalizeFilterParams(item.category, item.params),
    };
    if (item.mask) {
      cloned.mask = cloneFilterMask(item.mask);
    }
    if (item.origin) {
      cloned.origin = item.origin;
    }
    if (item.fromPreset) {
      cloned.fromPreset = item.fromPreset;
    }
    return cloned;
  });
}

// ═════════════════════════════════════════════════════════════════════════════
// 4. Cross-plugin domain helpers (UI / Retouch / Presets)
// ═════════════════════════════════════════════════════════════════════════════

// ─── Preset provenance ───────────────────────────────────────────────────────

/**
 * Provenance of one chain instance (absent `origin` means user-written).
 * Preset applications own exactly the instances they wrote and are removed
 * wholesale on look swaps / resets, leaving user-added filters untouched.
 */
export function isPresetOwnedFilter(instance: LayerFilterInstance): boolean {
  return instance.origin === 'preset';
}

/**
 * Drop every preset-owned instance from the chain (look swaps and resets).
 * An emptied chain clears `Layer.filters` to `undefined`.
 */
export function dropPresetOwnedFilters(layer: Pick<Layer, 'filters'>): Partial<Layer> {
  const remaining = getFilterChain(layer).filter((item) => !isPresetOwnedFilter(item));
  return { filters: remaining.length ? remaining : undefined };
}

// ─── Panel & Retouch bindings ────────────────────────────────────────────────

/**
 * Resolve the category's last maskless (whole-image) instance — the filter
 * panel's whole-image binding. Painted applications (`mask !== undefined`)
 * are ignored so panel dials never retune stroked retouch edits.
 */
export function resolveCategoryMaskless(
  layer: Pick<Layer, 'filters'>,
  category: FilterCategory,
): LayerFilterInstance | undefined {
  let found: LayerFilterInstance | undefined;
  for (const item of getFilterChain(layer)) {
    if (item.category === category && item.mask === undefined) found = item;
  }
  return found;
}

const SHAPE_EPS = 1e-3;

/**
 * Resolve the editable hot-tail instance for a FiltersDrawer category.
 * Only the last chain entry qualifies, when enabled, maskless, matching
 * `category`, and matching `selectionShape` within `SHAPE_EPS`.
 */
export function resolveEditableTail(
  layer: Pick<Layer, 'filters'>,
  category: FilterCategory,
  selectionShape: LocalPolygon | undefined,
): LayerFilterInstance | undefined {
  const chain = getFilterChain(layer);
  if (chain.length === 0) return undefined;
  const tail = chain[chain.length - 1];
  if (!tail.enabled || tail.mask !== undefined || tail.category !== category) return undefined;
  const tailShape = tail.shape?.rings.length ? tail.shape : undefined;
  const selShape = selectionShape?.rings.length ? selectionShape : undefined;
  return geometry.polygon.isPolygonsIdentical([tailShape, selShape], SHAPE_EPS) ? tail : undefined;
}

/**
 * Resolve the category's most recent painted application instance
 * (`mask !== undefined`), optionally filtered by parameter equality for
 * retouch stroke merging. Disabled entries remain eligible.
 */
export function findLastPaintedApplication(
  layer: Pick<Layer, 'filters'>,
  category: FilterCategory,
  params?: Partial<LayerFilterParams>,
): LayerFilterInstance | undefined {
  const chain = getFilterChain(layer);
  for (let i = chain.length - 1; i >= 0; i--) {
    const item = chain[i];
    if (item.category !== category || item.mask === undefined) continue;
    if (params !== undefined && !filterParamsEqual(category, item.params, params)) continue;
    return item;
  }
  return undefined;
}

// ─── Display naming ──────────────────────────────────────────────────────────

/**
 * 1-based ordinal of one instance within its category, counting every instance
 * (enabled or disabled) in chain array order so all UI surfaces agree on naming.
 */
export function filterInstanceOrdinal(
  chain: readonly LayerFilterInstance[],
  instanceId: string,
): number {
  const instance = chain.find((item) => item.id === instanceId);
  if (!instance) return 1;
  return (
    chain
      .filter((item) => item.category === instance.category)
      .findIndex((item) => item.id === instanceId) + 1
  );
}

/** Display label for one filter instance given its within-category ordinal. */
export function filterInstanceLabel(
  instance: Pick<LayerFilterInstance, 'category'>,
  ordinal: number,
  categoryLabels: Readonly<Record<string, string>> = FILTER_CATEGORY_LABELS,
): string {
  const base = categoryLabels[instance.category] ?? instance.category;
  return ordinal <= 1 ? base : `${base} ${ordinal}`;
}
