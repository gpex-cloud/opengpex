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

"use client";

import type { AdjustmentMask, HslBandsState } from "@opengpex/editor/core/types/models";
import type { LayerFilterInstance } from "@opengpex/editor/core/types/filters";
import { HSL_BAND_NAMES } from "@opengpex/editor/core/color/hslBands";
import { DEFAULT_LEVELS_STATE } from "@opengpex/editor/plugins/base/drawers/AdjustmentDrawer/protocols";
import {
  FILTER_CATEGORY_LABELS,
  FILTER_PARAM_DOMAINS,
} from "@opengpex/editor/core/layer/filters";


// ─── Details tab: per-entry value summaries ────────────────────────────────────

/** One row of the Details list: the category plus a compact value summary. */
export interface AdjustmentDetailRow {
  maskId: string;
  /** Human-readable category label (e.g. "Curves"). */
  categoryLabel: string;
  /** Compact value summary (e.g. "Brightness 104 · Contrast 112"). */
  summary: string;
  /** A disabled mask is shown but marked so the list stays truthful. */
  disabled: boolean;
}

/** One row of the Details list for a filter instance (same row language). */
export interface FilterDetailRow {
  instanceId: string;
  /** Human-readable category label (e.g. "Add Noise"). */
  categoryLabel: string;
  /** Compact value summary (e.g. "Amount 30 · mono · gaussian"). */
  summary: string;
  /** A disabled instance is shown but marked so the list stays truthful. */
  disabled: boolean;
}

/** Round a float for display: trims float noise without hiding fractional steps. */
const fmt = (v: number): string => String(Math.round(v * 100) / 100);

const CURVE_CHANNEL_LABELS: Record<string, string> = {
  rgb: 'RGB',
  red: 'Red',
  green: 'Green',
  blue: 'Blue',
};

const LEVELS_FIELD_LABELS: Array<{ key: keyof typeof DEFAULT_LEVELS_STATE; label: string }> = [
  { key: 'inputBlack', label: 'inBlack' },
  { key: 'inputWhite', label: 'inWhite' },
  { key: 'gamma', label: 'gamma' },
  { key: 'outputBlack', label: 'outBlack' },
  { key: 'outputWhite', label: 'outWhite' },
];

/**
 * Human-readable summary of one mask's grade arm. Only NON-identity values
 * are listed — a mask whose every field sits at identity reads "Neutral",
 * which keeps a long chain scannable.
 */
export function summarizeMask(mask: AdjustmentMask): { categoryLabel: string; summary: string } {
  const grade = (mask.grade ?? {}) as Record<string, Record<string, unknown> | undefined>;
  switch (mask.category) {
    case 'basic': {
      const a = grade.adjustments as Record<string, number | undefined> | undefined;
      if (!a) return { categoryLabel: 'Basic', summary: 'Neutral' };
      const parts: string[] = [];
      if (a.brightness !== undefined && a.brightness !== 100) parts.push(`Brightness ${fmt(a.brightness)}`);
      if (a.contrast !== undefined && a.contrast !== 100) parts.push(`Contrast ${fmt(a.contrast)}`);
      if (a.saturation !== undefined && a.saturation !== 100) parts.push(`Saturation ${fmt(a.saturation)}`);
      if (a.hueRotate !== undefined && a.hueRotate !== 0) parts.push(`Hue ${fmt(a.hueRotate)}`);
      if (a.temperature !== undefined && a.temperature !== 0) parts.push(`Temperature ${fmt(a.temperature)}`);
      if (a.tint !== undefined && a.tint !== 0) parts.push(`Tint ${fmt(a.tint)}`);
      if (a.highlights !== undefined && a.highlights !== 0) parts.push(`Highlights ${fmt(a.highlights)}`);
      if (a.shadows !== undefined && a.shadows !== 0) parts.push(`Shadows ${fmt(a.shadows)}`);
      if (a.blur !== undefined && a.blur !== 0) parts.push(`Blur ${fmt(a.blur)}`);
      if (a.edgeFeather !== undefined && a.edgeFeather !== 0) parts.push(`Feather ${fmt(a.edgeFeather)}`);
      return { categoryLabel: 'Basic', summary: parts.length ? parts.join(' · ') : 'Neutral' };
    }
    case 'curves': {
      const c = grade.curves as Record<string, unknown> | undefined;
      const channels = c
        ? (['rgb', 'red', 'green', 'blue'] as const).filter((ch) => Array.isArray(c[ch]))
        : [];
      const label = channels.map((ch) => CURVE_CHANNEL_LABELS[ch]).join(' + ');
      return { categoryLabel: 'Curves', summary: label ? `(${label})` : '(empty)' };
    }
    case 'levels': {
      const l = grade.levels as Record<string, number | undefined> | undefined;
      if (!l) return { categoryLabel: 'Levels', summary: 'Neutral' };
      const parts: string[] = [];
      for (const { key, label } of LEVELS_FIELD_LABELS) {
        const v = l[key];
        if (v !== undefined && v !== DEFAULT_LEVELS_STATE[key]) parts.push(`${label} ${fmt(v)}`);
      }
      return { categoryLabel: 'Levels', summary: parts.length ? `(${parts.join(' · ')})` : '(neutral)' };
    }
    case 'colorBalance': {
      const b = grade.colorBalance as Record<string, number[] | undefined> | undefined;
      if (!b) return { categoryLabel: 'Color Balance', summary: 'Neutral' };
      const parts: string[] = [];
      for (const key of ['shadows', 'midtones', 'highlights'] as const) {
        const v = b[key];
        if (v && (v[0] !== 0 || v[1] !== 0 || v[2] !== 0)) parts.push(`${key} ${fmt(v[0])}/${fmt(v[1])}/${fmt(v[2])}`);
      }
      return { categoryLabel: 'Color Balance', summary: parts.length ? `(${parts.join(' · ')})` : '(neutral)' };
    }
    case 'channelMix': {
      const m = grade.channelMix as Record<string, number[] | undefined> | undefined;
      if (!m) return { categoryLabel: 'Channel Mix', summary: 'Neutral' };
      const identity: Record<string, number[]> = {
        red: [1, 0, 0], green: [0, 1, 0], blue: [0, 0, 1], constant: [0, 0, 0],
      };
      const parts: string[] = [];
      for (const key of ['red', 'green', 'blue', 'constant'] as const) {
        const v = m[key];
        const id = identity[key];
        if (v && (v[0] !== id[0] || v[1] !== id[1] || v[2] !== id[2])) parts.push(key);
      }
      return { categoryLabel: 'Channel Mix', summary: parts.length ? `(${parts.join(' + ')})` : '(neutral)' };
    }
    case 'hsl': {
      // Single loop over the typed band table, identity check inline — this
      // row lists NAMES only, the summary in the layers panel lists the
      // signed deviations.
      const parts: string[] = [];
      const h = grade.hsl as Partial<HslBandsState> | undefined;
      for (const name of HSL_BAND_NAMES) {
        const t = h?.[name];
        if (t && ((t.hue ?? 0) !== 0 || (t.saturation ?? 0) !== 0 || (t.lightness ?? 0) !== 0)) parts.push(name);
      }
      return { categoryLabel: 'HSL', summary: parts.length ? `(${parts.join(' + ')})` : '(neutral)' };
    }
  }
}

/**
 * Human-readable summary of one filter instance's parameters — the Details
 * list's filter-side row language, mirroring `summarizeMask`'s "only
 * non-identity values" rule: fields sitting at their schema default read as
 * nothing, so a lightly-tuned instance stays one scannable line. Localized
 * applications (painted / gradient / selection coverage) are marked so the
 * list stays truthful about what a saved look would carry (whole-image
 * entries only).
 */
export function summarizeFilterInstance(
  instance: Pick<LayerFilterInstance, 'category' | 'params' | 'mask' | 'gradient' | 'shape'>,
): { categoryLabel: string; summary: string } {
  const label = FILTER_CATEGORY_LABELS[instance.category];
  const localized = instance.mask !== undefined || instance.gradient !== undefined || instance.shape !== undefined;
  const p = instance.params as unknown as Record<string, unknown>;
  const num = (key: string): number | undefined => (typeof p[key] === 'number' ? (p[key] as number) : undefined);
  const parts: string[] = [];
  switch (instance.category) {
    case 'blur':
      if (num('sigma') !== FILTER_PARAM_DOMAINS.blur.sigma.default) parts.push(`Sigma ${fmt(num('sigma') ?? 0)}`);
      break;
    case 'sharpen':
      if (num('strength') !== FILTER_PARAM_DOMAINS.sharpen.strength.default) parts.push(`Strength ${fmt(num('strength') ?? 0)}`);
      break;
    case 'mosaic':
      if (num('blockSize') !== FILTER_PARAM_DOMAINS.mosaic.blockSize.default) parts.push(`Block ${fmt(num('blockSize') ?? 0)}`);
      break;
    case 'noise': {
      const amount = num('amount');
      if (amount !== undefined && amount !== 0) parts.push(`Amount ${fmt(amount)}`);
      if (p.monochrome === false) parts.push('color');
      if (p.distribution === 'gaussian') parts.push('gaussian');
      if (typeof p.seed === 'number' && p.seed !== 0) parts.push(`Seed ${p.seed}`);
      break;
    }
    case 'filmGrain': {
      const amount = num('amount');
      if (amount !== undefined && amount !== 0) parts.push(`Amount ${fmt(amount)}`);
      const size = num('size');
      if (size !== undefined && size !== 2) parts.push(`${fmt(size)}px`);
      const roughness = num('roughness');
      if (roughness !== undefined && roughness !== 50) parts.push(`Rough ${fmt(roughness)}`);
      if (typeof p.seed === 'number' && p.seed !== 0) parts.push(`Seed ${p.seed}`);
      break;
    }
    case 'vignette': {
      const amount = num('amount');
      if (amount !== undefined && amount !== 0) parts.push(`Amount ${fmt(amount)}`);
      const ox = num('offsetX') ?? 0;
      const oy = num('offsetY') ?? 0;
      if (ox !== 0 || oy !== 0) parts.push(`Offset ${fmt(ox)}/${fmt(oy)}`);
      const roundness = num('roundness') ?? 0;
      if (roundness !== 0) parts.push(`Round ${fmt(roundness)}`);
      break;
    }
    case 'motionBlur': {
      const angle = num('angle');
      if (angle !== undefined && angle !== FILTER_PARAM_DOMAINS.motionBlur.angle.default) parts.push(`Angle ${fmt(angle)}°`);
      const distance = num('distance');
      if (distance !== undefined && distance !== FILTER_PARAM_DOMAINS.motionBlur.distance.default) parts.push(`Distance ${fmt(distance)}`);
      break;
    }
    case 'clarity':
      if (num('strength') !== FILTER_PARAM_DOMAINS.clarity.strength.default) parts.push(`Strength ${fmt(num('strength') ?? 0)}`);
      break;
    case 'texture':
      if (num('strength') !== FILTER_PARAM_DOMAINS.texture.strength.default) parts.push(`Strength ${fmt(num('strength') ?? 0)}`);
      break;
    case 'dehaze': {
      const amount = num('amount');
      if (amount !== undefined && amount !== 0) parts.push(`Amount ${fmt(amount)}`);
      break;
    }
    default:
      // Retouch brush categories are listed bare (their parameters live on
      // the retouch surface, not here).
      break;
  }
  if (localized) parts.push('localized');
  return { categoryLabel: label, summary: parts.length ? parts.join(' · ') : 'Neutral' };
}
