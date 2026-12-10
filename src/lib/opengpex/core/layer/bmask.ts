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
 * Pure domain helpers for bitmap masks stored on `Layer.bitmapMasks`.
 *
 * Owns bitmap-mask construction and inheritance sanitization when layers are
 * duplicated, pasted, or derived without performing store writes directly.
 *
 * @module core/layer/bmask
 */

import type { BitmapMask, LocalRect } from '@opengpex/editor/core/types';

function newInheritedBitmapMaskId(): string {
  return `bmask-inherited-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/**
 * Create a standardized bitmap mask record in layer-local coordinates.
 *
 * The record carries only the content-addressed `assetId` — display URLs are
 * never stored (they die across reloads) and are minted lazily via
 * `assets.getObjectURL(assetId)` at read time.
 *
 * - `hard`: thresholds the sampled mask alpha at 0.5 in the GPU sampler
 *   (binary edge for pencil eraser); omitted means soft alpha sampling.
 * - `inverted`: selects the bitmap mask family — `false`/omitted for the erase
 *   family (alpha contributes to combine product), `true` for the restore
 *   family (`1 - alpha` contributes to combine max).
 */
export function createBitmapMask(
  assetId: string,
  bounds: LocalRect,
  hard?: boolean,
  inverted?: boolean,
): BitmapMask {
  return {
    id: `bmask-${Date.now()}`,
    assetId,
    bounds,
    inverted: inverted === true,
    enabled: true,
    feather: 0,
    ...(hard ? { hard: true } : {}),
  };
}

/**
 * Sanitize bitmap masks inherited by a duplicated, pasted, or derived layer:
 *
 * 1. Filters out any mask carrying a truthy `reserved` flag.
 * 2. Strips `assocLayerId` if present on the runtime mask object.
 * 3. Mints fresh unique `bmask-inherited-...` identifiers while preserving
 *    shared content-addressed `assetId`, `bounds`, and mask flags.
 */
export function cleanInheritedBitmapMasks(
  masks?: readonly BitmapMask[],
): BitmapMask[] {
  if (!masks || masks.length === 0) return [];

  const usedIds = new Set<string>(masks.map((m) => m.id));
  return masks
    .filter((m) => !('reserved' in m && Boolean((m as BitmapMask & { reserved?: unknown }).reserved)))
    .map((m) => {
      let cleanId = newInheritedBitmapMaskId();
      while (usedIds.has(cleanId)) {
        cleanId = newInheritedBitmapMaskId();
      }
      usedIds.add(cleanId);

      const record = m as BitmapMask & { assocLayerId?: unknown };
      if ('assocLayerId' in record) {
        const { assocLayerId: _assocLayerId, ...cleanMask } = record;
        return {
          ...cleanMask,
          id: cleanId,
        };
      }

      return {
        ...m,
        id: cleanId,
      };
    });
}
