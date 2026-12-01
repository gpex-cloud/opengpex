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
 * paintParams.ts — Frozen paint parameters for both brush engines, read out
 * of BrushOverlay's scoped config (with read-only legacy fallback) and
 * ColorOptions config at pointerdown so mid-stroke slider edits cannot split
 * a stroke.
 *
 * @module plugins/base/overlays/BrushOverlay/interactions/paintParams
 */

import { type ColorValue, fromHex } from '@opengpex/editor/core/engine/color';
import type { StrokeTipShape } from '@opengpex/editor/core/types';
import type { BrushDefinition } from '@opengpex/editor/core/types/brush';
import { tipShapeFromCraftKeys } from '../panel/brushKeyMap';
import { LEGACY_CRAFT_DRAWER_CONFIG_KEY, resolveBrushConfig } from '../panel/useBrushPanel';
import { BrushOverlayAPI, type BrushOverlayConfig } from '../protocols';
import { ColorOptionsAPI } from '../../../options/ColorOptions/protocols';
import type { InteractionEvent } from '@opengpex/editor/core/types';

/** Only used when BrushOverlay has no persisted size yet. */
export const FALLBACK_BRUSH_SIZE = 12;

/** Per-stroke jitter seed — deterministic within a session, frozen at pointerdown. */
let dabStrokeSeq = 0;

/** The vector engine's paint parameters, frozen at pointerdown. */
export interface PaintParams {
  color: ColorValue;
  /** Tip diameter at pressure 1, logical px. */
  size: number;
  /** 0..1 (the brush slider is 0..100). */
  hardness: number;
  /** 0..1 — lands on `layer.opacity`, applied downstream by `drawLayer`. */
  opacity: number;
  /** Edge AA toggle (frozen with the rest of the params at pointerdown). */
  antiAliased: boolean;
  /**
   * Rope-model stabilizer slack in SCREEN px (0 = off). Divided by the camera
   * zoom at sample time so the felt smoothness is zoom-independent.
   */
  stabilizer: number;
  /** Pen pressure → per-point ink opacity (the width lane always follows pressure). */
  pressureOpacity: boolean;
  /** Taper fraction per end (0..1 sliders; 0 = that end keeps its round cap). */
  taperHead: number;
  taperTail: number;
  /** Fast-thin/slow-thick velocity dynamics toggle. */
  velocity: boolean;
  /**
   * Frozen tip shape (calligraphic flat). `undefined` = round tip; the stroke
   * payload omits the field entirely so legacy strokes and round-tip strokes
   * stay indistinguishable.
   */
  tip?: StrokeTipShape;
}

/** The texture-stamp engine's paint parameters, frozen at pointerdown. */
export interface DabPaintParams {
  color: ColorValue;
  size: number;
  /** Layer opacity (applied downstream by drawLayer, same as the vector flow). */
  opacity: number;
  pressureOpacity: boolean;
  stabilizer: number;
  /** Stroke-scoped sampler inputs (frozen from the active brush definition). */
  spacing: number;
  tipAssetId: string;
  roundness: number;
  angleDeg: number;
  followDirection: boolean;
  /** Jitter amplitudes from the definition's dynamics (0 = off). */
  sizeJitter: number;
  angleJitterDeg: number;
  scatter: number;
  seed: number;
}

/**
 * The dialed tip shape from the LIVE brush slider keys: the Tip Shape group is
 * the authority once a stroke starts — the definition tip only seeds the
 * sliders on pick. Round dialed values collapse to `undefined` so round strokes
 * omit the payload field entirely (legacy contract). The tool slot parameter is
 * retained for symmetry with the other frozen reads; the tip sliders are shared
 * across postures.
 */
function resolveTipShape(craft: BrushOverlayConfig, _tool: 'brush' | 'eraser' | 'retouch'): StrokeTipShape | undefined {
  void _tool;
  return tipShapeFromCraftKeys(craft);
}

/** Read the vector paint parameters out of BrushOverlay / ColorOptions config. */
export function readPaintParams(e: InteractionEvent): PaintParams {
  const craft = resolveBrushConfig(
    e.state.pluginConfig[BrushOverlayAPI.configKey] as BrushOverlayConfig | undefined,
    e.state.pluginConfig[LEGACY_CRAFT_DRAWER_CONFIG_KEY] as BrushOverlayConfig | undefined,
  );
  const colorCfg = e.state.pluginConfig[ColorOptionsAPI.configKey] || {};

  return {
    // The full structured ColorValue, NOT a hex string: StrokeData carries the
    // wide-gamut currency all the way to `toWorkingLinearRgba` in the mapper.
    // Alpha is pinned to 1: the pending colour may carry a sampled/edited
    // alpha, but stroke coverage is governed by `brushOpacity` alone
    // (Photoshop semantics — the foreground colour has no alpha channel).
    color: {
      ...((colorCfg.pendingColor as ColorValue | undefined) ?? fromHex('#FFFFFF')),
      alpha: 1,
    },
    size: craft.brushSize ?? FALLBACK_BRUSH_SIZE,
    hardness: (craft.brushHardness ?? 80) / 100,
    opacity: (craft.brushOpacity ?? 100) / 100,
    // Normalize the tri-state config field: omitted = AA on.
    antiAliased: (craft.brushAntiAliased ?? true) !== false,
    // Input dynamics (all default off / neutral).
    stabilizer: craft.brushStabilizer ?? 0,
    pressureOpacity: craft.brushPressureOpacity === true,
    // Per-end taper fractions; fall back to the legacy single-slider key so
    // pre-split configs and old presets keep their behaviour.
    taperHead: (craft.brushTaperStart ?? craft.brushTaper ?? 0) / 100,
    taperTail: (craft.brushTaperEnd ?? craft.brushTaper ?? 0) / 100,
    velocity: craft.brushVelocity === true,
    // Round tips normalize to `undefined` so round strokes omit the field.
    tip: resolveTipShape(craft, 'brush'),
  };
}

/** Read the texture-stamp paint parameters out of BrushOverlay / ColorOptions config. */
export function readDabPaintParams(e: InteractionEvent, def: BrushDefinition): DabPaintParams {
  const craft = resolveBrushConfig(
    e.state.pluginConfig[BrushOverlayAPI.configKey] as BrushOverlayConfig | undefined,
    e.state.pluginConfig[LEGACY_CRAFT_DRAWER_CONFIG_KEY] as BrushOverlayConfig | undefined,
  );
  const colorCfg = e.state.pluginConfig[ColorOptionsAPI.configKey] || {};
  const tip = def.tip.kind === 'bitmap' ? def.tip : null;
  if (!tip) {
    // The router guarantees a bitmap tip; this is a defensive fallback.
    throw new Error('Dab stroke started without a bitmap-tip brush definition');
  }
  // Sliders are the authority once dialed; the definition's own opacity is the fallback seed.
  const rawOpacity = craft.brushOpacity
    ?? Math.round((def.defaults.opacity ?? 1) * 100);
  return {
    color: {
      ...((colorCfg.pendingColor as ColorValue | undefined) ?? fromHex('#FFFFFF')),
      alpha: 1,
    },
    size: craft.brushSize ?? def.defaults.size ?? FALLBACK_BRUSH_SIZE,
    opacity: rawOpacity / 100,
    pressureOpacity: craft.brushPressureOpacity
      ?? (def.defaults.dynamics.pressureOpacity === true),
    stabilizer: craft.brushStabilizer ?? def.defaults.dynamics.stabilizer ?? 0,
    spacing: tip.spacing,
    tipAssetId: tip.tipAssetId,
    // Finite-checked dialed reads: a NaN that slipped into the persisted
    // config must not enter the sampler or the GPU stamp stream — any NaN
    // poisons the whole fragment expression downstream. Falls back to the
    // definition's own tip when the dialed key is absent or non-finite.
    roundness: Number.isFinite(craft.brushTipRoundness as number)
      ? Math.min(Math.max((craft.brushTipRoundness as number) / 100, 0.05), 1)
      : tip.roundness,
    angleDeg: Number.isFinite(craft.brushTipAngleDeg as number)
      ? Math.min(Math.max(craft.brushTipAngleDeg as number, 0), 180)
      : tip.angleDeg,
    followDirection: craft.brushTipFollow ?? tip.followDirection,
    // Texture-jitter dials: the dialed keys rule once present; the definition's
    // own dynamics is the fallback seed. Finite-checked like every numeric read.
    sizeJitter: Number.isFinite(craft.brushSizeJitter as number)
      ? Math.min(Math.max((craft.brushSizeJitter as number) / 100, 0), 1)
      : (def.defaults.dynamics.sizeJitter ?? 0),
    angleJitterDeg: Number.isFinite(craft.brushAngleJitter as number)
      ? Math.min(Math.max(craft.brushAngleJitter as number, 0), 90)
      : (def.defaults.dynamics.angleJitterDeg ?? 0),
    scatter: Number.isFinite(craft.brushScatter as number)
      ? Math.min(Math.max((craft.brushScatter as number) / 100, 0), 1)
      : (def.defaults.dynamics.scatter ?? 0),
    seed: ++dabStrokeSeq,
  };
}
