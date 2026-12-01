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
    key: 'retouchBlurRadius',
    label: 'Radius',
    ariaLabel: 'Radius',
    sliderMin: 1,
    sliderMax: 64,
    sliderStep: 1,
    valueMin: 1,
    valueMax: 64,
    precision: 0,
    unit: 'px',
    numericField: true,
    defaultValue: 8,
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
