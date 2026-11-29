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

