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

/** Supported non-destructive pixel filter categories. */
export type FilterCategory = 'blur' | 'sharpen' | 'mosaic';

/** Ordered list of supported pixel filter categories. */
export const FILTER_CATEGORIES: readonly FilterCategory[] = [
  'blur',
  'sharpen',
  'mosaic',
];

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

/** Mapping from each pixel filter category to its strongly typed parameter shape. */
export interface FilterParamsByCategory {
  blur: BlurFilterParams;
  sharpen: SharpenFilterParams;
  mosaic: MosaicFilterParams;
}

/** Union of all supported pixel filter parameter payloads. */
export type LayerFilterParams =
  | BlurFilterParams
  | SharpenFilterParams
  | MosaicFilterParams;

/**
 * Spatial coverage mask for a single pixel filter instance.
 *
 * Anchored in the owning layer's local coordinate space via `bounds`.
 * `assetId` references the persisted grayscale coverage texture; `src` is the
 * transient object URL hydrated at load time and bleached during dehydration.
 * `painted` indicates whether at least one brush stroke has painted coverage
 * into the mask so consumers can skip unpopulated filters.
 */
export interface FilterMask {
  /** Content-addressed persistent asset identifier for the mask bitmap. */
  assetId: string;
  /** Hydrated object URL for the mask bitmap (bleached on dehydration). */
  src?: string;
  /** Mask coverage rectangle in layer-local coordinates. */
  bounds: LocalRect;
  /** True once at least one stroke has painted non-empty coverage into the mask. */
  painted: boolean;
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
  /** Optional painted coverage mask confining the filter to specific regions. */
  mask?: FilterMask;
}
