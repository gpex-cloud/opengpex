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
import type { RetouchToolContext } from '../shared/context';
import type { StrokeSession } from '../types';
import { MosaicStrokeSession } from './mosaicSession';

const MOSAIC_SAMPLE_TARGET_DIM = 640;

export function createMosaicSession(ctx: RetouchToolContext): StrokeSession | null {
  const { e, frame, brushDiameter, blockSize, captureLayers, confinement } = ctx;
  const maxDim = Math.max(frame.canvas.w, frame.canvas.h);
  let sampleScale = 1;
  if (maxDim > MOSAIC_SAMPLE_TARGET_DIM) {
    const targetScale = MOSAIC_SAMPLE_TARGET_DIM / maxDim;
    const minScale = blockSize > 0 ? Math.min(1, 1 / blockSize) : targetScale;
    sampleScale = Math.min(1, Math.max(targetScale, minScale));
  }

  try {
    const compositePromise = e.pixels.render
      .capture(frame, { scale: sampleScale, layers: captureLayers })
      .then(sampleImageData);
    return new MosaicStrokeSession(
      {
        brushDiameter,
        blockSize,
        canvasSize: { w: frame.canvas.w, h: frame.canvas.h },
        layers: e.layers,
        sampleScale,
      },
      compositePromise,
      confinement,
    );
  } catch (err) {
    console.warn('[RetouchOverlay] MosaicStrokeSession creation failed:', err);
    return null;
  }
}
