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

/**
 * LookLibraryIcon: the Presets drawer's custom glyph — a look card with a
 * four-point style spark, drawn in the lucide idiom the sibling drawer
 * icons share (24×24 viewBox, currentColor, round caps/joins).
 *
 * Composition:
 *   card  : rounded 16×12 frame (5,4)–(21,16), the preset thumbnail card
 *   spark : four-point star centred at (15.5, 10) inside the card — the
 *           "one click styles the photo" mark
 *   tail  : a second card edge peeking below-left (7,19)–(15,19), the
 *           stacked-library cue (a LOOK LIBRARY, not one look)
 *
 * Monochrome by design, matching the drawer-bar family: the bar renders
 * every glyph bare over its own text color. All strokes use the family
 * 2px weight; the spark drops to 1.75px so the small star keeps its
 * silhouette at 18px.
 */

function LookCard() {
  return (
    <g stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" fill="none">
      <rect x="5" y="4" width="16" height="12" rx="2.5" />
      <path d="M7.5 20 H15" />
    </g>
  );
}

function StyleSpark() {
  return (
    <g stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" fill="none">
      <path d="M15.5 6.8 L16.45 9.05 L18.7 10 L16.45 10.95 L15.5 13.2 L14.55 10.95 L12.3 10 L14.55 9.05 Z" />
    </g>
  );
}

export function LookLibraryIcon({ size = 20, className }: { size?: number; className?: string } = {}) {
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
      <LookCard />
      <StyleSpark />
    </svg>
  );
}
