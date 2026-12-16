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
 * Pure brush <-> slider-key mapping helpers owned by BrushOverlay.
 *
 * This is pure data plumbing with no React dependency. It lives plugin-side
 * (not in `core/brush/library.ts`) because the slider keys belong to
 * `BrushOverlayConfig`, and core must never import plugin types.
 */
import {
  effectiveParams,
} from '@opengpex/editor/core/brush/library';
import type {
  BrushConsumerTool,
  BrushDefinition,
  BrushDynamics,
  BrushTip,
  BrushTunedParams,
} from '@opengpex/editor/core/types/brush';
import type { BrushOverlayConfig } from '../protocols';

export type BrushCraft = string | null | undefined;

// ─── Pure mapping helpers (exported for golden tests) ─────────────────────────

/**
 * Library consumer tool for the craft panel posture. `restore` is the
 * eraser's undo variant and shares the eraser's brush memory; unknown or
 * null crafts fall back to the brush slot.
 */
export function libraryToolForCraft(craft: BrushCraft): BrushConsumerTool {
  if (craft === 'eraser' || craft === 'restore') return 'eraser';
  if (craft === 'mosaic') return 'retouch';
  return 'brush';
}

/** Tip slider keys from normalized tip shape (shared by both backfills). */
function tipKeys(roundness: number, angleDeg: number, follow: boolean): Partial<BrushOverlayConfig> {
  return {
    brushTipRoundness: Math.round(roundness * 100),
    brushTipAngleDeg: Math.round(angleDeg),
    brushTipFollow: follow,
  };
}

/** Slider keys are 0..100 integers; fractions round-trip through this scale. */
function toSlider(fraction: number): number {
  return Math.round(fraction * 100);
}

/**
 * The definition's flow seed as a 0..1 library fraction (absent = 1, the same
 * "absent means full ink" rule the engine and sampler apply). Kept beside the
 * opacity seed so both per-stroke ink dials share one fallback story.
 */
function effectiveFlow(def: BrushDefinition): number {
  return Math.min(Math.max(def.defaults.flow ?? 1, 0), 1);
}

/**
 * Finite-checked config read: falls back unless the value is an actual finite
 * number. `?? fallback` cannot catch NaN, and a NaN that slipped into the
 * persisted config (e.g. entries written by releases predating the tip-shape
 * fields, backfilled through Math.round(undefined)) propagates silently
 * through clamping chains like Math.min(Math.max(NaN, lo), hi) — into stroke
 * payloads and from there into the GPU, where any NaN poisons the whole
 * fragment expression (smoothstep over NaN collapses coverage to full).
 */
export function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** The analytic view of a tip; bitmap tips fall back to a round AA'd tip. */
function analyticView(tip: BrushTip): {
  roundness: number;
  angleDeg: number;
  followDirection: boolean;
  hardness: number;
  antiAliased: boolean;
} {
  if (tip.kind === 'analytic') return tip;
  return { roundness: 1, angleDeg: 0, followDirection: false, hardness: 1, antiAliased: true };
}

/**
 * Backfill the brush slider keys from a brush definition's defaults.
 * This is the "picked a brush" write: it is the ONLY place where library
 * state flows into the slider keys, and it intentionally overwrites
 * whatever was dialed before (picking a brush means adopting its defaults).
 */
export function craftKeysFromDefinition(def: BrushDefinition): Partial<BrushOverlayConfig> {
  const { size, opacity, dynamics } = effectiveParams(def);
  const tip = analyticView(def.tip);
  return {
    brushSize: Math.round(size),
    brushOpacity: toSlider(opacity),
    // Flow seeds exactly like opacity: library fraction × 100, absent = full ink.
    brushFlow: toSlider(effectiveFlow(def)),
    // Wet edges seeds like a boolean flag: the definition's default normalized
    // through === true, absent = off (every builtin ships without the field).
    brushWetEdges: def.defaults.wetEdges === true,
    brushHardness: toSlider(tip.hardness),
    brushAntiAliased: tip.antiAliased,
    eraserAntiAliased: tip.antiAliased,
    brushStabilizer: Math.round(dynamics.stabilizer),
    brushPressureOpacity: dynamics.pressureOpacity,
    brushVelocity: dynamics.velocity,
    brushTaper: toSlider(dynamics.taperStart),
    brushTaperStart: toSlider(dynamics.taperStart),
    brushTaperEnd: toSlider(dynamics.taperEnd),
    // Texture-jitter dials seed from the definition's dab dynamics (slider
    // scale: fractions x100, angles verbatim). Vector brushes carry no
    // jitter fields — the keys default to 0 and the panel hides the group
    // for them anyway.
    brushSizeJitter: toSlider(dynamics.sizeJitter ?? 0),
    brushAngleJitter: Math.round(dynamics.angleJitterDeg ?? 0),
    brushScatter: toSlider(dynamics.scatter ?? 0),
    // Pressure-transfer dials seed from the definition's dab dynamics the
    // same way (slider scale: fractions x100). Vector brushes carry no
    // transfer fields — the keys default to 0 (off) and the panel gates the
    // rows on the dab engine mode anyway.
    brushTransferFlow: toSlider(dynamics.transferFlow ?? 0),
    brushTransferOpacity: toSlider(dynamics.transferOpacity ?? 0),
    // Color-dynamics dials seed from the definition's dab dynamics like the
    // transfer pair (slider scale: fractions x100). Vector brushes carry no
    // colorJitter fields — the keys default to 0 (off) and the panel gates
    // the rows on the dab engine mode anyway.
    brushColorJitterHue: toSlider(dynamics.colorJitterHue ?? 0),
    brushColorJitterSat: toSlider(dynamics.colorJitterSat ?? 0),
    brushColorJitterBri: toSlider(dynamics.colorJitterBri ?? 0),
    // Texture-combine dials seed OFF/one-tile: BrushDefinition carries no
    // texture fields (the combine is a fixed builtin tile dialed per stroke),
    // so every pick lands on the byte-identity baseline until the user dials.
    // Texture dials seed from the definition's texture block (absent on
    // every builtin except canvas-carrying presets — 0 keeps the carve off).
    brushTextureDepth: Math.round((def.defaults.texture?.depth ?? 0) * 100),
    brushTextureScale: Math.round(def.defaults.texture?.scale ?? 100),
    // Noise dissolve seeds OFF too: purely programmatic, no definition field,
    // the same dialed-per-stroke story.
    brushNoise: 0,
    ...tipKeys(tip.roundness, tip.angleDeg, tip.followDirection),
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
 * is always pristine.
 */
export function isDefinitionModified(config: Partial<BrushOverlayConfig>, def: BrushDefinition): boolean {
  const expected = craftKeysFromDefinition(def);
  const actual: Record<string, unknown> = {
    brushSize: config.brushSize ?? 12,
    brushOpacity: config.brushOpacity ?? 100,
    brushFlow: config.brushFlow ?? 100,
    brushWetEdges: config.brushWetEdges === true,
    brushHardness: config.brushHardness ?? 80,
    brushAntiAliased: (config.brushAntiAliased ?? true) !== false,
    brushStabilizer: config.brushStabilizer ?? 0,
    brushPressureOpacity: config.brushPressureOpacity === true,
    brushVelocity: config.brushVelocity === true,
    brushTaperStart: config.brushTaperStart ?? config.brushTaper ?? 0,
    brushTaperEnd: config.brushTaperEnd ?? config.brushTaper ?? 0,
    brushTipRoundness: config.brushTipRoundness ?? 100,
    brushTipAngleDeg: config.brushTipAngleDeg ?? 0,
    brushTipFollow: config.brushTipFollow === true,
    brushSizeJitter: config.brushSizeJitter ?? 0,
    brushAngleJitter: config.brushAngleJitter ?? 0,
    brushScatter: config.brushScatter ?? 0,
    brushTransferFlow: config.brushTransferFlow ?? 0,
    brushTransferOpacity: config.brushTransferOpacity ?? 0,
    brushColorJitterHue: config.brushColorJitterHue ?? 0,
    brushColorJitterSat: config.brushColorJitterSat ?? 0,
    brushColorJitterBri: config.brushColorJitterBri ?? 0,
    brushTextureDepth: config.brushTextureDepth ?? Math.round((def.defaults.texture?.depth ?? 0) * 100),
    brushTextureScale: config.brushTextureScale ?? Math.round(def.defaults.texture?.scale ?? 100),
    brushNoise: config.brushNoise ?? 0,
  };
  for (const [key, value] of Object.entries(actual)) {
    if (expected[key as keyof BrushOverlayConfig] !== value) return true;
  }
  return false;
}

/** Slider keys → library-unit snapshot (the tuned entry write shape). */
export function tunedFromCraftKeys(config: Partial<BrushOverlayConfig>): BrushTunedParams {
  return {
    size: config.brushSize ?? 12,
    opacity: Math.min(Math.max((config.brushOpacity ?? 100) / 100, 0), 1),
    flow: Math.min(Math.max((config.brushFlow ?? 100) / 100, 0), 1),
    // Wet edges snapshot: boolean === true normalization, an absent key lands
    // off (the pre-wet-edges behavior).
    wetEdges: config.brushWetEdges === true,
    hardness: Math.min(Math.max((config.brushHardness ?? 80) / 100, 0), 1),
    antiAliased: (config.brushAntiAliased ?? config.eraserAntiAliased ?? true) !== false,
    roundness: Math.min(Math.max(finiteOr(config.brushTipRoundness, 100) / 100, 0.05), 1),
    angleDeg: Math.min(Math.max(finiteOr(config.brushTipAngleDeg, 0), 0), 180),
    followDirection: config.brushTipFollow === true,
    stabilizer: config.brushStabilizer ?? 0,
    taperStart: (config.brushTaperStart ?? config.brushTaper ?? 0) / 100,
    taperEnd: (config.brushTaperEnd ?? config.brushTaper ?? 0) / 100,
    pressureOpacity: config.brushPressureOpacity === true,
    velocity: config.brushVelocity === true,
    // Texture-jitter dial snapshot (slider scale, finite-checked like every
    // other numeric read — a NaN that slipped into the persisted config must
    // not poison the tuned ledger).
    sizeJitter: finiteOr(config.brushSizeJitter, 0),
    angleJitterDeg: finiteOr(config.brushAngleJitter, 0),
    scatter: finiteOr(config.brushScatter, 0),
    // Texture-combine dial snapshot (percent scale: depth 0 = off, scale 100
    // = one full pattern tile per stamp; finite-checked like the jitter dials).
    textureDepth: finiteOr(config.brushTextureDepth, 0),
    textureScale: finiteOr(config.brushTextureScale, 100),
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
  const roundness = Number.isFinite(tuned.roundness) ? tuned.roundness : 1;
  const angleDeg = Number.isFinite(tuned.angleDeg) ? tuned.angleDeg : 0;
  const size = Number.isFinite(tuned.size) ? tuned.size : 12;
  const hardness = Number.isFinite(tuned.hardness) ? tuned.hardness : 0.8;
  const opacity = Number.isFinite(tuned.opacity) ? tuned.opacity : 1;
  // Pre-flow tuned entries predate the field and normalize to full ink — the
  // same "absent = legacy behavior" rule the engine applies to defaults.flow.
  const flow = typeof tuned.flow === 'number' && Number.isFinite(tuned.flow) ? tuned.flow : 1;
  // Pre-wet-edges tuned entries predate the field and normalize to off.
  const wetEdges = tuned.wetEdges === true;
  const stabilizer = Number.isFinite(tuned.stabilizer) ? tuned.stabilizer : 0;
  const taperStart = Number.isFinite(tuned.taperStart) ? tuned.taperStart : 0;
  const taperEnd = Number.isFinite(tuned.taperEnd) ? tuned.taperEnd : 0;
  return {
    brushSize: Math.round(size),
    brushOpacity: toSlider(opacity),
    brushFlow: toSlider(flow),
    brushWetEdges: wetEdges,
    brushHardness: toSlider(hardness),
    brushAntiAliased: tuned.antiAliased,
    eraserAntiAliased: tuned.antiAliased,
    brushStabilizer: Math.round(stabilizer),
    brushPressureOpacity: tuned.pressureOpacity,
    brushVelocity: tuned.velocity,
    brushTaper: toSlider(taperStart),
    brushTaperStart: toSlider(taperStart),
    brushTaperEnd: toSlider(taperEnd),
    // Texture-jitter snapshot backfill (finite-checked: pre-jitter tuned
    // entries predate these fields and normalize to 0 = off).
    brushSizeJitter: Math.round(typeof tuned.sizeJitter === 'number' && Number.isFinite(tuned.sizeJitter) ? tuned.sizeJitter : 0),
    brushAngleJitter: Math.round(typeof tuned.angleJitterDeg === 'number' && Number.isFinite(tuned.angleJitterDeg) ? tuned.angleJitterDeg : 0),
    brushScatter: Math.round(typeof tuned.scatter === 'number' && Number.isFinite(tuned.scatter) ? tuned.scatter : 0),
    // Texture-combine snapshot backfill (percent → percent: pre-texture tuned
    // entries predate these fields and normalize to off / one-tile).
    brushTextureDepth: Math.round(typeof tuned.textureDepth === 'number' && Number.isFinite(tuned.textureDepth) ? tuned.textureDepth : 0),
    brushTextureScale: Math.round(typeof tuned.textureScale === 'number' && Number.isFinite(tuned.textureScale) ? tuned.textureScale : 100),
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
    ...tipKeys(roundness, angleDeg, tuned.followDirection === true),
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

/**
 * The definition's tip with any dialed tip values riding on top — the
 * "what will this brush actually draw right now" shape for live previews
 * (the picker card thumbnail). Non-analytic (bitmap) definitions keep the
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
