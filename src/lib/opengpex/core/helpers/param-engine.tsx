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

'use client';

import React, { useEffect, useRef, useState } from 'react';
import { NumberField } from '@opengpex/editor/widgets/NumberField';
import ColorSwatchRow from '@opengpex/editor/widgets/ColorSwatchRow';
import FancySvgSlider from '@opengpex/editor/widgets/FancySvgSlider';
import Switch from '@opengpex/editor/widgets/Switch';

/**
 * Stateless, domain-agnostic parameter specification, evaluation, and row
 * rendering engine.
 *
 * Holds zero domain state and zero domain registries: consumers own their own
 * parameter tables (e.g. brush postures, layer effects, marker shapes) and
 * pass them with a context to resolve specs and render standard controls.
 *
 * @module core/helpers/param-engine
 */

// ─── Declarative Spec Types (Consumer-Owned) ─────────────────────────────────

interface BaseParamSpec<C, K extends string> {
  /** Field or semantic parameter identifier consumed by the caller. */
  readonly key: K;
  /** Human-readable row label. */
  readonly label: string;
  /** Accessible name for the primary interactive control. */
  readonly ariaLabel: string;
  /** Optional visibility predicate evaluated against caller context. */
  readonly when?: (ctx: C) => boolean;
  /** Optional disabled predicate evaluated against caller context. */
  readonly disabledWhen?: (ctx: C) => boolean;
}

/** Numeric slider parameter spec (supports linear, power-curve, and dynamic bounds). */
export interface NumericParamSpec<C = unknown, K extends string = string>
  extends BaseParamSpec<C, K> {
  readonly kind: 'numeric';
  readonly sliderMin: number;
  readonly sliderMax: number | ((ctx: C) => number);
  readonly sliderStep: number;
  readonly valueMin?: number;
  readonly valueMax?: number | ((ctx: C) => number);
  readonly precision?: number;
  readonly curvePower?: number;
  readonly unit?: string;
  /** True renders an editable numeric field; false renders a read-only readout. */
  readonly numericField?: boolean;
  readonly defaultValue?: number | ((ctx: C) => number);
}

/** Boolean toggle parameter spec. */
export interface SwitchParamSpec<C = unknown, K extends string = string>
  extends BaseParamSpec<C, K> {
  readonly kind: 'switch';
  readonly defaultValue?: boolean | ((ctx: C) => boolean);
}

/** Discrete preset button-group parameter spec. */
export interface PresetParamSpec<
  T extends string | number = string | number,
  C = unknown,
  K extends string = string,
> extends BaseParamSpec<C, K> {
  readonly kind: 'preset';
  readonly presets: readonly T[];
  readonly formatOption?: (value: T) => string;
  readonly defaultValue?: T | ((ctx: C) => T);
}

/** Color swatch parameter spec (hex string value). */
export interface ColorParamSpec<C = unknown, K extends string = string>
  extends BaseParamSpec<C, K> {
  readonly kind: 'color';
  readonly defaultValue?: string | ((ctx: C) => string);
}

/** Union of all supported parameter specifications. */
export type ParamSpec<C = unknown, K extends string = string> =
  | NumericParamSpec<C, K>
  | SwitchParamSpec<C, K>
  | PresetParamSpec<string | number, C, K>
  | ColorParamSpec<C, K>;

// ─── Resolved Spec Types (Concrete, UI-Ready) ────────────────────────────────

interface ResolvedBase<K extends string> {
  readonly key: K;
  readonly label: string;
  readonly ariaLabel: string;
  readonly disabled: boolean;
}

export interface ResolvedNumericParamSpec<K extends string = string>
  extends ResolvedBase<K> {
  readonly kind: 'numeric';
  readonly sliderMin: number;
  readonly sliderMax: number;
  readonly sliderStep: number;
  readonly valueMin?: number;
  readonly valueMax?: number;
  readonly precision?: number;
  readonly curvePower?: number;
  readonly unit?: string;
  readonly numericField: boolean;
  readonly defaultValue?: number;
}

export interface ResolvedSwitchParamSpec<K extends string = string>
  extends ResolvedBase<K> {
  readonly kind: 'switch';
  readonly defaultValue?: boolean;
}

export interface ResolvedPresetParamSpec<
  T extends string | number = string | number,
  K extends string = string,
> extends ResolvedBase<K> {
  readonly kind: 'preset';
  readonly presets: readonly T[];
  readonly formatOption?: (value: T) => string;
  readonly defaultValue?: T;
}

export interface ResolvedColorParamSpec<K extends string = string>
  extends ResolvedBase<K> {
  readonly kind: 'color';
  readonly defaultValue?: string;
}

export type ResolvedParamSpec<K extends string = string> =
  | ResolvedNumericParamSpec<K>
  | ResolvedSwitchParamSpec<K>
  | ResolvedPresetParamSpec<string | number, K>
  | ResolvedColorParamSpec<K>;

// ─── Pure Numeric & Curve Helpers ────────────────────────────────────────────

/** Rounds a number to `precision` decimal places when specified. */
export function roundToPrecision(value: number, precision?: number): number {
  if (precision === undefined || precision < 0) return value;
  const factor = Math.pow(10, precision);
  return Math.round(value * factor) / factor;
}

/** Clamps a numeric value to the spec's semantic value domain (or slider bounds). */
export function clampNumericParam(
  spec: Pick<
    ResolvedNumericParamSpec,
    'sliderMin' | 'sliderMax' | 'valueMin' | 'valueMax' | 'precision'
  >,
  raw: number,
): number {
  const min = spec.valueMin ?? spec.sliderMin;
  const max = spec.valueMax ?? spec.sliderMax;
  const safeRaw = Number.isFinite(raw) ? raw : min;
  const clamped = Math.max(min, Math.min(max, safeRaw));
  return roundToPrecision(clamped, spec.precision);
}

/**
 * Maps a physical slider position into the spec's semantic value domain.
 * Linear pass-through (with optional precision rounding) unless `curvePower`
 * and a value domain are declared.
 */
export function sliderToValue(
  spec: Pick<
    ResolvedNumericParamSpec,
    | 'sliderMin'
    | 'sliderMax'
    | 'valueMin'
    | 'valueMax'
    | 'curvePower'
    | 'precision'
  >,
  slider: number,
): number {
  if (
    spec.curvePower === undefined ||
    spec.valueMin === undefined ||
    spec.valueMax === undefined
  ) {
    return roundToPrecision(slider, spec.precision);
  }
  const span = spec.sliderMax - spec.sliderMin;
  if (span <= 0) return spec.valueMin;
  const fraction = Math.max(0, Math.min(1, (slider - spec.sliderMin) / span));
  const mapped =
    spec.valueMin +
    (spec.valueMax - spec.valueMin) * Math.pow(fraction, spec.curvePower);
  return roundToPrecision(mapped, spec.precision ?? 0);
}

/**
 * Inverse of {@link sliderToValue}: maps a semantic value back to slider travel.
 */
export function valueToSlider(
  spec: Pick<
    ResolvedNumericParamSpec,
    'sliderMin' | 'sliderMax' | 'valueMin' | 'valueMax' | 'curvePower'
  >,
  value: number,
): number {
  if (
    spec.curvePower === undefined ||
    spec.valueMin === undefined ||
    spec.valueMax === undefined
  ) {
    return value;
  }
  const span = spec.valueMax - spec.valueMin;
  if (span <= 0) return spec.sliderMin;
  const fraction = Math.max(0, Math.min(1, (value - spec.valueMin) / span));
  return Math.round(
    spec.sliderMin +
      (spec.sliderMax - spec.sliderMin) * Math.pow(fraction, 1 / spec.curvePower),
  );
}

// ─── Spec Resolution ─────────────────────────────────────────────────────────

/**
 * Evaluates a consumer-owned spec list against `ctx`: filters out specs whose
 * `when` returns false, evaluates `disabledWhen`, and resolves dynamic
 * `sliderMax` / `valueMax` functions into concrete numbers.
 */
export function resolveParams<C, K extends string = string>(
  specs: readonly ParamSpec<C, K>[],
  ctx: C,
): ResolvedParamSpec<K>[] {
  const resolved: ResolvedParamSpec<K>[] = [];

  for (const spec of specs) {
    if (spec.when && !spec.when(ctx)) continue;
    const disabled = spec.disabledWhen ? spec.disabledWhen(ctx) : false;

    if (spec.kind === 'numeric') {
      const sliderMax =
        typeof spec.sliderMax === 'function'
          ? spec.sliderMax(ctx)
          : spec.sliderMax;
      const valueMax =
        typeof spec.valueMax === 'function'
          ? spec.valueMax(ctx)
          : spec.valueMax;
      const defaultValue =
        typeof spec.defaultValue === 'function'
          ? spec.defaultValue(ctx)
          : spec.defaultValue;

      resolved.push({
        kind: 'numeric',
        key: spec.key,
        label: spec.label,
        ariaLabel: spec.ariaLabel,
        disabled,
        sliderMin: spec.sliderMin,
        sliderMax,
        sliderStep: spec.sliderStep,
        valueMin: spec.valueMin,
        valueMax,
        precision: spec.precision,
        curvePower: spec.curvePower,
        unit: spec.unit,
        numericField: spec.numericField ?? false,
        defaultValue,
      });
      continue;
    }

    if (spec.kind === 'switch') {
      const defaultValue =
        typeof spec.defaultValue === 'function'
          ? spec.defaultValue(ctx)
          : spec.defaultValue;

      resolved.push({
        kind: 'switch',
        key: spec.key,
        label: spec.label,
        ariaLabel: spec.ariaLabel,
        disabled,
        defaultValue,
      });
      continue;
    }

    if (spec.kind === 'color') {
      const defaultValue =
        typeof spec.defaultValue === 'function'
          ? spec.defaultValue(ctx)
          : spec.defaultValue;

      resolved.push({
        kind: 'color',
        key: spec.key,
        label: spec.label,
        ariaLabel: spec.ariaLabel,
        disabled,
        defaultValue,
      });
      continue;
    }

    const defaultValue =
      typeof spec.defaultValue === 'function'
        ? spec.defaultValue(ctx)
        : spec.defaultValue;

    resolved.push({
      kind: 'preset',
      key: spec.key,
      label: spec.label,
      ariaLabel: spec.ariaLabel,
      disabled,
      presets: spec.presets,
      formatOption: spec.formatOption,
      defaultValue,
    });
  }

  return resolved;
}

/** Extracts a `{ key: defaultValue }` map for all resolved specs that declare a default. */
export function buildParamDefaults<K extends string>(
  specs: readonly ResolvedParamSpec<K>[],
): Partial<Record<K, number | boolean | string>> {
  const defaults: Partial<Record<K, number | boolean | string>> = {};
  for (const spec of specs) {
    if (spec.defaultValue !== undefined) {
      defaults[spec.key] = spec.defaultValue;
    }
  }
  return defaults;
}

/** Looks up a single resolved spec by key. */
export function findParamSpec<K extends string>(
  specs: readonly ResolvedParamSpec<K>[],
  key: K,
): ResolvedParamSpec<K> | undefined {
  return specs.find((s) => s.key === key);
}

// ─── Stateless UI Row Renderers ──────────────────────────────────────────────

export type ParamRowLayout = 'inline' | 'stacked';

const LABEL_INLINE_BASE =
  'text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight w-18 shrink-0';
const LABEL_STACKED_BASE =
  'block text-[9px] leading-none font-bold text-[var(--text-muted)] uppercase tracking-tight';
const VALUE_COL_BASE =
  'flex items-center justify-end gap-1 w-12 shrink-0';
const READOUT_BOX_BASE =
  'w-8 text-right text-indigo-600 dark:text-indigo-400 font-black text-[10px] tabular-nums shrink-0';
const UNIT_BASE = 'w-3 text-left text-[8px] font-bold text-[var(--text-muted)] shrink-0';
const DEFAULT_ACCENT_COLOR = '#6366f1';

export interface ParamSliderRowProps {
  spec: ResolvedNumericParamSpec;
  value: number;
  disabled?: boolean;
  onChange: (value: number, isLive?: boolean) => void;
  onDragStart?: () => void;
  onDragEnd?: () => void;
  onFieldCommit?: (value: number) => void;
  onDoubleClick?: () => void;
  layout?: ParamRowLayout;
  accentColor?: string;
  ghostValue?: number;
  rowClassName?: string;
  labelClassName?: string;
  valueBoxClassName?: string;
  /**
   * Live-drag buffering gate (default true). While true, the row holds
   * during-drag emissions internally: `onChange(value, true)` moves never
   * reach the consumer — the slider thumb and the numeric readout track an
   * internal live value instead — and the consumer receives exactly ONE
   * `onChange(value, false)` when the gesture releases (or on a typed
   * numeric-field commit, as before). This keeps controlled displays live
   * during a drag while global stores / ledgers stay frozen until commit.
   *
   * Consumers that implement their own isLive channel (per-move volatile
   * previews, non-undoable live layer updates) must pass false to keep
   * receiving every emission verbatim. An unmount mid-drag discards the
   * buffered value (no trailing commit fires for a dead row).
   */
  liveBuffer?: boolean;
}

/** Generic slider row driven by a resolved numeric spec via FancySvgSlider. */
export function ParamSliderRow({
  spec,
  value,
  disabled,
  onChange,
  onDragStart,
  onDragEnd,
  onFieldCommit,
  onDoubleClick,
  layout = 'inline',
  accentColor = DEFAULT_ACCENT_COLOR,
  ghostValue,
  rowClassName,
  labelClassName,
  valueBoxClassName,
  liveBuffer = true,
}: ParamSliderRowProps) {
  const isDisabled = spec.disabled || Boolean(disabled);
  // Live-drag display buffer: while a gesture holds a value here, the row
  // renders it INSTEAD of the (frozen) prop, so the thumb and the readout
  // keep moving without any store write. Cleared on release so the commit
  // round-trip hands display control back to the prop.
  const [liveValue, setLiveValue] = useState<number | null>(null);
  const displayValue = liveBuffer ? (liveValue ?? value) : value;
  const hasCurve = spec.curvePower !== undefined;
  const sliderValue = hasCurve ? valueToSlider(spec, displayValue) : displayValue;
  const sliderGhostValue =
    ghostValue !== undefined ? (hasCurve ? valueToSlider(spec, ghostValue) : ghostValue) : undefined;
  const numericMin = spec.valueMin ?? spec.sliderMin;
  const numericMax = spec.valueMax ?? spec.sliderMax;
  const latestValueRef = useRef(value);
  useEffect(() => {
    // While a gesture holds the buffer, its freshest mapped value owns the
    // ref — an external prop write racing mid-drag (another panel, a reset)
    // must not replace the value the release commit forwards.
    if (liveValue !== null) return;
    latestValueRef.current = value;
  }, [value, liveValue]);

  const resolvedLabelClass =
    labelClassName ??
    (layout === 'stacked' ? LABEL_STACKED_BASE : LABEL_INLINE_BASE);

  const sliderControl = (
    <div
      onDoubleClick={onDoubleClick}
      className="flex items-center gap-1.5 flex-1 min-w-0"
    >
      <FancySvgSlider
        className="flex-1 min-w-0"
        value={sliderValue}
        min={spec.sliderMin}
        max={spec.sliderMax}
        step={spec.sliderStep}
        precision={spec.precision}
        slim
        withInput={false}
        accentColor={accentColor}
        ghostValue={sliderGhostValue}
        disabled={isDisabled}
        ariaLabel={spec.ariaLabel}
        onDragStart={onDragStart}
        onChange={(rawSlider) => {
          const mapped = sliderToValue(spec, rawSlider);
          latestValueRef.current = mapped;
          if (liveBuffer) {
            // Live gate: hold the move locally for display only — the
            // consumer (and anything it writes) is not touched until release.
            setLiveValue(mapped);
            return;
          }
          onChange(mapped, true);
        }}
        onDragEnd={() => {
          if (liveBuffer) setLiveValue(null);
          // Exactly one commit per gesture. The consumer's store write and
          // this buffer clear land in the same React batch, so the display
          // hands back to the (now caught-up) prop without a visible jump.
          onChange(latestValueRef.current, false);
          onDragEnd?.();
        }}
      />
      <div className={valueBoxClassName ?? VALUE_COL_BASE}>
        {spec.numericField ? (
          <NumberField
            value={displayValue}
            min={numericMin}
            max={numericMax}
            step={spec.sliderStep}
            precision={spec.precision ?? 0}
            disabled={isDisabled}
            widthClassName="w-8"
            ariaLabel={`${spec.ariaLabel} numeric input`}
            onCommit={(rawField) => {
              const clamped = clampNumericParam(spec, rawField);
              latestValueRef.current = clamped;
              onChange(clamped, false);
              onFieldCommit?.(clamped);
            }}
          />
        ) : (
          <span className={READOUT_BOX_BASE}>{displayValue}</span>
        )}
        <span className={UNIT_BASE}>{spec.unit ?? ''}</span>
      </div>
    </div>
  );

  if (layout === 'stacked') {
    return (
      <div className={rowClassName ?? 'flex flex-col gap-1 px-1'}>
        <span className={resolvedLabelClass}>{spec.label}</span>
        {sliderControl}
      </div>
    );
  }

  return (
    <div className={rowClassName ?? 'flex items-center gap-1.5 px-1'}>
      <span className={resolvedLabelClass}>{spec.label}</span>
      {sliderControl}
    </div>
  );
}

export interface ParamSwitchRowProps {
  spec: ResolvedSwitchParamSpec;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
  layout?: ParamRowLayout;
  size?: 'default' | 'compact';
  activeColor?: string;
  /** Knob (thumb) fill override forwarded to the Switch — Tailwind bg-* class. */
  knobColor?: string;
  rowClassName?: string;
  labelClassName?: string;
}

/** Generic toggle row driven by a resolved switch spec. */
export function ParamSwitchRow({
  spec,
  checked,
  disabled,
  onChange,
  layout = 'inline',
  size = 'compact',
  activeColor,
  knobColor,
  rowClassName,
  labelClassName,
}: ParamSwitchRowProps) {
  const isDisabled = spec.disabled || Boolean(disabled);
  const resolvedLabelClass =
    labelClassName ??
    (layout === 'stacked' ? LABEL_STACKED_BASE : LABEL_INLINE_BASE);

  if (layout === 'stacked') {
    return (
      <div className={rowClassName ?? 'flex flex-col gap-1 px-1'}>
        <span className={resolvedLabelClass}>{spec.label}</span>
        <div>
          <Switch
            checked={checked}
            disabled={isDisabled}
            size={size}
            activeColor={activeColor}
            knobColor={knobColor}
            onChange={onChange}
          />
        </div>
      </div>
    );
  }

  return (
    <div className={rowClassName ?? 'flex items-center gap-1.5 px-1'}>
      <span className={resolvedLabelClass}>{spec.label}</span>
      <div className="flex-1" />
      <Switch
        checked={checked}
        disabled={isDisabled}
        size={size}
        activeColor={activeColor}
        knobColor={knobColor}
        onChange={onChange}
      />
    </div>
  );
}

export interface ParamPresetRowProps {
  spec: ResolvedPresetParamSpec;
  value: string | number;
  onChange: (value: string | number) => void;
  layout?: ParamRowLayout;
  labelClassName?: string;
}

/** Generic discrete preset row driven by a resolved preset spec. */
export function ParamPresetRow({
  spec,
  value,
  onChange,
  layout = 'inline',
  labelClassName,
}: ParamPresetRowProps) {
  const resolvedLabelClass =
    labelClassName ??
    (layout === 'stacked' ? LABEL_STACKED_BASE : LABEL_INLINE_BASE);

  const buttons = (
    <div
      className={`flex items-center gap-1 ${layout === 'stacked' ? 'justify-start' : 'flex-1 justify-end'}`}
    >
      {spec.presets.map((option) => {
        const isActive = value === option;
        const display = spec.formatOption
          ? spec.formatOption(option)
          : String(option);
        return (
          <button
            key={String(option)}
            type="button"
            disabled={spec.disabled}
            aria-label={`${display} ${spec.ariaLabel}`}
            onClick={() => onChange(option)}
            className={`flex items-center justify-center w-7 h-7 rounded-md border text-[10px] font-black tabular-nums outline-none transition-colors ${
              isActive
                ? 'bg-indigo-500/15 border-indigo-500/40 text-indigo-600 dark:text-indigo-300'
                : 'bg-[var(--bg-stage)] border-[var(--border-subtle)] text-[var(--text-muted)] hover:text-[var(--text-main)]'
            }`}
          >
            {display}
          </button>
        );
      })}
    </div>
  );

  if (layout === 'stacked') {
    return (
      <div className="flex flex-col gap-1 px-1">
        <span className={resolvedLabelClass}>{spec.label}</span>
        {buttons}
      </div>
    );
  }

  return (
    <div className="flex items-center gap-1.5 px-1">
      <span className={resolvedLabelClass}>{spec.label}</span>
      {buttons}
    </div>
  );
}

export interface ParamColorRowProps {
  spec: ResolvedColorParamSpec;
  color: string;
  onChange: (color: string) => void;
  labelClassName?: string;
}

/** Generic color swatch row driven by a resolved color spec. */
export function ParamColorRow({
  spec,
  color,
  onChange,
  labelClassName = LABEL_INLINE_BASE,
}: ParamColorRowProps) {
  return (
    <div className={spec.disabled ? 'pointer-events-none opacity-50' : undefined}>
      <ColorSwatchRow
        label={spec.label}
        labelClassName={labelClassName}
        color={color}
        onChange={onChange}
      />
    </div>
  );
}

export interface ParamRowsProps<K extends string = string> {
  specs: readonly ResolvedParamSpec<K>[];
  getValue: (key: K) => number | boolean | string;
  onChange: (key: K, value: number | boolean | string, isLive?: boolean) => void;
  onDragStart?: (key: K) => void;
  onDragEnd?: (key: K) => void;
  onFieldCommit?: (key: K, value: number) => void;
  layout?: ParamRowLayout;
  accentColor?: string;
  labelClassName?: string;
  /** Forwarded to every numeric row's `liveBuffer` gate (see ParamSliderRow). */
  liveBuffer?: boolean;
}

/**
 * Renders a list of resolved parameter specs into standard slider, switch,
 * and preset rows without holding any domain state.
 */
export function ParamRows<K extends string = string>({
  specs,
  getValue,
  onChange,
  onDragStart,
  onDragEnd,
  onFieldCommit,
  layout = 'inline',
  accentColor,
  labelClassName,
  liveBuffer,
}: ParamRowsProps<K>) {
  return (
    <div className="flex flex-col gap-1.5 p-1">
      {specs.map((spec) => {
        if (spec.kind === 'numeric') {
          return (
            <ParamSliderRow
              key={spec.key}
              spec={spec}
              value={Number(getValue(spec.key))}
              onChange={(val, isLive) => onChange(spec.key, val, isLive)}
              onDragStart={onDragStart ? () => onDragStart(spec.key) : undefined}
              onDragEnd={onDragEnd ? () => onDragEnd(spec.key) : undefined}
              onFieldCommit={
                onFieldCommit
                  ? (val) => onFieldCommit(spec.key, val)
                  : undefined
              }
              layout={layout}
              accentColor={accentColor}
              labelClassName={labelClassName}
              liveBuffer={liveBuffer}
            />
          );
        }
        if (spec.kind === 'switch') {
          return (
            <ParamSwitchRow
              key={spec.key}
              spec={spec}
              checked={Boolean(getValue(spec.key))}
              onChange={(val) => onChange(spec.key, val, false)}
              layout={layout}
              labelClassName={labelClassName}
            />
          );
        }
        if (spec.kind === 'color') {
          return (
            <ParamColorRow
              key={spec.key}
              spec={spec}
              color={String(getValue(spec.key))}
              onChange={(val) => onChange(spec.key, val, false)}
              labelClassName={labelClassName}
            />
          );
        }
        return (
          <ParamPresetRow
            key={spec.key}
            spec={spec}
            value={getValue(spec.key) as string | number}
            onChange={(val) => onChange(spec.key, val, false)}
            layout={layout}
            labelClassName={labelClassName}
          />
        );
      })}
    </div>
  );
}
