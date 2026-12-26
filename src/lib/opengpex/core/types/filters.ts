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
 * Pixel Filter Types: Declarative, serializable non-destructive pixel filter
 * chain definitions stored on `Layer.filters`.
 */

import type { LocalRect } from './primitives';
import type { GradientCoverage } from './models';

/**
 * Ordered list of supported pixel filter categories — THE single source of
 * truth for the category vocabulary. The `FilterCategory` union derives from
 * this array, so adding a category is a one-entry change here and every
 * exhaustive table, command surface, and UI listing follows.
 */
export const FILTER_CATEGORIES = [
  'blur',
  'sharpen',
  'mosaic',
  'noise',
  'vignette',
  'motionBlur',
  'clarity',
  'texture',
  'dehaze',
] as const;

/** Supported non-destructive pixel filter categories (derived). */
export type FilterCategory = (typeof FILTER_CATEGORIES)[number];

/** Gaussian blur filter parameters. */
export interface BlurFilterParams {
  /** Gaussian blur sigma in layer-logical pixels (range 1..20). */
  sigma: number;
}

/** Unsharp-mask sharpen filter parameters. */
export interface SharpenFilterParams {
  /** Sharpen strength multiplier (range 0..1). */
  strength: number;
}

/** Pixelation mosaic filter parameters. */
export interface MosaicFilterParams {
  /** Mosaic cell width/height in pixels (range 2..128). */
  blockSize: number;
}

/** Add Noise filter parameters (film-grain style uniform noise). */
export interface NoiseFilterParams {
  /** Noise amplitude in percent (range 0..100; 100 = full-scale deviation). */
  amount: number;
  /**
   * True = luminance noise (one gray value per texel, the film-grain look);
   * false = independent per-channel RGB noise (colour noise).
   */
  monochrome: boolean;
}

/** Vignette filter parameters (radial exposure falloff toward the corners). */
export interface VignetteFilterParams {
  /**
   * Peak strength in percent (range -100..100): negative darkens the rim,
   * positive brightens it.
   */
  amount: number;
  /** Normalized falloff start radius in percent (0..100; 100 = almost no effect). */
  midpoint: number;
  /** Edge transition softness in percent (0..100; 0 = hard rim, 100 = full spread). */
  feather: number;
}

/** Directional motion blur filter parameters (box average along an angle). */
export interface MotionBlurFilterParams {
  /** Blur direction in degrees (range 0..360; 0 = horizontal, screen coords). */
  angle: number;
  /** Blur radius in pixels (range 0..120; 0 = identity, kernel length = 2r+1). */
  distance: number;
}

/**
 * Clarity filter parameters — midtone local contrast (large-radius unsharp
 * masked into the midtones with highlight/shadow protection).
 */
export interface ClarityFilterParams {
  /** Clarity strength multiplier (range 0..1). */
  strength: number;
}

/**
 * Texture filter parameters — fine-scale local contrast (small-radius unsharp
 * over the whole tonal range).
 */
export interface TextureFilterParams {
  /** Texture strength multiplier (range 0..1). */
  strength: number;
}

/**
 * Dehaze filter parameters — uniform atmospheric-veil model. Positive amounts
 * remove an even gray veil (more contrast, more saturation, lower blacks);
 * negative amounts add one (haze/fog mood).
 */
export interface DehazeFilterParams {
  /**
   * Veil amount in percent (range -100..100; positive = dehaze, 0 = identity).
   */
  amount: number;
}

/** Mapping from each pixel filter category to its strongly typed parameter shape. */
export interface FilterParamsByCategory {
  blur: BlurFilterParams;
  sharpen: SharpenFilterParams;
  mosaic: MosaicFilterParams;
  noise: NoiseFilterParams;
  vignette: VignetteFilterParams;
  motionBlur: MotionBlurFilterParams;
  clarity: ClarityFilterParams;
  texture: TextureFilterParams;
  dehaze: DehazeFilterParams;
}

/** Union of all supported pixel filter parameter payloads. */
export type LayerFilterParams =
  | BlurFilterParams
  | SharpenFilterParams
  | MosaicFilterParams
  | NoiseFilterParams
  | VignetteFilterParams
  | MotionBlurFilterParams
  | ClarityFilterParams
  | TextureFilterParams
  | DehazeFilterParams;

/**
 * Spatial coverage mask for a single pixel filter instance.
 *
 * Two-state model: the instance having NO mask means the filter applies to
 * the whole layer; a PRESENT mask confines the filter to the mask bitmap's
 * painted coverage. Anchored in the owning layer's local coordinate space
 * via `bounds`; `assetId` references the persisted grayscale coverage
 * texture. A mask whose asset is still empty carries weight 0 everywhere,
 * so it naturally produces no filtered output — there is no separate
 * painted/unpainted flag.
 */
export interface FilterMask {
  /** Content-addressed persistent asset identifier for the mask bitmap. */
  assetId: string;
  /** Mask coverage rectangle in layer-local coordinates. */
  bounds: LocalRect;
}

/**
 * One non-destructive pixel filter instance in `Layer.filters`.
 *
 * Array order is the sequential evaluation order: each enabled filter reads the
 * output of the preceding filters and blends its filtered result through its
 * optional spatial `mask`.
 */
export interface LayerFilterInstance {
  /** Stable unique identifier for this filter instance. */
  id: string;
  /** Filter algorithm category determining how `params` are interpreted. */
  category: FilterCategory;
  /** Whether this filter participates in rendering while retaining its state. */
  enabled: boolean;
  /** Category-specific filter parameters. */
  params: LayerFilterParams;
  /** Optional coverage mask confining the filter to specific regions. */
  mask?: FilterMask;
  /**
   * Parametric gradient coverage term (layer-local px, `GradientCoverage`)
   * confining the filter along a linear/radial falloff — the same
   * coverage-semantic field the adjustment-mask entries carry (NOT a mask
   * family member; never clips alpha). MUTUALLY EXCLUSIVE with `mask` in the
   * translation: a gradient term wins over a painted mask on the same
   * instance (the translator emits one coverage/confinement per stage).
   */
  gradient?: GradientCoverage;
}
