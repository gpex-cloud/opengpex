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
 * Preset file import / export — the versioned JSON envelope protocol.
 *
 * An exported look travels as a v2 envelope carrying the ordered chain
 * verbatim (a compounded look merged into one state renders differently than
 * the screen). Parsing is a strict whitelist: unknown fields are dropped,
 * numbers are clamped to sane ranges, and anything structurally impossible
 * (wrong format/version, absurd curve point counts, oversized chains) rejects
 * the whole file — imported data must never reach pluginConfig unvalidated.
 * Legacy v1 envelopes (single merged `state`) are converted on import.
 *
 * @module plugins/base/drawers/AdjustmentDrawer/presets/preset-io
 */

import type {
  AdjustmentState,
  CurvePoints,
  CurvesState,
  LevelsState,
} from '@opengpex/editor/core/types/models';
import type {
  CanvasFilterCategory,
  FilterCategory,
  LayerFilterParams,
} from '@opengpex/editor/core/types/filters';
import { FILTER_CATEGORIES } from '@opengpex/editor/core/types/filters';
import { normalizeFilterParams } from '@opengpex/editor/core/layer/filters';
import { HSL_BAND_NAMES } from '@opengpex/editor/core/color/hslBands';
import type { PresetChainEntry, PresetFilterEntry, PresetGradeState } from './preset-chain';


// ─── Preset file import / export ───────────────────────────────────────────────

/** Version bound for an imported chain — more stages is garbage, not a look. */
const MAX_PRESET_CHAIN_ENTRIES = 64;
/** Version bound for an imported filter segment — more entries is garbage. */
const MAX_PRESET_FILTER_ENTRIES = 16;

/** Runtime canvas-category name whitelist for the filter segment (a look
 * never carries a retouch brush tool). */
const CANVAS_FILTER_CATEGORY_NAMES: ReadonlySet<string> = new Set(
  FILTER_CATEGORIES.filter((c) => c.surface !== 'retouch').map((c) => c.name),
);

/**
 * Every string literal a filter parameter schema may legally carry (the
 * distribution / tonal-range / sponge-mode enums). A string outside this set
 * is a typo or poison, never a value — it rejects the file instead of
 * silently normalizing into a default.
 */
const FILTER_PARAM_ENUMS: ReadonlySet<string> = new Set([
  'uniform',
  'gaussian',
  'shadows',
  'midtones',
  'highlights',
  'desaturate',
  'saturate',
]);

/**
 * Versioned envelope a custom preset travels in when exported as a JSON file.
 * `format` / `version` let a future schema change reject or migrate old files
 * instead of silently misreading them.
 *
 * Version history:
 * - v1 carried a single merged `state`; superseded by the chain-snapshot
 *   model (a compounded look merged into one state renders differently than
 *   the screen). v1 files are still imported: the state converts to a
 *   single-entry chain, which is semantically exact for what v1 stored.
 * - v2 carries the ordered `chain` verbatim, plus (optionally) the filter
 *   segment of a cross-domain look — whole-image filter entries applied as
 *   preset-owned instances. v1 files predate filters and never carry one;
 *   their semantics stay frozen.
 */
export interface GradePresetEnvelope {
  format: 'opengpex-filter-preset';
  version: 2;
  name: string;
  chain: PresetChainEntry[];
  /** Filter segment of a cross-domain look (absent on pure grade presets). */
  filters?: PresetFilterEntry[];
}

/**
 * Discriminator string every exported preset file carries. The value keeps
 * the legacy "filter-preset" spelling on purpose: it is a serialized file
 * marker, and renaming it would make this editor reject looks exported by
 * older builds. The presets themselves are grade presets.
 */
export const PRESET_FILE_FORMAT = 'opengpex-filter-preset';
/** The envelope version this editor emits. */
export const PRESET_FILE_VERSION = 2;

/**
 * Build the exact JSON text of an exported preset file from a name, a grade
 * chain, and (for a cross-domain look) the filter segment. Pure (no DOM):
 * the panel owns the browser download mechanics, and this builder is what
 * the unit tests lock. An absent or empty filter segment omits the field
 * entirely — pure grade exports stay byte-identical to the pre-look format.
 */
export function buildPresetEnvelope(
  name: string,
  chain: PresetChainEntry[],
  filters?: PresetFilterEntry[],
): string {
  const envelope: GradePresetEnvelope = {
    format: PRESET_FILE_FORMAT,
    version: PRESET_FILE_VERSION,
    name,
    chain,
    ...(filters && filters.length > 0 ? { filters } : {}),
  };
  return JSON.stringify(envelope, null, 2);
}

/**
 * Derive a canonical download filename from a preset name: a stable app
 * prefix, the ASCII slug of the preset name, and a short export timestamp
 * (YYYYMMDD) so repeated exports of the same look never collide on disk.
 * Example: "Custom Look" → `opengpex-preset-custom-look-20261122.json`.
 */
export function presetFileName(name: string, now: Date = new Date()): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const stamp = [
    String(now.getFullYear()),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
  ].join('');
  return `opengpex-preset-${slug || 'custom-look'}-${stamp}.json`;
}

/**
 * Import validation outcome. `ok: false` carries a short user-facing English
 * message; the panel renders it inline and never touches pluginConfig. The
 * success shape is always the normalized chain (a v1 file converts its single
 * state into a one-entry chain), so imports and local saves share one type.
 * A v2 file may additionally carry the parsed filter segment of a
 * cross-domain look (absent on pure grade files).
 */
export type ParsedImport =
  | { ok: true; name: string; chain: PresetChainEntry[]; filters?: PresetFilterEntry[] }
  | { ok: false; error: string };

// Per-field clamp ranges mirroring the slider grids the panels can produce.
const ADJUSTMENT_PERCENT_MIN = 0;
const ADJUSTMENT_PERCENT_MAX = 200;
const HUE_MIN = -360;
const HUE_MAX = 360;
const GAMMA_MIN = 0.1;
const GAMMA_MAX = 10;
const BALANCE_MIN = -100;
const BALANCE_MAX = 100;
// The tone / white-balance scalar sliders (temperature / tint / highlights /
// shadows) are bipolar: [-100, +100] with neutral 0 — a different domain from
// the percent pair above.
const TONE_BIPOLAR_MIN = -100;
const TONE_BIPOLAR_MAX = 100;
// Channel-mix weights are unbounded in principle (creative negative/over-unit
// weights are legal); this generous bound only blocks absurd magnitudes.
const MIX_MIN = -10;
const MIX_MAX = 10;
// The HSL mixer's per-band trio members (hue shift, saturation gain, lightness
// gain) all live on the same ±100 slider domain the panel clamps at its write
// site.
const HSL_GAIN_MIN = -100;
const HSL_GAIN_MAX = 100;
/** Maximum anchors accepted per curve — more is garbage, not a usable curve. */
const MAX_CURVE_POINTS = 64;

/**
 * The basic scalar fields a preset may carry: the percent pair, hue, and the
 * bipolar tone / white-balance quartet. `blur` / `edgeFeather` are excluded —
 * layer effects, not a color look (extraction follows the same rule).
 */
const BASIC_PRESET_FIELDS = [
  'brightness',
  'contrast',
  'saturation',
  'hueRotate',
  'temperature',
  'tint',
  'highlights',
  'shadows',
] as const;

const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

const clamp = (v: number, min: number, max: number): number => (v < min ? min : v > max ? max : v);

/**
 * Whitelist a numeric field: only finite numbers survive, clamped to
 * `[min, max]`. Returns `undefined` when the field is absent (optional) or
 * not a finite number (poisoned) — the caller distinguishes those two cases
 * when the field is required.
 */
function numField(
  src: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
): number | undefined {
  const v = src[key];
  return isFiniteNumber(v) ? clamp(v, min, max) : undefined;
}

/**
 * Whitelist one triple row (color balance axes, channel mix weights): exactly
 * three finite numbers, each clamped to `[min, max]`. Anything else (wrong
 * arity, NaN/Infinity, non-numbers) rejects the row outright.
 */
function tripleRow(
  src: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
): [number, number, number] | undefined {
  const v = src[key];
  if (!Array.isArray(v) || v.length !== 3) return undefined;
  if (!v.every(isFiniteNumber)) return undefined;
  return [clamp(v[0], min, max), clamp(v[1], min, max), clamp(v[2], min, max)];
}

/**
 * Whitelist one curve channel: a bounded list of `[x, y]` anchor pairs with
 * both coordinates clamped into `[0, 1]`. More than `MAX_CURVE_POINTS`
 * anchors, a malformed anchor, or a non-finite coordinate rejects the whole
 * channel (and therefore the envelope) — truncation could silently change a
 * hand-authored curve's shape.
 */
function curveChannel(src: Record<string, unknown>, key: string): CurvePoints | undefined {
  const v = src[key];
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length < 2 || v.length > MAX_CURVE_POINTS) return undefined;
  const pts: CurvePoints = [];
  for (const p of v) {
    if (!Array.isArray(p) || p.length !== 2 || !isFiniteNumber(p[0]) || !isFiniteNumber(p[1])) {
      return undefined;
    }
    pts.push([clamp(p[0], 0, 1), clamp(p[1], 0, 1)]);
  }
  return pts;
}

/**
 * Strictly validate and whitelisted-clone the envelope's `state` arm. Unknown
 * fields are dropped entirely, numbers are clamped into their slider ranges,
 * and any structurally invalid value (non-finite, wrong shape, absurd size)
 * rejects the whole envelope — imported data is untrusted and must never
 * reach pluginConfig unvalidated.
 *
 * Returns `null` when the state carries no recognizable grade arm at all (a
 * preset that does nothing is rejected rather than saved as a no-op card).
 */
function parsePresetState(raw: unknown): PresetGradeState | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const src = raw as Record<string, unknown>;
  const state: PresetGradeState = {};
  let hasAny = false;

  // ── adjustments: numeric subset only (blur / edgeFeather are excluded
  //    from the preset schema by the same rule extraction follows) ──
  if (src.adjustments !== undefined) {
    const a = src.adjustments;
    if (typeof a !== 'object' || a === null || Array.isArray(a)) return null;
    const armSrc = a as Record<string, unknown>;
    for (const key of BASIC_PRESET_FIELDS) {
      if (armSrc[key] === undefined) continue;
      if (!isFiniteNumber(armSrc[key])) return null;
    }
    const arm: Partial<AdjustmentState> = {};
    for (const key of BASIC_PRESET_FIELDS) {
      const [min, max] =
        key === 'hueRotate'
          ? [HUE_MIN, HUE_MAX]
          : key === 'temperature' || key === 'tint' || key === 'highlights' || key === 'shadows'
            ? [TONE_BIPOLAR_MIN, TONE_BIPOLAR_MAX]
            : [ADJUSTMENT_PERCENT_MIN, ADJUSTMENT_PERCENT_MAX];
      const v = numField(armSrc, key, min, max);
      if (v !== undefined) {
        arm[key] = v;
        hasAny = true;
      }
    }
    if (Object.keys(arm).length > 0) state.adjustments = arm;
  }

  // ── curves ──
  if (src.curves !== undefined) {
    const c = src.curves;
    if (typeof c !== 'object' || c === null || Array.isArray(c)) return null;
    const armSrc = c as Record<string, unknown>;
    const arm: CurvesState = {};
    for (const channel of ['rgb', 'red', 'green', 'blue'] as const) {
      if (armSrc[channel] === undefined) continue;
      const pts = curveChannel(armSrc, channel);
      if (!pts) return null;
      arm[channel] = pts;
      hasAny = true;
    }
    if (Object.keys(arm).length > 0) state.curves = arm;
  }

  // ── levels ──
  if (src.levels !== undefined) {
    const l = src.levels;
    if (typeof l !== 'object' || l === null || Array.isArray(l)) return null;
    const armSrc = l as Record<string, unknown>;
    for (const key of ['inputBlack', 'inputWhite', 'gamma', 'outputBlack', 'outputWhite'] as const) {
      if (armSrc[key] === undefined) continue;
      if (!isFiniteNumber(armSrc[key])) return null;
    }
    const arm: Partial<LevelsState> = {};
    for (const key of ['inputBlack', 'inputWhite', 'outputBlack', 'outputWhite'] as const) {
      const v = numField(armSrc, key, 0, 255);
      if (v !== undefined) {
        arm[key] = v;
        hasAny = true;
      }
    }
    const gamma = numField(armSrc, 'gamma', GAMMA_MIN, GAMMA_MAX);
    if (gamma !== undefined) {
      arm.gamma = gamma;
      hasAny = true;
    }
    if (Object.keys(arm).length > 0) state.levels = arm;
  }

  // ── colorBalance (preserveLuminosity is not part of the preset schema;
  //    application always writes the `true` default) ──
  if (src.colorBalance !== undefined) {
    const b = src.colorBalance;
    if (typeof b !== 'object' || b === null || Array.isArray(b)) return null;
    const armSrc = b as Record<string, unknown>;
    const arm: PresetGradeState['colorBalance'] = {};
    for (const key of ['shadows', 'midtones', 'highlights'] as const) {
      if (armSrc[key] === undefined) continue;
      const row = tripleRow(armSrc, key, BALANCE_MIN, BALANCE_MAX);
      if (!row) return null;
      arm[key] = row;
      hasAny = true;
    }
    if (Object.keys(arm).length > 0) state.colorBalance = arm;
  }

  // ── channelMix ──
  if (src.channelMix !== undefined) {
    const m = src.channelMix;
    if (typeof m !== 'object' || m === null || Array.isArray(m)) return null;
    const armSrc = m as Record<string, unknown>;
    const arm: NonNullable<PresetGradeState['channelMix']> = {};
    for (const key of ['red', 'green', 'blue', 'constant'] as const) {
      if (armSrc[key] === undefined) continue;
      const row = tripleRow(armSrc, key, MIX_MIN, MIX_MAX);
      if (!row) return null;
      arm[key] = row;
      hasAny = true;
    }
    if (Object.keys(arm).length > 0) state.channelMix = arm;
  }

  // ── hsl (colour-band mixer arm) ──
  // SPARSE by band: extraction only carries non-identity bands, each with a
  // fully-formed trio (`?? 0` fills), and application writes the arm verbatim
  // — so parsing fills absent trio members with 0 to reproduce exactly the
  // shape extraction emits, keeping the save → import → apply → re-save
  // round-trip byte-stable. The band loop follows the single band vocabulary,
  // so unknown band names cannot leak into a saved preset (they are dropped,
  // the same whitelist rule every other arm applies to unknown fields).
  if (src.hsl !== undefined) {
    const h = src.hsl;
    if (typeof h !== 'object' || h === null || Array.isArray(h)) return null;
    const armSrc = h as Record<string, unknown>;
    const arm: NonNullable<PresetGradeState['hsl']> = {};
    for (const band of HSL_BAND_NAMES) {
      if (armSrc[band] === undefined) continue;
      const trio = armSrc[band];
      if (typeof trio !== 'object' || trio === null || Array.isArray(trio)) return null;
      const trioSrc = trio as Record<string, unknown>;
      // Pre-validate every present member before filling: one non-finite
      // value poisons the whole envelope, never NaN-carries into the chain.
      for (const key of ['hue', 'saturation', 'lightness'] as const) {
        if (trioSrc[key] === undefined) continue;
        if (!isFiniteNumber(trioSrc[key])) return null;
      }
      arm[band] = {
        hue: numField(trioSrc, 'hue', HSL_GAIN_MIN, HSL_GAIN_MAX) ?? 0,
        saturation: numField(trioSrc, 'saturation', HSL_GAIN_MIN, HSL_GAIN_MAX) ?? 0,
        lightness: numField(trioSrc, 'lightness', HSL_GAIN_MIN, HSL_GAIN_MAX) ?? 0,
      };
      hasAny = true;
    }
    if (Object.keys(arm).length > 0) state.hsl = arm;
  }

  return hasAny ? state : null;
}

/**
 * Strictly validate one chain entry: its `grade` goes through the same
 * whitelist / clamping rules as a v1 state, and an optional boolean
 * `enabled` flag survives only when well-formed. Returns `null` for any
 * structurally invalid entry.
 */
function parsePresetChainEntry(raw: unknown): PresetChainEntry | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const src = raw as Record<string, unknown>;
  const grade = parsePresetState(src.grade);
  if (!grade) return null;
  const entry: PresetChainEntry = { grade, enabled: true };
  if (src.enabled !== undefined) {
    if (typeof src.enabled !== 'boolean') return null;
    entry.enabled = src.enabled;
  }
  return entry;
}

/**
 * Strictly validate an imported v2 `chain`: a bounded array of well-formed
 * entries. A chain that parses but carries no grade arm at all is rejected —
 * a preset that does nothing would only confuse.
 */
function parsePresetChain(raw: unknown): PresetChainEntry[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_PRESET_CHAIN_ENTRIES) return null;
  const chain: PresetChainEntry[] = [];
  for (const entry of raw) {
    const parsed = parsePresetChainEntry(entry);
    if (!parsed) return null;
    chain.push(parsed);
  }
  return chain;
}

/**
 * Strictly validate an imported v2 filter segment (a cross-domain look): a
 * bounded array of whole-image filter entries. Per entry: the category must
 * name a canvas-surface filter (a look never carries a retouch brush tool);
 * `enabled` may only be a boolean; every parameter value must be a finite
 * number, a boolean, or a schema enum literal — anything else (objects,
 * wrong-typed scalars, unknown strings) rejects the whole segment, the same
 * "structurally impossible rejects the file" rule the grade arms follow.
 * The stored payload then goes through `normalizeFilterParams`, which strips
 * foreign keys, clamps numbers into the category's ranges, and fills schema
 * defaults — so what lands in pluginConfig is always schema-exact.
 */
function parsePresetFilters(raw: unknown): PresetFilterEntry[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_PRESET_FILTER_ENTRIES) {
    return null;
  }
  const out: PresetFilterEntry[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return null;
    const src = item as Record<string, unknown>;
    if (typeof src.category !== 'string' || !CANVAS_FILTER_CATEGORY_NAMES.has(src.category)) {
      return null;
    }
    if (src.enabled !== undefined && typeof src.enabled !== 'boolean') return null;
    if (typeof src.params !== 'object' || src.params === null || Array.isArray(src.params)) {
      return null;
    }
    const paramsSrc = src.params as Record<string, unknown>;
    // Normalize FIRST (strips foreign keys, clamps numbers, fills schema
    // defaults), then strictly validate only the values of keys the schema
    // KEPT — a foreign key is dropped by the whitelist convention (the same
    // rule the grade arms apply to unknown fields), never a rejection; a
    // schema key carrying an object, a wrong-typed scalar, or an unknown
    // string rejects the whole segment.
    const normalized = normalizeFilterParams(
      src.category as FilterCategory,
      paramsSrc as Partial<LayerFilterParams>,
    );
    const schemaKeys = new Set(Object.keys(normalized));
    for (const [key, value] of Object.entries(paramsSrc)) {
      if (!schemaKeys.has(key)) continue;
      if (typeof value === 'number' || typeof value === 'boolean') continue;
      if (typeof value === 'string' && FILTER_PARAM_ENUMS.has(value)) continue;
      return null;
    }
    out.push({
      category: src.category as CanvasFilterCategory,
      params: normalized,
      ...(src.enabled === false ? { enabled: false as const } : {}),
    });
  }
  return out;
}

/**
 * Parse and strictly validate the text of an imported preset file. This is
 * the ONLY path imported data may take toward the custom-preset list: every
 * field is whitelisted per the preset shapes, clamped into range, and
 * anything unrecognizable rejects the file with a plain-English message.
 *
 * Version handling:
 * - v2 (current): the ordered `chain` is validated entry by entry and kept
 *   verbatim — compounding order is part of the look.
 * - v1 (legacy): the single merged `state` converts to a one-entry chain,
 *   which is exactly what a v1 file stored.
 * - Anything else (wrong format string, unknown version) is rejected.
 *
 * A file whose grade content is recognized but empty ("parses but adjusts
 * nothing") is rejected as well — saving a card that does nothing would only
 * confuse.
 */
export function parseImportedPresetEnvelope(raw: string): ParsedImport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'Not a valid preset file' };
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return { ok: false, error: 'Not a valid preset file' };
  }
  const env = parsed as Record<string, unknown>;
  if (env.format !== PRESET_FILE_FORMAT) {
    return { ok: false, error: 'Not a valid preset file' };
  }
  if (env.version !== 1 && env.version !== 2) {
    return { ok: false, error: 'Unsupported preset file version' };
  }
  let chain: PresetChainEntry[] | null;
  if (env.version === 1) {
    const state = parsePresetState(env.state);
    chain = state ? [{ grade: state, enabled: true }] : null;
  } else {
    chain = parsePresetChain(env.chain);
  }
  if (!chain) {
    return { ok: false, error: 'Preset file has no valid adjustments' };
  }
  // The filter segment is a v2 field (v1 files predate looks and their
  // semantics stay frozen). Present-but-malformed rejects the whole file —
  // importing half a look would silently change its output.
  let filters: PresetFilterEntry[] | undefined;
  if (env.version === 2 && env.filters !== undefined) {
    const parsedFilters = parsePresetFilters(env.filters);
    if (!parsedFilters) {
      return { ok: false, error: 'Preset file has invalid filter entries' };
    }
    filters = parsedFilters;
  }
  // Sanitize the name: trimmed, single-line, bounded; empty names fall back
  // to the panel's collision-aware default.
  const name =
    typeof env.name === 'string'
      ? env.name.replace(/\s+/g, ' ').trim().slice(0, 40)
      : '';
  return { ok: true, name, chain, ...(filters ? { filters } : {}) };
}

// ─── Strength interpolation ────────────────────────────────────────────────────

