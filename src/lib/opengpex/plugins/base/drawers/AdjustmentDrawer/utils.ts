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

import type { AdjustmentMask, EditorState, GradeCategory } from '@opengpex/editor/core/types';
import { HSL_BAND_NAMES } from '@opengpex/editor/core/color/hslBands';
import { isIdentityLevels } from '@opengpex/editor/core/helpers/adjustments';
import { readActiveEdit } from '@opengpex/editor/core/state/activeEdit';
import { AdjustmentDrawerAPI, type AdjustEditTargetState } from './protocols';

const CATEGORY_LABEL: Record<AdjustmentMask['category'], string> = {
  basic: 'Basic',
  levels: 'Levels',
  curves: 'Curves',
  channelMix: 'Mixer',
  colorBalance: 'Balance',
  hsl: 'HSL',
};

/**
 * One-line summary of an adjustment mask: the category plus the parameters
 * that deviate from identity (a migrated legacy entry may carry several
 * categories and lists each).
 */
export function summarizeAdjustMask(
  mask: AdjustmentMask,
  options?: { includeScope?: boolean },
): string {
  const includeScope = options?.includeScope ?? true;
  const g = mask.grade;
  const parts: string[] = [];
  const a = g.adjustments;
  if (a) {
    if ((a.brightness ?? 100) !== 100) parts.push(`Brightness ${Math.round(a.brightness)}`);
    if ((a.contrast ?? 100) !== 100) parts.push(`Contrast ${Math.round(a.contrast)}`);
    if ((a.saturation ?? 100) !== 100) parts.push(`Saturation ${Math.round(a.saturation)}`);
    if ((a.hueRotate ?? 0) !== 0) parts.push(`Hue ${Math.round(a.hueRotate)}°`);
    if ((a.temperature ?? 0) !== 0) parts.push(`Temperature ${Math.round(a.temperature ?? 0)}`);
    if ((a.tint ?? 0) !== 0) parts.push(`Tint ${Math.round(a.tint ?? 0)}`);
    if ((a.highlights ?? 0) !== 0) parts.push(`Highlights ${Math.round(a.highlights ?? 0)}`);
    if ((a.shadows ?? 0) !== 0) parts.push(`Shadows ${Math.round(a.shadows ?? 0)}`);
    if ((a.blur ?? 0) !== 0) parts.push(`Gaussian Blur ${a.blur.toFixed(1)}`);
    if ((a.edgeFeather ?? 0) !== 0) parts.push(`Feather ${(a.edgeFeather ?? 0).toFixed(1)}`);
  }
  if (g.levels && !isIdentityLevels(g.levels)) {
    const l = g.levels;
    const black = l.inputBlack ?? 0;
    const white = l.inputWhite ?? 255;
    const gamma = l.gamma ?? 1;
    parts.push(`Levels ${black}–${white} γ${Number(gamma.toFixed(2))}`);
  }
  if (g.curves) {
    const channels = (['rgb', 'red', 'green', 'blue'] as const).filter((c) => (g.curves![c]?.length ?? 0) > 2);
    parts.push(channels.length ? `Curves ${channels.join('/')}` : 'Curves');
  }
  if (g.channelMix) parts.push('Mixer');
  if (g.colorBalance) parts.push('Balance');
  if (g.hsl) {
    parts.push('HSL');
    const signed = (v: number) => `${v > 0 ? '+' : ''}${Math.round(v)}`;
    for (const name of HSL_BAND_NAMES) {
      const t = g.hsl[name];
      if (!t || ((t.hue ?? 0) === 0 && (t.saturation ?? 0) === 0 && (t.lightness ?? 0) === 0)) continue;
      const fields: string[] = [];
      if (t.hue) fields.push(`Hue ${signed(t.hue)}`);
      if (t.saturation) fields.push(`Sat ${signed(t.saturation)}`);
      if (t.lightness) fields.push(`Light ${signed(t.lightness)}`);
      parts.push(`${name[0].toUpperCase()}${name.slice(1)} ${fields.join(' ')}`);
    }
  }
  const includeGradientPrefix = includeScope && !!mask.gradient;
  if (includeGradientPrefix) {
    parts.unshift(mask.gradient!.kind === 'linear' ? 'Linear Gradient' : 'Radial Gradient');
  }
  const label = CATEGORY_LABEL[mask.category];
  if (parts.length === 0) return `${label} (identity)`;
  if (includeGradientPrefix && parts.length === 1) return `${parts[0]} · ${label} (identity)`;
  return parts.join(' · ');
}

/** Read the AdjustmentDrawer edit target from the shared single-slot activeEdit focus. */
export function readActiveAdjustEdit(
  state: Pick<EditorState, 'interaction'> | undefined | null,
): AdjustEditTargetState | null {
  const focus = readActiveEdit<{ layerId?: string; category?: GradeCategory; nonce?: number }>(
    state,
    AdjustmentDrawerAPI.uid,
  );
  if (!focus?.target || !focus.payload?.layerId || !focus.payload?.category) return null;
  return {
    layerId: focus.payload.layerId,
    maskId: focus.target,
    category: focus.payload.category,
    nonce: focus.payload.nonce ?? 0,
  };
}

/** Return true when the given adjustment mask entry holds the active edit focus. */
export function isEditingAdjustMask(
  state: Pick<EditorState, 'interaction'> | undefined | null,
  layerId: string,
  maskId: string,
): boolean {
  const editTarget = readActiveAdjustEdit(state);
  return !!editTarget && editTarget.layerId === layerId && editTarget.maskId === maskId;
}

/** Return true when any adjustment mask in `maskIds` on `layerId` holds the active edit focus. */
export function isEditingAnyAdjustMask(
  state: Pick<EditorState, 'interaction'> | undefined | null,
  layerId: string,
  maskIds: readonly string[],
): boolean {
  const editTarget = readActiveAdjustEdit(state);
  return !!editTarget && editTarget.layerId === layerId && maskIds.includes(editTarget.maskId);
}
