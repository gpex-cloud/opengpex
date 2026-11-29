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
 * The double-posture spec table, rows in the panel's display order.
 *
 * Brush posture carries the full set (8 numeric + 4 switches, including the
 * stroke/taper/dynamics groups); eraser posture is the rendered subset
 * (5 numeric + 2 switches — no stroke-shape group, no dynamics group, and
 * the edge-AA key is the eraser's own). Shared keys keep IDENTICAL specs
 * across postures (guard-tested).
 */
export const BRUSH_PARAM_SPECS: Readonly<
  Record<'brush' | 'eraser', {
    numeric: readonly BrushNumericParamSpec[];
    switches: readonly BrushSwitchParamSpec[];
  }>
> = {
  brush: {
    numeric: [
      { key: 'brushSize', label: 'Size', ariaLabel: 'Size', sliderMin: 0, sliderMax: 100, sliderStep: 1, valueMin: 1, valueMax: 500, unit: 'px', curvePower: 3, numericField: true },
      { key: 'brushOpacity', label: 'Opacity', ariaLabel: 'Opacity', sliderMin: 1, sliderMax: 100, sliderStep: 1, valueMin: 1, valueMax: 100, unit: '%', numericField: true },
      { key: 'brushHardness', label: 'Hardness', ariaLabel: 'Hardness', sliderMin: 0, sliderMax: 100, sliderStep: 1, valueMin: 0, valueMax: 100, unit: '%', numericField: true },
      { key: 'brushStabilizer', label: 'Smoothing', ariaLabel: 'Smoothing', sliderMin: 0, sliderMax: 100, sliderStep: 1, numericField: false },
      { key: 'brushTaperStart', label: 'Taper Start', ariaLabel: 'Taper Start', sliderMin: 0, sliderMax: 100, sliderStep: 1, unit: '%', numericField: false },
      { key: 'brushTaperEnd', label: 'Taper End', ariaLabel: 'Taper End', sliderMin: 0, sliderMax: 100, sliderStep: 1, unit: '%', numericField: false },
      { key: 'brushTipRoundness', label: 'Roundness', ariaLabel: 'Roundness', sliderMin: 5, sliderMax: 100, sliderStep: 1, unit: '%', numericField: false },
      { key: 'brushTipAngleDeg', label: 'Angle', ariaLabel: 'Angle', sliderMin: 0, sliderMax: 180, sliderStep: 1, unit: '°', numericField: false },
      { key: 'brushSizeJitter', label: 'Size Jitter', ariaLabel: 'Size Jitter', sliderMin: 0, sliderMax: 100, sliderStep: 1, unit: '%', numericField: false },
      { key: 'brushAngleJitter', label: 'Angle Jitter', ariaLabel: 'Angle Jitter', sliderMin: 0, sliderMax: 90, sliderStep: 1, unit: '°', numericField: false },
      { key: 'brushScatter', label: 'Scatter', ariaLabel: 'Scatter', sliderMin: 0, sliderMax: 100, sliderStep: 1, unit: '%', numericField: false },
    ],
    switches: [
      { key: 'brushAntiAliased', label: 'Anti Alias', ariaLabel: 'Anti Alias' },
      { key: 'brushPressureOpacity', label: 'Pressure Opacity', ariaLabel: 'Pressure Opacity' },
      { key: 'brushVelocity', label: 'Velocity', ariaLabel: 'Velocity' },
      { key: 'brushTipFollow', label: 'Follow', ariaLabel: 'Follow' },
    ],
  },
  eraser: {
    numeric: [
      { key: 'brushSize', label: 'Size', ariaLabel: 'Size', sliderMin: 0, sliderMax: 100, sliderStep: 1, valueMin: 1, valueMax: 500, unit: 'px', curvePower: 3, numericField: true },
      { key: 'brushOpacity', label: 'Opacity', ariaLabel: 'Opacity', sliderMin: 1, sliderMax: 100, sliderStep: 1, valueMin: 1, valueMax: 100, unit: '%', numericField: true },
      { key: 'brushHardness', label: 'Hardness', ariaLabel: 'Hardness', sliderMin: 0, sliderMax: 100, sliderStep: 1, valueMin: 0, valueMax: 100, unit: '%', numericField: true },
      { key: 'brushTipRoundness', label: 'Roundness', ariaLabel: 'Roundness', sliderMin: 5, sliderMax: 100, sliderStep: 1, unit: '%', numericField: false },
      { key: 'brushTipAngleDeg', label: 'Angle', ariaLabel: 'Angle', sliderMin: 0, sliderMax: 180, sliderStep: 1, unit: '°', numericField: false },
      { key: 'brushSizeJitter', label: 'Size Jitter', ariaLabel: 'Size Jitter', sliderMin: 0, sliderMax: 100, sliderStep: 1, unit: '%', numericField: false },
      { key: 'brushAngleJitter', label: 'Angle Jitter', ariaLabel: 'Angle Jitter', sliderMin: 0, sliderMax: 90, sliderStep: 1, unit: '°', numericField: false },
      { key: 'brushScatter', label: 'Scatter', ariaLabel: 'Scatter', sliderMin: 0, sliderMax: 100, sliderStep: 1, unit: '%', numericField: false },
    ],
    switches: [
      { key: 'eraserAntiAliased', label: 'Anti Alias', ariaLabel: 'Anti Alias' },
      { key: 'brushTipFollow', label: 'Follow', ariaLabel: 'Follow' },
    ],
  },
};

// ─── Slider ⇄ value converters (the power-curve seat) ────────────────────────

/**
 * Map a slider position to the spec's real value domain. Linear pass-through
 * unless the spec declares `curvePower` + a value domain, in which case the
 * travel fraction is raised to that power (finer control near the small end)
 * and stretched across [valueMin, valueMax]. Rounded to an integer — the
 * historical brush mapping the panel used before this table existed.
 */
export function sliderToValue(spec: BrushNumericParamSpec, slider: number): number {
  if (spec.curvePower === undefined || spec.valueMin === undefined || spec.valueMax === undefined) {
    return slider;
  }
  const fraction = (slider - spec.sliderMin) / (spec.sliderMax - spec.sliderMin);
  return Math.round(spec.valueMin + (spec.valueMax - spec.valueMin) * Math.pow(fraction, spec.curvePower));
}

/**
 * Inverse of {@link sliderToValue}: real value → slider travel. Rounding on
 * both sides makes the pair idempotent on the reachable value set (every
 * `sliderToValue` output maps back to its own slider position) — the guard
 * test pins exactly that fixed-point property, not a naive v→v round trip
 * (values between reachable steps, e.g. a hand-typed 499px, legitimately
 * snap to the nearest slider stop).
 */
export function valueToSlider(spec: BrushNumericParamSpec, value: number): number {
  if (spec.curvePower === undefined || spec.valueMin === undefined || spec.valueMax === undefined) {
    return value;
  }
  const fraction = (value - spec.valueMin) / (spec.valueMax - spec.valueMin);
  return Math.round(spec.sliderMin + (spec.sliderMax - spec.sliderMin) * Math.pow(fraction, 1 / spec.curvePower));
}

/** The numeric specs of one posture, keyed by config field (panel lookups). */
export function brushNumericSpecs(posture: 'brush' | 'eraser'): Readonly<Record<string, BrushNumericParamSpec>> {
  return Object.fromEntries(BRUSH_PARAM_SPECS[posture].numeric.map((s) => [s.key, s]));
}
