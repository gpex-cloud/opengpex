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
  type ParamSpec,
  type ResolvedParamSpec,
} from '@opengpex/editor/core/helpers/param-engine';
import type { MarkerKind } from './types';
import { ABSOLUTE_MARKER_STROKE_MAX } from './sizing';
import {
  POLYGON_DEFAULT_SIDES,
  POLYGON_SIDES_PRESETS,
} from './shapes/polygon-family/polygon';
import {
  STAR_DEFAULT_POINTS,
  STAR_POINTS_PRESETS,
} from './shapes/polygon-family/star';

/** Semantic parameter keys rendered by MarkerPanel via the generic param engine. */
export type MarkerParamKey =
  | 'color'
  | 'strokeWidth'
  | 'antiAliased'
  | 'fill'
  | 'sides'
  | 'points'
  | 'cornerRadius';

/** Runtime context supplied by MarkerPanel when resolving marker specs. */
export interface MarkerParamContext {
  readonly strokeWidthMax: number;
  readonly defaultColorHex?: string;
}

const COLOR_SPEC: ParamSpec<MarkerParamContext, MarkerParamKey> = {
  kind: 'color',
  key: 'color',
  label: 'Color',
  ariaLabel: 'Color',
  defaultValue: (ctx) => ctx.defaultColorHex ?? '#FF3B30',
};

const STROKE_WIDTH_SPEC: ParamSpec<MarkerParamContext, MarkerParamKey> = {
  kind: 'numeric',
  key: 'strokeWidth',
  label: 'Stroke Width',
  ariaLabel: 'Stroke Width',
  sliderMin: 1,
  sliderMax: (ctx) => ctx.strokeWidthMax,
  sliderStep: 1,
  valueMin: 1,
  valueMax: ABSOLUTE_MARKER_STROKE_MAX,
  precision: 0,
  unit: 'px',
  numericField: true,
  defaultValue: 3,
};

const ANTI_ALIASED_SPEC: ParamSpec<MarkerParamContext, MarkerParamKey> = {
  kind: 'switch',
  key: 'antiAliased',
  label: 'Anti Alias',
  ariaLabel: 'Anti Alias',
  defaultValue: true,
};

const FILL_SPEC: ParamSpec<MarkerParamContext, MarkerParamKey> = {
  kind: 'switch',
  key: 'fill',
  label: 'Fill',
  ariaLabel: 'Fill',
  defaultValue: false,
};

const makeCornerRadiusSpec = (
  defaultValue: number,
): ParamSpec<MarkerParamContext, MarkerParamKey> => ({
  kind: 'numeric',
  key: 'cornerRadius',
  label: 'Corner Radius',
  ariaLabel: 'Corner Radius',
  sliderMin: 0,
  sliderMax: 100,
  sliderStep: 1,
  valueMin: 0,
  valueMax: 500,
  precision: 0,
  unit: 'px',
  numericField: true,
  defaultValue,
});

const POLYGON_SIDES_SPEC: ParamSpec<MarkerParamContext, MarkerParamKey> = {
  kind: 'preset',
  key: 'sides',
  label: 'Sides',
  ariaLabel: 'sides',
  presets: POLYGON_SIDES_PRESETS,
  defaultValue: POLYGON_DEFAULT_SIDES,
};

const STAR_POINTS_SPEC: ParamSpec<MarkerParamContext, MarkerParamKey> = {
  kind: 'preset',
  key: 'points',
  label: 'Points',
  ariaLabel: 'points',
  presets: STAR_POINTS_PRESETS,
  defaultValue: STAR_DEFAULT_POINTS,
};

/** Ordered parameter specifications keyed by `MarkerKind`. */
export const MARKER_PARAM_SPECS: Readonly<
  Record<MarkerKind, readonly ParamSpec<MarkerParamContext, MarkerParamKey>[]>
> = {
  rect: [COLOR_SPEC, STROKE_WIDTH_SPEC, ANTI_ALIASED_SPEC, FILL_SPEC, makeCornerRadiusSpec(0)],
  ellipse: [COLOR_SPEC, STROKE_WIDTH_SPEC, ANTI_ALIASED_SPEC, FILL_SPEC],
  line: [COLOR_SPEC, STROKE_WIDTH_SPEC, ANTI_ALIASED_SPEC],
  arrow: [COLOR_SPEC, STROKE_WIDTH_SPEC, ANTI_ALIASED_SPEC],
  darrow: [COLOR_SPEC, STROKE_WIDTH_SPEC, ANTI_ALIASED_SPEC],
  callout: [COLOR_SPEC, STROKE_WIDTH_SPEC, ANTI_ALIASED_SPEC, FILL_SPEC, makeCornerRadiusSpec(8)],
  polygon: [COLOR_SPEC, STROKE_WIDTH_SPEC, ANTI_ALIASED_SPEC, FILL_SPEC, POLYGON_SIDES_SPEC],
  star: [COLOR_SPEC, STROKE_WIDTH_SPEC, ANTI_ALIASED_SPEC, FILL_SPEC, STAR_POINTS_SPEC],
};

/** Resolves the ordered, concrete parameter specs for a marker shape. */
export function resolveMarkerParamSpecs(
  kind: MarkerKind,
  ctx: MarkerParamContext,
): ResolvedParamSpec<MarkerParamKey>[] {
  return resolveParams(MARKER_PARAM_SPECS[kind] ?? [], ctx);
}
