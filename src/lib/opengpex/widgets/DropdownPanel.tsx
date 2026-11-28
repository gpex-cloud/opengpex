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

import React, {
  ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { EDITOR_Z_INDEX } from "@opengpex/editor/core/helpers/config";
import EditorPortal from "@opengpex/editor/widgets/Portal";

const VIEWPORT_MARGIN = 8;
const MIN_BELOW_SPACE = 180;

interface Placement {
  /** Viewport-relative top (when opening downward) or bottom (when opening upward). */
  anchorY: number;
  left: number;
  width?: number;
  openUpward: boolean;
}

function samePlacement(a: Placement | null, b: Placement): boolean {
  return (
    a !== null &&
    a.anchorY === b.anchorY &&
    a.left === b.left &&
    a.width === b.width &&
    a.openUpward === b.openUpward
  );
}

/**
 * DropdownPanel — shared floating dropdown shell for in-panel pickers
 * (FontPicker, BrushPicker, etc.).
 *
 * Renders into the popup portal root so ancestor drawer overflow/height
 * never clips the dropdown, while tracking the trigger's viewport rect
 * across scroll and resize events.
 *
 * Positioning is stored in React state and computed from `anchorRef` before
 * the portal mounts, so the first painted frame is already in place (avoiding
 * a (0, 0) flash while `EditorPortal` resolves its mount target).
 */
export default function DropdownPanel({
  open,
  onClose,
  anchorRef,
  matchTriggerWidth = false,
  offset = 4,
  forModal = false,
  className = "",
  children,
}: {
  open: boolean;
  onClose: () => void;
  /** Ref of the trigger element the panel anchors to. */
  anchorRef: React.RefObject<HTMLElement | null>;
  /** Match the trigger element's width (default: content width). */
  matchTriggerWidth?: boolean;
  /** Vertical gap between the trigger edge and the panel (px). */
  offset?: number;
  /** Render in the modal portal segment when opened inside a modal dialog. */
  forModal?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [placement, setPlacement] = useState<Placement | null>(null);

  // Clear stale placement synchronously when closing so reopening never
  // flashes the previous trigger's coordinates.
  const [prevOpen, setPrevOpen] = useState(open);
  if (prevOpen !== open) {
    setPrevOpen(open);
    if (!open) {
      setPlacement(null);
    }
  }

  const updatePlacement = useCallback(() => {
    const anchor = anchorRef.current;
    if (!anchor) return;

    const rect = anchor.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    const spaceBelow = vh - rect.bottom - offset - VIEWPORT_MARGIN;
    const spaceAbove = rect.top - offset - VIEWPORT_MARGIN;
    const openUpward = spaceBelow < MIN_BELOW_SPACE && spaceAbove > spaceBelow;

    const anchorY = openUpward ? vh - rect.top + offset : rect.bottom + offset;

    const panelWidth = matchTriggerWidth
      ? rect.width
      : (panelRef.current?.offsetWidth ?? 0);

    let left = rect.left;
    if (panelWidth > 0 && left + panelWidth > vw - VIEWPORT_MARGIN) {
      left = vw - panelWidth - VIEWPORT_MARGIN;
    }
    left = Math.max(VIEWPORT_MARGIN, left);

    const next: Placement = {
      anchorY,
      left,
      width: matchTriggerWidth ? rect.width : undefined,
      openUpward,
    };

    setPlacement((prev) => (samePlacement(prev, next) ? prev : next));
  }, [anchorRef, matchTriggerWidth, offset]);

  // Compute initial placement and re-clamp once the panel DOM node mounts
  // (so non-matchTriggerWidth panels also clamp cleanly against the right edge).
  const isPlaced = placement !== null;
  useLayoutEffect(() => {
    if (!open) return;
    updatePlacement();
  }, [open, updatePlacement, isPlaced]);

  // Keep panel glued to trigger across ancestor drawer scrolls, window resize,
  // and trigger layout shifts.
  useEffect(() => {
    if (!open) return;

    window.addEventListener("scroll", updatePlacement, true);
    window.addEventListener("resize", updatePlacement);

    const anchor = anchorRef.current;
    const ro =
      anchor && typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(updatePlacement)
        : null;
    if (ro && anchor) ro.observe(anchor);

    return () => {
      window.removeEventListener("scroll", updatePlacement, true);
      window.removeEventListener("resize", updatePlacement);
      ro?.disconnect();
    };
  }, [open, anchorRef, updatePlacement]);

  // Close on outside pointer-down or Escape.
  useEffect(() => {
    if (!open) return;

    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (anchorRef.current?.contains(target)) return;
      if (panelRef.current?.contains(target)) return;
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };

    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onClose, anchorRef]);

  if (!open || !placement) return null;

  const zIndex = forModal
    ? EDITOR_Z_INDEX.MODAL.POPOVER
    : EDITOR_Z_INDEX.POPUP.POPOVER;

  return (
    <EditorPortal segment={forModal ? "modal" : "popup"}>
      <div
        ref={panelRef}
        className={`pointer-events-auto fixed rounded-xl border border-zinc-200/90 dark:border-white/10 bg-white/95 dark:bg-[#2b2b2b]/95 backdrop-blur-xl
          shadow-2xl shadow-black/40 flex flex-col overflow-hidden
          animate-in fade-in duration-150 ${
            placement.openUpward
              ? "slide-in-from-bottom-1"
              : "slide-in-from-top-1"
          } ${className}`}
        style={{
          zIndex,
          left: placement.left,
          ...(placement.openUpward
            ? { bottom: placement.anchorY }
            : { top: placement.anchorY }),
          ...(placement.width !== undefined
            ? { width: placement.width, minWidth: placement.width }
            : undefined),
        }}
        role="listbox"
      >
        {children}
      </div>
    </EditorPortal>
  );
}
