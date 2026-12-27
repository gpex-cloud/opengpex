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
 * Retouch Stroke Session Factory
 *
 * Resolves shared gesture context (active layer, scoped config, size preset,
 * selection confinement) and dispatches cleanly to the active tool module.
 */

import type { Frame, InteractionEvent } from '@opengpex/editor/core/types';
import { LayerUtils } from '@opengpex/editor/core/layer/utils';
import {
  DODGE_BURN_EXPOSURE_DEFAULT,
  DODGE_BURN_EXPOSURE_MAX,
  DODGE_BURN_EXPOSURE_MIN,
  DODGE_BURN_PROTECT_TONES_DEFAULT,
  MOSAIC_BLOCK_SIZE_DEFAULT,
  MOSAIC_BLOCK_SIZE_MAX,
  MOSAIC_BLOCK_SIZE_MIN,
  RED_EYE_DARKEN_DEFAULT,
  RED_EYE_DARKEN_MAX,
  RED_EYE_DARKEN_MIN,
  RED_EYE_SENSITIVITY_DEFAULT,
  RED_EYE_SENSITIVITY_MAX,
  RED_EYE_SENSITIVITY_MIN,
  SPONGE_FLOW_DEFAULT,
  SPONGE_FLOW_MAX,
  SPONGE_FLOW_MIN,
  SPONGE_VIBRANCE_DEFAULT,
  normalizeSpongeMode,
  normalizeTonalRange,
} from '@opengpex/editor/core/layer/filters';
import { RETOUCH_SIZE_PRESETS } from '../paramSpecs';
import { RetouchOverlayAPI, type RetouchOverlayConfig } from '../protocols';
import {
  LEGACY_CRAFT_DRAWER_CONFIG_KEY,
  normalizeRetouchSampleScope,
  resolveRetouchConfig,
  type LegacyRetouchFields,
} from '../panel/useRetouchPanel';
import { resolveRetouchTipDials } from '../panel/retouchKeyMap';
import { nextCoverageStrokeSeed } from '@opengpex/editor/core/brush/strokeSampling';
import { createMaskedFilterSession } from './maskedFilter';
import { createCloneSession } from './clone';
import { createHealSession } from './heal';
import type { RetouchToolContext } from './shared/context';
import { normalizeRetouchMode, type RetouchMode, type StrokeSession } from './types';
import { geometry } from '@opengpex/editor/core/geometry';

/**
 * blur / sharpen / mosaic share ONE session: they all paint the same filter
 * coverage mask and the instance's category decides the filter — the mask
 * painting itself is mode-agnostic.
 */
const MODE_FACTORIES: Record<RetouchMode, (ctx: RetouchToolContext) => StrokeSession | null> = {
  blur: createMaskedFilterSession,
  sharpen: createMaskedFilterSession,
  heal: createHealSession,
  clone: createCloneSession,
  mosaic: createMaskedFilterSession,
  dodge: createMaskedFilterSession,
  burn: createMaskedFilterSession,
  sponge: createMaskedFilterSession,
  redEye: createMaskedFilterSession,
};

/**
 * Creates a retouch StrokeSession for the active retouch mode.
 */
export function createRetouchSession(e: InteractionEvent): StrokeSession | null {
  const frame: Frame = e.activeFrame;
  const activeLayerId = frame.activeLayerId;
  const activeLayer = activeLayerId ? frame.layers.byId[activeLayerId] : null;

  if (!activeLayer) {
    e.actions.notifyHUD('Retouch needs a target layer', 'error');
    return null;
  }

  const hasPixelContent = frame.layers.order.some(id => {
    const l = frame.layers.byId[id];
    // Content existence keys off the persistent asset id: every bitmap
    // layer's pixels live under a registered asset.
    return l.visible && !l.hostId && l.type === 'image' && !!l.assetId;
  });
  if (!hasPixelContent) {
    e.actions.notifyHUD('Retouch needs visible image/paint content', 'error');
    return null;
  }

  const ownSlice = e.state.pluginConfig[RetouchOverlayAPI.configKey] as
    | RetouchOverlayConfig
    | undefined;
  const legacySlice = e.state.pluginConfig[LEGACY_CRAFT_DRAWER_CONFIG_KEY] as
    | LegacyRetouchFields
    | undefined;
  const retouchConfig = resolveRetouchConfig(ownSlice, legacySlice);
  const mode = normalizeRetouchMode(retouchConfig.retouchToolMode);
  const preset = retouchConfig.retouchSizePreset ?? 'M';
  const presetData =
    RETOUCH_SIZE_PRESETS[preset as keyof typeof RETOUCH_SIZE_PRESETS] ?? RETOUCH_SIZE_PRESETS['M'];
  const customDiameter = retouchConfig.retouchStampDiameter;
  const isCustomDiameter = customDiameter != null && customDiameter > 0;
  const brushDiameter = isCustomDiameter ? customDiameter : presetData.brushDiameter;
  // Block Size is independent of Diameter/presets; falls back to the factory
  // default (16 px) when no explicit Block Size dial value is stored.
  const blockSize =
    retouchConfig.retouchBlockSize != null
      ? Math.max(
          MOSAIC_BLOCK_SIZE_MIN,
          Math.min(MOSAIC_BLOCK_SIZE_MAX, Math.round(retouchConfig.retouchBlockSize)),
        )
      : MOSAIC_BLOCK_SIZE_DEFAULT;

  const sigma = retouchConfig.retouchBlurRadius ?? 4;
  const strength = (retouchConfig.retouchBlurStrength ?? 60) / 100;
  const rawExposure = mode === 'burn' ? retouchConfig.retouchBurnExposure : retouchConfig.retouchDodgeExposure;
  const exposure = rawExposure == null
    ? DODGE_BURN_EXPOSURE_DEFAULT
    : Math.max(DODGE_BURN_EXPOSURE_MIN, Math.min(DODGE_BURN_EXPOSURE_MAX, Math.round(rawExposure)));
  const range = normalizeTonalRange(
    mode === 'burn' ? retouchConfig.retouchBurnRange : retouchConfig.retouchDodgeRange,
  );
  const rawProtectTones =
    mode === 'burn' ? retouchConfig.retouchBurnProtectTones : retouchConfig.retouchDodgeProtectTones;
  const protectTones =
    typeof rawProtectTones === 'boolean' ? rawProtectTones : DODGE_BURN_PROTECT_TONES_DEFAULT;
  const rawSpongeFlow = retouchConfig.retouchSpongeFlow;
  const spongeFlow = rawSpongeFlow == null
    ? SPONGE_FLOW_DEFAULT
    : Math.max(SPONGE_FLOW_MIN, Math.min(SPONGE_FLOW_MAX, Math.round(rawSpongeFlow)));
  const spongeMode = normalizeSpongeMode(retouchConfig.retouchSpongeMode);
  const spongeVibrance = typeof retouchConfig.retouchSpongeVibrance === 'boolean'
    ? retouchConfig.retouchSpongeVibrance
    : SPONGE_VIBRANCE_DEFAULT;
  const rawRedEyeDarken = retouchConfig.retouchRedEyeDarken;
  const redEyeDarken = rawRedEyeDarken == null
    ? RED_EYE_DARKEN_DEFAULT
    : Math.max(RED_EYE_DARKEN_MIN, Math.min(RED_EYE_DARKEN_MAX, Math.round(rawRedEyeDarken)));
  const rawRedEyeSensitivity = retouchConfig.retouchRedEyeSensitivity;
  const redEyeSensitivity = rawRedEyeSensitivity == null
    ? RED_EYE_SENSITIVITY_DEFAULT
    : Math.max(RED_EYE_SENSITIVITY_MIN, Math.min(RED_EYE_SENSITIVITY_MAX, Math.round(rawRedEyeSensitivity)));
  const hardness = retouchConfig.retouchHardness ?? 75;

  const sampleScopeMode = normalizeRetouchSampleScope(retouchConfig.retouchSampleScope);
  const targetLayerId = activeLayer.hostId ?? activeLayer.id;
  const captureLayers =
    sampleScopeMode === 'up-to'
      ? LayerUtils.getLayersBelow(frame, targetLayerId)
      : LayerUtils.getLayerOrGroupMembers(frame, targetLayerId);

  // Effective filter-mask op AT GESTURE START: Alt held = transient Restore,
  // plain press = Paint. The masked-filter session re-reads the Alt channel
  // on every move, so this initial value only seeds the first dab (and the
  // remove-path target resolution below) — it is not a sticky mode.
  const maskAction = e.spring.alt === true ? 'remove' : 'add';

  const confinement =
    frame.confinement && frame.confinement.rect.w > 0 && frame.confinement.rect.h > 0
      ? geometry.polygon.translatePolygon(frame.confinement, 0, 0)
      : null;

  // The RETOUCH tool slot's own brush: the coverage consumers (clone, heal,
  // blur, sharpen) render stroke coverage through the brush engine (the same
  // producers the Brush gesture runs), so the stroke shape is this slot's
  // definition — never the brush/eraser slots', never a Retouch-side
  // re-implementation. The tip dials read the SAME resolver chain the panel
  // displays (`resolveRetouchTipDials`): the persisted config key wins, an
  // absent key reads the retouch tuned account when the posture dialed one
  // before, and otherwise the definition's own defaults; only the rows the
  // definition shows and leaves enabled reach the stroke. Mosaic ignores it
  // (frozen square stamp).
  const retouchBrushDef = e.brushes.resolveActiveBrushForTool('retouch');
  const retouchBrush = retouchBrushDef
    ? {
        def: retouchBrushDef,
        dials: resolveRetouchTipDials(
          retouchBrushDef,
          ownSlice,
          e.brushes.getTunedParams('retouch', retouchBrushDef.id),
        ),
        seed: nextCoverageStrokeSeed(),
      }
    : undefined;

  return MODE_FACTORIES[mode]({
    e,
    frame,
    mode,
    brushDiameter,
    blockSize,
    sigma,
    strength,
    exposure,
    range,
    protectTones,
    spongeFlow,
    spongeMode,
    spongeVibrance,
    redEyeDarken,
    redEyeSensitivity,
    hardness,
    maskAction,
    captureLayers,
    confinement,
    retouchBrush,
  });
}
