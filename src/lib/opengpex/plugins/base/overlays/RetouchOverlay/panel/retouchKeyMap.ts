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
 * You should have received a copy of the GNU General Public License,
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 *
 * SPDX-License-Identifier: GPL-3.0-only
 */

/**
 * retouchKeyMap.ts — the retouch posture's half of the overlay key-map pair
 * (its counterpart lives in `BrushOverlay/panel/brushKeyMap`): thin typed
 * wrappers between the retouch panel's tip dials and the brush value spaces.
 * The retouch panel keeps its OWN config keys (the `retouch*` namespace) for
 * the four clone tip dials, while the service ledger stores the full
 * `BrushTunedParams` snapshot in the retouch tool's account.
 *
 * The four dials' seed and modified-dot conversions are TABLE-DRIVEN: their
 * rows live in `RETOUCH_DIAL_TABLE` (`core/brush/dialTable`) and every lambda
 * is the shared conversion seat also referenced by the brush posture's table,
 * so the two panels can never drift apart on what a dial means. The pick
 * patch and the tuned snapshot compose from those seeds plus the brush
 * posture's key-map conversions (the section writes through the brush key
 * map), exactly as before.
 *
 * Pure data only — no React, no service access. The hook owns the write
 * choreography; the picker owns the pick choreography; both consume these
 * conversions.
 */

import {
  RETOUCH_DIAL_TABLE,
  isDialViewModified,
  seedDialsFromDefinition,
  seedDialsFromTuned,
} from '@opengpex/editor/core/brush/dialTable';
import {
  craftKeysFromDefinition,
  craftKeysFromTuned,
  tunedFromCraftKeys,
} from '@opengpex/editor/plugins/base/overlays/BrushOverlay/panel';
import type { BrushDefinition, BrushTunedParams } from '@opengpex/editor/core/types/brush';
import type { BrushOverlayConfig } from '@opengpex/editor/plugins/base/overlays/BrushOverlay/protocols';
import type { RetouchOverlayConfig } from '../protocols';

/** The four clone tip dial config keys, in section display order. */
export type RetouchTipDialKey =
  | 'retouchSizeJitter'
  | 'retouchAngleJitter'
  | 'retouchScatter'
  | 'retouchFlow';

export type RetouchTipDialValues = Record<RetouchTipDialKey, number>;

/**
 * The four dial values a definition ITSELF seeds (its defaults' dab
 * dynamics + flow), in the same slider scales `craftKeysFromDefinition`
 * writes for the brush panel. This is the never-dialed fallback view.
 */
export function retouchTipSeedFromDefinition(def: BrushDefinition): RetouchTipDialValues {
  return seedDialsFromDefinition<RetouchTipDialValues>(def, RETOUCH_DIAL_TABLE);
}

/**
 * The four dial values from a retouch tuned account snapshot, in the same
 * finite-checked projections `craftKeysFromTuned` applies (pre-field entries
 * normalize to off / full ink).
 */
export function retouchTipSeedFromTuned(tuned: BrushTunedParams): RetouchTipDialValues {
  return seedDialsFromTuned<RetouchTipDialValues>(tuned, RETOUCH_DIAL_TABLE);
}

/**
 * True when a dial view sits away from the definition's own defaults — the
 * retouch posture's twin of the brush panel's `isDefinitionModified` (the
 * card's "modified" dot), expressed on the retouch key shape (the four tip
 * dials; Hardness is a shared config dial, not per-definition tuned state,
 * so it stays out of the comparison). Compares the SAME rounded slider
 * values `retouchTipSeedFromDefinition` writes, so a freshly picked brush
 * whose account is absent is always pristine.
 */
export function isRetouchDefinitionModified(
  view: RetouchTipDialValues,
  def: BrushDefinition,
): boolean {
  return isDialViewModified(view, def, RETOUCH_DIAL_TABLE);
}

/**
 * The pick backfill patch for the retouch panel when the retouch slot picks
 * `def`: the four dials seed from the brush's retouch account entry when one
 * exists (this posture dialed it before), otherwise from the definition's
 * own defaults. An analytic tip additionally re-seeds the Hardness dial
 * from the tip's authored hardness — the slider stays the single
 * authoritative source the stroke reads, so the pick just swaps the edge
 * feel; a bitmap tip's edge is the texture's own and the dial stays
 * untouched (and greyed).
 */
export function buildRetouchPickPatch(
  def: BrushDefinition,
  tuned: BrushTunedParams | undefined,
): Partial<RetouchOverlayConfig> {
  const dials = tuned ? retouchTipSeedFromTuned(tuned) : retouchTipSeedFromDefinition(def);
  const patch: Partial<RetouchOverlayConfig> = { ...dials };
  if (def.tip.kind === 'analytic') {
    patch.retouchHardness = Math.round(def.tip.hardness * 100);
  }
  return patch;
}

/**
 * The full tuned snapshot a retouch dial write lands in the retouch tool's
 * account. Baseline = this brush's existing retouch entry when present,
 * else the definition's defaults (both expressed in brush slider keys via
 * the shared conversions), with the four dialed values overlaid — dials the
 * retouch panel does not show keep their current posture-local values
 * instead of silently resetting to defaults on every write.
 */
export function buildRetouchTunedSnapshot(params: {
  def: BrushDefinition;
  existingTuned: BrushTunedParams | undefined;
  sizeJitter: number;
  angleJitter: number;
  scatter: number;
  flow: number;
}): BrushTunedParams {
  const baseline: Partial<BrushOverlayConfig> = params.existingTuned
    ? craftKeysFromTuned(params.existingTuned)
    : craftKeysFromDefinition(params.def);
  return tunedFromCraftKeys({
    ...baseline,
    brushSizeJitter: params.sizeJitter,
    brushAngleJitter: params.angleJitter,
    brushScatter: params.scatter,
    brushFlow: params.flow,
  });
}
