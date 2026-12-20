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
 * The retouch posture's four tip dials are fully table-driven.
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
import type { BrushDefinition, BrushTip, BrushTunedParams } from '@opengpex/editor/core/types/brush';

/**
 * The slider-unit dial view vocabulary: overlay dial keys as pure strings,
 * values in the units the panel sliders speak (percent integers, degree
 * integers, booleans). Overlay config types project into this view — every
 * dial key both postures drive is a `number | boolean | undefined` field.
 */
export type BrushDialView = Record<string, number | boolean | undefined>;

/**
 * The literal dial-key vocabulary shared by both posture tables: the twenty
 * brush posture rows plus the four retouch tip rows. Typing `BrushDialRow.key`
 * with it turns a mistyped in-table key into a compile error instead of a
 * dead row. Pure string literals — zero overlay imports, so the dependency
 * contract (key-shape types stay plugin-side) is untouched; `BrushDialView`
 * stays a plain string-keyed record because it is projected from overlay
 * config types.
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
  | 'retouchSizeJitter'
  | 'retouchAngleJitter'
  | 'retouchScatter'
  | 'retouchFlow';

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
}

/** The tuned-ledger fields the dial table fills (every field minus the seven wrapper-owned ledger fields). */
export type TableTunedSnapshot = Omit<
  BrushTunedParams,
  'wetEdges' | 'noise' | 'transferFlow' | 'transferOpacity' | 'colorJitterHue' | 'colorJitterSat' | 'colorJitterBri'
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
 * Pass-through view row: the modified dot reads the live view WITHOUT a
 * nullish baseline, so an absent key diffs as `undefined` against the seed
 * and flags modified (a posture whose dial view is always complete reads
 * absence as "the seed patch never ran", not as a baseline). These rows
 * never snapshot — their posture's dial writes compose through the brush
 * key map instead.
 */
function passThroughDial(
  key: BrushDialKey,
  fromDefinition: (def: BrushDefinition) => number,
  fromTuned: (tuned: BrushTunedParams) => number,
): BrushDialRow {
  return {
    key,
    fromDefinition,
    fromTuned,
    viewActual: (view) => view[key],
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
  mirrorSeedDial(
    'brushTaper',
    (def) => toSlider(effectiveParams(def).dynamics.taperStart),
    (tuned) => toSlider(finiteOr(tuned.taperStart, 0)),
  ),
  // Split dials: the retired mirror key is the cross-key fallback under each
  // split key — not expressible as a declared baseline, so the pair keeps
  // explicit lambdas.
  {
    key: 'brushTaperStart',
    tunedField: 'taperStart',
    fromDefinition: (def) => toSlider(effectiveParams(def).dynamics.taperStart),
    fromTuned: (tuned) => toSlider(finiteOr(tuned.taperStart, 0)),
    viewActual: (view) => view.brushTaperStart ?? view.brushTaper ?? 0,
    snapshot: (view) => ((view.brushTaperStart ?? view.brushTaper ?? 0) as number) / 100,
  },
  {
    key: 'brushTaperEnd',
    tunedField: 'taperEnd',
    fromDefinition: (def) => toSlider(effectiveParams(def).dynamics.taperEnd),
    fromTuned: (tuned) => toSlider(finiteOr(tuned.taperEnd, 0)),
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
    fromDefinition: (def) => Math.round(analyticView(def.tip).roundness * 100),
    fromTuned: (tuned) => Math.round(finiteOr(tuned.roundness, 1) * 100),
    snapshot: (view) => Math.min(Math.max(dialFinite(view, 'brushTipRoundness', 100) / 100, 0.05), 1),
  },
  {
    key: 'brushTipAngleDeg',
    tunedField: 'angleDeg',
    fallback: 0,
    fromDefinition: (def) => Math.round(analyticView(def.tip).angleDeg),
    fromTuned: (tuned) => Math.round(finiteOr(tuned.angleDeg, 0)),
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
    fromDefinition: (def) => Math.round((def.defaults.texture?.depth ?? 0) * 100),
    fromTuned: (tuned) => Math.round(finiteOr(tuned.textureDepth, 0)),
    viewActual: (view, def) => view.brushTextureDepth ?? Math.round((def.defaults.texture?.depth ?? 0) * 100),
    snapshot: (view) => dialFinite(view, 'brushTextureDepth', 0),
  },
  {
    key: 'brushTextureScale',
    tunedField: 'textureScale',
    fromDefinition: (def) => Math.round(def.defaults.texture?.scale ?? 100),
    fromTuned: (tuned) => Math.round(finiteOr(tuned.textureScale, 100)),
    viewActual: (view, def) => view.brushTextureScale ?? Math.round(def.defaults.texture?.scale ?? 100),
    snapshot: (view) => dialFinite(view, 'brushTextureScale', 100),
  },
];

// ─── Retouch posture dial table (the four clone-tip dials) ─────────────────────

/**
 * The retouch posture's dial rows — the four clone-tip dials the "Brush Tip
 * Parameters" section drives, keyed by the retouch panel's OWN config keys.
 * Every conversion lambda is the SHARED seat also referenced by the brush
 * table, so a retouch stroke draws exactly what the brush panel would show
 * for the same dial. The pick-patch and tuned-snapshot operations compose
 * from these seeds plus the brush posture's conversions (the section writes
 * through the brush key map), which is why no snapshot lambdas live here.
 */
export const RETOUCH_DIAL_TABLE: readonly BrushDialRow[] = [
  passThroughDial('retouchSizeJitter', dynamicsSizeJitterSeed, tunedSizeJitterSeed),
  passThroughDial('retouchAngleJitter', dynamicsAngleJitterSeed, tunedAngleJitterSeed),
  passThroughDial('retouchScatter', dynamicsScatterSeed, tunedScatterSeed),
  passThroughDial('retouchFlow', definitionFlowSeed, retouchTunedFlowSeed),
];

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
