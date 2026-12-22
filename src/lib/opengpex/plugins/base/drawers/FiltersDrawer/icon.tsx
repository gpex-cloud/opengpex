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
 * FiltersPrismIcon: the Filters drawer's custom glyph — a triangular prism
 * dispersing one incident beam into a fan of rays, drawn in the lucide
 * idiom the sibling drawer icons share (24×24 viewBox, currentColor, round
 * caps/joins, filled=nothing).
 *
 * Composition (classic optical dispersion, scaled to match lucide optical mass):
 *
 *              ▲
 *    ╲        ╱ ╲────────  ← top ray leaves horizontal
 *     ╲      ╱   ╲───────╲ ← mid ray bends gently downward
 *      ╲────╱     ╲──────╲ ← bottom ray bends steeper, well clear of the edge
 *          ╱_______╲
 *
 *   prism  : apex (10.5, 3), base corners (3, 20) / (18, 20) — 17 units tall
 *            (19 with stroke) to match sibling Craft/lucide glyphs vertically,
 *            shifted left so the full beam + prism + fan centers on x = 12.
 *   beam   : (1.5, 6.5) → (7, 11)   enters from upper-left onto the left face
 *            (exact hit at t = 8/17), ~39° downward.
 *   rays   : spread along the right face at (13.6, 10), (14.5, 12), (15.4, 14)
 *            so they stay sharply separated at 20px and clear of the right edge.
 *
 * Monochrome by design, matching the drawer-bar family: the bar renders
 * every plugin glyph bare over its own text color (hover/active tint via
 * CSS `currentColor`). The prism body uses the family 2px stroke weight;
 * the incident beam is 2.25px so the combined beam reads stronger than
 * the 1.5px dispersed rays it splits into.
 */

/** The prism body: a tall, balanced glass triangle at the family 2px stroke weight. */
function PrismGlyph() {
  return (
    <g stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" fill="none">
      <path d="M10.5 3 L18 20 H3 Z" />
    </g>
  );
}

/** Incident light: one bold beam entering from upper-left into the prism's left face. */
function IncidentBeam() {
  return (
    <g stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" fill="none">
      <path d="M1.5 6.5 L7 11" />
    </g>
  );
}

/** Dispersed light: three evenly separated rays fanning downward out of the right face. */
function DispersedRays() {
  return (
    <g stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" fill="none">
      <path d="M13.6 10 L22.2 10" />
      <path d="M14.5 12 L22.5 13.8" />
      <path d="M15.4 14 L21.8 17.6" />
    </g>
  );
}

export function FiltersPrismIcon({ size = 20, className }: { size?: number; className?: string } = {}) {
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
      <PrismGlyph />
      <IncidentBeam />
      <DispersedRays />
    </svg>
  );
}
