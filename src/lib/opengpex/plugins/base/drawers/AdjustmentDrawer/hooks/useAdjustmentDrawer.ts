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

'use client';

import { useCallback, useMemo } from 'react';
import {
  useEditorServices,
  useEditorState,
  usePluginCommands,
  usePluginSignals,
  usePluginSelfConfig,
} from '@opengpex/editor/core/context';
import type { AdjustmentMask, GradeCategory, GradeState } from '@opengpex/editor/core/types';
import type { AdjustmentDrawerCommandsMap, AdjustmentDrawerSignalsMap } from '../commands.d';
import type { ActiveGradingTool, GradingTool, AdjustmentDrawerConfig } from '../protocols';
import { writeFilterPreviewFlag } from '@opengpex/editor/core/state/volatile/stations/filter';
import { resolveActiveGradingTool } from '../protocols';
import { readActiveAdjustEdit } from '../utils';
import { resolveEditableTail } from '../utils-hotTail';

const EMPTY_GRADE: GradeState = {};

// ─── useHotTailGrade ─────────────────────────────────────────────────────────

/**
 * useHotTailGrade — the grade a panel of `category` should display and edit.
 *
 * Resolution order:
 *  1. The EDIT TARGET (the LayersDrawer pencil's secondary-editing session):
 *     when the target is on this layer and of this category, the panel
 *     displays and edits THAT chain entry (PS adjustment-layer semantics —
 *     historical entries are editable in place; chain order untouched).
 *     A disabled entry still loads: its row is dimmed and the renderer skips
 *     it, but its values stay user-editable.
 *  2. The EDITABLE hot tail (see `utils-hotTail.ts`): the chain's last mask
 *     when it is enabled, of this category, and its coverage matches the
 *     current selection.
 *  3. Otherwise an empty bundle — the panel renders its defaults (cold
 *     start: the next write appends a new mask).
 *
 * `committedCount` is how many masks of this category the layer already
 * carries. `tail` exposes the full resolved mask record for panels that need
 * mask-level fields (e.g. the frozen `shape` presence, the mask-level
 * `feather` the Mask Feather row reads, the `gradient` the GradientArmRow
 * re-arms) — `undefined` = cold start.
 */
export function useHotTailGrade(category: GradeCategory): {
  grade: GradeState;
  tailId: string | undefined;
  committedCount: number;
  tail: AdjustmentMask | undefined;
} {
  const { activeFrame, activeLayer, state } = useEditorState();
  const { geometry } = useEditorServices();
  const editTarget = readActiveAdjustEdit(state);
  return useMemo(() => {
    if (!activeFrame || !activeLayer) return { grade: EMPTY_GRADE, tailId: undefined, committedCount: 0, tail: undefined };
    // Edit target first — validated against the live layer (layer match,
    // entry exists, category match); a stale signal is inert by construction.
    const targetMask =
      editTarget && editTarget.layerId === activeLayer.id && editTarget.category === category
        ? (activeLayer.adjustMasks ?? []).find((m) => m.id === editTarget.maskId)
        : undefined;
    const tail = targetMask ?? resolveEditableTail(geometry, activeFrame, activeLayer, category);
    const committedCount = (activeLayer.adjustMasks ?? []).filter((m) => m.category === category).length;
    return { grade: tail?.grade ?? EMPTY_GRADE, tailId: tail?.id, committedCount, tail };
  }, [activeFrame, activeLayer, geometry, category, editTarget]);
}


// ─── useAdjustmentDrawer ─────────────────────────────────────────────────────

/**
 * useAdjustmentDrawer — semantic hook for the drawer's main body.
 *
 * Returns the currently active grading tool + a few convenience flags derived
 * from the active layer's grading state. The panel body uses these to decide
 * which sub-panel to render and whether to show "no active layer" placeholders.
 *
 * The opening panel is resolved as follows:
 *   1. The live `activeGradingToolSignal` value once picked this session.
 *   2. Otherwise the persisted `lastGradingTool` in `pluginConfig`.
 *   3. Otherwise `DEFAULT_GRADING_TOOL` (`'presets'`).
 */
export function useAdjustmentDrawer() {
  const { activeGradingToolSignal } = usePluginSignals<AdjustmentDrawerSignalsMap>();
  const [selfConfig] = usePluginSelfConfig<AdjustmentDrawerConfig>();
  const { activeLayer } = useEditorState();

  const signalTool = activeGradingToolSignal?.value as ActiveGradingTool | null | undefined;
  const activeTool = resolveActiveGradingTool(signalTool, selfConfig);

  return {
    activeTool,
    activeLayer,
  };
}


// ─── useGradingToolSwitch ──────────────────────────────────────────────────────

/**
 * useGradingToolSwitch — semantic hook for the header icon-button group.
 *
 * Encapsulates the switch command + the currently active tool identity.
 */
export function useGradingToolSwitch() {
  const { setGradingToolCmd } = usePluginCommands<AdjustmentDrawerCommandsMap>();
  const { activeTool } = useAdjustmentDrawer();

  const selectTool = useCallback(
    (tool: GradingTool) => {
      setGradingToolCmd?.execute({ tool });
    },
    [setGradingToolCmd]
  );

  return useMemo(
    () => ({ activeTool, selectTool }),
    [activeTool, selectTool]
  );
}


// ─── useFilterPreviewCallback ────────────────────────────────────────────────

/**
 * useFilterPreviewCallback — the shared preview-flag seam for every
 * adjustment panel's `useDragEditGesture` second argument.
 *
 * The gesture hook only TRANSPORTS the drag lifecycle (`begin → callback(true)`,
 * `end`/unmount → `callback(false)`) and deliberately holds no policy. The
 * policy — whether a drag on the current layer is expensive enough to park the
 * volatile filter-preview flag (`FILTER_PREVIEW_TRANSIENT_KEY`) so the render
 * graph drops resolution — lives in the shared `writeFilterPreviewFlag`
 * helper (`core/state/volatile/stations/filter`) and is identical for all
 * panels (basic / curves / levels / mixer / balance), which is exactly why it
 * is shared instead of being re-declared per panel. This drawer hook owns
 * only the thin composition: its active-layer source feeding the shared
 * policy — the FiltersDrawer composes the same policy with ITS OWN
 * active-layer source, and no drawer imports another drawer's internals.
 */
export function useFilterPreviewCallback(): (active: boolean) => void {
  const { activeLayer } = useAdjustmentDrawer();
  const { actions } = useEditorServices();
  return useCallback(
    // `useAdjustmentDrawer` models "no layer" as `null`; the policy treats
    // `null` and `undefined` identically (nothing to preview), so normalize.
    (active: boolean) => writeFilterPreviewFlag(activeLayer ?? undefined, actions.fast, active),
    [activeLayer, actions],
  );
}
