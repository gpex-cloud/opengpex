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

'use client';

import React, { useState, useRef, useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import EditorPortal from './Portal';
import { EDITOR_Z_INDEX } from '@opengpex/editor/core/helpers/config';
import DelayedConfirm from './DelayedConfirm';

export interface ActionOption {
  label?: string;
  value?: string;
  description?: string;
  icon?: React.ReactNode;
  variant?: 'default' | 'danger' | 'success' | 'warning';
  divider?: boolean;
  /** Show a checkmark on the right side of the option. Best for short labels —
   * long/truncated labels push the check out of view; prefer `highlighted` for
   * a row-level tint that survives truncation. */
  checked?: boolean;
  /**
   * Row-level highlight for the currently-selected value: the whole row gets
   * an emerald tint instead of only a right-side checkmark, so the selected
   * indicator stays visible even when a long label truncates the row and
   * pushes the checkmark out of view.
   */
  highlighted?: boolean;
  /**
   * Arbitrary status node rendered in the option's right slot (e.g. an eye
   * badge that reflects on/off state) — display-only, carries no click
   * semantics of its own.
   */
  trailing?: React.ReactNode;
  /** Sub-menu options — renders a nested fly-out on hover. */
  children?: ActionOption[];
  /**
   * Delayed double-click confirmation (ms window). When set, the first click
   * arms an in-row progress confirmation (DelayedConfirm) and keeps the menu
   * open; a second click within the window fires onSelect and closes.
   */
  confirm?: number;
}

/** Floor used to predict submenu overflow before it is measured. */
const SUBMENU_MIN_WIDTH = 120;

interface ActionDropdownProps {
  trigger: React.ReactNode | ((isOpen: boolean) => React.ReactNode);
  options: ActionOption[];
  onSelect: (value: string) => void;
  className?: string;
  align?: 'left' | 'right';
  disabled?: boolean;
  /** Number of columns for the option grid layout. Default is 1 (standard vertical list). */
  cols?: number;
  /** Direction to open the menu. 'down' (default) opens below trigger, 'up' opens above trigger. */
  direction?: 'down' | 'up';
  /** Max number of visible items before scrolling. Default is unlimited. */
  maxVisibleItems?: number;
  /**
   * Explicit max height for the expanded list, overriding the height derived
   * from maxVisibleItems (e.g. '180px' for compact param pickers). Vertical
   * scrolling stays enabled. Omit it and existing callers keep the
   * maxVisibleItems-derived behavior unchanged.
   */
  maxListHeight?: string;
  /** Whether the menu width should match the trigger width. Default is false. */
  matchTriggerWidth?: boolean;
  /**
   * Optional measurement anchor overriding the trigger container. Compound
   * controls (SplitButton) need this: a 'left'-aligned menu must anchor at
   * the COMPOUND control's left edge (the primary button), not the chevron
   * sub-trigger the dropdown is technically wrapped around. 'right' needs no
   * override — the chevron's right edge IS the compound control's right edge.
   */
  anchorRef?: React.RefObject<HTMLElement | null>;
  /**
   * OPT-IN hover-close: when true, an OPEN menu closes automatically once the
   * pointer leaves BOTH the trigger and the menu (with a short bridging delay
   * so crossing the gap between the two surfaces does not flicker it shut).
   * Default FALSE — the click-toggle + click-outside contract stays untouched
   * for every existing caller; only title-bar pickers that read as hover
   * menus should turn this on.
   */
  closeOnMouseLeave?: boolean;
  /**
   * OPT-IN uppercase rendering for option labels: when true the option list
   * container gets `text-transform: uppercase`, inherited by every option
   * row (single spot — row class strings stay untouched). Default FALSE so
   * file-name-like labels keep their original case; intended for short
   * command-style labels where the house look wants the shouty register.
   */
  uppercaseItems?: boolean;
  /**
   * Whether to keep inner padding and gaps inside the menu and submenu panels.
   * Defaults to true; pass false for flush edge-to-edge menu items.
   */
  padding?: boolean;
}

export default function ActionDropdown({
  trigger,
  options,
  onSelect,
  className = '',
  align = 'left',
  disabled = false,
  cols = 1,
  direction = 'down',
  maxVisibleItems,
  maxListHeight,
  matchTriggerWidth = false,
  anchorRef,
  closeOnMouseLeave = false,
  uppercaseItems = false,
  padding = true,
}: ActionDropdownProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [coords, setCoords] = useState({ top: 0, bottom: 0, left: 0, width: 0 });
  const containerRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const hoverCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /** OPT-IN hover-close: leaving trigger OR menu arms a delayed close. */
  const scheduleHoverClose = () => {
    if (!closeOnMouseLeave) return;
    if (hoverCloseTimerRef.current) clearTimeout(hoverCloseTimerRef.current);
    hoverCloseTimerRef.current = setTimeout(() => setIsOpen(false), 120);
  };

  /** OPT-IN hover-close: re-entering trigger OR menu cancels the pending close. */
  const cancelHoverClose = () => {
    if (!closeOnMouseLeave) return;
    if (hoverCloseTimerRef.current) {
      clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  };

  // Never leak a pending close timer across unmounts.
  useEffect(() => () => {
    if (hoverCloseTimerRef.current) clearTimeout(hoverCloseTimerRef.current);
  }, []);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      const isOutsideTrigger = containerRef.current && !containerRef.current.contains(target);
      const isOutsideMenu = menuRef.current && !menuRef.current.contains(target);
      
      if (isOutsideTrigger && isOutsideMenu) {
        setIsOpen(false);
      }
    };

    if (isOpen) {
      document.addEventListener('click', handleClickOutside);
    }
    return () => {
      document.removeEventListener('click', handleClickOutside);
    };
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    // Bring the currently highlighted option into view for long lists; block:
    // 'nearest' is a no-op when the row is already fully visible. The menu
    // mounts in two phases: EditorPortal renders null until its own effect
    // resolves the portal target, so rows land in the DOM one commit after
    // isOpen flips, and the entrance spring animates a transform on top. The
    // double rAF waits out the deferred portal mount and first settled layout
    // before measuring. Query stays scoped to menuRef (attached to the portal
    // menu element itself) so one open dropdown can never scroll a different
    // dropdown's highlighted row.
    let raf = requestAnimationFrame(() => {
      raf = requestAnimationFrame(() => {
        menuRef.current?.querySelector('[data-highlighted="true"]')
          ?.scrollIntoView({ block: 'nearest' });
      });
    });
    return () => cancelAnimationFrame(raf);
  }, [isOpen]);

  const updateCoords = () => {
    const anchor = anchorRef?.current ?? containerRef.current;
    if (anchor) {
      const rect = anchor.getBoundingClientRect();
      setCoords({
        top: rect.bottom,
        bottom: rect.top,
        left: rect.left,
        width: rect.width
      });
    }
  };

  const handleTriggerClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (disabled) return;
    updateCoords();
    setIsOpen(!isOpen);
  };

  return (
    <div
      ref={containerRef}
      className={`relative inline-block select-none outline-none ${className}`}
      onMouseEnter={cancelHoverClose}
      onMouseLeave={scheduleHoverClose}
    >
      {/* Trigger Area — suppress mousedown default so clickable trigger
          content (buttons, tabIndex spans) never takes focus on click;
          otherwise a subsequent Space/Enter re-fires the trigger instead of
          reaching the canvas shortcuts */}
      <div
        onMouseDown={(e) => e.preventDefault()}
        onClick={handleTriggerClick}
        className={`h-full cursor-pointer select-none outline-none transition-colors ${disabled ? 'opacity-50 pointer-events-none' : ''}`}
      >
        {typeof trigger === 'function' ? trigger(isOpen) : trigger}
      </div>

      {/* Menu Area (Rendered via Portal) */}
      <AnimatePresence>
        {isOpen && (
          <EditorPortal segment="window">
            <motion.div
              ref={menuRef}
              onMouseEnter={cancelHoverClose}
              onMouseLeave={scheduleHoverClose}
              initial={{ opacity: 0, y: direction === 'up' ? -8 : 8, scale: 0.95 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: direction === 'up' ? -8 : 8, scale: 0.95 }}
              transition={{ type: 'spring', damping: 25, stiffness: 300 }}
              style={{
                position: 'fixed',
                ...(direction === 'up'
                  ? { bottom: window.innerHeight - coords.bottom + 8 }
                  : { top: coords.top + 8 }),
                // Right-aligned menus anchor via `right` instead of
                // `left` + translateX(-100%): a fixed element's shrink-to-fit
                // width is measured from `left` to the viewport edge, so
                // anchoring at a trigger near the right screen edge (right-
                // docked drawer) would squeeze the menu down to its
                // min-width and wrap every label. With `right`, the fit
                // space extends leftward and the menu keeps its natural
                // width regardless of dock side.
                ...(align === 'right'
                  ? { right: Math.max(8, window.innerWidth - (coords.left + coords.width)) }
                  : { left: coords.left }),
                ...(matchTriggerWidth ? { width: coords.width } : {}),
                zIndex: EDITOR_Z_INDEX.WINDOW.CONTEXT_MENU,
                pointerEvents: 'auto'
              }}
              className={`
                min-w-[130px] 
                bg-white/95 dark:bg-zinc-900/95 backdrop-blur-xl
                border border-zinc-200 dark:border-white/10 
                rounded-xl shadow-[0_20px_50px_rgba(0,0,0,0.3)] ${padding ? 'p-1' : 'p-0'}
              `}
              data-sampler-chrome=""
            >
              <div
                className={`${cols > 1 ? 'grid' : 'flex flex-col'} ${padding ? 'gap-0.5' : 'gap-0'}${maxVisibleItems || maxListHeight ? ' custom-scrollbar' : ''}${uppercaseItems ? ' action-dropdown-uppercase uppercase' : ''}`}
                style={{
                  // `auto` sizes each column to its own longest label instead
                  // of stretching every column to the grid-wide maximum —
                  // short columns (e.g. Normal, Hue) otherwise carry dead
                  // space borrowed from the longest label in the menu.
                  ...(cols > 1 ? { gridTemplateColumns: `repeat(${cols}, auto)` } : {}),
                  // The list may scroll horizontally (thin bar via
                  // custom-scrollbar) for labels wider than the popup.
                  ...(maxListHeight
                    ? { maxHeight: maxListHeight, overflowY: 'auto' }
                    : maxVisibleItems
                      ? { maxHeight: `${maxVisibleItems * 32}px`, overflowY: 'auto' }
                      : {}),
                }}
              >
                {options.map((opt, idx) => {
                  if (opt.divider) {
                    return (
                      <div
                        key={`div-${idx}`}
                        className="my-0.5 border-t border-zinc-200 dark:border-white/10"
                        style={cols > 1 ? { gridColumn: `span ${cols}` } : undefined}
                      />
                    );
                  }
                  // ── Sub-menu option ──
                  if (opt.children && opt.children.length > 0) {
                    return (
                      <SubMenuOption
                        key={opt.value ?? `sub-${idx}`}
                        option={opt}
                        padding={padding}
                        onSelect={(val) => { onSelect(val); setIsOpen(false); }}
                      />
                    );
                  }
                  if (opt.confirm) {
                    return (
                      <DelayedConfirm
                        key={opt.value}
                        delayTime={opt.confirm}
                        onConfirm={() => {
                          if (opt.value) onSelect(opt.value);
                          setIsOpen(false);
                        }}
                        className={`w-full ${padding ? 'rounded-lg' : 'rounded-none first:rounded-t-[11px] last:rounded-b-[11px]'}`}
                        roundedClassName={padding ? 'rounded-lg' : 'rounded-none first:rounded-t-[11px] last:rounded-b-[11px]'}
                        confirmClassName="bg-rose-500/10 dark:bg-rose-400/10"
                        progressColor="bg-rose-500/25 dark:bg-rose-400/20"
                      >
                        <div
                          className={`
                            flex items-center justify-between gap-3 w-full px-2 py-1.5 ${padding ? 'rounded-lg' : 'rounded-none'}
                            text-[9px] font-black tracking-tight text-left cursor-pointer
                            transition-all
                            ${opt.variant === 'danger'
                              ? 'text-rose-500 hover:bg-rose-500/10'
                              : opt.variant === 'warning'
                                ? 'text-amber-500 hover:bg-amber-500/10'
                                : opt.variant === 'success'
                                  ? 'text-emerald-500 hover:bg-emerald-500/10'
                                  : 'text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-white/5 hover:text-zinc-900 dark:hover:text-zinc-100'
                            }
                          `}
                        >
                          <div className="flex items-center gap-2">
                            {opt.icon && <span className="opacity-70 flex items-center justify-center scale-90">{opt.icon}</span>}
                            <span>{opt.label}</span>
                          </div>
                          <div className="flex items-center gap-1.5">
                            {opt.description && (
                              <span className="text-[7.5px] font-bold opacity-40 tabular-nums">
                                {opt.description}
                              </span>
                            )}
                          </div>
                        </div>
                      </DelayedConfirm>
                    );
                  }
                  return (
                    <button
                      key={opt.value}
                      data-highlighted={opt.highlighted ? 'true' : undefined}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (opt.value) onSelect(opt.value);
                        setIsOpen(false);
                      }}
                      className={`
                        flex items-center justify-between gap-3 w-full px-2 py-1.5 ${padding ? 'rounded-lg' : 'rounded-none first:rounded-t-[11px] last:rounded-b-[11px]'}
                        text-[9px] font-black tracking-tight text-left
                        transition-all active:scale-[0.98] cursor-pointer
                        ${opt.variant === 'danger'
                          ? 'text-rose-500 hover:bg-rose-500/10'
                          : opt.variant === 'warning'
                            ? 'text-amber-500 hover:bg-amber-500/10'
                            : opt.variant === 'success'
                              ? 'text-emerald-500 hover:bg-emerald-500/10'
                              : 'text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-white/5 hover:text-zinc-900 dark:hover:text-zinc-100'
                        }
                        ${opt.highlighted ? ' bg-emerald-500/10 text-emerald-500' : ''}
                      `}
                    >
                      <div className="flex items-center gap-2">
                        {opt.icon && <span className="opacity-70 flex items-center justify-center scale-90">{opt.icon}</span>}
                        <span>{opt.label}</span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        {opt.trailing && <span className="flex items-center">{opt.trailing}</span>}
                        {opt.description && (
                          <span className="text-[7.5px] font-bold opacity-40 tabular-nums">
                            {opt.description}
                          </span>
                        )}
                        {opt.checked && (
                          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" className="text-emerald-500 shrink-0">
                            <polyline points="20 6 9 17 4 12" />
                          </svg>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            </motion.div>
          </EditorPortal>
        )}
      </AnimatePresence>
    </div>
  );
}

// ─── SubMenuOption (internal) ─────────────────────────────────────────────────

function SubMenuOption({
  option,
  onSelect,
  padding = true,
}: {
  option: ActionOption;
  onSelect: (val: string) => void;
  padding?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const timerRef = useRef<NodeJS.Timeout | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  // Submenus extend rightward by default; when the parent menu sits close
  // to the viewport's right edge (right-docked drawer) the fly-out would
  // clip offscreen, so it flips to extend leftward instead.
  const [placement, setPlacement] = useState<'right' | 'left'>('right');

  const handleEnter = () => {
    if (timerRef.current) clearTimeout(timerRef.current);
    const rect = containerRef.current?.getBoundingClientRect();
    if (rect) {
      setPlacement(
        rect.right + 8 + SUBMENU_MIN_WIDTH > window.innerWidth ? 'left' : 'right',
      );
    }
    setOpen(true);
  };
  const handleLeave = () => {
    timerRef.current = setTimeout(() => setOpen(false), 120);
  };

  return (
    <div
      ref={containerRef}
      className="relative"
      onMouseEnter={handleEnter}
      onMouseLeave={handleLeave}
    >
      <button
        className={`flex items-center justify-between gap-3 w-full px-2 py-1.5 ${padding ? 'rounded-lg' : 'rounded-none'}
          text-[9px] font-black tracking-tight text-left
          transition-all cursor-pointer
          text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-white/5 hover:text-zinc-900 dark:hover:text-zinc-100`}
      >
        <div className="flex items-center gap-2">
          {option.icon && <span className="opacity-70 flex items-center justify-center scale-90">{option.icon}</span>}
          <span>{option.label}</span>
        </div>
        <svg width="8" height="8" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" className="opacity-40 shrink-0">
          <polyline points="9 18 15 12 9 6" />
        </svg>
      </button>
      <AnimatePresence>
        {open && (
          <motion.div
            initial={{ opacity: 0, x: -4 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: -4 }}
            transition={{ duration: 0.1 }}
            className={`absolute top-0 min-w-[120px]
              ${placement === 'right' ? 'left-full ml-1' : 'right-full mr-1'}
              bg-white/95 dark:bg-zinc-900/95 backdrop-blur-xl
              border border-zinc-200 dark:border-white/10
              rounded-xl shadow-[0_20px_50px_rgba(0,0,0,0.3)] ${padding ? 'p-1 gap-0.5' : 'p-0 gap-0 overflow-hidden'}
              flex flex-col z-[1]`}
          >
            {option.children!.map(child => (
              // Native hover tooltip: the row label below stays on one line
              // (scrollable list), so the full text stays reachable on hover.
              <button
                key={child.value}
                data-highlighted={child.highlighted ? 'true' : undefined}
                title={child.label}
                onClick={(e) => {
                  e.stopPropagation();
                  if (child.value) onSelect(child.value);
                }}
                className={`
                  flex items-center gap-2 w-full px-2 py-1.5 ${padding ? 'rounded-lg' : 'rounded-none'}
                  text-[9px] font-black tracking-tight text-left
                  transition-all active:scale-[0.98] cursor-pointer
                  ${child.variant === 'danger'
                    ? 'text-rose-500 hover:bg-rose-500/10'
                    : child.variant === 'warning'
                      ? 'text-amber-500 hover:bg-amber-500/10'
                      : 'text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-white/5 hover:text-zinc-900 dark:hover:text-zinc-100'
                  }
                  ${child.highlighted ? ' bg-emerald-500/10 text-emerald-500' : ''}
                `}
              >
                {child.icon && <span className="opacity-70 flex items-center justify-center scale-90">{child.icon}</span>}
                <span className="whitespace-nowrap">{child.label}</span>
                {child.description && (
                  // Same shortcut-hint treatment as top-level options, pushed
                  // to the row's right edge so labels stay left-aligned.
                  <span className="ml-auto text-[7.5px] font-bold opacity-40 tabular-nums">
                    {child.description}
                  </span>
                )}
              </button>
            ))}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

