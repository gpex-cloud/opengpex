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

import { sampleImageData } from '@opengpex/editor/core/engine/utils/sample-utils';
import { unpremultiplyEncodeGamutF32 } from '@opengpex/editor/core/engine/utils/readback-utils';
import {
  derivePoolBudget, POOL_BUDGET_DISCRETE,
} from '@opengpex/editor/core/engine/gpu/resources/poolBudget';
import { createRasterPreviewId } from '@opengpex/editor/core/state/volatile';
import { ensureBuiltinTipsReady } from '@opengpex/editor/core/brush/tip-assets';
import { tellDisplayProxyGamut, tellIsHighDepth } from '@opengpex/editor/core/color/policy';
import { WORKING_GAMUT } from '@opengpex/editor/core/color/gamut';
import type { SampledPixels } from '@opengpex/editor/core/engine/types';
import type { RetouchToolContext } from '../shared/context';
import type { StrokeSession } from '../types';
import type { RetouchSourceWindow } from '../shared/baseSession';
import { buildCloneCoverageParams } from '../clone';
import { buildCoverageGpuSeam } from '../shared/coverageFeed';
import { HealStrokeSession } from './healSession';

/**
 * Whole-composite heal capture caps, per the repo's single device-tier
 * precedent (`derivePoolBudget`): discrete/large-VRAM adapters heal from up
 * to a 2048px window (~67MB retained f32), integrated/low-VRAM ones from
 * 1280px (~26MB). Beyond the cap the capture downsamples and the session
 * upscales patches back — heal fills are smooth, so that costs detail, not
 * correctness.
 */
const HEAL_SAMPLE_TARGET_DIM_DISCRETE = 2048;
const HEAL_SAMPLE_TARGET_DIM_INTEGRATED = 1280;

/** The subset of the system diagnostics snapshot the tier decision reads. */
interface GpuTierFacts {
  readonly adapterInfo: { readonly vendor: string; readonly architecture: string };
  readonly limits: { readonly maxBufferSize: number };
}

/** Exported for the tier golden test — pure, no device access. */
export function resolveHealSampleTargetDim(info: GpuTierFacts | null | undefined): number {
  // Absent diagnostics (engine not init'ed, or a minimal embed) fall to the
  // discrete (larger) default, matching the tier helper's own unknown-adapter
  // posture (`derivePoolBudget` never starves an unknown adapter).
  if (!info) return HEAL_SAMPLE_TARGET_DIM_DISCRETE;
  return derivePoolBudget({
    adapterInfo: { vendor: info.adapterInfo.vendor, architecture: info.adapterInfo.architecture },
    limits: { maxBufferSize: info.limits.maxBufferSize },
  }) === POOL_BUDGET_DISCRETE
    ? HEAL_SAMPLE_TARGET_DIM_DISCRETE
    : HEAL_SAMPLE_TARGET_DIM_INTEGRATED;
}

/**
 * High-depth producer: the capture's premultiplied linear working-gamut
 * readback becomes a straight, NATIVE-document-gamut, TRC-encoded 0..255-scale
 * f32 window — full precision end to end, no byte floor. Un-premultiply and
 * the gamut matrix happen here so the kernel never touches them.
 */
function encodeHighDepthSourceWindow(snap: SampledPixels): RetouchSourceWindow {
  const encoded = unpremultiplyEncodeGamutF32(snap.linearPixels, snap.width, snap.height, {
    sourceGamut: WORKING_GAMUT,
    targetGamut: snap.gamut,
  });
  const data = new Float32Array(encoded.length);
  for (let i = 0; i < encoded.length; i++) data[i] = encoded[i] * 255;
  return { data, width: snap.width, height: snap.height, sourceGamut: snap.gamut };
}

export function createHealSession(ctx: RetouchToolContext): StrokeSession | null {
  const { e, frame, brushDiameter, hardness, captureLayers, confinement, retouchBrush } = ctx;
  const maxDim = Math.max(frame.canvas.w, frame.canvas.h);
  const targetDim = resolveHealSampleTargetDim(e.pixels.system?.gpuInfo?.());
  let sampleScale = 1;
  if (maxDim > targetDim) {
    const targetScale = targetDim / maxDim;
    const minScale = Math.min(1, Math.max(0.25, 6 / brushDiameter));
    sampleScale = Math.min(1, Math.max(targetScale, minScale));
  }

  // Depth gate on the DOCUMENT's own identity (the export/commit authority):
  // 8-bit documents keep their already-encoded bytes as the kernel source;
  // deeper documents take the full-precision f32 producer.
  const docHighDepth = tellIsHighDepth(
    frame.assetId ? e.assets.getPooled(frame.assetId)?.bitDepth : undefined,
  );

  try {
    const compositePromise = e.pixels.render
      .capture(frame, { scale: sampleScale, layers: captureLayers })
      .then((snap) => {
        if (docHighDepth) return encodeHighDepthSourceWindow(snap);
        const imageData = sampleImageData(snap);
        return {
          data: imageData.data,
          width: imageData.width,
          height: imageData.height,
          sourceGamut: tellDisplayProxyGamut(snap.gamut),
        };
      });
    // COVERAGE STROKE SHAPE: wired when the factory resolved the retouch
    // slot's brush and the pixel facade hosts the generic GPU-session gate.
    // The stamp's solve region and blend weights then follow the current
    // stroke's brush-engine coverage; without either, the session keeps the
    // historical parametric-disk behavior (the no-GPU degraded posture).
    const coverage = retouchBrush && e.pixels.session
      ? (() => {
        const coverageParams = buildCloneCoverageParams(
          retouchBrush.def,
          { size: brushDiameter, hardness: hardness / 100 },
          retouchBrush.dials,
          retouchBrush.seed,
        );
        const tipsReady = coverageParams.kind === 'dab' && coverageParams.params.tipAssetId
          ? ensureBuiltinTipsReady(e.assets)
          : undefined;
        return {
          previewId: createRasterPreviewId(),
          seam: buildCoverageGpuSeam(e),
          params: coverageParams,
          // The radius lane's pressure tracker keys its pen/mouse posture off
          // the gesture-start identity (the same input the coverage feed's
          // begin carries).
          gesture: { pointerType: e.pointer.pointerType },
          ...(tipsReady ? { tipsReady } : {}),
        };
      })()
      : undefined;
    return new HealStrokeSession(
      {
        brushDiameter,
        hardness,
        canvasSize: { w: frame.canvas.w, h: frame.canvas.h },
        layers: e.layers,
        sampleScale,
        ...(coverage ? { coverage } : {}),
      },
      compositePromise,
      confinement,
    );
  } catch (err) {
    console.warn('[RetouchOverlay] HealStrokeSession creation failed:', err);
    return null;
  }
}
