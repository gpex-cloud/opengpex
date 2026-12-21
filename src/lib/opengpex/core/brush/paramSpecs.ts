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
 * The brush/eraser parameter presentation spec — the single declarative seat
 * for how every craft brush/eraser panel row is DISPLAYED: label, slider
 * travel range, step, value range, unit, power-curve mapping and
 * accessibility copy.
 *
 * Design contract (mirrors the layer-effect precedent in
 * `core/layer/effects.ts`, deliberately a SEPARATE type family — the two
 * domains stay independent until a third consumer justifies a shared
 * abstraction):
 *
 * - SLIDER DOMAIN vs VALUE DOMAIN are separate axes. `sliderMin/sliderMax/
 *   sliderStep` describe the physical `<input type="range">` travel
 *   (0..100 steps by convention). `valueMin/valueMax/unit` describe the real
 *   semantic range shown in the numeric field / read-only text (e.g. Size
 *   travels 0..100 but MEANS 1..500 px). The two are linked by an optional
 *   power curve (`curvePower`) — see the converters below.
 * - `curvePower` exists because a linear slider starves the small end for
 *   wide value ranges: with power=3, slider mid ≈ 63px of the 1..500px Size
 *   range (Photoshop/Procreate feel). Absent `curvePower` means a linear
 *   pass-through — the overwhelmingly common case.
 * - `numericField` says whether the row's right side is an EDITABLE number
 *   input (Size/Opacity/Hardness) or a READ-ONLY text readout (the rest).
 *   Disabled/greying predicates, double-click gestures and row layout are
 *   INTERACTION/LAYOUT policy and stay in the panel — this table is pure
 *   display metadata.
 * - The table is keyed by posture ('brush' | 'eraser') because the two tools
 *   are separate config namespaces (the edge-AA pair brushAntiAliased /
 *   eraserAntiAliased resolves naturally — zero mapping code).
 *
 * Every row's label / ranges / steps / units are lifted VERBATIM from the
 * hand-written JSX this table replaces — a guard test pins them so no
 * "harmless normalization" may silently change slider feel.
 *
 * @module core/brush/paramSpecs
 */

/** One NUMERIC slider row's display spec (see module doc for the axes). */
export interface BrushNumericParamSpec {
  /** Craft config key this row drives (e.g. `brushSize`). */
  readonly key: string;
  /** UI label, verbatim panel vernacular ("Size", "Smoothing", "Follow"). */
  readonly label: string;
  /** Accessible name for the native range input (newly added — the legacy
   *  JSX ranges had none; content = the label). */
  readonly ariaLabel: string;
  /** Slider travel domain (the physical range input's min/max/step). */
  readonly sliderMin: number;
  readonly sliderMax: number;
  readonly sliderStep: number;
  /** Real value domain (numeric field / readout semantics); absent = the
   *  row has no editable/clamped numeric domain (read-only readouts). */
  readonly valueMin?: number;
  readonly valueMax?: number;
  /** Unit suffix rendered after the numeric readout ("px", "%", "°"). */
  readonly unit?: string;
  /** Power-curve exponent linking slider travel to value; absent = linear. */
  readonly curvePower?: number;
  /** Right side is an editable number input (true) or read-only text. */
  readonly numericField: boolean;
}

/** One toggle row's display spec. */
export interface BrushSwitchParamSpec {
  readonly key: string;
  readonly label: string;
  readonly ariaLabel: string;
}

/**
 * The triple-posture spec table, rows in the panel's display order.
 *
 * Brush posture carries the full set (16 numeric + 5 switches, including the
 * stroke/taper/dynamics/texture groups); eraser posture is the rendered subset
 * (8 numeric + 2 switches — no stroke-shape group, no dynamics group, and
 * the edge-AA key is the eraser's own); retouch posture is the tip-shape
 * consumption subset (14 numeric + 2 switches — the dab dynamics, stamp
 * spacing, the per-end taper, the tip shape, the deposition modulations and
 * the pressure-transfer pair the retouch coverage producers read, keyed by
 * the retouch panel's own config keys, with every spec value but Spacing's
 * lifted VERBATIM from the brush posture so the two panels can never drift
 * apart on slider feel; Spacing is the one retouch-only row, because the
 * brush panel ships no Spacing dial to copy). Shared keys keep IDENTICAL
 * specs across postures (guard-tested).
 */
export const BRUSH_PARAM_SPECS: Readonly<
  Record<'brush' | 'eraser' | 'retouch', {
    numeric: readonly BrushNumericParamSpec[];
    switches: readonly BrushSwitchParamSpec[];
  }>
> = {
  brush: {
    numeric: [
      { key: 'brushSize', label: 'Size', ariaLabel: 'Size', sliderMin: 0, sliderMax: 100, sliderStep: 1, valueMin: 1, valueMax: 500, unit: 'px', curvePower: 3, numericField: true },
      { key: 'brushOpacity', label: 'Opacity', ariaLabel: 'Opacity', sliderMin: 1, sliderMax: 100, sliderStep: 1, valueMin: 1, valueMax: 100, unit: '%', numericField: true },
      { key: 'brushFlow', label: 'Flow', ariaLabel: 'Flow', sliderMin: 1, sliderMax: 100, sliderStep: 1, valueMin: 1, valueMax: 100, unit: '%', numericField: true },
      { key: 'brushHardness', label: 'Hardness', ariaLabel: 'Hardness', sliderMin: 0, sliderMax: 100, sliderStep: 1, valueMin: 0, valueMax: 100, unit: '%', numericField: true },
      { key: 'brushStabilizer', label: 'Smoothing', ariaLabel: 'Smoothing', sliderMin: 0, sliderMax: 100, sliderStep: 1, valueMin: 0, valueMax: 100, unit: '%', numericField: true },
      { key: 'brushTaperStart', label: 'Taper Start', ariaLabel: 'Taper Start', sliderMin: 0, sliderMax: 100, sliderStep: 1, valueMin: 0, valueMax: 100, unit: '%', numericField: true },
      { key: 'brushTaperEnd', label: 'Taper End', ariaLabel: 'Taper End', sliderMin: 0, sliderMax: 100, sliderStep: 1, valueMin: 0, valueMax: 100, unit: '%', numericField: true },
      { key: 'brushTipRoundness', label: 'Roundness', ariaLabel: 'Roundness', sliderMin: 5, sliderMax: 100, sliderStep: 1, valueMin: 5, valueMax: 100, unit: '%', numericField: true },
      { key: 'brushTipAngleDeg', label: 'Angle', ariaLabel: 'Angle', sliderMin: 0, sliderMax: 180, sliderStep: 1, valueMin: 0, valueMax: 180, unit: '°', numericField: true },
      { key: 'brushSizeJitter', label: 'Size Jitter', ariaLabel: 'Size Jitter', sliderMin: 0, sliderMax: 100, sliderStep: 1, unit: '%', numericField: false },
      { key: 'brushAngleJitter', label: 'Angle Jitter', ariaLabel: 'Angle Jitter', sliderMin: 0, sliderMax: 90, sliderStep: 1, unit: '°', numericField: false },
      // Scatter amplitude in percent of the diameter, following the Size-row
      // convention: the slider is always 0..100 TRAVEL and the value domain
      // carries the real range (0..400% = a 4-diameter displacement ceiling)
      // under a quadratic display curve. The sub-20% segment where texture
      // brushes live keeps fine travel resolution while the upper segment
      // reaches the spatter-grade dispersal a linear 0..100 could never
      // express (uniform-radius sampling puts the mean perpendicular offset
      // at only ~0.32 of the amplitude). valueMin/valueMax are REQUIRED on
      // this row — the display curve is skipped entirely when either bound
      // is missing and the dial degrades to a cramped linear 0..400.
      { key: 'brushScatter', label: 'Scatter', ariaLabel: 'Scatter', sliderMin: 0, sliderMax: 100, sliderStep: 1, valueMin: 0, valueMax: 400, unit: '%', numericField: false, curvePower: 2 },
      // Pressure-transfer dials (the dab engine's pen-pressure control over
      // per-stamp deposition: pen pressure pulls each stamp's flow fraction
      // and deposit level). Linear 0..100 percent readouts — slider
      // travel maps 1:1 onto the 0..100 percent value domain, so neither a
      // value domain nor a display curve applies (the same shape as the
      // Noise row: 0 = off, the sampler's byte-identity baseline). They sit
      // beside the dynamics semantically (the panel dispatches them into the
      // Dynamics group) and directly after the jitter cluster in this table.
      { key: 'brushTransferFlow', label: 'Flow', ariaLabel: 'Flow', sliderMin: 0, sliderMax: 100, sliderStep: 1, unit: '%', numericField: false },
      { key: 'brushTransferOpacity', label: 'Opacity', ariaLabel: 'Opacity', sliderMin: 0, sliderMax: 100, sliderStep: 1, unit: '%', numericField: false },
      // Color-dynamics dials (the dab engine's per-stamp colour jitter —
      // each stamp deviates from the stroke colour in hue, saturation and
      // brightness): three linear 0..100 percent
      // readouts (hue / saturation / brightness). Slider travel maps 1:1
      // onto the 0..100 percent value domain, so neither a value domain nor
      // a display curve applies (the same shape as the Noise row: 0 = off,
      // the shader's byte-identity baseline). They sit beside the transfer
      // dials semantically (the panel dispatches them into the Dynamics
      // group) and directly after the transfer pair in this table.
      { key: 'brushColorJitterHue', label: 'Hue', ariaLabel: 'Hue', sliderMin: 0, sliderMax: 100, sliderStep: 1, unit: '%', numericField: false },
      { key: 'brushColorJitterSat', label: 'Saturation', ariaLabel: 'Saturation', sliderMin: 0, sliderMax: 100, sliderStep: 1, unit: '%', numericField: false },
      { key: 'brushColorJitterBri', label: 'Brightness', ariaLabel: 'Brightness', sliderMin: 0, sliderMax: 100, sliderStep: 1, unit: '%', numericField: false },
      // Texture-combine dials (the dab engine's pattern modulation), the
      // panel's "Texture" group beside Texture Jitter. Depth is a linear
      // 0..100 percent readout (0 = off — the shader's multiply-identity
      // baseline). Scale follows the Scatter-row convention: the slider is
      // always 0..100 TRAVEL and the value domain carries the real range
      // (10..400% repeats — one tile per stamp at 100, a 4x4 tiling at 400)
      // under a quadratic display curve, so the dense-weave segment around
      // the 100% default keeps fine travel resolution. valueMin/valueMax are
      // REQUIRED on the scale row — the display curve is skipped entirely
      // when either bound is missing and the dial degrades to a linear 10..400.
      { key: 'brushTextureDepth', label: 'Depth', ariaLabel: 'Depth', sliderMin: 0, sliderMax: 100, sliderStep: 1, unit: '%', numericField: false },
      { key: 'brushTextureScale', label: 'Scale', ariaLabel: 'Scale', sliderMin: 0, sliderMax: 100, sliderStep: 1, valueMin: 10, valueMax: 400, unit: '%', numericField: false, curvePower: 2 },
      // Noise dissolve dial (the dab engine's per-pixel salt-and-pepper
      // grain, purely programmatic): a linear 0..100 percent readout —
      // slider travel maps 1:1 onto the 0..100 percent value domain, so
      // neither a value domain nor a display curve applies (the same shape
      // as the Depth row: 0 = off, the shader's byte-identity baseline).
      { key: 'brushNoise', label: 'Noise', ariaLabel: 'Noise', sliderMin: 0, sliderMax: 100, sliderStep: 1, unit: '%', numericField: false },
    ],
    switches: [
      { key: 'brushAntiAliased', label: 'Anti Alias', ariaLabel: 'Anti Alias' },
      { key: 'brushPressureOpacity', label: 'Pressure Opacity', ariaLabel: 'Pressure Opacity' },
      { key: 'brushVelocity', label: 'Velocity', ariaLabel: 'Velocity' },
      // Dab wet edges — a deposition semantic shown in the dynamics group
      // beside its sibling per-stamp dials; the panel gates the row on the
      // dab engine mode (the vector extrude has no per-pixel coverage to
      // remodulate).
      { key: 'brushWetEdges', label: 'Wet Edges', ariaLabel: 'Wet Edges' },
      { key: 'brushTipFollow', label: 'Follow', ariaLabel: 'Follow' },
    ],
  },
  eraser: {
    numeric: [
      { key: 'brushSize', label: 'Size', ariaLabel: 'Size', sliderMin: 0, sliderMax: 100, sliderStep: 1, valueMin: 1, valueMax: 500, unit: 'px', curvePower: 3, numericField: true },
      { key: 'brushOpacity', label: 'Opacity', ariaLabel: 'Opacity', sliderMin: 1, sliderMax: 100, sliderStep: 1, valueMin: 1, valueMax: 100, unit: '%', numericField: true },
      { key: 'brushHardness', label: 'Hardness', ariaLabel: 'Hardness', sliderMin: 0, sliderMax: 100, sliderStep: 1, valueMin: 0, valueMax: 100, unit: '%', numericField: true },
      { key: 'brushTipRoundness', label: 'Roundness', ariaLabel: 'Roundness', sliderMin: 5, sliderMax: 100, sliderStep: 1, valueMin: 5, valueMax: 100, unit: '%', numericField: true },
      { key: 'brushTipAngleDeg', label: 'Angle', ariaLabel: 'Angle', sliderMin: 0, sliderMax: 180, sliderStep: 1, valueMin: 0, valueMax: 180, unit: '°', numericField: true },
      { key: 'brushSizeJitter', label: 'Size Jitter', ariaLabel: 'Size Jitter', sliderMin: 0, sliderMax: 100, sliderStep: 1, unit: '%', numericField: false },
      { key: 'brushAngleJitter', label: 'Angle Jitter', ariaLabel: 'Angle Jitter', sliderMin: 0, sliderMax: 90, sliderStep: 1, unit: '°', numericField: false },
      // Scatter amplitude in percent of the diameter, following the Size-row
      // convention: the slider is always 0..100 TRAVEL and the value domain
      // carries the real range (0..400% = a 4-diameter displacement ceiling)
      // under a quadratic display curve. The sub-20% segment where texture
      // brushes live keeps fine travel resolution while the upper segment
      // reaches the spatter-grade dispersal a linear 0..100 could never
      // express (uniform-radius sampling puts the mean perpendicular offset
      // at only ~0.32 of the amplitude). valueMin/valueMax are REQUIRED on
      // this row — the display curve is skipped entirely when either bound
      // is missing and the dial degrades to a cramped linear 0..400.
      { key: 'brushScatter', label: 'Scatter', ariaLabel: 'Scatter', sliderMin: 0, sliderMax: 100, sliderStep: 1, valueMin: 0, valueMax: 400, unit: '%', numericField: false, curvePower: 2 },
    ],
    switches: [
      { key: 'eraserAntiAliased', label: 'Anti Alias', ariaLabel: 'Anti Alias' },
      { key: 'brushTipFollow', label: 'Follow', ariaLabel: 'Follow' },
    ],
  },
  // Retouch posture — the coverage consumer's dial surface (the retouch
  // panel's "Brush Tip Parameters" section). Sixteen rows (14 numeric + 2
  // switches), keyed by the retouch panel's OWN config keys (the `retouch*`
  // namespace) so the two panels' dial surfaces stay separate; every spec is
  // copied VERBATIM from the brush posture row driving the same engine field,
  // so the values a retouch stroke will draw are exactly the values the brush
  // panel would show for the same dial. Four rows carry their brush group's
  // label prefix: the two texture rows (`Texture Depth` / `Texture Scale`)
  // and the two transfer rows (`Transfer Flow` / `Transfer Opacity`), because
  // the brush panel's bare `Depth` / `Scale` / `Flow` / `Opacity` labels lean
  // on their "Texture" / "Transfer" group headers, which this flat section
  // does not have.
  // Spacing is the ONE retouch-only row: the brush panel ships no Spacing
  // dial, so there is no brush spec to copy and the row defines its own
  // linear 2..200 percent travel (the dialed value overrides the tip's
  // authored stamp spacing on the dab route).
  // No Airbrush row on purpose: it has no value chain on this panel yet.
  retouch: {
    numeric: [
      { key: 'retouchSizeJitter', label: 'Size Jitter', ariaLabel: 'Size Jitter', sliderMin: 0, sliderMax: 100, sliderStep: 1, unit: '%', numericField: false },
      { key: 'retouchAngleJitter', label: 'Angle Jitter', ariaLabel: 'Angle Jitter', sliderMin: 0, sliderMax: 90, sliderStep: 1, unit: '°', numericField: false },
      // Scatter's value domain + curve are REQUIRED (same reasoning as the
      // brush rows above): the display curve is skipped entirely when either
      // bound is missing and the dial degrades to a cramped linear 0..400.
      { key: 'retouchScatter', label: 'Scatter', ariaLabel: 'Scatter', sliderMin: 0, sliderMax: 100, sliderStep: 1, valueMin: 0, valueMax: 400, unit: '%', numericField: false, curvePower: 2 },
      { key: 'retouchFlow', label: 'Flow', ariaLabel: 'Flow', sliderMin: 1, sliderMax: 100, sliderStep: 1, valueMin: 1, valueMax: 100, unit: '%', numericField: true },
      // Stamp spacing in percent of the tip diameter: linear 2..200 with an
      // editable numeric field, like Flow. 100 = one stamp per diameter; the
      // builtins author 8 (bristle flat) .. 50 (spatter), and an analytic
      // dab tip seeds at the engine's 25.
      // The 2 floor mirrors the engine's stamp-spacing floor (`DAB_SPACING_MIN`
      // = 0.02 = 2%): a lower slider position would be clamped away by the
      // sampler and draw no differently.
      { key: 'retouchSpacing', label: 'Spacing', ariaLabel: 'Spacing', sliderMin: 2, sliderMax: 200, sliderStep: 1, valueMin: 2, valueMax: 200, unit: '%', numericField: true },
      // Per-end calligraphic entry/exit, % of the tip diameter's taper reach
      // (the vector route's stroke-shape lanes).
      { key: 'retouchTaperStart', label: 'Taper Start', ariaLabel: 'Taper Start', sliderMin: 0, sliderMax: 100, sliderStep: 1, valueMin: 0, valueMax: 100, unit: '%', numericField: true },
      { key: 'retouchTaperEnd', label: 'Taper End', ariaLabel: 'Taper End', sliderMin: 0, sliderMax: 100, sliderStep: 1, valueMin: 0, valueMax: 100, unit: '%', numericField: true },
      // Tip shape (analytic tips: the panel greys both rows in place for a
      // bitmap tip, whose registered texture rules its own shape).
      { key: 'retouchTipRoundness', label: 'Roundness', ariaLabel: 'Roundness', sliderMin: 5, sliderMax: 100, sliderStep: 1, valueMin: 5, valueMax: 100, unit: '%', numericField: true },
      { key: 'retouchTipAngleDeg', label: 'Angle', ariaLabel: 'Angle', sliderMin: 0, sliderMax: 180, sliderStep: 1, valueMin: 0, valueMax: 180, unit: '°', numericField: true },
      // Pressure-transfer pair (the dab engine's pen-pressure control over
      // the per-stamp flow rate and the accumulation ceiling): verbatim
      // brush-posture rows under the "Transfer" group prefix (this flat
      // section has no group header). They sit after the section's two
      // switch rows (Follow, Wet Edges — the panel owns that interleave) and
      // before the remaining deposition modulations.
      { key: 'retouchTransferFlow', label: 'Transfer Flow', ariaLabel: 'Transfer Flow', sliderMin: 0, sliderMax: 100, sliderStep: 1, unit: '%', numericField: false },
      { key: 'retouchTransferOpacity', label: 'Transfer Opacity', ariaLabel: 'Transfer Opacity', sliderMin: 0, sliderMax: 100, sliderStep: 1, unit: '%', numericField: false },
      // Texture-combine dials + noise dissolve (the dab route's deposition
      // modulations). The section's two switch rows render between the tip
      // shape block and these three rows (the panel owns that interleave).
      { key: 'retouchTextureDepth', label: 'Texture Depth', ariaLabel: 'Texture Depth', sliderMin: 0, sliderMax: 100, sliderStep: 1, unit: '%', numericField: false },
      { key: 'retouchTextureScale', label: 'Texture Scale', ariaLabel: 'Texture Scale', sliderMin: 0, sliderMax: 100, sliderStep: 1, valueMin: 10, valueMax: 400, unit: '%', numericField: false, curvePower: 2 },
      { key: 'retouchNoise', label: 'Noise', ariaLabel: 'Noise', sliderMin: 0, sliderMax: 100, sliderStep: 1, unit: '%', numericField: false },
    ],
    switches: [
      { key: 'retouchTipFollow', label: 'Follow', ariaLabel: 'Follow' },
      { key: 'retouchWetEdges', label: 'Wet Edges', ariaLabel: 'Wet Edges' },
    ],
  },
};

import {
  resolveParams,
  sliderToValue,
  valueToSlider,
  type ParamSpec,
  type ResolvedNumericParamSpec,
  type ResolvedSwitchParamSpec,
} from '@opengpex/editor/core/helpers/param-engine';

export { sliderToValue, valueToSlider };

/** Every craft posture the spec table serves. */
export type BrushParamPosture = 'brush' | 'eraser' | 'retouch';

/** The numeric specs of one posture, keyed by config field (panel lookups). */
export function brushNumericSpecs(posture: BrushParamPosture): Readonly<Record<string, BrushNumericParamSpec>> {
  return Object.fromEntries(BRUSH_PARAM_SPECS[posture].numeric.map((s) => [s.key, s]));
}

/** Resolves a posture's numeric and switch specs into `param-engine` UI specs. */
export function resolveBrushSpecs(posture: BrushParamPosture): {
  numeric: Readonly<Record<string, ResolvedNumericParamSpec>>;
  switches: Readonly<Record<string, ResolvedSwitchParamSpec>>;
} {
  const table = BRUSH_PARAM_SPECS[posture];
  const rawNumeric: ParamSpec<undefined>[] = table.numeric.map((s) => ({
    kind: 'numeric',
    ...s,
  }));
  const rawSwitches: ParamSpec<undefined>[] = table.switches.map((s) => ({
    kind: 'switch',
    ...s,
  }));

  const numeric = Object.fromEntries(
    resolveParams(rawNumeric, undefined).map((s) => [
      s.key,
      s as ResolvedNumericParamSpec,
    ]),
  );
  const switches = Object.fromEntries(
    resolveParams(rawSwitches, undefined).map((s) => [
      s.key,
      s as ResolvedSwitchParamSpec,
    ]),
  );

  return { numeric, switches };
}
