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
import { ChartSpline, Check, NotebookText, RotateCcw as ResetIcon, Settings } from "lucide-react";
import { useEditorState, useEditorServices, usePluginCommands } from "@opengpex/editor/core/context";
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
import { collectHotTailAdjustedCategories, toolCategory, categoryTool, resolvePanelEditBanner } from "./utils-hotTail";
import { findSelectedPresetId } from "./grading/presets/preset-chain";
import { AdjustmentDrawerAPI, type GradingTool } from "./protocols";
import { GradientOverlayAPI, type GradientDrawState } from "@opengpex/editor/plugins/base/overlays/GradientOverlay/protocols";
import { readActiveAdjustEdit, summarizeAdjustMask } from "./utils";
import ActionButton from "@opengpex/editor/widgets/ActionButton";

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
  const { activeFrame, activeLayer, state } = useEditorState();
  const { geometry } = useEditorServices();

  // Presence dots — HOT-TAIL-ONLY truth (ruling 2026-12-26): a button lights
  // its amber corner dot when the chain's EDITABLE tail is that category's
  // live entry carrying a NON-identity arm ("this panel would edit real
  // committed values right now"). Historical entries never light a dot —
  // their values live on the LayersDrawer rows, not on the header — so at
  // most ONE button carries a dot. The presets button never carries one: it
  // launches looks, it doesn't hold an arm.
  const adjustedCategories = React.useMemo(
    () => collectHotTailAdjustedCategories(geometry, activeFrame, activeLayer),
    [geometry, activeFrame, activeLayer],
  );
  // Presets accent: the button's icon goes BLUE while a preset-derived chain
  // is live on the layer (`fromPreset` masks present — the same lookup the
  // panel's card highlight uses), signalling "the current look came from
  // here" even after the user navigates to another panel.
  const presetApplied = React.useMemo(
    () => findSelectedPresetId(activeLayer?.adjustMasks) !== null,
    [activeLayer],
  );
  // Secondary-editing tone: while an edit target is active on this layer,
  // the target category's panel button wears the pink wash — the same
  // "session open" signal the row pencil carries (unscoped uid read; the
  // store subscription through `useEditorState` keeps it reactive).
  const editTarget = activeLayer ? readActiveAdjustEdit(state) : null;
  const editingCategory =
    editTarget && editTarget.layerId === activeLayer?.id ? editTarget.category : null;
  const items: ActionGroupItem<GradingTool>[] = GRADING_BUTTONS.map((btn) => ({
    key: btn.tool,
    icon: btn.iconSmall,
    label: btn.label,
    active: activeTool === btn.tool,
    hint: btn.tool !== "presets" && adjustedCategories.has(toolCategory(btn.tool)),
    accented: btn.tool === "presets" && presetApplied,
    activeTone: btn.tool !== "presets" && editingCategory === toolCategory(btn.tool) ? "pink" : undefined,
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
/**
 * Monotonic nonce source for the gradient arm writes — module-level so no
 * component render scope ever stamps an impure value (the react-hooks purity
 * rule the arm rows follow), and so the session-projection effect can
 * recognise the arms IT wrote (see {@link AdjustmentDrawerComponent}).
 */
let gradientArmNonceSeq = 0;
const nextGradientArmNonce = () => ++gradientArmNonceSeq;

/**
 * The shared gradient-overlay arm uid (the signal this drawer's editing
 * session projects itself onto — see the session-projection effect below).
 */
const GRADIENT_DRAW_UID = GradientOverlayAPI.signals.gradientDraw;

export const AdjustmentDrawerComponent = React.memo(function AdjustmentDrawerComponent() {
  const { activeTool, activeLayer } = useAdjustmentDrawer();
  const { resetActivePanelCmd, resetAllGradingCmd, openSettingsCmd } = usePluginCommands<AdjustmentDrawerCommandsMap>();
  const { actions } = useEditorServices();
  const { state } = useEditorState();
  const editTarget = readActiveAdjustEdit(state);
  // The in-panel editing banner: names the entry being edited and offers the
  // in-panel way out (confirm = clear the target; everything downstream —
  // overlay withdrawal, pencil tone, panel fallback — follows from that one
  // signal write). Null in tail mode.
  const bannerMask = resolvePanelEditBanner(editTarget, activeLayer, activeTool);

  // ── Session projection: the gradient overlay's lifecycle ────────────────
  // Mutual exclusion lives in `state.interaction.activeEdit`: any other owner
  // writing activeEdit immediately clears `editTarget` above, so this effect
  // only projects our own edit target onto `gradientDraw` and withdraws the
  // arm when our target clears (or loses its gradient). No nonce refs, no
  // foreign-session yielding, and no self-heal resurrection.
  React.useEffect(() => {
    const target =
      editTarget && activeLayer && editTarget.layerId === activeLayer.id
        ? (activeLayer.adjustMasks ?? []).find((m) => m.id === editTarget.maskId)
        : undefined;
    const gradient = target?.gradient;
    const arm = state.getStateSignal<GradientDrawState | null>(GRADIENT_DRAW_UID, null);
    const ours =
      !!arm && arm.commit.cmdUid === AdjustmentDrawerAPI.commands.applyGradient.uid;
    if (target && gradient) {
      if (
        ours &&
        arm.layerId === activeLayer!.id &&
        arm.maskId === target.id &&
        arm.editGradient === gradient
      ) {
        return;
      }
      actions.setStateSignal(GRADIENT_DRAW_UID, {
        kind: gradient.kind,
        mode: 'edit',
        layerId: activeLayer!.id,
        armKey: categoryTool(target.category),
        maskId: target.id,
        editGradient: gradient,
        preset: true,
        sticky: true,
        commit: {
          cmdUid: AdjustmentDrawerAPI.commands.applyGradient.uid,
          base: { category: target.category, maskId: target.id },
          previewCmdUid: AdjustmentDrawerAPI.commands.previewGradient.uid,
        },
        nonce: nextGradientArmNonce(),
      } as unknown as Parameters<typeof actions.setStateSignal>[1]);
      return;
    }
    if (ours) {
      actions.setStateSignal(GRADIENT_DRAW_UID, null);
    }
  }, [editTarget, activeLayer, actions, state]);

  // Layer-switch / deleted-target guard: editing a mask is bound to its live
  // entry on the active layer.
  React.useEffect(() => {
    if (!editTarget) return;
    const stillExists =
      !!activeLayer &&
      editTarget.layerId === activeLayer.id &&
      (activeLayer.adjustMasks ?? []).some((m) => m.id === editTarget.maskId);
    if (!stillExists) {
      actions.setActiveEdit(null);
    }
  }, [editTarget, activeLayer, actions]);

  // Panel-switch guard: editing a mask is bound to its category panel.
  React.useEffect(() => {
    if (!editTarget || !activeLayer) return;
    if (categoryTool(editTarget.category) === activeTool) return;
    actions.setActiveEdit(null);
  }, [activeTool, editTarget, activeLayer, actions]);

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
          {bannerMask && (
            // The card wears the ActionGroup's editing pink (activeTone pink
            // treatment); the confirm check alone stays amber.
            <div className="flex items-center justify-between gap-1 rounded-md bg-pink-500/[0.16] ring-1 ring-inset ring-pink-500/50 dark:bg-pink-500/[0.22] dark:ring-pink-400/40 px-2 py-1 mb-1.5">
              <span className="text-[9px] font-bold text-pink-600 dark:text-pink-400 truncate leading-none tracking-tight">
                {`Editing: ${summarizeAdjustMask(bannerMask)} — sliders write here`}
              </span>
              <ActionButton
                icon={<Check size={11} />}
                tooltip="Close editing (back to the latest step)"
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
