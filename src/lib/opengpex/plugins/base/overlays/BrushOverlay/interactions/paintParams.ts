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

import { type ColorValue, fromHex } from '@opengpex/editor/core/color';
import type { StrokeTipShape } from '@opengpex/editor/core/types';
import type { BrushDefinition } from '@opengpex/editor/core/types/brush';
import { tipShapeFromCraftKeys } from '../panel/brushKeyMap';
import { LEGACY_CRAFT_DRAWER_CONFIG_KEY, resolveBrushConfig } from '../panel/useBrushPanel';
import { BrushOverlayAPI, type BrushOverlayConfig } from '../protocols';
import { ColorOptionsAPI } from '../../../options/ColorOptions/protocols';
import type { InteractionEvent } from '@opengpex/editor/core/types';

/** Only used when BrushOverlay has no persisted size yet. */
export const FALLBACK_BRUSH_SIZE = 12;

/**
 * Stamp spacing (fraction of the diameter) for ANALYTIC dab tips. Bitmap tips
 * carry their own authored `spacing`; analytic tips have no texture whose
 * grain could suggest one, so the engine fixes a tight default — dense enough
 * that a low flow rebuilds a smooth soft edge through stamp overlaps (the
 * airbrush look depends on this density).
 */
export const DEFAULT_ANALYTIC_DAB_SPACING = 0.25;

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
  /**
   * Registered bitmap tip asset. `undefined` = ANALYTIC soft-round tip mode:
   * the stroke payload omits the field (the absent-means-analytic convention)
   * and carries `tipHardness` / `tipAntiAliased` instead.
   */
  tipAssetId: string | undefined;
  /** Analytic soft-edge fraction 0..1 (1 = hard edge); bitmap strokes leave it undefined. */
  tipHardness?: number;
  /** Analytic edge AA toggle (absent = on); bitmap strokes leave it undefined. */
  tipAntiAliased?: boolean;
  /**
   * Per-stamp ink fraction 0..1 ("flow"): the sampler multiplies every
   * stamp's alpha by it and overlapping stamps rebuild ink through the
   * renderer's source-over accumulation. Same 0..1 domain as `opacity`, but
   * applied per stamp.
   */
  flow: number;
  /**
   * Dab wet edges: the shader remodulates each stamp's coverage by its own
   * screen-space rate of change (edge band enhanced, interior attenuated).
   * Frozen at pointerdown like every other parameter; the gesture payload
   * omits the field when false (absent-means-off convention). Unlike flow it
   * never enters the per-stamp alpha lane — it is a per-pixel shader input.
   */
  wetEdges: boolean;
  /**
   * Texture-combine carve depth 0..1 ("Texture Depth" slider is 0..100
   * percent): the shader multiplies the post-wet-edges coverage by
   * mix(1 - depth, 1, pattern). Frozen at pointerdown; 0 = off (the exact
   * byte-identity baseline — the gesture payload omits the whole texture
   * field at depth 0, absent-means-off convention).
   */
  textureDepth: number;
  /**
   * Texture-combine repeat scale in percent (10..400): the pattern tiles
   * 100/scale times across each stamp (100 = one full tile per stamp, 200 =
   * a 2x2 tiling). Frozen at pointerdown; only consumed when depth > 0.
   */
  textureScale: number;
  /** The builtin texture-pattern name to carve with. */
  texturePattern: string;
  /**
   * Noise-dissolve fraction 0..1 ("Noise" slider is 0..100 percent): the
   * shader dissolves each stamp's coverage per pixel — pixels below a
   * threshold hash lane (the `noise` fraction of them) multiply their
   * coverage by a residual-depth hash lane. Frozen at pointerdown; 0 = off
   * (the exact byte-identity baseline — the gesture payload omits the whole
   * noise field at 0, absent-means-off convention). Purely programmatic: no
   * asset, no prewarm.
   */
  noise: number;
  /**
   * Pressure-transfer dial fractions 0..1 ("Transfer Flow" / "Transfer
   * Opacity" sliders are 0..100 percent): the sampler additionally scales
   * every stamp's ink by mix(1, p, transferFlow) and mix(1, p,
   * transferOpacity) with `p` the RAW pen pressure interpolated per stamp —
   * independent of the pressureOpacity toggle that composes the point alpha
   * lane. Frozen at pointerdown; 0 = off (the byte-identity baseline — the
   * gesture payload omits the fields at 0, absent-means-off convention).
   */
  transferFlow: number;
  transferOpacity: number;
  /**
   * Color-dynamics jitter fractions 0..1 ("Color Jitter H/S/B" sliders are
   * 0..100 percent): every stamp re-tints the brush colour by one shader-
   * derived random triplet — hue circularly, saturation additively,
   * brightness multiplicatively, all over the working-gamut linear colour.
   * Frozen at pointerdown; all three at 0 = off (the byte-identity baseline
   * — the gesture payload omits the fields, absent-means-off convention).
   * Purely programmatic: no asset, no prewarm.
   */
  colorJitterHue: number;
  colorJitterSat: number;
  colorJitterBri: number;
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

/**
 * Read the vector paint parameters out of BrushOverlay / ColorOptions config.
 *
 * Dynamics resolution order (stabilizer / pressure opacity / per-end taper /
 * velocity): an explicitly dialed slider key wins; an absent key seeds from
 * the ACTIVE brush definition's own dynamics — the same definition-seed
 * pattern `readDabPaintParams` applies to every dab dial — and only a
 * definition-less brush service falls back to neutral. The retired
 * single-slider `brushTaper` key is deliberately NOT consulted here: through
 * the config resolver's read-only legacy fallback, a value dialed in the old
 * CraftDrawer era silently re-arms taper on every preset whose dynamics ship
 * 0, rendering a thin tapered needle the user never asked for (a preset whose
 * definition says "round cap" must draw a round cap until the user dials
 * taper themselves).
 */
export function readPaintParams(e: InteractionEvent): PaintParams {
  const craft = resolveBrushConfig(
    e.state.pluginConfig[BrushOverlayAPI.configKey] as BrushOverlayConfig | undefined,
    e.state.pluginConfig[LEGACY_CRAFT_DRAWER_CONFIG_KEY] as BrushOverlayConfig | undefined,
  );
  const colorCfg = e.state.pluginConfig[ColorOptionsAPI.configKey] || {};
  const dynamics = e.brushes.resolveActiveBrushForTool('brush')?.defaults.dynamics;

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
    // Input dynamics: dialed key first, the definition's own dynamics as the
    // seed, neutral as the last resort (all default off).
    stabilizer: craft.brushStabilizer ?? dynamics?.stabilizer ?? 0,
    pressureOpacity: (craft.brushPressureOpacity ?? dynamics?.pressureOpacity) === true,
    // Per-end taper fractions: the split slider keys are the only config
    // source (the per-end seeds are fractions, the slider keys are 0..100).
    taperHead:
      craft.brushTaperStart !== undefined
        ? craft.brushTaperStart / 100
        : (dynamics?.taperStart ?? 0),
    taperTail:
      craft.brushTaperEnd !== undefined
        ? craft.brushTaperEnd / 100
        : (dynamics?.taperEnd ?? 0),
    velocity: (craft.brushVelocity ?? dynamics?.velocity) === true,
    // Round tips normalize to `undefined` so round strokes omit the field.
    tip: resolveTipShape(craft, 'brush'),
  };
}

/**
 * Read the texture-stamp paint parameters out of BrushOverlay / ColorOptions
 * config, for BOTH tip modes:
 *
 * - BITMAP tips keep the legacy read verbatim (the registered texture rules
 *   spacing/shape; the dialed shape sliders only apply where the tip leaves
   * room) and now also carry `flow`.
 * - ANALYTIC tips (the soft-round dab tip) read the hardness / AA / shape
 *   sliders against the definition's own analytic tip as the fallback seed,
 *   and fix the stamp spacing to {@link DEFAULT_ANALYTIC_DAB_SPACING} — there
 *   is no authored texture spacing to inherit.
 *
 * `flow` reads the same way for both modes: the dialed slider first, then the
 * definition's default fraction, then full ink. `wetEdges` follows the same
 * pattern for booleans: the dialed switch rules when present (`=== true` is
 * on, an explicit false is off), and only an absent key falls back to the
 * definition's own default — the config key's absence and an explicit false
 * must both resolve to off.
 */
export function readDabPaintParams(e: InteractionEvent, def: BrushDefinition): DabPaintParams {
  const craft = resolveBrushConfig(
    e.state.pluginConfig[BrushOverlayAPI.configKey] as BrushOverlayConfig | undefined,
    e.state.pluginConfig[LEGACY_CRAFT_DRAWER_CONFIG_KEY] as BrushOverlayConfig | undefined,
  );
  const colorCfg = e.state.pluginConfig[ColorOptionsAPI.configKey] || {};
  const bitmapTip = def.tip.kind === 'bitmap' ? def.tip : null;
  const analyticTip = def.tip.kind === 'analytic' ? def.tip : null;
  // Flow: the dialed 0..100 slider rules, the definition's defaults.flow
  // fraction seeds the fallback, then full ink. Finite-checked + clamped like
  // every numeric read — a NaN must never enter the sampler's alpha lane.
  const rawFlow = craft.brushFlow ?? Math.round((def.defaults.flow ?? 1) * 100);
  const flow = Number.isFinite(rawFlow)
    ? Math.min(Math.max(rawFlow, 0), 100) / 100
    : 1;
  // Wet edges: the dialed switch rules when the key exists (=== true is on,
  // any other defined value is off); only an absent key falls back to the
  // definition's own wetEdges default, itself normalized through === true so
  // a malformed truthy payload can never arm the shader lane.
  const wetEdges = craft.brushWetEdges === true
    ? true
    : craft.brushWetEdges === undefined || craft.brushWetEdges === null
      ? def.defaults.wetEdges === true
      : false;
  // Texture combine: the dialed depth slider (0..100 percent) rules when
  // present, absent = 0 = off (the multiply-identity baseline — depth 0
  // output is byte-identical to the texture-off pipeline). Scale is the
  // per-stamp repeat percent (10..400), absent = 100 (one full tile across
  // each stamp). Finite-checked like every numeric read — a NaN that slipped
  // into the persisted config must not reach the GPU uniform block.
  // Texture dials fall back to the definition's own texture seeds when the
  // config key is absent (canvas-carrying presets arm their carve on pick).
  const rawTextureDepth = craft.brushTextureDepth
    ?? Math.round((def.defaults.texture?.depth ?? 0) * 100);
  const textureDepth = Number.isFinite(rawTextureDepth)
    ? Math.min(Math.max(rawTextureDepth, 0), 100) / 100
    : 0;
  const rawTextureScale = craft.brushTextureScale
    ?? Math.round(def.defaults.texture?.scale ?? 100);
  const textureScale = Number.isFinite(rawTextureScale)
    ? Math.min(Math.max(rawTextureScale, 10), 400)
    : 100;
  const texturePattern = def.defaults.texture?.pattern ?? 'canvas_weave';
  // Noise dissolve: the dialed 0..100 percent slider (linear 0..100 → 0..1,
  // no value domain or display curve), absent = 0 = off (the byte-identity
  // baseline). Finite-checked like every numeric read — a NaN that slipped
  // into the persisted config must not reach the GPU uniform block.
  const rawNoise = craft.brushNoise ?? 0;
  const noise = Number.isFinite(rawNoise)
    ? Math.min(Math.max(rawNoise, 0), 100) / 100
    : 0;
  // Pressure transfer: the dialed 0..100 percent sliders rule when present;
  // an absent key falls back to the definition's own dynamics fraction (× 100
  // slider scale), itself defaulting to 0 = off. Finite-checked + clamped like
  // every numeric read — a NaN that slipped into the persisted config must
  // never enter the sampler's alpha lane.
  const rawTransferFlow = craft.brushTransferFlow
    ?? Math.round((def.defaults.dynamics.transferFlow ?? 0) * 100);
  const transferFlow = Number.isFinite(rawTransferFlow)
    ? Math.min(Math.max(rawTransferFlow, 0), 100) / 100
    : 0;
  const rawTransferOpacity = craft.brushTransferOpacity
    ?? Math.round((def.defaults.dynamics.transferOpacity ?? 0) * 100);
  const transferOpacity = Number.isFinite(rawTransferOpacity)
    ? Math.min(Math.max(rawTransferOpacity, 0), 100) / 100
    : 0;
  // Color dynamics: the dialed 0..100 percent sliders rule when present; an
  // absent key falls back to the definition's own dynamics fraction (× 100
  // slider scale), itself defaulting to 0 = off — the `?? 0` lands BEFORE
  // the × 100 so an absent fraction never reads as a dialed value.
  // Finite-checked + clamped like every numeric read — a NaN that slipped
  // into the persisted config must never reach the GPU uniform block.
  const rawColorJitterHue = craft.brushColorJitterHue
    ?? Math.round((def.defaults.dynamics.colorJitterHue ?? 0) * 100);
  const colorJitterHue = Number.isFinite(rawColorJitterHue)
    ? Math.min(Math.max(rawColorJitterHue, 0), 100) / 100
    : 0;
  const rawColorJitterSat = craft.brushColorJitterSat
    ?? Math.round((def.defaults.dynamics.colorJitterSat ?? 0) * 100);
  const colorJitterSat = Number.isFinite(rawColorJitterSat)
    ? Math.min(Math.max(rawColorJitterSat, 0), 100) / 100
    : 0;
  const rawColorJitterBri = craft.brushColorJitterBri
    ?? Math.round((def.defaults.dynamics.colorJitterBri ?? 0) * 100);
  const colorJitterBri = Number.isFinite(rawColorJitterBri)
    ? Math.min(Math.max(rawColorJitterBri, 0), 100) / 100
    : 0;
  // Sliders are the authority once dialed; the definition's own opacity is the fallback seed.
  const rawOpacity = craft.brushOpacity
    ?? Math.round((def.defaults.opacity ?? 1) * 100);
  if (bitmapTip) {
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
      spacing: bitmapTip.spacing,
      tipAssetId: bitmapTip.tipAssetId,
      flow,
      wetEdges,
      textureDepth,
      textureScale,
      texturePattern,
      noise,
      transferFlow,
      transferOpacity,
      colorJitterHue,
      colorJitterSat,
      colorJitterBri,
      // Finite-checked dialed reads: a NaN that slipped into the persisted
      // config must not enter the sampler or the GPU stamp stream — any NaN
      // poisons the whole fragment expression downstream. Falls back to the
      // definition's own tip when the dialed key is absent or non-finite.
      roundness: Number.isFinite(craft.brushTipRoundness as number)
        ? Math.min(Math.max((craft.brushTipRoundness as number) / 100, 0.05), 1)
        : bitmapTip.roundness,
      angleDeg: Number.isFinite(craft.brushTipAngleDeg as number)
        ? Math.min(Math.max(craft.brushTipAngleDeg as number, 0), 180)
        : bitmapTip.angleDeg,
      followDirection: craft.brushTipFollow ?? bitmapTip.followDirection,
      // Texture-jitter dials: the dialed keys rule once present; the definition's
      // own dynamics is the fallback seed. Finite-checked like every numeric
      // read. sizeJitter stays a 0..1 fraction; scatter widens to the slider's
      // 400% ceiling (4.0 diameters) — uniform-radius sampling puts the mean
      // perpendicular offset at only ~0.32 of the amplitude, so the expressive
      // spatter range needs the headroom the old 1.0 cap could never reach.
      sizeJitter: Number.isFinite(craft.brushSizeJitter as number)
        ? Math.min(Math.max((craft.brushSizeJitter as number) / 100, 0), 1)
        : (def.defaults.dynamics.sizeJitter ?? 0),
      angleJitterDeg: Number.isFinite(craft.brushAngleJitter as number)
        ? Math.min(Math.max(craft.brushAngleJitter as number, 0), 90)
        : (def.defaults.dynamics.angleJitterDeg ?? 0),
      scatter: Number.isFinite(craft.brushScatter as number)
        ? Math.min(Math.max((craft.brushScatter as number) / 100, 0), 4)
        : (def.defaults.dynamics.scatter ?? 0),
      seed: ++dabStrokeSeq,
    };
  }
  if (!analyticTip) {
    // Unreachable over BrushTip's two-member union; a defensive guard keeps
    // the narrowing honest without a runtime throw on legacy payloads.
    throw new Error('Dab stroke started with an unknown tip kind');
  }
  // Analytic soft-round path: hardness / AA / shape read the shared sliders,
  // falling back to the definition's own analytic tip fields.
  const rawHardness = craft.brushHardness ?? Math.round(analyticTip.hardness * 100);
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
    // No authored texture spacing to inherit — the engine's tight analytic default.
    spacing: DEFAULT_ANALYTIC_DAB_SPACING,
    // Payload convention: absent tipAssetId = analytic mode.
    tipAssetId: undefined,
    tipHardness: Number.isFinite(rawHardness)
      ? Math.min(Math.max(rawHardness, 0), 100) / 100
      : analyticTip.hardness,
    tipAntiAliased: (craft.brushAntiAliased ?? analyticTip.antiAliased) !== false,
    flow,
    wetEdges,
    textureDepth,
    textureScale,
    texturePattern,
    noise,
    transferFlow,
    transferOpacity,
    colorJitterHue,
    colorJitterSat,
    colorJitterBri,
    roundness: Number.isFinite(craft.brushTipRoundness as number)
      ? Math.min(Math.max((craft.brushTipRoundness as number) / 100, 0.05), 1)
      : analyticTip.roundness,
    angleDeg: Number.isFinite(craft.brushTipAngleDeg as number)
      ? Math.min(Math.max(craft.brushTipAngleDeg as number, 0), 180)
      : analyticTip.angleDeg,
    followDirection: craft.brushTipFollow ?? analyticTip.followDirection,
    sizeJitter: Number.isFinite(craft.brushSizeJitter as number)
      ? Math.min(Math.max((craft.brushSizeJitter as number) / 100, 0), 1)
      : (def.defaults.dynamics.sizeJitter ?? 0),
    angleJitterDeg: Number.isFinite(craft.brushAngleJitter as number)
      ? Math.min(Math.max(craft.brushAngleJitter as number, 0), 90)
      : (def.defaults.dynamics.angleJitterDeg ?? 0),
    scatter: Number.isFinite(craft.brushScatter as number)
      ? Math.min(Math.max((craft.brushScatter as number) / 100, 0), 4)
      : (def.defaults.dynamics.scatter ?? 0),
    seed: ++dabStrokeSeq,
  };
}
