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
import type { BrushDefinition } from '@opengpex/editor/core/types/brush';
import { BUILTIN_BRUSHES } from './builtins';
import { paintBrushThumb } from './brushThumb';

/**
 * BrushTipPicker — the shared brush-tip library picker used by every
 * stroke-semantics panel (brush/eraser library card, retouch tip row).
 *
 * The component owns the LIBRARY BROWSING half only: trigger (thumbnail +
 * name + optional modified dot + rotating chevron), the portal-hosted
 * dropdown shell, built-in category sections + the custom section (customs
 * always render last), thumbnails, selection highlight, optional search,
 * an optional per-row delete affordance, and an optional footer slot for
 * posture-specific management content.
 *
 * It deliberately owns NO slot semantics: the active definition and the
 * custom list arrive as props (each posture shell subscribes its own tool
 * slot and library ledger — the component never reads or writes any slot),
 * and picking flows through `onPick` — the caller writes its own tool slot
 * and runs its own pick-backfill choreography. The dropdown closes after a
 * pick and on outside press / Escape; `onClose` lets postures reset their
 * own transient state on those close paths.
 *
 * The dropdown shells through the shared `DropdownPanel` (portal-hosted, so
 * drawer overflow cannot clip it) and matches the trigger's width.
 */

/** Category sections in display order; customs always render last. */
const BUILTIN_SECTIONS: readonly { category: 'basic' | 'ink' | 'calligraphy' | 'sketch' | 'paint' | 'texture'; label: string }[] = [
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

/**
 * BrushTipThumb — the canvas thumbnail component: a useEffect wrapper that
 * paints `paintBrushThumb` (brushThumb.ts, the pure GPU-parity painter)
 * into a devicePixelRatio-scaled canvas on definition change.
 */
const BrushTipThumb = React.memo(function BrushTipThumb({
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

/** One library row: thumbnail + name + selection check + optional delete. */
function BrushTipRow({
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
        <BrushTipThumb def={def} width={44} height={16} />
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

export interface BrushTipPickerProps {
  /**
   * The tool slot's RESOLVED active definition (the posture shell applies its
   * own empty/stale-slot fallback): drives the selection highlight and the
   * trigger name. The component never writes any slot — picking flows
   * through `onPick`.
   */
  activeDef: BrushDefinition;
  /** Pick channel: the component closes the dropdown after calling this. */
  onPick: (def: BrushDefinition) => void;
  /**
   * Custom definitions of the shared library ledger, rendered last (after
   * the built-in category sections). The posture shell subscribes its own
   * ledger view; the component stays store-free.
   */
  customs?: readonly BrushDefinition[];
  /**
   * Trigger thumbnail override — the LIVE tip view a posture may show
   * (dialed tip keys riding on the definition's defaults). Defaults to
   * `activeDef` (dropdown rows always draw definition defaults regardless).
   */
  displayDef?: BrushDefinition;
  /** Amber "modified" dot on the trigger (definition dialed away from). */
  modified?: boolean;
  /** Search row above the list (postures that filter the whole library). */
  searchable?: boolean;
  /** Delete affordance on custom rows (custom-brush management). */
  onDeleteCustom?: (id: string) => void;
  /** Footer content below the list (posture-specific management area). */
  footer?: React.ReactNode;
  /**
   * Called when the dropdown closes through the panel's own close paths
   * (outside press, Escape, pick commit) — NOT on the trigger's plain
   * toggle. Postures use it to reset transient dropdown state (e.g. a
   * half-typed custom-brush name).
   */
  onClose?: () => void;
  /** Trigger accessibility label. */
  triggerLabel?: string;
}

export const BrushTipPicker = React.memo(function BrushTipPicker({
  activeDef,
  onPick,
  customs = [],
  displayDef,
  modified = false,
  searchable = false,
  onDeleteCustom,
  footer,
  onClose,
  triggerLabel = 'Open brush library',
}: BrushTipPickerProps) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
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

  // Panel close paths (outside press / Escape / pick) reset posture
  // transient state through onClose; the trigger's plain toggle does not —
  // the panel handles the anchor click itself without an outside event.
  const handlePanelClose = useCallback(() => {
    setOpen(false);
    onClose?.();
  }, [onClose]);

  const handlePick = (def: BrushDefinition) => {
    onPick(def);
    handlePanelClose();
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
        aria-label={triggerLabel}
      >
        <BrushTipThumb def={displayDef ?? activeDef} width={56} height={20} />
        <span className="flex-1 text-left text-[11px] font-bold text-[var(--text-main)] truncate">
          {activeDef.name}
        </span>
        {modified && (
          <span className="w-1.5 h-1.5 rounded-full bg-amber-500 shrink-0" aria-label="Modified" />
        )}
        <div className="pl-1.5 border-l border-[var(--border-subtle)] text-zinc-400 dark:text-zinc-600">
          <ChevronDown
            size={12}
            className={`transition-transform duration-200 ${open ? 'rotate-180' : ''}`}
          />
        </div>
      </button>

      <DropdownPanel open={open} onClose={handlePanelClose} anchorRef={triggerRef} matchTriggerWidth>
        {/* Search row (postures that filter the whole library) */}
        {searchable && (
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
        )}

        {/* Grouped list (customs last) */}
        <div
          ref={listRef}
          className="overflow-y-auto flex-1 max-h-56 overscroll-contain p-1.5 space-y-0.5"
        >
          {builtinSections.map((section) => (
            <div key={section.label}>
              <SectionLabel>{section.label}</SectionLabel>
              {section.brushes.map((b) => (
                <BrushTipRow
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
                <BrushTipRow
                  key={b.id}
                  def={b}
                  selected={b.id === activeDef.id}
                  selectedRef={b.id === activeDef.id ? captureSelectedRow : undefined}
                  onPick={() => handlePick(b)}
                  onDelete={onDeleteCustom ? () => onDeleteCustom(b.id) : undefined}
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

        {/* Posture-specific management footer (optional) */}
        {footer && (
          <div className="flex items-center gap-1 border-t border-zinc-200/70 dark:border-white/[0.06] px-1.5 py-1.5">
            {footer}
          </div>
        )}
      </DropdownPanel>
    </div>
  );
});
