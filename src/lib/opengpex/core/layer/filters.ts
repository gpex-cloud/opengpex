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
  type BurnFilterParams,
  type ClarityFilterParams,
  type DehazeFilterParams,
  type DodgeFilterParams,
  type FilterMask,
  type FilterParamsByCategory,
  type Layer,
  type LayerFilterInstance,
  type LayerFilterParams,
  type MosaicFilterParams,
  type MotionBlurFilterParams,
  type NoiseDistribution,
  type NoiseFilterParams,
  type FilterCategory,
  type RedEyeFilterParams,
  type SharpenFilterParams,
  type SpongeFilterParams,
  type SpongeMode,
  type TextureFilterParams,
  type TonalRange,
  type LocalPolygon,
  type VignetteFilterParams,
} from '@opengpex/editor/core/types';
import { geometry } from '@opengpex/editor/core/geometry';

// ─── Vocabulary & parameter bounds ───────────────────────────────────────────

/** Display labels per pixel filter category. */
export const FILTER_CATEGORY_LABELS: Readonly<Record<FilterCategory, string>> = {
  blur: 'Gaussian Blur',
  sharpen: 'Sharpen',
  mosaic: 'Mosaic',
  noise: 'Add Noise',
  vignette: 'Vignette',
  motionBlur: 'Motion Blur',
  clarity: 'Clarity',
  texture: 'Texture',
  dehaze: 'Dehaze',
  dodge: 'Dodge',
  burn: 'Burn',
  sponge: 'Sponge',
  redEye: 'Red Eye',
};

/** Inclusive range and default value for Gaussian blur sigma (layer-logical px).
 * The floor is 0 = the EXACT identity (the gaussian kernel degenerates to a
 * single centre tap), so a blur dial drags back to a true no-op and the
 * identity sweep prunes the instance — the same drag-to-zero removal every
 * other filter category has. */
export const BLUR_SIGMA_MIN = 0;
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

/** Inclusive range and default value for Add Noise amplitude (percent). */
export const NOISE_AMOUNT_MIN = 0;
export const NOISE_AMOUNT_MAX = 100;
export const NOISE_AMOUNT_DEFAULT = 20;
/** Default noise colour mode: luminance grain (the film-look default). */
export const NOISE_MONOCHROME_DEFAULT = true;
/** Default grain distribution: flat uniform deviation (the classic film grain). */
export const NOISE_DISTRIBUTION_DEFAULT: NoiseDistribution = 'uniform';
/** Inclusive range and default value for the user grain seed (0 = AUTO —
 * the seed derives from the filter instance id). */
export const NOISE_SEED_MIN = 0;
export const NOISE_SEED_MAX = 999999;
export const NOISE_SEED_DEFAULT = 0;

/** Inclusive range and default value for vignette strength (percent, signed). */
export const VIGNETTE_AMOUNT_MIN = -100;
export const VIGNETTE_AMOUNT_MAX = 100;
export const VIGNETTE_AMOUNT_DEFAULT = -30;

/** Inclusive range and default value for the vignette falloff start (percent). */
export const VIGNETTE_MIDPOINT_MIN = 0;
export const VIGNETTE_MIDPOINT_MAX = 100;
export const VIGNETTE_MIDPOINT_DEFAULT = 50;

/** Inclusive range and default value for the vignette transition softness (percent). */
export const VIGNETTE_FEATHER_MIN = 0;
export const VIGNETTE_FEATHER_MAX = 100;
export const VIGNETTE_FEATHER_DEFAULT = 50;

/** Inclusive range and default value for the vignette centre offset
 * (percent of the canvas dimension; 0 = centred). */
export const VIGNETTE_OFFSET_MIN = -100;
export const VIGNETTE_OFFSET_MAX = 100;
export const VIGNETTE_OFFSET_DEFAULT = 0;

/** Inclusive range and default value for the falloff-shape roundness
 * (percent; 0 = frame-fitting ellipse, 100 = perfect circle). */
export const VIGNETTE_ROUNDNESS_MIN = 0;
export const VIGNETTE_ROUNDNESS_MAX = 100;
export const VIGNETTE_ROUNDNESS_DEFAULT = 0;

/** Inclusive range and default value for the motion blur direction (degrees). */
export const MOTION_BLUR_ANGLE_MIN = 0;
export const MOTION_BLUR_ANGLE_MAX = 360;
export const MOTION_BLUR_ANGLE_DEFAULT = 0;

/** Inclusive range and default value for the motion blur radius (px, capped at GAUSS_MAX_RADIUS). */
export const MOTION_BLUR_DISTANCE_MIN = 0;
export const MOTION_BLUR_DISTANCE_MAX = 120;
export const MOTION_BLUR_DISTANCE_DEFAULT = 20;

/** Inclusive range and default value for clarity strength multiplier (0..1). */
export const CLARITY_STRENGTH_MIN = 0;
export const CLARITY_STRENGTH_MAX = 1;
export const CLARITY_STRENGTH_DEFAULT = 0.5;

/** Inclusive range and default value for texture strength multiplier (0..1). */
export const TEXTURE_STRENGTH_MIN = 0;
export const TEXTURE_STRENGTH_MAX = 1;
export const TEXTURE_STRENGTH_DEFAULT = 0.5;

/** Inclusive range and default value for the dehaze veil amount (percent, signed). */
export const DEHAZE_AMOUNT_MIN = -100;
export const DEHAZE_AMOUNT_MAX = 100;
export const DEHAZE_AMOUNT_DEFAULT = 0;

/** Ordered tonal-range vocabulary for Dodge & Burn filters. */
export const TONAL_RANGES: readonly TonalRange[] = ['shadows', 'midtones', 'highlights'];

/** Inclusive range and default values for Dodge & Burn exposure and tonal band. */
export const DODGE_BURN_EXPOSURE_MIN = 0;
export const DODGE_BURN_EXPOSURE_MAX = 100;
export const DODGE_BURN_EXPOSURE_DEFAULT = 25;
export const DODGE_BURN_RANGE_DEFAULT: TonalRange = 'midtones';
export const DODGE_BURN_PROTECT_TONES_DEFAULT = true;

/** Normalize an unknown value into a valid `TonalRange`, falling back to midtones. */
export function normalizeTonalRange(value: unknown): TonalRange {
  if (value === 'shadows' || value === 'midtones' || value === 'highlights') {
    return value;
  }
  return DODGE_BURN_RANGE_DEFAULT;
}

/** Ordered sponge-mode vocabulary. */
export const SPONGE_MODES: readonly SpongeMode[] = ['desaturate', 'saturate'];

/** Inclusive ranges and defaults for Sponge saturation brush. */
export const SPONGE_FLOW_MIN = 0;
export const SPONGE_FLOW_MAX = 100;
export const SPONGE_FLOW_DEFAULT = 50;
export const SPONGE_MODE_DEFAULT: SpongeMode = 'desaturate';
export const SPONGE_VIBRANCE_DEFAULT = true;

/** Normalize an unknown value into a valid `SpongeMode`, falling back to desaturate. */
export function normalizeSpongeMode(value: unknown): SpongeMode {
  if (value === 'saturate' || value === 'desaturate') {
    return value;
  }
  return SPONGE_MODE_DEFAULT;
}

/** Inclusive ranges and defaults for Red-Eye removal brush. */
export const RED_EYE_DARKEN_MIN = 0;
export const RED_EYE_DARKEN_MAX = 100;
export const RED_EYE_DARKEN_DEFAULT = 50;
export const RED_EYE_SENSITIVITY_MIN = 0;
export const RED_EYE_SENSITIVITY_MAX = 100;
export const RED_EYE_SENSITIVITY_DEFAULT = 50;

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

/** Default parameters for an Add Noise filter instance. */
export function defaultNoiseFilterParams(): NoiseFilterParams {
  return {
    amount: NOISE_AMOUNT_DEFAULT,
    monochrome: NOISE_MONOCHROME_DEFAULT,
    distribution: NOISE_DISTRIBUTION_DEFAULT,
    seed: NOISE_SEED_DEFAULT,
  };
}

/** Default parameters for a vignette filter instance. */
export function defaultVignetteFilterParams(): VignetteFilterParams {
  return {
    amount: VIGNETTE_AMOUNT_DEFAULT,
    midpoint: VIGNETTE_MIDPOINT_DEFAULT,
    feather: VIGNETTE_FEATHER_DEFAULT,
    offsetX: VIGNETTE_OFFSET_DEFAULT,
    offsetY: VIGNETTE_OFFSET_DEFAULT,
    roundness: VIGNETTE_ROUNDNESS_DEFAULT,
  };
}

/** Default parameters for a motion blur filter instance. */
export function defaultMotionBlurFilterParams(): MotionBlurFilterParams {
  return {
    angle: MOTION_BLUR_ANGLE_DEFAULT,
    distance: MOTION_BLUR_DISTANCE_DEFAULT,
  };
}

/** Default parameters for a clarity filter instance. */
export function defaultClarityFilterParams(): ClarityFilterParams {
  return { strength: CLARITY_STRENGTH_DEFAULT };
}

/** Default parameters for a texture filter instance. */
export function defaultTextureFilterParams(): TextureFilterParams {
  return { strength: TEXTURE_STRENGTH_DEFAULT };
}

/** Default parameters for a dehaze filter instance (the exact identity amount). */
export function defaultDehazeFilterParams(): DehazeFilterParams {
  return { amount: DEHAZE_AMOUNT_DEFAULT };
}

/** Default parameters for a dodge filter instance. */
export function defaultDodgeFilterParams(): DodgeFilterParams {
  return {
    exposure: DODGE_BURN_EXPOSURE_DEFAULT,
    range: DODGE_BURN_RANGE_DEFAULT,
    protectTones: DODGE_BURN_PROTECT_TONES_DEFAULT,
  };
}

/** Default parameters for a burn filter instance. */
export function defaultBurnFilterParams(): BurnFilterParams {
  return {
    exposure: DODGE_BURN_EXPOSURE_DEFAULT,
    range: DODGE_BURN_RANGE_DEFAULT,
    protectTones: DODGE_BURN_PROTECT_TONES_DEFAULT,
  };
}

/** Default parameters for a sponge filter instance. */
export function defaultSpongeFilterParams(): SpongeFilterParams {
  return {
    flow: SPONGE_FLOW_DEFAULT,
    mode: SPONGE_MODE_DEFAULT,
    vibrance: SPONGE_VIBRANCE_DEFAULT,
  };
}

/** Default parameters for a red-eye removal filter instance. */
export function defaultRedEyeFilterParams(): RedEyeFilterParams {
  return {
    darken: RED_EYE_DARKEN_DEFAULT,
    sensitivity: RED_EYE_SENSITIVITY_DEFAULT,
  };
}

/** Default parameters for the requested pixel filter category. */
export function defaultFilterParamsFor<C extends FilterCategory>(
  category: C,
): FilterParamsByCategory[C];
export function defaultFilterParamsFor(category: FilterCategory): LayerFilterParams {
  if (category === 'blur') return defaultBlurFilterParams();
  if (category === 'sharpen') return defaultSharpenFilterParams();
  if (category === 'noise') return defaultNoiseFilterParams();
  if (category === 'vignette') return defaultVignetteFilterParams();
  if (category === 'motionBlur') return defaultMotionBlurFilterParams();
  if (category === 'clarity') return defaultClarityFilterParams();
  if (category === 'texture') return defaultTextureFilterParams();
  if (category === 'dehaze') return defaultDehazeFilterParams();
  if (category === 'dodge') return defaultDodgeFilterParams();
  if (category === 'burn') return defaultBurnFilterParams();
  if (category === 'sponge') return defaultSpongeFilterParams();
  if (category === 'redEye') return defaultRedEyeFilterParams();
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
  if (category === 'noise') {
    return {
      amount: clampFinite(raw.amount, NOISE_AMOUNT_MIN, NOISE_AMOUNT_MAX, NOISE_AMOUNT_DEFAULT),
      // A boolean (not a clamped number): anything else falls back to the
      // default luminance-grain mode.
      monochrome: typeof raw.monochrome === 'boolean' ? raw.monochrome : NOISE_MONOCHROME_DEFAULT,
      // Whitelist: anything but the literal falls back to the flat uniform
      // grain (the classic film look and the storage default).
      distribution:
        raw.distribution === 'gaussian' || raw.distribution === 'uniform'
          ? raw.distribution
          : NOISE_DISTRIBUTION_DEFAULT,
      // Integer seed (0 = AUTO — instance-derived). Anything non-finite
      // falls back to AUTO; finite values round to the integer grid.
      seed: clampFinite(
        Math.round(typeof raw.seed === 'number' ? raw.seed : NOISE_SEED_DEFAULT),
        NOISE_SEED_MIN,
        NOISE_SEED_MAX,
        NOISE_SEED_DEFAULT,
      ),
    };
  }
  if (category === 'vignette') {
    return {
      amount: clampFinite(
        raw.amount,
        VIGNETTE_AMOUNT_MIN,
        VIGNETTE_AMOUNT_MAX,
        VIGNETTE_AMOUNT_DEFAULT,
      ),
      midpoint: clampFinite(
        raw.midpoint,
        VIGNETTE_MIDPOINT_MIN,
        VIGNETTE_MIDPOINT_MAX,
        VIGNETTE_MIDPOINT_DEFAULT,
      ),
      offsetX: clampFinite(
        raw.offsetX,
        VIGNETTE_OFFSET_MIN,
        VIGNETTE_OFFSET_MAX,
        VIGNETTE_OFFSET_DEFAULT,
      ),
      offsetY: clampFinite(
        raw.offsetY,
        VIGNETTE_OFFSET_MIN,
        VIGNETTE_OFFSET_MAX,
        VIGNETTE_OFFSET_DEFAULT,
      ),
      roundness: clampFinite(
        raw.roundness,
        VIGNETTE_ROUNDNESS_MIN,
        VIGNETTE_ROUNDNESS_MAX,
        VIGNETTE_ROUNDNESS_DEFAULT,
      ),
      feather: clampFinite(
        raw.feather,
        VIGNETTE_FEATHER_MIN,
        VIGNETTE_FEATHER_MAX,
        VIGNETTE_FEATHER_DEFAULT,
      ),
    };
  }
  if (category === 'motionBlur') {
    return {
      angle: clampFinite(
        raw.angle,
        MOTION_BLUR_ANGLE_MIN,
        MOTION_BLUR_ANGLE_MAX,
        MOTION_BLUR_ANGLE_DEFAULT,
      ),
      distance: clampFinite(
        raw.distance,
        MOTION_BLUR_DISTANCE_MIN,
        MOTION_BLUR_DISTANCE_MAX,
        MOTION_BLUR_DISTANCE_DEFAULT,
      ),
    };
  }
  if (category === 'clarity') {
    return {
      strength: clampFinite(
        raw.strength,
        CLARITY_STRENGTH_MIN,
        CLARITY_STRENGTH_MAX,
        CLARITY_STRENGTH_DEFAULT,
      ),
    };
  }
  if (category === 'texture') {
    return {
      strength: clampFinite(
        raw.strength,
        TEXTURE_STRENGTH_MIN,
        TEXTURE_STRENGTH_MAX,
        TEXTURE_STRENGTH_DEFAULT,
      ),
    };
  }
  if (category === 'dehaze') {
    return {
      amount: clampFinite(
        raw.amount,
        DEHAZE_AMOUNT_MIN,
        DEHAZE_AMOUNT_MAX,
        DEHAZE_AMOUNT_DEFAULT,
      ),
    };
  }
  if (category === 'dodge' || category === 'burn') {
    return {
      exposure: clampFinite(
        raw.exposure,
        DODGE_BURN_EXPOSURE_MIN,
        DODGE_BURN_EXPOSURE_MAX,
        DODGE_BURN_EXPOSURE_DEFAULT,
      ),
      range: normalizeTonalRange(raw.range),
      protectTones:
        typeof raw.protectTones === 'boolean'
          ? raw.protectTones
          : DODGE_BURN_PROTECT_TONES_DEFAULT,
    };
  }
  if (category === 'sponge') {
    return {
      flow: clampFinite(
        raw.flow,
        SPONGE_FLOW_MIN,
        SPONGE_FLOW_MAX,
        SPONGE_FLOW_DEFAULT,
      ),
      mode: normalizeSpongeMode(raw.mode),
      vibrance: typeof raw.vibrance === 'boolean' ? raw.vibrance : SPONGE_VIBRANCE_DEFAULT,
    };
  }
  if (category === 'redEye') {
    return {
      darken: clampFinite(
        raw.darken,
        RED_EYE_DARKEN_MIN,
        RED_EYE_DARKEN_MAX,
        RED_EYE_DARKEN_DEFAULT,
      ),
      sensitivity: clampFinite(
        raw.sensitivity,
        RED_EYE_SENSITIVITY_MIN,
        RED_EYE_SENSITIVITY_MAX,
        RED_EYE_SENSITIVITY_DEFAULT,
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
 *   and `motionBlur.distance` rounded to integer px) scale proportionally
 *   with `scale`.
 * - Unitless parameters (such as `sharpen.strength`, `noise.*`, `vignette.*`,
 *   `clarity.strength`, `texture.strength`, `dehaze.amount`)
 *   are preserved as-is and passed through normalization.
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
  if (category === 'motionBlur') {
    const raw = params as MotionBlurFilterParams;
    // Scale the pixel-unit distance while preserving the sibling angle param.
    return normalizeFilterParams('motionBlur', {
      ...raw,
      distance: Math.round(raw.distance * scale),
    });
  }
  return normalizeFilterParams(category, params);
}

// ─── Identity & creation ─────────────────────────────────────────────────────

/**
 * Whether `params` (schema-complete, as produced by `normalizeFilterParams`)
 * renders NOTHING for `category` — the filter's exact identity point. Mirrors
 * the basic panel's identity-sweep ruling (2026-12-06): an enabled instance
 * parked on its identity point is pure chain noise, so the `updateParams`
 * write policy prunes it, while blur (σ >= 1) and mosaic (blockSize >= 2)
 * have no identity point in their clamped ranges at all.
 *
 * Per category (each pinned by the compose golden tests as an EXACT identity):
 * - sharpen: `strength === 0` makes the unsharp mask gain exactly 0 — the
 *   route degenerates to blur-of-nothing added back (pinned by the compose
 *   golden "strength 0 is an exact identity").
 * - noise: `amount === 0` short-circuits to the base before the encode step.
 * - vignette: `amount === 0` makes the radial gain multiplier exactly 1 (the
 *   midpoint/feather geometry never engages — the weight multiplies amount).
 * - motionBlur: `distance === 0` is the sub-0.5-radius kernel identity.
 * - clarity / texture: `strength === 0` scales the unsharp detail signal to
 *   zero (the compose golden pins both as exact identities, mirroring
 *   sharpen).
 * - dehaze: `amount === 0` makes the veil depth exactly 0 — the veil function
 *   degenerates to the identity before the encode/decode round trip.
 */
export function isIdentityFilterParams(
  category: FilterCategory,
  params: LayerFilterInstance['params'],
): boolean {
  if (category === 'blur') return (params as BlurFilterParams).sigma === 0;
  if (category === 'sharpen') return (params as SharpenFilterParams).strength === 0;
  if (category === 'noise') return (params as NoiseFilterParams).amount === 0;
  if (category === 'vignette') return (params as VignetteFilterParams).amount === 0;
  if (category === 'motionBlur') return (params as MotionBlurFilterParams).distance === 0;
  if (category === 'clarity') return (params as ClarityFilterParams).strength === 0;
  if (category === 'texture') return (params as TextureFilterParams).strength === 0;
  if (category === 'dehaze') return (params as DehazeFilterParams).amount === 0;
  if (category === 'dodge') return (params as DodgeFilterParams).exposure === 0;
  if (category === 'burn') return (params as BurnFilterParams).exposure === 0;
  if (category === 'sponge') return (params as SpongeFilterParams).flow === 0;
  if (category === 'redEye') return (params as RedEyeFilterParams).darken === 0;
  return false;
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
  opts?: { id?: string; enabled?: boolean; mask?: FilterMask; shape?: LocalPolygon },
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
 * Return true iff the layer has at least one enabled filter instance —
 * whole-image (maskless) and localized (masked) alike. Disabled filters
 * never count.
 *
 * ── 2026-12-22 adjudication (recorded against a possible future reversal) ──
 * The pre-B2 form was `enabled && mask !== undefined` (named
 * `hasActiveMaskedFilters`): maskless whole-image instances did not count,
 * so clipping such a layer produced a LOGICAL cut built from unfiltered
 * source pixels — the applied filter silently vanished from the product.
 * The B2 ruling makes a maskless instance a first-class ACTIVE filter, and
 * a logical recut cannot represent ANY spatial filter (blur, vignette, and
 * noise are equally inexpressible in hard crop geometry), so maskless now
 * counts and the predicate was renamed accordingly. Cost: a clipped layer
 * with live filters always bakes PHYSICAL (correctness over speed).
 * Reversing this ruling would mean restoring the mask condition and the old
 * name — and re-accepting silent filter loss on logical cuts.
 */
export function hasActivePixelFilters(layer: Pick<Layer, 'filters'>): boolean {
  return getFilterChain(layer).some((item) => item.enabled);
}

/**
 * The category's MASKLESS (whole-image) instance under the B2 semantics:
 * `mask === undefined` means "no mask — the filter applies to the entire
 * layer". This is the FILTER PANEL's own binding (one per category at most,
 * born only by the panel), so the panel's dials never read or retune a
 * stroked local application. Only a truly maskless entry qualifies — any
 * instance carrying a mask (even one whose asset is still empty) is a
 * localized application and does not. When data ever carries more than one
 * maskless instance per category, the LAST one in chain order wins, keeping
 * the resolution deterministic.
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
 * Only the last entry in `layer.filters` qualifies, and only when it is
 * enabled, carries no painted mask, matches `category`, and matches the
 * current `selectionShape` within `SHAPE_EPS` (`undefined` matches an
 * un-scoped whole-canvas tail; non-empty polygons compare via
 * `geometry.polygon.isPolygonsIdentical`).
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
 * The category's most recent PAINTED APPLICATION instance — an entry carrying
 * a localized coverage mask (`mask !== undefined`; an empty-asset mask still
 * counts as an application since weight 0 produces no output). This is the
 * RETOUCH side's binding: the erase path targets the newest application
 * instance and the retouch dial binds it for live tuning; with the optional
 * `params` qualifier the paint-stroke commit resolves its merge target — the
 * most recent application instance whose normalized parameters equal the
 * stroke's (see {@link filterParamsEqual}), walking BACK past non-matching
 * applications so interleaved different-parameter applications never block
 * a legitimate merge. Maskless whole-image instances (the filter panel's
 * own bindings) are never applications and never resolve here. The
 * `enabled` flag deliberately does NOT gate the match — a disabled instance
 * is explicit user state, and merging coverage into it preserves that state
 * instead of silently stacking a duplicate application.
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

/**
 * Deep parameter equality for one filter category: both sides run through
 * `normalizeFilterParams` (clamped, schema-exact, defaults for missing keys,
 * foreign keys stripped) and then compare field by field, so semantically
 * equal payloads compare equal regardless of key order, missing keys, or
 * out-of-range spellings of the same clamped value. The retouch stroke-commit
 * merge decision uses this to choose "same application — extend its scope"
 * versus "different application — append a new instance".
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
 * NOTE (the stacked-application ruling): the retouch paint stroke no longer
 * routes through the `'add'` tail-reuse strategy — its commit merges into
 * {@link findLastPaintedApplication} or appends a fresh localized application
 * (see `MaskedFilterSession`'s factory). This function's `'add'` arm survives
 * for the `adv.layer.filter.setMask` command's instanceless payload path; the
 * `'remove'` erase strategy is unchanged and still authoritative.
 *
 * - Explicit targeting: when `preferredInstanceId` matches an instance of the
 *   requested `category`, `'remove'` always targets it, while `'add'` targets
 *   it only if enabled (a disabled instance is never silently re-enabled or
 *   painted into).
 * - Tail-reuse strategy for `'add'`: reuse the last chain entry when it shares
 *   `category` and is enabled; otherwise append a new enabled instance so
 *   interleaved categories preserve chronological evaluation order.
 * - Erase strategy for `'remove'`: never fabricate a new instance; choose the
 *   most recent localized application of `category` (preferring enabled
 *   entries), or return `null` when none exists.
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
 * Append a brand-new filter instance to the chain — the maskless whole-image
 * birth (B2): the instance carries NO mask (`mask === undefined`), so it
 * applies to the entire layer until a brush stroke materializes one. Always
 * creates (never reuses a tail — the panel binds tail instances itself and
 * only calls this when a category has no editable instance), with parameters
 * normalized from the payload or the category defaults.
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
 * The identity sweep over a chain (the write policy of the filter panel's
 * `updateParams`, mirroring the basic panel's 2026-12-06 ruling): EVERY
 * ENABLED instance parked on its exact identity point
 * ({@link isIdentityFilterParams}) is pruned, while DISABLED instances are
 * kept unconditionally — disabling is an explicit user decision, so a
 * disabled entry is user state too (the translator already skips it, so
 * keeping one is a pure visual no-op). An emptied chain returns `undefined`
 * so `Layer.filters` clears instead of carrying an empty array.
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
