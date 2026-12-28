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
import { Bot, Circle, Contrast, Droplet, EyeOff, Film, Grid3x3, Haze, Moon, SlidersHorizontal, Sparkle, Sparkles, Stamp, Sun, Wind } from 'lucide-react';
import type { FilterCategory } from './core/types';
// Self namespace import: lets resolveNamedIcon match configured icon names
// against this module's own export names by signature (standard ESM — a
// module may import itself; bundlers resolve it as the same module).
import * as gpexExports from './icons';

// ─── Icons ─────────────────────────────────────────────────────────────────────

/**
 * AITextIcon: bold "AI" text glyph, optically centered — the drawer group's
 * identity (a generic AI grouping, not any single tool). Text-based like the
 * AIToolsIcon / AIBridgeIcon precedents; inherits color via currentColor so
 * the bar's hover/active states tint it naturally. Declared in configuration
 * by the name 'ai_text'.
 */
export function AITextIcon({ size = 18, className }: { size?: number; className?: string } = {}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <text
        x="12"
        y="18.5"
        textAnchor="middle"
        fontSize="18"
        fontWeight="900"
        fill="currentColor"
        fontFamily="system-ui, -apple-system, sans-serif"
        letterSpacing="-1"
      >
        AI
      </text>
    </svg>
  );
}

/**
 * Custom SVG: Merge Down Icon
 * Representation: two horizontal lines at the top and bottom, with a merge-down arrow in the middle
 */
export function MergeDownIcon({ size = 12 }: { size?: number }) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="lucide-icon"
    >
      {/* Top layer */}
      <path d="M2 3h12" />

      {/* Down arrow - leaving a 2.5px symmetrical gap with upper and lower layers */}
      <path d="M8 5.5v3.5" />
      <path d="M5.5 9L8 11.5l2.5-2.5" />

      {/* Bottom layer */}
      <path d="M2 14h12" />
    </svg>
  );
}

/**
 * Custom SVG: Merge Visible Icon
 * Representation: 4 short lines arranged in descending order on the left, sorting down arrow on the right
 */
export function MergeVisibleIcon({ size = 12 }: { size?: number }) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="lucide-icon"
    >
      {/* Left side: 4 short lines arranged in descending order (perfectly dividing the space from Y=3 to Y=13) */}
      <path d="M2 3h6.5" />
      <path d="M2 6.3h5.5" />
      <path d="M2 9.7h4.5" />
      <path d="M2 13h5" />

      {/* Right side: elegant sorting down arrow */}
      <path d="M12 3v10" />
      <path d="M9.5 10.5L12 13l2.5-2.5" />
    </svg>
  );
}

/**
 * InvertIcon: Square with a single diagonal from bottom-left to top-right.
 * Left half (below the diagonal) is filled black/currentColor.
 * Represents "invert selection" — two contrasting halves.
 * Based on lucide Square (24×24, rect 3,3 18×18 rx=2).
 */
export function InvertIcon({ size = 12, className }: { size?: number; className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`lucide-icon ${className || ''}`}
    >
      {/* Left half filled: triangle from bottom-left corner up the diagonal, clipped to rect */}
      <defs>
        <clipPath id="inv-clip">
          <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
        </clipPath>
      </defs>
      <polygon
        points="3,21 21,3 3,3"
        fill="currentColor"
        stroke="none"
        clipPath="url(#inv-clip)"
      />
      {/* Square outline */}
      <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
      {/* Single diagonal: bottom-left to top-right */}
      <line x1="3" y1="21" x2="21" y2="3" />
    </svg>
  );
}

/**
 * AlphaIcon: Dashed single-stroke head+shoulders silhouette (no outer frame).
 * Represents "select from alpha" — the dashed outline evokes a
 * marching-ants selection around a person cutout.
 * One continuous path (one stroke) to visually read as a single contour.
 */
export function AlphaIcon({ size = 12, className }: { size?: number; className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeDasharray="2.5 2"
      className={`lucide-icon ${className || ''}`}
    >
      {/*
       * Single continuous path: start at left shoulder base → curve up to
       * left neck → head oval (top) → right neck → curve down to right
       * shoulder base. One stroke, no breaks.
       */}
      <path d="M3 21c0-4 2.5-7 5-8.5C6.5 11 5.5 9 5.5 7c0-3.6 2.9-5.5 6.5-5.5s6.5 1.9 6.5 5.5c0 2-1 4-2.5 5.5 2.5 1.5 5 4.5 5 8.5H3Z" />
    </svg>
  );
}

/**
 * ClipMaskIcon: clipping-base badge — a black up-arrow sticker on a yellow
 * rounded square. Shown on a layer's thumbnail slot while the layers directly
 * above it are clipped to it; the arrow points up at the clipped members.
 * Deliberately theme-independent (fixed yellow/black) so it reads as a
 * physical marker in both light and dark mode.
 */
export function ClipMaskIcon({ size = 24, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <rect x="0" y="0" width="24" height="24" rx="6" fill="#FACC15" />
      <path
        d="M12 18.5V6.5M12 6.5L7.5 11M12 6.5L16.5 11"
        stroke="#000000"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * PremiumCloud: Cyber Neon Cloud Icon
 * Used as trigger button for CloudMenu plugin
 */
export function PremiumCloudIcon({ className }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      className={className}
      fill="url(#cloud-gradient)"
      stroke="none"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <defs>
        <linearGradient id="cloud-gradient" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#00F2FE" />
          <stop offset="100%" stopColor="#4FACFE" />
        </linearGradient>
      </defs>
      <path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z" />
    </svg>
  );
}

/**
 * PipetteAllIcon: Eyedropper with stacked layers badge (Sample All Layers).
 * Combines the primary Pipette with a stacked layers indicator in the corner.
 */
export function PipetteAllIcon({ size = 13, className }: { size?: number; className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`lucide-icon ${className || ''}`}
    >
      {/* Pipette body */}
      <path d="m2 22 1-1h3l9-9" />
      <path d="M3 21v-3l9-9" />
      <path d="m15 6 3.4-3.4a2.1 2.1 0 1 1 3 3L18 9l.4.4a2.1 2.1 0 1 1-3 3l-3.8-3.8a2.1 2.1 0 1 1 3-3l.4.4Z" />
      {/* Stacked layers indicator (All Layers) */}
      <polygon points="18.5 13 22.5 15 18.5 17 14.5 15" strokeWidth="1.75" />
      <polyline points="14.5 18.5 18.5 20.5 22.5 18.5" strokeWidth="1.75" />
    </svg>
  );
}

/**
 * PipetteLayerIcon: Eyedropper with single layer badge (Sample Current Layer).
 * Combines the primary Pipette with a single layer plane in the corner.
 */
export function PipetteLayerIcon({ size = 13, className }: { size?: number; className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`lucide-icon ${className || ''}`}
    >
      {/* Pipette body */}
      <path d="m2 22 1-1h3l9-9" />
      <path d="M3 21v-3l9-9" />
      <path d="m15 6 3.4-3.4a2.1 2.1 0 1 1 3 3L18 9l.4.4a2.1 2.1 0 1 1-3 3l-3.8-3.8a2.1 2.1 0 1 1 3-3l.4.4Z" />
      {/* Single layer indicator (Current Layer) */}
      <polygon points="18.5 15.5 22.5 17.5 18.5 19.5 14.5 17.5" strokeWidth="1.75" />
    </svg>
  );
}

// ─── Cursors ───────────────────────────────────────────────────────────────────
// Crosshair-body cursors share one grammar: crosshair (center) + tool badge
// (bottom-right). 24×24 SVG (MARKER 26×26), hotspot at crosshair center (8,8),
// fallback: crosshair. Double-stroke (white thick + black thin) ensures
// visibility on all backgrounds.

/**
 * CLIP_RECT_CURSOR: Crosshair + small square badge
 * Hotspot: (8, 8)
 */
export const CLIP_RECT_CURSOR = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='24' height='24' fill='none'%3E%3Cpath d='M8 1v5M8 10v5M1 8h5M10 8h5' stroke='white' stroke-width='2' stroke-linecap='round'/%3E%3Cpath d='M8 1v5M8 10v5M1 8h5M10 8h5' stroke='black' stroke-width='1' stroke-linecap='round'/%3E%3Crect x='15' y='15' width='7' height='7' rx='1' stroke='white' stroke-width='2.5' fill='none'/%3E%3Crect x='15' y='15' width='7' height='7' rx='1' stroke='black' stroke-width='1' fill='none'/%3E%3C/svg%3E") 8 8, crosshair`;

/**
 * CLIP_ELLIPSE_AA_CURSOR: Crosshair + small circle badge (AA on)
 * Hotspot: (8, 8)
 */
export const CLIP_ELLIPSE_AA_CURSOR = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='24' height='24' fill='none'%3E%3Cpath d='M8 1v5M8 10v5M1 8h5M10 8h5' stroke='white' stroke-width='2' stroke-linecap='round'/%3E%3Cpath d='M8 1v5M8 10v5M1 8h5M10 8h5' stroke='black' stroke-width='1' stroke-linecap='round'/%3E%3Ccircle cx='18.5' cy='18.5' r='3.5' stroke='white' stroke-width='2.5' fill='none'/%3E%3Ccircle cx='18.5' cy='18.5' r='3.5' stroke='black' stroke-width='1' fill='none'/%3E%3C/svg%3E") 8 8, crosshair`;

/**
 * CLIP_ELLIPSE_AA_OFF_CURSOR: Crosshair + dashed circle badge (AA off)
 * Hotspot: (8, 8)
 */
export const CLIP_ELLIPSE_AA_OFF_CURSOR = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='24' height='24' fill='none'%3E%3Cpath d='M8 1v5M8 10v5M1 8h5M10 8h5' stroke='white' stroke-width='2' stroke-linecap='round'/%3E%3Cpath d='M8 1v5M8 10v5M1 8h5M10 8h5' stroke='black' stroke-width='1' stroke-linecap='round'/%3E%3Ccircle cx='18.5' cy='18.5' r='3.5' stroke='white' stroke-width='2.5' stroke-dasharray='3 2' fill='none'/%3E%3Ccircle cx='18.5' cy='18.5' r='3.5' stroke='black' stroke-width='1' stroke-dasharray='3 2' fill='none'/%3E%3C/svg%3E") 8 8, crosshair`;

/**
 * CLIP_LASSO_CURSOR: Crosshair + freehand curve badge
 * Hotspot: (8, 8)
 */
export const CLIP_LASSO_CURSOR = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='24' height='24' fill='none'%3E%3Cpath d='M8 1v5M8 10v5M1 8h5M10 8h5' stroke='white' stroke-width='2' stroke-linecap='round'/%3E%3Cpath d='M8 1v5M8 10v5M1 8h5M10 8h5' stroke='black' stroke-width='1' stroke-linecap='round'/%3E%3Cpath d='M15 20c1-3 3-5 5-5s3 2 3 3.5c0 2-2 3-4 2.5' stroke='white' stroke-width='2.5' stroke-linecap='round' fill='none'/%3E%3Cpath d='M15 20c1-3 3-5 5-5s3 2 3 3.5c0 2-2 3-4 2.5' stroke='black' stroke-width='1' stroke-linecap='round' fill='none'/%3E%3C/svg%3E") 8 8, crosshair`;

/**
 * CLIP_WAND_CURSOR: Crosshair + magic wand badge (angled stick + sparkle)
 * Hotspot: (8, 8)
 */
export const CLIP_WAND_CURSOR = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='24' height='24' fill='none'%3E%3Cpath d='M8 1v5M8 10v5M1 8h5M10 8h5' stroke='white' stroke-width='2' stroke-linecap='round'/%3E%3Cpath d='M8 1v5M8 10v5M1 8h5M10 8h5' stroke='black' stroke-width='1' stroke-linecap='round'/%3E%3Cpath d='M15 22l6-6' stroke='white' stroke-width='2.5' stroke-linecap='round'/%3E%3Cpath d='M15 22l6-6' stroke='black' stroke-width='1' stroke-linecap='round'/%3E%3Cpath d='M19 14v-1M20 15h1M17 15h-1M19 17v1' stroke='white' stroke-width='2' stroke-linecap='round'/%3E%3Cpath d='M19 14v-1M20 15h1M17 15h-1M19 17v1' stroke='black' stroke-width='0.8' stroke-linecap='round'/%3E%3C/svg%3E") 8 8, crosshair`;

/**
 * CLIP_SAM_CURSOR: Crosshair + AI brain/network badge (small neural-net icon)
 * Hotspot: (8, 8)
 */
export const CLIP_SAM_CURSOR = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='24' height='24' fill='none'%3E%3Cpath d='M8 1v5M8 10v5M1 8h5M10 8h5' stroke='white' stroke-width='2' stroke-linecap='round'/%3E%3Cpath d='M8 1v5M8 10v5M1 8h5M10 8h5' stroke='black' stroke-width='1' stroke-linecap='round'/%3E%3Ccircle cx='18' cy='15' r='1.5' stroke='white' stroke-width='2'/%3E%3Ccircle cx='18' cy='15' r='1.5' stroke='black' stroke-width='0.8'/%3E%3Ccircle cx='15' cy='19' r='1.5' stroke='white' stroke-width='2'/%3E%3Ccircle cx='15' cy='19' r='1.5' stroke='black' stroke-width='0.8'/%3E%3Ccircle cx='21' cy='19' r='1.5' stroke='white' stroke-width='2'/%3E%3Ccircle cx='21' cy='19' r='1.5' stroke='black' stroke-width='0.8'/%3E%3Cpath d='M18 16.5v1M16.2 18.3l-0.5 0.4M19.8 18.3l0.5 0.4' stroke='white' stroke-width='2' stroke-linecap='round'/%3E%3Cpath d='M18 16.5v1M16.2 18.3l-0.5 0.4M19.8 18.3l0.5 0.4' stroke='black' stroke-width='0.8' stroke-linecap='round'/%3E%3C/svg%3E") 8 8, crosshair`;

/**
 * CLIP_PEEL_CUT_CURSOR / CLIP_PEEL_COPY_CURSOR: peel intent cursors — the
 * selection crosshair body with a bottom-right intent badge, announcing the
 * press BEFORE it lands: Cmd over a peellable target = scissors (cut peel,
 * host loses the pixels); Cmd+Alt = two offset squares, the standard
 * duplicate glyph (copy peel, host keeps its pixels). Declared by the
 * ClipOverlay hover pass; resolveCursor lets this specific hover refinement
 * win over the generic spring 'move'. Deliberately NOT in the cursor
 * service's GLOBAL_CURSORS family — viewport-level intents must never leak
 * into element-level consumers.
 */
export const CLIP_PEEL_CUT_CURSOR = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='24' height='24' fill='none'%3E%3Cpath d='M8 1v5M8 10v5M1 8h5M10 8h5' stroke='white' stroke-width='2' stroke-linecap='round'/%3E%3Cpath d='M8 1v5M8 10v5M1 8h5M10 8h5' stroke='black' stroke-width='1' stroke-linecap='round'/%3E%3Cpath d='M15.5 14.5L21 20M21 14.5L15.5 20' stroke='white' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round' fill='none'/%3E%3Cpath d='M15.5 14.5L21 20M21 14.5L15.5 20' stroke='black' stroke-width='1' stroke-linecap='round' stroke-linejoin='round' fill='none'/%3E%3Ccircle cx='15' cy='21.8' r='1.4' stroke='white' stroke-width='2' fill='none'/%3E%3Ccircle cx='15' cy='21.8' r='1.4' stroke='black' stroke-width='0.8' fill='none'/%3E%3Ccircle cx='21.5' cy='21.8' r='1.4' stroke='white' stroke-width='2' fill='none'/%3E%3Ccircle cx='21.5' cy='21.8' r='1.4' stroke='black' stroke-width='0.8' fill='none'/%3E%3C/svg%3E") 8 8, crosshair`;

export const CLIP_PEEL_COPY_CURSOR = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='24' height='24' fill='none'%3E%3Cpath d='M8 1v5M8 10v5M1 8h5M10 8h5' stroke='white' stroke-width='2' stroke-linecap='round'/%3E%3Cpath d='M8 1v5M8 10v5M1 8h5M10 8h5' stroke='black' stroke-width='1' stroke-linecap='round'/%3E%3Crect x='14.5' y='14.5' width='5' height='5' stroke='white' stroke-width='2.5' stroke-linejoin='round' fill='none'/%3E%3Crect x='14.5' y='14.5' width='5' height='5' stroke='black' stroke-width='1' stroke-linejoin='round' fill='none'/%3E%3Crect x='17.5' y='17.5' width='5' height='5' stroke='white' stroke-width='2.5' stroke-linejoin='round' fill='none'/%3E%3Crect x='17.5' y='17.5' width='5' height='5' stroke='black' stroke-width='1' stroke-linejoin='round' fill='none'/%3E%3C/svg%3E") 8 8, crosshair`;

/**
 * ROTATE_CURSOR: Custom cursor for the rotation handle (↻ circular arrow).
 *
 * CSS has no built-in rotation cursor, so we use an inline SVG data URI.
 * 24×24 canvas with a ~240° arc + filled triangle arrowhead. Dual-layer
 * rendering: white outline (5px / fill) underneath + black detail (2.5px / fill)
 * on top — visible on any background (same approach as TEXT_CURSOR).
 * Hotspot at (12,12) = centre of the arc.
 *
 * Used as both the CSS hover cursor on the rotate handle dot AND the fast-track
 * cursor override during the rotation drag.
 */
export const ROTATE_CURSOR = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='26' height='26' viewBox='0 0 26 26' fill='none'%3E%3Cpath d='M16.9 9.2A5.6 5.6 0 1 0 18.6 13' stroke='white' stroke-width='4.5' stroke-linecap='round'/%3E%3Cpath d='M16 5.8L19 9.3L14.4 10.1Z' fill='white' stroke='white' stroke-width='2' stroke-linejoin='round'/%3E%3Cpath d='M16.9 9.2A5.6 5.6 0 1 0 18.6 13' stroke='%23222' stroke-width='2.2' stroke-linecap='round'/%3E%3Cpath d='M16 5.8L19 9.3L14.4 10.1Z' fill='%23222'/%3E%3C/svg%3E") 13 13, pointer`;

/**
 * MARKER_CURSOR: Crosshair + hollow five-pointed star badge (marker tool).
 * Hotspot: (8, 8)
 */
export const MARKER_CURSOR = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='26' height='26' fill='none'%3E%3Cpath d='M8 1v5M8 10v5M1 8h5M10 8h5' stroke='white' stroke-width='2' stroke-linecap='round'/%3E%3Cpath d='M8 1v5M8 10v5M1 8h5M10 8h5' stroke='black' stroke-width='1' stroke-linecap='round'/%3E%3Cpath d='M19 10.5L20.6 14.3L24.7 14.7L21.6 17.3L22.5 21.4L19 19.2L15.5 21.4L16.4 17.3L13.3 14.7L17.4 14.3Z' stroke='white' stroke-width='2.5' stroke-linejoin='round' fill='none'/%3E%3Cpath d='M19 10.5L20.6 14.3L24.7 14.7L21.6 17.3L22.5 21.4L19 19.2L15.5 21.4L16.4 17.3L13.3 14.7L17.4 14.3Z' stroke='black' stroke-width='1' stroke-linejoin='round' fill='none'/%3E%3C/svg%3E") 8 8, crosshair`;

/**
 * TEXT_CURSOR: Custom cursor for text tools (creation + pre-edit state)
 * Appearance: the shared tool crosshair (center) + T glyph badge in the
 * bottom-right — the same body/badge grammar as the tool cursors.
 * Hotspot: (8, 8) - the crosshair center
 */
export const TEXT_CURSOR = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='24' height='24' fill='none'%3E%3Cpath d='M8 1v5M8 10v5M1 8h5M10 8h5' stroke='white' stroke-width='2' stroke-linecap='round'/%3E%3Cpath d='M8 1v5M8 10v5M1 8h5M10 8h5' stroke='black' stroke-width='1' stroke-linecap='round'/%3E%3Cpath d='M14 13 L22 13 M18 13 L18 23' stroke='white' stroke-width='2.5' stroke-linecap='round'/%3E%3Cpath d='M14 13 L22 13 M18 13 L18 23' stroke='black' stroke-width='1' stroke-linecap='round'/%3E%3C/svg%3E") 8 8, crosshair`;

/**
 * PEN_CURSOR: Crosshair + nib badge (pen tool; also the
 * pen tool's "hover the first anchor = close path" hint when paired with the
 * circle the overlay draws).
 * Hotspot: (8, 8)
 */
export const PEN_CURSOR = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='24' height='24' fill='none'%3E%3Cpath d='M8 1v5M8 10v5M1 8h5M10 8h5' stroke='white' stroke-width='2' stroke-linecap='round'/%3E%3Cpath d='M8 1v5M8 10v5M1 8h5M10 8h5' stroke='black' stroke-width='1' stroke-linecap='round'/%3E%3Cpath d='M14 21l2.5-7.5L21 9l1.5 1.5-4.5 4.5L14 21z' stroke='white' stroke-width='2.5' stroke-linejoin='round' fill='none'/%3E%3Cpath d='M14 21l2.5-7.5L21 9l1.5 1.5-4.5 4.5L14 21z' stroke='black' stroke-width='1' stroke-linejoin='round' fill='none'/%3E%3C/svg%3E") 8 8, crosshair`;

// ─── Generated resize cursors ────────────────────────────────────────────────
// The OS ships only 4 resize glyph orientations (0°/45°/90°/135°), so a
// rotated transform handle can mismatch its cursor by up to 22.5°. These
// generated cursors close that gap: a browser-style double-headed solid
// arrow drawn along the handle's ACTUAL screen direction, quantized to 9°
// steps (max error 4.5°), cached per step. Glyph grammar: white fill +
// white outline underlay beneath a black fill core (same visibility trick
// as ROTATE_CURSOR). Consumers feed the pose-resolved SCREEN angle (local
// handle direction composed with the entity's live orientation) — pure
// data-URI text, no external assets.

/** Angular quantization step (degrees) of the generated cursor glyphs. */
const RESIZE_CURSOR_STEP_DEG = 6;

/** Cache of the 30 distinct (bidirectional → mod 180°) generated cursors. */
const RESIZE_CURSOR_CACHE = new Map<number, string>();

/**
 * Build (and cache) the resize cursor whose arrow points along
 * `screenAngleDeg` (screen convention: 0° = +x east, clockwise, +y down).
 * Quantized to RESIZE_CURSOR_STEP_DEG and folded into [0, 180) because the
 * double-headed arrow is direction-symmetric.
 */
export function AngleAwareResizeCursor(angleDeg: number): string {
  const step = Math.round(angleDeg / RESIZE_CURSOR_STEP_DEG) * RESIZE_CURSOR_STEP_DEG;
  const key = ((step % 180) + 180) % 180;
  const cached = RESIZE_CURSOR_CACHE.get(key);
  if (cached) return cached;
  // Browser ew-resize-style glyph (slim solid heads + thin connecting
  // bar), drawn along +x on the 26×26 canvas then rotated about the
  // centre; hotspot sits on the bar centre (13,13). White fill/outline
  // underlay first, black fill on top.
  const glyph = 'M4 13L9 8V11.5H17V8L22 13L17 18V14.5H9V18Z';
  const svg =
    `<svg xmlns='http://www.w3.org/2000/svg' width='26' height='26' fill='none'>` +
    `<g transform='rotate(${key} 13 13)'>` +
    `<path d='${glyph}' fill='white' stroke='white' stroke-width='1.5' stroke-linejoin='round'/>` +
    `<path d='${glyph}' fill='#222'/>` +
    `</g></svg>`;
  const cursor = `url("data:image/svg+xml,${encodeURIComponent(svg)}") 13 13, default`;
  RESIZE_CURSOR_CACHE.set(key, cursor);
  return cursor;
}

// ─── Shared Craft & Retouch Tool Icons ────────────────────────────────────────

/**
 * PaintbrushIcon: the lucide Paintbrush glyph — the brush tool's identity.
 * Single source of the glyph rendered by the brush cursor's identity badge.
 */
export function PaintbrushIcon({ size = 20, className }: { size?: number; className?: string } = {}) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" className={className} aria-hidden="true">
      <g stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" fill="none">
        <path d="M18.37 2.63 14 7l-1.59-1.59a2 2 0 0 0-2.82 0L8 7l9 9 1.59-1.59a2 2 0 0 0 0-2.82L17 10l4.37-4.37a2.12 2.12 0 1 0-3-3Z" />
        <path d="M9 8c-2 3-4 3.5-7 4l8 10c2-1 6-5 6-7" />
        <path d="M14.5 17.5 4.5 15" />
      </g>
    </svg>
  );
}

/**
 * EraserIcon: the lucide Eraser glyph — the eraser tool's identity.
 */
export function EraserIcon({ size = 20, className }: { size?: number; className?: string } = {}) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" className={className} aria-hidden="true">
      <g stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" fill="none">
        <path d="m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21" />
        <path d="M22 21H7" />
      </g>
    </svg>
  );
}

/**
 * MosaicIcon: Custom icon — 2x2 grid with diagonal cells filled.
 *
 * Matches lucide icon style (24x24 viewBox, currentColor stroke/fill,
 * rounded corners, 2px stroke width).
 */
export function MosaicIcon({ size = 20, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <rect x="3" y="3" width="9" height="9" rx="1" fill="currentColor" />
      <rect x="12" y="12" width="9" height="9" rx="1" fill="currentColor" />
      <rect
        x="3"
        y="3"
        width="18"
        height="18"
        rx="2"
        stroke="currentColor"
        strokeWidth="2"
        fill="none"
      />
      <line x1="12" y1="3" x2="12" y2="21" stroke="currentColor" strokeWidth="2" />
      <line x1="3" y1="12" x2="21" y2="12" stroke="currentColor" strokeWidth="2" />
    </svg>
  );
}

/** HealIcon: spot-heal — a rounded patch (band-aid) with suture dots. */
export function HealIcon({ size = 20, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <g transform="rotate(45 12 12)">
        <rect x="3" y="8" width="18" height="8" rx="4" stroke="currentColor" strokeWidth="2" />
        <line x1="12" y1="8" x2="12" y2="16" stroke="currentColor" strokeWidth="2" strokeDasharray="1.5 2" />
        <circle cx="7.5" cy="12" r="0.8" fill="currentColor" />
        <circle cx="16.5" cy="12" r="0.8" fill="currentColor" />
      </g>
    </svg>
  );
}

/** DoubleSquareIcon: a solid square doubled by a dashed twin — the blur glyph. */
export function DoubleSquareIcon({ size = 20, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <rect x="9" y="9" width="12" height="12" rx="2" stroke="currentColor" strokeWidth="2" />
      <rect x="3" y="3" width="9" height="9" rx="2" stroke="currentColor" strokeWidth="2" strokeDasharray="3 2.5" />
    </svg>
  );
}

/** BlurIcon: blur — a circle dissolving into scattered dots (soft focus). */
export function BlurIcon({ size = 20, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <circle cx="10" cy="12" r="6" stroke="currentColor" strokeWidth="2" strokeDasharray="2 2.5" />
      <circle cx="18" cy="6" r="1.2" fill="currentColor" />
      <circle cx="20" cy="12" r="1" fill="currentColor" opacity="0.7" />
      <circle cx="18.5" cy="17.5" r="0.8" fill="currentColor" opacity="0.45" />
    </svg>
  );
}

/** SharpenIcon: sharpen — the lucide Sparkle glyph (crisp highlight). */
export function SharpenIcon({ size = 20, className }: { size?: number; className?: string }) {
  return <Sparkle size={size} className={className} aria-hidden="true" />;
}

/** StampIcon: clone stamp — the lucide Stamp glyph (rubber stamp). */
export function StampIcon({ size = 20, className }: { size?: number; className?: string }) {
  return <Stamp size={size} className={className} aria-hidden="true" />;
}

/** DodgeIcon: dodge — the lucide Sun glyph (localized brightening). */
export function DodgeIcon({ size = 20, className }: { size?: number; className?: string }) {
  return <Sun size={size} className={className} aria-hidden="true" />;
}

/** BurnIcon: burn — the lucide Moon glyph (localized darkening). */
export function BurnIcon({ size = 20, className }: { size?: number; className?: string }) {
  return <Moon size={size} className={className} aria-hidden="true" />;
}

/** SpongeIcon: sponge — the lucide Droplet glyph (localized saturation). */
export function SpongeIcon({ size = 20, className }: { size?: number; className?: string }) {
  return <Droplet size={size} className={className} aria-hidden="true" />;
}

/** RedEyeIcon: red-eye removal — the lucide EyeOff glyph. */
export function RedEyeIcon({ size = 20, className }: { size?: number; className?: string }) {
  return <EyeOff size={size} className={className} aria-hidden="true" />;
}

/** Map of every retouch mode to its glyph, shared by the panel switch, cursor badge, layer item, and dynamic toolbar trigger. */
export const RETOUCH_MODE_ICONS = {
  mosaic: MosaicIcon,
  heal: HealIcon,
  blur: DoubleSquareIcon,
  sharpen: SharpenIcon,
  clone: StampIcon,
  dodge: DodgeIcon,
  burn: BurnIcon,
  sponge: SpongeIcon,
  redEye: RedEyeIcon,
} as const;

/** Map of every pixel filter category to its glyph, shared by the layers
 * drawer's filter member rows. Reuses the retouch mode glyphs for the
 * dual-surface categories (blur / sharpen / mosaic / dodge / burn / sponge /
 * red eye) and dedicated lucide glyphs for the whole-image-only ones. Adding
 * a filter category without a glyph entry is a compile error. */
export const FILTER_CATEGORY_ICONS: Record<
  FilterCategory,
  React.ComponentType<{ size?: number; className?: string }>
> = {
  blur: DoubleSquareIcon,
  sharpen: SharpenIcon,
  mosaic: MosaicIcon,
  noise: Sparkles,
  filmGrain: Film,
  vignette: Circle,
  motionBlur: Wind,
  clarity: Contrast,
  texture: Grid3x3,
  dehaze: Haze,
  dodge: DodgeIcon,
  burn: BurnIcon,
  sponge: SpongeIcon,
  redEye: RedEyeIcon,
};


// ─── Named Icon Resolution ─────────────────────────────────────────────────────

/**
 * Curated lucide glyph names available to name-based icon resolution (drawer
 * group declarations today). Deliberately a static map over named imports —
 * NOT the full `icons` index from lucide-react, which would defeat
 * tree-shaking and pull every glyph (~1500 icons) into the client bundle.
 * To support a new name: import the component above and add one entry here.
 */
const LUCIDE_BY_NAME: Record<string, React.ComponentType<{ size?: number; className?: string }>> = {
  Bot,
  SlidersHorizontal,
  Sparkles,
  Circle,
  Contrast,
  Grid3x3,
  Haze,
  Moon,
  Stamp,
  Sun,
  Wind,
};

/**
 * Resolve an icon declared by NAME in plain configuration (e.g. the drawer
 * group preset's `icon` field — config stays a string, never a React node):
 *
 * 1. Project-owned glyphs first — matches this module's exported components.
 *    Matching is case-insensitive, ignores `_`/`-` separators, and treats a
 *    trailing `Icon` on the export as optional: 'ai_text' resolves
 *    AITextIcon, 'Paintbrush' resolves PaintbrushIcon.
 * 2. Lucide glyph by exact curated name (LUCIDE_BY_NAME).
 * 3. No match — returns null; callers fall back to their text rendering.
 *
 * Only function values from the module namespace are treated as components,
 * so the module's non-component exports (cursor data URLs, helpers) can
 * never be rendered by accident.
 */
export function resolveNamedIcon(
  name: string | undefined,
  size: number,
  className?: string,
): React.ReactNode {
  if (!name) return null;
  const GpexIcon = gpexIconComponent(name);
  if (GpexIcon) return <GpexIcon size={size} className={className} />;
  const LucideIcon = LUCIDE_BY_NAME[name];
  if (LucideIcon) return <LucideIcon size={size} className={className} />;
  return null;
}

/** Signature-match normalization: case-insensitive, separator-blind. */
function normalizeIconKey(key: string): string {
  return key.toLowerCase().replace(/[_\-\s]/g, '');
}

function gpexIconComponent(
  name: string,
): React.ComponentType<{ size?: number; className?: string }> | null {
  const wanted = normalizeIconKey(name);
  for (const exportName of Object.keys(gpexExports)) {
    const value = (gpexExports as Record<string, unknown>)[exportName];
    if (typeof value !== 'function') continue;
    const keys = [exportName, exportName.replace(/Icon$/, '')];
    if (keys.some((k) => normalizeIconKey(k) === wanted)) {
      return value as React.ComponentType<{ size?: number; className?: string }>;
    }
  }
  return null;
}
