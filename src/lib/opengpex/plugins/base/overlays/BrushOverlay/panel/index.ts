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

export { BrushPanel } from './BrushPanel';
export { BrushPicker } from './BrushPicker';
export {
  useBrushPanel,
  useBrush,
  LEGACY_CRAFT_DRAWER_CONFIG_KEY,
  BRUSH_CONFIG_KEYS,
  hasBrushConfigValues,
  buildBrushMigrationPatch,
  resolveBrushConfig,
  type LegacyBrushFields,
} from './useBrushPanel';
// Overlay-posture slider-key projections (the BrushOverlayConfig vocabulary).
// Pure library-unit helpers (libraryToolForCraft / finiteOr / effectiveTip)
// moved to `core/brush/library` — consumers import them from there directly.
export {
  craftKeysFromDefinition,
  buildDefinitionFromCraftKeys,
  isDefinitionModified,
  tunedFromCraftKeys,
  craftKeysFromTuned,
  tipShapeFromCraftKeys,
} from './brushKeyMap';
