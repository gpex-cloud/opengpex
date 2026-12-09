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

import type { SampledPixels } from '@opengpex/editor/core/engine/types';
import { asWorldShape } from '@opengpex/editor/core/types';
import { buildRetouchFootprint, type RetouchToolContext } from '../shared/context';
import type { StrokeSession } from '../types';
import { CloneStrokeSession } from './cloneSession';
import { getCloneSourceFor } from './cloneSource';
import {
  CloneSourceSurface, decodeCaptureToLinearWindow, resolveCloneCacheBudgetBytes,
  type CaptureFn, type IntRect,
} from './sourceSurface';

/**
 * Builds the clone stroke's capture backend: one incremental 1:1 GPU ROI
 * readback per capture group, decoded straight into the working-linear
 * window the clone kernel copies verbatim. Canvas-space rect → world-space
 * ROI uses the canvas-origin convention (canvas (0,0) = world (-w/2, -h/2)),
 * and the returned rect is the readback's OWN lattice-snapped coverage so
 * cached blocks always align with the pixels they hold.
 */
function buildCaptureFn(ctx: RetouchToolContext): CaptureFn {
  const { e, frame, captureLayers } = ctx;
  return async (rect: IntRect) => {
    const snap: SampledPixels = await e.pixels.render.capture(frame, {
      layers: captureLayers,
      scale: 1,
      roi: asWorldShape({
        x: rect.x - frame.canvas.w / 2,
        y: rect.y - frame.canvas.h / 2,
        w: rect.w,
        h: rect.h,
      }),
    });
    return {
      rect: {
        // `bounds` is the world rect actually covered; back to canvas space.
        x: Math.round(snap.bounds.x + frame.canvas.w / 2),
        y: Math.round(snap.bounds.y + frame.canvas.h / 2),
        w: snap.width,
        h: snap.height,
      },
      data: decodeCaptureToLinearWindow(snap),
    };
  };
}

export function createCloneSession(ctx: RetouchToolContext): StrokeSession | null {
  const { e, frame, brushDiameter, hardness, activeDef, confinement } = ctx;
  const cloneSource = getCloneSourceFor(frame.id)?.anchor ?? null;
  if (!cloneSource) {
    e.actions.notifyHUD('Clone needs a source: Alt+Click to pick one', 'error');
    return null;
  }

  try {
    // Empty ROI cache at gesture start; the first stamp registers the first
    // capture group. No whole-canvas snapshot anymore: resident memory is
    // proportional to the stroke footprint, bounded by the device-tier budget.
    const surface = CloneSourceSurface.create({
      canvas: { w: frame.canvas.w, h: frame.canvas.h },
      capture: buildCaptureFn(ctx),
      budgetBytes: resolveCloneCacheBudgetBytes(e.pixels.system?.gpuInfo?.()),
    });
    // The session wires the landing drain itself (surface exists first).
    return new CloneStrokeSession(
      {
        brushDiameter,
        hardness,
        cloneSource,
        cloneFrameId: frame.id,
        canvasSize: { w: frame.canvas.w, h: frame.canvas.h },
        layers: e.layers,
        sourceSurface: surface,
        tipFootprint: buildRetouchFootprint(e, activeDef, brushDiameter, 1),
      },
      confinement,
    );
  } catch (err) {
    console.warn('[RetouchOverlay] CloneStrokeSession creation failed:', err);
    return null;
  }
}
