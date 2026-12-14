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

/* eslint-disable react/display-name */

"use client";

import { getLayerKind } from '@opengpex/editor/core/layer/kinds';
import React, { useRef, useEffect } from "react";
import { Eye, EyeOff, Lock, Unlock, Star, Paintbrush, PenTool, Image as ImageIcon, Folder } from "lucide-react";
import { ClipMaskIcon, DoubleSquareIcon, HealIcon, MosaicIcon, SharpenIcon, StampIcon } from "@opengpex/editor/icons";
import type { ClipDisplayInfo } from '@opengpex/editor/core/layer/cmask';
import { Motion } from "@opengpex/editor/core/motion";
import {
  Reorder,
  useDragControls,
  motion,
  AnimatePresence,
} from "framer-motion";
import { useEditorServices } from "@opengpex/editor/core/context";
import ActionButton from "@opengpex/editor/widgets/ActionButton";
import EditableLabel from "@opengpex/editor/widgets/EditableLabel";
import ImageAsset from "@opengpex/editor/widgets/ImageAsset";
import Tooltip from "@opengpex/editor/widgets/Tooltip";
import { Layer, Dimensions } from "@opengpex/editor/core/types";
import { LayersDrawerAPI, type LayerRowSelectedDetail } from "../../protocols";
import { SubLayerItem } from "./SubLayerItem";
import { MaskItem } from "../mask/MaskItem";
import {
  MaskGroupItem,
  familyMasks,
  planMaskGroups,
} from "../mask/MaskGroupItem";
import type { MaskFamily } from "../mask/MaskGroupItem";
import { LayerMenu } from "./LayerMenu";
import { hasLayerAdjustments } from "../../utils";
import { getEffectChain, sortEffectInstancesForRender } from '@opengpex/editor/core/layer/effects';
import { EffectGroupItem, EffectMemberRow } from '../mask/EffectGroupItem';
import { effectInstanceOrdinal } from '@opengpex/editor/core/layer/effects';
import {
  FilterGroupItem,
  FilterMemberRow,
  filterStackSummary,
  planFilterGroup,
} from '../mask/FilterGroupItem';
import { getFilterChain, filterInstanceOrdinal } from '@opengpex/editor/core/layer/filters';
import { useLayerCommands } from "../../hooks";

interface LayerItemProps {
  layerId: string;
  layer: Layer;
  index: number;
  activeFrameId: string;
  canvasSize: Dimensions;
  isActive: boolean;
  canDelete: boolean;
  isScrolling?: boolean;
  childLayers: Layer[];
  showSubLayers: boolean;
  /** Whether this layer is marked in the multi-selection system */
  isMarked?: boolean;
  /** Callback to toggle marking state for this layer */
  onToggleMarking?: (layerId: string) => void;
  /** Semantic color for the marked badge — mapped to CSS internally */
  markedColor?: 'green' | 'red';
  /** Available group layers this layer can be moved into */
  availableGroups?: Array<{ id: string; name: string }>;
  /** Name of the current group this layer belongs to (for menu display) */
  currentGroupName?: string;
  /** Merge Back is offered only while BOTH pointers resolve (fragment link + live source) */
  canMergeBack?: boolean;
  /** Clip display role of this row, derived from the document clip pairing */
  clipInfo?: ClipDisplayInfo;
  /** This row belongs to the clip run that contains the active layer */
  isInActiveClipGroup?: boolean;
  /** A legal unclipped base exists below and this row is not clipped itself */
  canCreateClipMask?: boolean;
  /** Hole masks whose assocLayerId still resolves to a living fragment */
  canMergeBackAll?: boolean;
  /** Count behind `canMergeBackAll`, for the menu description */
  mergeFragmentsCount?: number;
  /** Notifies the panel which row's thumbnail the user pressed to drag — the settle's moved-id ground truth */
  onReorderDragStart?: (layerId: string) => void;
}

export const LayerItem = React.memo(
  ({
    layer,
    index,
    activeFrameId,
    canvasSize,
    isActive,
    canDelete,
    isScrolling,
    childLayers,
    showSubLayers,
    isMarked,
    onToggleMarking,
    markedColor = 'red',
    availableGroups,
    currentGroupName,
    canMergeBack,
    clipInfo,
    isInActiveClipGroup,
    canCreateClipMask,
    canMergeBackAll,
    mergeFragmentsCount,
    onReorderDragStart,
  }: LayerItemProps) => {
    const { actions, assets, volatileRef } = useEditorServices();
    const {
      visibilityCmd,
      lockCmd,
      renameCmd,
    } = useLayerCommands();

    const containerRef = useRef<HTMLDivElement>(null);
    const dragControls = useDragControls();
    const [isMasksExpanded, setIsMasksExpanded] = React.useState(true);
    const [isSubLayersExpanded, setIsSubLayersExpanded] = React.useState(false);
    // Effects section visibility: expanded by default while the layer carries
    // instances, toggled via the Show/Hide Effects menu entry.
    const [isEffectsExpanded, setIsEffectsExpanded] = React.useState(true);
    // Filters section visibility: expanded by default while the layer carries
    // filter instances, toggled via the Show/Hide Filters menu entry.
    const [isFiltersExpanded, setIsFiltersExpanded] = React.useState(true);
    // Intrinsic dimensions of the layer's source image, straight from the
    // asset light record (AssetEntry.width/height; pool is hydrate-populated,
    // sync KB-level read). The object-view-box thumbnail crop below is
    // computed against these — NOT frame canvas size, which only coincides
    // with src dims for logical fragments and made self-contained layers
    // (e.g. AI-eraser patches) crop to a transparent sliver → black thumbnail.
    const srcAsset = layer.assetId ? assets.getPooled(layer.assetId) : undefined;
    const srcSize = srcAsset ? { w: srcAsset.width, h: srcAsset.height } : null;

    const hasSubLayers = childLayers.length > 0 && showSubLayers;
    // Only show sub-layers dot if there are non-internal (exchange/frag) child layers
    const hasVisibleSubLayersDot = childLayers.some(cl => cl.role !== 'exchange' && cl.role !== 'frag') && showSubLayers;
    const hasMasks = !!(
      (layer.vectorMasks && layer.vectorMasks.length > 0) ||
      (layer.bitmapMasks && layer.bitmapMasks.length > 0) ||
      (layer.adjustMasks && layer.adjustMasks.length > 0)
    );
    const hasAdjustments = hasLayerAdjustments(layer);
    // Effects family (A8): presence keys on ENABLED instances — the same
    // semantics as hasLayerAdjustments (enabled-only). A layer whose effect
    // instances are all disabled shows nothing here (no dot, no menu entry),
    // and re-enabling lives in the effects drawer.
    const hasEffects = getEffectChain(layer).some((e) => e.enabled);
    // Filter family (Layer.filters): presence keys on the RAW chain length —
    // disabled instances still count, because the filter list keeps them
    // visible so they can be re-enabled.
    const { count: filtersLength, has: hasFilters } = filterStackSummary(layer);

    useEffect(() => {
      if (isActive && containerRef.current) {
        Motion.to(containerRef.current, {
          scale: 1.01,
          duration: 0.3,
          ease: "power2.out",
        });
      } else if (containerRef.current) {
        Motion.to(containerRef.current, {
          scale: 1,
          duration: 0.2,
        });
      }
    }, [isActive]);

    // A row can unmount while hovered (layer deleted, frame switch) — DOM
    // removal fires no mouseleave, so the volatile hover would stay stale and
    // the live consumers (canvas outline, info panel) would keep rendering a
    // layer that no longer exists. Id-guarded so an unmounting row never
    // clobbers a sibling row's newer hover. Keys are stable per row, so the
    // captured id always matches this row's own layer.
    useEffect(() => {
      const hoveredLayerId = layer.id;
      return () => {
        // Reading the volatile ref at cleanup time is the point: the guard
        // must compare against the hover state as it exists when the row
        // unmounts, not a mount-time snapshot.
        // eslint-disable-next-line react-hooks/exhaustive-deps
        if (volatileRef.current.interaction.hoveredLayerId === hoveredLayerId) {
          actions.fast.setHover(null, false);
        }
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Every row is a Reorder.Item with dragListener off — drags start only
    // from the thumbnail gesture (dragControls). Group children sit inside
    // their group's nested Reorder.Group, top-level layers inside the main
    // one; the two handles never conflict because they are separate
    // elements.

    return (
      <Reorder.Item
        value={layer}
        dragListener={false}
        dragControls={dragControls}
        id={layer.id}
        // content-visibility: the browser skips style/layout/paint (and
        // image decode) for rows outside the viewport while they stay in the
        // DOM — the rendering-pipeline cost measured at ~44% in the profiling
        // session scales with rendered rows, and this is what removes it
        // without unmounting anything. contain-intrinsic-size's `auto`
        // remembers each row's real height after its first render.
        className="[content-visibility:auto] [contain-intrinsic-size:auto_36px]"
      >
        <motion.div
          layout="position"
          className={`group/layer relative flex items-center h-[32px] cursor-pointer transition-opacity ${isScrolling ? "opacity-90" : "opacity-100"}`}
          onClick={() => {
            actions.setActiveLayer(activeFrameId, layer.id);
            const detail: LayerRowSelectedDetail = { frameId: activeFrameId, layerId: layer.id };
            window.dispatchEvent(new CustomEvent(LayersDrawerAPI.events.layerRowSelected, { detail }));
          }}
          onMouseEnter={() => {
            if (isScrolling) return;
            // Row hover rides the volatile fast lane, mirroring the canvas
            // hit-test path (useViewportEvents): per-key notify re-renders
            // only the outline overlay and the info panel, never the whole
            // editor. Writing the main store here would fan every row
            // crossing out to every context consumer (with many layers this
            // alone starves the frame budget).
            // Second argument mirrors the canvas rule "pointer is over the
            // active layer"; the row-level flag extends to the host of an
            // active fragment, a case where no overlay item exists for the
            // fragment, so the extension is visually inert.
            actions.fast.setHover(layer.id, isActive);
          }}
          onMouseLeave={() => {
            if (isScrolling) return;
            actions.fast.setHover(null, false);
          }}
        >
          {clipInfo?.runPosition && (
            <div
              // Continuous soft-yellow card always spanning every clip run
              // (base + contiguous members) without wrapping Reorder.Item
              // nodes in a nested container. Each slot extends 1px into the
              // 2px list gap so adjacent rows fuse into one card.
              className={`absolute left-0 right-0 pointer-events-none ${
                isInActiveClipGroup
                  ? "bg-yellow-400/10 dark:bg-yellow-400/[0.08]"
                  : "bg-yellow-400/[0.07] dark:bg-yellow-400/[0.06]"
              } ${
                clipInfo.runPosition === "top"
                  ? "top-0 -bottom-[1px] rounded-t-lg"
                  : clipInfo.runPosition === "middle"
                    ? "-top-[1px] -bottom-[1px] rounded-none"
                    : "-top-[1px] bottom-0 rounded-b-lg"
              }`}
            />
          )}
          <div
            ref={containerRef}
            className={`absolute top-0 bottom-0 right-0 left-0 rounded-lg transition-all duration-200 pointer-events-none
 ${
   // Step light-mode selection one shade darker (bg-black/[0.12]) than the
   // hover fill (bg-black/[0.09]) while dark mode keeps --bg-stage. Active
   // rows inside a clip run retain their yellow tint.
   isActive
     ? isInActiveClipGroup
       ? "bg-yellow-400/20 ring-1 ring-yellow-500/60 dark:bg-yellow-400/18 dark:ring-yellow-400/55"
       : "bg-black/[0.12] dark:bg-[var(--bg-stage)] ring-1 ring-[var(--border-light)]"
     // In light mode --bg-stage (#f1f1f1) matches the group surface
     // (bg-black/[0.05]); step the light hover fill two shades darker so
     // hovering a row inside a group remains clearly distinguishable.
     : "ring-1 ring-transparent group-hover/layer:bg-black/[0.09] dark:group-hover/layer:bg-[var(--bg-stage)] group-hover/layer:ring-[var(--border-light)]"
 }
`}
          >
            {isActive && (() => {
              // Nature+type bar (three-way, same fields the clip/merge/retouch
              // strategies already read): cyan = logical fragment (renders a
              // SHARED source asset, owns none); pink = physical image (owns
              // committed pixels); violet = live geometry (vector/text/color —
              // content computed per-frame from geometry + ColorValue, no
              // committed pixels of its own — assetId rides the transparent-
              // pixel placeholder). The placeholder's 8-bit identity must not
              // read as "physical bitmap" here, same root as the FileInfo
              // depth chip fix.
              const isLiveGeometry = layer.nature !== 'logical' && layer.type !== 'image';
              const bar = layer.nature === 'logical'
                ? "bg-cyan-400 shadow-[0_0_8px_rgba(34,211,238,0.4)]"
                : isLiveGeometry
                  ? "bg-yellow-400 shadow-[0_0_8px_rgba(252,211,77,0.4)]"
                  : "bg-pink-400 shadow-[0_0_8px_rgba(244,114,182,0.4)]";
              return (
                <div
                  className={`absolute left-0 top-1.5 bottom-1.5 w-1 rounded-r-full transition-all duration-300 ${bar} ${isScrolling ? "opacity-50" : "opacity-100"}`}
                />
              );
            })()}
          </div>

          <div className="relative z-10 flex-1 min-w-0 flex items-center h-full px-1.5 gap-2">
            <div
              onPointerDown={(e) => {
                onReorderDragStart?.(layer.id);
                dragControls.start(e);
              }}
              style={{ touchAction: "none" }}
              className={`relative w-[24px] h-[24px] shrink-0 rounded-md border overflow-hidden flex items-center justify-center transition-all cursor-grab active:cursor-grabbing hover:ring-2 hover:ring-[var(--border-light)] select-none
 ${
   isActive
     ? "border-[var(--border-light)] bg-[var(--bg-panel)] shadow-sm"
     : "border-[var(--border-subtle)] bg-[var(--bg-stage)]/40 group-hover/layer:border-[var(--border-light)] group-hover/layer:shadow-sm"
 }
 ${!layer.visible ? "opacity-30 grayscale" : "opacity-100"}
`}
            >
              {clipInfo?.role === "base" ? (
                // Clipping-base badge: while the layers directly above are
                // clipped to this one, its thumbnail slot shows the yellow
                // clip marker instead of pixels — one badge per clip run,
                // restored automatically as soon as the pairing breaks.
                <Tooltip
                  content={`Clipping base · ${clipInfo.memberCount ?? 0} layer${(clipInfo.memberCount ?? 0) === 1 ? "" : "s"} clipped`}
                  position="top"
                  align="center"
                  uppercase={false}
                >
                  <div className="w-full h-full flex items-center justify-center">
                    <ClipMaskIcon size={24} className="w-full h-full" />
                  </div>
                </Tooltip>
              ) : (
              (() => {
                // Glyph routing lives in the LayerKind table's `icon` column;
                // this block only maps tokens to visuals. 'thumbnail' renders
                // the layer's real pixels (imported photos, baked bitmaps).
                const token = getLayerKind(layer.type).icon(layer);
                const glyph = (
                  children: React.ReactNode,
                  background?: string,
                ) => (
                  <div
                    className={`w-full h-full flex items-center justify-center rounded-[inherit] ${
                      background
                        ? ""
                        // Theme-aware default chip: light uses the white card,
                        // unified with the text badge so every craft-type icon
                        // shares one card language; dark flips to a black card
                        // with a white icon — the same language as the
                        // collapsed group badge's dark variant. Every
                        // craft-type icon (brush, marker, pen, the retouch
                        // family) shares this default and follows currentColor.
                        : "bg-white text-[#1a1a1a] dark:bg-black dark:text-white"
                    }`}
                    style={background ? { background, color: "#1a1a1a" } : undefined}
                  >
                    {children}
                  </div>
                );
                const cropStyle = (() => {
                  // When layer has a logical crop (visibleShape is a sub-region of source image),
                  // use object-view-box to display only the cropped portion in the thumbnail.
                  // Crop fractions are relative to the SRC image's intrinsic dimensions
                  // (asset light record); fall back to frame canvas only if the
                  // asset is missing from the pool.
                  const vs = layer.visibleShape;
                  const refSize = srcSize ?? canvasSize;
                  if (!vs || !refSize || refSize.w === 0 || refSize.h === 0) return undefined;
                  const r = vs.rect;
                  // Skip if visibleShape covers the entire source image (no crop needed)
                  if (r.x === 0 && r.y === 0 && r.w >= refSize.w && r.h >= refSize.h) return undefined;
                  const top = (r.y / refSize.h * 100).toFixed(1);
                  const right = ((refSize.w - r.x - r.w) / refSize.w * 100).toFixed(1);
                  const bottom = ((refSize.h - r.y - r.h) / refSize.h * 100).toFixed(1);
                  const left = (r.x / refSize.w * 100).toFixed(1);
                  return { objectViewBox: `inset(${top}% ${right}% ${bottom}% ${left}%)` } as React.CSSProperties;
                })();
                switch (token) {
                  case "gradient":
                    return (
                      <div
                        className="w-full h-full rounded-[inherit]"
                        style={{
                          background:
                            "linear-gradient(45deg, #ef4444, #f59e0b, #10b981, #3b82f6, #8b5cf6)",
                        }}
                      />
                    );
                  case "mosaic":
                    return glyph(<MosaicIcon size={13} />);
                  case "heal":
                    return glyph(<HealIcon size={13} />);
                  case "clone":
                    return glyph(<StampIcon size={13} />);
                  case "blur":
                    return glyph(<DoubleSquareIcon size={13} />);
                  case "sharpen":
                    return glyph(<SharpenIcon size={13} />);
                  case "brush":
                    return glyph(<Paintbrush size={13} strokeWidth={2} />);
                  case "marker":
                    return glyph(<Star size={13} strokeWidth={2} />);
                  case "pen":
                    return glyph(<PenTool size={13} strokeWidth={2} />);
                  case "vector":
                  case "image":
                    return glyph(<ImageIcon size={13} strokeWidth={2} />);
                  case "text":
                    // Letterform "T" glyph (not an svg icon): light keeps the
                    // legacy white card, dark flips to black card + white T —
                    // same language as the themed default chip above.
                    return (
                      <div className="w-full h-full flex items-center justify-center font-black text-[14px] tracking-tighter rounded-[inherit] bg-white text-[#1a1a1a] dark:bg-black dark:text-white">
                        T
                      </div>
                    );
                  case "folder":
                    return glyph(<Folder size={13} strokeWidth={2} />, "#fce7f3");
                  case "thumbnail":
                  default:
                    return (
                      <ImageAsset
                        assetId={layer.assetId}
                        // Contain, not cover: elongated content (a thin baked
                        // brush stroke, a hairline rasterized line) would be
                        // cover-scaled until its short edge fills the square
                        // slot and the actual content cropped away. Contain
                        // letterboxes instead — the whole content stays
                        // visible with transparent margins, the same visual
                        // contract as the square-padded frame thumbnails.
                        className="w-full h-full object-contain select-none pointer-events-none"
                        draggable="false"
                        style={cropStyle}
                        fallback={
                          <span className="text-[9px] font-bold text-[var(--text-muted)]">
                            ?
                          </span>
                        }
                      />
                    );
                }
              })()
              )}
            </div>

            <div className="flex-1 min-w-0 flex items-center gap-1">
              <span
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleMarking?.(layer.id);
                }}
                className={`shrink-0 text-[9px] font-black italic transition-colors select-none tracking-tighter cursor-pointer hover:opacity-100
 ${isMarked
   ? `${markedColor === 'green' ? 'text-emerald-400' : 'text-rose-400'} opacity-100`
   : `opacity-50 ${isActive ? "text-[var(--text-main)]" : "text-[var(--text-muted)] group-hover/layer:text-[var(--text-main)]"}`
 }
`}
              >
                #{index + 1}
              </span>
              <div className="flex-1 min-w-0 flex items-center gap-1">
                <Tooltip
                  content={layer.name}
                  position="top"
                  align="center"
                  uppercase={false}
                  showOnHover={layer.name.length > 14}
                  containerClassName="min-w-0"
                >
                  <EditableLabel
                    value={layer.name}
                    doubleClick={true}
                    onCommit={(v) =>
                      renameCmd?.execute({
                        frameId: activeFrameId,
                        layerId: layer.id,
                        name: v,
                      })
                    }
                    className={`text-[11px] font-bold truncate transition-colors leading-tight tracking-tight
 ${isActive ? "text-[var(--text-main)]" : "text-[var(--text-muted)] group-hover/layer:text-[var(--text-main)]"}
`}
                  />
                </Tooltip>
                {/* Indicator dots: purple = has user sub-layers, teal = has masks, amber = has adjustments.
                    Only shown when the layer has collapsed content underneath.
                    exchange/frag sub-layers (internal clip system) are excluded. */}
                {(hasVisibleSubLayersDot || hasMasks || hasAdjustments || hasEffects || hasFilters) && (
                  <div className="flex gap-0.5 shrink-0 opacity-40">
                    {hasVisibleSubLayersDot && (
                      <div className="w-1 h-1 rounded-full" style={{ backgroundColor: '#c084fc' }} />
                    )}
                    {hasMasks && (
                      <div className="w-1 h-1 rounded-full" style={{ backgroundColor: '#00D5BE' }} />
                    )}
                {hasEffects && (
                  <div className="w-1 h-1 rounded-full bg-indigo-400" />
                )}
                    {hasFilters && (
                      <div className="w-1 h-1 rounded-full bg-sky-400" title={`${filtersLength} filter${filtersLength === 1 ? '' : 's'}`} />
                    )}
                    {hasAdjustments && (
                      <div className="w-1 h-1 rounded-full bg-amber-400" />
                    )}
                  </div>
                )}
              </div>
            </div>

            <div className="flex items-center gap-0 opacity-40 group-hover:opacity-100 transition-opacity">
              <ActionButton
                plain
                onClick={(e) => {
                  e.stopPropagation();
                  visibilityCmd?.execute({
                    frameId: activeFrameId,
                    layerId: layer.id,
                    visible: !layer.visible,
                  });
                }}
                icon={
                  layer.visible ? (
                    <Eye size={12} />
                  ) : (
                    <EyeOff size={12} className="text-rose-500" />
                  )
                }
                variant="glass"
                size="sm"
                className={`w-5 h-6 ${layer.visible ? (isActive ? "text-cyan-600 dark:text-cyan-400" : "text-[var(--text-main)]") : ""}`}
              />
              <ActionButton
                plain
                onClick={(e) => {
                  e.stopPropagation();
                  lockCmd?.execute({
                    frameId: activeFrameId,
                    layerId: layer.id,
                    locked: !layer.locked,
                  });
                }}
                icon={
                  layer.locked ? (
                    <Lock size={12} className="text-rose-500" />
                  ) : (
                    <Unlock size={12} />
                  )
                }
                variant="glass"
                size="sm"
                className={`w-5 h-6 ${layer.locked ? "" : "text-[var(--text-muted)]"}`}
              />

              <LayerMenu
                layerId={layer.id}
                activeFrameId={activeFrameId}
                hasSubLayers={hasSubLayers}
                childLayersLength={childLayers.length}
                hasMasks={hasMasks}
                masksLength={
                  (layer.vectorMasks?.length || 0) +
                  (layer.bitmapMasks?.length || 0) +
                  (layer.adjustMasks?.length || 0)
                }
                canDelete={canDelete}
                canReleasePath={layer.type === "vector" && !!layer.crafts?.penData && (!layer.role || layer.role === "host")}
                isSubLayersExpanded={isSubLayersExpanded}
                setIsSubLayersExpanded={setIsSubLayersExpanded}
                isMasksExpanded={isMasksExpanded}
                setIsMasksExpanded={setIsMasksExpanded}
                hasEffects={hasEffects}
                // The count follows what the family actually shows: enabled
                // instances only (disabled ones render nowhere).
                effectsLength={getEffectChain(layer).filter((e) => e.enabled).length}
                isEffectsExpanded={isEffectsExpanded}
                setIsEffectsExpanded={setIsEffectsExpanded}
                hasFilters={hasFilters}
                // The filter count covers the WHOLE chain: disabled instances
                // stay listed (an eye-off row must remain re-enableable), so
                // they count here too.
                filtersLength={filtersLength}
                isFiltersExpanded={isFiltersExpanded}
                setIsFiltersExpanded={setIsFiltersExpanded}
                canMergeBack={canMergeBack}
                clipRole={clipInfo?.role}
                canCreateClipMask={canCreateClipMask}
                clipBaseId={clipInfo?.baseId}
                clipMemberCount={clipInfo?.memberCount}
                canMergeBackAll={canMergeBackAll}
                canRasterize={
                  // Logical fragments are image-typed (a crop window on the
                  // shared source asset), so rasterize must key on nature as
                  // well as type.
                  layer.nature === "logical" || layer.type !== "image"
                }
                mergeFragmentsCount={mergeFragmentsCount}
                availableGroups={availableGroups}
                currentGroupId={layer.groupId}
                currentGroupName={currentGroupName}
              />
            </div>
          </div>
        </motion.div>

        <AnimatePresence>
          {isSubLayersExpanded && hasSubLayers && (
            <motion.div
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: "auto", opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              className="ml-4 mr-1 mt-0.5 mb-1 pl-2.5 border-l-2 border-[var(--border-light)] flex flex-col gap-0.5 overflow-hidden"
            >
              {childLayers.map((subLayer) => (
                <SubLayerItem
                  key={subLayer.id}
                  layerId={subLayer.id}
                />
              ))}
            </motion.div>
          )}
        </AnimatePresence>

        <AnimatePresence>
          {isMasksExpanded && hasMasks && (
            <motion.div
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: "auto", opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              className="ml-1.5 mr-0.5 mt-0.5 mb-0.5 pl-1.5 border-l border-emerald-500/25 dark:border-emerald-500/40 flex flex-col gap-0.5 overflow-hidden"
            >
              {planMaskGroups(layer).map(({ family, mode }) => {
                const masks = familyMasks(layer, family);
                if (mode === "group") {
                  return (
                    <MaskGroupItem
                      key={family}
                      layerId={layer.id}
                      family={family as MaskFamily}
                      masks={masks}
                    />
                  );
                }
                return (
                  <MaskItem
                    key={masks[0].id}
                    layerId={layer.id}
                    family={family as MaskFamily}
                    mask={masks[0]}
                    index={0}
                  />
                );
              })}
            </motion.div>
          )}
        </AnimatePresence>

        {/* Effects family: expanded by default when the layer carries enabled
            effects, collapsible via the Show/Hide Effects menu entry. */}
        <AnimatePresence>
          {isEffectsExpanded && hasEffects && (
            <motion.div
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: "auto", opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              className="ml-1.5 mr-0.5 mt-0.5 mb-0.5 pl-1.5 border-l border-indigo-500/25 dark:border-indigo-500/40 flex flex-col gap-0.5 overflow-hidden"
            >
              {/* The mask families' threshold, effects edition: a single
                  ENABLED instance renders flat, ≥2 collapse into the group
                  row with the floating panel (both keyed on the enabled
                  chain — disabled instances render nowhere). */}
              {(() => {
                const chain = getEffectChain(layer);
                const enabled = sortEffectInstancesForRender(chain).filter((s) => s.enabled);
                if (enabled.length === 1) {
                  return <EffectMemberRow layerId={layer.id} instance={enabled[0]} ordinal={effectInstanceOrdinal(chain, enabled[0].id)} />;
                }
                if (enabled.length >= 2) {
                  return <EffectGroupItem layerId={layer.id} instances={enabled} chain={chain} />;
                }
                return null;
              })()}
            </motion.div>
          )}
        </AnimatePresence>

        {/* Filter family (Layer.filters): expanded by default when the layer
            carries filter instances, collapsible via the Show/Hide Filters
            menu entry; single instance renders flat, two or more collapse into
            the group row with the floating member panel. Unlike effects,
            DISABLED instances render too — an eye-off row must stay reachable
            so it can be re-enabled. */}
        <AnimatePresence>
          {isFiltersExpanded && hasFilters && (
            <motion.div
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: "auto", opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              className="ml-1.5 mr-0.5 mt-0.5 mb-0.5 pl-1.5 border-l border-sky-500/25 dark:border-sky-500/40 flex flex-col gap-0.5 overflow-hidden"
            >
              {(() => {
                const chain = getFilterChain(layer);
                const plan = planFilterGroup(layer);
                if (plan === 'flat') {
                  return (
                    <FilterMemberRow
                      layerId={layer.id}
                      instance={chain[0]}
                      ordinal={filterInstanceOrdinal(chain, chain[0].id)}
                    />
                  );
                }
                if (plan === 'group') {
                  return <FilterGroupItem layerId={layer.id} instances={[...chain]} />;
                }
                return null;
              })()}
            </motion.div>
          )}
        </AnimatePresence>
      </Reorder.Item>
    );
  },
);
