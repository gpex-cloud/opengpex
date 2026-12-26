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

import React from 'react';
import Tooltip, { TooltipPosition, TooltipAlign } from './Tooltip';

interface ActionButtonProps {
  onClick: (e: React.MouseEvent) => void;
  disabled?: boolean;
  loading?: boolean;
  icon?: React.ReactNode;
  label?: string;
  tooltip?: string;
  tooltipPosition?: TooltipPosition;
  tooltipAlign?: TooltipAlign;
  size?: 'sm' | 'md';
  variant?: 'solid' | 'glass';
  /**
   * Skip every decorative layer (ring/glow/gradient overlays, per-property
   * transitions) and render a single flat button. Intended for dense lists
   * where many instances mount at once — the layered chrome measurably drops
   * the frame rate at ~40 instances in a virtualized 190-row panel. The
   * caller's `className` lands directly on the button element (not on a
   * wrapper), so sizing classes behave like a plain <button>.
   */
  plain?: boolean;
  className?: string; // Additional classes for the outer wrapper
  /**
   * Glass variant only: replaces the icon tint classes (base + hover). The
   * icon lives in an inner div whose own color utilities would otherwise
   * always beat any `text-*` the caller puts on `className`, so a caller
   * that needs a specific icon tone (state-colored row buttons) swaps the
   * whole tint string here instead. Omitted = the stock zinc→indigo tint.
   */
  iconClassName?: string;
}

export default function ActionButton({
  onClick,
  disabled,
  loading,
  icon,
  label,
  tooltip,
  tooltipPosition = 'top',
  tooltipAlign = 'center',
  size = 'md',
  variant = 'solid',
  plain = false,
  className = "",
  iconClassName
}: ActionButtonProps) {
  const isGlass = variant === 'glass';

  if (plain) {
    const plainButton = (
      <button
        onClick={onClick}
        onMouseUp={e => e.currentTarget.blur()}
        onTouchEnd={e => e.currentTarget.blur()}
        disabled={disabled || loading}
        className={`group relative flex items-center justify-center gap-2 rounded-md outline-none cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed ${className}`}
      >
        {loading ? (
          <div className="w-4 h-4 border-2 border-indigo-400 border-t-transparent animate-spin rounded-full"></div>
        ) : (
          // Hover scale via transform: compositor-animated, no style recalc
          // or paint — safe even at hundred-row list scale (unlike the
          // paint-heavy shadow/background chrome this branch skips).
          <div className="flex items-center justify-center transition-transform duration-300 group-hover:scale-110">
            {icon}
          </div>
        )}
        {label && (
          <span className="text-[10px] font-black uppercase tracking-[0.18em] whitespace-nowrap">
            {label}
          </span>
        )}
      </button>
    );
    if (tooltip) {
      return (
        <Tooltip content={tooltip} position={tooltipPosition} align={tooltipAlign}>
          {plainButton}
        </Tooltip>
      );
    }
    return plainButton;
  }


  const buttonContent = (
    <button 
      onClick={onClick} 
      onMouseUp={e => e.currentTarget.blur()}
      onTouchEnd={e => e.currentTarget.blur()}
      disabled={disabled || loading} 
      className={`relative group overflow-hidden rounded-full transition-all cursor-pointer focus:outline-none active:scale-[0.98] disabled:opacity-30 disabled:cursor-not-allowed disabled:grayscale
        ${isGlass ? 'p-0 shadow-none' : 'p-[1px]'}
        ${className}
      `}
    >
      {/* 1. Backdrop / Border Effect */}
      {isGlass ? (
        <div className="absolute inset-0 bg-transparent ring-1 ring-white/10 dark:ring-white/5 group-hover:ring-indigo-500/30 group-hover:bg-indigo-500/10 transition-all duration-300 rounded-full" />
      ) : (
        <div className="absolute inset-0 bg-gradient-to-r from-indigo-600/80 to-violet-600/80 transition-opacity group-hover:opacity-100 opacity-80" />
      )}
      
      {/* 2. Hover Glow (Only for Glass) */}
      {isGlass && (
        <div className="absolute inset-0 opacity-0 group-hover:opacity-100 transition-opacity duration-300 shadow-[0_0_20px_rgba(99,102,241,0.25)] rounded-full pointer-events-none" />
      )}
      
      {/* 3. Inner Content Box */}
      <div className={`relative rounded-full h-full w-full flex items-center justify-center gap-2 transition-all duration-300
        ${isGlass
          // glass/sm icon-only keeps a 4px icon inset so drawer header rows
          // closing on a glass ActionButton share the same optical right edge
          // as rows closing on a SplitButton chevron (3px + 1px border).
          ? (label ? (size === 'sm' ? 'py-1 px-3' : 'py-1.5 px-4') : (size === 'sm' ? 'p-1' : 'p-2.5'))
          : 'bg-white dark:bg-zinc-950 group-hover:bg-zinc-100/10 dark:group-hover:bg-zinc-900/10 ' + (label ? (size === 'sm' ? 'py-1 px-3' : 'py-1.5 px-4') : (size === 'sm' ? 'p-1.5' : 'p-2'))}
      `}>
        {loading ? (
          <div className="w-4 h-4 border-2 border-indigo-400 border-t-transparent animate-spin rounded-full"></div>
        ) : (
          <>
            {icon && (
              <div className={`transition-all duration-300 drop-shadow-sm
                ${isGlass
                  ? `${iconClassName ?? 'text-zinc-500 dark:text-zinc-400 group-hover:text-indigo-600 dark:group-hover:text-indigo-400'} group-hover:scale-110`
                  : 'text-indigo-400 group-hover:text-white'}
              `}>
                {icon}
              </div>
            )}
            {label && (
              <span className={`text-[10px] font-black uppercase tracking-[0.18em] whitespace-nowrap transition-all duration-300
                ${isGlass 
                  ? 'text-zinc-600 dark:text-zinc-400 group-hover:text-zinc-900 dark:group-hover:text-zinc-100' 
                  : 'text-zinc-900 dark:text-zinc-100 group-hover:text-white'}
              `}>
                {label}
              </span>
            )}
          </>
        )}
      </div>
    </button>
  );

  if (tooltip) {
    return (
      <Tooltip
        content={tooltip}
        position={tooltipPosition}
        align={tooltipAlign}
        display="inline-flex"
        containerClassName={className}
      >
        {buttonContent}
      </Tooltip>
    );
  }

  // The glass/solid button has NO size classes of its own (the caller's
  // sizing lands here), so this wrapper is the sizing box. A plain block
  // wrapper makes the inline-block button ride the text baseline, leaving a
  // ~1px asymmetric gap below it — every sized wrapper renders the button
  // visibly low in its row. Flex-centering the wrapper (vertical only;
  // horizontal stays left-aligned) removes the baseline offset.
  return <div className={`flex items-center ${className}`}>{buttonContent}</div>;
}
