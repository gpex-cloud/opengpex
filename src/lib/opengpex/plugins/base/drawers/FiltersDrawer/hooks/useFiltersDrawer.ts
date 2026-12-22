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
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 *
 * SPDX-License-Identifier: GPL-3.0-only
 */

'use client';

/**
 * useFiltersDrawer — semantic hook for the drawer's header group switcher
 * and main body. A key-for-key mirror of the AdjustmentDrawer's
 * `useAdjustmentDrawer` / `useGradingToolSwitch` pair, with the filter
 * group's own signal + config key:
 *
 * The visible group is resolved as follows:
 *   1. The live `activeFilterGroupSignal` value once picked this session.
 *   2. Otherwise the persisted `lastFilterGroup` in `pluginConfig`.
 *   3. Otherwise `DEFAULT_FILTER_GROUP` (`'blur'`).
 */

import { useCallback, useMemo } from 'react';
import {
  useEditorServices,
  useEditorState,
  usePluginCommands,
  usePluginSignals,
  usePluginSelfConfig,
} from '@opengpex/editor/core/context';
import { writeFilterPreviewFlag } from '@opengpex/editor/core/state/volatile/stations/filter';
import type { FiltersDrawerCommandsMap, FiltersDrawerSignalsMap } from '../commands.d';
import type { FilterGroupKey, FiltersDrawerConfig } from '../protocols';
import { resolveActiveFilterGroup } from '../protocols';

export function useFiltersDrawer() {
  const { activeFilterGroupSignal } = usePluginSignals<FiltersDrawerSignalsMap>();
  const [selfConfig] = usePluginSelfConfig<FiltersDrawerConfig>();
  const { activeLayer } = useEditorState();

  const signalGroup = activeFilterGroupSignal?.value as FilterGroupKey | null | undefined;
  const activeGroup = resolveActiveFilterGroup(signalGroup, selfConfig);

  return {
    activeGroup,
    activeLayer,
  };
}

export function useFilterGroupSwitch() {
  const { setFilterGroupCmd } = usePluginCommands<FiltersDrawerCommandsMap>();
  const { activeGroup } = useFiltersDrawer();

  const selectGroup = useCallback(
    (group: FilterGroupKey) => {
      setFilterGroupCmd?.execute({ group });
    },
    [setFilterGroupCmd],
  );

  return useMemo(
    () => ({ activeGroup, selectGroup }),
    [activeGroup, selectGroup],
  );
}


// ─── useFilterPreviewCallback ────────────────────────────────────────────────

/**
 * useFilterPreviewCallback — the thin composition the panel hands to the
 * shared `useDragEditGesture` hook as its second argument.
 *
 * This drawer owns ITS OWN active-layer source (the editor store's active
 * layer) and delegates the whole decision to the neutral policy
 * `writeFilterPreviewFlag` in `core/state/volatile/stations/filter` — the
 * core judgment (`LayerUtils.hasActivePixelFilter`) is shared with the grade
 * panels, but no drawer imports another drawer's internals.
 */
export function useFilterPreviewCallback(): (active: boolean) => void {
  const { activeLayer } = useEditorState();
  const { actions } = useEditorServices();
  return useCallback(
    // The store models "no layer" as `null`; the policy treats `null` and
    // `undefined` identically (nothing to preview), so normalize.
    (active: boolean) => writeFilterPreviewFlag(activeLayer ?? undefined, actions.fast, active),
    [activeLayer, actions],
  );
}
