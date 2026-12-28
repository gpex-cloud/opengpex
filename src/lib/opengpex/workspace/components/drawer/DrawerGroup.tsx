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
import { DrawerGroupCore } from "@opengpex/editor/core/helpers/drawer";
import { BuiltPlugin } from "@opengpex/editor/core/types";
import { BarEntry } from "@opengpex/editor/core/helpers/drawer";
import { AnimatePresence, motion, useDragControls } from "framer-motion";
import { Sparkles } from "lucide-react";
import { resolveNamedIcon } from "@opengpex/editor/icons";
import Tooltip from "@opengpex/editor/widgets/Tooltip";
import { WorkspaceStyleItem } from "../../Workspace.styles";

/** The declared-group entry shape after icon stripping: the preset stores
 * icon-less DrawerGroupCore records. */
type DeclaredGroupEntry = Extract<
  BarEntry<BuiltPlugin, DrawerGroupCore>,
  { kind: "group" }
>;

/** Visual geometry of the collapsed anchor and hover-expanded dock. */
const ANCHOR_SIZE = 34;
const RAIL_SLOT_WIDTH = 40;
const TILE_SIZE = 30;
const TILE_GAP = 4;
const DOCK_PADDING = 4;
const DIVIDER_SPACE = 9; // 1px hairline + 4px margin each side

/**
 * DrawerGroup — collapsed face of a drawer group entry rendered inside
 * DrawerBar's entry slot while no member is active.
 *
 * At rest: a 34×34 anchor pill aligned with standalone drawer items, backed
 * by up to two subtly offset ghost cards fanning toward the canvas to convey
 * a layered stack of grouped drawers.
 *
 * On hover: the ghost cards tuck away and a single border-framed glass dock
 * floats outward horizontally (zero layout shift against sibling items).
 * Inner buttons are flat, borderless tiles separated from the group anchor
 * by a hairline divider, eliminating nested box-in-box borders and clipped
 * hover glows. Member tooltips appear above the dock so they never overlap
 * neighboring icons.
 */
export function DrawerGroup({
  entry,
  side,
  dragControls,
  isDragging = false,
  isDraggingRef,
  isBusy,
  onAnchorClick,
  onMemberClick,
  onHoverChange,
}: {
  entry: DeclaredGroupEntry;
  side: "left" | "right";
  styles: Record<string, WorkspaceStyleItem>;
  dragControls: ReturnType<typeof useDragControls>;
  /** True while this entry is actively being dragged to reorder. */
  isDragging?: boolean;
  isDraggingRef: React.RefObject<boolean>;
  /** Busy lookup for the anchor's aggregated dot and each member's own. */
  isBusy: (uid: string) => boolean;
  onAnchorClick: (e: React.MouseEvent) => void;
  onMemberClick: (uid: string, e: React.MouseEvent) => void;
  /** Reports whether the collapsed hover dock is currently fanned out. */
  onHoverChange?: (expanded: boolean) => void;
}) {
  // Hover expansion of the dock, with a 150ms leave debounce so diagonal
  // pointer movement stays forgiving. Frozen while a drag runs because the
  // anchor pill doubles as the drag handle.
  const [hot, setHot] = React.useState(false);
  const hotHideTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const showHot = React.useCallback(() => {
    if (isDragging || isDraggingRef.current === true) return;
    if (hotHideTimer.current) {
      clearTimeout(hotHideTimer.current);
      hotHideTimer.current = null;
    }
    setHot(true);
  }, [isDragging, isDraggingRef]);
  const scheduleHideHot = React.useCallback(() => {
    if (hotHideTimer.current) clearTimeout(hotHideTimer.current);
    hotHideTimer.current = setTimeout(() => setHot(false), 150);
  }, []);

  // Derived reset when a real vertical drag begins: tuck the expanded dock
  // away immediately (and drop any pending hide timer) so its width/height
  // transition cannot fire as a delayed second animation after reorder.
  const effectiveHot = isDragging ? false : hot;
  React.useEffect(() => {
    if (isDragging && hotHideTimer.current) {
      clearTimeout(hotHideTimer.current);
      hotHideTimer.current = null;
    }
  }, [isDragging]);

  // Publish hover-expansion state to DrawerBar so the bar can expose a
  // single semantic `data-drawer-active` attribute without DOM width sniffing.
  const onHoverChangeRef = React.useRef(onHoverChange);
  React.useEffect(() => {
    onHoverChangeRef.current = onHoverChange;
  }, [onHoverChange]);
  React.useEffect(() => {
    onHoverChangeRef.current?.(effectiveHot);
  }, [effectiveHot]);
  React.useEffect(() => {
    return () => {
      onHoverChangeRef.current?.(false);
    };
  }, []);

  // Icon name from the group declaration, resolved through the shared
  // named-icon resolver (project icons first, curated lucide second); the
  // label text is the final fallback.
  const glyph =
    resolveNamedIcon(entry.group.icon, 18) ?? (
      <span className="text-[16px] font-bold tracking-tight leading-none select-none">
        {entry.group.label}
      </span>
    );
  const anyBusy = entry.members.some((m) => isBusy(m.uid));
  const stackLayers = Math.min(2, Math.max(0, entry.members.length - 1));
  const isLeft = side === "left";
  // Sign pointing from the rail edge toward the canvas.
  const canvasDir = isLeft ? 1 : -1;

  const memberCount = entry.members.length;
  const expandedWidth =
    DOCK_PADDING * 2 +
    TILE_SIZE +
    DIVIDER_SPACE +
    memberCount * TILE_SIZE +
    Math.max(0, memberCount - 1) * TILE_GAP;
  const collapsedWidth = ANCHOR_SIZE;

  return (
    // Fixed rail footprint so hover expansion never shifts sibling items.
    <div
      className="relative flex justify-center shrink-0 pointer-events-auto"
      style={{ width: RAIL_SLOT_WIDTH, height: ANCHOR_SIZE }}
      onPointerEnter={showHot}
      onPointerLeave={scheduleHideHot}
    >
      {/* Collapsed depth cue: ghost cards peeking toward the canvas.
          Painted before the front anchor in DOM order (no z-index needed),
          using theme-aware rims (dark edge in light mode, subtle light rim
          in dark mode) because --border-subtle (#181818 in dark) is an inset
          tone that melts into dark canvases. Offsets outpace scale shrinkage
          so each layer shows a crisp ~4px strip. */}
      <AnimatePresence initial={false}>
        {!effectiveHot &&
          Array.from({ length: stackLayers }, (_, idx) => {
            const depth = stackLayers - idx; // 2 (back-most) -> 1 (middle)
            const offsetX = canvasDir * (depth === 1 ? 6 : 11);
            const scale = depth === 1 ? 0.94 : 0.88;
            return (
              <motion.div
                key={`stack-${depth}`}
                aria-hidden
                initial={{ opacity: 0, x: 0, scale: 0.92 }}
                animate={{
                  opacity: depth === 1 ? 0.9 : 0.72,
                  x: offsetX,
                  scale,
                }}
                exit={{ opacity: 0, x: 0, scale: 0.92 }}
                transition={{ duration: 0.18, ease: "easeOut" }}
                className="pointer-events-none absolute top-0 left-1/2 -ml-[17px] w-[34px] h-[34px] rounded-lg bg-[var(--bg-panel)] border border-black/15 dark:border-white/15 shadow-[0_2px_6px_rgba(0,0,0,0.12)] dark:shadow-[0_2px_8px_rgba(0,0,0,0.5)]"
              />
            );
          })}
      </AnimatePresence>

      {/* Single floating glass dock anchored flush to the bar edge.
          Height grows slightly on hover (34 -> 38) centered vertically to
          give inner tiles breathing room and prevent glow clipping. */}
      <motion.div
        animate={{
          width: effectiveHot ? expandedWidth : collapsedWidth,
          height: effectiveHot ? TILE_SIZE + DOCK_PADDING * 2 : ANCHOR_SIZE,
        }}
        transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
        className={`absolute top-1/2 -translate-y-1/2 flex items-center bg-[var(--bg-panel)]/95 backdrop-blur-xl border border-black/12 dark:border-white/15 ${
          effectiveHot
            ? "rounded-xl px-[4px] shadow-[0_8px_24px_rgba(0,0,0,0.32)]"
            : "rounded-lg justify-center shadow-[0_3px_10px_rgba(0,0,0,0.16)] dark:shadow-[0_4px_12px_rgba(0,0,0,0.45)]"
        } ${isLeft ? "left-[3px] flex-row" : "right-[3px] flex-row-reverse"}`}
        style={{ overflow: effectiveHot ? "visible" : "hidden" }}
      >
        {/* Group anchor tile (also serves as the Reorder.Item drag handle). */}
        <div
          className="relative shrink-0 flex items-center justify-center"
          style={{
            width: effectiveHot ? TILE_SIZE : ANCHOR_SIZE,
            height: effectiveHot ? TILE_SIZE : ANCHOR_SIZE,
          }}
          onPointerDown={(e) => {
            dragControls.start(e);
          }}
        >
          <Tooltip
            content={entry.group.label}
            position={isLeft ? "right" : "left"}
            align="center"
            showOnHover={!effectiveHot}
          >
            <button
              type="button"
              onClick={onAnchorClick}
              aria-label={entry.group.label}
              className={`group relative flex items-center justify-center cursor-pointer outline-none transition-all duration-200 active:scale-95 [&_svg]:!w-[20px] [&_svg]:!h-[20px] ${
                effectiveHot
                  ? "w-[30px] h-[30px] rounded-lg text-[var(--text-main)] hover:bg-indigo-500/15 hover:text-indigo-400"
                  : "w-[34px] h-[34px] rounded-lg text-[var(--text-main)] hover:bg-indigo-500 hover:text-white"
              }`}
            >
              <span className="flex items-center justify-center transition-transform duration-200 group-hover:scale-105">
                {glyph}
              </span>
              {anyBusy && !effectiveHot && (
                <span className="absolute top-0.5 right-0.5 w-2 h-2 rounded-full bg-red-500 animate-pulse-lite shadow-[0_0_6px_rgba(239,68,68,0.65)]" />
              )}
            </button>
          </Tooltip>
        </div>

        {/* Hairline separator + fanned-out member tiles */}
        <AnimatePresence initial={false}>
          {effectiveHot && (
            <motion.div
              key="members"
              initial={{ opacity: 0, x: isLeft ? -6 : 6 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: isLeft ? -4 : 4 }}
              transition={{ duration: 0.16, ease: "easeOut" }}
              className={`flex items-center shrink-0 ${
                isLeft ? "flex-row" : "flex-row-reverse"
              }`}
            >
              <span
                aria-hidden
                className="w-px h-4 shrink-0 bg-[var(--border-subtle)] mx-1"
              />
              <div className="flex flex-row items-center gap-[4px]">
                {entry.members.map((member) => {
                  const displayName =
                    member.manifest?.displayName || member.uid;
                  const busy = isBusy(member.uid);
                  return (
                    <Tooltip
                      key={member.uid}
                      content={displayName}
                      position="top"
                      align="center"
                    >
                      <button
                        type="button"
                        onClick={(e) => onMemberClick(member.uid, e)}
                        aria-label={displayName}
                        className="group relative flex items-center justify-center w-[30px] h-[30px] rounded-lg shrink-0 cursor-pointer outline-none text-[var(--text-main)] transition-all duration-150 hover:bg-indigo-500 hover:text-white hover:shadow-[0_2px_10px_rgba(99,102,241,0.4)] active:scale-95 [&_svg]:!w-[18px] [&_svg]:!h-[18px] [&_img]:!w-[18px] [&_img]:!h-[18px] [&_img]:object-contain"
                      >
                        <span className="flex items-center justify-center transition-transform duration-150 group-hover:scale-110">
                          {member.icon || <Sparkles size={18} />}
                        </span>
                        {busy && (
                          <span className="absolute top-0.5 right-0.5 w-2 h-2 rounded-full bg-red-500 animate-pulse-lite shadow-[0_0_6px_rgba(239,68,68,0.65)]" />
                        )}
                      </button>
                    </Tooltip>
                  );
                })}
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </motion.div>
    </div>
  );
}
