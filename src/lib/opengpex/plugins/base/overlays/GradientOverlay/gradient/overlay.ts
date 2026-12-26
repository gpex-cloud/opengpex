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
 * overlay.ts — the gradient overlay's SVG markup builder and module-level DOM
 * ref seam. The markup builder is pure presentation mapping layer-local
 * gradient parameters through a screen-space projector into one inline SVG
 * fragment; the DOM ref helpers let the ticker loop write that markup per
 * frame without React state or store traffic.
 */

import type { GradientCoverage } from '@opengpex/editor/core/types/models';

// ─── DOM Ref Seam ──────────────────────────────────────────────────────────────

/** The SVG <g> the overlay markup is written into; null while unmounted. */
let overlayGroup: SVGGElement | null = null;

/** Ref callback the overlay component passes to its <g>. */
export function bindGradientOverlay(el: SVGGElement | null): void {
  overlayGroup = el;
}

/** Replace the overlay's contents with one rendered markup fragment. */
export function writeGradientOverlay(markup: string): void {
  if (overlayGroup) overlayGroup.innerHTML = markup;
}

/** Clear the overlay (gesture end / cancel / disarm). */
export function clearGradientOverlay(): void {
  if (overlayGroup) overlayGroup.innerHTML = '';
}

// ─── Pure SVG Markup Builder ───────────────────────────────────────────────────

type Project = (x: number, y: number) => { x: number; y: number };

/** Handle dot radius (screen px) and colours — one visual vocabulary. */
const DOT_R = 4;
const DOT_R_ACTIVE = 6;
const SMALL_DOT_R = 3.5;
const SMALL_DOT_R_ACTIVE = 5.5;
const STROKE = 'rgba(255,255,255,0.9)';
const STROKE_DIM = 'rgba(255,255,255,0.55)';
const ACCENT = '#38bdf8';
const ACTIVE_ACCENT = '#f59e0b';

const dot = (x: number, y: number, active: boolean, hovered = false) =>
  `<circle cx="${x}" cy="${y}" r="${active || hovered ? DOT_R_ACTIVE : DOT_R}" fill="${active ? ACTIVE_ACCENT : ACCENT}" stroke="rgba(0,0,0,0.6)" stroke-width="1" />`;

const smallDot = (x: number, y: number, active: boolean, hovered = false) =>
  `<circle cx="${x}" cy="${y}" r="${active || hovered ? SMALL_DOT_R_ACTIVE : SMALL_DOT_R}" fill="${active ? ACTIVE_ACCENT : '#ef4444'}" stroke="rgba(0,0,0,0.6)" stroke-width="1" />`;

/**
 * Build the overlay fragment for one gradient draft. `activeHandle` (re-edit
 * mode) highlights the grabbed handle; `null` (draw mode) renders without
 * handle emphasis. Coordinates go through `project` (layer-local → viewport
 * px) so the markup lives in the overlay's screen space.
 */
export function renderGradientOverlayMarkup(
  g: GradientCoverage,
  project: Project,
  activeHandle: string | null,
  hoveredHandle: string | null = null,
): string {
  if (g.kind === 'linear') {
    return linearGuides(g, project, activeHandle, hoveredHandle);
  }
  const c = project(g.cx, g.cy);
  return radialGuides(g, project, activeHandle, hoveredHandle, c);
}

/** The linear guide furniture: axis line, the three iso-ticks, the handles. */
function linearGuides(
  g: GradientCoverage & { kind: 'linear' },
  project: Project,
  activeHandle: string | null,
  hoveredHandle: string | null,
): string {
  const a = project(g.x0, g.y0);
  const b = project(g.x1, g.y1);
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const m = Math.min(0.95, Math.max(0.05, g.midpoint ?? 0.5));
  const mx = a.x + dx * m;
  const my = a.y + dy * m;
  const len = Math.hypot(dx, dy) || 1;
  const tick = Math.min(24, Math.max(10, len / 6));
  const ux = dx / len;
  const uy = dy / len;
  const px = -uy;
  const py = ux;
  const tickSeg = (cx: number, cy: number, stroke: string, dash: string) =>
    `<line x1="${cx - px * tick}" y1="${cy - py * tick}" x2="${cx + px * tick}" y2="${cy + py * tick}" stroke="${stroke}" stroke-width="1.5"${dash} />`;
  return (
    `<line x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" stroke="${STROKE}" stroke-width="1.5" />` +
    tickSeg(a.x, a.y, STROKE_DIM, ' stroke-dasharray="3,3"') +
    tickSeg(mx, my, STROKE_DIM, '') +
    tickSeg(b.x, b.y, STROKE_DIM, ' stroke-dasharray="3,3"') +
    dot(a.x, a.y, activeHandle === 'p0', hoveredHandle === 'p0') +
    dot(b.x, b.y, activeHandle === 'p1', hoveredHandle === 'p1') +
    smallDot(mx, my, activeHandle === 'mid', hoveredHandle === 'mid')
  );
}

/** The radial guide furniture: outer ellipse, optional inner plateau ellipse, and handles. */
function radialGuides(
  g: GradientCoverage & { kind: 'radial' },
  project: Project,
  activeHandle: string | null,
  hoveredHandle: string | null,
  c: { x: number; y: number },
): string {
  const samples = 48;
  const ellipsePath = (rx: number, ry: number) => {
    let d = '';
    for (let i = 0; i <= samples; i++) {
      const t = (i / samples) * Math.PI * 2;
      const p = project(g.cx + rx * Math.cos(t), g.cy + ry * Math.sin(t));
      d += `${i === 0 ? 'M' : 'L'} ${p.x} ${p.y} `;
    }
    return `${d}Z`;
  };
  const plateau = Math.min(1, Math.max(0, g.plateau ?? 0));
  const innerEllipse =
    plateau > 0.02
      ? `<path d="${ellipsePath(g.rx * plateau, g.ry * plateau)}" fill="none" stroke="${STROKE_DIM}" stroke-width="1.25" stroke-dasharray="3,3" />`
      : '';
  const rimRight = project(g.cx + g.rx, g.cy);
  const rimBottom = project(g.cx, g.cy + g.ry);
  // Place plateau handle on the negative rx axis (nudged off center at p=0)
  // so it never collides with center (cx, cy) or the outer rx handle (cx+rx, cy).
  const plateauPt = project(g.cx - g.rx * Math.max(0.08, plateau), g.cy);
  return (
    `<path d="${ellipsePath(g.rx, g.ry)}" fill="none" stroke="${STROKE}" stroke-width="1.5" />` +
    innerEllipse +
    dot(c.x, c.y, activeHandle === 'center', hoveredHandle === 'center') +
    dot(rimRight.x, rimRight.y, activeHandle === 'rx', hoveredHandle === 'rx') +
    dot(rimBottom.x, rimBottom.y, activeHandle === 'ry', hoveredHandle === 'ry') +
    smallDot(plateauPt.x, plateauPt.y, activeHandle === 'plateau', hoveredHandle === 'plateau')
  );
}
