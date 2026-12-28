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
import {
  animate,
  motion,
  useDragControls,
  useMotionValue,
  useTransform,
} from "framer-motion";
import PluginSlot from "../PluginSlot";
import { WorkspaceStyleItem } from "../../Workspace.styles";

/** Horizontal gesture thresholds for drawer header drag/flick actions. */
const GESTURE_LOCK_PX = 6;       // Deadzone before locking vertical vs horizontal
const COLLAPSE_DISTANCE_PX = 72; // Outward drag distance to collapse
const COLLAPSE_VELOCITY = 0.45;  // Outward flick velocity (px/ms) to collapse
const COLLAPSE_FLICK_MIN_PX = 24;
const SWITCH_DISTANCE_PX = 140;  // Inward drag distance to switch side
const SWITCH_VELOCITY = 0.65;    // Inward flick velocity (px/ms) to switch side
const SWITCH_FLICK_MIN_PX = 40;
const INWARD_RUBBER_MAX_PX = 180;
const INWARD_RUBBER_FACTOR = 0.65;

/* ────────────────────────────────────────────────────────────────────────
 * Drag capability contract (shell ⇄ drawer plugins)
 * ──────────────────────────────────────────────────────────────────────── */

/**
 * Contract between the workspace shell (DrawerBar, which owns the drag
 * controls of each Reorder.Item) and drawer plugins rendered through
 * PluginSlot, which live behind a plugin boundary and cannot receive refs or
 * handlers through props. The shell provides two capabilities:
 *
 * - startDrag: begins tracking a drag of the owning sidebar item from the
 *   given pointer event. Tracking alone does not move anything; the item only
 *   starts following the pointer once it actually moves, so a plain click on
 *   the same element still fires its own onClick afterwards (this is what
 *   makes "press-drag to reorder, click to open a dropdown" coexist on the
 *   same title).
 * - isDragActive: true while a drag of this item is running or within the
 *   short post-release window. Used to swallow the synthetic click that
 *   browsers fire at pointerup even after a real drag, which would otherwise
 *   toggle dropdowns or buttons as a side effect of reordering.
 * - isolate: isolates the owning drawer within its side of the workspace —
 *   every other drawer docked on the same side closes, drawers docked on the
 *   opposite side keep their current state. Wired to a double click on the
 *   title zone (a double click never engages the drag, so the two gestures
 *   coexist on the same element).
 */
export interface DrawerDragCapabilities {
  startDrag: (e: React.PointerEvent) => void;
  isDragActive: () => boolean;
  isolate: () => void;
}

const DrawerDragContext = React.createContext<DrawerDragCapabilities | null>(
  null
);

export function useDrawerDrag(): DrawerDragCapabilities | null {
  return React.useContext(DrawerDragContext);
}

/**
 * Provider mounted by the workspace shell around each plugin panel slot.
 */
export function DrawerDragProvider({
  capabilities,
  children,
}: {
  capabilities: DrawerDragCapabilities;
  children: React.ReactNode;
}) {
  return (
    <DrawerDragContext.Provider value={capabilities}>
      {children}
    </DrawerDragContext.Provider>
  );
}

/** Elements that must never start a drawer drag when pressed. */
const DRAG_EXEMPT_SELECTOR =
  '[data-no-drag], button, a, input, select, textarea, [role="combobox"], [role="listbox"], [role="slider"]';

function shouldStartDrag(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return true;
  return !target.closest(DRAG_EXEMPT_SELECTOR);
}

/**
 * Shared header for sidebar drawer panels: leading icon + title (optionally
 * interactive, e.g. an environment selector dropdown) on the left, arbitrary
 * action buttons on the right. The icon + title zone doubles as the drag
 * anchor for reordering the panel inside the DrawerBar, delegated to the
 * workspace shell through DrawerDragProvider; the actions zone is excluded
 * from dragging by design.
 */
export function DrawerHeader({
  icon,
  title,
  leftExtras,
  actions,
  actionsClassName = '',
  className = '',
}: {
  icon: React.ReactNode;
  title: React.ReactNode;
  /** Extra non-draggable content rendered right after the title on the left. */
  leftExtras?: React.ReactNode;
  actions?: React.ReactNode;
  /** Extra classes for the actions wrapper (e.g. an item gap like gap-1.5). */
  actionsClassName?: string;
  className?: string;
}) {
  const drag = useDrawerDrag();

  return (
    <motion.div
      layout="position"
      className={`flex items-center justify-between h-6 shrink-0 ${className}`}
    >
      <div className="flex items-center gap-2">
        <div
          className="flex items-center gap-2 select-none cursor-grab active:cursor-grabbing"
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            if (!shouldStartDrag(e.target)) return;
            drag?.startDrag(e);
          }}
          // Swallow the click that follows a completed drag so reordering
          // from the title zone never toggles a dropdown or button.
          onClickCapture={(e) => {
            if (drag?.isDragActive()) {
              e.preventDefault();
              e.stopPropagation();
            }
          }}
          onDoubleClick={(e) => {
            if (e.button !== 0) return;
            if (!shouldStartDrag(e.target)) return;
            drag?.isolate();
          }}
        >
          {/* The whole icon+title drag zone paints the grab hand as one
              connected affordance. A title that is itself a dropdown keeps
              the pointer: ActionDropdown's trigger carries its own
              cursor-pointer, and an element's own cursor rule overrides the
              inherited grab — no per-caller branching needed. */}
          <span className="flex items-center">
            {icon}
          </span>
          {title}
        </div>
        {leftExtras}
      </div>
      {actions ? (
        <div className={`flex items-center ${actionsClassName}`}>{actions}</div>
      ) : null}
    </motion.div>
  );
}

/* ────────────────────────────────────────────────────────────────────────
 * DrawerPanel — the shared floating drawer panel
 * ──────────────────────────────────────────────────────────────────────── */

/**
 * DrawerPanel — the floating drawer panel, shared by every bar entry
 * kind. One implementation of the panel shell: slide-in container, blur
 * backdrop, axis-locked header drag gestures (vertical = reorder, outward
 * drag/flick = collapse, inward drag/flick = switch side), and the
 * PluginSlot hosting the drawer plugin itself.
 *
 * The entry components own everything around it (Reorder.Item, drag
 * controls, height animation, collapsed pill / group tab strip) and inject
 * the panel's behavior through callbacks, because two semantics differ per
 * entry kind:
 * - `onSwitchSide`: a standalone drawer moves its own uid; a group entry
 *   moves the group slot entry (moving a member uid would tear it out of
 *   the group's slot and resurrect it standalone on the other side).
 * - `onCollapse` / `onIsolate` / `onUserEngaged`: standalone drawers act on
 *   their own uid; group entries act on the ACTIVE member uid (derived
 *   state does the rest — removing the active member collapses the group).
 *
 * `header` renders attached above the panel body (the group's member tab
 * strip; standalone drawers pass nothing). The plugin content is resolved
 * through `PluginSlot name={plugin.slot}`: standalone drawers declare
 * `SIDE_BAR`, group members declare their group slot — one rule covers both.
 */
export function DrawerPanel({
  plugin,
  side,
  styles,
  panelWidth,
  dragControls,
  isDraggingRef,
  header,
  onSwitchSide,
  onCollapse,
  onIsolate,
  onUserEngaged,
  onMeasuredHeight,
}: {
  plugin: BuiltPlugin;
  side: "left" | "right";
  styles: Record<string, WorkspaceStyleItem>;
  panelWidth: number;
  dragControls: ReturnType<typeof useDragControls>;
  isDraggingRef: React.RefObject<boolean>;
  /** Attached above the panel body (group tab strip). */
  header?: React.ReactNode;
  onSwitchSide: (e?: React.MouseEvent) => void;
  onCollapse: () => void;
  onIsolate: () => void;
  onUserEngaged: () => void;
  onMeasuredHeight: (height: number) => void;
}) {
  // Live horizontal drag offset kept on a MotionValue separate from the
  // mount/exit `animate.x` channel so the two never fight each other.
  const dragOffsetX = useMotionValue(0);
  const outwardSign = side === "right" ? 1 : -1;
  // Subtle fade as the user pushes the panel outward toward the screen edge.
  const dragOpacity = useTransform(dragOffsetX, (x) => {
    const outward = x * outwardSign;
    if (outward <= 0) return 1;
    return Math.max(0.55, 1 - outward / (COLLAPSE_DISTANCE_PX * 2.5));
  });

  const horizontalDraggingRef = React.useRef(false);
  const gestureCleanupRef = React.useRef<(() => void) | null>(null);
  const horizontalResetTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  React.useEffect(() => {
    return () => {
      gestureCleanupRef.current?.();
      if (horizontalResetTimerRef.current) {
        clearTimeout(horizontalResetTimerRef.current);
      }
    };
  }, []);

  // Axis-locked gesture dispatcher passed through DrawerDragProvider.
  // Defers calling Framer Motion's dragControls.start() until pointer travel
  // crosses the deadzone along the vertical axis, keeping vertical reorder
  // completely isolated from horizontal collapse/switch-side gestures.
  const startGestureDrag = React.useCallback(
    (startEvent: React.PointerEvent) => {
      gestureCleanupRef.current?.();

      const startX = startEvent.clientX;
      const startY = startEvent.clientY;
      let lastX = startX;
      let lastTime = performance.now();
      let velocityX = 0; // px/ms
      let axis: "vertical" | "horizontal" | null = null;
      let active = true;

      const detach = () => {
        if (!active) return;
        active = false;
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onEnd);
        window.removeEventListener("pointercancel", onEnd);
        gestureCleanupRef.current = null;
      };

      const onMove = (ev: PointerEvent) => {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;

        if (axis === null) {
          if (Math.hypot(dx, dy) < GESTURE_LOCK_PX) return;
          if (Math.abs(dy) >= Math.abs(dx)) {
            axis = "vertical";
            detach();
            dragControls.start(startEvent);
            return;
          }
          axis = "horizontal";
          horizontalDraggingRef.current = true;
          if (horizontalResetTimerRef.current) {
            clearTimeout(horizontalResetTimerRef.current);
            horizontalResetTimerRef.current = null;
          }
        }

        const now = performance.now();
        const dt = now - lastTime;
        if (dt > 0) {
          // Exponential smoothing keeps release velocity stable across samples.
          const instVx = (ev.clientX - lastX) / dt;
          velocityX = velocityX * 0.4 + instVx * 0.6;
          lastX = ev.clientX;
          lastTime = now;
        }

        const outwardDx = dx * outwardSign;
        if (outwardDx >= 0) {
          dragOffsetX.set(dx);
        } else {
          const inwardDx = -outwardDx;
          const damped =
            Math.min(inwardDx, INWARD_RUBBER_MAX_PX) * INWARD_RUBBER_FACTOR;
          dragOffsetX.set(-outwardSign * damped);
        }
      };

      const onEnd = (ev: PointerEvent) => {
        detach();
        if (axis !== "horizontal") return;

        const dx = ev.clientX - startX;
        const outwardDx = dx * outwardSign;
        const inwardDx = -outwardDx;
        const outwardVx = velocityX * outwardSign;
        const inwardVx = -outwardVx;

        if (
          outwardDx >= COLLAPSE_DISTANCE_PX ||
          (outwardDx >= COLLAPSE_FLICK_MIN_PX && outwardVx >= COLLAPSE_VELOCITY)
        ) {
          // Keep dragOffsetX at the release position so the outer exit
          // animation continues smoothly outward instead of snapping back to 0.
          onCollapse();
        } else if (
          inwardDx >= SWITCH_DISTANCE_PX ||
          (inwardDx >= SWITCH_FLICK_MIN_PX && inwardVx >= SWITCH_VELOCITY)
        ) {
          // Same: leave dragOffsetX as-is; the remount on the opposite side
          // initializes a fresh MotionValue(0).
          onSwitchSide();
        } else {
          animate(dragOffsetX, 0, {
            type: "spring",
            stiffness: 420,
            damping: 32,
          });
        }

        // Keep horizontalDraggingRef raised briefly to swallow the synthetic
        // click event browsers fire after pointerup.
        horizontalResetTimerRef.current = setTimeout(() => {
          horizontalDraggingRef.current = false;
          horizontalResetTimerRef.current = null;
        }, 80);
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onEnd);
      window.addEventListener("pointercancel", onEnd);
      gestureCleanupRef.current = detach;
    },
    [dragControls, dragOffsetX, onCollapse, onSwitchSide, outwardSign],
  );

  // Report the panel height upward: the entry's height animation wrapper
  // needs the measured height to retract gracefully while closing.
  const observerRef = React.useRef<ResizeObserver | null>(null);
  const panelRef = React.useCallback((node: HTMLDivElement | null) => {
    if (node) {
      const observer = new ResizeObserver((entries) => {
        for (const entry of entries) {
          const height = entry.target.clientHeight;
          if (height > 0) {
            onMeasuredHeight(height);
          }
        }
      });
      observer.observe(node);
      observerRef.current = observer;
    } else {
      if (observerRef.current) {
        observerRef.current.disconnect();
        observerRef.current = null;
      }
    }
  }, [onMeasuredHeight]);

  return (
    <motion.div
      ref={panelRef}
      layout={false}
      onPointerDownCapture={onUserEngaged}
      onKeyDownCapture={onUserEngaged}
      initial={{
        x: side === "left" ? -panelWidth : panelWidth,
        opacity: 0,
      }}
      // Width lives in `animate` (not only in `style`) so a group switching
      // its active member transitions the panel to the new member width.
      animate={{ x: 0, opacity: 1, width: panelWidth }}
      exit={{
        x: (side === "left" ? -panelWidth : panelWidth) as number,
        opacity: 0,
      }}
      transition={{ duration: 0.3, ease: "easeOut" }}
      className="relative flex flex-col pointer-events-auto shrink-0"
      style={{
        zIndex: 900,
        overflow: "visible",
      }}
    >
      <motion.div
        className="relative flex flex-col w-full"
        style={{ x: dragOffsetX, opacity: dragOpacity }}
      >
        {/* Attached header (e.g. DrawerGroupTabs) joined seamlessly above the
            panel body, sharing the parent motion.div's exact panelWidth. */}
        {header ? <div className="w-full">{header}</div> : null}

        <div
          className={`${styles.sidebarFloating.className} relative w-full ${
            header ? "rounded-t-none! border-t-0!" : ""
          }`}
          style={{ overflow: "visible" }}
        >
          {/* Blur layer: childless sibling so inner animations don't re-blur the backdrop */}
          <div
            aria-hidden
            className={`${styles.sidebarFloatingBackdrop.className} ${
              header ? "rounded-t-none! top-0!" : ""
            }`}
          />
          <div className={`${styles.sidebarInner.className} relative`}>
            <DrawerDragProvider
              capabilities={{
                startDrag: startGestureDrag,
                isDragActive: () =>
                  isDraggingRef.current === true ||
                  horizontalDraggingRef.current,
                isolate: onIsolate,
              }}
            >
              <PluginSlot
                name={plugin.slot}
                filter={plugin.uid}
                fallback={<DrawerSkeleton />}
              />
            </DrawerDragProvider>
          </div>
        </div>
      </motion.div>
    </motion.div>
  );
}

/**
 * Loading skeleton shown while a drawer plugin panel mounts inside the
 * PluginSlot fallback. Non-exported: this file is its only consumer.
 */
function DrawerSkeleton() {
  return (
    <div className="flex flex-col gap-4 pt-2 pb-2 w-full h-full animate-pulse-lite pointer-events-none select-none">
      {/* Title bar skeleton */}
      <div className="flex items-center gap-3 mb-1 mt-1">
        <div className="w-5 h-5 rounded-[6px] bg-[var(--border-subtle)] " />
        <div className="h-3 w-20 rounded-full bg-[var(--border-subtle)] " />
      </div>

      {/* Option group skeleton */}
      <div className="flex flex-col gap-2">
        <div className="h-8 w-full rounded-xl bg-[var(--border-subtle)] " />
        <div className="h-8 w-full rounded-xl bg-[var(--border-subtle)] " />
        <div className="h-8 w-2/3 rounded-xl bg-[var(--border-subtle)] " />
      </div>

      {/* Large block skeleton (simulates list or tree structure) */}
      <div className="mt-4 flex flex-col gap-2">
        <div className="h-2 w-12 rounded-full bg-[var(--border-subtle)] mb-1" />
        <div className="h-10 w-full rounded-2xl bg-[var(--border-subtle)] " />
        <div className="h-10 w-full rounded-2xl bg-[var(--border-subtle)] " />
        <div className="h-10 w-full rounded-2xl bg-[var(--border-subtle)] " />
      </div>
    </div>
  );
}
