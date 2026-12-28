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

import { useId } from "react";

const CLOUD_PATH =
  "M19.8 21.6H12.2a2.9 2.9 0 0 1-.45-5.76 3.9 3.9 0 0 1 7.4-.95 3.15 3.15 0 0 1 .65 6.71Z";

/**
 * AIBridgeIcon: Modern sidebar icon — bold "AI" text layered behind a hollow
 * cloud badge with a crisp knockout cutout so the overlap reads cleanly on
 * any light, dark, or accent background down to 14px.
 *
 * Visual layout (24x24 viewBox):
 *   +------------------------+
 *   | ███   ██               |
 *   | █  █   █               |  Bold "AI" (16.5px, masked at overlap)
 *   | ████   █    (cloud)    |
 *   | █  █   █   (       )   |  Hollow cloud (lower-right, 2.4px cutout)
 *   | █  █  ███   `-----'    |
 *   +------------------------+
 */
export function AIBridgeIcon({ size = 24, className }: { size?: number; className?: string } = {}) {
  const rawId = useId();
  const maskId = `ai-bridge-cloud-cutout-${rawId.replace(/:/g, "")}`;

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
        {/* Cutout halo around the foreground cloud so it separates cleanly from "AI". */}
        <mask id={maskId}>
          <rect x="0" y="0" width="24" height="24" fill="white" />
          <path
            d={CLOUD_PATH}
            fill="black"
            stroke="black"
            strokeWidth="2.4"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        </mask>
      </defs>

      {/* 1. Larger bold "AI" anchor, masked where the cloud overlaps */}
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

      {/* 2. Hollow foreground cloud badge (bottom-right) */}
      <path
        d={CLOUD_PATH}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    </svg>
  );
}

/**
 * LLMIcon: High-contrast geometric "LLM" badge designed to stay large and
 * legible from 24px rail slots down to 14px group tabs across all platforms.
 */
export function LLMIcon({ size = 24, className }: { size?: number; className?: string } = {}) {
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
      {/* L1 */}
      <path d="M1.5 5.5H3.6V16.4H6V18.5H1.5V5.5Z" fill="currentColor" />
      {/* L2 */}
      <path d="M7.5 5.5H9.6V16.4H12V18.5H7.5V5.5Z" fill="currentColor" />
      {/* M */}
      <path
        d="M13.5 5.5H15.7L18 11.4L20.3 5.5H22.5V18.5H20.4V9.8L18.75 14.1H17.25L15.6 9.8V18.5H13.5V5.5Z"
        fill="currentColor"
      />
    </svg>
  );
}
