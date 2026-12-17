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
 * Filter-mask paint session barrel: brush painting of the non-destructive
 * pixel filter coverage mask (`Layer.filters[].mask`) for the blur /
 * sharpen / mosaic retouch modes.
 */

export {
  MaskedFilterSession,
  createMaskedFilterSession,
  createCanvasMaskSurface,
  type MaskedFilterSessionConfig,
  type MaskedFilterSurface,
  type CoverageRasterizer,
} from './session';
export { resolveMaskedFilterTarget, type MaskedFilterTarget } from './target';
export {
  buildStampWeights,
  buildMosaicStampWeights,
  compositeStampLocalMax,
  compositeStampErase,
  growMaskPixels,
  transformRingsToMaskSpace,
  pointInRings,
  unionLogicalRect,
  type StampWeights,
  type DirtyRect,
} from './algebra';
