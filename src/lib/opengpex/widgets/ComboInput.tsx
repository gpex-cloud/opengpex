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
import { ChevronDown } from 'lucide-react';
import EditorPortal from './Portal';
import {
  clampInt,
  DEFAULT_HOLD_STEP_TIERS,
  resolveHoldStep,
  type HoldStepTier,
} from './arrowStepping';

/**
 * Bookkeeping for one arrow-key hold gesture: the value the gesture started
 * from (no-op guard), the running clamped value, the acceleration clock, the
 * last direction (a flip restarts acceleration but keeps the value), and the
 * pending flag (true once the value diverged from the start — a commit is
 * owed at gesture end, exactly once).
 */
interface ArrowStepSession {
  startValue: number;
  current: number;
  holdStart: number;
  direction: -1 | 0 | 1;
  pending: boolean;
}

interface ComboInputProps<T extends string | number> {
  label?: string;
  value: T;
  onChange: (val: T) => void;
  disabled?: boolean;
  options?: T[];
  className?: string;
  type?: 'number' | 'text';
  readOnly?: boolean;
  /** Optional inline style applied to the input element (for font preview etc.) */
  inputStyle?: React.CSSProperties;
  /** Whether to render dropdown via Portal (default: true). Set to false to keep dropdown in-container. */
  byPortal?: boolean;
  /** Optional node rendered inside the frame, after the input (e.g. a "px" unit suffix). */
  suffix?: React.ReactNode;
  /**
   * Frameless variant: transparent background, no border, compact padding —
   * for embedding directly inside toolbar strips where the surrounding
   * chrome already provides the frame.
   */
  bare?: boolean;
  /**
   * Dense variant: tighter padding and radius for in-canvas chrome where
   * vertical space is tight (box bars, chips). Framed like the default,
   * just shorter.
   */
  dense?: boolean;
  /**
   * Commit-on-blur mode: when provided, typing only updates internal local state.
   * The value is committed (onCommit called) only on Enter, blur, or Tab — matching
   * Photoshop/Figma numeric input behavior. Escape reverts to the original value.
   * `onChange` is still called live for callers that need it; pass a no-op if unused.
   */
  onCommit?: (val: T) => void;
  /**
   * Live-draft echo mode: while focused the field edits an internal draft (seeded
   * from `value`, reverted on Escape, cleared on blur) so every keystroke echoes
   * instantly without waiting for the external value to round-trip through an
   * async store. Unlike commit mode nothing fires on blur — `onChange` fires per
   * keystroke and the caller owns commit timing (e.g. a debounced write). Pair
   * with a `value` that lags the keystrokes.
   */
  liveDraft?: boolean;
  /** Opt-in stable test id stamped on the inner <input> (automation/a11y). */
  inputTestId?: string;
  /**
   * Opt-in arrow-key stepping for numeric fields: while ArrowUp / ArrowDown
   * is held, each keydown (including OS auto-repeat) walks a LOCAL value
   * draft — zero external notifications, zero store writes. The result
   * commits ONCE at gesture end (keyup, with blur as the backstop), so a
   * whole hold lands as a single change. Absent → behavior is unchanged for
   * every existing consumer.
   */
  arrowStep?: {
    min: number;
    max: number;
    /** Multiplier applied while Shift is held (PS-style jump). Default 10. */
    shiftMultiplier?: number;
    tiers?: readonly HoldStepTier[];
    /** Fired ONCE at gesture end (keyup / blur backstop) with the final value. */
    onArrowCommit?: (val: number) => void;
  };
  /** Live mode focus hooks — for callers that manage a local editing draft. */
  onFocus?: () => void;
  onBlur?: () => void;
}

/**
 * A combined input and dropdown component.
 * Ported to new architecture.
 */
export default function ComboInput<T extends string | number>({
  label,
  value,
  onChange,
  disabled,
  options = [],
  className = "",
  type = 'text',
  readOnly = false,
  inputStyle,
  byPortal = true,
  dense = false,
  onCommit,
  suffix,
  bare = false,
  inputTestId,
  arrowStep,
  liveDraft = false,
  onFocus: onFocusProp,
  onBlur: onBlurProp,
}: ComboInputProps<T>) {
  const [isOpen, setIsOpen] = useState(false);
  const [coords, setCoords] = useState({ top: 0, left: 0, width: 0 });
  const containerRef = useRef<HTMLDivElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);

  // ─── Draft modes: internal local state while focused ────────────────────
  // Commit mode (onCommit): draft commits on Enter / blur / Tab.
  // Live-draft mode (liveDraft): draft NEVER commits — pure local echo, the
  // caller owns commit timing (debounced writes etc).
  const isCommitMode = !!onCommit;
  const isDraftMode = isCommitMode || liveDraft;
  const [draft, setDraft] = useState(String(value ?? ''));
  const [isFocused, setIsFocused] = useState(false);

  // ─── Arrow-key stepping session (opt-in via `arrowStep`) ────────────────
  // While an arrow key is held, every keydown (including OS auto-repeat)
  // walks a LOCAL value draft — nothing is notified, nothing is written to
  // the store. The single commit fires at gesture end (keyup), with blur as
  // the backstop for a hold cut short by window/focus loss; the pending
  // flag guarantees keyup + blur can never double-commit. Acceleration is
  // tiered on hold DURATION (see arrowStepping.ts for why duration, not
  // repeat count); Shift multiplies the step.
  const stepCfg = arrowStep;
  const stepEnabled = !!stepCfg && type === 'number' && !disabled && !readOnly;
  const stepTiers = stepCfg?.tiers ?? DEFAULT_HOLD_STEP_TIERS;
  const stepShiftMultiplier = stepCfg?.shiftMultiplier ?? 10;
  const [stepDisplay, setStepDisplay] = useState<number | null>(null);
  const stepSessionRef = useRef<ArrowStepSession | null>(null);

  // Session base for a fresh gesture: seed from the current DRAFT when one
  // is live (typed text first, arrows continue it — seeding from the
  // external value would make the display jump), falling back to the
  // external value when the draft is unparseable / not focused / plain mode.
  const resolveArrowBase = (): number => {
    if (isDraftMode && isFocused) {
      const parsed = parseInt(draft, 10);
      if (!Number.isNaN(parsed)) return parsed;
    }
    return Number(value) || 0;
  };

  const applyArrowStep = (dir: 1 | -1, shiftHeld: boolean) => {
    const cfg = stepCfg;
    if (!cfg) return;
    const now = performance.now();
    let session = stepSessionRef.current;
    if (!session) {
      const base = resolveArrowBase();
      session = stepSessionRef.current = {
        startValue: base,
        current: base,
        holdStart: now,
        direction: 0,
        pending: false,
      };
    }
    // Flipping direction restarts the acceleration clock but KEEPS the
    // accumulated value; repeating the same direction does not reset it.
    if (session.direction !== dir) {
      session.holdStart = now;
      session.direction = dir;
    }
    const delta =
      resolveHoldStep(now - session.holdStart, stepTiers) *
      (shiftHeld ? stepShiftMultiplier : 1) *
      dir;
    session.current = clampInt(session.current + delta, cfg.min, cfg.max);
    // A step that lands back on the start value (clamped against a bound)
    // owes no commit — that is the "value did not change" no-op guard.
    session.pending = session.current !== session.startValue;
    if (isDraftMode) {
      // Draft modes echo through the exact pipeline typed characters use.
      setDraft(String(session.current));
    } else {
      // Plain mode: local display override. It stays the display authority
      // after the gesture ends until the external value catches up with it
      // (see the catch-up effect below) — clearing it at commit time would
      // expose the stale prop in between.
      setStepDisplay(session.current);
    }
  };

  // End the session. `commit` true means gesture end: fire the single
  // commit when (and only when) the value actually moved. Commit mode never
  // fires here — its updated draft is committed once by the existing
  // blur/Enter path, and a keyup commit would double it.
  const finishArrowSession = (commit: boolean) => {
    const session = stepSessionRef.current;
    if (!session) return;
    stepSessionRef.current = null;
    if (commit && session.pending) {
      if (isCommitMode) {
        // Deferred to the existing blur/Enter commit on the final draft.
      } else if (stepCfg?.onArrowCommit) {
        // Gesture-end single commit, deliberately bypassing caller-side
        // per-keystroke debounces (one hold = one write).
        stepCfg.onArrowCommit(session.current);
      } else {
        // Fallback: plain onChange so `onArrowCommit` stays optional.
        onChange(session.current as T);
      }
      // Committed: KEEP the plain-mode display override. The commit lands
      // synchronously in the caller's store, but a signal-mirrored prop
      // (written by a mirror effect after render) only catches up one render
      // later — clearing the override here would flash the stale value
      // before the new one lands. The catch-up effect below clears it once
      // the external value reaches the number the user settled on.
    } else {
      // No owed commit: the value never diverged from where the gesture
      // started, so the override holds nothing the external value will not
      // show anyway — and no external update will ever arrive to trigger
      // the catch-up effect. Drop it immediately; visually a no-op.
      setStepDisplay(null);
    }
  };

  // Escape = abandon: clear the session and the display override, commit
  // nothing. Draft modes additionally revert the draft via the existing
  // Escape logic below.
  const abortArrowSession = () => {
    if (!stepSessionRef.current) return;
    stepSessionRef.current = null;
    setStepDisplay(null);
  };

  // The plain-mode display override is the display authority until the store
  // agrees: an arrow commit lands synchronously in the caller's store, but a
  // signal-mirrored prop (the session mirror effect writes it after render)
  // only catches up one render later — clearing the override at commit time
  // would flash the stale value before the new one lands. Clear instead when
  // the external value has reached the number the user settled on. In draft
  // mode the override is never set, so this effect is an idle no-op there.
  useEffect(() => {
    if (stepDisplay === null) return;
    const external = Number(value);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional one-shot reset once the mirrored external value catches up with the local override
    if (Number.isFinite(external) && external === stepDisplay) setStepDisplay(null);
  }, [value, stepDisplay]);


  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node) &&
        (!dropdownRef.current || !dropdownRef.current.contains(e.target as Node))
      ) {
        setIsOpen(false);
      }
    };
    if (isOpen) {
      document.addEventListener('mousedown', handleClickOutside);
      if (byPortal && containerRef.current) {
        const rect = containerRef.current.getBoundingClientRect();
        setCoords({
          top: rect.bottom + window.scrollY,
          left: rect.left + window.scrollX,
          width: rect.width
        });
      }
    }
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [isOpen, byPortal]);

  const handleInputClick = () => {
    if (readOnly) setIsOpen(!isOpen);
  };

  // ─── Dropdown content (shared between portal and inline modes) ────────
  const dropdownContent = (
    <div className="max-h-[300px] overflow-y-auto py-1.5">
      {options.map((opt) => (
        <button
          key={opt}
          onClick={(e) => {
            e.stopPropagation();
            onChange(opt);
            setIsOpen(false);
          }}
          className={`
            w-full px-4 py-2 text-left text-[10px] font-bold tabular-nums transition-colors cursor-pointer
            ${value === opt 
              ? 'bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 hover:bg-indigo-500/20' 
              : 'text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-white/5 hover:text-zinc-900 dark:hover:text-zinc-100'
            }
          `}
        >
          {opt}
        </button>
      ))}
    </div>
  );

  return (
    <div ref={containerRef} className={`relative flex items-center ${bare
      ? "gap-0.5 px-1"
      : dense
        ? "bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-md px-1.5 py-0.5 gap-1"
        : "bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-lg px-2.5 py-1.5 gap-1.5"
    } transition-all ${bare ? "" : "focus-within:border-indigo-500/50 focus-within:ring-1 focus-within:ring-indigo-500/20"} ${disabled ? 'opacity-50 pointer-events-none' : ''} ${className}`}>
      {label && (
        <span className="text-[9px] font-black text-zinc-400 dark:text-zinc-600 shrink-0 select-none uppercase tracking-tighter">
          {label}
        </span>
      )}
      
      <input
        data-testid={inputTestId}
        type="text"
        value={
          isDraftMode
            ? (isFocused ? draft : String(value ?? ''))
            : stepDisplay !== null
              ? String(stepDisplay)
              : (value ?? '')
        }
        readOnly={readOnly}
        onClick={handleInputClick}
        inputMode={type === 'number' ? 'numeric' : 'text'}
        onFocus={() => {
          if (isDraftMode) { setIsFocused(true); setDraft(String(value ?? '')); }
          onFocusProp?.();
        }}
        onBlur={() => {
          // Backstop BEFORE the mode-specific blur logic: a hold cut short
          // by window blur / focus steal never sees its keyup, so the
          // session settles here (no-op when keyup already ended it).
          finishArrowSession(true);
          if (isCommitMode) {
            setIsFocused(false);
            // Commit on blur: parse and submit the draft value
            const parsed = type === 'number' ? (parseInt(draft.replace(/\D/g, '')) || 0) : draft;
            if (parsed !== value) onCommit!(parsed as T);
            else setDraft(String(value ?? ''));
          } else if (liveDraft) {
            setIsFocused(false);
          }
          onBlurProp?.();
        }}
        onChange={(e) => {
          if (readOnly) return;
          if (isCommitMode) {
            // Commit mode: only update local draft, do NOT call onChange
            setDraft(type === 'number' ? e.target.value.replace(/[^\d]/g, '') : e.target.value);
          } else if (liveDraft) {
            // Live-draft mode: echo into the local draft AND fire onChange —
            // the caller commits on its own schedule (debounced, etc).
            const raw = type === 'number' ? e.target.value.replace(/[^\d]/g, '') : e.target.value;
            setDraft(raw);
            if (type === 'number') {
              onChange((parseInt(raw) || 0) as T);
            } else {
              onChange(raw as T);
            }
          } else {
            if (type === 'number') {
              const val = parseInt(e.target.value.replace(/\D/g, '')) || 0;
              onChange(val as T);
            } else {
              onChange(e.target.value as T);
            }
          }
        }}
        onKeyDown={(e) => {
          if (stepEnabled && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
            // IME composition: the arrows walk the candidate list — hands off.
            if (e.nativeEvent.isComposing) return;
            // Stepping is local-draft only; preventDefault keeps the caret
            // parked while the key auto-repeats.
            e.preventDefault();
            applyArrowStep(e.key === 'ArrowUp' ? 1 : -1, e.shiftKey);
            return;
          }
          if (e.key === 'Escape') {
            setIsOpen(false);
            abortArrowSession();
            if (isDraftMode) {
              // Revert draft to external value on Escape
              setDraft(String(value ?? ''));
              e.currentTarget.blur();
            }
          }
          if (e.key === 'Enter') {
            setIsOpen(false);
            e.currentTarget.blur(); // triggers onBlur → commit
          }
        }}
        onKeyUp={(e) => {
          if (stepEnabled && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
            // Gesture end: settle the session with its single commit.
            finishArrowSession(true);
          }
        }}
        className={`bg-transparent ${label ? 'text-right' : 'text-center pl-1'} text-[10px] w-full outline-none font-bold tabular-nums text-zinc-900 dark:text-zinc-200 placeholder-zinc-400 dark:placeholder-zinc-700 ${readOnly ? 'cursor-pointer' : ''}`}
        style={inputStyle}
        placeholder="-"
      />

      {suffix && (
        <span className="text-[9px] font-bold text-[var(--text-muted)] shrink-0 select-none tabular-nums">
          {suffix}
        </span>
      )}

      {options && options.length > 0 && (
        <button 
          onClick={() => setIsOpen(!isOpen)}
          className="pl-1.5 border-l border-zinc-200 dark:border-zinc-800 text-zinc-400 dark:text-zinc-600 hover:text-indigo-500 transition-colors cursor-pointer"
        >
          <ChevronDown size={12} className={`transition-transform duration-200 ${isOpen ? 'rotate-180' : ''}`} />
        </button>
      )}

      {isOpen && options && options.length > 0 && (
        byPortal ? (
          <EditorPortal>
            <div 
              ref={dropdownRef}
              data-drawer-bar="portal"
              style={{
                position: 'fixed',
                top: coords.top + 6,
                left: coords.left,
                width: coords.width,
                zIndex: 1100
              }}
              className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-xl shadow-2xl overflow-hidden animate-in fade-in slide-in-from-top-1 duration-200 ring-1 ring-black/5 pointer-events-auto"
            >
              {dropdownContent}
            </div>
          </EditorPortal>
        ) : (
          <div 
            className="absolute top-full left-0 right-0 mt-1.5 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-xl shadow-2xl overflow-hidden animate-in fade-in slide-in-from-top-1 duration-200 ring-1 ring-black/5 z-50"
          >
            {dropdownContent}
          </div>
        )
      )}
    </div>
  );
}
