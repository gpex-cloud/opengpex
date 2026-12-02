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
import { unpremultiplyLinearF32 } from '@opengpex/editor/core/engine/utils/readback-utils';
import { buildRetouchFootprint, type RetouchToolContext } from '../shared/context';
import type { StrokeSession } from '../types';
import { BlurSharpenCpuStrokeSession } from './cpuSession';
import { RetouchGpuStrokeSession } from './gpuSession';

const CONV_SAMPLE_TARGET_DIM = 1280;

function createCpuBlurSharpenSession(ctx: RetouchToolContext): StrokeSession | null {
  const { e, frame, mode, brushDiameter, sigma, strength, hardness, captureLayers, activeDef, confinement } = ctx;
  const convMode: 'blur' | 'sharpen' = mode === 'sharpen' ? 'sharpen' : 'blur';
  const maxDim = Math.max(frame.canvas.w, frame.canvas.h);
  let sampleScale = 1;
  if (maxDim > CONV_SAMPLE_TARGET_DIM) {
    const targetScale = CONV_SAMPLE_TARGET_DIM / maxDim;
    const minScale = Math.min(1, Math.max(0.25, 2 / Math.max(1, sigma)));
    sampleScale = Math.min(1, Math.max(targetScale, minScale));
  }

  try {
    const capturePromise = e.pixels.render.capture(frame, {
      scale: sampleScale,
      layers: captureLayers,
    });
    const compositePromise = capturePromise.then(sampleImageData);
    const linearSource = capturePromise.then(cap => ({
      data: unpremultiplyLinearF32(cap.linearPixels, cap.width, cap.height),
      width: cap.width,
      height: cap.height,
    }));
    return new BlurSharpenCpuStrokeSession(
      {
        mode: convMode,
        brushDiameter,
        sigma,
        strength,
        hardness,
        canvasSize: { w: frame.canvas.w, h: frame.canvas.h },
        layers: e.layers,
        sampleScale,
        tipFootprint: buildRetouchFootprint(e, activeDef, brushDiameter, sampleScale),
      },
      compositePromise,
      linearSource,
      confinement,
    );
  } catch (err) {
    console.warn('[RetouchOverlay] BlurSharpenCpuStrokeSession creation failed:', err);
    return null;
  }
}

/**
 * Creates a blur/sharpen session: prefers the GPU stamp batch at 1:1 when
 * unconstrained, silently falling back to the CPU tiled convolution session
 * when WebGPU is unavailable or when a selection confinement mask is active.
 */
export function createBlurSharpenSession(ctx: RetouchToolContext): StrokeSession | null {
  if (ctx.confinement) {
    return createCpuBlurSharpenSession(ctx);
  }

  const { e, frame, mode, brushDiameter, sigma, strength, hardness, captureLayers, activeDef } = ctx;
  const convMode: 'blur' | 'sharpen' = mode === 'sharpen' ? 'sharpen' : 'blur';
  const canvas = { w: frame.canvas.w, h: frame.canvas.h };
  const capturePromise = e.pixels.render.capture(frame, {
    scale: 1,
    layers: captureLayers,
  });
  const handlePromise = capturePromise.then(cap => {
    const aligned = cap.scale === 1
      && cap.width === canvas.w
      && cap.height === canvas.h
      && cap.linearPixels.length >= canvas.w * canvas.h * 4;
    if (!aligned) return null;
    try {
      return e.pixels.render.createRetouchStampSession?.({
        canvas,
        base: { data: cap.linearPixels, width: cap.width, height: cap.height },
        frame,
      }) ?? null;
    } catch (err) {
      console.warn('[RetouchOverlay] GPU retouch session unavailable, falling back to CPU:', err);
      return null;
    }
  }).catch(() => null);

  try {
    return new RetouchGpuStrokeSession({
      brushDiameter,
      sigma,
      strength,
      hardness,
      mode: convMode,
      canvasSize: canvas,
      layers: e.layers,
      footprintGrid: buildRetouchFootprint(e, activeDef, brushDiameter, 1),
      handlePromise,
      cpuFallback: () => createCpuBlurSharpenSession(ctx),
    });
  } catch (err) {
    console.warn('[RetouchOverlay] GPU retouch session creation failed:', err);
    return createCpuBlurSharpenSession(ctx);
  }
}
