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

import {
  resolveParams,
  type NumericParamSpec,
  type ResolvedNumericParamSpec,
} from '@opengpex/editor/core/helpers/param-engine';
import { FILTER_PARAM_DOMAINS } from '@opengpex/editor/core/layer/filters';
import type { RetouchMaskedCategory } from './panel/maskedFilterParams';

/** Preset sizes for retouch tool family (brushDiameter, blockSize). */
export const RETOUCH_SIZE_PRESETS = {
  XS: { brushDiameter: 10, blockSize: 4 },
  S: { brushDiameter: 20, blockSize: 8 },
  M: { brushDiameter: 40, blockSize: 16 },
  L: { brushDiameter: 80, blockSize: 32 },
  XL: { brushDiameter: 160, blockSize: 64 },
} as const;

export type RetouchParamKey =
  | 'retouchHardness'
  | 'retouchBlurRadius'
  | 'retouchBlurStrength'
  | 'retouchDustSensitivity'
  | 'retouchStampDiameter';

/** Declarative numeric slider specifications for RetouchPanel. */
export const RETOUCH_PARAM_SPECS: readonly NumericParamSpec<
  undefined,
  RetouchParamKey
>[] = [
  {
    kind: 'numeric',
    key: 'retouchHardness',
    label: 'Hardness',
    ariaLabel: 'Hardness',
    sliderMin: 0,
    sliderMax: 100,
    sliderStep: 1,
    valueMin: 0,
    valueMax: 100,
    precision: 0,
    unit: '%',
    numericField: true,
    defaultValue: 75,
  },
  {
    kind: 'numeric',
    // Gaussian sigma semantics: kernel reach = ceil(3σ), so the 1..20 range
    // maps exactly onto the 3..60 box kernel the convolution uses. Shown only
    // for blur (sharpen pins its internal sigma).
    key: 'retouchBlurRadius',
    label: 'Radius',
    ariaLabel: 'Radius',
    sliderMin: 1,
    sliderMax: 20,
    sliderStep: 1,
    valueMin: 1,
    valueMax: 20,
    precision: 0,
    unit: 'σ',
    numericField: true,
    defaultValue: 4,
  },
  {
    kind: 'numeric',
    key: 'retouchBlurStrength',
    label: 'Strength',
    ariaLabel: 'Strength',
    sliderMin: 0,
    sliderMax: 100,
    sliderStep: 1,
    valueMin: 0,
    valueMax: 100,
    precision: 0,
    unit: '%',
    numericField: true,
    defaultValue: 60,
  },
  {
    kind: 'numeric',
    key: 'retouchDustSensitivity',
    label: 'Sensitivity',
    ariaLabel: 'Sensitivity',
    sliderMin: 0,
    sliderMax: 100,
    sliderStep: 1,
    valueMin: 0,
    valueMax: 100,
    precision: 0,
    unit: '%',
    numericField: true,
    defaultValue: 25,
  },
  {
    kind: 'numeric',
    key: 'retouchStampDiameter',
    label: 'Diameter',
    ariaLabel: 'Diameter',
    sliderMin: 2,
    sliderMax: 400,
    sliderStep: 1,
    valueMin: 2,
    valueMax: 400,
    precision: 0,
    unit: 'px',
    numericField: true,
  },
];

/** Resolves all Retouch numeric slider specs keyed by `RetouchParamKey`. */
export function resolveRetouchSpecs(): Readonly<
  Record<RetouchParamKey, ResolvedNumericParamSpec<RetouchParamKey>>
> {
  return Object.fromEntries(
    resolveParams(RETOUCH_PARAM_SPECS, undefined).map((s) => [
      s.key,
      s as ResolvedNumericParamSpec<RetouchParamKey>,
    ]),
  ) as Readonly<
    Record<RetouchParamKey, ResolvedNumericParamSpec<RetouchParamKey>>
  >;
}

// ─── Masked-filter category rows (blur / sharpen / mosaic) ────────────────────

/**
 * Row identity for the masked-filter tools' declarative spec table. The key
 * is the stable contract between the spec table, the panel wiring, and the
 * pure params/patch vocabulary in `panel/maskedFilterParams.ts`.
 */
export type MaskedFilterRowKey =
  | 'maskRadius'
  | 'maskStrength'
  | 'maskBlockSize'
  | 'maskExposure'
  | 'maskFlow'
  | 'maskDarken'
  | 'maskSensitivity'
  | 'maskHardness';

/**
 * Declarative slider specs for the three masked-filter tools, mirroring the
 * `core/brush/paramSpecs.ts` convention: one table, rows in display order,
 * keyed per category. Each category shows exactly ONE tuning dial plus the
 * shared Hardness row:
 *
 *   - blur    → Radius (σ): blur degree is carried entirely by the Gaussian
 *     sigma; a separate strength dial would leak a sharp-ghost haze, so the
 *     legacy Strength row is intentionally absent.
 *   - sharpen → Strength (%): display scale mirrors the tool-config percent
 *     value; the stored instance param is its 0..1 fraction (see
 *     `maskedFilterParamsPatch` for the single conversion site).
 *   - mosaic  → Block Size (px, integer).
 *
 * Bounds/defaults are lifted from the core filter vocabulary
 * (`core/layer/filters.ts`) so the panel can never drift from the chain's
 * own clamping ranges.
 */
export const MASKED_FILTER_PARAM_SPECS: Readonly<
  Record<RetouchMaskedCategory, readonly NumericParamSpec<undefined, MaskedFilterRowKey>[]>
> = {
  blur: [
    {
      kind: 'numeric',
      key: 'maskRadius',
      label: 'Radius',
      ariaLabel: 'Radius',
      sliderMin: FILTER_PARAM_DOMAINS.blur.sigma.min,
      sliderMax: FILTER_PARAM_DOMAINS.blur.sigma.max,
      sliderStep: 1,
      valueMin: FILTER_PARAM_DOMAINS.blur.sigma.min,
      valueMax: FILTER_PARAM_DOMAINS.blur.sigma.max,
      precision: 0,
      unit: 'σ',
      numericField: true,
      defaultValue: FILTER_PARAM_DOMAINS.blur.sigma.default,
    },
    {
      kind: 'numeric',
      key: 'maskHardness',
      label: 'Hardness',
      ariaLabel: 'Hardness',
      sliderMin: 0,
      sliderMax: 100,
      sliderStep: 1,
      valueMin: 0,
      valueMax: 100,
      precision: 0,
      unit: '%',
      numericField: true,
      defaultValue: 75,
    },
  ],
  sharpen: [
    {
      kind: 'numeric',
      key: 'maskStrength',
      label: 'Strength',
      ariaLabel: 'Strength',
      sliderMin: 0,
      sliderMax: 100,
      sliderStep: 1,
      valueMin: 0,
      valueMax: 100,
      precision: 0,
      unit: '%',
      numericField: true,
      defaultValue: 60,
    },
    {
      kind: 'numeric',
      key: 'maskHardness',
      label: 'Hardness',
      ariaLabel: 'Hardness',
      sliderMin: 0,
      sliderMax: 100,
      sliderStep: 1,
      valueMin: 0,
      valueMax: 100,
      precision: 0,
      unit: '%',
      numericField: true,
      defaultValue: 75,
    },
  ],
  mosaic: [
    {
      kind: 'numeric',
      key: 'maskBlockSize',
      label: 'Block Size',
      ariaLabel: 'Block Size',
      sliderMin: FILTER_PARAM_DOMAINS.mosaic.blockSize.min,
      sliderMax: FILTER_PARAM_DOMAINS.mosaic.blockSize.max,
      sliderStep: 1,
      valueMin: FILTER_PARAM_DOMAINS.mosaic.blockSize.min,
      valueMax: FILTER_PARAM_DOMAINS.mosaic.blockSize.max,
      precision: 0,
      unit: 'px',
      numericField: true,
      defaultValue: FILTER_PARAM_DOMAINS.mosaic.blockSize.default,
    },
    {
      kind: 'numeric',
      key: 'maskHardness',
      label: 'Hardness',
      ariaLabel: 'Hardness',
      sliderMin: 0,
      sliderMax: 100,
      sliderStep: 1,
      valueMin: 0,
      valueMax: 100,
      precision: 0,
      unit: '%',
      numericField: true,
      defaultValue: 75,
    },
  ],
  dodge: [
    {
      kind: 'numeric',
      key: 'maskExposure',
      label: 'Exposure',
      ariaLabel: 'Exposure',
      sliderMin: FILTER_PARAM_DOMAINS.dodge.exposure.min,
      sliderMax: FILTER_PARAM_DOMAINS.dodge.exposure.max,
      sliderStep: 1,
      valueMin: FILTER_PARAM_DOMAINS.dodge.exposure.min,
      valueMax: FILTER_PARAM_DOMAINS.dodge.exposure.max,
      precision: 0,
      unit: '%',
      numericField: true,
      defaultValue: FILTER_PARAM_DOMAINS.dodge.exposure.default,
    },
    {
      kind: 'numeric',
      key: 'maskHardness',
      label: 'Hardness',
      ariaLabel: 'Hardness',
      sliderMin: 0,
      sliderMax: 100,
      sliderStep: 1,
      valueMin: 0,
      valueMax: 100,
      precision: 0,
      unit: '%',
      numericField: true,
      defaultValue: 75,
    },
  ],
  burn: [
    {
      kind: 'numeric',
      key: 'maskExposure',
      label: 'Exposure',
      ariaLabel: 'Exposure',
      sliderMin: FILTER_PARAM_DOMAINS.dodge.exposure.min,
      sliderMax: FILTER_PARAM_DOMAINS.dodge.exposure.max,
      sliderStep: 1,
      valueMin: FILTER_PARAM_DOMAINS.dodge.exposure.min,
      valueMax: FILTER_PARAM_DOMAINS.dodge.exposure.max,
      precision: 0,
      unit: '%',
      numericField: true,
      defaultValue: FILTER_PARAM_DOMAINS.dodge.exposure.default,
    },
    {
      kind: 'numeric',
      key: 'maskHardness',
      label: 'Hardness',
      ariaLabel: 'Hardness',
      sliderMin: 0,
      sliderMax: 100,
      sliderStep: 1,
      valueMin: 0,
      valueMax: 100,
      precision: 0,
      unit: '%',
      numericField: true,
      defaultValue: 75,
    },
  ],
  sponge: [
    {
      kind: 'numeric',
      key: 'maskFlow',
      label: 'Flow',
      ariaLabel: 'Flow',
      sliderMin: FILTER_PARAM_DOMAINS.sponge.flow.min,
      sliderMax: FILTER_PARAM_DOMAINS.sponge.flow.max,
      sliderStep: 1,
      valueMin: FILTER_PARAM_DOMAINS.sponge.flow.min,
      valueMax: FILTER_PARAM_DOMAINS.sponge.flow.max,
      precision: 0,
      unit: '%',
      numericField: true,
      defaultValue: FILTER_PARAM_DOMAINS.sponge.flow.default,
    },
    {
      kind: 'numeric',
      key: 'maskHardness',
      label: 'Hardness',
      ariaLabel: 'Hardness',
      sliderMin: 0,
      sliderMax: 100,
      sliderStep: 1,
      valueMin: 0,
      valueMax: 100,
      precision: 0,
      unit: '%',
      numericField: true,
      defaultValue: 75,
    },
  ],
  redEye: [
    {
      kind: 'numeric',
      key: 'maskDarken',
      label: 'Darken',
      ariaLabel: 'Darken',
      sliderMin: FILTER_PARAM_DOMAINS.redEye.darken.min,
      sliderMax: FILTER_PARAM_DOMAINS.redEye.darken.max,
      sliderStep: 1,
      valueMin: FILTER_PARAM_DOMAINS.redEye.darken.min,
      valueMax: FILTER_PARAM_DOMAINS.redEye.darken.max,
      precision: 0,
      unit: '%',
      numericField: true,
      defaultValue: FILTER_PARAM_DOMAINS.redEye.darken.default,
    },
    {
      kind: 'numeric',
      key: 'maskSensitivity',
      label: 'Sensitivity',
      ariaLabel: 'Sensitivity',
      sliderMin: FILTER_PARAM_DOMAINS.redEye.sensitivity.min,
      sliderMax: FILTER_PARAM_DOMAINS.redEye.sensitivity.max,
      sliderStep: 1,
      valueMin: FILTER_PARAM_DOMAINS.redEye.sensitivity.min,
      valueMax: FILTER_PARAM_DOMAINS.redEye.sensitivity.max,
      precision: 0,
      unit: '%',
      numericField: true,
      defaultValue: FILTER_PARAM_DOMAINS.redEye.sensitivity.default,
    },
    {
      kind: 'numeric',
      key: 'maskHardness',
      label: 'Hardness',
      ariaLabel: 'Hardness',
      sliderMin: 0,
      sliderMax: 100,
      sliderStep: 1,
      valueMin: 0,
      valueMax: 100,
      precision: 0,
      unit: '%',
      numericField: true,
      defaultValue: 75,
    },
  ],
};

/** Resolves one category's masked-filter slider specs for `ParamSliderRow`. */
export function resolveMaskedFilterSpecs(
  category: RetouchMaskedCategory,
): Readonly<Record<MaskedFilterRowKey, ResolvedNumericParamSpec<MaskedFilterRowKey>>> {
  return Object.fromEntries(
    resolveParams(MASKED_FILTER_PARAM_SPECS[category], undefined).map((s) => [
      s.key,
      s as ResolvedNumericParamSpec<MaskedFilterRowKey>,
    ]),
  ) as Readonly<
    Record<MaskedFilterRowKey, ResolvedNumericParamSpec<MaskedFilterRowKey>>
  >;
}
