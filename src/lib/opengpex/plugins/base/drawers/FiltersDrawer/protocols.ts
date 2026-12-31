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
 * FiltersDrawer Plugin Protocols
 *
 * Constants and type contracts for the pixel-filter drawer — the filters'
 * own home (atmosphere-filters design §7-5 milestone: the filter panel left
 * the AdjustmentDrawer because the two have zero functional relation;
 * "adjustments = grading, filters drawer = filters").
 *
 * The drawer is a single-panel sidebar drawer (one flat dial block per
 * `FilterCategory`), mirroring the AdjustmentDrawer's shell form. Lifecycle
 * operations (enable toggle / delete / reorder) stay in the LayersDrawer's
 * filter rows — the chain's derived management surface; this drawer dials
 * values and resets, nothing else.
 *
 * Dependency direction: this drawer and the AdjustmentDrawer share NOTHING
 * — not commands, not signals, not imports. The only shared machinery (the
 * gesture hook and the preview-flag policy) lives in neutral homes
 * (`widgets/hooks`, `core/helpers`).
 */

import type { LayerFilterParams, GradientCoverage } from '@opengpex/editor/core/types';

/**
 * `LayerFilterParams` is re-exported for the auto-generated `commands.d.ts`
 * (the gen-plugin-types script resolves payload identifiers from this
 * module — the AdjustmentDrawer protocols precedent).
 */
export type { LayerFilterParams };

/**
 * Partial-shaped patch of `LayerFilterParams` for the `fastUpdateFilter`
 * command payload. Same named-alias trick as the AdjustmentDrawer's
 * `LevelsPatch`: the `scripts/gen-plugin-types.mjs` regex scanner truncates
 * at nested `>`, so the payload threads through this plain identifier.
 */
export type FilterParamsPatch = Partial<LayerFilterParams>;

export const PLUGIN_ID = 'drawers.filters';
export const PLUGIN_AUTHOR = 'opengpex';

// ─── Command IDs ───────────────────────────────────────────────────────────────
//
// The drag trio keeps the ids it shipped with in the AdjustmentDrawer (no
// external consumer ever referenced them, but the strings are stable public
// protocol surface — same value, new owner). The one-shot writes (typed
// numeric commits, the LayersDrawer rows' eye/trash) are NOT among them:
// they dispatch the undoable CORE commands (`adv.layer.filter.updateParams`
// / `add` / `toggle` / `remove` / `removeAll`) directly, which stay in the
// core adv namespace untouched.

/** Snapshot current layer state before a filter-dial gesture starts. */
export const CMD_BEGIN_FILTER_EDIT = 'cmd.begin_filter_edit';

/**
 * Fast-track filter-dial write: resolve the category's maskless binding on
 * the freshest layer draft, birth a maskless instance when the category has
 * none, patch its params otherwise, prune identity instances, and park the
 * whole chain on the volatile buffer. Payload:
 * `{ category: FilterCategory; params: FilterParamsPatch }`.
 * Non-undoable — `CMD_COMMIT_FILTER` lands the final value.
 */
export const CMD_FAST_UPDATE_FILTER = 'cmd.fast_update_filter';

/**
 * Land the fast-tracked filter draft into Redux (one UPDATE_LAYER with the
 * final chain). Called at gesture end. Non-undoable — the
 * `CMD_BEGIN_FILTER_EDIT` checkpoint owns the undo step.
 */
export const CMD_COMMIT_FILTER = 'cmd.commit_filter';

/**
 * Clear the layer's WHOLE pixel-filter chain in one undoable step — this
 * drawer's reset (the AdjustmentDrawer `resetActivePanel` filters branch's
 * counterpart). Delegates to the core `adv.layer.filter.removeAll` command
 * (host-resolved, no-op without a history entry on a filter-free layer);
 * per-instance deletion stays in the LayersDrawer filter rows.
 */
export const CMD_RESET_FILTERS = 'cmd.reset_filters';

/**
 * `cmd.reset_filter_group` — resets ONE category: removes the panel-bound
 * maskless instance of the ACTIVE filter group (undoable). Retouch's painted
 * applications of the same category are NOT touched — the panel only ever
 * binds its own whole-layer instance. No-op without a binding.
 */
export const CMD_RESET_FILTER_GROUP = 'cmd.reset_filter_group';

// ─── Header group switch ───────────────────────────────────────────────────────
//
// The drawer body shows ONE display group at a time (the five thematic
// sections of the panel-owned `FILTER_GROUPS` table), selected through the
// header button row. The selection mechanism MIRRORS the AdjustmentDrawer's
// `lastGradingTool` pair exactly: a session signal wins first, the persisted
// `pluginConfig` key second, the default last — with invalid persisted values
// degrading to the default instead of resolving to a group nobody renders.

/**
 * Which display group the header button row currently shows. The union is
 * pinned one-to-one against the `FILTER_GROUPS` ids (panel-owned display
 * table); the anti-drift pins in `filters.specs.test.ts` keep the two in
 * lockstep.
 */
export type FilterGroupKey =
  | 'blur'
  | 'sharpen'
  | 'noise'
  | 'pixelate'
  | 'lensCorrection';

/**
 * Currently active display group selected in the drawer header (mutually
 * exclusive). Kept as a `public` signal (the AdjustmentDrawer's
 * `activeGradingTool` precedent) so a future surface can drive the visible
 * filter group without reaching into this drawer's config.
 */
export const SIGNAL_ACTIVE_FILTER_GROUP = 'signal.active_filter_group';

/** Switch the visible display group (payload: `{ group: FilterGroupKey }`). */
export const CMD_SET_FILTER_GROUP = 'cmd.set_filter_group';

/**
 * Commit a gradient coverage term onto ONE filter instance — the shared
 * GradientOverlay gesture's write on the filter side (the carrier-entry
 * semantic, NOT a mask-family member). Payload vocabulary is
 * consumer-owned; the gesture plugin merges the drawn gradient in.
 */
export const CMD_APPLY_FILTER_GRADIENT = 'cmd.apply_filter_gradient';

/** Full uid of the FiltersDrawer plugin (used as `interaction.activeEdit.owner`). */
export const FILTERS_DRAWER_UID = `${PLUGIN_AUTHOR}.${PLUGIN_ID}`;

/**
 * Build the `interaction.activeEdit` value representing one filter-instance
 * edit target. Binding `boundMode: 'pan'` ensures entering a filter edit
 * session (gradient creation or layer-row edit pencil) atomically exits any
 * active craft tool (e.g. brush), and switching back to a craft tool clears
 * the session — mirroring `makeAdjustEditFocus`.
 */
export function makeFilterEditFocus(target: {
  layerId: string;
  instanceId: string;
  category: string;
}): {
  owner: string;
  target: string;
  payload: { kind: 'filter-instance'; layerId: string; category: string };
  boundMode: 'pan';
} {
  return {
    owner: FILTERS_DRAWER_UID,
    target: target.instanceId,
    payload: {
      kind: 'filter-instance',
      layerId: target.layerId,
      category: target.category,
    },
    boundMode: 'pan',
  };
}

/** Full uid of {@link CMD_APPLY_FILTER_GRADIENT} (the arm-row commit intent). */
export const APPLY_FILTER_GRADIENT_UID = `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_APPLY_FILTER_GRADIENT}`;

/**
 * Volatile fast-preview gradient write on ONE filter instance (no undo, no
 * Redux dispatch — parked via `fast.overrideLayer` during drags).
 */
export const CMD_PREVIEW_FILTER_GRADIENT = 'cmd.preview_filter_gradient';

/** Full uid of {@link CMD_PREVIEW_FILTER_GRADIENT} (the arm-row preview intent). */
export const PREVIEW_FILTER_GRADIENT_UID = `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_PREVIEW_FILTER_GRADIENT}`;

/** Payload of {@link CMD_APPLY_FILTER_GRADIENT}. */
export interface ApplyFilterGradientPayload {
  instanceId: string;
  /** The coverage term to write; `undefined` REMOVES it (the arm row's toggle-off). */
  gradient?: GradientCoverage;
  /**
   * True when dispatched from an already-active canvas projection overlay
   * (drag release / handle edit). Omitted on the panel arm-row create click,
   * which enters the shared `activeEdit` focus on the target instance so the
   * drawer projects the overlay from it.
   */
  editing?: boolean;
}

/**
 * Default display group on a fresh session. Blur fronts the drawer (the
 * most-used atmosphere filter), matching its first position in
 * `FILTER_GROUPS`.
 */
export const DEFAULT_FILTER_GROUP: FilterGroupKey = 'blur';

/**
 * Plugin-local pluginConfig storage. Persisted user preferences for the
 * drawer (via `pluginConfig`). Actual filter state lives on the Layer
 * (`Layer.filters`), NOT here.
 */
export interface FiltersDrawerConfig {
  /**
   * Last display group explicitly selected by the user. Persists via
   * `pluginConfig` so reloads land back on the group the user was last
   * using (first open defaults to `DEFAULT_FILTER_GROUP`).
   */
  lastFilterGroup?: FilterGroupKey;
}

/** Every group key this drawer can resolve — the resolve fallback's whitelist. */
const KNOWN_FILTER_GROUPS: readonly FilterGroupKey[] = [
  'blur',
  'sharpen',
  'noise',
  'pixelate',
  'lensCorrection',
];

/**
 * Single source of truth for resolving the currently visible filter group.
 *
 * Explicit session signal wins first, then the persisted `lastFilterGroup`
 * from `pluginConfig`, and finally `DEFAULT_FILTER_GROUP` (`'blur'`) on a
 * fresh session. A value outside the current union (e.g. a stale key from a
 * retired group) is not a valid group — it degrades to the default instead
 * of resolving to a group the drawer no longer renders. Shared by both
 * `useFiltersDrawer` and the panel's group lookup.
 */
export function resolveActiveFilterGroup(
  signalGroup: FilterGroupKey | null | undefined,
  config: FiltersDrawerConfig | undefined,
): FilterGroupKey {
  const persisted = config?.lastFilterGroup;
  if (signalGroup && KNOWN_FILTER_GROUPS.includes(signalGroup)) return signalGroup;
  if (persisted && KNOWN_FILTER_GROUPS.includes(persisted)) return persisted;
  return DEFAULT_FILTER_GROUP;
}

/** Maximum CSS height (px) for the drawer's filter preview window. */
export const FILTER_PREVIEW_MAX_HEIGHT = 226;

/**
 * Texel budget (2^19 = 524,288 px, ~0.5M) for the drawer's 1:1 native-crop
 * filter preview window. Kept separate from `DEFAULT_TEXEL_BUDGET` (1M), which
 * drives main-canvas interactive downsampling.
 */
export const FILTER_PREVIEW_TEXEL_BUDGET = 524_288;
