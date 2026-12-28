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
 * PresetsDrawer Plugin Protocols
 *
 * Constants and type contracts for the preset/look drawer — the ONE preset
 * library of the editor (built-in grade looks, cross-domain looks, and
 * user-saved customs), living next to the three tools it grades
 * (Adjustment / Filters / LayerEffects) in the Tune drawer group.
 *
 * Ownership model (the 2026-12-28 look-library design): the grade KERNEL
 * (schema / normalization / extraction / strength / file IO) stays in
 * `PresetsDrawer/presets/` as the single shared source; this
 * drawer owns the CONSUMER side — the cards, the apply command, the
 * save/export/import entry, and the user's custom-preset list. The
 * AdjustmentDrawer no longer reads or writes custom presets and its retired
 * `'presets'` tool has been removed from its `GRADING_TOOLS` union.
 *
 * Undo contract: one preset click = one undo step. The panel bookends the
 * write with `CMD_BEGIN_LOOK_EDIT` (an undoable, empty checkpoint command),
 * so the apply / re-tier / reset commands themselves are NON-undoable — the
 * same gesture-coalescing contract every drawer write follows.
 */

import type { GradePreset } from '@opengpex/editor/plugins/base/drawers/PresetsDrawer/presets/preset-chain';

export const PLUGIN_ID = 'drawers.presets';
export const PLUGIN_AUTHOR = 'opengpex';

/** Full uid of the PresetsDrawer plugin. */
export const PRESETS_DRAWER_UID = `${PLUGIN_AUTHOR}.${PLUGIN_ID}`;

/**
 * Full uid of the AdjustmentDrawer plugin — the LEGACY owner of the custom
 * preset list. Read exactly once by the one-shot ownership migration
 * (`customFilterPresets` moves here; the legacy drawer stops reading it).
 */
export const ADJUSTMENTS_DRAWER_UID = 'opengpex.drawers.adjustments';

// ─── Command IDs ───────────────────────────────────────────────────────────────

/**
 * Snapshot current state before a preset click (the undoable, empty
 * checkpoint the gesture hook calls on pointerdown; the apply itself is
 * non-undoable inside it).
 */
export const CMD_BEGIN_LOOK_EDIT = 'cmd.begin_look_edit';

/**
 * Apply one preset (pure grade or cross-domain look) — the ATOMIC
 * single-step write: grading masks on the active layer and whole-image
 * filter instances on the host layer land inside the caller's checkpoint,
 * so a multi-filter look is still exactly ONE undo step. Payload:
 * `{ presetId: string; strength: number }` (`strength` is the interpolation
 * parameter t in [0, 1]). `presetId: 'none'` is the second-click reset: the
 * whole look both sides (preset-owned masks + preset-owned filter
 * instances) — hand-written work survives.
 */
export const CMD_APPLY_LOOK = 'cmd.apply_look';

/**
 * Re-write the current preset at a new strength (the tier strip's drag
 * path). Non-undoable — the click's checkpoint stays the only undo entry.
 * Payload: `{ presetId: string; strength: number }`.
 */
export const CMD_UPDATE_LOOK = 'cmd.update_look';

/**
 * Whole-look reset: the look's grade masks AND its filter instances
 * (preset-owned entries only — hand-written work survives on both sides).
 * Payload: none. One-sided scopes deliberately have no command surface
 * (per-instance deletion lives in the LayersDrawer rows); the kernel's
 * `buildLookResetWrites` still speaks scopes for tests and future surfaces.
 */
export const CMD_RESET_LOOK = 'cmd.reset_look';

/**
 * Plugin-local pluginConfig storage. The custom look list persisted here
 * survives editor reloads; actual look state lives on the Layer
 * (`adjustMasks` / `filters`), NOT here.
 */
export interface PresetsDrawerConfig {
  /**
   * User-saved looks ("save current look" + imports). Capped at
   * `CUSTOM_GRADE_PRESET_CAP` entries (oldest evicted first).
   */
  customFilterPresets?: GradePreset[];
  /**
   * One-shot ownership migration marker: the legacy AdjustmentDrawer
   * `customFilterPresets` list has been read and copied into this drawer's
   * own list. Once true, the legacy config is never read again — opening
   * the drawer a second time never duplicates or resurrects entries.
   */
  migratedCustomPresets?: boolean;
}

/**
 * The legacy AdjustmentDrawer config shape — ONLY the field the one-shot
 * migration reads. The legacy drawer's own protocols no longer carry the
 * field; this local structural type reads the persisted key without
 * importing the legacy drawer's type surface.
 */
export interface LegacyAdjustmentsConfig {
  customFilterPresets?: GradePreset[];
}
