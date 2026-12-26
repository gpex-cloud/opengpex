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
 * preset.ts — the default gradient geometries armed on a Linear/Radial
 * button click. The arm rows' click-to-preset flow arms the handle-edit
 * gesture over one of these instead of waiting for a canvas drag, so the
 * overlay appears immediately and the user adjusts its handles.
 *
 * Anchors are expressed as canvas-space FRACTIONS and mapped through the
 * active layer's inverse pose, because gradient parameters live in
 * layer-local px (the mask's own space) — on a rotated or scaled layer the
 * naive "canvas numbers as layer numbers" shortcut would draw the preset in
 * the wrong place with the wrong size. Mapping two points and taking their
 * distance also carries the pose into the radial semi-axes for free.
 */

import type { Frame, Layer } from '@opengpex/editor/core/types';
import type { GradientCoverage } from '@opengpex/editor/core/types/models';

/**
 * Minimal structural slice of the geometry service the synthesis needs —
 * the same `getLayerLocalMatrix` the gesture handler converts coordinates
 * through. Structural typing keeps this module free of the context imports.
 */
export interface GradientPresetGeometry {
  transform: {
    getLayerLocalMatrix(
      layer: Layer,
      frame: Frame,
    ): {
      inverse(): { apply(p: { x: number; y: number }): { x: number; y: number } };
    };
  };
}

/** Map a canvas-space fraction point (0..1 of frame w/h) to layer-local px. */
function toLayerLocal(
  geometry: GradientPresetGeometry,
  layer: Layer,
  frame: Frame,
  fx: number,
  fy: number,
): { x: number; y: number } {
  const inv = geometry.transform.getLayerLocalMatrix(layer, frame).inverse();
  return inv.apply({ x: fx * frame.canvas.w, y: fy * frame.canvas.h });
}

/**
 * The preset geometry for one gradient kind:
 *
 *  - linear — a horizontal span across the middle of the frame, full effect
 *    from the left quarter, decaying to zero effect at the right quarter
 *    (the default ACR-style "drag a falloff across the scene" starting
 *    shape, rotated to the axis the user most often wants to then rotate).
 *  - radial — a centred ellipse reaching 80% of the frame width/height,
 *    decaying from the centre outward (plateau left at its contract
 *    default).
 */
export function synthesizePresetGradient(
  kind: 'linear' | 'radial',
  layer: Layer,
  frame: Frame,
  geometry: GradientPresetGeometry,
): GradientCoverage {
  if (kind === 'linear') {
    const p0 = toLayerLocal(geometry, layer, frame, 0.25, 0.5);
    const p1 = toLayerLocal(geometry, layer, frame, 0.75, 0.5);
    return { kind: 'linear', x0: p0.x, y0: p0.y, x1: p1.x, y1: p1.y };
  }
  const c = toLayerLocal(geometry, layer, frame, 0.5, 0.5);
  const ex = toLayerLocal(geometry, layer, frame, 0.8, 0.5);
  const ey = toLayerLocal(geometry, layer, frame, 0.5, 0.8);
  // Minimum 1px keeps the ellipse real (the same floor the radius handles
  // enforce while dragging).
  return {
    kind: 'radial',
    cx: c.x,
    cy: c.y,
    rx: Math.max(1, Math.hypot(ex.x - c.x, ex.y - c.y)),
    ry: Math.max(1, Math.hypot(ey.x - c.x, ey.y - c.y)),
    angleDeg: 0,
  };
}
