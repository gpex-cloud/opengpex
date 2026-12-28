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

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { motion } from "framer-motion";
import {
  Eraser,
  Paintbrush,
  PencilRuler,
  PenTool,
  RotateCcw as ResetIcon,
  Settings,
  Star,
  Type,
  Undo2,
} from "lucide-react";
import {
  PluginContext,
  useEditorServices,
  useEditorState,
  usePluginConfig,
  usePluginList,
} from "@opengpex/editor/core/context";
import { getLayerKind } from "@opengpex/editor/core/layer/kinds";
import type { BuiltPlugin } from "@opengpex/editor/core/types";
import ActionGroup, {
  type ActionGroupItem,
} from "@opengpex/editor/widgets/ActionGroup";
import FancyGroup, {
  type FancyGroupItem,
} from "@opengpex/editor/widgets/FancyGroup";
import SplitButton from "@opengpex/editor/widgets/SplitButton";
import Tooltip from "@opengpex/editor/widgets/Tooltip";
import { DrawerHeader } from "@opengpex/editor/workspace/components/drawer/DrawerPanel";
import { PluginErrorBoundary } from "@opengpex/editor/workspace/components/PluginErrorBoundary";
import { SettingsPanelAPI } from "../../panels/SettingsPanel/protocols";
import { MosaicIcon, RETOUCH_MODE_ICONS } from "@opengpex/editor/icons";
import {
  LEGACY_CRAFT_DRAWER_CONFIG_KEY,
  resolveRetouchConfig,
  type LegacyRetouchFields,
} from "../../overlays/RetouchOverlay/panel/useRetouchPanel";
import {
  RetouchOverlayAPI,
  type RetouchOverlayConfig,
} from "../../overlays/RetouchOverlay/protocols";
import { normalizeRetouchMode } from "../../overlays/RetouchOverlay/stroke/types";
import { CraftContainerAPI, type CraftType } from "./protocols";

// ─── Constants ─────────────────────────────────────────────────────────────────

interface CraftButtonMeta {
  type: CraftType;
  icon: React.ReactNode;
  iconSmall: React.ReactNode;
  label: string;
}

/**
 * Only tools migrated into CraftContainer belong here (clean split from
 * CraftDrawer, which keeps the remaining unmigrated tool buttons).
 */
const CONTAINER_CRAFT_BUTTONS: CraftButtonMeta[] = [
  {
    type: "retouch",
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

const RESETTABLE_CRAFTS = new Set<CraftType>([
  "marker",
  "pen",
  "text",
  "brush",
  "eraser",
  "restore",
  "retouch",
]);

interface ContributedPanel {
  id: string;
  group: string;
  Component: React.ComponentType;
  order: number;
  plugin: BuiltPlugin;
}

// ─── CraftContainerTriggerButtons ──────────────────────────────────────────────

/**
 * CraftContainerTriggerButtons: Tool trigger buttons injected into
 * `ColorOptionsAPI.slots.craft2` for tools migrated into CraftContainer.
 *
 * Uses `FancyGroup` + `Tooltip` matching `CraftDrawer`'s `CraftTriggerButtons`,
 * and dispatches `CraftDrawerAPI.commands.setCraft` so toggle and dual-signal
 * clearing remain atomic.
 */
export const CraftContainerTriggerButtons = React.memo(
  function CraftContainerTriggerButtons() {
    const { state } = useEditorState();
    const { actions } = useEditorServices();

    const activeCraft =
      (state.interaction.signals[CraftContainerAPI.signals.activeCraft] as
        | CraftType
        | null
        | undefined) ?? null;

    // The retouch trigger shows the LAST USED retouch sub-mode's glyph instead
    // of a fixed mosaic glyph. Reads from RetouchOverlay's scoped config slice
    // with read-only legacy CraftDrawer fallback before one-time migration runs.
    const [retouchConfig] = usePluginConfig<RetouchOverlayConfig>(
      RetouchOverlayAPI.configKey,
    );
    const [legacyCraftConfig] = usePluginConfig<LegacyRetouchFields>(
      LEGACY_CRAFT_DRAWER_CONFIG_KEY,
    );
    const effectiveRetouchConfig = resolveRetouchConfig(
      retouchConfig,
      legacyCraftConfig,
    );
    const LastRetouchIcon =
      RETOUCH_MODE_ICONS[
        normalizeRetouchMode(effectiveRetouchConfig.retouchToolMode)
      ];

    const selectCraft = useCallback(
      (craft: CraftType) => {
        actions.executeCommand(CraftContainerAPI.commands.setCraft.uid, {
          craft,
        });
      },
      [actions],
    );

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
                : activeCraft === "retouch"
                  ? "Paint on canvas to retouch\nTab to cycle retouch mode\nEsc to exit"
                  : null;

    const groupItems: FancyGroupItem[] = CONTAINER_CRAFT_BUTTONS.map((btn) => {
      const isRestoreOnEraser =
        btn.type === "eraser" && activeCraft === "restore";
      const isActive = activeCraft === btn.type || isRestoreOnEraser;
      const displayIcon = isRestoreOnEraser ? (
        <Undo2 size={13} />
      ) : btn.type === "retouch" ? (
        <LastRetouchIcon size={13} />
      ) : (
        btn.icon
      );

      return {
        key: btn.type,
        icon: displayIcon,
        tooltip: isRestoreOnEraser ? "Restore Mode (Tab)" : btn.label,
        onClick: () => selectCraft(btn.type),
        active: isActive,
      };
    });

    return (
      <Tooltip
        content={tipContent || ""}
        position="bottom"
        align={
          activeCraft === "eraser" ||
          activeCraft === "restore" ||
          activeCraft === "retouch"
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
  },
);

// ─── CraftContainerButtonGroup ─────────────────────────────────────────────────

/**
 * CraftContainerButtonGroup: Arming button group in CraftContainer's header.
 *
 * Mirrors `CraftDrawer`'s `CraftPanelButtonGroup` (`ActionGroup`), scoped
 * strictly to tools migrated into CraftContainer.
 */
const CraftContainerButtonGroup = React.memo(
  function CraftContainerButtonGroup({
    activeCraft,
    inferredCraft,
  }: {
    activeCraft: CraftType | null;
    inferredCraft: CraftType | null;
  }) {
    const { actions } = useEditorServices();
    const [retouchConfig] = usePluginConfig<RetouchOverlayConfig>(
      RetouchOverlayAPI.configKey,
    );
    const [legacyCraftConfig] = usePluginConfig<LegacyRetouchFields>(
      LEGACY_CRAFT_DRAWER_CONFIG_KEY,
    );
    const effectiveRetouchConfig = resolveRetouchConfig(
      retouchConfig,
      legacyCraftConfig,
    );
    const LastRetouchIconSmall =
      RETOUCH_MODE_ICONS[
        normalizeRetouchMode(effectiveRetouchConfig.retouchToolMode)
      ];

    const handleButtonClick = useCallback(
      (buttonType: CraftType) => {
        actions.executeCommand(CraftContainerAPI.commands.setCraft.uid, {
          craft: buttonType,
        });
      },
      [actions],
    );

    const items: ActionGroupItem<CraftType>[] = CONTAINER_CRAFT_BUTTONS.map(
      (btn) => {
        const isRestoreOnEraser =
          btn.type === "eraser" && activeCraft === "restore";
        const active = activeCraft === btn.type || isRestoreOnEraser;
        const inferred =
          !active && activeCraft == null && inferredCraft === btn.type;
        const displayIcon = isRestoreOnEraser ? (
          <Undo2 size={10} />
        ) : btn.type === "retouch" ? (
          <LastRetouchIconSmall size={10} />
        ) : (
          btn.iconSmall
        );

        return {
          key: btn.type,
          icon: displayIcon,
          label: isRestoreOnEraser ? "Restore Mode (Tab)" : btn.label,
          active,
          activeTone: active ? ("inverted" as const) : undefined,
          inferred,
        };
      },
    );

    return <ActionGroup items={items} onSelect={handleButtonClick} />;
  },
);

// ─── CraftContainerComponent ───────────────────────────────────────────────────

/**
 * CraftContainerComponent: Pure drawer chrome hosting tool-contributed panels.
 *
 * Matches `CraftDrawer`'s layout directly: `DrawerHeader` with the arming
 * `ActionGroup` in `actions`, followed by the active/inferred contributed
 * panel (resolved by `group === 'craft.<tool>'`) with no extra `tablist`.
 */
export const CraftContainerComponent = React.memo(
  function CraftContainerComponent() {
    const { state, activeFrame, activeLayer } = useEditorState();
    const { actions, plugins } = useEditorServices();
    const pluginList = usePluginList();

    const handleOpenFontSettings = useCallback(() => {
      actions.setStateSignal(SettingsPanelAPI.signals.tab, "Fonts");
      actions.setStateSignal(SettingsPanelAPI.signals.open, true);
    }, [actions]);

    const activeCraft =
      (state.interaction.signals[CraftContainerAPI.signals.activeCraft] as
        | CraftType
        | null
        | undefined) ?? null;

    const inferredCraft: CraftType | null = activeLayer
      ? getLayerKind(activeLayer.type).ui(activeLayer)
      : null;

    // Remember the last armed craft so leaving 'craft' mode (for example
    // pressing Space to pan/clip) keeps the panel in a quasi-open inferred
    // state instead of flashing empty.
    const [lastCraft, setLastCraft] = useState<CraftType | null>(null);
    useEffect(() => {
      if (activeCraft != null) {
        setLastCraft(activeCraft);
      }
    }, [activeCraft]);
    const displayInferredCraft = inferredCraft ?? lastCraft;

    const panels = useMemo<ContributedPanel[]>(() => {
      const targetSlot = CraftContainerAPI.slots.panel;
      const result: ContributedPanel[] = [];

      pluginList.forEach((p) => {
        if (!plugins.isPluginVisible(p, { hasActiveFrame: !!activeFrame })) {
          return;
        }

        p.contributions?.ui?.forEach((contrib, index) => {
          if (contrib.slot !== targetSlot) return;
          const id = `${p.uid}-contrib-${index}`;
          result.push({
            id,
            group: contrib.group || id,
            Component: contrib.component,
            order: contrib.order ?? (p.order || 0),
            plugin: p,
          });
        });
      });

      result.sort((a, b) => a.order - b.order);
      return result;
    }, [pluginList, activeFrame, plugins]);

    const effectiveCraft = activeCraft ?? displayInferredCraft;
    const activeEntries = useMemo(() => {
      if (!effectiveCraft) return [];
      const panelGroupCraft =
        effectiveCraft === "restore" ? "eraser" : effectiveCraft;
      const targetGroup = `craft.${panelGroupCraft}`;
      return panels.filter((panel) => panel.group === targetGroup);
    }, [panels, effectiveCraft]);
    const canReset =
      effectiveCraft != null && RESETTABLE_CRAFTS.has(effectiveCraft);
    const isTextCraft = effectiveCraft === "text";
    // Which crafts expose the destructive "Reset all to defaults" row: only
    // those owning a WHOLE-POSTURE ledger to wipe. The brush family (brush /
    // eraser / restore share one panel) wipes the brush tuned ledger; retouch
    // wipes its own retouch account plus the tip-dial config keys. Each
    // owning panel gates the write behind its confirm dialog.
    const supportsResetAll =
      effectiveCraft === "brush" ||
      effectiveCraft === "eraser" ||
      effectiveCraft === "restore" ||
      effectiveCraft === "retouch";

    return (
      <div className="flex flex-col gap-2 px-2 pt-1 pb-1 min-h-0">
        <DrawerHeader
          icon={
            <PencilRuler
              size={18}
              className="text-indigo-600 dark:text-indigo-400"
            />
          }
          title={
            <span className="text-[10px] font-black uppercase tracking-[0.15em] text-[var(--text-muted)]">
              Craft
            </span>
          }
          actions={
            <>
              <CraftContainerButtonGroup
                activeCraft={activeCraft}
                inferredCraft={displayInferredCraft}
              />
              <SplitButton
                icon={<Settings size={12} />}
                tooltipPosition="left"
                tooltip={isTextCraft ? "Font Settings" : "Settings"}
                onClick={isTextCraft ? handleOpenFontSettings : () => {}}
                primaryDisabled={!isTextCraft}
                secondaryDisabled={!canReset}
                dropdownOptions={
                  canReset
                    ? [
                        {
                          label: "Reset to defaults",
                          value: "reset-params",
                          icon: <ResetIcon size={10} />,
                        },
                        ...(supportsResetAll
                          ? [
                              {
                                label: "Reset all brushes",
                                value: "reset-all-params",
                                icon: <ResetIcon size={10} />,
                                // Multi-account tuned-ledger wipe is
                                // destructive — read as a danger row (rose
                                // text + icon via currentColor, shared with
                                // every other destructive menu item).
                                variant: "danger" as const,
                              },
                            ]
                          : []),
                      ]
                    : []
                }
                onDropdownSelect={(value) => {
                  if (!effectiveCraft) return;
                  if (value === "reset-params") {
                    window.dispatchEvent(
                      new CustomEvent(CraftContainerAPI.events.resetPanel, {
                        detail: { craft: effectiveCraft },
                      }),
                    );
                  } else if (value === "reset-all-params") {
                    // scope: "all" — the owning panel (brush family or
                    // retouch) confirms, then wipes the tuned accounts of
                    // every posture it owns (brush + eraser for the brush
                    // family; retouch for the retouch panel).
                    window.dispatchEvent(
                      new CustomEvent(CraftContainerAPI.events.resetPanel, {
                        detail: { craft: effectiveCraft, scope: "all" },
                      }),
                    );
                  }
                }}
              />
            </>
          }
          actionsClassName="gap-1.5"
        />

        {activeEntries.length > 0 ? (
          <div className="flex-1 min-h-0 overflow-y-auto [scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden">
            <motion.div layout="position" className="flex flex-col gap-2">
              {activeEntries.map((entry) => {
                const Component = entry.Component;
                return (
                  <PluginErrorBoundary key={entry.id} pluginId={entry.id}>
                    <React.Suspense fallback={null}>
                      <PluginContext.Provider value={entry.plugin}>
                        <Component />
                      </PluginContext.Provider>
                    </React.Suspense>
                  </PluginErrorBoundary>
                );
              })}
            </motion.div>
          </div>
        ) : (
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
                U
              </kbd>{" "}
              for Marker,{" "}
              <kbd className="px-1.5 py-0.5 bg-[var(--bg-panel)] border border-[var(--border-subtle)] rounded-md text-[8px] font-bold shadow-sm">
                P
              </kbd>{" "}
              for Pen,{" "}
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
                O
              </kbd>{" "}
              for Retouch, or select a tool above.
            </span>
          </motion.div>
        )}
      </div>
    );
  },
);
