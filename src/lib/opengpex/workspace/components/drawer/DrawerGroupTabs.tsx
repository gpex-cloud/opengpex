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
import { BuiltPlugin } from "@opengpex/editor/core/types";
import { Reorder } from "framer-motion";
import { Sparkles } from "lucide-react";

/**
 * DrawerGroupTabs — the shell-rendered member tab bar attached seamlessly
 * above the shared DrawerPanel when a group entry is expanded, styled as
 * PHYSICAL tabs: each tab is a trapezoid card with slanted top corners
 * (clip-path), resting on a shelf line (the bar's bottom border). The
 * ACTIVE tab is pulled to the front — taller, solid panel-colored, one
 * pixel over the shelf so it fuses with the content below — while inactive
 * tabs stay shorter and recessed behind it, collapsed to their ICON ONLY
 * (the name rides the native tooltip): the bar's width belongs to the one
 * label the user is actually looking at.
 *
 * Supports horizontal press-drag reordering via Framer Motion's
 * Reorder.Group (`axis="x"`). A drag flag swallows the synthetic click fired
 * on pointerup so reordering never triggers a tab switch or double-click
 * isolate. Click activation routes through `onTabClick` with toggle-off
 * disabled at the bar level.
 */
export function DrawerGroupTabs({
  members,
  activeUid,
  onTabClick,
  onReorder,
}: {
  members: BuiltPlugin[];
  /** Active member uid; null renders every tab idle (collapsed-adjacent states). */
  activeUid: string | null;
  onTabClick: (uid: string, e: React.MouseEvent) => void;
  /** Called with the new member uid order when the user drags tabs. */
  onReorder?: (nextUids: string[]) => void;
}) {
  const [isDragging, setIsDragging] = React.useState(false);
  const isDraggingRef = React.useRef(false);
  const resetTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  React.useEffect(() => {
    return () => {
      if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
    };
  }, []);

  const markDragStart = () => {
    if (resetTimerRef.current) {
      clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }
    isDraggingRef.current = true;
    setIsDragging(true);
  };

  const markDragEnd = () => {
    if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
    resetTimerRef.current = setTimeout(() => {
      isDraggingRef.current = false;
      setIsDragging(false);
      resetTimerRef.current = null;
    }, 80);
  };

  // Reorder.Item always passes `drag="x"` internally, which causes Framer
  // Motion's MeasureLayout to ignore `layoutDependency` and run FLIP on every
  // render. Setting the layout transition duration to 0 while not dragging
  // keeps `onLayoutMeasure` active (accurate drag hitboxes after tab switches)
  // while eliminating any sliding animation when `activeUid` changes.
  return (
    <Reorder.Group
      axis="x"
      values={members}
      onReorder={(next) => onReorder?.(next.map((m) => m.uid))}
      className="group/tabs flex w-full items-end gap-[2px] px-1 border-b border-black/20 dark:border-white/20 overflow-x-auto scrollbar-none"
      style={{ scrollbarWidth: "none", msOverflowStyle: "none" }}
    >
      {members.map((member) => {
        const tabActive = member.uid === activeUid;
        const displayName = member.manifest?.displayName || member.uid;
        return (
          <Reorder.Item
            key={member.uid}
            value={member}
            layout="position"
            transition={{
              layout: isDragging
                ? { duration: 0.18, ease: "easeOut" }
                : { duration: 0 },
            }}
            onDragStart={markDragStart}
            onDragEnd={markDragEnd}
            whileDrag={{ scale: 1.03 }}
            className="relative flex min-w-0 items-end"
            style={{
              // Width economy: the active tab takes the remaining bar width;
              // inactive tabs collapse to a fixed icon chip whose name rides
              // the native tooltip.
              flex: tabActive ? "1 1 0%" : "0 0 28px",
              // Front card: the active tab rises above its siblings and one
              // pixel over the shelf line, fusing with the content below.
              zIndex: tabActive ? 10 : 0,
              marginBottom: tabActive ? -1 : 0,
            }}
          >
            <button
              type="button"
              onClick={(e) => {
                if (isDraggingRef.current) {
                  e.preventDefault();
                  e.stopPropagation();
                  return;
                }
                onTabClick(member.uid, e);
              }}
              // Physical card: a skewed rounded backboard (::before) gives
              // gently slanted, ROUNDED sides — softer than a hard clip-path
              // trapezoid. Content sits above the backboard via `relative`.
              // Scope CSS transitions away from transform/width so they never
              // compete with Framer Motion's reorder FLIP animation.
              className={`relative w-full flex items-center justify-center gap-1.5 outline-none cursor-pointer select-none transition-[color,background-color,height] duration-150 whitespace-nowrap before:absolute before:inset-0 before:skew-x-[-12deg] before:rounded-t-[8px] before:rounded-b-[2px] ${
                tabActive
                  ? 'h-[22px] px-3 text-neutral-900 dark:text-white text-[11px] font-semibold before:bg-white dark:before:bg-white/15 before:shadow-[0_-2px_6px_rgba(0,0,0,0.07)]'
                  : 'h-[19px] px-0 text-[var(--text-muted)] text-[11px] font-medium before:bg-[#e5e7eb]/75 dark:before:bg-[#262626]/85 hover:text-[var(--text-main)] hover:before:bg-[#ececec]/90 dark:hover:before:bg-[#2e2e2e]/90'
              }`}
              title={displayName}
            >
              <span className="relative flex shrink-0 items-center [&_svg]:!w-3.5 [&_svg]:!h-3.5 [&_img]:!w-3.5 [&_img]:!h-3.5 [&_img]:object-contain">
                {member.icon || <Sparkles size={14} />}
              </span>
              {tabActive && <span className="relative truncate">{displayName}</span>}
            </button>
          </Reorder.Item>
        );
      })}
    </Reorder.Group>
  );
}
