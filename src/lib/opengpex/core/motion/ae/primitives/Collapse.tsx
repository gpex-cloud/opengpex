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

import React, { useEffect, useRef, useState } from 'react';
import { AE_TRANSITIONS, type TransitionSpec } from '../core/transitions';

export interface CollapseProps {
  /** Whether the content is expanded. */
  open: boolean;
  /** Optional timing override (defaults to AE_TRANSITIONS.collapse). */
  transition?: TransitionSpec;
  /** Class applied to the inner content wrapper. */
  className?: string;
  children: React.ReactNode;
}

/**
 * AE.Collapse — lightweight height collapse/expand primitive built on CSS
 * `grid-template-rows: 0fr -> 1fr`. Avoids per-frame JS height measurement
 * and keeps initial mounted state crisp with zero replay animation.
 */
export function Collapse({
  open,
  transition = AE_TRANSITIONS.collapse,
  className = '',
  children,
}: CollapseProps) {
  const [mounted, setMounted] = useState(open);
  const [expanded, setExpanded] = useState(open);
  const [prevOpen, setPrevOpen] = useState(open);
  const unmountTimerRef = useRef<number | null>(null);

  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) {
      setMounted(true);
    }
  }

  useEffect(() => {
    if (unmountTimerRef.current !== null) {
      window.clearTimeout(unmountTimerRef.current);
      unmountTimerRef.current = null;
    }

    if (open) {
      let innerRaf = 0;
      const outerRaf = window.requestAnimationFrame(() => {
        innerRaf = window.requestAnimationFrame(() => {
          setExpanded(true);
        });
      });
      return () => {
        window.cancelAnimationFrame(outerRaf);
        if (innerRaf) window.cancelAnimationFrame(innerRaf);
      };
    }

    const collapseRaf = window.requestAnimationFrame(() => {
      setExpanded(false);
    });
    unmountTimerRef.current = window.setTimeout(() => {
      setMounted(false);
      unmountTimerRef.current = null;
    }, transition.durationMs + 20);

    return () => {
      window.cancelAnimationFrame(collapseRaf);
      if (unmountTimerRef.current !== null) {
        window.clearTimeout(unmountTimerRef.current);
        unmountTimerRef.current = null;
      }
    };
  }, [open, transition.durationMs]);

  if (!mounted) return null;

  const timing = `${transition.durationMs}ms ${transition.easing}`;

  return (
    <div
      style={{
        display: 'grid',
        gridTemplateRows: expanded ? '1fr' : '0fr',
        opacity: expanded ? 1 : 0,
        transition: `grid-template-rows ${timing}, opacity ${timing}`,
      }}
    >
      <div className="min-h-0 overflow-hidden">
        <div className={className}>{children}</div>
      </div>
    </div>
  );
}
