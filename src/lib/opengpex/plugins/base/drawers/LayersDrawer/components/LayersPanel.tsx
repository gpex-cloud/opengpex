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

import React, { useEffect, useRef, useMemo, useState } from "react";
import {
  Layers,
  Eye,
  ScanEye,
  CirclePlus,
  ChevronDown,
  Merge,
  FolderPlus,
  Loader2,
  Blend,
} from "lucide-react";
import { Reorder, useDragControls, type DragControls } from "framer-motion";
import {
  usePluginSignals,
  usePluginSelfConfig,
} from "@opengpex/editor/core/context";
import { Layer, Frame } from "@opengpex/editor/core/types";
import ActionButton from "@opengpex/editor/widgets/ActionButton";
import ActionDropdown from "@opengpex/editor/widgets/ActionDropdown";
import { DrawerHeader } from "@opengpex/editor/workspace/components/DrawerHeader";
import { useLayerCommands, useLayerReorderDraft, useMaskEditMonitor, useMergeSelected } from "../hooks";
import { computeClipDisplayMap, computeClipBaseAvailability } from "@opengpex/editor/core/layer/cmask";
import { canMergeBackFragment, countLiveCutFragments } from "@opengpex/editor/core/layer/cut-link";
import { MergeDownIcon, MergeVisibleIcon } from "@opengpex/editor/icons";
import { LayerItem } from "./layer/LayerItem";
import { GroupCollapsedRow, GroupCapLine } from "./layer/LayerGroupItem";
import { LayerPropsBar } from "./LayerPropsBar";
import type { LayersDrawerSignalsMap } from "../commands.d";
import * as P from "../protocols";

interface LayersPanelProps {
  activeFrame: Frame;
  activeLayerId?: string;
  activeLayerHostId?: string;
  onViewSwitch?: (view: string) => void;
}

export function LayersPanel({
  activeFrame,
  activeLayerId,
  activeLayerHostId,
  onViewSwitch,
}: LayersPanelProps) {
  const {
    reorder,
    mergeDown,
    mergeVisible,
    toggleAll,
    isolateSelection,
    addBlankLayerCmd,
    createGroupCmd,
  } = useLayerCommands();

  // Visible-row preference (settings panel → self config): the list's max
  // height derives from the row limit. An absent field falls back to the
  // documented default so pre-config persisted states need no migration.
  const [drawerConfig] = usePluginSelfConfig<P.LayersDrawerConfig>();
  const rowLimit = drawerConfig.visibleRowLimit ?? P.DEFAULT_VISIBLE_ROW_LIMIT;
  const listMaxHeight = rowLimit * P.ROW_PX - P.ROW_GAP_PX;

  // Monitor mask edit exit conditions (tool switch, mode change, mask deletion)
  useMaskEditMonitor();

  // ─── Merge-selected multi-selection (encapsulated in hook) ───────────────────────
  const {
    mergeSelection,
    mergeStatus,
    canMergeSelected,
    merging,
    toggleMergeMark,
    handleMergeSelected,
  } = useMergeSelected(activeFrame);

  // Merge-down and merge-visible in-flight flags. Merge selected's own flag
  // lives in useMergeSelected; the buttons below treat ANY running merge as
  // one document-wide operation (mirroring the command family lock): the
  // running button spins, the other two are disabled, all release together.
  const [mergingDown, setMergingDown] = useState(false);
  const [mergingVisible, setMergingVisible] = useState(false);
  const anyMergeInFlight = merging || mergingDown || mergingVisible;

  // Cut-link liveness for the layer menu: a hole mask counts as a mergeable
  // fragment only while its assocLayerId resolves in the frame. Masks whose
  // fragment is gone are kept content (deletion never heals) and are
  // excluded from the count; Merge Back additionally requires a live source.
  const cutLinkStats = (l: Layer) => {
    const liveFragments = countLiveCutFragments(activeFrame.layers, l);
    const canMergeBack = canMergeBackFragment(activeFrame.layers, l);
    return { canMergeBack, canMergeBackAll: liveFragments > 0, mergeFragmentsCount: liveFragments };
  };

  // Read showSubLayers signal once in parent — pass value to children
  const { showSubLayersSignal } = usePluginSignals<LayersDrawerSignalsMap>();
  const showSubLayers = showSubLayersSignal?.value ?? false;

  // Blend & Opacity section collapse (collapsed by default)
  const [blendCollapsed, setBlendCollapsed] = useState(true);

  const [isScrolling, setIsScrolling] = React.useState(false);
  // While a group expand/collapse animation plays, the list height changes
  // every frame; the browser re-evaluates scrollbar visibility per frame and
  // any intermediate frame that crosses the overflow threshold paints the
  // scrollbar for a single frame ("scrollbar flash"). Suppress scrolling for
  // the animation window so the scrollbar is computed once, on the settled
  // layout. Hidden rows are still clickable-free for 220ms at worst.
  const [collapseAnimGuard, setCollapseAnimGuard] = React.useState(false);
  const scrollTimeout = useRef<NodeJS.Timeout | null>(null);

  const handleScroll = () => {
    if (!isScrolling) setIsScrolling(true);
    if (scrollTimeout.current) clearTimeout(scrollTimeout.current);
    scrollTimeout.current = setTimeout(() => {
      setIsScrolling(false);
    }, 150);
  };

  const hostLayers = useMemo(
    () =>
      activeFrame.layers.order
        .map((id) => activeFrame.layers.byId[id])
        .filter((l) => !l.hostId),
    [activeFrame.layers],
  );

  // Non-group host layers for count display (exclude group layers from user-facing count)
  const nonGroupHostLayers = useMemo(
    () => hostLayers.filter((l) => l.type !== "group"),
    [hostLayers],
  );

  // Top-level display items: host layers that are NOT grouped (no groupId) — includes group layers themselves
  const topLevelLayers = useMemo(
    () => hostLayers.filter((l) => !l.groupId),
    [hostLayers],
  );
  const displayLayers = useMemo(
    () => [...topLevelLayers].reverse(),
    [topLevelLayers],
  );

  // ─── Clipping-mask display derivation ─────────────────────────────────
  // Pure derivation from the bottom-up host list: one pass produces the
  // per-row clip role map, a second the "a legal base exists below" map the
  // context menu needs. activeClipBaseId anchors the active-row highlight to
  // its whole clip run: the active member highlights via its base, the active
  // base highlights itself.
  const clipDisplayMap = useMemo(
    () => computeClipDisplayMap(hostLayers),
    [hostLayers],
  );
  const clipBaseAvailability = useMemo(
    () => computeClipBaseAvailability(hostLayers),
    [hostLayers],
  );
  const activeClipBaseId = useMemo(() => {
    if (!activeLayerId) return undefined;
    const info = clipDisplayMap.get(activeLayerId);
    if (info?.role === "member") return info.baseId;
    if (info?.role === "base") return activeLayerId;
    return undefined;
  }, [clipDisplayMap, activeLayerId]);

  /** Per-row props shared by the top-level list and the group-children path. */
  const rowClipProps = (layer: Layer) => {
    const info = clipDisplayMap.get(layer.id);
    // A row belongs to the active clip run when its run base (its own id for
    // a base row, its baseId for a member row) is the active row's base.
    const rowBaseId = info?.role === "base" ? layer.id : info?.baseId;
    return {
      clipInfo: info,
      isInActiveClipGroup: activeClipBaseId !== undefined && rowBaseId === activeClipBaseId,
      canCreateClipMask: clipBaseAvailability.get(layer.id) === true,
    };
  };

  // Reveal the active layer row on an ACTIVE-LAYER CHANGE driven from outside
  // this panel (the seek path: the animation player selects the target frame's
  // layer). `nearest` is a no-op when the row is already in view, so regular
  // in-panel clicks don't jerk the list; a user scroll in progress takes
  // precedence. Rows carry their layer id as the DOM id (Reorder.Item), and a
  // collapsed-group child has no row yet — that stays unrevealed (GIF frame
  // layers, the seek source, are never grouped).
  const lastActiveScrollRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activeLayerId || activeLayerId === lastActiveScrollRef.current) return;
    lastActiveScrollRef.current = activeLayerId;
    if (isScrolling) return;
    document.getElementById(activeLayerId)?.scrollIntoView({ block: "nearest" });
  }, [activeLayerId, isScrolling]);

  // Group membership map: groupId → child layers (non-host sub-layers excluded)
  const groupChildrenMap = useMemo(() => {
    const map = new Map<string, Layer[]>();
    for (const layer of hostLayers) {
      if (layer.groupId) {
        const existing = map.get(layer.groupId);
        if (existing) existing.push(layer);
        else map.set(layer.groupId, [layer]);
      }
    }
    return map;
  }, [hostLayers]);

  // All group layers — used for "Move to Group" menu options
  const availableGroups = useMemo(
    () =>
      hostLayers
        .filter((l) => l.type === "group")
        .map((l) => ({ id: l.id, name: l.name })),
    [hostLayers],
  );

  // Pre-compute row-number map for O(1) lookups (avoids O(N²) findIndex in
  // render loop). Group layers never render a #N badge, so they are skipped
  // here and do not consume a number either — the badge counts non-group
  // layers only, keeping the sequence gap-free.
  const nonGroupOrdinalMap = useMemo(() => {
    const map = new Map<string, number>();
    let ordinal = 0;
    for (const l of hostLayers) {
      if (l.type === "group") continue;
      map.set(l.id, ordinal++);
    }
    return map;
  }, [hostLayers]);

  // Layer-sized rows available for the min-slot fill: a collapsed group row
  // counts like a layer, but an expanded group's cap line does not — only
  // its child rows do. Otherwise the cap line would eat one placeholder slot.
  const renderedRowCount = useMemo(
    () =>
      displayLayers.reduce((n, l) => {
        if (l.type === "group") {
          if (!(l.collapsed ?? false)) {
            return n + (groupChildrenMap.get(l.id)?.length ?? 0);
          }
        }
        return n + 1;
      }, 0),
    [displayLayers, groupChildrenMap],
  );

  // Pre-compute child layers map for all host layers
  const childLayersMap = useMemo(() => {
    const map = new Map<string, Layer[]>();
    const allLayers = activeFrame.layers.order.map(
      (id) => activeFrame.layers.byId[id],
    );
    for (const layer of allLayers) {
      if (layer.hostId) {
        const existing = map.get(layer.hostId);
        if (existing) {
          existing.push(layer);
        } else {
          map.set(layer.hostId, [layer]);
        }
      }
    }
    return map;
  }, [activeFrame.layers]);

  // Suppress the list scrollbar for the window of a group expand/collapse
  // animation: the browser re-evaluates scrollbar visibility every frame
  // and intermediate animation frames can cross the overflow threshold,
  // painting the scrollbar for a single frame. Started synchronously from
  // the toggle click so the guard is active on the very first committed
  // frame.
  const collapseGuardTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const startCollapseGuard = React.useCallback(() => {
    if (collapseGuardTimerRef.current) clearTimeout(collapseGuardTimerRef.current);
    setCollapseAnimGuard(true);
    collapseGuardTimerRef.current = setTimeout(() => setCollapseAnimGuard(false), 220);
  }, []);

  const {
    renderedDisplayLayers,
    draftChildrenMap,
    markDraggedRow,
    handleReorder,
  } = useLayerReorderDraft(activeFrame.id, displayLayers, groupChildrenMap, reorder);

  // Renders one group-child layer row; shared by the expanded group block.
  const renderChild = (child: Layer) => (
    <LayerItem
      key={child.id}
      layerId={child.id}
      layer={child}
      index={nonGroupOrdinalMap.get(child.id) ?? 0}
      activeFrameId={activeFrame.id}
      canvasSize={activeFrame.canvas}
      isActive={
        child.id === activeLayerId || activeLayerHostId === child.id
      }
      canDelete={hostLayers.length > 1}
      {...cutLinkStats(child)}
      {...rowClipProps(child)}
      isScrolling={isScrolling}
      childLayers={childLayersMap.get(child.id) || emptyChildLayers}
      showSubLayers={showSubLayers}
      isMarked={mergeSelection.includes(child.id)}
      onToggleMarking={toggleMergeMark}
      markedColor={mergeStatus}
      availableGroups={availableGroups}
      onReorderDragStart={markDraggedRow}
    />
  );


  return (
    <div className="flex flex-col gap-2 px-2 pt-1 pb-1 overflow-hidden">
      <DrawerHeader
        icon={<Layers size={12} className="text-indigo-600 dark:text-indigo-400" />}
        title={
          <ActionDropdown
            options={[
              { value: "layers", label: "Layers" },
              { value: "channels", label: "Channels" },
            ]}
            onSelect={(val) => onViewSwitch?.(val)}
            trigger={(isOpen) => (
              <div className="flex items-center gap-1 group cursor-pointer">
                <span className="text-[10px] font-black uppercase tracking-[0.15em] text-[var(--text-main)] group-hover transition-colors">
                  Layers
                </span>
                <span className="text-[9px] font-bold text-[var(--text-muted)] tabular-nums">
                  ({nonGroupHostLayers.length})
                </span>
                <ChevronDown
                  size={10}
                  className={`text-[var(--text-muted)] transition-transform duration-200 group-hover ${isOpen ? "rotate-180" : ""}`}
                />
              </div>
            )}
          />
        }
        leftExtras={
          <div className="flex items-center gap-0.5">
            <ActionButton
              onClick={(e) => {
                e.stopPropagation();
                addBlankLayerCmd?.execute();
              }}
              icon={<CirclePlus size={12} />}
              tooltip="New Layer"
              variant="glass"
              size="sm"
              className="text-[var(--text-muted)] hover:text-emerald-500"
            />
            <ActionButton
              onClick={(e) => {
                e.stopPropagation();
                createGroupCmd?.execute(undefined);
              }}
              icon={<FolderPlus size={12} />}
              tooltip="New Group"
              variant="glass"
              size="sm"
              className="text-[var(--text-muted)] hover:text-amber-500"
            />
          </div>
        }
        actions={
          <>
            <ActionButton
              onClick={(e) => {
                e.stopPropagation();
                toggleAll.execute();
              }}
              icon={<Eye size={12} />}
              tooltip="Toggle All"
              variant="glass"
              size="sm"
              className="text-[var(--text-muted)] hover:text-[var(--text-main)] "
            />
            <ActionButton
              onClick={(e) => {
                e.stopPropagation();
                isolateSelection();
              }}
              icon={<ScanEye size={12} />}
              tooltip="Isolate Selection"
              variant="glass"
              size="sm"
              className="text-[var(--text-muted)] hover:text-[var(--text-main)] "
            />
            <ActionButton
              onClick={(e) => {
                e.stopPropagation();
                handleMergeSelected();
              }}
              icon={merging ? <Loader2 size={12} className="animate-spin" /> : <Merge size={12} className="rotate-180" />}
              tooltip={
                canMergeSelected
                  ? `Merge Selected (${mergeSelection.length})`
                  : "Merge Selected"
              }
              variant="glass"
              size="sm"
              disabled={!canMergeSelected || anyMergeInFlight}
              className={
                canMergeSelected
                  ? mergeStatus === "green"
                    ? "text-emerald-400 hover:text-emerald-300"
                    : "text-rose-400 hover:text-rose-300"
                  : "text-[var(--text-muted)] opacity-40 cursor-not-allowed"
              }
            />
            <ActionButton
              onClick={(e) => {
                e.stopPropagation();
                if (anyMergeInFlight) return;
                setMergingDown(true);
                void Promise.resolve(mergeDown.execute()).finally(() => setMergingDown(false));
              }}
              icon={mergingDown ? <Loader2 size={12} className="animate-spin" /> : <MergeDownIcon size={12} />}
              tooltip="Merge Down"
              variant="glass"
              size="sm"
              disabled={anyMergeInFlight}
              className="text-[var(--text-muted)] hover:text-teal-500"
            />
            <ActionButton
              onClick={(e) => {
                e.stopPropagation();
                if (anyMergeInFlight) return;
                setMergingVisible(true);
                void Promise.resolve(mergeVisible.execute()).finally(() => setMergingVisible(false));
              }}
              icon={mergingVisible ? <Loader2 size={12} className="animate-spin" /> : <MergeVisibleIcon size={12} />}
              tooltip="Merge Visible"
              variant="glass"
              size="sm"
              disabled={anyMergeInFlight}
              className="text-[var(--text-muted)] hover:text-teal-500"
            />
          </>
        }
      />

      <div className="flex flex-col gap-0">
        <div
          onScroll={handleScroll}
          // The scrollbar is hidden rather than shown as a placeholder one:
          // a visible 5px placeholder scrollbar permanently eats into the
          // container's right edge, and no padding can offset that without
          // breaking the row band's left alignment with the header icon.
          // Hiding it makes the band horizontally symmetric on the panel's
          // shared px-2; scrolling itself is untouched (wheel / trackpad) and
          // the mask-image keeps the vertical edge fade.
          className={`flex flex-col min-h-[200px] pb-1 scrollbar-hide [mask-image:linear-gradient(to_bottom,transparent,black_4px,black_calc(100%-4px),transparent)] ${collapseAnimGuard ? "overflow-y-hidden" : "overflow-y-auto"}`}
          style={{ maxHeight: listMaxHeight }}
        >
          <div
            className={`pt-1 flex flex-col gap-0.5 ${isScrolling ? "pointer-events-none" : ""}`}
          >
            {hostLayers.length === 0 ? (
              <div className="py-12 flex flex-col items-center justify-center border border-dashed border-[var(--border-subtle)] rounded-2xl bg-transparent mb-2">
                <Layers size={20} className="text-[var(--text-muted)] mb-2" />
                <p className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-[0.15em]">
                  Canvas Empty
                </p>
              </div>
            ) : (
              <>
                {renderedRowCount < 6 &&
                  Array.from({ length: 6 - renderedRowCount }).map(
                    (_, i) => (
                      <div
                        key={`placeholder-${i}`}
                        className="h-[32px] rounded-lg border border-dashed border-[var(--border-subtle)] bg-transparent flex items-center px-2 gap-2 transition-colors shrink-0"
                      >
                        <div className="w-[24px] h-[24px] rounded-md border border-dashed border-[var(--border-subtle)] bg-transparent shrink-0 flex items-center justify-center">
                          <div className="w-1 h-1 rounded-full bg-[var(--border-light)] " />
                        </div>
                        <div className="flex-1 h-1.5 w-16 bg-[var(--border-light)] rounded-full" />
                      </div>
                    ),
                  )}

                <Reorder.Group
                  axis="y"
                  values={renderedDisplayLayers}
                  onReorder={handleReorder}
                  className="flex flex-col gap-0.5"
                >
                  {renderedDisplayLayers.map((layer) => {
                    // ── Group layer: collapsed = a mask-group-style row;
                    // expanded = a slim cap line over a gray surface holding
                    // the children. The group itself never renders as a
                    // LayerItem. ──
                    if (layer.type === "group") {
                      const groupChildren =
                        draftChildrenMap?.get(layer.id) ??
                        groupChildrenMap.get(layer.id) ??
                        emptyChildLayers;
                      const isCollapsed = layer.collapsed ?? false;
                      const hasActiveChild = groupChildren.some(
                        (cl) =>
                          cl.id === activeLayerId ||
                          activeLayerHostId === cl.id,
                      );
                      const groupProps = {
                        group: layer,
                        childCount: groupChildren.length,
                        activeFrameId: activeFrame.id,
                        isActive: layer.id === activeLayerId,
                        hasActiveChild,
                        onCollapseAnimationStart: startCollapseGuard,
                      };

                      return (
                        <GroupReorderItem
                          // Key includes the collapsed state: collapsing/
                          // expanding remounts the entry instead of letting
                          // Framer layout-animate the shared Reorder.Item
                          // from the expanded block height down to the row
                          // (that remount-squash is the visible "stretch").
                          key={`${layer.id}:${isCollapsed ? "c" : "e"}`}
                          layer={layer}
                          renderContent={(dragControls) =>
                            isCollapsed ? (
                              <GroupCollapsedRow
                                {...groupProps}
                                dragControls={dragControls}
                              />
                            ) : (
                              <>
                                <div className="rounded-lg bg-black/[0.05] dark:bg-white/[0.05] my-0.5 py-0.5">
                                  <GroupCapLine {...groupProps} dragControls={dragControls} />
                                  {groupChildren.length > 0 && (
                                    <Reorder.Group
                                  axis="y"
                                  values={[...groupChildren].reverse()}
                                  onReorder={(newChildren) =>
                                    handleReorder(
                                      renderedDisplayLayers,
                                      new Map([[layer.id, [...newChildren].reverse()]]),
                                    )
                                  }
                                  className="pb-0.5 flex flex-col gap-0.5"
                                >
                                  {[...groupChildren].reverse().map((child) => renderChild(child))}
                                </Reorder.Group>
                                  )}
                                  {groupChildren.length === 0 && (
                                    <div className="pl-1 pr-0 pb-0.5 text-[10px] font-semibold text-[var(--text-muted)] leading-none tracking-tight">
                                      Empty group
                                    </div>
                                  )}
                                </div>
                              </>
                            )
                          }
                        />
                      );
                    }

                    // ── Regular (ungrouped) layer ──
                    return (
                      <LayerItem
                        key={layer.id}
                        layerId={layer.id}
                        layer={layer}
                        index={nonGroupOrdinalMap.get(layer.id) ?? 0}
                        activeFrameId={activeFrame.id}
                        canvasSize={activeFrame.canvas}
                        isActive={
                          layer.id === activeLayerId ||
                          activeLayerHostId === layer.id
                        }
                        canDelete={hostLayers.length > 1}
                        {...cutLinkStats(layer)}
                        {...rowClipProps(layer)}
                        isScrolling={isScrolling}
                        childLayers={
                          childLayersMap.get(layer.id) || emptyChildLayers
                        }
                        showSubLayers={showSubLayers}
                        isMarked={mergeSelection.includes(layer.id)}
                        onToggleMarking={toggleMergeMark}
                        markedColor={mergeStatus}
                        availableGroups={availableGroups}
                        onReorderDragStart={markDraggedRow}
                      />
                    );
                  })}
                </Reorder.Group>
              </>
            )}
          </div>
        </div>
      </div>

      {/* ─── Divider ─── */}
      <div className="border-t border-[var(--border-subtle)] dark:border-white/10" />

      {/* ─── Blend & Opacity Section (collapsible, default collapsed) ─── */}
      <div className="flex flex-col gap-1.5">
        <button
          onClick={() => setBlendCollapsed(!blendCollapsed)}
          onMouseDown={(e) => e.preventDefault()}
          className="flex items-center gap-1.5 w-full group cursor-pointer"
        >
          <Blend size={12} className="text-[var(--text-muted)] opacity-70" />
          <span className="text-[9px] font-black uppercase tracking-[0.15em] text-[var(--text-muted)] flex-1 text-left opacity-80">
            Blend & Opacity
          </span>
          <ChevronDown
            size={12}
            className={`text-[var(--text-muted)] opacity-50 group-hover:opacity-100 transition-transform duration-200 ${blendCollapsed ? "-rotate-90" : ""}`}
          />
        </button>
        {!blendCollapsed && <LayerPropsBar />}
      </div>
    </div>
  );
}

// Stable empty array reference to prevent unnecessary React.memo invalidation
const emptyChildLayers: Layer[] = [];

/**
 * Collapsed group row wrapped in its own Reorder.Item. Dragging is started
 * exclusively from the stacked badge inside GroupCollapsedRow (dragListener
 * is off), so row clicks stay clean and the badge doubles as the grab
 * handle — mirroring how a regular layer's thumbnail starts its drag.
 */
/**
 * Unified Reorder.Item wrapper for both group presentations. Dragging is
 * always gesture-started (dragListener off) from a handle inside the
 * content — the collapsed row's stacked badge or the expanded cap line's
 * grip — so the wrapper carries no click/drag discrimination of its own.
 * No layout-transition overrides: order swaps animate with the same default
 * layout animation as regular layer rows.
 */
function GroupReorderItem({
  layer,
  renderContent,
}: {
  layer: Layer;
  renderContent: (dragControls: DragControls) => React.ReactNode;
}) {
  const dragControls = useDragControls();
  return (
    <Reorder.Item
      value={layer}
      dragListener={false}
      dragControls={dragControls}
      className="list-none [content-visibility:auto] [contain-intrinsic-size:auto_36px]"
    >
      {renderContent(dragControls)}
    </Reorder.Item>
  );
}

