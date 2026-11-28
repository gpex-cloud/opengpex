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

import type {
  BrushDefinition,
  BrushDynamics,
  LegacyBrushPresetShape,
} from '@opengpex/editor/core/types/brush';
import { DEFAULT_BRUSH_ID, BUILTIN_BRUSHES } from './builtins';
export { DEFAULT_BRUSH_ID };

/**
 * Pure helpers over the shared brush library. No state lives here — every
 * input is explicit so the whole module is golden-testable.
 */

/** Look up a brush definition across custom entries first, then built-ins. */
export function resolveBrush(
  brushId: string | undefined,
  custom: readonly BrushDefinition[],
): BrushDefinition | null {
  if (!brushId) return null;
  return custom.find((b) => b.id === brushId) ?? BUILTIN_BRUSHES.find((b) => b.id === brushId) ?? null;
}

/** Effective size/opacity/dynamics from a definition's defaults. */
export function effectiveParams(definition: BrushDefinition): {
  size: number;
  opacity: number;
  dynamics: BrushDynamics;
} {
  const d = definition.defaults;
  return { size: d.size ?? 12, opacity: d.opacity ?? 1, dynamics: d.dynamics };
}

/** Hardness / opacity / taper migrate from 0..100 slider values to 0..1 fractions. */
function fraction(value: number): number {
  return Math.min(Math.max(value / 100, 0), 1);
}

/**
 * Migrate one legacy CraftDrawer brush preset into a library definition:
 * custom, vector-engine, round analytic tip; taper falls back to the single
 * legacy slider for pre-split presets. Zero-loss: the original id is kept so
 * undo/history and any persisted references to the preset id survive.
 */
export function migrateLegacyPreset(legacy: LegacyBrushPresetShape): BrushDefinition {
  return {
    id: legacy.id,
    name: legacy.name,
    category: 'custom',
    builtin: false,
    engineMode: 'vector',
    tip: {
      kind: 'analytic',
      roundness: 1,
      angleDeg: 0,
      followDirection: false,
      hardness: fraction(legacy.hardness),
      antiAliased: legacy.antiAliased,
    },
    defaults: {
      size: legacy.size,
      opacity: fraction(legacy.opacity),
      dynamics: {
        stabilizer: legacy.stabilizer,
        taperStart: fraction(legacy.taperStart ?? legacy.taper),
        taperEnd: fraction(legacy.taperEnd ?? legacy.taper),
        pressureOpacity: legacy.pressureOpacity,
        velocity: legacy.velocity,
      },
    },
  };
}

/** Migrate a legacy preset list, preserving order and dropping malformed entries. */
export function migrateLegacyPresets(legacy: readonly LegacyBrushPresetShape[]): BrushDefinition[] {
  return legacy
    .filter((p) => typeof p?.id === 'string' && typeof p?.name === 'string' && typeof p?.size === 'number')
    .map(migrateLegacyPreset);
}
