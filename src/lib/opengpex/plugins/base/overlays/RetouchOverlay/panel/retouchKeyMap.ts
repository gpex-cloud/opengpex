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
 * MERCHANTABILITY or FITNESS FOR A PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 *
 * SPDX-License-Identifier: GPL-3.0-only
 */

/**
 * retouchKeyMap.ts — the retouch posture's half of the overlay key-map pair
 * (its counterpart lives in `BrushOverlay/panel/brushKeyMap`): thin typed
 * wrappers between the retouch panel's tip dials and the brush value spaces.
 * The retouch panel keeps its OWN config keys (the `retouch*` namespace) for
 * its sixteen tip dials, while the service ledger stores the full
 * `BrushTunedParams` snapshot in the retouch tool's account.
 *
 * Every conversion is TABLE-DRIVEN: the rows live in `RETOUCH_DIAL_TABLE`
 * (`core/brush/dialTable`) and each seed lambda but Spacing's is the shared
 * conversion seat also referenced by the brush posture's table, so the two
 * panels can never drift apart on what a dial means. On top of the table this
 * module owns the retouch posture's single resolver chain:
 *
 * - `resolveRetouchDialView` decides what a dial READS — an explicit config
 *   value, else the retouch account entry (only for a row whose ledger field
 *   the entry actually carries — an entry that predates a field never dialed
 *   it, so that row reads the definition), else the definition default — and
 *   feeds BOTH the panel display and `resolveRetouchTipDials` (the
 *   engine-unit dials the stroke factory consumes), so what the section
 *   shows is by construction what the stroke draws;
 * - the SAME resolver seeds every tuned-entry consumer (the pick backfill,
 *   the picker's modified dot, the section's auto-expand rule). There is
 *   deliberately no second tuned-seed path: a per-field constant fallback
 *   would silently redraw every pre-existing account entry the moment a
 *   definition-VARYING seed (spacing: 8..50 across the builtins) enters the
 *   table;
 * - `isRetouchDialShown` / `isRetouchDialEnabled` are thin wrappers over the
 * shared core availability seat (`dialAvailability` in `core/brush/dialTable`,
 * the one gating policy both postures read): the panel wraps its rows in them
 * and the resolver skips the rows they reject, so a hidden or greyed dial can
 * never reach a stroke.
 *
 * Pure data only — no React, no service access. The hook owns the write
 * choreography; the picker owns the pick choreography; the stroke factory
 * owns the stroke-time read; all three consume these conversions.
 */

import {
  RETOUCH_DIAL_TABLE,
  RETOUCH_SPACING_PERCENT_MAX,
  RETOUCH_SPACING_PERCENT_MIN,
  clampDial,
  dialAvailability,
  isDialViewModified,
  seedDialsFromDefinition,
  type BrushDialRow,
} from '@opengpex/editor/core/brush/dialTable';
import type { RetouchTipDials } from '@opengpex/editor/core/brush/strokeSampling';
import {
  craftKeysFromDefinition,
  craftKeysFromTuned,
  tunedFromCraftKeys,
} from '@opengpex/editor/plugins/base/overlays/BrushOverlay/panel/brushKeyMap';
import type { BrushDefinition, BrushTunedParams } from '@opengpex/editor/core/types/brush';
import type { BrushOverlayConfig } from '@opengpex/editor/plugins/base/overlays/BrushOverlay/protocols';
import type { RetouchOverlayConfig } from '../protocols';

// ─── Key vocabulary ────────────────────────────────────────────────────────────

/** The sixteen Brush Tip Parameters dial config keys, in section display order. */
export type RetouchTipDialKey =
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
 * A COMPLETE dial view: every tip dial carries a value — a number for the
 * fourteen sliders, a boolean for the two switches. Derived from the config
 * type so each key's value type has exactly one source of truth (and the
 * view stays assignable to the config patch shape without a cast).
 */
export type RetouchTipDialValues = {
  [K in RetouchTipDialKey]: NonNullable<RetouchOverlayConfig[K]>;
};

/** The slider dials — every tip dial whose config field is a number. */
export type RetouchTipNumericDialKey = {
  [K in RetouchTipDialKey]: NonNullable<RetouchOverlayConfig[K]> extends number ? K : never;
}[RetouchTipDialKey];

/** The switch dials (Follow, Wet Edges) — the complement of the numeric set. */
export type RetouchTipFlagDialKey = Exclude<RetouchTipDialKey, RetouchTipNumericDialKey>;

/** Per-row "displayed value sits away from the definition seed" flags. */
export type RetouchTipDialModified = Record<RetouchTipDialKey, boolean>;

/** The section's dial keys in table order (the order the dial table lists them). */
export const RETOUCH_TIP_DIAL_KEYS: readonly RetouchTipDialKey[] = RETOUCH_DIAL_TABLE.map(
  (row) => row.key as RetouchTipDialKey,
);

/**
 * The brush posture config key driving the same engine field as each retouch
 * dial — the bridge the retouch tuned snapshot composes through (the ledger
 * stores brush slider keys converted by the brush key map, so a retouch dial
 * overlays its brush twin before the conversion).
 *
 * TOTAL over the retouch key vocabulary on purpose: every retouch dial must
 * declare its bridge status, so a dial added to the vocabulary without an
 * entry here is a compile error rather than a silently mis-scaled ledger
 * write. One dial has NO brush twin — Spacing (the brush panel ships no
 * Spacing dial) — and declares it as `undefined`: the snapshot writes its
 * ledger field DIRECTLY from its slider value instead of through a brush key.
 */
export const RETOUCH_TO_BRUSH_KEY = {
  retouchSizeJitter: 'brushSizeJitter',
  retouchAngleJitter: 'brushAngleJitter',
  retouchScatter: 'brushScatter',
  retouchFlow: 'brushFlow',
  retouchTaperStart: 'brushTaperStart',
  retouchTaperEnd: 'brushTaperEnd',
  retouchTipRoundness: 'brushTipRoundness',
  retouchTipAngleDeg: 'brushTipAngleDeg',
  retouchTipFollow: 'brushTipFollow',
  retouchWetEdges: 'brushWetEdges',
  retouchTransferFlow: 'brushTransferFlow',
  retouchTransferOpacity: 'brushTransferOpacity',
  retouchTextureDepth: 'brushTextureDepth',
  retouchTextureScale: 'brushTextureScale',
  retouchNoise: 'brushNoise',
  retouchSpacing: undefined,
} as const satisfies Record<RetouchTipDialKey, keyof BrushOverlayConfig | undefined>;

/** A dial table row's key narrowed to the retouch vocabulary (the retouch table lists only retouch keys). */
function dialKey(row: BrushDialRow): RetouchTipDialKey {
  return row.key as RetouchTipDialKey;
}

// ─── Seeds and the modified dot ────────────────────────────────────────────────

/**
 * The dial values a definition ITSELF seeds (its defaults' dab dynamics,
 * flow, authored stamp spacing, taper, tip shape and deposition
 * modulations), in the same slider scales `craftKeysFromDefinition` writes
 * for the brush panel (Spacing has no brush counterpart and seeds from the
 * tip itself). This is the never-dialed view: what the resolver returns when
 * no config key and no field-carrying account entry supplies a value, and
 * the baseline the modified comparisons diff against. It is the ONLY
 * definition-seed seat — a tuned account entry is never converted into a
 * view on its own (see `resolveRetouchDialView` for why).
 */
export function retouchTipSeedFromDefinition(def: BrushDefinition): RetouchTipDialValues {
  return seedDialsFromDefinition<RetouchTipDialValues>(def, RETOUCH_DIAL_TABLE);
}

/**
 * True when a dial view sits away from the definition's own defaults — the
 * retouch posture's twin of the brush panel's `isDefinitionModified` (the
 * card's "modified" dot), expressed on the retouch key shape (the sixteen
 * tip dials; Hardness is a shared config dial, not per-definition tuned
 * state, so it stays out of the comparison). Compares the SAME rounded
 * slider values `retouchTipSeedFromDefinition` writes, so a freshly picked
 * brush whose account is absent is always pristine. The view under test is
 * whatever the caller resolved — for an account-backed view that is
 * `resolveRetouchDialView(def, undefined, tuned)`, never a hand-built seed.
 */
export function isRetouchDefinitionModified(
  view: RetouchTipDialValues,
  def: BrushDefinition,
): boolean {
  return isDialViewModified(view, def, RETOUCH_DIAL_TABLE);
}

/**
 * Per-row modified flags — the section's amber accent rule, table-driven: a
 * row lights when its DISPLAYED value differs from the definition's own seed
 * run through the same conversion, so an unset dial (displaying the tuned or
 * definition seed) reads unmodified and dialing back to the exact default
 * clears the flag.
 */
export function tipRowModified(
  view: RetouchTipDialValues,
  def: BrushDefinition,
): RetouchTipDialModified {
  const out = {} as RetouchTipDialModified;
  for (const row of RETOUCH_DIAL_TABLE) {
    out[dialKey(row)] = view[dialKey(row)] !== row.fromDefinition(def);
  }
  return out;
}

// ─── The pick backfill ─────────────────────────────────────────────────────────

/**
 * The pick backfill patch for the retouch panel when the retouch slot picks
 * `def`: every tip dial seeds through the shared resolver with the config
 * slice withheld — the brush's retouch account entry supplies the rows whose
 * ledger field it carries (this posture dialed them before), and every other
 * row (every row at all, without an entry) falls to the definition's own
 * default. The resolver's absent-field rule matters here exactly as at
 * stroke time: an entry persisted before a dial existed must not re-seed
 * that dial off a constant (a pre-Spacing Charcoal entry picks back at its
 * authored 18, not at 25). An analytic tip additionally re-seeds the
 * Hardness dial from the tip's authored hardness — the slider stays the
 * single authoritative source the stroke reads, so the pick just swaps the
 * edge feel; a bitmap tip's edge is the texture's own and the dial stays
 * untouched (and greyed).
 */
export function buildRetouchPickPatch(
  def: BrushDefinition,
  tuned: BrushTunedParams | undefined,
): Partial<RetouchOverlayConfig> {
  const patch: Partial<RetouchOverlayConfig> = {
    ...resolveRetouchDialView(def, undefined, tuned),
  };
  if (def.tip.kind === 'analytic') {
    patch.retouchHardness = Math.round(def.tip.hardness * 100);
  }
  return patch;
}

// ─── Gating (thin wrappers over the shared core seat) ─────────────────────────

/**
 * Whether the section RENDERS a dial for `def` — a thin wrapper over the
 * shared core seat (`dialAvailability`); the policy lives there, and the
 * retouch stroke resolver consumes the same seat, so a hidden dial can never
 * reach a stroke.
 */
export function isRetouchDialShown(key: RetouchTipDialKey, def: BrushDefinition): boolean {
  return dialAvailability(key, def) !== 'hidden';
}

/**
 * Whether a SHOWN dial is interactive for `def` — a thin wrapper over the
 * shared core seat (`dialAvailability`); the policy lives there, and the
 * retouch stroke resolver consumes the same seat, so a greyed dial is a
 * stroke-time no-op (the resolver skips it exactly like the panel greys it).
 */
export function isRetouchDialEnabled(key: RetouchTipDialKey, def: BrushDefinition): boolean {
  return dialAvailability(key, def) !== 'greyed';
}

// ─── The resolver chain (display == stroke by construction) ───────────────────

/**
 * The persisted config value under a tip dial key, or `undefined` when the
 * key is absent or carries a value of the wrong shape: a numeric dial needs a
 * finite number (a NaN that slipped into the persisted config must never
 * reach a range input or a stroke), a flag dial needs a literal boolean.
 */
function explicitDial(
  config: RetouchOverlayConfig | undefined,
  key: RetouchTipDialKey,
  isFlag: boolean,
): number | boolean | undefined {
  const raw = config?.[key];
  if (isFlag) return typeof raw === 'boolean' ? raw : undefined;
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
}

/**
 * What every tip dial READS, for the panel display, the stroke factory and
 * every tuned-entry consumer (the pick backfill, the picker's modified dot,
 * the section's auto-expand rule) alike. Per dial, in precedence order:
 *
 * 1. an explicit config value of the right shape (a finite number for a
 *    slider, a boolean for a switch — an explicit `false` / `0` is a real
 *    value);
 * 2. else the retouch account entry's seed — ONLY when the entry carries the
 *    row's own ledger field (`tuned[row.tunedField] !== undefined`);
 * 3. else the definition's own default.
 *
 * THE ABSENT-FIELD RULE (step 2's condition). A retouch entry written before
 * a dial existed carries no value for that dial's field, so it never dialed
 * it: the dial must read what the definition itself seeds. Every row's tuned
 * seed embeds a CONSTANT fallback for an absent field (`finiteOr(tuned.x, c)`),
 * which is harmless only while the constant happens to equal the definition
 * default. Spacing's default VARIES per definition (the builtins author 8 to
 * 50 percent of the tip diameter), so a constant fallback there would
 * silently redraw every pre-existing entry's bitmap brush at the fallback
 * spacing the moment the coverage builder started reading the dial —
 * Charcoal's authored 18 would become 25. Falling to the definition seed is
 * the rule that keeps an undialed stroke byte-identical to the authored one,
 * whatever the row. The presence test is `!== undefined` on purpose: a
 * present `false` or `0` is a dialed value and still wins, and a present
 * non-finite value is normalized inside the row's `fromTuned` (a NaN never
 * reaches a range input or a stroke).
 *
 * This is the RETOUCH posture's rule only. The brush posture's
 * `craftKeysFromTuned` keeps its constant-fallback convention: its panel has
 * no definition-varying dial seed, and its wiring is pinned verbatim.
 *
 * The result is always a complete view, so the panel never blanks and the
 * stroke factory never branches on a missing dial. A row is a "flag" when its
 * definition seed is a boolean — the same test that decides which config
 * values count as explicit.
 */
export function resolveRetouchDialView(
  def: BrushDefinition,
  config: RetouchOverlayConfig | undefined,
  tuned: BrushTunedParams | undefined,
): RetouchTipDialValues {
  const view = {} as Record<RetouchTipDialKey, number | boolean>;
  for (const row of RETOUCH_DIAL_TABLE) {
    const key = dialKey(row);
    const definitionSeed = row.fromDefinition(def);
    const explicit = explicitDial(config, key, typeof definitionSeed === 'boolean');
    if (explicit !== undefined) {
      view[key] = explicit;
    } else if (tuned && row.tunedField !== undefined && tuned[row.tunedField] !== undefined) {
      view[key] = row.fromTuned(tuned);
    } else {
      view[key] = definitionSeed;
    }
  }
  return view as RetouchTipDialValues;
}

/**
 * Typed single-field engine-dial write. `field` is a ledger field the dial
 * table names; every such field on `RetouchTipDials` holds a number or a
 * boolean, and the row's `toLibrary` lambda already produced the matching
 * kind (flags normalize through `=== true`, never a number), so the record
 * view is only a write convenience.
 */
function writeEngineDial(
  out: Partial<RetouchTipDials>,
  field: keyof BrushTunedParams,
  value: number | boolean,
): void {
  (out as Partial<Record<keyof BrushTunedParams, number | boolean>>)[field] = value;
}

/**
 * The engine-facing dials for the next coverage stroke of `def`: the dial
 * view run through each row's `toLibrary` conversion. ONLY a row the
 * definition both shows AND leaves enabled is resolved — every other field
 * stays absent, so the coverage builder rides the definition default. That is
 * exactly the "no-op for greyed rows" policy at stroke time: Roundness and
 * Angle dialed on a bitmap tip leave the tip's authored shape alone, and
 * Taper dialed on a dab brush never reaches a payload that has no taper lane.
 */
export function resolveRetouchTipDials(
  def: BrushDefinition,
  config: RetouchOverlayConfig | undefined,
  tuned: BrushTunedParams | undefined,
): RetouchTipDials {
  const view = resolveRetouchDialView(def, config, tuned);
  const out: Partial<RetouchTipDials> = {};
  for (const row of RETOUCH_DIAL_TABLE) {
    if (row.tunedField === undefined || !row.toLibrary) continue;
    const key = dialKey(row);
    if (!isRetouchDialShown(key, def) || !isRetouchDialEnabled(key, def)) continue;
    writeEngineDial(out, row.tunedField, row.toLibrary(view[key]));
  }
  // The four original dab dials are declared required on `RetouchTipDials`
  // because the dab builder reads them unconditionally, but they resolve only
  // when their rows are shown — so on the vector route they are absent here.
  // That is harmless by construction: the route is picked by the same
  // definition, and the vector builder reads only the taper / shape fields.
  return out as RetouchTipDials;
}

// ─── The tuned snapshot ────────────────────────────────────────────────────────

/**
 * Typed single-field ledger write. `K` is opaque inside, and the call site
 * pairs a row's concrete ledger field with a value of that field's type.
 */
function writeLedgerField<K extends keyof BrushTunedParams>(
  out: Partial<BrushTunedParams>,
  field: K,
  value: BrushTunedParams[K],
): void {
  out[field] = value;
}

/**
 * The full tuned snapshot a retouch dial write lands in the retouch tool's
 * account. Baseline = this brush's existing retouch entry when present,
 * else the definition's defaults (both expressed in brush slider keys via
 * the shared conversions), with EVERY retouch-owned dial overlaid from the
 * live dial view — each through its bridge status in `RETOUCH_TO_BRUSH_KEY`:
 *
 * - a BRIDGED dial (fifteen of the sixteen) overlays its brush-key twin
 *   before the brush key map converts the whole slider view, so it lands in
 *   its ledger field in the brush account's own units (the pressure-transfer
 *   pair included: `transferFlow` / `transferOpacity` in percent exactly like
 *   the brush account, flow as a 0..1 fraction, and so on);
 * - the UNBRIDGED dial (Spacing, which has no brush twin) lands in its
 *   ledger field DIRECTLY from its slider value: the slider percent IS the
 *   ledger unit, rounded and clamped to the Spacing dial's percent domain
 *   (`RETOUCH_SPACING_PERCENT_MIN` / `MAX` — the engine's stamp-spacing clamp
 *   in percent, the same bounds its engine conversion applies before the
 *   /100). The write is applied after the brush key map conversion, which
 *   rebuilds the whole ledger shape and knows nothing about the field.
 *
 * Dials the retouch panel does not own (size, opacity, the input dynamics,
 * the colour-dynamics lanes) keep their posture-local baseline instead of
 * silently resetting to defaults on every write.
 */
export function buildRetouchTunedSnapshot(params: {
  def: BrushDefinition;
  existingTuned: BrushTunedParams | undefined;
  dials: RetouchTipDialValues;
}): BrushTunedParams {
  const craft: Partial<BrushOverlayConfig> = params.existingTuned
    ? craftKeysFromTuned(params.existingTuned)
    : craftKeysFromDefinition(params.def);
  // The overlay loop writes through the brush-key bridge; the per-key value
  // types line up by construction (each bridge entry names the brush key
  // driving the same engine field), so the record view is only a write
  // convenience — the same idiom the config migration loops use.
  const overlay = craft as Record<string, number | boolean | undefined>;
  const direct: Partial<BrushTunedParams> = {};
  for (const row of RETOUCH_DIAL_TABLE) {
    const key = dialKey(row);
    const brushKey = RETOUCH_TO_BRUSH_KEY[key];
    if (brushKey !== undefined) {
      overlay[brushKey] = params.dials[key];
      continue;
    }
    // No brush twin: the dial's numeric value is already its ledger unit. An
    // unbridged row is always a slider (every flag the section shows is the
    // brush posture's own), so a non-number is not a value this branch can
    // write — and a row without a ledger field has nowhere to land.
    const value = params.dials[key];
    if (row.tunedField === undefined || typeof value !== 'number') continue;
    writeLedgerField(
      direct,
      row.tunedField,
      clampDial(Math.round(value), RETOUCH_SPACING_PERCENT_MIN, RETOUCH_SPACING_PERCENT_MAX),
    );
  }
  return { ...tunedFromCraftKeys(craft), ...direct };
}

/** The patch that resets EVERY tip dial: each config key set back to absent, so every dial re-reads its seed. */
export function retouchTipDialResetPatch(): Partial<RetouchOverlayConfig> {
  const patch: Partial<RetouchOverlayConfig> = {};
  for (const key of RETOUCH_TIP_DIAL_KEYS) {
    patch[key] = undefined;
  }
  return patch;
}
