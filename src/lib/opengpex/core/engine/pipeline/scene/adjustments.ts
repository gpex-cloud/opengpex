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
 * adjustments.ts — `Layer.adjustMasks` (the ordered grade chain) → declarative
 * `AdjustStageDesc[]` / masked blur stages / edge-feather σ values /
 * LUT-atlas upload translation.
 *
 * CONTRACT:
 *   • One STAGE per enabled mask whose grade carries at least one non-identity
 *     colour arm, in chain (commit) order. A disabled mask, or a mask whose
 *     only effect is blur/edgeFeather, contributes no stage. An all-identity
 *     chain yields NO stages so the composite signature (which serialises
 *     these arrays) collapses back to the un-adjusted signature.
 *   • Inside a stage the arms are emitted in the fixed `basic → levels →
 *     curves → channelMix → colorBalance → hsl` order the shader evaluates
 *     them in (the `GRADE_CATEGORIES` order). A panel-written stage holds one
 *     arm; a migrated legacy stage may hold several and then reproduces the
 *     old single-pass result exactly.
 *   • The NEIGHBOURHOOD arms ride two dedicated lanes, both in mask chain
 *     order and never interleaved between grade stages:
 *       - `blur` → one `MaskedFilterStageDesc` (`amask-<mask.id>`, category
 *         `blur`, RAW σ) in `blurStages` — executed by `MaskedFilterPass`
 *         AFTER the grade bake. A mask WITHOUT any coverage term emits a
 *         MASKLESS stage (the whole-layer direct-out path); a mask WITH a
 *         coverage term (frozen selection shape and/or gradient) carries the
 *         scene `coverage` snapshot and composes through the baked coverage
 *         weight instead (the shared `isCoverageWeightStage` predicate in
 *         `MaskedFilterPass.ts` enumerates exactly this set on the bake arm
 *         and the Pass, so the two never drift);
 *       - `edgeFeather` → one σ value pushed to `edgeFeathers` — executed by
 *         `EdgeFeatherPass` (feather-all before blur-all).
 *     The blur σ bypasses `normalizeFilterParams` (the business-filter
 *     translator's 1..20 clamp) deliberately: the adjustment slider's raw
 *     value IS the dispatched σ.
 *   • Every stage that samples a tone table gets rows in ONE per-layer LUT
 *     ATLAS (`texture_2d`, `LUT_ENTRIES` × `ADJUST_LUT_ATLAS_ROWS`): row
 *     `2·i` is stage i's levels table, row `2·i+1` its curves table. The atlas
 *     id is a content hash of the per-row table ids, so identical chains on
 *     different layers share a resident texture and any table edit yields a
 *     new id (signature dirties, re-upload happens).
 *
 * @module core/gpu/scene/adjustments
 */

import type {
  AdjustmentState,
  ChannelMixState,
  ColorBalanceState,
  CurvesState,
  GradientCoverage,
  GradeState,
  HslBandsState,
  Layer,
  LevelsState,
} from '@opengpex/editor/core/types';
import type {
  AdjustmentDesc,
  AdjustStageDesc,
  MaskedFilterStageCoverage,
  MaskedFilterStageDesc,
} from './Scene';
import type { LutUpload } from '@opengpex/editor/core/engine/pipeline/IEngine';
import { buildLevelsLutData, buildCurvesLutData, LUT_ENTRIES } from './lutPlan';
import { ADJUST_MAX_STAGES } from '@opengpex/editor/core/engine/gpu/shaders/adjust';
import { HSL_BAND_NAMES } from '@opengpex/editor/core/color/hslBands';
import {
  isIdentityBasicColor,
  isIdentityCurve,
  isIdentityCurves,
  isIdentityLevels,
  isIdentityChannelMix,
  isIdentityColorBalance,
  isIdentityHslBands,
} from '@opengpex/editor/core/helpers/adjustments';

/** Rows of the per-layer LUT atlas: two tables (levels, curves) per stage. */
export const ADJUST_LUT_ATLAS_ROWS = ADJUST_MAX_STAGES * 2;

// ────────────────────────────────────────────────────────────
// Numeric canonicalization
// ────────────────────────────────────────────────────────────

/**
 * Round to 6 significant digits so double-precision jitter from React
 * re-renders (`0.499999999` vs `0.5`) never perturbs the derived `lutId` /
 * descriptor value (which would spuriously dirty the composite signature).
 */
function q(n: number): number {
  if (!Number.isFinite(n)) return 0;
  if (n === 0) return 0;
  const digits = 6;
  const magnitude = Math.pow(10, digits - Math.ceil(Math.log10(Math.abs(n))));
  return Math.round(n * magnitude) / magnitude;
}

function qTriple(t: readonly [number, number, number]): [number, number, number] {
  return [q(t[0]), q(t[1]), q(t[2])];
}

/**
 * FNV-1a 32-bit hash → base36. Deterministic, dependency-free, and stable
 * across runs — used to derive compact content ids.
 */
function hashString(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    // 32-bit FNV prime multiply (kept in uint32 range via Math.imul).
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

// ────────────────────────────────────────────────────────────
// Per-arm translation
// ────────────────────────────────────────────────────────────

interface TableRow {
  readonly lutId: string;
  readonly data: Uint16Array;
}

interface ArmTranslation {
  readonly adjustments: AdjustmentDesc[];
  readonly levelsRow?: TableRow;
  readonly curvesRow?: TableRow;
}

function translateBasic(a: AdjustmentState | undefined, out: AdjustmentDesc[]): void {
  if (!a || isIdentityBasicColor(a)) return;
  // The four P0 white-balance / tone scalars ride SPARSELY: a key is emitted
  // only when the user moved that slider (absent = 0 = identity, the same
  // partial-arm convention the basic mask itself uses). Descriptor equality
  // and the composite signature of layers untouched by the new sliders stay
  // byte-identical to the pre-P0 spelling.
  out.push({
    kind: 'basic',
    brightness: q(a.brightness ?? 100),
    contrast: q(a.contrast ?? 100),
    saturation: q(a.saturation ?? 100),
    hueRotate: q(a.hueRotate ?? 0),
    ...((a.temperature ?? 0) !== 0 ? { temperature: q(a.temperature!) } : {}),
    ...((a.tint ?? 0) !== 0 ? { tint: q(a.tint!) } : {}),
    ...((a.highlights ?? 0) !== 0 ? { highlights: q(a.highlights!) } : {}),
    ...((a.shadows ?? 0) !== 0 ? { shadows: q(a.shadows!) } : {}),
  });
}

function translateLevels(l: LevelsState | undefined, out: AdjustmentDesc[]): TableRow | undefined {
  if (!l || isIdentityLevels(l)) return undefined;
  // Member-level identity fallbacks: a PARTIAL arm (one member deviates,
  // the rest missing — the gradient-first birth's `{}` shape grows these)
  // passes the hardened identity read above, so the missing members must
  // resolve to their neutral values, never NaN.
  const canonical = {
    inputBlack: q(l.inputBlack ?? 0),
    inputWhite: q(l.inputWhite ?? 255),
    gamma: q(l.gamma ?? 1),
    outputBlack: q(l.outputBlack ?? 0),
    outputWhite: q(l.outputWhite ?? 255),
  };
  const lutId = `levels-${hashString(JSON.stringify(canonical))}`;
  out.push({ kind: 'levels', lutId });
  return { lutId, data: buildLevelsLutData(canonical) };
}

function translateCurves(c: CurvesState | undefined, out: AdjustmentDesc[]): TableRow | undefined {
  if (!c || isIdentityCurves(c)) return undefined;
  const canonical: {
    rgb?: [number, number][];
    red?: [number, number][];
    green?: [number, number][];
    blue?: [number, number][];
  } = {};
  if (!isIdentityCurve(c.rgb)) canonical.rgb = c.rgb!.map((p) => [q(p[0]), q(p[1])]);
  if (!isIdentityCurve(c.red)) canonical.red = c.red!.map((p) => [q(p[0]), q(p[1])]);
  if (!isIdentityCurve(c.green)) canonical.green = c.green!.map((p) => [q(p[0]), q(p[1])]);
  if (!isIdentityCurve(c.blue)) canonical.blue = c.blue!.map((p) => [q(p[0]), q(p[1])]);
  const lutId = `curve-${hashString(JSON.stringify(canonical))}`;
  out.push({ kind: 'curves', lutId });
  return { lutId, data: buildCurvesLutData(canonical) };
}

function translateChannelMix(m: ChannelMixState | undefined, out: AdjustmentDesc[]): void {
  if (!m || isIdentityChannelMix(m)) return;
  // Per-member identity fallbacks for PARTIAL arms (same rationale as the
  // levels translation above).
  out.push({
    kind: 'channelMix',
    matrix: [
      ...qTriple(m.red ?? [1, 0, 0]),
      ...qTriple(m.green ?? [0, 1, 0]),
      ...qTriple(m.blue ?? [0, 0, 1]),
    ],
    constant: m.constant ? qTriple(m.constant) : [0, 0, 0],
  });
}

function translateColorBalance(cb: ColorBalanceState | undefined, out: AdjustmentDesc[]): void {
  if (!cb || isIdentityColorBalance(cb)) return;
  // Per-member zero fallbacks for PARTIAL arms (same rationale as the
  // channelMix translation above).
  out.push({
    kind: 'colorBalance',
    shadows: qTriple(cb.shadows ?? [0, 0, 0]),
    midtones: qTriple(cb.midtones ?? [0, 0, 0]),
    highlights: qTriple(cb.highlights ?? [0, 0, 0]),
    preserveLuminosity: cb.preserveLuminosity,
  });
}

/**
 * HSL colour-band arm → a sparse `{kind:'hsl', bands}` descriptor: only bands
 * with at least one non-zero slider are carried (an absent trio member reads
 * 0 and is quantized as such), and an all-identity arm pushes nothing, so
 * untouched layers keep their descriptor list and composite signature
 * byte-identical. Band iteration order follows `HSL_BAND_NAMES` (the single
 * band vocabulary), which matches the packed slot order in the uniform.
 */
function translateHslBands(b: HslBandsState | undefined, out: AdjustmentDesc[]): void {
  if (!b || isIdentityHslBands(b)) return;
  const bands: { name: string; hue: number; saturation: number; lightness: number }[] = [];
  for (let i = 0; i < HSL_BAND_NAMES.length; i++) {
    const name = HSL_BAND_NAMES[i];
    const trio = b[name as keyof HslBandsState];
    const hue = trio?.hue ?? 0;
    const saturation = trio?.saturation ?? 0;
    const lightness = trio?.lightness ?? 0;
    if (hue !== 0 || saturation !== 0 || lightness !== 0) {
      bands.push({ name, hue: q(hue), saturation: q(saturation), lightness: q(lightness) });
    }
  }
  if (bands.length > 0) {
    out.push({ kind: 'hsl', bands });
  }
}

/** Translate one grade bundle's colour arms (fixed in-stage order). */
function translateGradeArms(g: GradeState): ArmTranslation {
  const adjustments: AdjustmentDesc[] = [];
  translateBasic(g.adjustments, adjustments);
  const levelsRow = translateLevels(g.levels, adjustments);
  const curvesRow = translateCurves(g.curves, adjustments);
  translateChannelMix(g.channelMix, adjustments);
  translateColorBalance(g.colorBalance, adjustments);
  translateHslBands(g.hsl, adjustments);
  return { adjustments, levelsRow, curvesRow };
}

/**
 * The frozen selection snapshot a single adjustment mask may carry (`shape`).
 */
type MaskShape = NonNullable<Layer['adjustMasks']>[number]['shape'];

/**
 * Extract a stage coverage from an adjustment mask's frozen coverage terms —
 * the SINGLE shape→coverage extraction BOTH the grade arm (`adjustStages`)
 * and the blur arm (`blurStages`) run, so a shape / feather / gradient edit
 * re-confines the two lanes identically. The returned descriptor carries
 * every term the mask has: the polygon snapshot's rings (absent when the
 * mask is shapeless or its rings are empty) and the parametric gradient
 * field verbatim (absent when the mask has none); `undefined` only when
 * NEITHER term exists — whole-layer semantics on the grade lane, the
 * maskless direct-out lane on the blur lane. This "has at least one term"
 * condition is exactly the coverage term of the shared weight predicate
 * `isCoverageWeightStage` (`MaskedFilterPass.ts`); at the blur emit point
 * the predicate's remaining terms hold by construction (disabled masks
 * never reach the loop and the stage emits with `enabled: true` behind the
 * σ≠0 gate), so a blur stage emitted with a coverage here is precisely a
 * stage the bake arm and the Pass enumerate.
 *
 * Term semantics (contracted on `AdjustmentMask`): the effective coverage is
 * the PRODUCT of the terms — rings × gradient is the selection ∩ gradient
 * composition. The mask-level `feather` belongs to the RINGS term only; a
 * gradient-only mask carries neutral edge scalars and never reads it.
 */
function maskShapeCoverage(
  shape: MaskShape,
  feather: number | undefined,
  gradient: GradientCoverage | undefined,
): MaskedFilterStageCoverage | undefined {
  const hasRings = shape !== undefined && shape.rings.length > 0;
  const rings = hasRings
    ? shape.rings.map((ring) => ring.map((p) => [p.x, p.y] as const))
    : undefined;
  if (!rings && !gradient) return undefined;
  return {
    ...(rings ? { rings } : {}),
    antiAliased: hasRings ? shape.antiAliased !== false : true,
    featherPx: hasRings ? q(feather ?? 0) : 0,
    ...(gradient ? { gradient } : {}),
  };
}

// ────────────────────────────────────────────────────────────
// Public translation
// ────────────────────────────────────────────────────────────

/** The inputs read off a `Layer` (kept minimal for test ergonomics). */
export type AdjustmentInputs = Pick<Layer, 'adjustMasks'>;

export interface LayerAdjustmentTranslation {
  adjustStages?: AdjustStageDesc[];
  adjustLutAtlasId?: string;
  /**
   * One blur stage per contributing mask, in mask chain order — executed by
   * `MaskedFilterPass` (the whole-layer direct-out path for a shapeless mask,
   * the baked-coverage compose for a shaped one). The σ is the RAW
   * adjustment value (quantized only), never clamped.
   */
  blurStages?: MaskedFilterStageDesc[];
  /**
   * One alpha-edge feather σ per contributing mask, in mask chain order —
   * executed by `EdgeFeatherPass` before the blur stages.
   */
  edgeFeathers?: number[];
  /** The per-layer LUT atlas upload (absent when no stage samples a table). */
  luts?: LutUpload[];
}

/**
 * Translate a layer's grade chain into the declarative `Scene` shapes.
 * Returns `undefined` for an empty arm so `LayerNode.adjustStages` /
 * `.blurStages` / `.edgeFeathers` stay absent (identity → no signature
 * contribution).
 *
 * Stages past `ADJUST_MAX_STAGES` are dropped from the RENDER only (the
 * document keeps them; the product cap stops the panel from creating them,
 * so this guard is for documents from a build with a higher cap).
 */
export function translateLayerAdjustments(layer: AdjustmentInputs): LayerAdjustmentTranslation {
  const stages: AdjustStageDesc[] = [];
  const blurStages: MaskedFilterStageDesc[] = [];
  const edgeFeathers: number[] = [];
  const rows: (TableRow | undefined)[] = new Array(ADJUST_LUT_ATLAS_ROWS).fill(undefined);
  let anyTable = false;

  for (const mask of layer.adjustMasks ?? []) {
    if (!mask.enabled) continue;
    const g = mask.grade;
    // The frozen selection snapshot shared by BOTH neighbourhood lanes: the
    // grade stage's confinement and the blur stage's confinement are the same
    // shape (extracted once, identically).
    const shapeCoverage = maskShapeCoverage(mask.shape, mask.feather, mask.gradient);

    if (stages.length < ADJUST_MAX_STAGES) {
      const arms = translateGradeArms(g);
      if (arms.adjustments.length > 0) {
        const i = stages.length;
        if (arms.levelsRow) { rows[2 * i] = arms.levelsRow; anyTable = true; }
        if (arms.curvesRow) { rows[2 * i + 1] = arms.curvesRow; anyTable = true; }
        stages.push(
          shapeCoverage
            ? { adjustments: arms.adjustments, coverage: shapeCoverage }
            : { adjustments: arms.adjustments },
        );
      }
    }

    // blur is a NEIGHBOURHOOD operation (not a colour adjustment) — it rides
    // the blur-stage lane. The σ bypasses `normalizeFilterParams` on purpose:
    // the adjustment slider's raw value is what MaskedFilterPass dispatches
    // (no business-filter 1..20 clamp). A mask with a frozen selection shape
    // confines the blur through the scene `coverage` snapshot (composed
    // through the baked coverage weight); a shapeless mask stays on the
    // maskless whole-layer direct-out lane.
    const a = g.adjustments;
    if (a && (a.blur ?? 0) !== 0) {
      blurStages.push({
        instanceId: `amask-${mask.id}`,
        category: 'blur',
        params: { sigma: q(a.blur) },
        enabled: true,
        ...(shapeCoverage ? { coverage: shapeCoverage } : {}),
      });
    }
    // edgeFeather is the alpha-edge feather — the feather lane's own value,
    // one σ per mask in chain order (EdgeFeatherPass feathers the layer once
    // per radius BEFORE any blur stage runs).
    const edgeFeather = a?.edgeFeather;
    if (edgeFeather !== undefined && edgeFeather !== 0) {
      edgeFeathers.push(q(edgeFeather));
    }
  }

  let adjustLutAtlasId: string | undefined;
  let luts: LutUpload[] | undefined;
  if (anyTable) {
    const rowIds = rows.map((r) => (r ? r.lutId : '-'));
    adjustLutAtlasId = `atlas-${hashString(rowIds.join('|'))}`;
    const data = new Uint16Array(LUT_ENTRIES * 4 * ADJUST_LUT_ATLAS_ROWS);
    for (let r = 0; r < ADJUST_LUT_ATLAS_ROWS; r++) {
      const row = rows[r];
      if (row) data.set(row.data, r * LUT_ENTRIES * 4);
    }
    luts = [{ lutId: adjustLutAtlasId, data, width: LUT_ENTRIES, rows: ADJUST_LUT_ATLAS_ROWS }];
  }

  return {
    adjustStages: stages.length ? stages : undefined,
    adjustLutAtlasId,
    blurStages: blurStages.length ? blurStages : undefined,
    edgeFeathers: edgeFeathers.length ? edgeFeathers : undefined,
    luts,
  };
}
