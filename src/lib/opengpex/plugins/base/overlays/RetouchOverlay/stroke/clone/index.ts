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
import { buildRetouchFootprint, type RetouchToolContext } from '../shared/context';
import type { StrokeSession } from '../types';
import { CloneStrokeSession } from './cloneSession';
import { getCloneSourceFor } from './cloneSource';

const CLONE_SAMPLE_TARGET_DIM = 1280;

export function createCloneSession(ctx: RetouchToolContext): StrokeSession | null {
  const { e, frame, brushDiameter, hardness, captureLayers, activeDef, confinement } = ctx;
  const cloneSource = getCloneSourceFor(frame.id)?.anchor ?? null;
  if (!cloneSource) {
    e.actions.notifyHUD('Clone needs a source: Alt+Click to pick one', 'error');
    return null;
  }

  const maxDim = Math.max(frame.canvas.w, frame.canvas.h);
  let sampleScale = 1;
  if (maxDim > CLONE_SAMPLE_TARGET_DIM) {
    const targetScale = CLONE_SAMPLE_TARGET_DIM / maxDim;
    const minScale = Math.min(1, Math.max(0.25, 6 / brushDiameter));
    sampleScale = Math.min(1, Math.max(targetScale, minScale));
  }

  try {
    const compositePromise = e.pixels.render
      .capture(frame, { scale: sampleScale, layers: captureLayers })
      .then(sampleImageData);
    return new CloneStrokeSession(
      {
        brushDiameter,
        hardness,
        cloneSource,
        cloneFrameId: frame.id,
        canvasSize: { w: frame.canvas.w, h: frame.canvas.h },
        layers: e.layers,
        sampleScale,
        tipFootprint: buildRetouchFootprint(e, activeDef, brushDiameter, sampleScale),
      },
      compositePromise,
      confinement,
    );
  } catch (err) {
    console.warn('[RetouchOverlay] CloneStrokeSession creation failed:', err);
    return null;
  }
}
