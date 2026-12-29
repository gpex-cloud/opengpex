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

/* eslint-disable react-hooks/set-state-in-effect */

import React, { useState, useEffect, useRef, useLayoutEffect, useCallback } from "react";
import { X } from "lucide-react";
import { Motion } from "@opengpex/editor/core/motion";
import EditorPortal from "./Portal";
import { useEditorState } from "@opengpex/editor/core/context";

export type PopupPanelSize = "sm" | "md" | "lg";

/**
 * Single source of truth for PopupPanel size presets.
 * Shared by both Tailwind size classes and BR anchor positioning fallback.
 */
export const PANEL_SIZES: Record<
  PopupPanelSize,
  { width: number; height: number; widthClass: string; heightClass: string }
> = {
  sm: { width: 320, height: 480, widthClass: "w-80", heightClass: "h-[480px] max-h-[480px]" },
  md: { width: 650, height: 550, widthClass: "w-[650px]", heightClass: "h-[550px] max-h-[550px]" },
  lg: { width: 1120, height: 720, widthClass: "w-[1120px]", heightClass: "h-[720px] max-h-[720px]" },
};

const WIDTH_CLASS_RE = /^(?:!|[a-z0-9-]+:)*(?:w-|min-w-|max-w-)/;
const HEIGHT_CLASS_RE = /^(?:!|[a-z0-9-]+:)*(?:h-|min-h-|max-h-)/;

export interface PopupPanelProps {
  isVisible: boolean;
  onClose: () => void;
  title: string;
  subTitle?: string;
  icon: React.ReactNode;
  children: React.ReactNode;
  size?: PopupPanelSize;
  anchor?: string;
  anchorBottom?: number;
  anchorX?: number;
  className?: string;
  closeOnMouseLeave?: boolean;
  closeOnOutsideClick?: boolean;
  position?: "AN" | "CT" | "BL" | "BR";
  /** Optional content rendered in the header right area, before the close button */
  headerRight?: React.ReactNode;
  /** Optional scroll configuration for internal content area (default: true) */
  scrollable?: boolean;
  /** Optional key that resets dragged position when changed (e.g. expanded state) */
  resetDragKey?: string | number | boolean;
}

export function PopupPanel({
  isVisible,
  onClose,
  title,
  subTitle,
  icon,
  children,
  size = "md",
  anchor,
  anchorBottom = 20,
  anchorX = 20,
  className = "",
  closeOnMouseLeave = false,
  closeOnOutsideClick = true,
  position,
  headerRight,
  scrollable = true,
  resetDragKey,
}: PopupPanelProps) {
  const { state } = useEditorState();
  const panelRef = useRef<HTMLDivElement>(null);

  const [coords, setCoords] = useState<{
    x: number | string;
    b: number | string;
  }>({ x: "auto", b: "auto" });
  const [stackOffset, setStackOffset] = useState(0);
  const [isReady, setIsReady] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [hasDragged, setHasDragged] = useState(false);
  const [active, setActive] = useState(false);

  const dragStartPos = useRef({ x: 0, y: 0 });
  const dragStartCoords = useRef({ x: 0, b: 0 });

  const finalPosition = position || (anchor ? "AN" : "CT");
  const leftInset = (state.ui.theme.config.insets.fixed?.left ?? 0) + (state.ui.theme.config.insets.varied?.left ?? 0);
  const rightInset = (state.ui.theme.config.insets.fixed?.right ?? 0) + (state.ui.theme.config.insets.varied?.right ?? 0);

  const recalculateStacking = useCallback(() => {
    if (!panelRef.current || !isVisible || hasDragged || finalPosition === "CT")
      return;

    const allPanels = Array.from(
      document.querySelectorAll(
        `.popup-panel-container[data-position="${finalPosition}"][data-visible="true"]`,
      ),
    ) as HTMLElement[];
    const myIndex = allPanels.indexOf(panelRef.current);

    if (myIndex <= 0) {
      setStackOffset(0);
      setIsReady(true);
      return;
    }

    let offset = 0;
    for (let i = 0; i < myIndex; i++) {
      offset += allPanels[i].offsetWidth + 16;
    }
    setStackOffset(offset);
    setIsReady(true);
  }, [isVisible, hasDragged, finalPosition]);

  useEffect(() => {
    setHasDragged(false);
  }, [size, resetDragKey]);

  useEffect(() => {
    if (!isVisible) {
      setActive(false);
      setHasDragged(false);
      setStackOffset(0);
      setIsReady(false);
      return;
    }

    const handleClickOutside = (e: MouseEvent) => {
      if (!closeOnOutsideClick) return;
      const target = e.target as HTMLElement;
      if (panelRef.current?.contains(target)) return;
      if (target.closest("[data-panel-toggle]")) return;
      if (target.closest(".popup-panel-container")) return;
      onClose();
    };

    const observer = new MutationObserver(() => recalculateStacking());
    const portalRoot = document.getElementById("editor-portal-root");
    if (portalRoot) {
      observer.observe(portalRoot, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["data-visible"],
      });
    }

    const timer = setTimeout(() => {
      document.addEventListener("mousedown", handleClickOutside);
      recalculateStacking();
    }, 10);

    return () => {
      clearTimeout(timer);
      observer.disconnect();
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, [isVisible, onClose, closeOnOutsideClick, finalPosition, recalculateStacking]);

  useLayoutEffect(() => {
    if (isVisible && !hasDragged) {
      if (finalPosition === "BL") {
        setCoords({ x: anchorX + leftInset + stackOffset, b: anchorBottom });
      } else if (finalPosition === "BR") {
        const w = panelRef.current?.offsetWidth || PANEL_SIZES[size].width;
        setCoords({
          x: window.innerWidth - w - anchorX - rightInset - stackOffset,
          b: anchorBottom,
        });
      } else if (finalPosition === "AN" && anchor) {
        const anchorEl = document.getElementById(anchor);
        if (anchorEl) {
          const rect = anchorEl.getBoundingClientRect();
          setCoords({
            x: rect.right + 20 + stackOffset,
            b: Math.max(20, window.innerHeight - rect.bottom),
          });
        }
      } else if (finalPosition === "CT") {
        setCoords({ x: "auto", b: "auto" });
      }

      if (isReady || finalPosition === "CT") {
        setActive(true);
      }
    }
  }, [
    isVisible,
    anchor,
    anchorX,
    anchorBottom,
    finalPosition,
    leftInset,
    rightInset,
    hasDragged,
    stackOffset,
    isReady,
    size,
  ]);

  useEffect(() => {
    if (!active || !panelRef.current) return;
    const initialX =
      finalPosition === "CT" ? 0 : finalPosition === "BR" ? 20 : -20;
    Motion.fromTo(
      panelRef.current,
      {
        opacity: 0,
        x: initialX,
        y: finalPosition === "CT" ? 20 : 0,
        scale: 0.95,
      },
      {
        opacity: 1,
        x: 0,
        y: 0,
        scale: 1,
        duration: 0.4,
        ease: "expo.out",
        overwrite: "auto",
        clearProps: "transform",
      },
    );
  }, [active, finalPosition]);

  const handleMouseDown = (e: React.MouseEvent) => {
    if (!panelRef.current) return;
    const target = e.target as HTMLElement;
    if (
      target.closest("button") ||
      target.closest("input") ||
      target.closest("select") ||
      target.closest("a")
    )
      return;

    if (finalPosition === "CT" && !hasDragged) {
      const rect = panelRef.current.getBoundingClientRect();
      setCoords({ x: rect.left, b: window.innerHeight - rect.bottom });
      setHasDragged(true);
    }

    setIsDragging(true);
    const rect = panelRef.current.getBoundingClientRect();
    dragStartPos.current = { x: e.clientX, y: e.clientY };
    dragStartCoords.current = {
      x: rect.left,
      b: window.innerHeight - rect.bottom,
    };
    e.preventDefault();
  };

  useEffect(() => {
    if (!isDragging) return;
    const handleMouseMove = (e: MouseEvent) => {
      const deltaX = e.clientX - dragStartPos.current.x;
      const deltaY = e.clientY - dragStartPos.current.y;
      setCoords({
        x: dragStartCoords.current.x + deltaX,
        b: dragStartCoords.current.b - deltaY,
      });
      setHasDragged(true);
    };
    const handleMouseUp = () => setIsDragging(false);
    document.addEventListener("mousemove", handleMouseMove);
    document.addEventListener("mouseup", handleMouseUp);
    return () => {
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseup", handleMouseUp);
    };
  }, [isDragging]);

  if (!isVisible && !active) return null;

  const containerStyle: React.CSSProperties =
    finalPosition === "CT" && !hasDragged
      ? {
          position: "fixed",
          inset: 0,
          paddingLeft: `${leftInset}px`,
          paddingRight: `${rightInset}px`,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          pointerEvents: "none",
          zIndex: 150,
        }
      : {
          position: "fixed",
          zIndex: 150,
          pointerEvents: "none",
          bottom: coords.b,
          left: coords.x,
        };

  const getSizeClasses = () => {
    const tokens = className.split(/\s+/).filter(Boolean);
    const hasCustomWidth = tokens.some((c) => WIDTH_CLASS_RE.test(c));
    const hasCustomHeight = tokens.some((c) => HEIGHT_CLASS_RE.test(c));
    const preset = PANEL_SIZES[size];

    const wClass = hasCustomWidth ? "" : preset.widthClass;
    const hClass = hasCustomHeight ? "" : preset.heightClass;

    return `${wClass} ${hClass}`.trim();
  };

  return (
    <EditorPortal>
      <div style={containerStyle}>
        <div
          ref={panelRef}
          onMouseLeave={() => {
            if (closeOnMouseLeave && !isDragging) onClose();
          }}
          style={{ opacity: active ? 1 : 0 }}
          className={`
            bg-[var(--bg-panel)] border border-[var(--border-subtle)] 
            rounded-2xl shadow-2xl pointer-events-auto flex flex-col popup-panel-container 
            transition-[width,height,box-shadow] duration-300 overflow-hidden
            ${isDragging ? "select-none ring-2 ring-indigo-500/35 cursor-grabbing shadow-indigo-500/10" : ""} 
            ${getSizeClasses()}
            ${className}
          `}
          data-position={finalPosition}
          data-visible={isVisible}
          data-role="ui"
        >
          {/* Header */}
          <div
            onMouseDown={handleMouseDown}
            className="flex items-center justify-between px-4 py-2.5 border-b border-[var(--border-subtle)] flex-shrink-0 cursor-grab active:cursor-grabbing hover:bg-[var(--bg-stage)] dark:hover:bg-white/[0.06] transition-colors"
          >
            <div className="flex items-center gap-2 min-w-0">
              <div className="w-5 h-5 rounded-md bg-indigo-500/10 flex items-center justify-center shrink-0">
                <span className="text-indigo-500 scale-75">{icon}</span>
              </div>

              <div className="flex flex-col min-w-0">
                <span className="text-[10px] font-black uppercase tracking-[0.16em] text-[var(--text-main)] font-mono pointer-events-none truncate">
                  {title}
                </span>
                {subTitle && (
                  <span className="text-[8px] text-[var(--text-muted)] font-semibold uppercase tracking-wide leading-none mt-0.5 pointer-events-none truncate">
                    {subTitle}
                  </span>
                )}
              </div>
            </div>

            <div className="flex items-center gap-1.5 flex-shrink-0">
              {headerRight && (
                <>
                  {headerRight}
                  <div className="w-px h-3.5 bg-[var(--border-subtle)] mx-0.5" />
                </>
              )}

              <button
                onClick={(e) => {
                  e.stopPropagation();
                  onClose();
                }}
                className="p-1 rounded-md text-[var(--text-muted)] hover:text-[var(--text-main)] hover:bg-[var(--bg-stage)] transition-colors"
              >
                <X size={13} />
              </button>
            </div>
          </div>

          {/* Content area */}
          <div className={`flex-1 min-h-0 relative flex flex-col ${scrollable ? "custom-scrollbar overflow-y-auto" : ""}`}>
            {children}
          </div>
        </div>
      </div>
    </EditorPortal>
  );
}
