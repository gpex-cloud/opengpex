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

import React, { useMemo, useRef } from "react";
import { BuiltPlugin } from "@opengpex/editor/core/types";
import * as AE from "@opengpex/editor/core/motion/ae";
import { Sparkles } from "lucide-react";

const CLICK_CANCEL_DISTANCE_PX = 4;

/**
 * DrawerGroupTabs — the shell-rendered member tab bar attached seamlessly
 * above the shared DrawerPanel when a group entry is expanded, styled as
 * PHYSICAL tabs: each tab is a trapezoid card with slanted top corners,
 * resting on a shelf line (the bar's bottom border). The ACTIVE tab is
 * pulled to the front — taller, solid panel-colored, one pixel over the
 * shelf so it fuses with the content below — while inactive tabs stay
 * shorter and recessed behind it, collapsed to their ICON ONLY (the name
 * rides the native tooltip).
 *
 * Powered by `AE.Reorder.Group` (`axis="x"`), keeping the DOM frozen during
 * drag so sibling drawer height changes and unequal active/inactive tab widths
 * never cause unwanted projection animations or oscillation.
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
  const pointerDownXRef = useRef<number | null>(null);

  const items = useMemo(
    () => members.map((member) => ({ id: member.uid, member })),
    [members],
  );

  return (
    <AE.Reorder.Group
      axis="x"
      items={items}
      onReorder={(next) => onReorder?.(next.map((item) => item.id))}
      className="group/tabs flex w-full items-end gap-[2px] px-1 border-b border-black/20 dark:border-white/20 overflow-x-auto scrollbar-none"
    >
      {items.map(({ id, member }) => {
        const tabActive = id === activeUid;
        const displayName = member.manifest?.displayName || id;
        return (
          <AE.Reorder.Item
            key={id}
            id={id}
            className={`relative flex min-w-0 items-end ${
              tabActive ? "flex-1 z-10 -mb-px" : "flex-[0_0_28px] z-0"
            }`}
            draggingClassName="z-20"
          >
            {(handle) => (
              <button
                type="button"
                onPointerDown={(e) => {
                  pointerDownXRef.current = e.clientX;
                  if (onReorder) handle.startDrag(e);
                }}
                onClick={(e) => {
                  const startX = pointerDownXRef.current;
                  pointerDownXRef.current = null;
                  if (
                    startX !== null &&
                    Math.abs(e.clientX - startX) >= CLICK_CANCEL_DISTANCE_PX
                  ) {
                    e.preventDefault();
                    e.stopPropagation();
                    return;
                  }
                  onTabClick(id, e);
                }}
                // Physical card: a skewed rounded backboard (::before) gives
                // gently slanted, rounded sides. Content sits above via `relative`.
                className={`relative w-full flex items-center justify-center gap-1.5 outline-none cursor-pointer select-none transition-[color,background-color,height] duration-150 whitespace-nowrap before:absolute before:inset-0 before:skew-x-[-12deg] before:rounded-t-[8px] before:rounded-b-[2px] ${
                  tabActive
                    ? "h-[22px] px-3 text-neutral-900 dark:text-white text-[11px] font-semibold before:bg-white dark:before:bg-white/15 before:shadow-[0_-2px_6px_rgba(0,0,0,0.07)]"
                    : "h-[19px] px-0 text-[var(--text-muted)] text-[11px] font-medium before:bg-[#e5e7eb]/75 dark:before:bg-[#262626]/85 hover:text-[var(--text-main)] hover:before:bg-[#ececec]/90 dark:hover:before:bg-[#2e2e2e]/90"
                }`}
                title={displayName}
              >
                <span className="relative flex shrink-0 items-center [&_svg]:!w-3.5 [&_svg]:!h-3.5 [&_img]:!w-3.5 [&_img]:!h-3.5 [&_img]:object-contain">
                  {member.icon || <Sparkles size={14} />}
                </span>
                {tabActive && <span className="relative truncate">{displayName}</span>}
              </button>
            )}
          </AE.Reorder.Item>
        );
      })}
    </AE.Reorder.Group>
  );
}
