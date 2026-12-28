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

import React, { useState, useEffect, useCallback } from "react";
import { X, Sparkles } from "lucide-react";
import { DEFAULT_CONFIG, type SpotlightDef, type SpotlightPosition } from "../protocols";

// ─── DOM Utilities ───────────────────────────────────────────────────────────

/**
 * Generic target element locator.
 * Uses spotlight.target selector, optionally drills into spotlight.targetChild.
 */
function findTargetElement(spotlight: SpotlightDef): DOMRect | null {
  const container = document.querySelector(spotlight.target);
  if (!container) return null;
  if (spotlight.targetChild) {
    const child = container.querySelector(spotlight.targetChild);
    if (child) return child.getBoundingClientRect();
  }
  return container.getBoundingClientRect();
}

/**
 * Compute bubble position based on target rect and desired position.
 * Returns CSS properties for the bubble container.
 */
function computeBubblePosition(
  rect: DOMRect,
  position: SpotlightPosition,
): React.CSSProperties {
  const gap = 12;
  const arrowOffset = 16;

  switch (position) {
    case "left":
      return {
        right: `${window.innerWidth - rect.left + gap}px`,
        top: `${rect.top + rect.height / 2 - arrowOffset}px`,
      };
    case "right":
      return {
        left: `${rect.right + gap}px`,
        top: `${rect.top + rect.height / 2 - arrowOffset}px`,
      };
    case "top":
      return {
        left: `${rect.left + rect.width / 2}px`,
        bottom: `${window.innerHeight - rect.top + gap}px`,
        transform: "translateX(-50%)",
      };
    case "bottom":
      return {
        left: `${rect.left + rect.width / 2}px`,
        top: `${rect.bottom + gap}px`,
        transform: "translateX(-50%)",
      };
  }
}

/**
 * Check if any drawer bar currently reports active UI (either an expanded
 * drawer panel or a hover-expanded group dock) via the shell's explicit
 * `data-drawer-active` contract.
 */
function isAnyDrawerActive(): boolean {
  return (
    document.querySelector('[data-drawer-bar][data-drawer-active="true"]') !==
    null
  );
}

// ─── SpotlightBubble ─────────────────────────────────────────────────────────

export function SpotlightBubble({
  spotlight,
  onDismiss,
  onDismissForever,
}: {
  spotlight: SpotlightDef;
  messageIndex: number;
  onAdvance: (id: string) => void;
  onDismiss: (id: string) => void;
  onDismissForever: () => void;
}) {
  const [visible, setVisible] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [posStyle, setPosStyle] = useState<React.CSSProperties | null>(null);

  const currentMessage = spotlight.messages[0];

  const locateTarget = useCallback(() => {
    const rect = findTargetElement(spotlight);
    if (rect) {
      setPosStyle(computeBubblePosition(rect, spotlight.position));
    } else {
      setPosStyle({ right: "68px", top: "82px" });
    }
  }, [spotlight]);

  // Delayed entrance
  useEffect(() => {
    const timer = setTimeout(() => {
      locateTarget();
      setVisible(true);
    }, DEFAULT_CONFIG.spotlightDelay);
    return () => clearTimeout(timer);
  }, [locateTarget]);

  // Re-locate on resize
  useEffect(() => {
    if (!visible) return;
    const handleResize = () => locateTarget();
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, [visible, locateTarget]);

  // Hide immediately when any drawer bar activates (expanded panel or hover-
  // expanded group dock) via the shell's `data-drawer-active` attribute.
  // When returning to inactive, wait for the drawer's exit/shrink transition
  // (~300ms) to finish before re-measuring the target and showing the bubble,
  // otherwise `getBoundingClientRect()` captures a mid-animation rect and
  // strands the bubble offset from the resting icon.
  // `subtree` stays false so frame-by-frame drag/transition style updates
  // inside the bar never wake this observer.
  useEffect(() => {
    if (!visible) return;
    let rafId: ReturnType<typeof requestAnimationFrame>;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    const check = () => {
      cancelAnimationFrame(rafId);
      if (settleTimer) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
      rafId = requestAnimationFrame(() => {
        if (isAnyDrawerActive()) {
          setHidden(true);
          return;
        }
        settleTimer = setTimeout(() => {
          settleTimer = null;
          if (isAnyDrawerActive()) return;
          locateTarget();
          setHidden(false);
        }, 320);
      });
    };
    rafId = requestAnimationFrame(() => {
      if (isAnyDrawerActive()) {
        setHidden(true);
      } else {
        locateTarget();
        setHidden(false);
      }
    });
    const observer = new MutationObserver(check);
    const bars = document.querySelectorAll("[data-drawer-bar]");
    bars.forEach((bar) =>
      observer.observe(bar, {
        childList: true,
        subtree: false,
        attributes: true,
        attributeFilter: ["data-drawer-active", "style"],
      }),
    );
    return () => {
      cancelAnimationFrame(rafId);
      if (settleTimer) clearTimeout(settleTimer);
      observer.disconnect();
    };
  }, [visible, locateTarget]);

  if (!visible || !posStyle || hidden) return null;

  return (
    <div
      className="fixed pointer-events-auto"
      style={posStyle}
    >
      <div className="relative">
        <div className="relative bg-[var(--bg-panel)]/95 backdrop-blur-xl border border-[var(--border-subtle)] rounded-2xl px-4 py-3.5 shadow-xl shadow-black/20 max-w-[280px]">
          {/* Header row: icon + close */}
          <div className="flex items-center justify-between mb-2">
            <div className="flex items-center gap-1.5">
              <Sparkles size={13} className="text-indigo-400" />
              <span className="text-[10px] font-semibold text-indigo-400 tracking-wider">
                Using AI to Get Started
              </span>
            </div>
            <button
              onClick={() => onDismiss(spotlight.id)}
              className="w-5 h-5 flex items-center justify-center rounded-full hover:bg-[var(--bg-hover)] transition-colors"
              title="Close"
            >
              <X size={11} className="text-[var(--text-muted)]" />
            </button>
          </div>

          {/* Message content */}
          <p className="text-[11.5px] text-[var(--text-main)]/90 leading-[1.6] font-normal">
            {currentMessage}
          </p>

          {/* Got it button */}
          <div className="mt-3 flex justify-end">
            <button
              onClick={onDismissForever}
              className="text-[10px] font-medium text-indigo-400 hover:text-indigo-300 transition-colors px-2 py-0.5 rounded hover:bg-indigo-500/10"
            >
              Got it
            </button>
          </div>
        </div>
      </div>

      <style>{`
        @keyframes spotlight-glow {
          0%, 100% { background-position: 0% 50%; opacity: 0.3; }
          50% { background-position: 100% 50%; opacity: 0.5; }
        }
      `}</style>
    </div>
  );
}
