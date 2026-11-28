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
import {
  Type,
  Paintbrush,
  Eraser,
  Undo2,
  Settings,
  Star,
  PenTool,
} from "lucide-react";
import { MosaicIcon, RETOUCH_MODE_ICONS } from "./icon";
import { motion } from "framer-motion";
import { useEditorServices } from "@opengpex/editor/core/context";
import { SettingsPanelAPI } from "../../panels/SettingsPanel/protocols";
import Tooltip from "@opengpex/editor/widgets/Tooltip";
import { DrawerHeader } from "@opengpex/editor/workspace/components/DrawerHeader";
import FancyGroup, {
  type FancyGroupItem,
} from "@opengpex/editor/widgets/FancyGroup";
import ActionGroup, {
  type ActionGroupItem,
} from "@opengpex/editor/widgets/ActionGroup";
import { TextPanel } from "./panels/text";
import { BrushPanel } from "./panels/brush";
import { RetouchPanel } from "./panels/retouch";
import { MarkerPanel } from "./panels/marker";
import { PenPanel } from "./panels/pen";
import { useCraftDrawer, useCraftTrigger, useCraftButtonGroup } from "./hooks";
import { CraftDrawerIcon } from "./icon";
import SplitButton from "@opengpex/editor/widgets/SplitButton";
import { RotateCcw as ResetIcon } from "lucide-react";
import { useBrush } from "./hooks/panels/brush";
import type { CraftType } from "./protocols";
import { usePluginConfig } from "@opengpex/editor/core/context";
import { normalizeMosaicMode } from "@opengpex/editor/plugins/base/overlays/RetouchOverlay/stroke/types";
import { CraftDrawerAPI } from "./protocols";
import type { CraftDrawerConfig } from "./protocols";

// ─── Constants ─────────────────────────────────────────────────────────────────

const CRAFT_BUTTONS: {
  type: CraftType;
  icon: React.ReactNode;
  iconSmall: React.ReactNode;
  label: string;
}[] = [
  {
    type: "mosaic",
    icon: <MosaicIcon size={13} />,
    iconSmall: <MosaicIcon size={10} />,
    label: "Retouch Tools (O)",
  },
  {
    type: "marker",
    icon: <Star size={13} />,
    iconSmall: <Star size={10} />,
    label: "Marker Tool (U)",
  },
  {
    type: "pen",
    icon: <PenTool size={13} />,
    iconSmall: <PenTool size={10} />,
    label: "Pen Tool (P)",
  },
  {
    type: "text",
    icon: <Type size={13} />,
    iconSmall: <Type size={10} />,
    label: "Text Tool (T)",
  },
  {
    type: "brush",
    icon: <Paintbrush size={13} />,
    iconSmall: <Paintbrush size={10} />,
    label: "Brush Tool (B)",
  },
  {
    type: "eraser",
    icon: <Eraser size={13} />,
    iconSmall: <Eraser size={10} />,
    label: "Eraser Tool (E)",
  },
];

// ─── CraftTriggerButtons ───────────────────────────────────────────────────────

/**
 * CraftTriggerButtons: Tool trigger button group injected into ColorOptions CRAFT_SLOT
 *
 * Renders three buttons: [📝 Text] [🖌️ Brush] [🧹 Eraser] using FancyGroup.
 * Button click calls setCraft command to toggle tool. Click again to deactivate (toggle behavior).
 * Active status buttons have accent color highlight. A contextual Tooltip shows usage hints
 * when a tool is active.
 */
export const CraftTriggerButtons = React.memo(function CraftTriggerButtons() {
  const { activeCraft, selectCraft } = useCraftTrigger();

  // The retouch trigger shows the LAST USED retouch mode's glyph instead of a
  // fixed mosaic one — the mosaic craft button fronts five sub-modes, and the
  // persisted mode IS the last-used marker (the panel writes it on every
  // switch). Omitted config falls back to 'mosaic' (historical behavior).
  const [craftConfig] = usePluginConfig<CraftDrawerConfig>(CraftDrawerAPI.configKey);
  const lastRetouchMode = normalizeMosaicMode(craftConfig?.mosaicToolMode);
  const LastRetouchIcon = RETOUCH_MODE_ICONS[lastRetouchMode];

  const tipContent =
    activeCraft === "text"
      ? "Drag empty canvas to place text\nClick text to edit · Cmd+drag to move\nEsc to exit"
      : activeCraft === "marker"
        ? "Draw marker on canvas\nTab to cycle marker type\nEsc to exit"
        : activeCraft === "pen"
        ? "Click to place anchors · drag for curves\nClick first anchor or Enter to finish a subpath\nEsc to cancel / exit"
        : activeCraft === "brush"
          ? "Draw on canvas\nEsc to exit"
          : activeCraft === "eraser" || activeCraft === "restore"
              ? "Erase / Restore mask pixels\nTab to toggle eraser ↔ restore\nCmd/Ctrl+click to create new mask\nEsc to exit"
              : activeCraft === "mosaic"
                ? "Paint on canvas to pixelate\nEsc to exit"
                : null;

  // Build FancyGroup items with dynamic icon/tooltip for eraser restore sub-mode
  const groupItems: FancyGroupItem[] = CRAFT_BUTTONS.map((btn) => {
    const isActive =
      activeCraft === btn.type ||
      (btn.type === "eraser" && activeCraft === "restore");
    const isRestoreOnEraser =
      btn.type === "eraser" && activeCraft === "restore";
    // Retouch trigger icon follows the last-used retouch mode (see above).
    const displayIcon =
      btn.type === "mosaic" ? <LastRetouchIcon size={13} /> : isRestoreOnEraser ? <Undo2 size={13} /> : btn.icon;
    const tooltipText = isRestoreOnEraser ? "Restore Mode (Tab)" : btn.label;

    return {
      key: btn.type,
      icon: displayIcon,
      tooltip: tooltipText,
      onClick: () => selectCraft(btn.type),
      active: isActive,
    };
  });

  return (
    <Tooltip
      content={tipContent || ""}
      position="bottom"
      align={
        activeCraft === "text"
          ? "start"
          : activeCraft === "eraser" || activeCraft === "restore"
            ? "end"
            : "center"
      }
      alwaysShow={!!tipContent}
      showOnHover={false}
      uppercase={false}
      display="inline-flex"
      className="!whitespace-normal text-left"
    >
      <FancyGroup
        size="xs"
        items={groupItems}
        highlighted={activeCraft != null}
      />
    </Tooltip>
  );
});

// ─── CraftPanelButtonGroup ─────────────────────────────────────────────────────

/**
 * CraftPanelButtonGroup: Button group [T] [B] [E] at the header of CraftDrawer panel.
 *
 * Thin adapter over the generic `ActionGroup` widget. Two domain concerns
 * this wrapper handles that ActionGroup doesn't need to know about:
 *
 *   1. `getButtonState` — mapping (activeCraft, layer type) to the tri-state
 *      `active | inferred | default` shape ActionGroup expects. `restore`
 *      counts as `active` on the eraser button (Tab toggles the sub-mode).
 *   2. Dynamic icon — when eraser is in `restore` sub-mode, its icon flips
 *      to Undo2 to hint "next click undoes the mask erase". We compute this
 *      per render and pass the resulting node in as the item's `icon`, so
 *      ActionGroup stays a pure presentational widget with no knowledge of
 *      Craft-specific state.
 *   3. Dynamic label — same eraser/restore sub-mode swap: the tooltip
 *      changes from "Eraser Tool (E)" to "Restore Mode (Tab)".
 *
 * State model is strictly two-state (`active` vs default). Note that `restore`
 * is a sub-mode of eraser (Tab toggles between them), so when `activeCraft`
 * is `'restore'` the Eraser button still reads as active. Earlier drafts
 * had a third "inferred" state (dot indicator) that lit up when the layer
 * type matched a tool but no tool was active — that hint was removed along
 * with AdjustmentDrawer's equivalent, because users found the dot noisy
 * and never asked for it. If you need to bring it back for one drawer,
 * add it opt-in on the widget rather than resurrecting a shared tri-state
 * default.
 */
const CraftPanelButtonGroup = React.memo(function CraftPanelButtonGroup() {
  const { activeCraft, handleButtonClick } = useCraftButtonGroup();
  const { inferredCraft } = useCraftDrawer();
  // The retouch entry follows the LAST USED retouch mode's glyph (same rule
  // as the toolbar trigger above): the persisted mode IS the last-used
  // marker; omitted config falls back to 'mosaic'.
  const [craftConfig] = usePluginConfig<CraftDrawerConfig>(CraftDrawerAPI.configKey);
  const LastRetouchIconSmall = RETOUCH_MODE_ICONS[normalizeMosaicMode(craftConfig?.mosaicToolMode)];

  // Assemble items per render. Cheap (a few entries) and the icon/label swap
  // for eraser-in-restore-mode is a pure function of activeCraft, so any
  // memoization would just move the branch elsewhere without saving work.
  const items: ActionGroupItem<CraftType>[] = CRAFT_BUTTONS.map((btn) => {
    const isRestoreOnEraser =
      btn.type === "eraser" && activeCraft === "restore";
    const active =
      activeCraft === btn.type ||
      (btn.type === "eraser" && activeCraft === "restore");
    // Opt-in third state: the inferred panel's owning tool lights up with
    // the inverted scheme — "this button owns the panel, but is not
    // engaged". Clicking it activates the tool (normal select path).
    const inferred = !active && inferredCraft === btn.type;
    return {
      key: btn.type,
      // Dynamic icon: swap Eraser → Undo2 when we're in restore sub-mode,
      // and the retouch entry → the last-used retouch mode's glyph.
      // ActionGroup takes any ReactNode, so we build the node here.
      icon: btn.type === "mosaic"
        ? <LastRetouchIconSmall size={10} />
        : isRestoreOnEraser ? <Undo2 size={10} /> : btn.iconSmall,
      // Dynamic label: mirror the icon swap so the tooltip stays truthful.
      label: isRestoreOnEraser ? "Restore Mode (Tab)" : btn.label,
      active,
      // Engaged craft wears the inverted chip — the strong ownership signal.
      activeTone: active ? ('inverted' as const) : undefined,
      inferred,
    };
  });

  return <ActionGroup items={items} onSelect={handleButtonClick} />;
});

// ─── CraftDrawerComponent ──────────────────────────────────────────────────────

/**
 * CraftDrawerComponent: Unified sidebar panel for craft tools
 *
 * Automatically switches content panel (mutually exclusive) based on activeCraft signal + currently selected layer type:
 * - activeCraft='text' → TextPanel
 * - activeCraft='brush'|'eraser' → BrushPanel
 * - activeCraft=null && layer.type='text' -> TextPanel (inferred)
 * - activeCraft=null && mosaic-stamped paint layer -> RetouchPanel (inferred)
 * - activeCraft=null && brush-stamped paint layer -> BrushPanel (inferred)
 * - activeCraft=null && unstamped paint layer (e.g. baked text) -> generic tip
 * - activeCraft=null && marker layer selected -> MarkerPanel (inferred)
 * - others -> generic tip
 */
export const CraftDrawerComponent = React.memo(function CraftDrawerComponent() {
  const { activeCraft, inferredCraft } = useCraftDrawer();
  const { actions } = useEditorServices();

  const handleOpenSettings = React.useCallback(() => {
    actions.setStateSignal(SettingsPanelAPI.signals.tab, "Fonts");
    actions.setStateSignal(SettingsPanelAPI.signals.open, true);
  }, [actions]);

  // Reset lives in the header SplitButton's menu (AdjustmentDrawer/Effects
  // precedent) and only means something for the brush family posture — the
  // picker card's brush is per-posture, so the reset targets THAT posture's
  // active brush (clears its tuned entry and backfills factory defaults).
  const craftForReset = activeCraft ?? inferredCraft;
  const isBrushFamily =
    craftForReset === 'brush' || craftForReset === 'eraser' || craftForReset === 'restore';
  const brushLibrary = useBrush(craftForReset);

  // Effective panel owner: an explicitly active tool wins; with no tool
  // active, the selected layer's LayerKind `ui` inference fills in (null on
  // both → placeholder). eraser/restore share the brush panel — encoded as
  // table data, not an ||-chain. Brush strokes commit as vector layers
  // (inferring no panel) and no code path stamps 'brush' onto a paint layer,
  // so those three only ever arrive via an ACTIVE tool.
  const PANEL_FOR_CRAFT: Partial<Record<CraftType, React.ComponentType>> = {
    text: TextPanel,
    marker: MarkerPanel,
    mosaic: RetouchPanel,
    pen: PenPanel,
    brush: BrushPanel,
    eraser: BrushPanel,
    restore: BrushPanel,
  };
  const ActivePanel: React.ComponentType | undefined =
    (activeCraft ?? inferredCraft) !== null
      ? PANEL_FOR_CRAFT[(activeCraft ?? inferredCraft) as CraftType]
      : undefined;

  return (
    <div className="flex flex-col gap-2 px-2 pt-1 pb-1">
      <DrawerHeader
        icon={
          <CraftDrawerIcon
            size={12}
            className="text-indigo-600 dark:text-indigo-400"
          />
        }
        title={
          <span className="text-[10px] font-black uppercase tracking-[0.15em] text-[var(--text-muted)]">
            Drawing
          </span>
        }
        actions={
          <>
            <CraftPanelButtonGroup />
            <SplitButton
              icon={<Settings size={12} />}
              tooltipPosition="left"
              tooltip="Font Settings"
              onClick={handleOpenSettings}
              // The reset menu item only exists for the brush family posture;
              // for other panels the chevron is inert (settings is primary-only).
              secondaryDisabled={!isBrushFamily}
              dropdownOptions={
                isBrushFamily
                  ? [{ label: 'Reset to defaults', value: 'reset-brush', icon: <ResetIcon size={10} /> }]
                  : []
              }
              onDropdownSelect={(value) => {
                if (value === 'reset-brush') brushLibrary.resetActive();
              }}
            />
          </>
        }
        actionsClassName="gap-1.5"
      />

      {ActivePanel && (
        <motion.div layout="position" className="flex flex-col">
          <ActivePanel />
        </motion.div>
      )}

      {!ActivePanel && (
        <motion.div
          layout="position"
          className="flex flex-col bg-[var(--bg-stage)] p-4 rounded-xl border border-[var(--border-subtle)] items-center justify-center py-8 text-center gap-2"
        >
          <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-widest">
            No Tool Active
          </span>
          <span className="text-[9px] text-[var(--text-muted)] tracking-tight">
            Press{" "}
            <kbd className="px-1.5 py-0.5 bg-[var(--bg-panel)] border border-[var(--border-subtle)] rounded-md text-[8px] font-bold shadow-sm">
              T
            </kbd>{" "}
            for Text,{" "}
            <kbd className="px-1.5 py-0.5 bg-[var(--bg-panel)] border border-[var(--border-subtle)] rounded-md text-[8px] font-bold shadow-sm">
              B
            </kbd>{" "}
            for Brush,{" "}
            <kbd className="px-1.5 py-0.5 bg-[var(--bg-panel)] border border-[var(--border-subtle)] rounded-md text-[8px] font-bold shadow-sm">
              E
            </kbd>{" "}
            for Eraser,{" "}
            <kbd className="px-1.5 py-0.5 bg-[var(--bg-panel)] border border-[var(--border-subtle)] rounded-md text-[8px] font-bold shadow-sm">
              M
            </kbd>{" "}
            for Mosaic, or{" "}
            <kbd className="px-1.5 py-0.5 bg-[var(--bg-panel)] border border-[var(--border-subtle)] rounded-md text-[8px] font-bold shadow-sm">
              R
            </kbd>{" "}
            for Restore.
          </span>
        </motion.div>
      )}
    </div>
  );
});
