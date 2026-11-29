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

"use client";

import React from "react";
import type {
  BrushNumericParamSpec,
  BrushSwitchParamSpec,
} from "@opengpex/editor/core/brush/paramSpecs";
import {
  sliderToValue,
  valueToSlider,
} from "@opengpex/editor/core/brush/paramSpecs";
import Switch from "@opengpex/editor/widgets/Switch";

/**
 * Spec-driven rows for the craft panels: the thin rendering twin of the
 * core `core/brush/paramSpecs.ts` table (the layer-effects precedent —
 * spec data lives in core, the craft-domain widgets live beside the
 * drawer). Every row is a native `<input type="range">` exactly like the
 * hand-written JSX it replaces: the power-curve mapping, the editable
 * numeric field vs read-only readout and the accessibility name all come
 * from the spec, while row-level layout (label width, greying tones,
 * cross-row gestures such as the taper double-click copy) stays with the
 * caller via the optional class/gesture props.
 *
 * The default class strings below are lifted VERBATIM from the legacy
 * panel JSX so the migration is pixel-identical.
 */

// Label cell — the 72px uppercase grid (wide enough for 12-char labels like
// "ANGLE JITTER" without wrapping; callers may override, e.g. the
// natural-width Pressure Opacity row).
const LABEL_BASE =
  "text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight w-18 shrink-0";

// Slider track — the inner-shadow cursor-ew-resize look. The tip-shape rows
// swap shadow-inner for the disabled cursor affordance; callers pass
// `sliderClassName` for that variant.
const SLIDER_BASE =
  "flex-1 min-w-0 h-1.5 bg-[var(--bg-stage)] rounded-full appearance-none cursor-ew-resize hover:bg-[var(--border-subtle)] transition-all border-t border-[var(--border-subtle)] border-b border-[var(--border-subtle)] shadow-inner";

// Numeric-field box (editable rows) vs read-only readout box.
const NUMBER_BOX_BASE =
  "flex items-center gap-0.5 text-right w-8 justify-end text-indigo-600 dark:text-indigo-400 font-black text-[10px] tabular-nums shrink-0";
const READOUT_BOX_BASE =
  "w-8 justify-end text-right text-indigo-600 dark:text-indigo-400 font-black text-[10px] tabular-nums shrink-0";
const NUMBER_INPUT_BASE =
  "flex-1 min-w-0 bg-transparent text-right focus:outline-none outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none";
const UNIT_BASE = "text-[8px] font-bold text-[var(--text-muted)] shrink-0";

export interface SpecSliderRowProps {
  /** The display spec for this row (from the core posture table). */
  spec: BrushNumericParamSpec;
  /** Current CONFIG value (real value domain, NOT the slider travel). */
  value: number;
  disabled?: boolean;
  /** Receives the converted CONFIG value, not the raw slider position. */
  onChange: (value: number) => void;
  /** Cross-row gesture hook (the taper double-click copy), panel-owned. */
  onDoubleClick?: () => void;
  /** Layout overrides — replace the verbatim defaults (see above). */
  rowClassName?: string;
  labelClassName?: string;
  sliderClassName?: string;
  valueBoxClassName?: string;
}

/** One spec-driven slider row: range + numeric field or read-only readout. */
export function SpecSliderRow({
  spec,
  value,
  disabled,
  onChange,
  onDoubleClick,
  rowClassName = "flex items-center gap-1 px-1",
  labelClassName = LABEL_BASE,
  sliderClassName = SLIDER_BASE,
  valueBoxClassName,
}: SpecSliderRowProps) {
  const sliderValue =
    spec.curvePower !== undefined ? valueToSlider(spec, value) : value;
  return (
    <div className={rowClassName}>
      <span className={labelClassName}>{spec.label}</span>
      <input
        type="range"
        min={spec.sliderMin}
        max={spec.sliderMax}
        step={spec.sliderStep}
        value={sliderValue}
        aria-label={spec.ariaLabel}
        disabled={disabled}
        onChange={(e) => onChange(sliderToValue(spec, Number(e.target.value)))}
        onDoubleClick={onDoubleClick}
        onMouseUp={(e) => e.currentTarget.blur()}
        onTouchEnd={(e) => e.currentTarget.blur()}
        className={sliderClassName}
      />
      {spec.numericField ? (
        <div className={valueBoxClassName ?? NUMBER_BOX_BASE}>
          <input
            type="number"
            min={spec.valueMin}
            max={spec.valueMax}
            value={value}
            aria-label={spec.ariaLabel}
            onChange={(e) => {
              // Clamp into the spec's value domain; a garbage entry falls
              // back to the domain floor (the legacy 1/0 fallbacks).
              const floor = spec.valueMin ?? spec.sliderMin;
              const ceil = spec.valueMax ?? spec.sliderMax;
              const val = Math.max(
                floor,
                Math.min(ceil, Number(e.target.value) || floor),
              );
              onChange(val);
            }}
            className={NUMBER_INPUT_BASE}
          />
          {spec.unit && <span className={UNIT_BASE}>{spec.unit}</span>}
        </div>
      ) : (
        <div className={valueBoxClassName ?? READOUT_BOX_BASE}>
          {value}
          {spec.unit}
        </div>
      )}
    </div>
  );
}

export interface SpecSwitchRowProps {
  spec: BrushSwitchParamSpec;
  checked: boolean;
  disabled?: boolean;
  onChange: (value: boolean) => void;
  /** Layout overrides — e.g. the greying tone wrappers or the natural-width
   *  Pressure Opacity label (no w-16). */
  rowClassName?: string;
  labelClassName?: string;
}

/** One spec-driven toggle row (the craft Switch, indigo active tone). */
export function SpecSwitchRow({
  spec,
  checked,
  disabled,
  onChange,
  rowClassName = "flex items-center justify-between px-1",
  labelClassName = LABEL_BASE,
}: SpecSwitchRowProps) {
  return (
    <div className={rowClassName}>
      <span className={labelClassName}>{spec.label}</span>
      <Switch
        checked={checked}
        disabled={disabled}
        onChange={onChange}
        activeColor="bg-indigo-500"
      />
    </div>
  );
}
