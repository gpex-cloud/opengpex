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
 * Pure domain helpers for the non-destructive pixel filter chain stored on
 * `Layer.filters`.
 *
 * Every mutation helper is pure and returns either a value or a `Partial<Layer>`
 * patch suitable for the standard layer update channel without performing any
 * store writes directly.
 *
 * @module core/layer/filters
 */

import {
  asLocalRect,
  type BlurFilterParams,
  type FilterMask,
  type FilterParamsByCategory,
  type Layer,
  type LayerFilterInstance,
  type LayerFilterParams,
  type MosaicFilterParams,
  type FilterCategory,
  type SharpenFilterParams,
} from '@opengpex/editor/core/types';

// ─── Vocabulary & parameter bounds ───────────────────────────────────────────

/** Display labels per pixel filter category. */
export const FILTER_CATEGORY_LABELS: Readonly<Record<FilterCategory, string>> = {
  blur: 'Blur',
  sharpen: 'Sharpen',
  mosaic: 'Mosaic',
};

/** Inclusive range and default value for Gaussian blur sigma (layer-logical px). */
export const BLUR_SIGMA_MIN = 1;
export const BLUR_SIGMA_MAX = 40;
export const BLUR_SIGMA_DEFAULT = 4;

/** Inclusive range and default value for sharpen strength multiplier (0..1). */
export const SHARPEN_STRENGTH_MIN = 0;
export const SHARPEN_STRENGTH_MAX = 1;
export const SHARPEN_STRENGTH_DEFAULT = 0.6;

/** Inclusive range and default value for mosaic block size (px). */
export const MOSAIC_BLOCK_SIZE_MIN = 2;
export const MOSAIC_BLOCK_SIZE_MAX = 128;
export const MOSAIC_BLOCK_SIZE_DEFAULT = 16;

function clampFinite(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function cloneFilterMask(mask: FilterMask): FilterMask {
  const cloned: FilterMask = {
    assetId: mask.assetId,
    bounds: asLocalRect({
      x: mask.bounds.x,
      y: mask.bounds.y,
      w: mask.bounds.w,
      h: mask.bounds.h,
    }),
    painted: mask.painted,
  };
  return cloned;
}

// ─── Defaults & parameter normalization ──────────────────────────────────────

/** Default parameters for a blur filter instance. */
export function defaultBlurFilterParams(): BlurFilterParams {
  return { sigma: BLUR_SIGMA_DEFAULT };
}

/** Default parameters for a sharpen filter instance. */
export function defaultSharpenFilterParams(): SharpenFilterParams {
  return { strength: SHARPEN_STRENGTH_DEFAULT };
}

/** Default parameters for a mosaic filter instance. */
export function defaultMosaicFilterParams(): MosaicFilterParams {
  return { blockSize: MOSAIC_BLOCK_SIZE_DEFAULT };
}

/** Default parameters for the requested pixel filter category. */
export function defaultFilterParamsFor<C extends FilterCategory>(
  category: C,
): FilterParamsByCategory[C];
export function defaultFilterParamsFor(category: FilterCategory): LayerFilterParams {
  if (category === 'blur') return defaultBlurFilterParams();
  if (category === 'sharpen') return defaultSharpenFilterParams();
  return defaultMosaicFilterParams();
}

/**
 * Sanitize and clamp filter parameters for `category`, stripping any keys that
 * do not belong to the category's schema. Non-finite or missing numbers fall
 * back to the category default.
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
  if (category === 'blur') {
    return {
      sigma: clampFinite(raw.sigma, BLUR_SIGMA_MIN, BLUR_SIGMA_MAX, BLUR_SIGMA_DEFAULT),
    };
  }
  if (category === 'sharpen') {
    return {
      strength: clampFinite(
        raw.strength,
        SHARPEN_STRENGTH_MIN,
        SHARPEN_STRENGTH_MAX,
        SHARPEN_STRENGTH_DEFAULT,
      ),
    };
  }
  return {
    blockSize: clampFinite(
      raw.blockSize,
      MOSAIC_BLOCK_SIZE_MIN,
      MOSAIC_BLOCK_SIZE_MAX,
      MOSAIC_BLOCK_SIZE_DEFAULT,
    ),
  };
}

/**
 * Scale resolution-dependent filter parameters by a uniform spatial `scale`
 * factor and clamp them back into the category's valid range.
 *
 * - Pixel-unit parameters (`blur.sigma` in layer-logical px, `mosaic.blockSize`
 *   rounded to integer px) scale proportionally with `scale`.
 * - Unitless parameters (such as `sharpen.strength`) are preserved as-is and
 *   passed through normalization.
 * - Non-positive scales drive pixel-unit parameters toward or below zero, where
 *   `normalizeFilterParams` clamps them safely to each category's minimum bound.
 */
export function scaleFilterParams(
  category: FilterCategory,
  params: LayerFilterInstance['params'],
  scale: number,
): LayerFilterInstance['params'] {
  if (category === 'blur') {
    const sigma = (params as BlurFilterParams).sigma;
    return normalizeFilterParams('blur', { sigma: sigma * scale });
  }
  if (category === 'mosaic') {
    const blockSize = (params as MosaicFilterParams).blockSize;
    return normalizeFilterParams('mosaic', { blockSize: Math.round(blockSize * scale) });
  }
  return normalizeFilterParams(category, params);
}

// ─── Identity & creation ─────────────────────────────────────────────────────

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
  opts?: { id?: string; enabled?: boolean; mask?: FilterMask },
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
  return instance;
}

// ─── Chain queries ───────────────────────────────────────────────────────────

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
 * Return true iff the layer has at least one enabled filter whose coverage mask
 * has been painted. Unpainted or disabled filters do not contribute pixels.
 */
export function hasActiveMaskedFilters(layer: Pick<Layer, 'filters'>): boolean {
  return getFilterChain(layer).some((item) => item.enabled && item.mask?.painted === true);
}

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

// ─── Target resolution & pure chain mutations ────────────────────────────────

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
 *
 * - Explicit targeting: when `preferredInstanceId` matches an instance of the
 *   requested `category`, `'remove'` always targets it, while `'add'` targets
 *   it only if enabled (a disabled instance is never silently re-enabled or
 *   painted into).
 * - Tail-reuse strategy for `'add'`: reuse the last chain entry when it shares
 *   `category` and is enabled; otherwise append a new enabled instance so
 *   interleaved categories preserve chronological evaluation order.
 * - Erase strategy for `'remove'`: never fabricate a new instance; choose the
 *   most recent painted instance of `category` (preferring enabled entries), or
 *   return `null` when none exists.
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
      if (candidate.category === category && candidate.enabled && candidate.mask?.painted === true) {
        return { instance: candidate, filters: [...chain], created: false };
      }
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      const candidate = chain[i];
      if (candidate.category === category && candidate.mask?.painted === true) {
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
 * Remove every filter instance at once. Like `removeFilterInstance`'s
 * last-removal case, the whole chain clears `Layer.filters` to `undefined`.
 * Returns `null` when the chain is already empty so callers can skip the
 * no-op instead of landing a dead entry in undo history.
 */
export function clearFilterInstances(
  layer: Pick<Layer, 'filters'>,
): Partial<Layer> | null {
  const chain = getFilterChain(layer);
  if (chain.length === 0) return null;
  return { filters: undefined };
}

/**
 * Deep-clone a layer's filter chain for duplicated or inherited layers: mints
 * fresh unique ids and clones mutable params and mask bounds while keeping each
 * content-addressed `mask.assetId` shared. Returns `undefined` for empty input.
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
    return cloned;
  });
}
