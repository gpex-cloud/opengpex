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

import { useId, type ReactElement } from 'react';

/**
 * icons.tsx — the arm row's two gradient-kind glyphs. Deliberately NOT
 * lucide: no stock glyph reads as "linear/radial falloff".
 *
 *  - linear: a FILLED SQUARE ramping black → white left-to-right — the
 *    literal picture of a horizontal linear falloff (the user's spec). The
 *    literal stops do not follow `currentColor`; a fixed mid-gray frame
 *    delineates the square on both themes (dark swallows the black end,
 *    light washes the white end).
 *  - radial: the SAME square filled with a RADIAL ramp — a white disc at
 *    the centre fading into black at the corners (the picture of a radial
 *    falloff), same gray frame.
 */

export function LinearGradientIcon({ size = 13 }: { size?: number }): ReactElement {
  // Per-instance gradient id: duplicate SVG ids across the six panels' rows
  // would resolve every fill to the first definition — harmless while the
  // definitions are identical, but the hook keeps each square self-contained.
  const id = useId();
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden>
      <defs>
        <linearGradient id={`${id}-ramp`} x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="#000000" />
          <stop offset="1" stopColor="#ffffff" />
        </linearGradient>
      </defs>
      <rect
        x="3"
        y="3"
        width="18"
        height="18"
        rx="3"
        fill={`url(#${id}-ramp)`}
        stroke="#9ca3af"
        strokeWidth={1.5}
      />
    </svg>
  );
}

export function RadialGradientIcon({ size = 13 }: { size?: number }): ReactElement {
  const id = useId();
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden>
      <defs>
        {/* White at the centre, fading to black at the gradient's edge —
            the objectBoundingBox default puts the disc dead-centre. */}
        <radialGradient id={`${id}-disc`} cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" stopColor="#ffffff" />
          <stop offset="1" stopColor="#000000" />
        </radialGradient>
      </defs>
      <rect
        x="3"
        y="3"
        width="18"
        height="18"
        rx="3"
        fill={`url(#${id}-disc)`}
        stroke="#9ca3af"
        strokeWidth={1.5}
      />
    </svg>
  );
}
