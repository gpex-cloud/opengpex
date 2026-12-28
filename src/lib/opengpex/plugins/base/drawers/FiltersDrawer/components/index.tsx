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

"use client";

import React from "react";
import { motion } from "framer-motion";
import { Check, RotateCcw as ResetIcon } from "lucide-react";
import { isCanvasFilterCategory } from "@opengpex/editor/core/types";
import { useEditorServices, useEditorState, usePluginCommands } from "@opengpex/editor/core/context";
import type { FiltersDrawerCommandsMap } from "../commands.d";
import { DrawerHeader } from "@opengpex/editor/workspace/components/drawer/DrawerPanel";
import ActionButton from "@opengpex/editor/widgets/ActionButton";
import SplitButton from "@opengpex/editor/widgets/SplitButton";
import { getFilterChain } from "@opengpex/editor/core/layer/filters";
import {
  FILTER_GROUPS,
  collectAdjustedFilterCategories,
  resolveExplicitFilterInstanceId,
  summarizeFilterInstance,
} from "./panels/models";
import { FiltersPanel } from "./panels/filters";
import ActionGroup, { type ActionGroupItem } from "@opengpex/editor/widgets/ActionGroup";
import { FiltersPrismIcon } from "../icon";
import { useFilterGroupSwitch } from "../hooks";
import type { FilterGroupKey } from "../protocols";

// ─── Constants ─────────────────────────────────────────────────────────────────

/** Shortcut-letter icon — the AdjustmentDrawer header's letter-chip idiom. */
const LetterIcon = ({ letter }: { letter: string }) => (
  <span className="text-[9px] font-black leading-none select-none">{letter}</span>
);

/**
 * Header button definitions — one entry per display group of the panel-owned
 * `FILTER_GROUPS` table, in the table's own order (Blur → Sharpen → Noise →
 * Pixelate → Lens Correction). Initial letters ride the AdjustmentDrawer's
 * letter-chip idiom (the full group name is the hover tooltip / accessible
 * label), so the switcher keeps the segmented-control geometry the sibling
 * drawer's header uses.
 */
const FILTER_GROUP_BUTTONS: {
  group: FilterGroupKey;
  iconSmall: React.ReactNode;
  label: string;
}[] = [
  {
    group: "blur",
    iconSmall: <LetterIcon letter="B" />,
    label: "Blur",
  },
  {
    group: "sharpen",
    iconSmall: <LetterIcon letter="S" />,
    label: "Sharpen",
  },
  {
    group: "noise",
    iconSmall: <LetterIcon letter="N" />,
    label: "Noise",
  },
  {
    group: "pixelate",
    iconSmall: <LetterIcon letter="P" />,
    label: "Pixelate",
  },
  {
    group: "lensCorrection",
    iconSmall: <LetterIcon letter="LC" />,
    label: "Lens Correction",
  },
];

// ─── FilterGroupButtonGroup ────────────────────────────────────────────────────

/**
 * Header icon-button group — the AdjustmentDrawer's `GradingPanelButtonGroup`
 * mirrored onto the filter groups: a thin adapter mapping the domain-level
 * `useFilterGroupSwitch` state onto the generic `ActionGroup` widget, so the
 * segmented-control geometry, the neutral achromatic selection, and the
 * focus-ring suppression come from the same single home. Memoized
 * independently of `FiltersDrawerComponent` (same rationale as the grading
 * drawer's wrapper): only the active group / active layer changes re-render
 * it.
 *
 * Presence dots: a button lights its amber corner dot when the selected
 * layer's chain holds REAL panel-bound state in one of its categories —
 * truth standard and aggregation in `collectAdjustedFilterCategories` (the
 * same ActionGroup `hint` contract as the grading drawer: committed
 * non-identity values only, disabled / identity instances never light).
 */
const FilterGroupButtonGroup = React.memo(function FilterGroupButtonGroup() {
  const { activeGroup, selectGroup } = useFilterGroupSwitch();
  const { activeFrame, activeLayer, state } = useEditorState();
  const hostId = activeLayer ? (activeLayer.hostId ?? activeLayer.id) : null;
  const hostLayer =
    activeFrame && hostId ? (activeFrame.layers.byId[hostId] ?? activeLayer) : activeLayer;
  const explicitInstanceId = hostId ? resolveExplicitFilterInstanceId(state, hostId) : undefined;
  const editingCategory = React.useMemo(() => {
    if (!explicitInstanceId || !hostLayer) return undefined;
    return getFilterChain(hostLayer).find((item) => item.id === explicitInstanceId)?.category;
  }, [explicitInstanceId, hostLayer]);

  const adjustedCategories = React.useMemo(
    () => collectAdjustedFilterCategories(activeLayer),
    [activeLayer],
  );

  const items: ActionGroupItem<FilterGroupKey>[] = FILTER_GROUP_BUTTONS.map((btn) => {
    const categories = FILTER_GROUPS.find((g) => g.id === btn.group)?.categories ?? [];
    return {
      key: btn.group,
      icon: btn.iconSmall,
      label: btn.label,
      active: activeGroup === btn.group,
      activeTone:
        editingCategory &&
        isCanvasFilterCategory(editingCategory) &&
        categories.includes(editingCategory)
          ? "pink"
          : undefined,
      hint: categories.some((category) => adjustedCategories.has(category)),
    };
  });

  return <ActionGroup items={items} onSelect={selectGroup} />;
});

/**
 * FiltersDrawerComponent — sidebar drawer body.
 *
 * Shell mirrors the AdjustmentDrawer so the two drawers feel like siblings:
 *
 *   ┌──────────────────────────────────────────────────────────┐
 *   │ ◁ Filters   [B│S│N│P│LC]                     [↺]       │ ← header
 *   ├──────────────────────────────────────────────────────────┤
 *   │ (dial blocks of the ONE selected thematic group)         │
 *   └──────────────────────────────────────────────────────────┘
 *
 * The header carries the five-group switcher (the AdjustmentDrawer tool row,
 * mirrored) plus reset: the whole pixel-filter chain on the active layer
 * clears in one undoable step (`resetFilters` → core
 * `adv.layer.filter.removeAll`). The switcher shows ONE display group at a
 * time — the selected button IS the navigation, and the picked group
 * persists across reloads (`lastFilterGroup`, mirroring `lastGradingTool`).
 */
export const FiltersDrawerComponent = React.memo(function FiltersDrawerComponent() {
  const { activeFrame, activeLayer, state } = useEditorState();
  const { actions } = useEditorServices();
  const { resetFiltersCmd, resetFilterGroupCmd } = usePluginCommands<FiltersDrawerCommandsMap>();
  const { activeGroup } = useFilterGroupSwitch();
  const hostId = activeLayer ? (activeLayer.hostId ?? activeLayer.id) : null;
  const hostLayer =
    activeFrame && hostId ? (activeFrame.layers.byId[hostId] ?? activeLayer) : activeLayer;
  const groupCategories = React.useMemo(
    () => FILTER_GROUPS.find((g) => g.id === activeGroup)?.categories ?? [],
    [activeGroup],
  );
  const groupLabel = FILTER_GROUPS.find((g) => g.id === activeGroup)?.label ?? activeGroup;
  const explicitInstanceId = hostId ? resolveExplicitFilterInstanceId(state, hostId) : undefined;
  const bannerInstance = React.useMemo(() => {
    if (!explicitInstanceId || !hostLayer) return null;
    const chain = getFilterChain(hostLayer);
    const instance = chain.find((item) => item.id === explicitInstanceId);
    if (
      !instance ||
      !isCanvasFilterCategory(instance.category) ||
      !groupCategories.includes(instance.category)
    ) {
      return null;
    }
    return {
      instance,
      summary: summarizeFilterInstance(instance),
    };
  }, [explicitInstanceId, hostLayer, groupCategories]);

  // Main button resets the ACTIVE group (drops the panel-bound maskless
  // instances of its categories); the dropdown's Reset All clears the whole
  // chain — the AdjustmentDrawer SplitButton pattern.
  const handleResetGroup = React.useCallback(() => {
    if (!hostId) return;
    resetFilterGroupCmd?.execute({ layerId: hostId, categories: [...groupCategories] });
  }, [hostId, groupCategories, resetFilterGroupCmd]);

  const handleResetAll = React.useCallback(() => {
    resetFiltersCmd?.execute();
  }, [resetFiltersCmd]);

  const isDisabled = !activeLayer;

  return (
    <div className="flex flex-col gap-2 px-2 pt-1 pb-1">
      <DrawerHeader
        icon={<FiltersPrismIcon size={18} className="text-indigo-600 dark:text-indigo-400" />}
        title={
          <span className="text-[10px] font-black uppercase tracking-[0.15em] text-[var(--text-muted)]">
            Filters
          </span>
        }
        actions={
          <>
            <FilterGroupButtonGroup />
            <SplitButton
              icon={<ResetIcon size={12} />}
              tooltip={`Reset ${groupLabel}`}
              tooltipPosition="bottom"
              onClick={handleResetGroup}
              disabled={isDisabled || groupCategories.length === 0}
              dropdownAlign="right"
              dropdownOptions={[
                { label: 'Reset All', value: 'reset-all', icon: <ResetIcon size={10} />, variant: 'danger' },
              ]}
              onDropdownSelect={(value) => {
                if (value === 'reset-all') handleResetAll();
              }}
            />
          </>
        }
        actionsClassName="gap-1.5"
      />

      {isDisabled ? (
        <motion.div
          layout="position"
          className="flex flex-col bg-[var(--bg-stage)] p-4 rounded-xl border border-[var(--border-subtle)] items-center justify-center py-8 text-center gap-2"
        >
          <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-widest">
            No Layer Selected
          </span>
          <span className="text-[9px] text-[var(--text-muted)] tracking-tight">
            Select a layer to edit its filters.
          </span>
        </motion.div>
      ) : (
        <motion.div layout="position" className="flex flex-col">
          {bannerInstance && (
            <div className="flex items-center justify-between gap-1 rounded-md bg-pink-500/[0.16] ring-1 ring-inset ring-pink-500/50 dark:bg-pink-500/[0.22] dark:ring-pink-400/40 px-2 py-1 mb-1.5">
              <span className="text-[9px] font-bold text-pink-600 dark:text-pink-400 truncate leading-none tracking-tight">
                {`Editing: ${bannerInstance.summary} — sliders write here`}
              </span>
              <ActionButton
                icon={<Check size={11} />}
                tooltip="Close editing (back to default binding)"
                tooltipAlign="end"
                onClick={(e) => {
                  e.stopPropagation();
                  actions.setActiveEdit(null);
                }}
                variant="glass"
                size="sm"
                className="w-5 h-5 shrink-0"
                iconClassName="text-amber-600 dark:text-amber-400"
              />
            </div>
          )}
          <FiltersPanel group={activeGroup} />
        </motion.div>
      )}
    </div>
  );
});
