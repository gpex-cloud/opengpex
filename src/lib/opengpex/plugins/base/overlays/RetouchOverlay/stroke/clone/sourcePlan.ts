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
 * sourcePlan.ts — the clone gesture's PURE planning/geometry helpers (zero
 * GPU objects; the only engine-side import is the {@link
 * GpuConfinementMask} TYPE the confinement result rides): the
 * frozen-source memory plan, the bounded demand-window geometry, and the
 * confinement coverage rasterization.
 *
 * These live PLUGIN-side by design: every one of them is a gesture-decision
 * input the plugin computes BEFORE talking to the engine, and the engine only
 * ever executes the outcome (a plan object, a region rect, or ready-to-upload
 * mask bytes riding the seam). Nothing here touches a GPUDevice — the
 * rasterizer is plain 2D-canvas work, same as the CPU path's selection clamp.
 *
 * @module plugins/base/overlays/RetouchOverlay/stroke/clone/sourcePlan
 */

import type { LocalPolygon } from '@opengpex/editor/core/types';
import type { GpuConfinementMask } from '@opengpex/editor/core/engine/dispatch/SessionedDispatcher';

/** The GPU diagnostics snapshot subset the source plan reads. */
export interface CloneSourcePlanFacts {
  readonly ready: boolean;
  readonly adapterInfo: { readonly vendor: string; readonly architecture: string };
  readonly limits: { readonly maxTextureDimension2D: number; readonly maxBufferSize: number };
}

/**
 * The resolved frozen-source strategy for one gesture. `full` renders the
 * whole canvas once at gesture start (the FROZEN-SOURCE contract makes that
 * exactly equivalent to per-ROI lazy capture, only cheaper); `region` caps
 * the retained source window so over-budget canvases never hold full-canvas
 * source pixels — the caller re-renders a bounded window on demand (zero
 * readback either way).
 */
export interface CloneSourcePlan {
  readonly mode: 'full' | 'region';
  /** Region-mode cap on one source window's side, in px (clamped to canvas). */
  readonly maxRegionSide: number;
}

/** Candidate region side for the bounded mode: 2048² f16 ≈ 33.5 MiB. */
export const CLONE_REGION_MAX_SIDE = 2048;

/**
 * Working-set budget anchor for the source guard, mirroring the engine's
 * resident-tier posture (poolBudget × 2): integrated / low-ceiling adapters
 * → 128 MiB, discrete → 512 MiB. The guard compares the FULL-CANVAS source
 * footprint (8 bytes/px, working format) against it — a 4K canvas needs
 * ~134 MiB and lands on the bounded path exactly on the integrated tier.
 */
export const CLONE_SOURCE_BUDGET_INTEGRATED_BYTES = 128 * 1024 * 1024;
export const CLONE_SOURCE_BUDGET_DISCRETE_BYTES = 512 * 1024 * 1024;

/** Vendor/ceiling tokens marking the integrated tier (poolBudget parity). */
const INTEGRATED_MARKERS = ['intel', 'apple', 'mali', 'adreno'] as const;
const LOW_BUFFER_CEILING = 256 * 1024 * 1024;

/**
 * Resolves the frozen-source plan for a canvas from the GPU diagnostics.
 * Unknown/absent diagnostics take the larger default (never starve an
 * unknown adapter), matching the tier helper's posture. Also folds the
 * adapter's `maxTextureDimension2D`: a canvas beyond the adapter's texture
 * limit must take the bounded path regardless of budget headroom.
 */
export function resolveCloneSourcePlan(
  canvasW: number,
  canvasH: number,
  info: CloneSourcePlanFacts | null | undefined,
): CloneSourcePlan {
  let budget = CLONE_SOURCE_BUDGET_DISCRETE_BYTES;
  if (info && info.ready) {
    const tokens = `${info.adapterInfo.vendor} ${info.adapterInfo.architecture}`.toLowerCase();
    const integratedVendor = INTEGRATED_MARKERS.some((m) => tokens.includes(m));
    const lowBuffer = info.limits.maxBufferSize > 0 && info.limits.maxBufferSize <= LOW_BUFFER_CEILING;
    budget = integratedVendor || lowBuffer
      ? CLONE_SOURCE_BUDGET_INTEGRATED_BYTES
      : CLONE_SOURCE_BUDGET_DISCRETE_BYTES;
  }
  const sourceBytes = Math.max(0, canvasW) * Math.max(0, canvasH) * 8;
  const maxDim = info && info.ready ? info.limits.maxTextureDimension2D : 0;
  const overDim = maxDim > 0 && (canvasW > maxDim || canvasH > maxDim);
  if (overDim || sourceBytes >= budget) {
    return { mode: 'region', maxRegionSide: Math.min(CLONE_REGION_MAX_SIDE, maxDim > 0 ? maxDim : CLONE_REGION_MAX_SIDE) };
  }
  return { mode: 'full', maxRegionSide: CLONE_REGION_MAX_SIDE };
}

/** Integer canvas-space rectangle. */
export interface CloneIntRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Rasterizes the gesture's confinement polygon into the ready-to-upload
 * {@link GpuConfinementMask}: an even-odd canvas-space alpha coverage
 * mask (the same rasterization the CPU path's selection clamp uses — canvas
 * even-odd fill with AA) wrapped with its dims. Pure CPU; null → no selection
 * / empty selection / un-rasterizable dims (the gesture then degrades to the
 * bbox reject alone, matching the factory's prior posture).
 *
 * The caller (the clone factory) runs this ONCE at gesture construction and
 * hands the mask through the engine seam; the engine only uploads the bytes —
 * it never rasterizes.
 */
export function rasterizeCloneConfinement(
  confinement: LocalPolygon,
  width: number,
  height: number,
): GpuConfinementMask | null {
  if (confinement.rings.length === 0) return null;
  const data = rasterizeConfinementRings(
    confinement.rings.map((ring) => ring.map((p) => [p.x, p.y] as const)),
    width,
    height,
  );
  return data ? { data, width, height } : null;
}

/**
 * The pure ring rasterizer beneath {@link rasterizeCloneConfinement}: even-odd
 * fill of integer-pair rings into straight rgba8unorm bytes ready for a
 * `writeTexture` upload. Null on zero dims / no 2D context.
 */
function rasterizeConfinementRings(
  rings: readonly (readonly (readonly [number, number])[])[],
  width: number,
  height: number,
): Uint8Array | null {
  if (width <= 0 || height <= 0) return null;
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.beginPath();
  for (const ring of rings) {
    for (let i = 0; i < ring.length; i++) {
      if (i === 0) ctx.moveTo(ring[i][0], ring[i][1]);
      else ctx.lineTo(ring[i][0], ring[i][1]);
    }
    ctx.closePath();
  }
  ctx.fill('evenodd');
  const data = ctx.getImageData(0, 0, width, height).data;
  return new Uint8Array(data.buffer.slice(0));
}
