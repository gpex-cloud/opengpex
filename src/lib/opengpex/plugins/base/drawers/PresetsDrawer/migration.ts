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
 * PresetsDrawer ownership migration — the pure merge behind the one-shot
 * custom-preset move from the legacy AdjustmentDrawer config.
 *
 * Contract (kept pure so the panel's effect stays a thin shell and the
 * merge is unit-testable):
 * - Legacy entries land FIRST (oldest-first), the drawer's own entries
 *   after — the combined list then goes through the same newest-survivor
 *   cap as every save, so a long legacy history never evicts new work.
 * - Dedupe by id with the OWN entry winning: re-running the merge after a
 *   partial first pass (the marker write racing a reload) can never
 *   duplicate a card or resurrect a locally-deleted legacy entry.
 * - Entries are copied by reference, never mutated — presets are immutable
 *   value objects.
 *
 * Temporary migration shim: once existing users have upgraded past the
 * PresetsDrawer split and a few releases have elapsed, this file (along with
 * its caller effect and `presetsMigration.test.ts`) can be safely removed.
 */

import type { GradePreset } from '@opengpex/editor/plugins/base/drawers/PresetsDrawer/presets/preset-chain';
import { CUSTOM_GRADE_PRESET_CAP } from '@opengpex/editor/plugins/base/drawers/PresetsDrawer/presets/preset-chain';

/**
 * Merge the legacy custom list into the drawer's own list. Returns the
 * merged array (possibly the own array identity when there is nothing to
 * add — callers skip the config write in that case).
 */
export function mergeMigratedCustomPresets(
  own: GradePreset[],
  legacy: GradePreset[],
): GradePreset[] {
  const ownIds = new Set(own.map((p) => p.id));
  const incoming = legacy.filter((p) => !ownIds.has(p.id));
  if (incoming.length === 0) return own;
  return [...incoming, ...own].slice(-CUSTOM_GRADE_PRESET_CAP);
}
