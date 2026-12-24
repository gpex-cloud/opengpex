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
import { ChartSpline, NotebookText, RotateCcw as ResetIcon, Settings } from "lucide-react";
import { useEditorState, usePluginCommands } from "@opengpex/editor/core/context";
import type { AdjustmentDrawerCommandsMap } from "./commands.d";
import SplitButton from "@opengpex/editor/widgets/SplitButton";
import { DrawerHeader } from "@opengpex/editor/workspace/components/DrawerHeader";
import { type ActionOption } from "@opengpex/editor/widgets/ActionDropdown";
import ActionGroup, { type ActionGroupItem } from "@opengpex/editor/widgets/ActionGroup";
import { BasicPanel } from "./panels/basic";
import { CurvesPanel } from "./panels/curves";
import { LevelsPanel } from "./panels/levels";
import { ChannelMixerPanel } from "./panels/mixer";
import { ColorBalancePanel } from "./panels/balance";
import { HslPanel } from "./panels/hsl";
import { PresetsPanel } from "./panels/presets/PresetsPanel";

import { useAdjustmentDrawer, useGradingToolSwitch, useHotTailGrade } from "./hooks";
import { collectAdjustedCategories, toolCategory } from "./utils-hotTail";
import { findSelectedPresetId } from "./grading/presets/preset-chain";
import type { GradingTool } from "./protocols";

// ─── Constants ─────────────────────────────────────────────────────────────────

/**
 * Header button definitions.
 *
 * Order deliberately puts Presets first (the DEFAULT tool — the one-click
 * filter wall fronts the drawer), then Basic → Levels → Curves → HSL →
 * Color Balance → Channel Mixer. Levels precedes Curves because it's a simpler
 * operation (range clamp + gamma) suitable for intermediate users; Curves is
 * the most flexible (arbitrary tone mapping). HSL sits right after Curves —
 * the mainstream develop-panel order (Basic → Curve → HSL/Color) — because per-hue-band
 * mixing is a mainstream colour tool rather than a specialist one, and the
 * last two slots hold the expert colour surfaces in ascending scope: three-way
 * tonal regions (Color Balance), then channel arithmetic (Mixer).
 *
 * No shortcut label is shown: we intentionally do NOT register
 * global shortcuts for these tools to avoid polluting the shortcut namespace
 * that CraftDrawer's T/B/E and existing selection tools already occupy.
 */
/** Letter icon shown for each panel. */
const LetterIcon = ({ letter }: { letter: string }) => (
  <span className="text-[9px] font-black leading-none select-none">{letter}</span>
);

const GRADING_BUTTONS: {
  tool: GradingTool;
  iconSmall: React.ReactNode;
  label: string;
}[] = [
  {
    tool: "presets",
    iconSmall: <NotebookText size={11} />,
    label: "Presets",
  },
  {
    tool: "basic",
    iconSmall: <LetterIcon letter="U" />,
    label: "Basic",
  },
  {
    tool: "levels",
    iconSmall: <LetterIcon letter="L" />,
    label: "Levels",
  },
  {
    tool: "curves",
    iconSmall: <LetterIcon letter="M" />,
    label: "Curves",
  },
  {
    tool: "hsl",
    // Underlined like the Mixer's "X": both letters are house inventions
    // (both letters are house inventions), so the underline marks "this key is
    // ours, look it up in the tooltip, not in a PS cheatsheet".
    iconSmall: <span className="text-[9px] font-black leading-none select-none underline decoration-2 underline-offset-2">H</span>,
    label: "HSL",
  },
  {
    tool: "colorBalance",
    iconSmall: <LetterIcon letter="B" />,
    label: "Color Balance",
  },
  {
    tool: "mixer",
    iconSmall: <span className="text-[9px] font-black leading-none select-none underline decoration-2 underline-offset-2">X</span>,
    label: "Channel Mixer",
  },
];

// ─── GradingPanelButtonGroup ───────────────────────────────────────────────────

/**
 * Header icon-button group.
 *
 * Thin adapter: maps the domain-level `useGradingToolSwitch` state onto the
 * generic `ActionGroup` widget. All visual conventions (segmented control
 * geometry, neutral achromatic selection, focus-ring suppression) live
 * inside `ActionGroup` so future drawer-headers can reuse the same
 * switcher without duplicating pixel-perfect styles.
 *
 * We keep this local wrapper (rather than inlining `ActionGroup` at the
 * call site) because it memoizes independently of
 * `AdjustmentDrawerComponent`, saving re-renders when only `activeLayer`
 * changes but `activeTool` doesn't.
 */
const GradingPanelButtonGroup = React.memo(function GradingPanelButtonGroup() {
  const { activeTool, selectTool } = useGradingToolSwitch();
  const { activeLayer } = useEditorState();

  // Presence dots: a button lights its amber corner dot when the selected
  // layer's chain holds a NON-identity arm of that category (truth standard
  // and aggregation in `collectAdjustedCategories` — the same "whole chain,
  // committed values only" rule as the HSL panel's chip dots). The presets
  // button never carries one: it launches looks, it doesn't hold an arm.
  const adjustedCategories = React.useMemo(
    () => collectAdjustedCategories(activeLayer),
    [activeLayer],
  );
  // Presets accent: the button's icon goes BLUE while a preset-derived chain
  // is live on the layer (`fromPreset` masks present — the same lookup the
  // panel's card highlight uses), signalling "the current look came from
  // here" even after the user navigates to another panel.
  const presetApplied = React.useMemo(
    () => findSelectedPresetId(activeLayer?.adjustMasks) !== null,
    [activeLayer],
  );
  const items: ActionGroupItem<GradingTool>[] = GRADING_BUTTONS.map((btn) => ({
    key: btn.tool,
    icon: btn.iconSmall,
    label: btn.label,
    active: activeTool === btn.tool,
    hint: btn.tool !== "presets" && adjustedCategories.has(toolCategory(btn.tool)),
    accented: btn.tool === "presets" && presetApplied,
  }));

  return <ActionGroup items={items} onSelect={selectTool} />;
});


// ─── AdjustmentDrawerComponent ───────────────────────────────────────────────

/**
 * AdjustmentDrawerComponent — sidebar drawer body.
 *
 * Layout mirrors CraftDrawerComponent so the two drawers feel like siblings:
 *
 *   ┌────────────────────────────────────────────────────┐
 *   │ 🎨 Adjustment      [📈][📊][🎛️]   [↺]           │ ← header
 *   ├────────────────────────────────────────────────────┤
 *   │ (active sub-panel content — Curves/Levels/Mixer)   │
 *   └────────────────────────────────────────────────────┘
 *
 * The reset button lives at the header (not inside each sub-panel) so it can
 * later grow "reset current panel" vs "reset all" semantics without redesign.
 * For Step 4 it invokes `resetActivePanel` — resetting only the visible
 * sub-panel's layer state, which is the more conservative default.
 */
export const AdjustmentDrawerComponent = React.memo(function AdjustmentDrawerComponent() {
  const { activeTool, activeLayer } = useAdjustmentDrawer();
  const { resetActivePanelCmd, resetAllGradingCmd, openSettingsCmd } = usePluginCommands<AdjustmentDrawerCommandsMap>();

  const handleResetPanel = React.useCallback(() => {
    resetActivePanelCmd?.execute();
  }, [resetActivePanelCmd]);

  const handleResetAllSelect = React.useCallback((value: string) => {
    if (value === 'reset-all') {
      resetAllGradingCmd?.execute();
    } else if (value === 'open-settings') {
      openSettingsCmd?.execute();
    }
  }, [resetAllGradingCmd, openSettingsCmd]);

  const resetAllOptions: ActionOption[] = React.useMemo(() => [
    { label: 'Reset All', value: 'reset-all', icon: <ResetIcon size={10} />, variant: 'danger' },
    { label: 'Settings', value: 'open-settings', icon: <Settings size={10} /> },
  ], []);

  const isDisabled = !activeLayer;

  return (
    <div className="flex flex-col gap-2 px-2 pt-1 pb-1">
      <DrawerHeader
        icon={<ChartSpline size={12} className="text-indigo-600 dark:text-indigo-400" />}
        title={
          <span className="text-[10px] font-black uppercase tracking-[0.15em] text-[var(--text-muted)]">
            Adjmt
          </span>
        }
        actions={
          <>
            <GradingPanelButtonGroup />
            <SplitButton
              icon={<ResetIcon size={12} />}
              tooltip={`Reset ${activeTool.charAt(0).toUpperCase() + activeTool.slice(1)}`}
              onClick={handleResetPanel}
              dropdownOptions={resetAllOptions}
              onDropdownSelect={handleResetAllSelect}
              dropdownAlign="right"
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
            Select a layer to apply adjustments.
          </span>
        </motion.div>
      ) : (
        <motion.div layout="position" className="flex flex-col">
          <ChainStatusLine tool={activeTool} />
          {activeTool === "presets" && <PresetsPanel />}
          {activeTool === "basic" && <BasicPanel />}
          {activeTool === "curves" && <CurvesPanel />}
          {activeTool === "levels" && <LevelsPanel />}
          {activeTool === "mixer" && <ChannelMixerPanel />}
          {activeTool === "colorBalance" && <ColorBalancePanel />}
          {activeTool === "hsl" && <HslPanel />}
        </motion.div>

      )}
    </div>
  );
});


// ─── ChainStatusLine ──────────────────────────────────────────────────────────

/**
 * One line above the active panel telling the user how this category sits in
 * the layer's grade chain. Earlier committed steps cannot be folded into the
 * sliders (the composition of two brightness curves is not a brightness
 * curve), so the panel only reports that they exist and whether the current
 * edit continues the latest step (hot tail) or will append a new one.
 * Rendered only when the category already has committed steps.
 *
 * HIDDEN (2026-11-16, product decision): the line exposes internal hot-tail
 * jargon that reads as noise to users — it explains nothing they can act on.
 * The component and its hook stay intact so a future surface (diagnostics /
 * a friendlier wording) can re-enable it by removing the early return.
 */
function ChainStatusLine({ tool }: { tool: GradingTool }) {
  // Hidden: always render nothing (see the JSDoc above for the rationale).
  return null;
  const { tailId, committedCount } = useHotTailGrade(toolCategory(tool));
  if (committedCount === 0) return null;
  const noun = committedCount === 1 ? "step" : "steps";
  const mode = tailId ? "editing the latest" : "next edit adds a new step";
  return (
    <div className="flex items-center justify-between px-1 pb-1 text-[9px] text-[var(--text-muted)] tracking-tight">
      <span>{committedCount} committed {noun} in chain</span>
      <span className="opacity-80">{mode}</span>
    </div>
  );
}
