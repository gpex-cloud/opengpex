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
import { Sparkles } from "lucide-react";

const DRAG_THRESHOLD_PX = 4;
const SIBLING_TRANSITION = "transform 180ms cubic-bezier(0.2, 0, 0, 1)";

interface DragState {
  uid: string;
  pointerId: number;
  startX: number;
  lastClientX: number;
  offsetX: number;
  active: boolean;
}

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
 * Uses native pointer drag with synchronous FLIP animation for siblings
 * during active reordering only. This avoids nesting a Framer Motion
 * Reorder.Group inside DrawerBar's own Reorder.Item projection tree, so
 * sibling drawer height changes never cause unwanted tab animations.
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
  const itemRefs = React.useRef<Record<string, HTMLDivElement | null>>({});
  const dragRef = React.useRef<DragState | null>(null);
  const didDragRef = React.useRef(false);
  const pendingFlipRef = React.useRef<Record<string, number> | null>(null);
  const [draggingUid, setDraggingUid] = React.useState<string | null>(null);

  const memberOrderKey = members.map((m) => m.uid).join("|");

  // Run FLIP synchronously before paint after a drag-triggered reorder so
  // both the dragged tab re-anchoring and sibling sliding happen cleanly
  // in the same frame without any jump.
  React.useLayoutEffect(() => {
    const prevLefts = pendingFlipRef.current;
    if (!prevLefts) return;
    pendingFlipRef.current = null;

    const drag = dragRef.current;
    const toAnimate: HTMLDivElement[] = [];

    for (const [uid, prevLeft] of Object.entries(prevLefts)) {
      const el = itemRefs.current[uid];
      if (!el) continue;
      const nextLeft = el.getBoundingClientRect().left;
      const deltaX = prevLeft - nextLeft;

      if (drag && drag.uid === uid && drag.active) {
        // Shift startX by the exact layout delta so the dragged tab stays
        // pinned under the pointer immediately after DOM reordering.
        drag.startX -= deltaX;
        drag.offsetX = drag.lastClientX - drag.startX;
        el.style.transition = "none";
        el.style.transform = `translateX(${drag.offsetX}px) scale(1.03)`;
        continue;
      }

      if (Math.abs(deltaX) > 0.5) {
        el.style.transition = "none";
        el.style.transform = `translateX(${deltaX}px)`;
        toAnimate.push(el);
      }
    }

    if (toAnimate.length > 0) {
      // Commit inverted positions before enabling transition back to 0.
      void toAnimate[0].offsetWidth;
      for (const el of toAnimate) {
        el.style.transition = SIBLING_TRANSITION;
        el.style.transform = "translateX(0px)";
      }
    }
  }, [memberOrderKey]);

  const clearItemTransforms = () => {
    for (const el of Object.values(itemRefs.current)) {
      if (!el) continue;
      el.style.transition = "";
      el.style.transform = "";
    }
  };

  const handlePointerDown = (uid: string, e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !onReorder || members.length <= 1) return;
    didDragRef.current = false;
    dragRef.current = {
      uid,
      pointerId: e.pointerId,
      startX: e.clientX,
      lastClientX: e.clientX,
      offsetX: 0,
      active: false,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;

    const moveDir = e.clientX - drag.lastClientX;
    drag.lastClientX = e.clientX;

    const deltaX = e.clientX - drag.startX;
    if (!drag.active) {
      if (Math.abs(deltaX) < DRAG_THRESHOLD_PX) return;
      drag.active = true;
      didDragRef.current = true;
      setDraggingUid(drag.uid);
      e.currentTarget.setPointerCapture(e.pointerId);
    }

    drag.offsetX = deltaX;
    const draggedEl = itemRefs.current[drag.uid];
    if (draggedEl) {
      draggedEl.style.transition = "none";
      draggedEl.style.transform = `translateX(${deltaX}px) scale(1.03)`;
    }

    // Only swap when pointer actually moves in the direction of the neighbor,
    // preventing oscillation when swapping a wide active tab with a narrow chip.
    if (moveDir === 0) return;

    const currentIndex = members.findIndex((m) => m.uid === drag.uid);
    if (currentIndex < 0) return;

    let targetIndex = currentIndex;
    if (moveDir < 0) {
      for (let i = currentIndex - 1; i >= 0; i--) {
        const el = itemRefs.current[members[i].uid];
        if (!el) continue;
        const rect = el.getBoundingClientRect();
        if (e.clientX < rect.left + rect.width * 0.5) {
          targetIndex = i;
        } else {
          break;
        }
      }
    } else {
      for (let i = currentIndex + 1; i < members.length; i++) {
        const el = itemRefs.current[members[i].uid];
        if (!el) continue;
        const rect = el.getBoundingClientRect();
        if (e.clientX > rect.left + rect.width * 0.5) {
          targetIndex = i;
        } else {
          break;
        }
      }
    }

    if (targetIndex !== currentIndex) {
      const prevLefts: Record<string, number> = {};
      for (const m of members) {
        const el = itemRefs.current[m.uid];
        if (el) prevLefts[m.uid] = el.getBoundingClientRect().left;
      }
      pendingFlipRef.current = prevLefts;

      const next = [...members];
      const [moved] = next.splice(currentIndex, 1);
      next.splice(targetIndex, 0, moved);
      onReorder?.(next.map((m) => m.uid));
    }
  };

  const finishDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    if (drag.active && e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }

    const draggedEl = itemRefs.current[drag.uid];
    if (drag.active && draggedEl) {
      draggedEl.style.transition = SIBLING_TRANSITION;
      draggedEl.style.transform = "translateX(0px)";
      window.setTimeout(() => {
        if (!dragRef.current) clearItemTransforms();
      }, 190);
    } else {
      clearItemTransforms();
    }

    dragRef.current = null;
    setDraggingUid(null);
  };

  return (
    <div
      className="group/tabs flex w-full items-end gap-[2px] px-1 border-b border-black/20 dark:border-white/20 overflow-x-auto scrollbar-none"
      style={{ scrollbarWidth: "none", msOverflowStyle: "none" }}
    >
      {members.map((member) => {
        const tabActive = member.uid === activeUid;
        const isDragged = member.uid === draggingUid;
        const displayName = member.manifest?.displayName || member.uid;
        return (
          <div
            key={member.uid}
            ref={(el) => {
              itemRefs.current[member.uid] = el;
            }}
            onPointerDown={(e) => handlePointerDown(member.uid, e)}
            onPointerMove={handlePointerMove}
            onPointerUp={finishDrag}
            onPointerCancel={finishDrag}
            className="relative flex min-w-0 items-end"
            style={{
              // Width economy: the active tab takes the remaining bar width;
              // inactive tabs collapse to a fixed icon chip whose name rides
              // the native tooltip.
              flex: tabActive ? "1 1 0%" : "0 0 28px",
              // Front card: the active tab rises above its siblings and one
              // pixel over the shelf line, fusing with the content below.
              zIndex: isDragged ? 20 : tabActive ? 10 : 0,
              marginBottom: tabActive ? -1 : 0,
            }}
          >
            <button
              type="button"
              onClick={(e) => {
                if (didDragRef.current) {
                  didDragRef.current = false;
                  e.preventDefault();
                  e.stopPropagation();
                  return;
                }
                onTabClick(member.uid, e);
              }}
              // Physical card: a skewed rounded backboard (::before) gives
              // gently slanted, ROUNDED sides — softer than a hard clip-path
              // trapezoid. Content sits above the backboard via `relative`.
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
          </div>
        );
      })}
    </div>
  );
}
