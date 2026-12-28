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
  useEditorState,
  useEditorServices,
  usePluginList,
} from "@opengpex/editor/core/context";
import { BuiltPlugin, EditorData } from "@opengpex/editor/core/types";
import {
  activeMemberUidOf,
  BarEntry,
  collectDrawerGroups,
  closeDrawerUid,
  entriesToOrderIds,
  openDrawerUid,
  resolveBarEntries,
} from "@opengpex/editor/core/helpers/drawer";
import { DrawerGroup } from "./DrawerGroup";
import { DrawerGroupTabs } from "./DrawerGroupTabs";
import { DrawerItem } from "./DrawerItem";
import { DrawerPanel } from "./DrawerPanel";
import { getWorkspaceStyles } from "../../Workspace.styles";
import {
  AnimatePresence,
  motion,
  Reorder,
  useDragControls,
} from "framer-motion";
import { useLayout } from "../../LayoutContext";
import { WORKSPACE_GEOMETRY } from "../../Workspace.styles";
import { useDrawerReveal } from "../../hooks/useDrawerReveal";
import { presets } from "@opengpex/editor/core/helpers/preferences";

/**
 * Fallback panel width for drawer plugins that declare no preferredWidth.
 * Plugin-declared widths always win; this only replaces the previous hard
 * 320 default so the compact workspace setting can take effect.
 */
function panelWidthFallback(ui: EditorData["ui"]): number {
  return ui.drawerWidthMode === "compact"
    ? WORKSPACE_GEOMETRY.PANEL_WIDTH_COMPACT
    : WORKSPACE_GEOMETRY.PANEL_WIDTH_NORMAL;
}

export default function DrawerBar({
  side = "right",
}: {
  side?: "left" | "right";
}) {
  const { state } = useEditorState();
  const { actions, plugins } = useEditorServices();
  const { ui } = state;
  const pluginList = usePluginList();
  const styles = getWorkspaceStyles(true, ui.theme.config.insets, ui.isToolMenuPinned);

  const { registerSlot, unregisterSlot, cornerBlocks } = useLayout();

  React.useEffect(() => {
    registerSlot({
      id: `drawerbar-${side}`,
      role: side === "left" ? "LEFT_PUSH" : "RIGHT_PUSH",
      width: WORKSPACE_GEOMETRY.DRAWER_BAR_WIDTH,
      height: 0,
    });
    return () => unregisterSlot(`drawerbar-${side}`);
  }, [side, registerSlot, unregisterSlot]);

  // 1. Resolve the bar layout: standalone drawer entries and folded group
  // entries (membership = plugin slot pointing at a declared group slot).
  // Declared drawer groups (internal preset — code-declared, not surfaced
  // in the Preferences panel). presets.get is O(1) and returns the stable
  // defaults reference.
  const drawerGroups = presets.get("DRAWER_GROUPS");
  const groupSlots = React.useMemo(
    () => new Set<string>(drawerGroups.map((d) => d.slot)),
    [drawerGroups]
  );

  const drawerBarPlugins = React.useMemo(() => {
    return pluginList.filter((p) => {
      const isDrawerBarPlugin =
        p.slot === "SIDE_BAR" ||
        groupSlots.has(p.slot) ||
        p.contributions?.ui?.some((c) => c.slot === "SIDE_BAR");
      if (!isDrawerBarPlugin) return false;

      // Visibility policy check (syncs with PluginSlot.tsx logic)
      return plugins.isPluginVisible(p, {
        hasActiveFrame: !!state.activeFrameId,
      });
    });
  }, [pluginList, plugins, state.activeFrameId, groupSlots]);

  // Legacy persisted format (a flat array = all-right column) is normalized
  // here so the resolver always sees the two-sided shape.
  const normalizedOrder = React.useMemo(() => {
    if (Array.isArray(ui.sidebarOrder)) {
      return { left: [] as string[], right: ui.sidebarOrder };
    }
    return ui.sidebarOrder || { left: [], right: [] };
  }, [ui.sidebarOrder]);

  const applyGroupMemberOrder = (
    groupSlot: string,
    members: BuiltPlugin[],
  ): BuiltPlugin[] => {
    const saved = ui.drawerGroupOrder?.[groupSlot];
    if (!saved || saved.length === 0) return members;
    const byUid = new Map(members.map((m) => [m.uid, m]));
    const ordered: BuiltPlugin[] = [];
    for (const uid of saved) {
      const m = byUid.get(uid);
      if (m) {
        ordered.push(m);
        byUid.delete(uid);
      }
    }
    for (const m of byUid.values()) ordered.push(m);
    return ordered;
  };

  const handleGroupMembersReorder = (groupSlot: string, nextUids: string[]) => {
    actions.updateUI({
      drawerGroupOrder: {
        ...(ui.drawerGroupOrder || {}),
        [groupSlot]: nextUids,
      },
    });
  };

  const barEntries = React.useMemo(
    () => resolveBarEntries(side, normalizedOrder, drawerBarPlugins, drawerGroups),
    [side, normalizedOrder, drawerBarPlugins, drawerGroups]
  );

  // Group membership for the open/close verbs. Built from the visible list:
  // invisible members cannot be activated and never render.
  const groupInstances = React.useMemo(
    () => collectDrawerGroups(drawerGroups, drawerBarPlugins),
    [drawerBarPlugins, drawerGroups]
  );

  // [REFACTOR-Step1] Aggregate slot for the currently expanded drawer panels on this side.
  // Width = DrawerBar self width (40px) + max(preferredWidth) among active panels on this side,
  // so that LayoutProvider's safeRect (and downstream insets) avoids being occluded by the panel.
  // Registered as a SINGLE aggregated slot (`drawerbar-active-${side}`) to avoid scattered
  // register/unregister races when multiple panels open/close simultaneously.
  const activePanelMaxWidth = React.useMemo(() => {
    const ids = ui.activeSidebarIds || [];
    const widthOf = (plugin: BuiltPlugin) => {
      const raw = plugin.initialConfig?.preferredWidth;
      return typeof raw === "number" && raw > 0 ? raw : panelWidthFallback(ui);
    };
    let maxWidth = 0;
    for (const entry of barEntries) {
      if (entry.kind === "plugin") {
        if (!ids.includes(entry.plugin.uid)) continue;
        maxWidth = Math.max(maxWidth, widthOf(entry.plugin));
      } else {
        // The group panel hosts its ACTIVE member (last occurrence wins for
        // dirty multi-member state); that member's width drives the slot.
        const activeUid = activeMemberUidOf(ids, entry.members);
        const member = activeUid
          ? entry.members.find((m) => m.uid === activeUid)
          : null;
        if (member) maxWidth = Math.max(maxWidth, widthOf(member));
      }
    }
    return maxWidth;
  }, [barEntries, ui]);

  React.useEffect(() => {
    const slotId = `drawerbar-active-${side}`;
    if (activePanelMaxWidth > 0) {
      registerSlot({
        id: slotId,
        role: side === "left" ? "LEFT_PUSH" : "RIGHT_PUSH",
        width: WORKSPACE_GEOMETRY.DRAWER_BAR_WIDTH + activePanelMaxWidth,
        height: 0,
      });
    } else {
      unregisterSlot(slotId);
    }
    return () => unregisterSlot(slotId);
  }, [side, activePanelMaxWidth, registerSlot, unregisterSlot]);

  // 2. Auto-reveal engine — only for plugins actually rendered on this side
  // (standalone entries plus members folded into group entries). The full
  // rendered-uid set also bounds the reveal engine's sibling refill to
  // drawers the user can actually see.
  const { revealPlugins, renderedUids } = React.useMemo(() => {
    const renderedUids = new Set<string>();
    for (const entry of barEntries) {
      if (entry.kind === "plugin") renderedUids.add(entry.plugin.uid);
      else for (const m of entry.members) renderedUids.add(m.uid);
    }
    const revealPlugins = drawerBarPlugins.filter(
      (p) => renderedUids.has(p.uid) && !!p.autoReveal
    );
    return { revealPlugins, renderedUids };
  }, [barEntries, drawerBarPlugins]);
  const { markUserEngaged } = useDrawerReveal(
    revealPlugins,
    state,
    actions,
    renderedUids,
    groupInstances
  );

  // 3. Interaction handling
  const clickTimer = React.useRef<NodeJS.Timeout | null>(null);
  const isDraggingRef = React.useRef(false);
  // Same-target double-click detection: the 250ms window only produces an
  // isolate when BOTH clicks land on the same id. A different id inside the
  // window settles the first click's toggle immediately and starts a fresh
  // single-click flow for the new id (previously: fast A→B misjudged as a
  // double click and isolated B).
  const lastClickIdRef = React.useRef<string | null>(null);
  const pendingSettleRef = React.useRef<(() => void) | null>(null);

  const handleCollapse = (id: string) => {
    React.startTransition(() => {
      actions.updateUI({
        activeSidebarIds: closeDrawerUid(ui.activeSidebarIds || [], id, groupInstances),
      });
    });
  };

  const handleIsolate = (id: string) => {
    // Same-side id set spans standalone entries AND folded group members, so
    // isolating a standalone drawer still closes an expanded group member and
    // vice versa (group members are rendered panels on this side too).
    const currentSideIds = new Set<string>();
    for (const entry of barEntries) {
      if (entry.kind === "plugin") currentSideIds.add(entry.plugin.uid);
      else for (const m of entry.members) currentSideIds.add(m.uid);
    }
    const otherSideActiveIds = (ui.activeSidebarIds || []).filter(
      (activeId) => !currentSideIds.has(activeId)
    );
    React.startTransition(() => {
      actions.updateUI({
        activeSidebarIds: openDrawerUid(otherSideActiveIds, id, groupInstances),
      });
    });
  };

  const handleCombinedClick = (
    id: string,
    e: React.MouseEvent,
    allowToggleOff = true,
  ) => {
    e.stopPropagation();

    // If dragging, ignore clicks
    if (isDraggingRef.current) return;

    const settleToggle = (targetId: string) => {
      const currentIds = ui.activeSidebarIds || [];
      actions.updateUI({
        // allowToggleOff=false (group tab strip): an already-active member
        // stays active — the open verb is idempotent, so a tab click never
        // closes the group panel; only the double-click isolate can.
        activeSidebarIds:
          currentIds.includes(targetId) && allowToggleOff
            ? closeDrawerUid(currentIds, targetId, groupInstances)
            : openDrawerUid(currentIds, targetId, groupInstances),
      });
    };

    if (clickTimer.current) {
      clearTimeout(clickTimer.current);
      clickTimer.current = null;

      if (lastClickIdRef.current === id) {
        // Same target inside the window — genuine double click: isolate.
        pendingSettleRef.current = null;
        lastClickIdRef.current = null;
        handleIsolate(id);
        return;
      }
      // Different target: settle the first click's toggle immediately, then
      // run this click through the standard single-click flow below.
      pendingSettleRef.current?.();
      pendingSettleRef.current = null;
    }

    // First (or restarted) click: arm the settle for 250ms out.
    lastClickIdRef.current = id;
    pendingSettleRef.current = () => settleToggle(id);
    clickTimer.current = setTimeout(() => {
      pendingSettleRef.current?.();
      pendingSettleRef.current = null;
      lastClickIdRef.current = null;
      clickTimer.current = null;
    }, 250);
  };

  const handleReorder = (newEntries: BarEntry<BuiltPlugin>[]) => {
    const currentOrder = Array.isArray(ui.sidebarOrder)
      ? { left: [], right: ui.sidebarOrder }
      : ui.sidebarOrder || { left: [], right: [] };

    // Materialized fold: group entries collapse to their slot string and bare
    // member uids never persist into the order array.
    actions.updateUI({
      sidebarOrder: {
        ...currentOrder,
        [side]: entriesToOrderIds(newEntries),
      },
    });
  };

  const switchPluginSide = (pluginUid: string, e?: React.MouseEvent) => {
    e?.stopPropagation();
    let leftOrder = Array.isArray(ui.sidebarOrder)
      ? []
      : ui.sidebarOrder?.left || [];
    let rightOrder = Array.isArray(ui.sidebarOrder)
      ? ui.sidebarOrder
      : ui.sidebarOrder?.right || [];

    if (side === "left") {
      leftOrder = leftOrder.filter((id: string) => id !== pluginUid);
      rightOrder = [...rightOrder, pluginUid];
    } else {
      rightOrder = rightOrder.filter((id: string) => id !== pluginUid);
      leftOrder = [...leftOrder, pluginUid];
    }

    actions.updateUI({
      sidebarOrder: { left: leftOrder, right: rightOrder },
    });
  };

  // Moves the GROUP slot entry (not a member uid) to the far end of the
  // other side, stripping bare member uids from both arrays (materialized fold).
  const switchGroupSide = (
    groupSlot: string,
    members: BuiltPlugin[],
    e?: React.MouseEvent,
  ) => {
    e?.stopPropagation();
    const memberUids = new Set(members.map((m) => m.uid));
    const strip = (ids: string[]) =>
      ids.filter((id) => id !== groupSlot && !memberUids.has(id));
    const leftOrder = strip(normalizedOrder.left);
    const rightOrder = strip(normalizedOrder.right);
    actions.updateUI({
      sidebarOrder:
        side === "left"
          ? { left: leftOrder, right: [...rightOrder, groupSlot] }
          : { left: [...leftOrder, groupSlot], right: rightOrder },
    });
  };

  const drawerBarClass = `${styles.drawerBar.className} ${
    side === "left"
      ? ui.isToolMenuPinned
        ? ""
        : "left-2"
      : "right-2"
  } border-[var(--border-subtle)]`;

  const customStyle =
    side === "left" && ui.isToolMenuPinned
      ? {
          ...styles.drawerBar.style,
          left: `${WORKSPACE_GEOMETRY.TOOL_MENU_WIDTH + 8}px`,
        }
      : styles.drawerBar.style;

  // Semantic bar-level activity state (any expanded panel OR any hover-
  // expanded group dock on this side). Exposed via `data-drawer-active` on
  // the bar root so overlays (e.g. Onboarding SpotlightBubble) observe an
  // explicit contract instead of sniffing inline widths or polling.
  const [hoveredGroupSlots, setHoveredGroupSlots] = React.useState<string[]>([]);
  const handleGroupHoverChange = React.useCallback(
    (groupSlot: string, expanded: boolean) => {
      setHoveredGroupSlots((prev) => {
        const has = prev.includes(groupSlot);
        if (expanded === has) return prev;
        return expanded
          ? [...prev, groupSlot]
          : prev.filter((s) => s !== groupSlot);
      });
    },
    [],
  );
  const isBarActive = activePanelMaxWidth > 0 || hoveredGroupSlots.length > 0;

  return (
    <div
      className={drawerBarClass}
      style={customStyle}
      data-drawer-bar={side}
      data-drawer-active={isBarActive ? "true" : undefined}
    >
      {/* Full-height vertical scrolling container, does not block events in inactive areas */}
      <div
        className={`absolute top-0 -bottom-4 w-[100vw] overflow-y-auto scrollbar-hide pointer-events-none z-[900] ${side === "left" ? "left-0" : "right-0"}`}
      >
        {/* Top: dynamic placeholder, automatically avoids corner blocking areas (such as expanded XTEND_SLOT) */}
        <div
          className="shrink-0 transition-all duration-300 ease-out"
          style={{
            height: `${Math.max(34, side === "right" ? cornerBlocks.topRight : cornerBlocks.topLeft)}px`,
          }}
        />

        {/* Drag sort container */}
        <Reorder.Group
          axis="y"
          values={barEntries}
          onReorder={handleReorder}
          className={`flex-1 flex flex-col w-full pt-6 pointer-events-none gap-3 ${side === "left" ? "items-start" : "items-end"}`}
        >
          {barEntries.map((entry) => {
            if (entry.kind === "plugin") {
              const { plugin } = entry;
              const isActive = (ui.activeSidebarIds || []).includes(plugin.uid);
              const panelWidth =
                (plugin.initialConfig?.preferredWidth as number | undefined) ||
                panelWidthFallback(ui);
              return (
                <DrawerEntrySlot
                  key={plugin.uid}
                  reorderValue={entry}
                  isActive={isActive}
                  overflowVisibleWhenCollapsed={false}
                  side={side}
                  isDraggingRef={isDraggingRef}
                  renderCollapsed={(dragControls) => (
                    <DrawerItem
                      plugin={plugin}
                      busy={plugins.isBusy(plugin.uid)}
                      side={side}
                      styles={styles}
                      dragControls={dragControls}
                      onClick={(e) => handleCombinedClick(plugin.uid, e)}
                    />
                  )}
                  renderExpanded={(dragControls, onMeasuredHeight) => (
                    <DrawerPanel
                      plugin={plugin}
                      side={side}
                      styles={styles}
                      panelWidth={panelWidth}
                      dragControls={dragControls}
                      isDraggingRef={isDraggingRef}
                      onSwitchSide={(e) => switchPluginSide(plugin.uid, e)}
                      onCollapse={() => handleCollapse(plugin.uid)}
                      onIsolate={() => handleIsolate(plugin.uid)}
                      onUserEngaged={() => markUserEngaged(plugin.uid)}
                      onMeasuredHeight={onMeasuredHeight}
                    />
                  )}
                />
              );
            }

            const orderedMembers = applyGroupMemberOrder(
              entry.group.slot,
              entry.members,
            );
            const orderedEntry =
              orderedMembers === entry.members
                ? entry
                : { ...entry, members: orderedMembers };
            const activeUid = activeMemberUidOf(
              ui.activeSidebarIds || [],
              orderedMembers,
            );
            const activeMember =
              activeUid !== null
                ? orderedMembers.find((m) => m.uid === activeUid) ?? null
                : null;
            const panelWidth =
              (activeMember?.initialConfig?.preferredWidth as number | undefined) ||
              panelWidthFallback(ui);
            const handleAnchorClick = (e: React.MouseEvent) => {
              const target = orderedMembers[0]?.uid;
              if (target) handleCombinedClick(target, e);
            };
            return (
              <DrawerEntrySlot
                key={entry.group.slot}
                reorderValue={entry}
                isActive={activeMember !== null}
                overflowVisibleWhenCollapsed={true}
                side={side}
                isDraggingRef={isDraggingRef}
                renderCollapsed={(dragControls, isDragging) => (
                  <DrawerGroup
                    entry={orderedEntry}
                    side={side}
                    styles={styles}
                    dragControls={dragControls}
                    isDragging={isDragging}
                    isDraggingRef={isDraggingRef}
                    isBusy={(uid) => plugins.isBusy(uid)}
                    onAnchorClick={handleAnchorClick}
                    onMemberClick={(uid, e) => handleCombinedClick(uid, e)}
                    onHoverChange={(expanded) =>
                      handleGroupHoverChange(entry.group.slot, expanded)
                    }
                  />
                )}
                renderExpanded={(dragControls, onMeasuredHeight) =>
                  activeMember && (
                    <DrawerPanel
                      plugin={activeMember}
                      side={side}
                      styles={styles}
                      panelWidth={panelWidth}
                      dragControls={dragControls}
                      isDraggingRef={isDraggingRef}
                      header={
                        <DrawerGroupTabs
                          members={orderedMembers}
                          activeUid={activeUid}
                          onTabClick={(uid, e) =>
                            // allowToggleOff=false: clicking the already-active
                            // tab keeps the group panel open; double click still
                            // isolates via the shared timer.
                            handleCombinedClick(uid, e, false)
                          }
                          onReorder={(nextUids) =>
                            handleGroupMembersReorder(entry.group.slot, nextUids)
                          }
                        />
                      }
                      onSwitchSide={(e) =>
                        switchGroupSide(entry.group.slot, orderedMembers, e)
                      }
                      onCollapse={() => {
                        if (activeUid) handleCollapse(activeUid);
                      }}
                      onIsolate={() => {
                        if (activeUid) handleIsolate(activeUid);
                      }}
                      onUserEngaged={() => markUserEngaged(activeUid ?? "")}
                      onMeasuredHeight={onMeasuredHeight}
                    />
                  )
                }
              />
            );
          })}
        </Reorder.Group>
      </div>

      {/* Bottom: settings button */}
      {/* <div className={styles.drawerBarFooterItem.className} onClick={() => {}} title="Settings">
      <Settings size={20} className="text-[var(--text-muted)] group-hover:text-[var(--text-main)] transition-colors" />
      </div> */}
    </div>
  );
}

/**
 * Shared Reorder.Item + height-transition wrapper for every DrawerBar entry.
 * Lives directly in DrawerBar so dragControls and measuredHeight stay local
 * with zero extra context, letting DrawerBar compose DrawerItem,
 * DrawerGroup, DrawerGroupTabs and DrawerPanel directly.
 */
function DrawerEntrySlot({
  reorderValue,
  isActive,
  overflowVisibleWhenCollapsed,
  side,
  isDraggingRef,
  renderCollapsed,
  renderExpanded,
}: {
  reorderValue: BarEntry;
  isActive: boolean;
  overflowVisibleWhenCollapsed: boolean;
  side: "left" | "right";
  isDraggingRef: React.RefObject<boolean>;
  renderCollapsed: (
    dragControls: ReturnType<typeof useDragControls>,
    isDragging: boolean,
  ) => React.ReactNode;
  renderExpanded: (
    dragControls: ReturnType<typeof useDragControls>,
    onMeasuredHeight: (height: number) => void,
  ) => React.ReactNode;
}) {
  const dragControls = useDragControls();
  const [measuredHeight, setMeasuredHeight] = React.useState<number>(34);
  const [isClosing, setIsClosing] = React.useState(false);
  const [isOpening, setIsOpening] = React.useState(false);
  const [prevActive, setPrevActive] = React.useState(isActive);
  const [isDragging, setIsDragging] = React.useState(false);

  if (isActive !== prevActive) {
    setPrevActive(isActive);
    if (isActive) {
      setIsOpening(true);
      setIsClosing(false);
    } else {
      setIsClosing(true);
      setIsOpening(false);
    }
  }

  return (
    <Reorder.Item
      value={reorderValue}
      layout="position"
      dragControls={dragControls}
      dragListener={false}
      onDragStart={() => {
        setIsDragging(true);
        if (isDraggingRef.current !== undefined) isDraggingRef.current = true;
      }}
      onDragEnd={() => {
        setTimeout(() => {
          setIsDragging(false);
        }, 300); // Keep zIndex raised through the snap-back layout animation
        setTimeout(() => {
          if (isDraggingRef.current !== undefined)
            isDraggingRef.current = false;
        }, 100);
      }}
      // Container-local stacking, relative to sibling Reorder.Items inside the
      // DrawerBar container (spec: local values registered in the zIndex guard
      // whitelist). `isolate` turns every item into its own stacking context
      // so an open panel's local zIndex (900) cannot escape its item, and the
      // dragged item takes 1000 for the 300ms snap-back window.
      className={`w-full flex shrink-0 relative pointer-events-none isolate ${
        isDragging ? "z-[1000]!" : isActive ? "z-[900]!" : ""
      }`}
      style={{ overflow: "visible" }}
    >
      <motion.div
        animate={{ height: isActive ? "auto" : 34 }}
        transition={{ duration: 0.3, ease: "easeInOut" }}
        onAnimationComplete={() => {
          if (isClosing) setIsClosing(false);
          if (isOpening) setIsOpening(false);
        }}
        className="w-full relative"
        style={{
          overflow: overflowVisibleWhenCollapsed
            ? isClosing
              ? "hidden"
              : "visible"
            : isActive
              ? "visible"
              : "hidden",
          height: isOpening
            ? 34
            : isActive
              ? "auto"
              : isClosing
                ? measuredHeight
                : 34,
        }}
      >
        <AnimatePresence>
          {!isActive ? (
            <motion.div
              key="pill"
              layout={false}
              initial={{ opacity: 0, scale: 0.8, x: 20 }}
              animate={{ opacity: 1, scale: 1, x: 0 }}
              exit={{ opacity: 0, scale: 0.8, x: 20, position: "absolute" }}
              transition={{ duration: 0.3 }}
              className={`w-full flex ${side === "left" ? "justify-start" : "justify-end"} pointer-events-none`}
            >
              {renderCollapsed(dragControls, isDragging)}
            </motion.div>
          ) : (
            <motion.div
              key="panel"
              layout={false}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0, position: "absolute" }}
              transition={{ duration: 0.3 }}
              className={`w-full flex ${side === "left" ? "justify-start" : "justify-end"} relative pointer-events-none`}
            >
              {renderExpanded(dragControls, setMeasuredHeight)}
            </motion.div>
          )}
        </AnimatePresence>
      </motion.div>
    </Reorder.Item>
  );
}
