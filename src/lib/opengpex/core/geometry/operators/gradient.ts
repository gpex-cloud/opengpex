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
 * gradient.ts — the parametric gradient coverage operator family (the
 * `GradientCoverage` geometry vocabulary of an adjust-family mask). This is
 * the CPU authority of the falloff contract the GPU bake
 * (`core/engine/gpu/shaders/gradientCoverage.ts`) mirrors texel-for-texel —
 * the WGSL↔TS mirror pair of the translator registry's gradient group — and
 * the home of the geometry transforms and support-domain maths the bake and
 * the resize service share. The polygon family's counterpart lives beside it
 * in `operators/polygon.ts`.
 *
 * @module core/geometry/operators/gradient
 */

import type { GradientCoverage } from '@opengpex/editor/core/types';

// ─────────────────────────────────────────────────────────────────────────────
// Falloff field (CPU authority; GPU counterpart = gradientCoverage.ts)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * gradientCoverageWeight: the closed-form CPU authority of the parametric
 * gradient coverage field — the exact falloff contract the GPU bake mirrors
 * texel-for-texel. Unlike the polygon coverage rasterizer (a scanline fill
 * over rings), a gradient has NO rings: its coverage is an analytic scalar
 * field, so the canonical form is this point evaluation, and the GPU side is
 * its f32 transcription (one WGSL↔TS mirror pair — edit both sides together).
 *
 * Contract (identical on both backends):
 *  • linear — axis projection with the segment-length² denominator and
 *    optional piecewise-linear midpoint remap (clamped to [0.05, 0.95], default 0.5):
 *      rawT = clamp(((p−p0)·(p1−p0)) / max(|p1−p0|, 1e-3)², 0, 1)
 *      t = rawT <= m ? 0.5 * rawT / m : 0.5 + 0.5 * (rawT - m) / (1 - m)
 *      w = 1 − t
 *    so w = 1 over the whole half-plane before the start perpendicular,
 *    w = 0.5 at rawT = m with bounded symmetric slopes on both sides, and
 *    w = 0 beyond the end one. A zero-length segment degenerates to
 *    numerator 0 ⇒ t = 0 ⇒ w = 1 everywhere (no NaN; the interaction layer
 *    discards such draws before they ever reach the document).
 *  • radial — rotated elliptical normalized distance
 *      d = length(R(−angleDeg)·(p − c) / (max(rx, 1e-3), max(ry, 1e-3)))
 *    with `plateau` clamped to [0, 1]: below the degenerate threshold
 *      t = clamp((d − plateau) / (1 − plateau), 0, 1),  w = 1 − t;
 *    at `plateau ≥ 1 − 1e-4` the denominator tends to zero, so the field
 *    switches to the HARD STEP `w = d < 1 ? 1 : 0` (WGSL `1 − step(1.0, d)`)
 *    — plateau 1 means the hard-edged ellipse, and the switch keeps the
 *    division from producing NaN/Inf. `inverted` complements the final
 *    weight (`w = 1 − w`), making the support unbounded (full-effect
 *    outside the ellipse).
 *
 * Coordinates are layer-local px and the sample point is the bake texel
 * centre `(texel + 0.5) · px_scale + origin` — the same mapping the polygon
 * fill uses, so a CPU weight grid over a bake's texel grid is directly
 * comparable to the baked texture (the CPU/GPU bake parity gate samples
 * exactly this pair).
 *
 * Pure: reads nothing but its arguments; returns a float in [0, 1].
 */
export function gradientCoverageWeight(shape: GradientCoverage, px: number, py: number): number {
  if (shape.kind === 'linear') {
    const dx = shape.x1 - shape.x0;
    const dy = shape.y1 - shape.y0;
    // Minimum positive length clamp: keeps the division finite for a
    // degenerate (zero-length) segment, which then reads as t = 0 ⇒ w = 1.
    const segLen = Math.max(Math.hypot(dx, dy), 1e-3);
    const rawT = clamp01(((px - shape.x0) * dx + (py - shape.y0) * dy) / (segLen * segLen));
    const m = Math.min(0.95, Math.max(0.05, shape.midpoint ?? 0.5));
    // Two-segment linear re-anchor mapping [0, m] -> [0, 0.5] and [m, 1] -> [0.5, 1]
    // so both sides keep finite bounded slopes and m = 0.5 is an exact identity.
    const t = rawT <= m
      ? (0.5 * rawT) / m
      : 0.5 + (0.5 * (rawT - m)) / (1 - m);
    const w = 1 - t;
    return shape.inverted ? 1 - w : w;
  }
  const angleRad = (shape.angleDeg * Math.PI) / 180;
  const cos = Math.cos(angleRad);
  const sin = Math.sin(angleRad);
  const dx = px - shape.cx;
  const dy = py - shape.cy;
  // R(−angleDeg) applied to (p − c): rotate the OFFSET into the ellipse's
  // local frame (y-down document space, rotation clockwise-positive).
  const ax = dx * cos + dy * sin;
  const ay = -dx * sin + dy * cos;
  const d = Math.hypot(ax / Math.max(shape.rx, 1e-3), ay / Math.max(shape.ry, 1e-3));
  const plateau = clamp01(shape.plateau ?? 0);
  let w: number;
  if (plateau >= 1 - 1e-4) {
    // Degenerate ramp (denominator → 0): hard-edged ellipse step.
    w = d < 1 ? 1 : 0;
  } else {
    const t = clamp01((d - plateau) / (1 - plateau));
    w = 1 - t;
  }
  return shape.inverted ? 1 - w : w;
}

/** Clamp to [0, 1] — the weight field's entire range. */
function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

// ─────────────────────────────────────────────────────────────────────────────
// Geometry transforms
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Scale a gradient coverage's px coordinates by per-axis factors — the same
 * transform the polygon family applies to rings via `scalePolygon`. Endpoints
 * / centre and semi-axes scale per axis; `angleDeg` passes through, which is
 * EXACT for a uniform scale at any angle and for an axis-aligned ellipse at
 * any scale (the layer-resize non-uniform path bakes masks into pixels, so
 * the only current caller runs on the uniform path). Plateau, inverted and
 * falloff are dimensionless and ride through.
 */
export function scaleGradient(g: GradientCoverage, scaleX: number, scaleY: number): GradientCoverage {
  if (g.kind === 'linear') {
    return { ...g, x0: g.x0 * scaleX, y0: g.y0 * scaleY, x1: g.x1 * scaleX, y1: g.y1 * scaleY };
  }
  return { ...g, cx: g.cx * scaleX, cy: g.cy * scaleY, rx: g.rx * scaleX, ry: g.ry * scaleY };
}

/**
 * Translate a gradient coverage's px coordinates by (dx, dy) — the rebase a
 * coverage bake needs when a fragment moves the layer's crop origin (the
 * gradient-side sibling of the rings rebase in the scene assembler).
 * `angleDeg` / `plateau` / `inverted` / `falloff` are frame-free and ride
 * through.
 */
export function translateGradient(g: GradientCoverage, dx: number, dy: number): GradientCoverage {
  if (g.kind === 'linear') {
    return { ...g, x0: g.x0 + dx, y0: g.y0 + dy, x1: g.x1 + dx, y1: g.y1 + dy };
  }
  return { ...g, cx: g.cx + dx, cy: g.cy + dy };
}

/**
 * The weight support rectangle of a gradient term in layer-local px — the
 * region where the weight CAN be non-zero. Returns `undefined` for the
 * UNBOUNDED supports (the semantics a coverage-bake window contract needs):
 *  • linear — the full half-plane before the start perpendicular is at
 *    weight 1, so the support is unbounded;
 *  • radial inverted — everything outside the ellipse is at weight 1,
 *    likewise unbounded;
 *  • radial normal — the weight decays from the plateau rim to the ellipse
 *    rim and is exactly 0 at and beyond it, so the support is the ellipse's
 *    axis-aligned bounding box (callers add their own anti-alias margin).
 * A bake window must never clip a bounded support tighter than this rect,
 * and must fall back to the full layer for every `undefined` (unbounded)
 * support.
 */
export function gradientCoverageSupportRect(
  g: GradientCoverage,
): { readonly x: number; readonly y: number; readonly w: number; readonly h: number } | undefined {
  if (g.kind === 'linear' || g.inverted) return undefined;
  return { x: g.cx - g.rx, y: g.cy - g.ry, w: g.rx * 2, h: g.ry * 2 };
}

/**
 * Compact content token for one gradient term's parameters — the gradient
 * analogue of the rings content token: a stride-sampled FNV-1a digest over
 * the rounded px coordinates plus the dimensionless fields, so a bake cache
 * keyed with it re-bakes on ANY parameter edit and stays position-free (a
 * layer whose world transform moves never flips it; the coordinates are
 * layer-local). Exact collision-freedom is not required — like the rings
 * token, any token change re-bakes and a matching token implies identical
 * content under the field's immutability contract.
 */
export function gradientContentToken(g: GradientCoverage): string {
  let hash = 0x811c9dc5;
  const step = (v: number) => {
    hash ^= v & 0xffff;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  };
  if (g.kind === 'linear') {
    step(0);
    for (const v of [g.x0, g.y0, g.x1, g.y1]) step(Math.round(v * 4));
    step(Math.round((g.midpoint ?? 0.5) * 256));
    step(g.inverted ? 1 : 0);
    // The canonical falloff value: absent reads as the contract default, so
    // an explicit default never flips the token (cache stability).
    const falloff = g.falloff ?? 'linear';
    for (let i = 0; i < falloff.length; i++) step(falloff.charCodeAt(i));
  } else {
    step(1);
    for (const v of [g.cx, g.cy, g.rx, g.ry, g.angleDeg]) step(Math.round(v * 4));
    step(Math.round((g.plateau ?? 0) * 256));
    step(g.inverted ? 1 : 0);
  }
  return hash.toString(36);
}
