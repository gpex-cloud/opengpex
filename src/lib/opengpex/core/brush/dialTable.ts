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
 * The declarative dial table — the single seat for how overlay dial keys
 * convert between the three brush value spaces (overlay slider units, the
 * library-unit tuned ledger and the definition defaults), sitting beside the
 * display spec table in `paramSpecs.ts` (that table owns HOW a dial is shown;
 * this one owns what a dial MEANS across the five protocol operations every
 * overlay posture implements):
 *
 * 1. seedFromDefinition — definition defaults -> slider-unit dial seed (the
 *    pick backfill, and the expected side of the modified-dot comparison);
 * 2. seedFromTuned — tuned ledger snapshot -> finite-checked dial seed (the
 *    edited-brush backfill);
 * 3. isModified — live dial view vs the definition baseline (the "modified"
 *    dot);
 * 4. snapshotFromDials — live dial view -> the tuned-ledger fields this table
 *    owns (the dial-write snapshot).
 *
 * Rows may declare a `fallback` — the dial's nullish baseline in slider
 * units. The modified-dot driver diffs a row without an explicit `viewActual`
 * lambda against that declared baseline, and the row factories derive their
 * snapshot arithmetic from the same single constant, so a baseline literal
 * exists exactly once per row. Special rows (NaN passthrough clamps,
 * asymmetric clamps, cross-key fallback chains, definition-derived baselines)
 * keep explicit lambdas with their per-row fidelity notes instead.
 *
 * Retouch rows carry one operation the brush posture does not need —
 * `toLibrary`: the slider-unit dial value in, the engine-facing library units
 * the coverage builders consume out, clamped to the same domains the Brush
 * gesture applies to the matching slider keys. The retouch stroke factory
 * runs a row's dial through it before every coverage stroke, so the value the
 * section displays is exactly the value the stroke draws. A row without a
 * `toLibrary` lambda never reaches the engine from this table (the brush
 * posture composes its engine reads in its own gesture module).
 *
 * Dependency contract: the table speaks typed dial keys and pure conversion
 * lambdas over core types only — it must never import an overlay config
 * type. Each overlay posture keeps its own typed wrapper signatures and names
 * the config type it projects the table into (the generic seed drivers), so
 * the key-shape types stay plugin-side.
 *
 * Table coverage is partial BY CONTRACT: seven brush dials (wet edges, noise,
 * the pressure-transfer pair, the color-dynamics trio) are wrapper-owned in
 * the brush posture because their per-key wiring is pinned verbatim by the
 * overlay source-contract guards; their rows live in the wrappers, not here.
 * The retouch posture's sixteen tip dials are fully table-driven (its rows
 * own the wet-edges / noise / texture / transfer conversions the brush
 * posture keeps in its wrappers, because the retouch panel has no
 * verbatim-pinned wiring). Fifteen of them have a brush-posture twin; the
 * Spacing row is the exception — the brush panel ships no Spacing dial, so
 * the retouch key map writes that row's ledger field straight from its
 * slider value.
 *
 * Per-row conversion notes carried over from the pre-table implementations:
 * - Tip-shape and dynamics seeds normalize through the analytic tip view
 *   (bitmap tips fall back to a round AA'd tip).
 * - Tuned-side seeds are finite-checked with legacy fallbacks (entries
 *   persisted by releases predating a field normalize to off / full ink /
 *   one-tile baselines).
 * - Snapshot writes keep the EXACT arithmetic of the pre-table code: raw
 *   reads without finite checks stay raw (NaN propagates), finite-checked
 *   reads stay finite-checked. `dialValue` / `dialFinite` restate that split.
 *
 * @module core/brush/dialTable
 */

import { effectiveParams, finiteOr, toSlider } from './library';
import { DEFAULT_ANALYTIC_DAB_SPACING } from './strokeSampling';
import { DAB_SPACING_MAX, DAB_SPACING_MIN } from './dab-sampler';
import type {
  BrushDefinition,
  BrushEngineMode,
  BrushTip,
  BrushTunedParams,
} from '@opengpex/editor/core/types/brush';

/**
 * The slider-unit dial view vocabulary: overlay dial keys as pure strings,
 * values in the units the panel sliders speak (percent integers, degree
 * integers, booleans). Overlay config types project into this view — every
 * dial key both postures drive is a `number | boolean | undefined` field.
 */
export type BrushDialView = Record<string, number | boolean | undefined>;

/**
 * The literal dial-key vocabulary shared by both posture tables: the twenty
 * brush posture rows plus the sixteen retouch tip rows, and — because the
 * availability seat below gates them — the seven wrapper-owned brush keys
 * (wet edges, the transfer pair, noise, the color-dynamics trio) whose
 * conversions live in the brush posture's wrappers. The union therefore
 * names every brush config dial except `brushColor` (a picker value, not a
 * dial). Typing `BrushDialRow.key` with it turns a mistyped in-table key into
 * a compile error instead of a dead row. Pure string literals — zero overlay
 * imports, so the dependency contract (key-shape types stay plugin-side) is
 * untouched; `BrushDialView` stays a plain string-keyed record because it is
 * projected from overlay config types.
 */
export type BrushDialKey =
  | 'brushSize'
  | 'brushOpacity'
  | 'brushFlow'
  | 'brushHardness'
  | 'brushAntiAliased'
  | 'eraserAntiAliased'
  | 'brushStabilizer'
  | 'brushPressureOpacity'
  | 'brushVelocity'
  | 'brushTaper'
  | 'brushTaperStart'
  | 'brushTaperEnd'
  | 'brushTipRoundness'
  | 'brushTipAngleDeg'
  | 'brushTipFollow'
  | 'brushSizeJitter'
  | 'brushAngleJitter'
  | 'brushScatter'
  | 'brushTextureDepth'
  | 'brushTextureScale'
  | 'brushWetEdges'
  | 'brushTransferFlow'
  | 'brushTransferOpacity'
  | 'brushNoise'
  | 'brushColorJitterHue'
  | 'brushColorJitterSat'
  | 'brushColorJitterBri'
  | 'retouchSizeJitter'
  | 'retouchAngleJitter'
  | 'retouchScatter'
  | 'retouchFlow'
  | 'retouchSpacing'
  | 'retouchTaperStart'
  | 'retouchTaperEnd'
  | 'retouchTipRoundness'
  | 'retouchTipAngleDeg'
  | 'retouchTipFollow'
  | 'retouchWetEdges'
  | 'retouchTransferFlow'
  | 'retouchTransferOpacity'
  | 'retouchTextureDepth'
  | 'retouchTextureScale'
  | 'retouchNoise';

/**
 * One dial's five-op protocol row: the dial key plus the conversion lambda
 * for each operation the dial participates in. A dial opts out of an
 * operation by leaving its lambda undefined (mirror dials like the retired
 * `brushTaper` key seed both spaces but never enter the modified-dot diff or
 * the tuned snapshot).
 */
export interface BrushDialRow {
  /** Overlay dial key (literal union — a mistyped key is a compile error). */
  readonly key: BrushDialKey;
  /** Tuned-ledger field this dial snapshots into; absent = never snapshots. */
  readonly tunedField?: keyof BrushTunedParams;
  /**
   * The dial's nullish baseline in slider units — what a live view without
   * the key reads as. The modified-dot driver diffs a lambda-less row
   * against this declared baseline (the same raw nullish read the explicit
   * lambdas used), and the row factories derive their snapshot arithmetic
   * from the same constant, so the baseline exists exactly once per row.
   * Rows whose reads are not plain nullish lookups (boolean === true
   * normalizations, cross-key fallback chains, definition-derived baselines)
   * keep explicit lambdas and declare no fallback; seed-only mirror rows
   * declare neither.
   */
  readonly fallback?: number | boolean;
  /** Definition baseline in slider units (pick seed + modified-dot expected side). */
  readonly fromDefinition: (def: BrushDefinition) => number | boolean;
  /** Tuned-ledger seed in slider units (finite-checked edited-brush backfill). */
  readonly fromTuned: (tuned: BrushTunedParams) => number | boolean;
  /** Live-view actual value for the modified dot; absent = driver diffs against `fallback`, or the row stays out of the diff. */
  readonly viewActual?: (view: BrushDialView, def: BrushDefinition) => number | boolean | undefined;
  /** Tuned-snapshot write; absent = dial never lands in the ledger from this row. */
  readonly snapshot?: (view: BrushDialView) => number | boolean;
  /**
   * Slider-unit dial value -> the engine-facing library units the coverage
   * builders consume (`RetouchTipDials` speaks them), clamped to the same
   * domains the Brush gesture applies to the matching slider key. Retouch
   * rows only: the retouch stroke factory resolves each row through it before
   * a coverage stroke. Absent = the row never converts for the engine from
   * this table (every brush posture row).
   */
  readonly toLibrary?: (value: number | boolean) => number | boolean;
}

/**
 * The tuned-ledger fields the dial table fills: every ledger field minus the
 * seven wrapper-owned ones (the brush posture writes those in its key map)
 * and minus `spacing` (the retouch key map writes it directly — the brush
 * table has no spacing row, so no table lambda ever fills it).
 */
export type TableTunedSnapshot = Omit<
  BrushTunedParams,
  'wetEdges' | 'noise' | 'transferFlow' | 'transferOpacity' | 'colorJitterHue' | 'colorJitterSat' | 'colorJitterBri' | 'spacing'
>;

// ─── Shared read helpers ────────────────────────────────────────────────────────

/**
 * Raw numeric dial read with a nullish fallback — NO finite checking. A
 * boolean that slipped into a numeric key keeps the legacy arithmetic
 * (false -> 0, true -> 1 through JS coercion) and a NaN propagates, exactly
 * like the pre-table reads that fed arithmetic directly.
 */
function dialValue(view: BrushDialView, key: BrushDialKey, fallback: number): number {
  return (view[key] ?? fallback) as number;
}

/** Finite-checked numeric dial read: a NaN that slipped into the persisted config normalizes to the fallback. */
function dialFinite(view: BrushDialView, key: BrushDialKey, fallback: number): number {
  return finiteOr(dialValue(view, key, fallback), fallback);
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

// ─── Shared conversion lambdas (one seat per engine field) ─────────────────────

/**
 * Definition-side seeds shared by the brush and retouch tables — the retouch
 * table mirrors the brush posture's projections so the two panels can never
 * drift apart on what a dial means.
 */
const dynamicsSizeJitterSeed = (def: BrushDefinition): number => toSlider(effectiveParams(def).dynamics.sizeJitter ?? 0);
const dynamicsAngleJitterSeed = (def: BrushDefinition): number => Math.round(effectiveParams(def).dynamics.angleJitterDeg ?? 0);
const dynamicsScatterSeed = (def: BrushDefinition): number => toSlider(effectiveParams(def).dynamics.scatter ?? 0);
/** The definition's flow seed: library fraction x 100, absent = 1 (full ink), clamped. */
const definitionFlowSeed = (def: BrushDefinition): number => toSlider(Math.min(Math.max(def.defaults.flow ?? 1, 0), 1));

/** Tuned-side seeds shared by both tables (percent-scale ledger values, finite-checked). */
const tunedSizeJitterSeed = (tuned: BrushTunedParams): number => Math.round(finiteOr(tuned.sizeJitter, 0));
const tunedAngleJitterSeed = (tuned: BrushTunedParams): number => Math.round(finiteOr(tuned.angleJitterDeg, 0));
const tunedScatterSeed = (tuned: BrushTunedParams): number => Math.round(finiteOr(tuned.scatter, 0));
/**
 * The brush posture's flow backfill trusts the ledger value verbatim; the
 * retouch posture clamps it into 0..1 first (its coverage producer reads the
 * fraction directly). The asymmetry is preserved from the pre-table code.
 */
const tunedFlowSeed = (tuned: BrushTunedParams): number => toSlider(finiteOr(tuned.flow, 1));
const retouchTunedFlowSeed = (tuned: BrushTunedParams): number =>
  toSlider(Math.min(Math.max(finiteOr(tuned.flow, 1), 0), 1));

// Per-end taper (library fractions; the slider speaks x100 integers).
const dynamicsTaperStartSeed = (def: BrushDefinition): number => toSlider(effectiveParams(def).dynamics.taperStart);
const dynamicsTaperEndSeed = (def: BrushDefinition): number => toSlider(effectiveParams(def).dynamics.taperEnd);
const tunedTaperStartSeed = (tuned: BrushTunedParams): number => toSlider(finiteOr(tuned.taperStart, 0));
const tunedTaperEndSeed = (tuned: BrushTunedParams): number => toSlider(finiteOr(tuned.taperEnd, 0));

// Tip shape (roundness as a x100 fraction, angle in degrees verbatim).
const definitionTipRoundnessSeed = (def: BrushDefinition): number => Math.round(analyticView(def.tip).roundness * 100);
const definitionTipAngleSeed = (def: BrushDefinition): number => Math.round(analyticView(def.tip).angleDeg);
const tunedTipRoundnessSeed = (tuned: BrushTunedParams): number => Math.round(finiteOr(tuned.roundness, 1) * 100);
const tunedTipAngleSeed = (tuned: BrushTunedParams): number => Math.round(finiteOr(tuned.angleDeg, 0));

// Texture combine (the definition's texture block: depth as a x100 fraction,
// scale in percent verbatim; absent block = off / one tile per stamp).
const definitionTextureDepthSeed = (def: BrushDefinition): number => Math.round((def.defaults.texture?.depth ?? 0) * 100);
const definitionTextureScaleSeed = (def: BrushDefinition): number => Math.round(def.defaults.texture?.scale ?? 100);
const tunedTextureDepthSeed = (tuned: BrushTunedParams): number => Math.round(finiteOr(tuned.textureDepth, 0));
const tunedTextureScaleSeed = (tuned: BrushTunedParams): number => Math.round(finiteOr(tuned.textureScale, 100));

// Pressure-transfer pair (the definition's dab dynamics fractions x 100,
// absent = 0 = off). These are the SAME seeds the brush posture's wrapper
// writes for its transfer keys; the retouch table owns its own rows for the
// pair because the retouch panel has no verbatim-pinned wiring. Tuned-side
// reads are percent-scale ledger values, finite-checked: entries persisted
// before the transfer fields existed normalize to off.
const dynamicsTransferFlowSeed = (def: BrushDefinition): number => toSlider(effectiveParams(def).dynamics.transferFlow ?? 0);
const dynamicsTransferOpacitySeed = (def: BrushDefinition): number => toSlider(effectiveParams(def).dynamics.transferOpacity ?? 0);
const tunedTransferFlowSeed = (tuned: BrushTunedParams): number => Math.round(finiteOr(tuned.transferFlow, 0));
const tunedTransferOpacitySeed = (tuned: BrushTunedParams): number => Math.round(finiteOr(tuned.transferOpacity, 0));

// ─── Row factories (one seat per row SHAPE) ────────────────────────────────────

/**
 * Raw unit-scale dial row: the ledger write is the dial value VERBATIM (raw
 * read, no finite check — a NaN in the live view propagates into the ledger
 * exactly as the pre-table snapshot did). The modified dot diffs through the
 * declared baseline via the driver. Rows: px sizes and integer dial values
 * that snapshot unscaled and unclamped.
 */
function rawUnitDial(
  key: BrushDialKey,
  tunedField: keyof BrushTunedParams,
  fallback: number,
  fromDefinition: (def: BrushDefinition) => number,
  fromTuned: (tuned: BrushTunedParams) => number,
): BrushDialRow {
  return {
    key,
    tunedField,
    fallback,
    fromDefinition,
    fromTuned,
    snapshot: (view) => dialValue(view, key, fallback),
  };
}

/**
 * Finite-checked unit-scale dial row: the ledger write normalizes a NaN that
 * slipped into the persisted config back to the declared baseline instead of
 * poisoning the ledger. Rows: jitter/scatter dials that snapshot unscaled
 * and unclamped.
 */
function finiteUnitDial(
  key: BrushDialKey,
  tunedField: keyof BrushTunedParams,
  fallback: number,
  fromDefinition: (def: BrushDefinition) => number,
  fromTuned: (tuned: BrushTunedParams) => number,
): BrushDialRow {
  return {
    key,
    tunedField,
    fallback,
    fromDefinition,
    fromTuned,
    snapshot: (view) => dialFinite(view, key, fallback),
  };
}

/**
 * Boolean flag dial row: only a literal `true` reads as on — absent, false
 * and numeric values all normalize off, identically for the modified dot and
 * the ledger write. No declared baseline: the normalization needs no nullish
 * fallback.
 */
function boolDial(
  key: BrushDialKey,
  tunedField: keyof BrushTunedParams,
  fromDefinition: (def: BrushDefinition) => boolean,
  fromTuned: (tuned: BrushTunedParams) => boolean,
): BrushDialRow {
  return {
    key,
    tunedField,
    fromDefinition,
    fromTuned,
    viewActual: (view) => view[key] === true,
    snapshot: (view) => view[key] === true,
  };
}

/**
 * Seed-only mirror row: seeds both spaces exactly like its twin dial but
 * carries no tuned field, never enters the modified-dot diff and never
 * snapshots — the twin row owns the ledger write (for the edge-AA pair
 * through its cross-key fallback, for the retired taper slider through the
 * split dials' fallback chains).
 */
function mirrorSeedDial(
  key: BrushDialKey,
  fromDefinition: (def: BrushDefinition) => number | boolean,
  fromTuned: (tuned: BrushTunedParams) => number | boolean,
): BrushDialRow {
  return { key, fromDefinition, fromTuned };
}

/**
 * Retouch posture row. A pass-through VIEW row: the modified dot reads the
 * live view WITHOUT a nullish baseline, so an absent key diffs as `undefined`
 * against the seed and flags modified (the retouch dial view is always
 * complete, so absence reads as "the seed patch never ran", not as a
 * baseline). It never snapshots — the section's dial writes compose through
 * the brush key map instead — but it does carry the ENGINE conversion:
 * `toLibrary` turns the slider-unit dial value into the library units the
 * coverage builders consume, clamped exactly like the Brush gesture clamps
 * the matching slider key, and `tunedField` names the ledger field the dial
 * lands in through that key map — or, for a row with no brush twin, straight
 * from the dial value (the retouch key map owns that write).
 */
function retouchDial(
  key: BrushDialKey,
  tunedField: keyof BrushTunedParams,
  fromDefinition: (def: BrushDefinition) => number | boolean,
  fromTuned: (tuned: BrushTunedParams) => number | boolean,
  toLibrary: (value: number | boolean) => number | boolean,
): BrushDialRow {
  return {
    key,
    tunedField,
    fromDefinition,
    fromTuned,
    viewActual: (view) => view[key],
    toLibrary,
  };
}

// ─── Brush posture dial table (brush + eraser shared config keys) ──────────────

/**
 * The brush/eraser posture's dial rows — twenty of the twenty-seven config
 * keys. The seven wrapper-owned dials (wet edges, noise, transfer pair,
 * color-dynamics trio) intentionally have no rows here: their per-key wiring
 * is pinned verbatim by the overlay source-contract guards, so their four
 * operations stay hand-written in the brush posture's key map.
 */
export const BRUSH_DIAL_TABLE: readonly BrushDialRow[] = [
  // Size / ink trio — library px and 0..1 fractions on the x100 slider scale.
  rawUnitDial(
    'brushSize',
    'size',
    12,
    (def) => Math.round(effectiveParams(def).size),
    (tuned) => Math.round(finiteOr(tuned.size, 12)),
  ),
  {
    key: 'brushOpacity',
    tunedField: 'opacity',
    // The declared baseline feeds the modified-dot driver; the snapshot
    // lambda below stays explicit because its raw read is load-bearing.
    fallback: 100,
    fromDefinition: (def) => toSlider(effectiveParams(def).opacity),
    fromTuned: (tuned) => toSlider(finiteOr(tuned.opacity, 1)),
    // Raw read (no finite check) — the pre-table snapshot propagated a NaN
    // opacity through the clamp, and the behavior is preserved verbatim.
    snapshot: (view) => Math.min(Math.max(dialValue(view, 'brushOpacity', 100) / 100, 0), 1),
  },
  {
    key: 'brushFlow',
    tunedField: 'flow',
    // Flow seeds exactly like opacity: library fraction x 100, absent = full
    // ink. Same raw-read NaN passthrough in the snapshot as opacity.
    fallback: 100,
    fromDefinition: definitionFlowSeed,
    fromTuned: tunedFlowSeed,
    snapshot: (view) => Math.min(Math.max(dialValue(view, 'brushFlow', 100) / 100, 0), 1),
  },
  {
    key: 'brushHardness',
    tunedField: 'hardness',
    fallback: 80,
    fromDefinition: (def) => toSlider(analyticView(def.tip).hardness),
    fromTuned: (tuned) => toSlider(finiteOr(tuned.hardness, 0.8)),
    snapshot: (view) => Math.min(Math.max(dialValue(view, 'brushHardness', 80) / 100, 0), 1),
  },
  // Edge-AA pair — both keys seed from the SAME tip flag (the panel writes
  // them together); only the brush key participates in the modified diff and
  // the tuned snapshot (the snapshot's cross-key fallback reads the eraser
  // key as the legacy fallback under the brush key).
  {
    key: 'brushAntiAliased',
    tunedField: 'antiAliased',
    fromDefinition: (def) => analyticView(def.tip).antiAliased,
    fromTuned: (tuned) => tuned.antiAliased,
    viewActual: (view) => (view.brushAntiAliased ?? true) !== false,
    // Cross-key fallback: the eraser key is the legacy fallback under the
    // brush key — not expressible as a declared baseline, so both lambdas
    // stay explicit.
    snapshot: (view) => (view.brushAntiAliased ?? view.eraserAntiAliased ?? true) !== false,
  },
  mirrorSeedDial(
    'eraserAntiAliased',
    (def) => analyticView(def.tip).antiAliased,
    (tuned) => tuned.antiAliased,
  ),
  // Dynamics integer dial (rope-model stabilizer slack, screen px).
  rawUnitDial(
    'brushStabilizer',
    'stabilizer',
    0,
    (def) => Math.round(effectiveParams(def).dynamics.stabilizer),
    (tuned) => Math.round(finiteOr(tuned.stabilizer, 0)),
  ),
  // Dynamics booleans — the definition's dynamics normalized through === true.
  boolDial(
    'brushPressureOpacity',
    'pressureOpacity',
    (def) => effectiveParams(def).dynamics.pressureOpacity,
    (tuned) => tuned.pressureOpacity,
  ),
  boolDial(
    'brushVelocity',
    'velocity',
    (def) => effectiveParams(def).dynamics.velocity,
    (tuned) => tuned.velocity,
  ),
  // Taper trio — the retired single-slider `brushTaper` key is a SEED MIRROR
  // of taperStart (both spaces write it; the modified diff and the tuned
  // snapshot ignore it), and the split dials fall back to it when absent.
  mirrorSeedDial('brushTaper', dynamicsTaperStartSeed, tunedTaperStartSeed),
  // Split dials: the retired mirror key is the cross-key fallback under each
  // split key — not expressible as a declared baseline, so the pair keeps
  // explicit lambdas.
  {
    key: 'brushTaperStart',
    tunedField: 'taperStart',
    fromDefinition: dynamicsTaperStartSeed,
    fromTuned: tunedTaperStartSeed,
    viewActual: (view) => view.brushTaperStart ?? view.brushTaper ?? 0,
    snapshot: (view) => ((view.brushTaperStart ?? view.brushTaper ?? 0) as number) / 100,
  },
  {
    key: 'brushTaperEnd',
    tunedField: 'taperEnd',
    fromDefinition: dynamicsTaperEndSeed,
    fromTuned: tunedTaperEndSeed,
    viewActual: (view) => view.brushTaperEnd ?? view.brushTaper ?? 0,
    snapshot: (view) => ((view.brushTaperEnd ?? view.brushTaper ?? 0) as number) / 100,
  },
  // Tip-shape trio — the definition tip only seeds the sliders on pick; the
  // dialed values rule afterwards. Tuned-side reads are finite-checked:
  // entries persisted before the tip fields existed normalize to a round tip
  // (a NaN slider value both crashes React and poisons the config). The
  // snapshot lambdas stay explicit: both clamps are asymmetric, so no row
  // factory matches their shape.
  {
    key: 'brushTipRoundness',
    tunedField: 'roundness',
    fallback: 100,
    fromDefinition: definitionTipRoundnessSeed,
    fromTuned: tunedTipRoundnessSeed,
    snapshot: (view) => Math.min(Math.max(dialFinite(view, 'brushTipRoundness', 100) / 100, 0.05), 1),
  },
  {
    key: 'brushTipAngleDeg',
    tunedField: 'angleDeg',
    fallback: 0,
    fromDefinition: definitionTipAngleSeed,
    fromTuned: tunedTipAngleSeed,
    snapshot: (view) => Math.min(Math.max(dialFinite(view, 'brushTipAngleDeg', 0), 0), 180),
  },
  boolDial(
    'brushTipFollow',
    'followDirection',
    (def) => analyticView(def.tip).followDirection,
    (tuned) => tuned.followDirection === true,
  ),
  // Dab-dynamics dials (slider scale: fractions x 100, angles verbatim).
  // Vector brushes carry no jitter fields — the keys default to 0 and the
  // panel hides the group for them anyway.
  finiteUnitDial(
    'brushSizeJitter',
    'sizeJitter',
    0,
    dynamicsSizeJitterSeed,
    tunedSizeJitterSeed,
  ),
  finiteUnitDial(
    'brushAngleJitter',
    'angleJitterDeg',
    0,
    dynamicsAngleJitterSeed,
    tunedAngleJitterSeed,
  ),
  finiteUnitDial(
    'brushScatter',
    'scatter',
    0,
    dynamicsScatterSeed,
    tunedScatterSeed,
  ),
  // Texture-combine dials — the definition's texture block (absent on every
  // builtin except canvas-carrying presets). The modified diff falls back to
  // the DEFINITION's own values (not a constant): a texture brush picked
  // with its defaults is pristine. Definition-derived baselines are not
  // expressible as a declared row fallback, so both rows stay fully explicit.
  {
    key: 'brushTextureDepth',
    tunedField: 'textureDepth',
    fromDefinition: definitionTextureDepthSeed,
    fromTuned: tunedTextureDepthSeed,
    viewActual: (view, def) => view.brushTextureDepth ?? definitionTextureDepthSeed(def),
    snapshot: (view) => dialFinite(view, 'brushTextureDepth', 0),
  },
  {
    key: 'brushTextureScale',
    tunedField: 'textureScale',
    fromDefinition: definitionTextureScaleSeed,
    fromTuned: tunedTextureScaleSeed,
    viewActual: (view, def) => view.brushTextureScale ?? definitionTextureScaleSeed(def),
    snapshot: (view) => dialFinite(view, 'brushTextureScale', 100),
  },
];

// ─── Retouch posture dial table (the Brush Tip Parameters section) ────────────

/**
 * Numeric narrowing for the engine conversions below: every non-flag row's
 * dial is a number, but `toLibrary` shares the flag rows' `number | boolean`
 * parameter type, so the union narrows here once instead of in each lambda.
 */
const asNumber = (value: number | boolean): number => value as number;

/**
 * The Brush gesture's inline clamp idiom (`Math.min(Math.max(v, lo), hi)`),
 * named once. Exported for the retouch key map, whose unbridged Spacing row
 * clamps its direct ledger write to the same domain as its engine conversion
 * (`RETOUCH_SPACING_PERCENT_MIN` / `RETOUCH_SPACING_PERCENT_MAX`).
 */
export const clampDial = (value: number, lo: number, hi: number): number => Math.min(Math.max(value, lo), hi);

/**
 * The Spacing dial's slider / ledger domain in PERCENT of the tip diameter:
 * the engine sampler's own stamp-spacing clamp (`DAB_SPACING_MIN` ..
 * `DAB_SPACING_MAX`) expressed in the dial's x100 units, derived from those
 * constants so the two can never drift apart. The dial floor IS the engine
 * floor — every slider position is a distinct engine value, and no position
 * is silently clamped away by the sampler (a 1% floor would have drawn
 * exactly like 2%, because the sampler lifts anything below 0.02). One seat
 * for the numbers: the row's engine conversion, the retouch key map's direct
 * ledger write and the spec table's row all speak this domain.
 */
export const RETOUCH_SPACING_PERCENT_MIN = DAB_SPACING_MIN * 100;
export const RETOUCH_SPACING_PERCENT_MAX = DAB_SPACING_MAX * 100;

/**
 * The definition's own stamp spacing as a fraction of the tip diameter: a
 * bitmap tip's authored value, the engine's fixed analytic default for an
 * analytic dab tip (which has no texture whose grain could suggest one). This
 * is the value an undialed coverage stroke draws with, so it is also the
 * Spacing dial's definition seed — it VARIES per definition, which is why the
 * retouch resolver never substitutes a constant for an account entry that
 * predates the spacing field.
 */
const authoredDabSpacing = (def: BrushDefinition): number =>
  def.tip.kind === 'bitmap' ? def.tip.spacing : DEFAULT_ANALYTIC_DAB_SPACING;

/**
 * The retouch posture's dial rows — the sixteen tip dials the Retouch
 * panel's "Brush Tip Parameters" section drives, keyed by the retouch panel's
 * OWN config keys and listed in the section's display order (the four dab
 * dynamics, stamp spacing, the two taper ends, the tip-shape trio, the
 * wet-edges switch, the pressure-transfer pair, then the remaining deposition
 * modulations). Every seed lambda but Spacing's is the SHARED seat also
 * referenced by the brush table, so a retouch stroke draws exactly what the
 * brush panel would show for the same dial; every `toLibrary` lambda applies
 * the clamp domain the Brush gesture applies to the matching slider key (the
 * Spacing domain is the retouch section's own, aligned to the engine's
 * stamp-spacing clamp — the brush panel ships no Spacing dial). The pick-patch and tuned-snapshot operations compose from
 * these seeds plus the brush posture's conversions (the section writes
 * through the brush key map), which is why no snapshot lambdas live here.
 */
export const RETOUCH_DIAL_TABLE: readonly BrushDialRow[] = [
  // Dab dynamics — per-stamp randomness and per-stamp ink. Shown for
  // dab-engine definitions only: the vector ribbon has no stamp stream.
  retouchDial('retouchSizeJitter', 'sizeJitter', dynamicsSizeJitterSeed, tunedSizeJitterSeed,
    (v) => clampDial(asNumber(v), 0, 100) / 100),
  retouchDial('retouchAngleJitter', 'angleJitterDeg', dynamicsAngleJitterSeed, tunedAngleJitterSeed,
    (v) => clampDial(asNumber(v), 0, 90)),
  retouchDial('retouchScatter', 'scatter', dynamicsScatterSeed, tunedScatterSeed,
    (v) => clampDial(asNumber(v), 0, 400) / 100),
  retouchDial('retouchFlow', 'flow', definitionFlowSeed, retouchTunedFlowSeed,
    (v) => clampDial(asNumber(v), 0, 100) / 100),
  // Stamp spacing — how far apart consecutive stamps land, as a percent of
  // the tip diameter. Dab-route only: the vector ribbon extrudes
  // continuously and has no stamp stream to space. The definition seed is
  // the tip's AUTHORED spacing (bitmap) or the engine's analytic default,
  // x 100 — it varies per definition (8..50 across the builtins), so the
  // retouch resolver falls to it whenever an account entry carries no
  // spacing field; the `fromTuned` fallback below is only ever reached by a
  // PRESENT non-finite value (a hand-edited ledger). This row has no brush
  // twin: the brush panel ships no Spacing dial, so the retouch key map
  // writes its ledger field straight from the slider percent. The clamp is
  // the ENGINE's domain in percent — the dial floor is the sampler's floor,
  // so no slider position is silently clamped away.
  retouchDial('retouchSpacing', 'spacing',
    (def) => Math.round(authoredDabSpacing(def) * 100),
    (tuned) => Math.round(finiteOr(tuned.spacing, DEFAULT_ANALYTIC_DAB_SPACING * 100)),
    (v) => clampDial(asNumber(v), RETOUCH_SPACING_PERCENT_MIN, RETOUCH_SPACING_PERCENT_MAX) / 100),
  // Per-end taper — the vector route's dialable stroke-shape lanes. Shown for
  // vector definitions only: the dab payload carries no taper fields (stamp
  // size never follows arc position).
  retouchDial('retouchTaperStart', 'taperStart', dynamicsTaperStartSeed, tunedTaperStartSeed,
    (v) => clampDial(asNumber(v), 0, 100) / 100),
  retouchDial('retouchTaperEnd', 'taperEnd', dynamicsTaperEndSeed, tunedTaperEndSeed,
    (v) => clampDial(asNumber(v), 0, 100) / 100),
  // Tip shape — both engine routes consume it on ANALYTIC tips (the dab
  // builder reads the dialed shape; the vector builder reads it on every
  // vector tip). A bitmap tip's registered texture rules its own shape, so
  // the panel greys these two rows in place for bitmap tips and the resolver
  // leaves the fields absent — the builder then rides the tip's authored
  // shape.
  retouchDial('retouchTipRoundness', 'roundness', definitionTipRoundnessSeed, tunedTipRoundnessSeed,
    (v) => clampDial(asNumber(v), 5, 100) / 100),
  retouchDial('retouchTipAngleDeg', 'angleDeg', definitionTipAngleSeed, tunedTipAngleSeed,
    (v) => clampDial(asNumber(v), 0, 180)),
  // Tangent-follow — a texture-stamp capability (discrete stamps turn
  // cleanly); the panel hides the row for analytic tips. The definition seed
  // is the tip's AUTHORED flag, NOT the brush posture's analytic-view
  // placeholder: the coverage producer carries a bitmap tip's authored
  // follow verbatim (the builtin Bristle Flat ships follow ON), so seeding
  // the placeholder `false` would read the switch OFF for a brush that
  // follows, and the next stroke would drop the authored follow. This is the
  // one seat where the two postures deliberately disagree on a definition
  // seed; the brush posture keeps its placeholder (a documented Brush-side
  // pick-backfill asymmetry).
  retouchDial('retouchTipFollow', 'followDirection',
    (def) => def.tip.followDirection,
    (tuned) => tuned.followDirection === true,
    (v) => v === true),
  // Deposition modulations — dab-route lanes (the vector ribbon has no
  // per-pixel stamp coverage to remodulate).
  retouchDial('retouchWetEdges', 'wetEdges',
    (def) => def.defaults.wetEdges === true,
    (tuned) => tuned.wetEdges === true,
    (v) => v === true),
  // Pressure-transfer pair — the dab engine's two pen-pressure responders
  // (the per-stamp FLOW rate and the accumulation CEILING). Shown for
  // dab-engine definitions only, like the deposition lanes above. The
  // definition seed is the definition's own dab dynamic (x 100 slider scale,
  // absent = 0): the coverage producer arms the lanes from it, exactly as
  // the Brush gesture's read chain falls back to the same dynamic.
  retouchDial('retouchTransferFlow', 'transferFlow', dynamicsTransferFlowSeed, tunedTransferFlowSeed,
    (v) => clampDial(asNumber(v), 0, 100) / 100),
  retouchDial('retouchTransferOpacity', 'transferOpacity', dynamicsTransferOpacitySeed, tunedTransferOpacitySeed,
    (v) => clampDial(asNumber(v), 0, 100) / 100),
  retouchDial('retouchTextureDepth', 'textureDepth', definitionTextureDepthSeed, tunedTextureDepthSeed,
    (v) => clampDial(asNumber(v), 0, 100) / 100),
  retouchDial('retouchTextureScale', 'textureScale', definitionTextureScaleSeed, tunedTextureScaleSeed,
    (v) => clampDial(asNumber(v), 10, 400)),
  // Noise seeds from the DEFINITION default — the coverage producer arms the
  // dissolve from it — unlike the brush posture, whose pick backfill seeds
  // its noise key to 0 whatever the definition says.
  retouchDial('retouchNoise', 'noise',
    (def) => Math.round((def.defaults.noise ?? 0) * 100),
    (tuned) => Math.round(finiteOr(tuned.noise, 0)),
    (v) => clampDial(asNumber(v), 0, 100) / 100),
];

// ─── Dial availability (the shared gating seat) ───────────────────────────────

/**
 * Row availability for one dial against one definition. `hidden` = the row is
 * not rendered at all; `greyed` = rendered in place but not interactive;
 * `active` = rendered and interactive.
 */
export type DialAvailability = 'hidden' | 'greyed' | 'active';

/**
 * The definition facts the availability seat reads: the rendering route and
 * which tip family the definition carries. A full `BrushDefinition` satisfies
 * this structurally; the brush panel projects its hook's two engine flags
 * (route + tip kind) into the same shape, so no posture needs to widen its
 * hook surface just to gate rows.
 */
export type DialAvailabilityDef = {
  readonly engineMode: BrushEngineMode;
  readonly tip: { readonly kind: BrushTip['kind'] };
};

/**
 * Whether a (dial, definition) pair renders active, greyed or not at all —
 * THE one gating seat both overlay postures consume.
 *
 * POLICY BASIS. Availability reflects what the definition's rendering route
 * actually CONSUMES, not what looks related: a `hidden` row has no engine
 * lane on that route (the dab stamp payload carries no taper fields, the
 * vector ribbon has no stamp stream to jitter, space or modulate), and a
 * `greyed` row's lane exists but is owned by something else — a bitmap tip's
 * registered texture rules the tip shape, so the shape sliders grey out in
 * place while the texture owns the geometry. Listing both key spellings per
 * case group is deliberate: `brushSizeJitter` and `retouchSizeJitter` share
 * one rule, so a policy change lands exactly once.
 *
 * DELIBERATE EXCLUSIONS — two gating layers stay panel-side on purpose:
 *
 * 1. POSTURE-LEVEL HIDES. This seat is strictly per-(key, definition); it
 *    cannot see which posture is asking. The eraser posture hides whole
 *    stroke-shape rows (its stamp path never reads them) and the retouch
 *    posture only ever exposes its own sixteen-key namespace — both are
 *    posture filters the panels keep applying on top of the seat's answer.
 * 2. THE DYNAMIC CROSS-DIAL GREY. The Angle dial additionally greys while
 *    the dialed Roundness sits at 100 (a fully round tip has no angle). That
 *    is a live-view rule — the seat sees only the definition, never the
 *    panel's current dial values — so the panels keep applying it.
 *
 * PARITY GUARANTEE HOOK. The retouch stroke resolver runs each row through
 * this same seat before converting, so a dial the seat hides can never reach
 * a stroke regardless of what the panel displayed; panel visibility and
 * engine consumption cannot drift apart. The brush panel applies the same
 * answers to its rows (plus its posture filters), which is why the two
 * panels agree on every shared dial family.
 *
 * Everything not cased below (size, opacity, hardness, the edge-AA pair, the
 * stabilizer, pressure opacity, the color-dynamics trio) is def-independent
 * on the routes that render it and answers `active` — the seat does not gate
 * it.
 */
export function dialAvailability(key: BrushDialKey, def: DialAvailabilityDef): DialAvailability {
  switch (key) {
    // Dab-route dials — lanes of the per-stamp stream (per-stamp ink, the
    // stamp-spacing rhythm, per-stamp randomness, coverage remodulation, the
    // pressure-transfer pair). The vector extrude has no stamp stream, so
    // the rows have no engine lane there. Spacing has no brush-twin key (the
    // brush panel ships no Spacing dial) but the same rule.
    case 'brushFlow':
    case 'retouchFlow':
    case 'retouchSpacing':
    case 'brushSizeJitter':
    case 'retouchSizeJitter':
    case 'brushAngleJitter':
    case 'retouchAngleJitter':
    case 'brushScatter':
    case 'retouchScatter':
    case 'brushWetEdges':
    case 'retouchWetEdges':
    case 'brushTransferFlow':
    case 'retouchTransferFlow':
    case 'brushTransferOpacity':
    case 'retouchTransferOpacity':
    case 'brushTextureDepth':
    case 'retouchTextureDepth':
    case 'brushTextureScale':
    case 'retouchTextureScale':
    case 'brushNoise':
    case 'retouchNoise':
      return def.engineMode === 'dab' ? 'active' : 'hidden';
    // Vector-route dials — arc-position stroke shape (per-end taper) and the
    // fast-thin/slow-thick velocity lane; both live in the extruded ribbon
    // read (`readPaintParams`), and the dab payload carries no such fields
    // (stamp size never follows arc position, and the dab engine has no
    // velocity lane).
    case 'brushTaperStart':
    case 'retouchTaperStart':
    case 'brushTaperEnd':
    case 'retouchTaperEnd':
    case 'brushVelocity':
      return def.engineMode === 'vector' ? 'active' : 'hidden';
    // Tip shape — both routes consume it on ANALYTIC tips, but a bitmap
    // tip's registered texture rules its own shape, so the sliders grey out
    // in place (the lane is owned by the texture, not absent).
    case 'brushTipRoundness':
    case 'retouchTipRoundness':
    case 'brushTipAngleDeg':
    case 'retouchTipAngleDeg':
      return def.tip.kind === 'bitmap' ? 'greyed' : 'active';
    // Tangent-follow — a texture-stamp capability (discrete stamps turn
    // cleanly); a vector pin keeps tangent-follow off and an analytic dab
    // tip is pinned bitmap-only by policy, so the row is HIDDEN for analytic
    // tips: a permanently dead control has no in-place activation path.
    case 'brushTipFollow':
    case 'retouchTipFollow':
      return def.tip.kind === 'bitmap' ? 'active' : 'hidden';
    // The retired single-slider taper key — a seed-only mirror that names no
    // rendered row anywhere; never shown.
    case 'brushTaper':
      return 'hidden';
    default:
      return 'active';
  }
}

// ─── Table-driven protocol drivers ─────────────────────────────────────────────

/**
 * Definition defaults -> slider-unit dial seed (the pick backfill's
 * table-driven half, and the modified-dot expected side). The caller names
 * the overlay view shape it projects into via V; the table guarantees every
 * row key lands with its converted value.
 */
export function seedDialsFromDefinition<V extends BrushDialView = BrushDialView>(
  def: BrushDefinition,
  table: readonly BrushDialRow[],
): V {
  const out: BrushDialView = {};
  for (const row of table) out[row.key] = row.fromDefinition(def);
  return out as V;
}

/**
 * Tuned-ledger snapshot -> finite-checked slider-unit dial seed (the
 * edited-brush backfill's table-driven half). Same projection contract as
 * `seedDialsFromDefinition`.
 */
export function seedDialsFromTuned<V extends BrushDialView = BrushDialView>(
  tuned: BrushTunedParams,
  table: readonly BrushDialRow[],
): V {
  const out: BrushDialView = {};
  for (const row of table) out[row.key] = row.fromTuned(tuned);
  return out as V;
}

/**
 * True when any diff-participating row's live dial value sits away from the
 * definition's own baseline — the "modified" dot's table-driven half. Each
 * row resolves its live value from `viewActual` when present, else from the
 * declared `fallback` baseline (the same raw nullish read the explicit
 * lambdas used); rows with neither (seed mirrors) never flag.
 */
export function isDialViewModified(
  view: BrushDialView,
  def: BrushDefinition,
  table: readonly BrushDialRow[],
): boolean {
  for (const row of table) {
    if (row.viewActual) {
      if (row.viewActual(view, def) !== row.fromDefinition(def)) return true;
    } else if (typeof row.fallback === 'number') {
      // Declared-baseline diff: numeric baselines only. Boolean baselines
      // keep explicit viewActual lambdas (their normalization is not a
      // plain nullish lookup), and baseline-less mirror rows stay out of
      // the diff entirely.
      if (dialValue(view, row.key, row.fallback) !== row.fromDefinition(def)) return true;
    }
  }
  return false;
}

/**
 * Live dial view -> the tuned-ledger fields this table owns (the dial-write
 * snapshot's table-driven half). Every row carrying both a `tunedField` and a
 * `snapshot` lambda writes exactly once, so no field is double-written even
 * when two rows share the semantics (the edge-AA pair). The seven
 * wrapper-owned ledger fields stay absent — the caller overlays them.
 */
export function tunedSnapshotFromDials(
  view: BrushDialView,
  table: readonly BrushDialRow[],
): TableTunedSnapshot {
  const out: Partial<BrushTunedParams> = {};
  for (const row of table) {
    if (!row.snapshot || row.tunedField === undefined) continue;
    writeTunedField(out, row.tunedField, row.snapshot(view));
  }
  return out as TableTunedSnapshot;
}

/**
 * Typed single-field ledger write. The generic keeps the union-keyed write
 * sound: `K` is opaque inside, and the call site passes a row's concrete
 * field paired with its converted value.
 */
function writeTunedField<K extends keyof BrushTunedParams>(
  out: Partial<BrushTunedParams>,
  field: K,
  value: BrushTunedParams[K],
): void {
  out[field] = value;
}
