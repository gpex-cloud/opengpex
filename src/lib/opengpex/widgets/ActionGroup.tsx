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

/**
 * ActionGroup — a segmented row of icon-only toggle buttons.
 *
 * Companion to `ActionButton` (which is a single standalone action). Where
 * ActionButton is used for one-shot commands (Reset, Save, Import), ActionGroup
 * is the drawer-header "sub-panel switcher" pattern used across the editor
 * (e.g. AdjustmentDrawer's Basic/Curves/Levels/Mixer picker, CraftDrawer's
 * Text/Brush/Eraser picker). Extracted here so we have ONE place to enforce
 * the visual conventions:
 *
 *   - fixed 20px group height (`h-5`), 24px per button (`w-6`), 1px dividers
 *     between buttons — matches the compact drawer-title aesthetic.
 *   - neutral (achromatic) selection style: filled gray card + inset gray ring,
 *     no colored accent, no bottom underline.
 *   - focus ring suppressed via triple-defense (Tailwind utilities, inline
 *     `outline: none`, and a mousedown-blur handler) so mouse-click doesn't
 *     leave a lingering UA outline while still allowing keyboard Tab focus.
 *
 * Dynamic per-item content (icon swap, label swap based on parent state) is
 * handled at the call site: `items` are rebuilt every render, so each entry's
 * `icon` / `label` can be a plain function of the parent's state. Example:
 * CraftDrawer swaps the eraser button's icon to `<Undo2/>` when the tool is
 * in `restore` sub-mode by simply computing the icon at map time — the widget
 * itself has no `renderIcon` slot and stays presentational.
 *
 * State model: buttons are strictly two-state (`active | default`). Earlier
 * iterations experimented with a third "inferred" state (dot indicator for
 * "has content but not selected"), but that UX turned out to be more noisy
 * than useful — every fresh layer's identity-value adjustments would trip
 * the dot on Basic, and users didn't ask for the extra signal. If a future
 * feature genuinely needs a third state, add it opt-in via a new prop
 * rather than resurrecting the tri-state default.
 *
 * ─── Example ──────────────────────────────────────────────────────────────
 * ```tsx
 * <ActionGroup
 *   items={[
 *     { key: 'basic', icon: <Sliders size={10} />, label: 'Basic', active: tool === 'basic' },
 *     ...
 *   ]}
 *   onSelect={(key) => selectTool(key)}
 * />
 * ```
 */

import React from "react";

// ─── Types ─────────────────────────────────────────────────────────────────

export interface ActionGroupItem<K extends string = string> {
  /** Stable identifier passed to `onSelect`. Also used as the React key. */
  key: K;
  /** Icon node — typically a lucide icon at ~10px. */
  icon: React.ReactNode;
  /** Tooltip / accessible label shown on hover. */
  label: string;
  /** Whether this button is the currently-selected one in the group. */
  active: boolean;
  /** Opt-in third state: "this button owns the content shown nearby, but the
   * tool itself is NOT engaged" (e.g. CraftDrawer infers the panel from the
   * selected layer). Rendered with the neutral fill + ring (quiet, "related,
   * not engaged") — deliberately distinct from the engaged look. Ignored
   * when `active` is true. */
  inferred?: boolean;
  /** Opt-in tone for the ACTIVE state: 'inverted' renders the engaged chip
   * in the inverted scheme (light theme -> dark chip, dark theme -> light
   * pair) — a strong "this tool owns the pointer" signal. 'pink' renders the
   * engaged chip in the pink wash+ring scheme — "this panel is in a
   * secondary-editing session". Consumers that omit it keep the neutral fill
   * + ring, so existing drawers are untouched. */
  activeTone?: 'inverted' | 'pink';
  /** Opt-in presence hint: this panel's arm holds REAL (non-identity) state
   * on the selected layer — a small amber dot in the button's corner. The
   * caller owns the truth: the flag must derive from actual committed
   * values, never from "a mask exists" (an all-identity mask would light the
   * dot for state that does nothing — the exact failure that killed the old
   * always-on tri-state dot). Shows alongside `active` too. */
  hint?: boolean;
  /** Opt-in accent: the panel owns an APPLIED look on the selected layer
   * (e.g. the presets button while a preset-derived chain is live) — the
   * icon renders in the accent blue on top of the normal state ladder.
   * Caller owns the truth; this is a per-item override of the group's
   * achromatic convention, so use it only where one button can carry a
   * persistent "look applied" meaning. */
  accented?: boolean;
}

export interface ActionGroupProps<K extends string = string> {
  items: readonly ActionGroupItem<K>[];
  onSelect: (key: K) => void;
  /** Extra classes on the outer wrapper — e.g. for margin/gap tuning. */
  className?: string;
}

// ─── Component ────────────────────────────────────────────────────────────

export default function ActionGroup<K extends string = string>({
  items,
  onSelect,
  className = "",
}: ActionGroupProps<K>) {
  return (
    <div
      className={`flex items-center h-5 rounded-md overflow-hidden border border-[var(--border-subtle)] ${className}`}
    >
      {items.map((item, index) => {
        const { key, icon, label, active, inferred, activeTone, hint, accented } = item;
        // Ladder: active > inferred > default. `active` keeps the neutral
        // fill for every existing consumer; the opt-in `activeTone:
        // 'inverted'` upgrades the engaged chip to the inverted scheme
        // (light theme -> dark chip, dark theme -> light chip) — a strong
        // "this tool owns the pointer" signal. `inferred` (panel derived
        // from the selected layer) wears the quiet neutral fill, reading as
        // "related, not engaged".
        const scheme = active
          ? activeTone === 'pink'
            ? "text-pink-600 bg-pink-500/[0.16] dark:text-pink-400 dark:bg-pink-500/[0.22] ring-1 ring-inset ring-pink-500/50 dark:ring-pink-400/40"
            : activeTone === 'inverted'
            ? "text-zinc-100 bg-zinc-700 dark:text-zinc-800 dark:bg-zinc-200"
            : "text-[var(--text-main)] bg-zinc-200 dark:bg-white/10 ring-1 ring-inset ring-zinc-400/60 dark:ring-white/25"
          : inferred
            ? "text-[var(--text-main)] bg-zinc-200 dark:bg-white/10 ring-1 ring-inset ring-zinc-400/60 dark:ring-white/25"
            : "hover:bg-[var(--bg-stage)] text-[var(--text-muted)] hover:text-[var(--text-main)]";
        return (
          <React.Fragment key={key}>
            {/* 1px vertical divider between adjacent buttons. Uses the same
                zinc-300/white-10 tokens as the parent border for a seamless
                "segmented control" look. */}
            {index > 0 && (
              <div className="w-[1px] h-2.5 bg-zinc-300/50 dark:bg-white/10 shrink-0" />
            )}
            <button
              onClick={() => onSelect(key)}
              // Three-state class ladder (both extra states opt-in):
              //   active   -> neutral fill+ring, or inverted chip with
              //               activeTone: 'inverted'
              //   inferred -> neutral fill+ring ("related, not engaged")
              //   default  -> muted text + hover-stage bg + hover-brighten
              className={`relative flex items-center justify-center w-6 h-full cursor-pointer transition-all outline-none select-none focus:outline-none focus:ring-0 focus-visible:outline-none focus-visible:ring-0
                ${scheme}`}
              // Triple-defense against the UA "click-focus outline":
              //   1. Tailwind classes above zero out :focus / :focus-visible
              //      outline + ring.
              //   2. Inline `outline: none` guards against any UA shorthand
              //      that Tailwind reset misses (macOS Chromium quirk).
              //   3. `onMouseDown` blur so the button doesn't retain :focus
              //      after mouse-click. Keyboard Tab focusing still works
              //      because Tab arrives via keydown, not mousedown.
              style={{
                WebkitTapHighlightColor: "transparent",
                outline: "none",
              }}
              onMouseDown={(e) => {
                e.currentTarget.blur();
              }}
              title={label}
              aria-label={label}
              aria-pressed={active || !!inferred}
            >
              {accented ? <span className="text-[var(--accent-primary,#60a5fa)]">{icon}</span> : icon}
              {hint && (
                <span
                  aria-hidden
                  className="absolute right-0.5 top-0.5 w-1 h-1 rounded-full bg-amber-400 pointer-events-none"
                />
              )}
            </button>
          </React.Fragment>
        );
      })}
    </div>
  );
}
