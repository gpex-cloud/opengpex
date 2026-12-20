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

import React, { useState, useEffect } from "react";
import {
  Split,
  ChevronDown,
  Maximize,
  SquareDashed,
  X,
  Hand,
  Move,
  ImageUpscale,
  ScissorsLineDashed,
  Feather,
  Expand,
  SplinePointer,
  Contrast,
} from "lucide-react";
import {
  useEditorState,
  useEditorServices,
  usePluginSignals,
} from "@opengpex/editor/core/context";
import { asLocalPolygon } from "@opengpex/editor/core/types";

import { PenOverlayAPI } from "@opengpex/editor/plugins/base/overlays/PenOverlay/protocols";
import FancyGroup from "@opengpex/editor/widgets/FancyGroup";
import ComboInput from "@opengpex/editor/widgets/ComboInput";
import Popover from "@opengpex/editor/widgets/Popover";
import Tooltip from "@opengpex/editor/widgets/Tooltip";
import { InvertIcon, AlphaIcon } from "@opengpex/editor/icons";
import { useClipOptionsCommands } from "../hooks";
import { useDebouncedCallback } from "@opengpex/editor/widgets/hooks/useDebouncedCallback";
import { usePeelCursor } from "@opengpex/editor/plugins/base/overlays/ClipOverlay/peel/usePeelCursor";
import { CLIP_TOOL_STRATEGIES, type ClipToolStrategy } from "../protocols";
import type { ClipOptionsSignalsMap } from "../commands.d";
import { ASPECT_RATIOS, AspectGrid } from "./AspectGrid";

export const ClipOptionsMain = React.memo(function ClipOptionsMain() {
  const { state, activeFrame } = useEditorState();
  const { actions } = useEditorServices();

  // Live feather edits: BOTH writes are debounced into one trailing call —
  // the undoable selection update AND the pluginConfig persistence. The
  // draft echo covers the display, so nothing needs to happen per keystroke;
  // blur flushes the pending call (otherwise the field would flash the old
  // store value and jump 350ms later). The body is a plain named function so
  // the arrow-key commit path can run the same write synchronously.
  const applyFeatherWrite = (value: number) => {
    persistFeather(value);
    if (!activeFrame) return;
    const frame = actions.fast?.latestFrame?.(activeFrame.id);
    const sel = frame?.confinement;
    if (!sel) return;
    actions.updateFrame(activeFrame.id, {
      confinement: asLocalPolygon(sel.rings, sel.rect, { ...sel, feather: value }),
    });
  };
  const {
    schedule: scheduleFeatherWrite,
    flush: flushFeatherWrite,
    cancel: cancelFeatherWrite,
  } = useDebouncedCallback(applyFeatherWrite, 350);
  const {
    toggleModeCmd,
    exitClipModeCmd,
    reCanvasToggleCmd,
    setAspectCmd,
    branchCreateCmd,
    clipToolSetCmd,
    clipToolCycleForwardCmd,
    clipToolCycleBackwardCmd,
    applyMaskCmd,
    antiAliasToggleCmd,
    invertSelectionCmd,
    selectFromAlphaCmd,
    offsetSelectionCmd,
    deselectCmd,
    isImageLayer,
    clipTool,
    isIrregularTool,
    hasAnySelection,
    supportsAntiAlias,
    isAntiAliased,
    featherValue,
    persistFeather,
    wandTolerance,
    persistWandTolerance,
  } = useClipOptionsCommands();

  const { reCanvasActiveSignal } = usePluginSignals<ClipOptionsSignalsMap>();

  // Workspace-level peel hover cursor (mode-agnostic Cmd-over-selection
  // refinement). Persistent here because the clip overlay — the only other
  // hover writer that could host it — is unmounted in pan mode.
  usePeelCursor();

  const [isDropdownOpen, setIsDropdownOpen] = useState(false);

  const [isOffsetOpen, setIsOffsetOpen] = useState(false);
  const [offsetValue, setOffsetValue] = useState(0);

  // ─── Re-Canvas live W/H: poll volatile fast-track during drag ────────────
  // During drag the canvasClipBox only lives in the volatile buffer (60 fps);

  const handleDropdownClick = () => {
    if (!activeFrame || isPanMode || isIrregularTool) return;
    setIsDropdownOpen((prev) => !prev);
  };

  // ─── AA double-tap shortcut ─────────────────────────────────────────────
  // The "double-tap A → toggle Anti-Alias" gesture used to live here as a
  // local `keydown` listener (~60 LoC: tap-window timer, ref-based tap
  // count, autofocus/repeat/modifier/mode/tool guards). It now lives
  // declaratively on the command itself in `commands.ts`:
  //
  //   shortcut: { key: 'a', taps: 2 }
  //
  // The global `HotkeyManager` (workspace/components/HotkeyManager.tsx)
  // grew first-class multi-tap support (2026-06-23): a `taps: N` field on
  // `EditorShortcut` enforces an N-tap-within-`tapWindowMs` gesture,
  // rejects OS auto-repeat, and swallows intermediate keystrokes. The
  // runtime guards that used to live in this effect (clip mode active,
  // strategy supports AA, not in Re-Canvas) moved into the command's
  // `execute()` body so they're enforced equally for keyboard *and*
  // button activation paths.
  //
  // Result: one fewer local timer per ClipOptionsMain instance, the
  // shortcut shows up in any future "list all shortcuts" panel for free,
  // and the AA tooltip below is the only place this component still cares
  // about the `A A` binding (it reads the label off `shortcutLabel`).

  const isClipActive = state.interaction.interactionMode === "clip";
  const isReCanvas = !!reCanvasActiveSignal?.value;

  // ─── Tab / Shift+Tab tool cycling ──────────────────────────────────────
  // Bound via local capture-phase listener instead of HotkeyManager, matching
  // the ColorOptions / BrushOverlay architecture so modal Tab cycling stays
  // isolated and collision-free.
  useEffect(() => {
    if (!isClipActive || isReCanvas) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return;

      const target = e.target as HTMLElement | null;
      const isTextInput =
        (target?.tagName === 'INPUT' && (target as HTMLInputElement).type !== 'range') ||
        target?.tagName === 'TEXTAREA' ||
        target?.isContentEditable;
      if (isTextInput) return;

      e.preventDefault();
      e.stopPropagation();
      if (e.shiftKey) {
        clipToolCycleBackwardCmd?.execute();
      } else {
        clipToolCycleForwardCmd?.execute();
      }
    };

    document.addEventListener('keydown', handleKeyDown, true);
    return () => document.removeEventListener('keydown', handleKeyDown, true);
  }, [isClipActive, isReCanvas, clipToolCycleForwardCmd, clipToolCycleBackwardCmd]);

  if (!activeFrame) return null;

  const activeAspect = isReCanvas
    ? activeFrame.canvasAspect
    : activeFrame.imageAspect;

  const isPanMode = !isClipActive;
  const currentRatio =
    ASPECT_RATIOS.find((r) => r.value === activeAspect) || ASPECT_RATIOS[0];

  const disabledClasses =
    "opacity-40 cursor-not-allowed grayscale-[0.5] pointer-events-none";

  // ─── Crop tool → main-button visual mapping ─────────
  // The per-tool icon + accent palette now lives entirely in
  // `CLIP_TOOL_STRATEGIES` (single source of truth in `protocols.ts`). The
  // local `TOOL_VISUAL` table that used to mirror those rows was removed —
  // adding a new tool no longer requires touching this file.
  const activeStrategy =
    CLIP_TOOL_STRATEGIES[clipTool] ?? CLIP_TOOL_STRATEGIES.rect;
  const ToolIcon = activeStrategy.icon;
  // Map abstract `accent` palette to Tailwind utility strings. We deliberately
  // keep this thin map at the call-site (rather than embedding Tailwind class
  // strings inside the strategy table) so `protocols.ts` stays free of
  // styling concerns and reusable across L3–L6 consumers.
  const ACCENT_CLASSES = {
    amber: {
      textClass: "text-amber-600 dark:text-amber-500",
      borderOpenClass: "border-amber-500/50",
      activeBg: "bg-amber-500/10 text-amber-600 dark:text-amber-400",
    },
    purple: {
      textClass: "text-purple-500",
      borderOpenClass: "border-purple-500/50",
      activeBg: "bg-purple-500/10 text-purple-600 dark:text-purple-400",
    },
    cyan: {
      textClass: "text-cyan-500 dark:text-cyan-400",
      borderOpenClass: "border-cyan-500/50",
      activeBg: "bg-cyan-500/10 text-cyan-600 dark:text-cyan-400",
    },
    fuchsia: {
      textClass: "text-fuchsia-500 dark:text-fuchsia-400",
      borderOpenClass: "border-fuchsia-500/50",
      activeBg: "bg-fuchsia-500/10 text-fuchsia-600 dark:text-fuchsia-400",
    },
  } as const;
  const toolVisual = ACCENT_CLASSES[activeStrategy.accent];

  // ─── Dashed-stroke override for "AA OFF" tools ─────────────────────────
  // When the active tool supports AA *and* the user has turned AA off, the
  // tool's icon — both on the main toolbar button and inside the tool-strip
  // popover — should render with a dashed outline to mirror the on-canvas
  // box's dashed stroke (a visual reinforcement of "no anti-aliasing →
  // jagged / pixel-aligned edge"). Since the per-tool strategy table lists
  // which tools `supportsAntiAlias`, we don't need to special-case ellipse
  // here — any future AA-capable tool gets the same treatment for free.
  //
  // Implementation note: lucide-react icons accept arbitrary SVG attributes
  // via their `...rest` spread, so `strokeDasharray` flows through to the
  // underlying <svg> stroke. The dash length "3 3" is the same rhythm we
  // use for the marching-ants channels in the overlay, so the icon and
  // the canvas chrome are visually consistent.
  const dashedOverride = supportsAntiAlias && isAntiAliased === false;
  const dashedIconProps = dashedOverride
    ? ({ strokeDasharray: "3 3" } as React.SVGAttributes<SVGSVGElement>)
    : {};

  return (
    <div className="flex items-center gap-1 -mr-1 animate-in fade-in slide-in-from-left-2 duration-300">
      {/* 1. Header Section */}
      <div className="flex items-center">
        <div className="flex items-center gap-1">
          {hasAnySelection && !isReCanvas ? (
            // The selection is a document-level entity, not property of clip
            // mode, so ANY mode carrying one shows the dashed rectangle with
            // an X inside; clicking it deselects (same command as Cmd+D),
            // after which the mode's plain icon returns on its own.
            // The deselect command is a no-op during Re-Canvas, so the
            // clickable state is withheld there rather than offering a dead
            // button.
            <Tooltip
              content={`Deselect (${deselectCmd?.shortcutLabel || "Cmd+D"})`}
              position="bottom"
              display="inline-flex"
            >
              <button
                onClick={() => deselectCmd?.execute()}
                className="relative flex items-center justify-center w-4 h-4 -mx-0.5 cursor-pointer text-[var(--text-muted)] hover:text-[var(--text-main)] transition-colors outline-none select-none"
              >
                <SquareDashed size={14} />
              </button>
            </Tooltip>
          ) : isPanMode ? (
            <Move size={12} className="text-[var(--text-muted)]" />
          ) : (
            <Maximize size={12} className="text-[var(--text-muted)]" />
          )}
          <div className="w-10 flex justify-center hidden lg:flex">
            <span className="text-[10px] font-black text-[var(--text-muted)] uppercase tracking-widest">
              {isPanMode ? "NAVI" : "CLIP"}
            </span>
          </div>
        </div>
      </div>

      {/* 2. Aspect Ratio 2-Segment Split Button */}
      <div className="relative flex items-center">
        <div
          className={`relative flex items-stretch h-6 rounded-full overflow-hidden transition-all border shadow-sm
          ${
            isDropdownOpen && !isPanMode
              ? `bg-[var(--bg-panel)] ${toolVisual.borderOpenClass} shadow-lg`
              : isClipActive
                ? `bg-[var(--bg-panel)] ${toolVisual.borderOpenClass} shadow-lg`
                : "bg-[var(--bg-panel)] border-[var(--border-subtle)] hover:border-[var(--border-light)]"
          }
        `}
        >
          {/*
           * Segment 1: Mode Toggle button — pure single-action button (mirrors
           * the AA button on its right). Clicking toggles pan ↔ clip via
           * `toggleModeCmd`. The crop-tool selector that used to live as a
           * hover dropdown on this button has been promoted to a Popover
           * anchored here whose lifecycle is bound to `isClipActive`.
           * Entering clip mode shows the
           * horizontal strip below the toolbar; exiting clip mode hides it.
           */}
          <Popover
            // ─── Tool-strip lifecycle (2026-06-23) ──────────────────────
            // Hidden during Re-Canvas because:
            //   1) Re-Canvas is rectangular-only by definition (lasso/wand
            //      would be force-coerced back to rect anyway), so the
            //      strip would be misleading;
            //   2) Re-Canvas owns its own visual focus (rose-tinted rect +
            //      W/H popover); showing two popovers at once doubles
            //      visual noise.
            // Re-Canvas is the orthogonal modal — it suspends clip-mode
            // chrome while it's open, without disrupting clip-mode data.
            isOpen={isClipActive && !isReCanvas}
            onClose={() => {
              /* lifecycle bound to clip mode — outside click & Esc must NOT dismiss */
            }}
            position="bottom"
            align="center"
            offset={8}
            dismissOnOutsideClick={false}
            dismissOnEscape={false}
            display="inline-flex"
            // ─── Layering ─────────────────────────────────────────────
            // Lowered below the global default (9999) so siblings such as
            // the aspect-ratio dropdown (`z-50` on a portal-less motion.div)
            // and the Re-Canvas W/H popover (default 9999) naturally stack
            // *on top* of the tool strip. Otherwise the tool strip — which
            // is the longest-lived popover in clip mode — would occlude
            // those transient menus and the user would have to dismiss it
            // first to interact with them.
            zIndex={40}
            content={
              <div className="flex flex-row items-center gap-0.5 p-1">
                {/*
                 * The tool strip is generated by iterating
                 * `Object.values(CLIP_TOOL_STRATEGIES)`. A vertical divider is
                 * inserted automatically between consecutive items whose
                 * `family` differs (currently regular → irregular). Adding a
                 * new tool to the strategy table makes it appear here without
                 * touching this file.
                 *
                 * Active-state palette for this *popover* is **brighter**
                 * than the call-site `ACCENT_CLASSES.activeBg` because the
                 * Popover bubble itself is rendered on a dark slate
                 * (`bg-zinc-800`) — the standard 10%-opacity wash that works
                 * fine on the light toolbar would dissolve into the dark
                 * background. We therefore look up a per-strategy palette
                 * keyed by `s.accent` and use heavier opacity (`/25`) +
                 * lighter foreground (`-300`) just for the popover items.
                 */}
                {(
                  (Object.values(CLIP_TOOL_STRATEGIES) as ClipToolStrategy[]).filter(s => s.enabled !== false)
                ).map((s, idx, arr) => {
                  const Icon = s.icon;
                  const active = clipTool === s.id;
                  // Popover-local active palette — works on both light
                  // (`--bg-panel: #ffffff`) and dark (`#2b2b2b`) bubble
                  // backgrounds. Tailwind JIT requires class strings to be
                  // statically discoverable, so we list the full
                  // (accent × light/dark) variants instead of
                  // computing them.
                  const popActiveBg =
                    s.accent === "fuchsia"
                      ? "bg-fuchsia-500/15 text-fuchsia-700 dark:bg-fuchsia-400/25 dark:text-fuchsia-200 ring-1 ring-fuchsia-500/30 dark:ring-fuchsia-300/30"
                      : s.accent === "purple"
                        ? "bg-purple-500/15 text-purple-700 dark:bg-purple-400/25 dark:text-purple-200 ring-1 ring-purple-500/30 dark:ring-purple-300/30"
                        : s.accent === "cyan"
                          ? "bg-cyan-500/15 text-cyan-700 dark:bg-cyan-400/25 dark:text-cyan-200 ring-1 ring-cyan-500/30 dark:ring-cyan-300/30"
                          : "bg-amber-500/15 text-amber-700 dark:bg-amber-400/25 dark:text-amber-200 ring-1 ring-amber-500/30 dark:ring-amber-300/30";
                  const showDivider =
                    idx > 0 && arr[idx - 1].family !== s.family;
                  return (
                    <React.Fragment key={s.id}>
                      {showDivider && (
                        <div className="mx-1 w-px h-5 bg-[var(--border-subtle)]" />
                      )}
                      <Tooltip
                        content={`${s.label} (Tab)`}
                        position="bottom"
                        display="inline-flex"
                      >
                        <button
                          onClick={() =>
                            clipToolSetCmd?.execute({ tool: s.id })
                          }
                          className={`flex items-center gap-1.5 px-2 py-1.5 rounded-lg transition-colors whitespace-nowrap
                            ${
                              active
                                ? popActiveBg
                                : "text-[var(--text-muted)] hover:bg-[var(--bg-stage)] hover:text-[var(--text-main)]"
                            }
                          `}
                        >
                          <Icon
                            size={12}
                            className="shrink-0"
                            {...(active &&
                            s.supportsAntiAlias &&
                            isAntiAliased === false
                              ? ({
                                  strokeDasharray: "3 3",
                                } as React.SVGAttributes<SVGSVGElement>)
                              : {})}
                          />
                        </button>
                      </Tooltip>
                    </React.Fragment>
                  );
                })}

                {/*
                 * Tool-strip close button — mirrors the Re-Canvas popover's
                 * "X" affordance (see the Re-Canvas Popover further down).
                 * Clicking dispatches `exitClipModeCmd` (the same command as
                 * Esc), which settles any undecided peel session as a
                 * DISCARD before flipping mode → 'pan'. We intentionally
                 * route through the command rather than a direct
                 * `setInteraction({ interactionMode: 'pan' })` so the exit
                 * path stays single-sourced.
                 *
                 * NOTE: `toggleModeCmd` in clip mode CYCLES the active
                 * tool, it does NOT exit clip. The exit path is
                 * `exitClipCmd` (Esc). We surface that here as the
                 * affordance of the "X" — see commands.ts for the full
                 * matrix.
                 */}

                <div className="mx-1 w-px h-5 bg-[var(--border-subtle)]" />
                <Tooltip
                  content={`Exit Clip Mode (${exitClipModeCmd?.shortcutLabel || "Esc"})`}
                  position="bottom"
                  display="inline-flex"
                >
                  <button
                    onClick={() => exitClipModeCmd?.execute()}
                    className="flex items-center justify-center w-6 h-6 text-[var(--text-muted)] hover:text-rose-500 hover:bg-[var(--bg-stage)] rounded-md transition-colors"
                  >
                    <X size={12} />
                  </button>
                </Tooltip>
              </div>
            }
          >
            <Tooltip
              content={`Toggle Selection Mode (M / L / W / S)`}
              position="bottom"
              display="inline-flex"
            >
              <button
                onClick={() => toggleModeCmd?.execute()}
                disabled={isReCanvas}
                className={`flex items-center justify-center w-9 h-full transition-colors group outline-none select-none
                  ${isReCanvas ? disabledClasses : "hover:bg-[var(--bg-stage)]"}
                `}
              >
                <span className="flex items-center gap-0.5">
                  {isPanMode ? (
                    <Hand size={13} className="text-[var(--text-muted)]" />
                  ) : (
                    <ToolIcon
                      size={13}
                      className={toolVisual.textClass}
                      {...dashedIconProps}
                    />
                  )}
                  <ChevronDown
                    size={8}
                    strokeWidth={2.5}
                    className="text-[var(--text-muted)] opacity-60 group-hover:opacity-100 transition-opacity"
                  />
                </span>
              </button>
            </Tooltip>
          </Popover>

          <div className="w-[1px] h-2.5 self-center bg-zinc-300 dark:bg-white/20" />

          {/*
           * Segment 2: Aspect Ratio Selector — disabled on irregular tools.
           * Click-triggered dropdown (changed from hover-to-open in 2026-06-24).
           */}
          <Popover
            isOpen={isDropdownOpen && !isPanMode && !isIrregularTool}
            onClose={() => setIsDropdownOpen(false)}
            position="bottom"
            align="start"
            offset={6}
            display="inline-flex"
            content={
              <div className="w-48 p-1.5">
                <AspectGrid
                  activeAspect={activeAspect}
                  onSelect={(val) => {
                    setAspectCmd?.execute({ aspect: val });
                    setIsDropdownOpen(false);
                  }}
                />
              </div>
            }
          >
            <Tooltip
              content="Aspect Ratio"
              position="bottom"
              display="inline-flex"
            >
              <button
                onClick={handleDropdownClick}
                className={`flex items-center gap-1.5 px-2 h-full transition-colors outline-none select-none
                  ${
                    isPanMode || isIrregularTool
                      ? disabledClasses
                      : "hover:bg-[var(--bg-stage)]"
                  }
                `}
                disabled={isIrregularTool}
              >
                <span className="text-[10px] font-black text-[var(--text-main)] min-w-[32px] text-center">
                  {currentRatio.label}
                </span>
                <ChevronDown
                  size={10}
                  className={`text-[var(--text-muted)] transition-transform duration-300 ${isDropdownOpen ? "rotate-180" : ""}`}
                />
              </button>
            </Tooltip>
          </Popover>

          <div className="w-[1px] h-2.5 self-center bg-zinc-300 dark:bg-white/20" />

          {/*
           * Segment 3: AA toggle. Orthogonal to tool identity — reads
           * `supportsAntiAlias` from the active tool's strategy row to decide
           * its `disabled` state. Strikethrough on the `AA` glyph signals OFF
           * without needing a second icon. Wired to `CMD_TOGGLE_ANTI_ALIAS`.
           */}
          {(() => {
            const aaDisabled = isPanMode || isReCanvas || !supportsAntiAlias;
            return (
              <Tooltip
                content="Anti Alias"
                position="bottom"
                display="inline-flex"
              >
                <button
                  onClick={() => antiAliasToggleCmd?.execute()}
                  disabled={aaDisabled}
                  className={`flex items-center justify-center w-6 h-full transition-colors outline-none select-none
                    ${aaDisabled ? disabledClasses : "hover:bg-[var(--bg-stage)]"}
                  `}
                >
                  <span
                    className={`text-[10px] font-black tracking-tight transition-colors ${
                      isAntiAliased && supportsAntiAlias && !aaDisabled
                        ? toolVisual.textClass
                        : "text-[var(--text-muted)]"
                    } ${
                      !isAntiAliased && supportsAntiAlias && !aaDisabled
                        ? "line-through decoration-2"
                        : ""
                    }`}
                  >
                    AA
                  </span>
                </button>
              </Tooltip>
            );
          })()}

          {/*
           * Segment 3b: Invert Selection — Flips the active selection
           * (selected ↔ unselected). Shortcut: Cmd+Shift+I.
           */}
          {(() => {
            const invertDisabled = !hasAnySelection || isPanMode || isReCanvas;
            return (
              <Tooltip
                content={`Invert Selection (${invertSelectionCmd?.shortcutLabel || "⇧⌘I"})`}
                position="bottom"
                display="inline-flex"
              >
                <button
                  onClick={() => invertSelectionCmd?.execute()}
                  disabled={invertDisabled}
                  className={`flex items-center justify-center w-6 h-full transition-colors outline-none select-none
                    ${invertDisabled ? disabledClasses : "hover:bg-[var(--bg-stage)]"}
                  `}
                >
                  <InvertIcon
                    size={13}
                    className={toolVisual.textClass}
                  />
                </button>
              </Tooltip>
            );
           })()}

          {/*
           * Segment 3c: Select from Alpha — Load selection from layer transparency.
           * Only enabled for image layers (not text/paint). Shortcut: Cmd+Shift+A.
           */}
          {(() => {
            const alphaDisabled = isPanMode || isReCanvas || !isImageLayer;
            return (
              <Tooltip
                content={`Select from Alpha (${selectFromAlphaCmd?.shortcutLabel || "⇧⌘A"})`}
                position="bottom"
                display="inline-flex"
              >
                <button
                    onClick={() => selectFromAlphaCmd?.execute()}
                    disabled={alphaDisabled}
                    className={`flex items-center justify-center w-6 h-full transition-colors outline-none select-none
                    ${alphaDisabled ? disabledClasses : "hover:bg-[var(--bg-stage)]"}
                  `}
                >
                  <AlphaIcon
                    size={13}
                    className={toolVisual.textClass}
                  />
                </button>
              </Tooltip>
            );
          })()}

          {/*
           * Segment 3d: Offset Selection — Expand (positive) or contract (negative)
           * the active selection by N pixels. Click opens a Popover with numeric input + APPLY.
           */}
          {(() => {
            const offsetDisabled = !hasAnySelection || isPanMode || isReCanvas;
            return (
              <Popover
                isOpen={isOffsetOpen}
                onClose={() => setIsOffsetOpen(false)}
                position="bottom"
                align="start"
                offset={8}
                display="inline-flex"
                content={
                  <div className="flex flex-col gap-2 p-2.5 min-w-[170px]">
                    {/* Row 1: Title + Close */}
                    <div className="flex justify-between items-center px-0.5">
                      <span className="text-[10px] font-black text-[var(--text-main)] uppercase tracking-wider">
                        Offset Selection
                      </span>
                      <button
                        onClick={() => { setIsOffsetOpen(false); setOffsetValue(0); }}
                        className="flex items-center justify-center w-5 h-5 text-[var(--text-muted)] hover:text-rose-500 hover:bg-[var(--bg-stage)] rounded-md transition-colors"
                      >
                        <X size={12} />
                      </button>
                    </div>
                    {/* Row 2: Input + APPLY pill */}
                    <div className="flex items-center gap-1.5">
                      <input
                        type="number"
                        value={offsetValue}
                        onChange={(e) => setOffsetValue(Number(e.target.value))}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            if (offsetValue !== 0) {
                              offsetSelectionCmd?.execute({ distance: -offsetValue });
                            }
                            setIsOffsetOpen(false);
                            setOffsetValue(0);
                          } else if (e.key === 'Escape') {
                            setIsOffsetOpen(false);
                            setOffsetValue(0);
                          }
                        }}
                        autoFocus
                        className="w-[60px] h-6 px-1.5 text-[10px] font-bold text-center tabular-nums rounded border border-[var(--border-subtle)] bg-[var(--bg-stage)] text-[var(--text-main)] outline-none focus:border-amber-500/50"
                        placeholder="±px"
                      />
                      <span className="text-[9px] text-[var(--text-muted)]">px</span>
                      <button
                        onClick={() => {
                          if (offsetValue !== 0) {
                            offsetSelectionCmd?.execute({ distance: -offsetValue });
                          }
                          setIsOffsetOpen(false);
                          setOffsetValue(0);
                        }}
                        className={`h-6 px-3 text-[10px] font-black rounded-full transition-colors
                          ${activeStrategy.accent === "fuchsia"
                            ? "bg-fuchsia-500 hover:bg-fuchsia-600 text-white"
                            : activeStrategy.accent === "cyan"
                              ? "bg-cyan-500 hover:bg-cyan-600 text-white"
                              : activeStrategy.accent === "purple"
                                ? "bg-purple-500 hover:bg-purple-600 text-white"
                                : "bg-amber-500 hover:bg-amber-600 text-white"
                          }`}
                      >
                        APPLY
                      </button>
                    </div>
                  </div>
                }
              >
                <Tooltip
                  content="Offset Selection (±px)"
                  position="bottom"
                  display="inline-flex"
                >
                  <button
                    onClick={() => setIsOffsetOpen((prev) => !prev)}
                    disabled={offsetDisabled}
                    className={`flex items-center justify-center w-6 h-full transition-colors outline-none select-none
                      ${offsetDisabled ? disabledClasses : "hover:bg-[var(--bg-stage)]"}
                    `}
                  >
                    <Expand
                      size={13}
                      className={toolVisual.textClass}
                    />
                  </button>
                </Tooltip>
              </Popover>
            );
          })()}

          <div className="w-[1px] h-2.5 self-center bg-zinc-300 dark:bg-white/20" />

          {/*
           * Segment 4: Feather — Independent selection modifier (parallel to AA).
           * Inline numeric input, LIVE apply: every keystroke commits — no
           * blur/Enter gesture needed (committing on blur forces a click
           * that, in clip mode, clears the selection via static-click-clear).
           * Signal + persisted default update immediately; the UNDOABLE
           * selection write is debounced so typing "10" lands as one undo
           * step instead of per-digit churn. Feather is a selection-level
           * attribute consumed by clip commands and stroke constraints —
           * not a sub-property of any single action.
           */}
          {(() => {
            const featherDisabled = isPanMode || isReCanvas;
            const commitFeather = (val: number) => {
              const clamped = Math.min(250, Math.max(0, Math.round(val) || 0));
              // Signal is NOT written here — the linkage effect in hooks.ts
              // is its single writer and re-derives it from these stores.
              // Ruling (feather upgrade §A3.4): while a selection is active
              // the input edits THAT selection's feather live (one undoable
              // updateFrame — the frozen stroke snapshots are deep copies and
              // are unaffected); with no selection the debounced write only
              // settles the creation default.
              scheduleFeatherWrite(clamped);
            };
            // Arrow-key hold commit: the whole gesture lands as ONE
            // synchronous write at keyup, bypassing the 350ms debounce (the
            // widget already collapsed the hold into a single value, so the
            // debounce's per-keystroke coalescing job is done). The pending
            // typing write MUST be cancelled first — otherwise it would land
            // 350ms later with stale args on top of the committed value and
            // add one empty undo step.
            const commitFeatherNow = (val: number) => {
              const clamped = Math.min(250, Math.max(0, Math.round(val) || 0));
              cancelFeatherWrite();
              applyFeatherWrite(clamped);
            };
            return (
              <Tooltip
                content="Feather Radius (0–250px)"
                position="bottom"
                display="inline-flex"
              >
                <div
                  className={`flex items-center gap-1 pl-1.5 pr-0.5 h-6 ${featherDisabled ? disabledClasses : ""}`}
                >
                  <Feather
                    size={12}
                    className={`shrink-0 transition-colors ${
                      featherValue > 0 && !featherDisabled
                        ? toolVisual.textClass
                        : "text-[var(--text-muted)]"
                    }`}
                  />
                  <ComboInput
                    type="number"
                    liveDraft
                    value={featherValue}
                    onChange={(val) => commitFeather(Number(val))}
                    arrowStep={{ min: 0, max: 250, onArrowCommit: commitFeatherNow }}
                    onBlur={() => {
                      // Flush the pending write BEFORE the field reverts to
                      // the store value — otherwise it shows stale and jumps
                      // when the debounce lands. After an arrow-key commit
                      // this is a natural no-op: the pending write was
                      // cancelled and the widget commits before onBlur runs.
                      flushFeatherWrite();
                    }}
                    disabled={featherDisabled}
                    suffix="px"
                    bare
                    className="w-[44px]"
                  />
                </div>
              </Tooltip>
            );
          })()}

          {/*
           * Segment 4b: Wand tolerance — rendered only while the wand tool is
           * active (tool-specific creation default, Photoshop tool-options
           * model). Unlike Feather there is no live-draft / debounce dance:
           * the value takes effect on the NEXT wand click (the wand handler
           * reads the signal at gesture time and never re-computes an existing
           * selection), so each change is a plain pluginConfig write and the
           * session mirror in hooks.ts follows on its own.
           */}
          {clipTool === "wand" && (() => {
            const wandDisabled = isPanMode || isReCanvas;
            return (
              <>
                <div className="w-[1px] h-2.5 self-center bg-zinc-300 dark:bg-white/20" />
                <Tooltip
                  content="Wand Tolerance (0–255)"
                  position="bottom"
                  display="inline-flex"
                >
                  <div
                    className={`flex items-center gap-1 pl-1.5 pr-0.5 h-6 ${wandDisabled ? disabledClasses : ""}`}
                  >
                    <Contrast
                      size={12}
                      className={`shrink-0 transition-colors ${
                        wandDisabled ? "text-[var(--text-muted)]" : toolVisual.textClass
                      }`}
                    />
                    <ComboInput
                      type="number"
                      value={wandTolerance}
                      onChange={(val) => persistWandTolerance(Number(val))}
                      arrowStep={{ min: 0, max: 255 }}
                      disabled={wandDisabled}
                      bare
                      // Narrower than the Feather field: tolerance is unitless
                      // (no "px" suffix fills the frame), so 44px reads as dead
                      // space around the centered number. 32px still fits the
                      // 3-digit maximum "255" at the 10px bold input font.
                      className="w-[32px]"
                    />
                  </div>
                </Tooltip>
              </>
            );
          })()}

          <div className="w-[1px] h-2.5 self-center bg-zinc-300 dark:bg-white/20" />

          {/*
           * Segment 5: Apply Mask — Pure action button, no sub-state.
           * Reads feather from the signal (via featherValue) and passes it
           * through the payload to the core toMask command.
           */}
          {(() => {
            const maskDisabled = !hasAnySelection || isPanMode || isReCanvas;
            return (
              <Tooltip
                content="Apply as Mask"
                position="bottom"
                display="inline-flex"
              >
                <button
                  onClick={() => applyMaskCmd?.execute(undefined)}
                  disabled={maskDisabled}
                  className={`flex items-center justify-center w-6 h-full transition-colors outline-none select-none
                    ${maskDisabled ? disabledClasses : "hover:bg-[var(--bg-stage)]"}
                  `}
                >
                  <ScissorsLineDashed
                    size={13}
                    className={toolVisual.textClass}
                  />
                </button>
              </Tooltip>
            );
          })()}

          {/*
           * Apply as Bezier: converts the CURRENT selection into an editable
           * pen draft and activates the pen tool (the inverse of pen's
           * "Convert to Selection"). Greyed for regular tools — a rect /
           * ellipse converts to 4 / few anchors and carries no editing value;
           * irregular selections (lasso / wand / SAM) are the real use case.
           */}
          {(() => {
            const bezierDisabled = !hasAnySelection || !isIrregularTool || isPanMode || isReCanvas;
            return (
              <Tooltip
                content="Apply as Bezier"
                position="bottom"
                display="inline-flex"
              >
                <button
                  onClick={() => actions.executeCommand(PenOverlayAPI.commands.applyAsBezier.uid)}
                  disabled={bezierDisabled}
                  className={`flex items-center justify-center w-6 h-full transition-colors outline-none select-none
                    ${bezierDisabled ? disabledClasses : "hover:bg-[var(--bg-stage)]"}
                  `}
                >
                  <SplinePointer
                    size={13}
                    className={toolVisual.textClass}
                  />
                </button>
              </Tooltip>
            );
          })()}

        </div>
      </div>

      {/* <div className="w-[1px] h-3 bg-zinc-300 dark:bg-white/20 mx-1" /> */}

      {/* 3. Actions Group — Branch + Resize in a FancyGroup */}
      <div className="flex items-center ml-1.5">
        {/*
         * Re-Canvas — clickable from both pan and clip mode. The
         * `toggleReCanvas` command auto-promotes pan → clip when activating
         * the signal, so a single click from pan lands in "clip + re-canvas"
         * directly. The width / height inputs and APPLY button live in a
         * The W/H inputs and APPLY live on the on-canvas box bar now
         * (ClipOverlay's Re-Canvas chip) — this group is just the toolbar:
         * the Re-Canvas toggle (highlighted while active) and the branch
         * shortcut. Exit paths: the toggle itself, and Esc (exit_clip_mode
         * atomically clears the Re-Canvas signal).
         */}
        <FancyGroup
          size="xs"
          highlighted={isReCanvas}
          items={[
            {
              key: "branch",
              tooltip: branchCreateCmd?.shortcutLabel ? `Create Branch (${branchCreateCmd.shortcutLabel})` : "Create Branch",
              onClick: (e) => {
                if (isPanMode || isReCanvas) {
                  actions.notifyHUD(
                    isPanMode ? "Enter Clip mode first to create a branch" : "Exit Re-Canvas before creating a branch",
                    "info",
                  );
                  return;
                }
                const rect = e.currentTarget.getBoundingClientRect();
                branchCreateCmd?.execute({ rect });
              },
              icon: (
                <Split size={13} className="text-emerald-500 group-hover:text-emerald-600 dark:text-emerald-400 dark:group-hover:text-emerald-300 transition-colors" />
              ),
            },
            {
              key: "resize",
              tooltip: "Resize Canvas",
              onClick: () => reCanvasToggleCmd?.execute(),
              icon: (
                <ImageUpscale
                  size={13}
                  className={
                    isReCanvas ? "text-white" : "text-rose-500 group-hover:text-rose-600 dark:text-rose-400 dark:group-hover:text-rose-300 transition-colors"
                  }
                />
              ),
            },
          ]}
        />
      </div>
    </div>
  );
});
