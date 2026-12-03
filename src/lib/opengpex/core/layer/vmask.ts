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
 * Pure domain helpers for vector masks stored on `Layer.vectorMasks`.
 *
 * Owns vector-mask construction and inheritance sanitization when layers are
 * duplicated, pasted, or derived into new fragments without performing store
 * writes directly.
 *
 * @module core/layer/vmask
 */

import type { LocalShape, VectorMask } from '@opengpex/editor/core/types';

/** Options for vector-mask construction. */
export interface CreateVectorMaskOptions {
  /** Explicit deterministic mask identifier (e.g. `mask-hole-${layerId}`). */
  maskId?: string;
  /** Associated cut-fragment layer identifier for cut-link tracking. */
  assocLayerId?: string;
  /** Whether to invert mask coverage (default `false`). */
  inverted?: boolean;
  /** Feather radius in layer-local pixels (default `0`). */
  feather?: number;
}

function newInheritedVectorMaskId(): string {
  return `mask-inherited-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/**
 * Create a standardized vector mask record in layer-local coordinates.
 */
export function createVectorMask(
  shape: LocalShape,
  options?: CreateVectorMaskOptions,
): VectorMask {
  const mask: VectorMask = {
    id: options?.maskId || `mask-${shape.type}-${Date.now()}`,
    shape: { ...shape } as LocalShape,
    inverted: options?.inverted ?? false,
    feather: options?.feather ?? 0,
    enabled: true,
  };
  if (options?.assocLayerId) {
    mask.assocLayerId = options.assocLayerId;
  }
  return mask;
}

/**
 * Sanitize vector masks inherited by a duplicated, pasted, or derived layer:
 *
 * 1. Filters out reserved masks that must remain bound to the original layer.
 * 2. Strips `assocLayerId` so derived layers never claim cut-link ownership of
 *    fragments belonging to the source layer.
 * 3. Mints fresh unique `mask-inherited-...` identifiers to prevent cross-layer
 *    mask ID collisions.
 */
export function cleanInheritedVectorMasks(
  masks?: readonly VectorMask[],
): VectorMask[] {
  if (!masks || masks.length === 0) return [];

  const usedIds = new Set<string>(masks.map((m) => m.id));
  return masks
    .filter((m) => !m.reserved)
    .map((m) => {
      let cleanId = newInheritedVectorMaskId();
      while (usedIds.has(cleanId)) {
        cleanId = newInheritedVectorMaskId();
      }
      usedIds.add(cleanId);

      if ('assocLayerId' in m) {
        const { assocLayerId: _assocLayerId, ...cleanMask } = m;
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
