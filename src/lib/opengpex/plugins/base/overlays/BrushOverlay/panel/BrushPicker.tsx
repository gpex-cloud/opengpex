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

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, Search, X } from 'lucide-react';
import DropdownPanel from '@opengpex/editor/widgets/DropdownPanel';
import { BUILTIN_BRUSHES } from '@opengpex/editor/core/brush/builtins';
import type { BrushCategory, BrushDefinition } from '@opengpex/editor/core/types/brush';
import { useBrush } from './useBrushPanel';
import { paintBrushThumb } from './brushThumb';

/**
 * BrushPicker: the shared brush library entry at the top of every
 * stroke-semantics panel. Shows the current brush (thumbnail + name + a
 * "modified" dot) and opens the library dropdown: search, category-grouped
 * list, pick, and custom-brush management (Update / Save as New / Delete).
 *
 * The dropdown shells through the shared `DropdownPanel` (portal-hosted, so
 * drawer overflow cannot clip it) and matches the trigger's width.
 */

/** Category sections in display order; customs always render last. */
const BUILTIN_SECTIONS: readonly { category: BrushCategory; label: string }[] = [
  { category: 'basic', label: 'Basic' },
  { category: 'ink', label: 'Ink' },
  { category: 'calligraphy', label: 'Calligraphy' },
  { category: 'sketch', label: 'Sketch' },
  { category: 'paint', label: 'Paint' },
  { category: 'texture', label: 'Texture' },
];

/** Left-aligned muted section label without heavy divider lines. */
function SectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <div className="px-2 pt-2 pb-1 first:pt-1 text-[9px] font-semibold text-zinc-400 dark:text-zinc-500 uppercase tracking-wider">
      {children}
    </div>
  );
}

/** One brush row: thumbnail + name + selection/delete affordance. */
function BrushRow({
  def,
  selected,
  onDelete,
  onPick,
  selectedRef,
}: {
  def: BrushDefinition;
  selected: boolean;
  onDelete?: () => void;
  onPick: () => void;
  /** Callback ref capturing the selected row's node for scroll centering. */
  selectedRef?: (el: HTMLButtonElement | null) => void;
}) {
  return (
    <div className="flex items-center gap-0.5">
      <button
        type="button"
        ref={selected ? selectedRef : undefined}
        onClick={onPick}
        className={`flex-1 flex items-center gap-2 px-2 py-1.5 text-left text-[10px] font-bold rounded-md transition-colors cursor-pointer outline-none ${
          selected
            ? 'bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 hover:bg-indigo-500/20'
            : 'text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-white/5 hover:text-zinc-900 dark:hover:text-zinc-100'
        }`}
      >
        <span className="w-3 shrink-0 flex items-center justify-center">
          {selected && <Check size={10} className="text-indigo-500" />}
        </span>
        <BrushThumb def={def} width={44} height={16} />
        <span className="flex-1 truncate">{def.name}</span>
        <span
          className={`text-[8px] uppercase shrink-0 tracking-tight ${
            selected ? 'text-indigo-500' : 'text-zinc-400/80 dark:text-zinc-500'
          }`}
        >
          {def.builtin ? def.category.slice(0, 4) : 'custom'}
        </span>
      </button>
      {onDelete && (
        <button
          type="button"
          onClick={onDelete}
          className="text-zinc-400 dark:text-zinc-600 hover:text-red-500 px-1 py-1 outline-none transition-colors"
          aria-label={`Delete brush ${def.name}`}
        >
          <X size={10} />
        </button>
      )}
    </div>
  );
}

/**
 * BrushThumb — the canvas thumbnail component: a useEffect wrapper that
 * paints `paintBrushThumb` (brushThumb.ts, the pure GPU-parity painter)
 * into a devicePixelRatio-scaled canvas on definition change.
 */
const BrushThumb = React.memo(function BrushThumb({
  def,
  width = 44,
  height = 20,
}: {
  def: BrushDefinition;
  width?: number;
  height?: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    paintBrushThumb(ctx, def, width, height);
  }, [def, width, height]);

  return (
    <canvas
      ref={canvasRef}
      // CSS size is the layout size; the buffer is devicePixelRatio-scaled
      // inside paintBrushThumb so Retina displays stay crisp.
      style={{ width, height }}
      className="shrink-0"
      aria-hidden="true"
    />
  );
});

export const BrushPicker = React.memo(function BrushPicker({
  activeCraft,
}: {
  activeCraft: string | null;
}) {
  const { customs, activeDef, activeDisplayDef, isModified, pick, updateActive, saveAsNew, removeCustom, resetActive } =
    useBrush(activeCraft);

  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [naming, setNaming] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  // Scroll-centering plumbing: the list container plus the currently selected
  // row (captured via callback ref at both render points — grouped view and
  // search results; only one selected row exists at any time).
  const listRef = useRef<HTMLDivElement | null>(null);
  const selectedRowRef = useRef<HTMLButtonElement | null>(null);
  // One-shot latch: armed when the dropdown opens, consumed by whichever
  // trigger centers first — the rAF retry chain or the row-capture ref.
  // Guarantees each open centers exactly once, regardless of scheduling.
  const centerPendingRef = useRef(false);

  /**
   * One centering attempt. Runs only while the latch is armed and both
   * nodes exist; returns whether it actually centered so retrying callers
   * know to continue. Positioning is computed manually instead of
   * scrollIntoView so no ancestor scroller (drawer body, window) is scrolled
   * as a side effect.
   */
  const attemptCenterSelectedRow = useCallback((): boolean => {
    if (!centerPendingRef.current) return false;
    const container = listRef.current;
    const row = selectedRowRef.current;
    if (!container || !row) return false;
    centerPendingRef.current = false;
    const containerRect = container.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    container.scrollTop =
      rowRect.top -
      containerRect.top +
      container.scrollTop -
      container.clientHeight / 2 +
      rowRect.height / 2;
    return true;
  }, []);

  const captureSelectedRow = useCallback(
    (el: HTMLButtonElement | null) => {
      selectedRowRef.current = el;
      // Rows mount through DropdownPanel's deferred portal pass, which can
      // land after the open-toggle commit itself — so the moment this ref
      // attaches, the centering work is runnable right here. Trying it in
      // the commit (layout is force-resolved by the rect reads) removes the
      // dependency on any particular frame landing after the mount. The
      // latch makes this a no-op once a previous attempt already centered.
      if (el) attemptCenterSelectedRow();
    },
    [attemptCenterSelectedRow],
  );

  // On every dropdown open, vertically center the selected brush row in the
  // list viewport. DropdownPanel resolves its placement in a layout effect,
  // and the portal shell itself renders nothing until its own mount effect
  // flips an internal flag — so the row nodes can come from a LATER render
  // task than the open-toggle commit. A single frame delay therefore races
  // that deferred mount and loses on warm reopen (the fast click task ends,
  // the frame boundary fires, and only afterwards does the portal render
  // task commit the rows). Instead, arm the latch and retry across frames
  // (bounded) until the row exists; in practice the capture-ref path above
  // settles it within the mounting commit itself.
  useEffect(() => {
    if (!open) return;
    centerPendingRef.current = true;
    const MAX_CENTER_FRAMES = 10;
    let attempts = 0;
    let frame = requestAnimationFrame(function retryCenter() {
      // Latch already consumed by the capture path — nothing left to do.
      if (!centerPendingRef.current) return;
      attempts += 1;
      if (attemptCenterSelectedRow()) return;
      if (attempts >= MAX_CENTER_FRAMES) {
        // Row never became ready (mount failure) — give up cleanly.
        centerPendingRef.current = false;
        return;
      }
      frame = requestAnimationFrame(retryCenter);
    });
    return () => {
      cancelAnimationFrame(frame);
      centerPendingRef.current = false;
    };
  }, [open, attemptCenterSelectedRow]);

  const close = () => {
    setOpen(false);
    setNaming(null);
  };

  const handlePick = (def: BrushDefinition) => {
    pick(def.id);
    close();
  };

  const commitName = () => {
    if (naming && naming.trim()) saveAsNew(naming.trim());
    setNaming(null);
  };

  // Search filters every section flat; empty query shows grouped view.
  const q = search.trim().toLowerCase();
  const builtinSections = useMemo(
    () =>
      BUILTIN_SECTIONS.map(({ category, label }) => ({
        label,
        brushes: BUILTIN_BRUSHES.filter(
          (b) => b.category === category && (!q || b.name.toLowerCase().includes(q)),
        ),
      })).filter((s) => s.brushes.length > 0),
    [q],
  );
  const customBrushes = useMemo(
    () => customs.filter((b) => !q || b.name.toLowerCase().includes(q)),
    [customs, q],
  );

  return (
    <div className="w-full">
      {/* Trigger: thumbnail + name + modified dot + rotating chevron */}
      <button
        type="button"
        ref={triggerRef}
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center gap-2 bg-[var(--bg-stage)] border border-[var(--border-subtle)] rounded-lg px-2 py-1 transition-all hover:bg-[var(--border-subtle)] cursor-pointer outline-none"
        aria-label="Open brush library"
      >
        <BrushThumb def={activeDisplayDef} width={56} height={20} />
        <span className="flex-1 text-left text-[11px] font-bold text-[var(--text-main)] truncate">
          {activeDef.name}
        </span>
        {isModified && (
          <span className="w-1.5 h-1.5 rounded-full bg-amber-500 shrink-0" aria-label="Modified" />
        )}
        <div className="pl-1.5 border-l border-[var(--border-subtle)] text-zinc-400 dark:text-zinc-600">
          <ChevronDown
            size={12}
            className={`transition-transform duration-200 ${open ? 'rotate-180' : ''}`}
          />
        </div>
      </button>

      <DropdownPanel open={open} onClose={close} anchorRef={triggerRef} matchTriggerWidth>
        {/* Search row */}
        <div className="flex items-center gap-1.5 px-2.5 py-2 border-b border-zinc-200/70 dark:border-white/[0.06]">
          <Search size={12} className="text-[var(--text-muted)] shrink-0" />
          <input
            type="text"
            autoFocus
            placeholder="Search brushes"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="flex-1 bg-transparent text-[11px] text-[var(--text-main)] placeholder:text-[var(--text-muted)] focus:outline-none"
          />
        </div>

        {/* Grouped list (customs last) */}
        <div
          ref={listRef}
          className="overflow-y-auto flex-1 max-h-56 overscroll-contain p-1.5 space-y-0.5"
        >
          {builtinSections.map((section) => (
            <div key={section.label}>
              <SectionLabel>{section.label}</SectionLabel>
              {section.brushes.map((b) => (
                <BrushRow
                  key={b.id}
                  def={b}
                  selected={b.id === activeDef.id}
                  selectedRef={b.id === activeDef.id ? captureSelectedRow : undefined}
                  onPick={() => handlePick(b)}
                />
              ))}
            </div>
          ))}
          {customBrushes.length > 0 && (
            <div>
              <SectionLabel>Custom</SectionLabel>
              {customBrushes.map((b) => (
                <BrushRow
                  key={b.id}
                  def={b}
                  selected={b.id === activeDef.id}
                  selectedRef={b.id === activeDef.id ? captureSelectedRow : undefined}
                  onPick={() => handlePick(b)}
                  onDelete={() => removeCustom(b.id)}
                />
              ))}
            </div>
          )}
          {builtinSections.length === 0 && customBrushes.length === 0 && (
            <div className="text-[10px] text-[var(--text-muted)] text-center py-4">
              No brushes match
            </div>
          )}
        </div>

        {/* Management footer */}
        <div className="flex items-center gap-1 border-t border-zinc-200/70 dark:border-white/[0.06] px-1.5 py-1.5">
          {naming === null ? (
            <>
              <span className="flex-1 text-[8px] text-[var(--text-muted)] truncate">
                {isModified ? 'Modified — update or reset' : ''}
              </span>
              {isModified && (
                <button
                  type="button"
                  onClick={resetActive}
                  className="px-2 py-1 rounded-md text-[9px] font-black uppercase tracking-tight text-indigo-600 dark:text-indigo-400 hover:bg-indigo-500/10 outline-none transition-colors cursor-pointer"
                >
                  Reset
                </button>
              )}
              <button
                type="button"
                onClick={updateActive}
                disabled={activeDef.builtin || !isModified}
                className="px-2 py-1 rounded-md text-[9px] font-black uppercase tracking-tight text-indigo-600 dark:text-indigo-400 hover:bg-indigo-500/10 disabled:opacity-40 disabled:hover:bg-transparent outline-none transition-colors cursor-pointer disabled:cursor-default"
              >
                Update
              </button>
            </>
          ) : (
            <input
              type="text"
              autoFocus
              value={naming}
              onChange={(e) => setNaming(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitName();
                if (e.key === 'Escape') setNaming(null);
              }}
              onBlur={commitName}
              placeholder="Brush name"
              className="flex-1 h-6 px-1.5 text-[10px] font-bold bg-[var(--bg-stage)] border border-zinc-200/80 dark:border-white/10 rounded-md outline-none focus:border-indigo-500/50 text-[var(--text-main)]"
            />
          )}
        </div>
      </DropdownPanel>
    </div>
  );
});
