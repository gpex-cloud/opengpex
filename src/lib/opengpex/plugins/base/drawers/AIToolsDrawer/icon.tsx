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

import { useId } from "react";

const WRENCH_HANDLE_RECT = { x: -6.8, y: -1.45, width: 8.6, height: 2.9, rx: 1.45 };
const WRENCH_HEAD_PATH =
  "M1.2 -3.1 L5.4 -3.1 A1.1 1.1 0 0 1 6.1 -1.2 L4.1 -1.2 A1.2 1.2 0 0 0 4.1 1.2 L6.1 1.2 A1.1 1.1 0 0 1 5.4 3.1 L1.2 3.1 Z";
const WRENCH_TRANSFORM = "translate(16.2, 17.5) rotate(-42)";

/**
 * AIToolsIcon: Drawer sidebar icon — bold "AI" text layered behind a solid
 * wrench badge with a crisp knockout cutout matching AIBridgeIcon's visual
 * language down to 14px.
 *
 * Visual layout (24x24 viewBox):
 *   +------------------------+
 *   | ███   ██               |
 *   | █  █   █               |  Bold "AI" (16.5px, masked at overlap)
 *   | ████   █     [wrench]  |
 *   | █  █   █    /          |  Solid wrench (lower-right, tilted -42deg)
 *   | █  █  ███  /           |
 *   +------------------------+
 */
export function AIToolsIcon({ size = 24, className }: { size?: number; className?: string } = {}) {
  const rawId = useId();
  const maskId = `ai-tools-wrench-cutout-${rawId.replace(/:/g, "")}`;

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
      <defs>
        {/* Cutout halo around the foreground wrench so it separates cleanly from "AI". */}
        <mask id={maskId}>
          <rect x="0" y="0" width="24" height="24" fill="white" />
          <g
            transform={WRENCH_TRANSFORM}
            fill="black"
            stroke="black"
            strokeWidth="2.4"
            strokeLinejoin="round"
            strokeLinecap="round"
          >
            <rect {...WRENCH_HANDLE_RECT} />
            <path d={WRENCH_HEAD_PATH} />
          </g>
        </mask>
      </defs>

      {/* Bold "AI" anchor, matching AIBridgeIcon scale and masked at the overlap */}
      <text
        x="0.2"
        y="15.5"
        fontSize="16.5"
        fontWeight="900"
        fill="currentColor"
        fontFamily="system-ui, -apple-system, sans-serif"
        letterSpacing="-0.7"
        mask={`url(#${maskId})`}
      >
        AI
      </text>

      {/* Solid foreground wrench badge (lower-right) */}
      <g transform={WRENCH_TRANSFORM} fill="currentColor">
        <rect {...WRENCH_HANDLE_RECT} />
        <path d={WRENCH_HEAD_PATH} />
      </g>
    </svg>
  );
}

/**
 * BgRemoverIcon: Custom "BG" text icon with horizontal strikethrough.
 *
 * Visual:
 *   ┌─────┐
 *   │ B̶G̶  │  ← Large "BG" text + horizontal delete line through center
 *   └─────┘
 *
 * Uses inline SVG for full control over text positioning and line rendering.
 * The horizontal line uses `stroke-linecap: round` for polished endpoints.
 */
export function BgRemoverIcon({ size = 20, className }: { size?: number; className?: string } = {}) {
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
      {/* "BG" text — extra large and bold for maximum readability */}
      <text
        x="12"
        y="18"
        textAnchor="middle"
        fontSize="17"
        fontWeight="900"
        fill="currentColor"
        fontFamily="system-ui, -apple-system, sans-serif"
      >
        BG
      </text>
      {/* Strikethrough line — top-left to bottom-right, extends beyond text */}
      <line
        x1="0"
        y1="5"
        x2="24"
        y2="19"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinecap="round"
        opacity="0.9"
      />
    </svg>
  );
}
