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

import type {
  BrushConsumerTool,
  BrushDefinition,
  BrushDynamics,
  BrushTunedParams,
} from '@opengpex/editor/core/types/brush';
import { DEFAULT_BRUSH_ID, BUILTIN_BRUSHES } from './builtins';
export { DEFAULT_BRUSH_ID };

/**
 * Pure helpers over the shared brush library. No state lives here — every
 * input is explicit so the whole module is golden-testable.
 */

/** Look up a brush definition across custom entries first, then built-ins. */
export function resolveBrush(
  brushId: string | undefined,
  custom: readonly BrushDefinition[],
): BrushDefinition | null {
  if (!brushId) return null;
  return custom.find((b) => b.id === brushId) ?? BUILTIN_BRUSHES.find((b) => b.id === brushId) ?? null;
}

/** Effective size/opacity/dynamics from a definition's defaults. */
export function effectiveParams(definition: BrushDefinition): {
  size: number;
  opacity: number;
  dynamics: BrushDynamics;
} {
  const d = definition.defaults;
  return { size: d.size ?? 12, opacity: d.opacity ?? 1, dynamics: d.dynamics };
}

/** Craft panel posture as a plain string (any unknown craft falls back). */
export type BrushCraft = string | null | undefined;

/**
 * Library consumer tool for the craft panel posture. `restore` is the
 * eraser's undo variant and shares the eraser's brush memory; the retouch
 * craft owns its own `retouch` slot so retouch picks and dials never bleed
 * into the brush or eraser postures; unknown or null crafts fall back to the
 * brush slot. (Mosaic is not a craft — it is a retouch-internal tool mode,
 * so it never appears here.)
 */
export function libraryToolForCraft(craft: BrushCraft): BrushConsumerTool {
  if (craft === 'eraser' || craft === 'restore') return 'eraser';
  if (craft === 'retouch') return 'retouch';
  return 'brush';
}

/**
 * Finite-checked read: falls back unless the value is an actual finite number.
 * `?? fallback` cannot catch NaN, and a NaN that slipped into persisted state
 * (e.g. entries written by releases predating later fields, backfilled through
 * Math.round(undefined)) propagates silently through clamping chains like
 * Math.min(Math.max(NaN, lo), hi) — into stroke payloads and from there into
 * the GPU, where any NaN poisons the whole fragment expression (smoothstep
 * over NaN collapses coverage to full).
 */
export function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * Library fraction (0..1) to the 0..100 integer percent scale the craft
 * sliders speak; fractions round-trip through this scale (x100 + Math.round).
 */
export function toSlider(fraction: number): number {
  return Math.round(fraction * 100);
}

/**
 * The definition's tip with any dialed tip values riding on top — the
 * "what will this brush actually draw right now" shape for live previews
 * (the picker trigger thumbnail). Non-analytic (bitmap) definitions keep the
 * round placeholder.
 */
export function effectiveTip(
  def: BrushDefinition,
  tuned?: BrushTunedParams,
): { roundness: number; angleDeg: number; followDirection: boolean } {
  const base = def.tip.kind === 'analytic'
    ? { roundness: def.tip.roundness, angleDeg: def.tip.angleDeg, followDirection: def.tip.followDirection }
    : { roundness: 1, angleDeg: 0, followDirection: false };
  if (!tuned) return base;
  return {
    roundness: finiteOr(tuned.roundness, base.roundness),
    angleDeg: finiteOr(tuned.angleDeg, base.angleDeg),
    followDirection: tuned.followDirection,
  };
}

