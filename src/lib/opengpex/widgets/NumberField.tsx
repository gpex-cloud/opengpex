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

import React, { useCallback, useEffect, useRef, useState } from 'react';

/**
 * NumberField — Photoshop-style numeric input shared across drawers and sliders.
 *
 * Behavior contract:
 * - Free typing: preserves the raw string while focused without mid-keystroke clamping.
 * - Commit on blur or Enter: parses, clamps to `[min, max]`, snaps to `step`,
 *   formats to `precision` decimals, and calls `onCommit(final)`.
 * - Escape cancels: restores the last committed value.
 * - Invalid input (NaN): restores the last committed value.
 */
export interface NumberFieldProps {
  /** Current committed value; `null` renders a disabled field with `placeholder`. */
  value: number | null;
  /** Inclusive lower bound. */
  min: number;
  /** Inclusive upper bound. */
  max: number;
  /** Snap grid (`0` disables snapping). */
  step: number;
  /** Digits after the decimal point in the formatted display. */
  precision: number;
  /** Called once per successful commit. */
  onCommit: (v: number) => void;
  /** Accessible name. */
  ariaLabel: string;
  /** Optional small uppercase label rendered above the input. */
  label?: string;
  /** Disabled state. */
  disabled?: boolean;
  /** Text shown while `value` is `null` (default `"-"`). */
  placeholder?: string;
  /** Optional width class override when `label` is omitted (default `w-12`). */
  widthClassName?: string;
}

export function NumberField({
  value,
  min,
  max,
  step,
  precision,
  disabled,
  onCommit,
  ariaLabel,
  label,
  placeholder,
  widthClassName = 'w-12',
}: NumberFieldProps) {
  const empty = value === null;
  const shown = empty ? (placeholder ?? '-') : value.toFixed(precision);
  const [draft, setDraft] = useState(shown);
  const lastValueRef = useRef(value);

  useEffect(() => {
    if (lastValueRef.current !== value) {
      setDraft(shown);
      lastValueRef.current = value;
    }
  }, [value, shown]);

  const commit = useCallback(() => {
    if (value === null) return;
    const parsed = Number.parseFloat(draft);
    if (!Number.isFinite(parsed)) {
      setDraft(value.toFixed(precision));
      return;
    }
    const clamped = Math.max(min, Math.min(max, parsed));
    const snapped = step > 0 ? Math.round(clamped / step) * step : clamped;
    const final = Number(snapped.toFixed(precision));
    if (final !== value) {
      onCommit(final);
      setDraft(final.toFixed(precision));
      lastValueRef.current = final;
    } else {
      setDraft(value.toFixed(precision));
    }
  }, [draft, min, max, step, precision, onCommit, value]);

  const inputClass = label
    ? 'w-full text-center text-[10px] leading-tight font-mono rounded-sm bg-transparent border border-zinc-200 dark:border-white/10 px-1 py-0 focus:outline-none focus:border-[var(--accent-primary,#60a5fa)]'
    : `${widthClassName} text-center text-[10px] leading-tight font-mono rounded-sm bg-transparent border px-1 py-0 focus:outline-none ${
        disabled
          ? 'border-transparent text-[var(--text-muted)] cursor-not-allowed'
          : 'border-zinc-200 dark:border-white/10 focus:border-[var(--accent-primary,#60a5fa)]'
      }`;

  const input = (
    <input
      type="text"
      inputMode="decimal"
      value={draft}
      disabled={disabled || empty}
      aria-label={ariaLabel}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          (e.target as HTMLInputElement).blur();
        } else if (e.key === 'Escape') {
          setDraft(shown);
          (e.target as HTMLInputElement).blur();
        }
      }}
      className={inputClass}
    />
  );

  if (label) {
    return (
      <div className="flex flex-col items-center gap-0.5 flex-1 min-w-0">
        <span className="text-[8px] font-black tracking-widest uppercase text-[var(--text-muted)]">
          {label}
        </span>
        {input}
      </div>
    );
  }
  return input;
}
