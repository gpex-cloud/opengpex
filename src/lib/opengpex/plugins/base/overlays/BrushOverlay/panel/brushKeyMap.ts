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
 * Overlay-posture brush <-> slider-key mapping helpers owned by BrushOverlay.
 *
 * This is pure data plumbing with no React dependency. Every function here
 * speaks the `BrushOverlayConfig` slider-key vocabulary (the craft panel's
 * dial language), which is why the family lives plugin-side: core must never
 * import plugin types.
 *
 * The five dial-protocol operations (definition seed / tuned seed /
 * modified-dot diff / tuned snapshot) are table-driven: twenty of the
 * twenty-seven dial keys convert through the declarative `BRUSH_DIAL_TABLE`
 * in `core/brush/dialTable` (see its module doc for the protocol contract).
 * The remaining seven dials — wet edges, noise, the pressure-transfer pair
 * and the color-dynamics trio — are wrapper-owned hand-written fragments in
 * this file: their per-key wiring is pinned verbatim by the overlay
 * source-contract guards, so the table deliberately does not absorb them.
 * Pure library-unit helpers whose signatures only touch BrushDefinition /
 * BrushTunedParams / basic shapes (resolveBrush, effectiveParams,
 * libraryToolForCraft, finiteOr, toSlider, effectiveTip) live in
 * `core/brush/library.ts`.
 */
import { effectiveParams, finiteOr, toSlider } from '@opengpex/editor/core/brush/library';
import {
  BRUSH_DIAL_TABLE,
  isDialViewModified,
  seedDialsFromDefinition,
  seedDialsFromTuned,
  tunedSnapshotFromDials,
} from '@opengpex/editor/core/brush/dialTable';
import type {
  BrushDefinition,
  BrushDynamics,
  BrushTunedParams,
} from '@opengpex/editor/core/types/brush';
import type { BrushOverlayConfig } from '../protocols';

/**
 * Backfill the brush slider keys from a brush definition's defaults.
 * This is the "picked a brush" write: it is the ONLY place where library
 * state flows into the slider keys, and it intentionally overwrites
 * whatever was dialed before (picking a brush means adopting its defaults).
 */
export function craftKeysFromDefinition(def: BrushDefinition): Partial<BrushOverlayConfig> {
  const { dynamics } = effectiveParams(def);
  return {
    ...seedDialsFromDefinition<Partial<BrushOverlayConfig>>(def, BRUSH_DIAL_TABLE),
    // Wrapper-owned dials (their wiring is pinned verbatim by the overlay
    // source-contract guards — see the module doc).
    // Wet edges seeds like a boolean flag: the definition's default normalized
    // through === true, absent = off (every builtin ships without the field).
    brushWetEdges: def.defaults.wetEdges === true,
    // Noise dissolve seeds OFF: purely programmatic, no definition field,
    // the same dialed-per-stroke story as the texture-combine dials.
    brushNoise: 0,
    // Pressure-transfer dials seed from the definition's dab dynamics the
    // same way (slider scale: fractions x100). Vector brushes carry no
    // transfer fields — the keys default to 0 (off) and the panel gates the
    // rows on the dab engine mode anyway.
    brushTransferFlow: toSlider(dynamics.transferFlow ?? 0),
    brushTransferOpacity: toSlider(dynamics.transferOpacity ?? 0),
    // Color-dynamics dials seed from the definition's dab dynamics like the
    // transfer pair (slider scale: fractions x100).
    brushColorJitterHue: toSlider(dynamics.colorJitterHue ?? 0),
    brushColorJitterSat: toSlider(dynamics.colorJitterSat ?? 0),
    brushColorJitterBri: toSlider(dynamics.colorJitterBri ?? 0),
  };
}

/**
 * Build a brush definition from the CURRENT slider keys — the write path
 * behind both Update (same id) and Save-as-New (fresh id).
 *
 * The tip shape (roundness/angle/tangent-follow) is read from the config keys
 * like every other dialed value, so saving a calligraphic brush carries
 * whatever the user dialed.
 */
export function buildDefinitionFromCraftKeys(
  config: Partial<BrushOverlayConfig>,
  meta: {
    id: string;
    name: string;
    category?: BrushDefinition['category'];
  },
): BrushDefinition {
  const dynamics: BrushDynamics = {
    stabilizer: config.brushStabilizer ?? 0,
    taperStart: (config.brushTaperStart ?? config.brushTaper ?? 0) / 100,
    taperEnd: (config.brushTaperEnd ?? config.brushTaper ?? 0) / 100,
    pressureOpacity: config.brushPressureOpacity === true,
    velocity: config.brushVelocity === true,
  };
  return {
    id: meta.id,
    name: meta.name,
    category: meta.category ?? 'custom',
    builtin: false,
    engineMode: 'vector',
    tip: {
      kind: 'analytic',
      roundness: Math.min(Math.max(finiteOr(config.brushTipRoundness, 100) / 100, 0.05), 1),
      angleDeg: Math.min(Math.max(finiteOr(config.brushTipAngleDeg, 0), 0), 180),
      // Saved definitions are always vector-analytic, and vector flat tips
      // pin tangent-follow OFF (the extruded outline gears at sharp turns;
      // follow stays a texture-stamp-only capability). A stale `true` left in
      // the shared config key by a previously picked dab brush must not leak
      // into a saved vector brush.
      followDirection: false,
      hardness: Math.min(Math.max((config.brushHardness ?? 80) / 100, 0), 1),
      antiAliased: (config.brushAntiAliased ?? true) !== false,
    },
    defaults: {
      size: config.brushSize ?? 12,
      opacity: Math.min(Math.max((config.brushOpacity ?? 100) / 100, 0), 1),
      dynamics,
    },
  };
}

/**
 * True when the current slider keys differ from the active definition's
 * effective defaults — drives the "modified" dot. Compares the SAME rounded
 * slider values `craftKeysFromDefinition` writes, so a freshly picked brush
 * is always pristine. The table-driven half covers the twenty table dials;
 * the seven wrapper-owned dials diff below against the same seed.
 */
export function isDefinitionModified(config: Partial<BrushOverlayConfig>, def: BrushDefinition): boolean {
  if (isDialViewModified(config, def, BRUSH_DIAL_TABLE)) return true;
  const expected = craftKeysFromDefinition(def);
  const actual: Record<string, unknown> = {
    brushWetEdges: config.brushWetEdges === true,
    brushNoise: config.brushNoise ?? 0,
    brushTransferFlow: config.brushTransferFlow ?? 0,
    brushTransferOpacity: config.brushTransferOpacity ?? 0,
    brushColorJitterHue: config.brushColorJitterHue ?? 0,
    brushColorJitterSat: config.brushColorJitterSat ?? 0,
    brushColorJitterBri: config.brushColorJitterBri ?? 0,
  };
  for (const [key, value] of Object.entries(actual)) {
    if (expected[key as keyof BrushOverlayConfig] !== value) return true;
  }
  return false;
}

/** Slider keys → library-unit snapshot (the tuned entry write shape). */
export function tunedFromCraftKeys(config: Partial<BrushOverlayConfig>): BrushTunedParams {
  // The table fills its eighteen ledger fields; the seven wrapper-owned
  // dials overlay their snapshots below (the pre-table arithmetic, kept
  // verbatim: raw percent reads stay raw, finite-checked ones stay checked).
  // Together the two halves cover every BrushTunedParams field, so the
  // Partial → full-shape assertion below is runtime-complete (the round-trip
  // goldens pin it).
  const tuned = tunedSnapshotFromDials(config, BRUSH_DIAL_TABLE);
  const ledger: Partial<BrushTunedParams> = {
    // Wet edges snapshot: boolean === true normalization, an absent key lands
    // off (the pre-wet-edges behavior).
    wetEdges: config.brushWetEdges === true,
    // Noise-dissolve dial snapshot (percent scale, linear 0..100, 0 = off;
    // finite-checked like the texture dials).
    noise: finiteOr(config.brushNoise, 0),
    // Pressure-transfer dial snapshots (percent scale like the jitter dials,
    // linear 0..100, 0 = off; finite-checked like every numeric read).
    transferFlow: finiteOr(config.brushTransferFlow, 0),
    transferOpacity: finiteOr(config.brushTransferOpacity, 0),
    // Color-dynamics dial snapshots (percent scale like the transfer dials,
    // linear 0..100, 0 = off; finite-checked like every numeric read).
    colorJitterHue: finiteOr(config.brushColorJitterHue, 0),
    colorJitterSat: finiteOr(config.brushColorJitterSat, 0),
    colorJitterBri: finiteOr(config.brushColorJitterBri, 0),
  };
  return Object.assign(tuned, ledger) as BrushTunedParams;
}

/**
 * Tuned entry → slider keys (the pick backfill for an edited brush).
 *
 * Entries persisted by earlier releases predate the tip-shape fields
 * (roundness/angleDeg/followDirection were added when the tip sliders moved
 * onto the panel), so every numeric read is finite-checked — `?? fallback`
 * cannot catch an absent field flowing through Math.round as NaN, and a NaN
 * slider value both crashes React (`value={NaN}`) and poisons the config for
 * every later read. Missing tip fields normalize to a round tip, which is
 * what those entries were drawn with.
 */
export function craftKeysFromTuned(tuned: BrushTunedParams): Partial<BrushOverlayConfig> {
  // Pre-wet-edges tuned entries predate the field and normalize to off.
  const wetEdges = tuned.wetEdges === true;
  return {
    ...seedDialsFromTuned<Partial<BrushOverlayConfig>>(tuned, BRUSH_DIAL_TABLE),
    // Wrapper-owned dials (their wiring is pinned verbatim by the overlay
    // source-contract guards — see the module doc).
    brushWetEdges: wetEdges,
    // Noise-dissolve snapshot backfill (percent → percent: pre-noise tuned
    // entries predate the field and normalize to off).
    brushNoise: Math.round(typeof tuned.noise === 'number' && Number.isFinite(tuned.noise) ? tuned.noise : 0),
    // Pressure-transfer snapshot backfill (percent → percent: pre-transfer
    // tuned entries predate these fields and normalize to off).
    brushTransferFlow: Math.round(typeof tuned.transferFlow === 'number' && Number.isFinite(tuned.transferFlow) ? tuned.transferFlow : 0),
    brushTransferOpacity: Math.round(typeof tuned.transferOpacity === 'number' && Number.isFinite(tuned.transferOpacity) ? tuned.transferOpacity : 0),
    // Color-dynamics snapshot backfill (percent → percent: pre-color-dynamics
    // tuned entries predate these fields and normalize to off).
    brushColorJitterHue: Math.round(typeof tuned.colorJitterHue === 'number' && Number.isFinite(tuned.colorJitterHue) ? tuned.colorJitterHue : 0),
    brushColorJitterSat: Math.round(typeof tuned.colorJitterSat === 'number' && Number.isFinite(tuned.colorJitterSat) ? tuned.colorJitterSat : 0),
    brushColorJitterBri: Math.round(typeof tuned.colorJitterBri === 'number' && Number.isFinite(tuned.colorJitterBri) ? tuned.colorJitterBri : 0),
  };
}

/**
 * The active tip shape from the LIVE slider keys, normalized: round tips
 * collapse to `undefined` so overlay write paths keep the legacy omission
 * contract. The definition tip only seeds the sliders on pick; the dialed
 * values rule afterwards.
 *
 * Tangent-follow is pinned OFF here: this shape feeds only the ANALYTIC
 * (vector) stroke paths, and a tangent-following flat vector tip gears at
 * sharp direction changes (the extruded outline's discrete angle steps).
 * The Follow toggle stays open solely for texture-stamp (dab) brushes,
 * whose discrete stamps turn cleanly; vector flat tips keep the fixed-angle
 * calligraphy semantics. The persisted key still round-trips for dab
 * brushes — this pinning must NOT touch the raw config read.
 */
export function tipShapeFromCraftKeys(
  config: Pick<BrushOverlayConfig, 'brushTipRoundness' | 'brushTipAngleDeg' | 'brushTipFollow'>,
): { roundness: number; angleDeg: number; followDirection: boolean } | undefined {
  const roundness = Math.min(Math.max(finiteOr(config.brushTipRoundness, 100) / 100, 0.05), 1);
  const angleDeg = Math.min(Math.max(finiteOr(config.brushTipAngleDeg, 0), 0), 180);
  return roundness === 1 && angleDeg === 0 ? undefined : { roundness, angleDeg, followDirection: false };
}
