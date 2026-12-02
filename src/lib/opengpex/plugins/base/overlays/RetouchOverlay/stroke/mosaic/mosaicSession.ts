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

import type { LocalPolygon } from '@opengpex/editor/core/types';
import type { LayerService } from '@opengpex/editor/core/layer/types';
import { BaseTiledStrokeSession } from '../shared/baseSession';
import { pixelateAt, type PixelateContext } from './pixelateKernel';

export interface MosaicSessionConfig {
  readonly brushDiameter: number;
  readonly blockSize: number;
  readonly canvasSize: { w: number; h: number };
  readonly layers: LayerService;
  readonly sampleScale: number;
}

/**
 * Mosaic pixelation stroke session: stamps block-quantized cells onto the
 * shared tiled buffer without arc-length spacing (the block grid is its own
 * spatial domain, deduplicated per stroke via `processedBlocks`).
 */
export class MosaicStrokeSession extends BaseTiledStrokeSession {
  private readonly config: MosaicSessionConfig;
  private readonly processedBlocks = new Set<string>();

  constructor(
    config: MosaicSessionConfig,
    compositePromise: Promise<ImageData>,
    confinement: LocalPolygon | null = null,
  ) {
    super(
      {
        mode: 'mosaic',
        canvasSize: config.canvasSize,
        layers: config.layers,
        sampleScale: config.sampleScale,
      },
      compositePromise,
      confinement,
      null,
    );
    this.config = config;
  }

  protected stampAt(cx: number, cy: number): void {
    const dirty = {
      minX: this.dirtyMinX,
      minY: this.dirtyMinY,
      maxX: this.dirtyMaxX,
      maxY: this.dirtyMaxY,
    };
    const pc: PixelateContext = {
      source: this.sourceImageData!,
      canvasSize: this.canvasSize,
      blockSize: this.config.blockSize,
      brushRadius: this.config.brushDiameter / 2,
      sampleScale: this.sampleScale,
      processedBlocks: this.processedBlocks,
      confinementRect: this.confinement ? this.confinement.rect : null,
      emitBlock: (x, y, w, h, r, g, b, a) => {
        if (a <= 0 || w <= 0 || h <= 0) return;
        this.buffer.blendRectSourceOver(
          Math.floor(x),
          Math.floor(y),
          w,
          h,
          r,
          g,
          b,
          a,
          this.ensureConfinementMask(),
        );
        this.dirtyMinX = Math.min(this.dirtyMinX, Math.max(0, x));
        this.dirtyMinY = Math.min(this.dirtyMinY, Math.max(0, y));
        this.dirtyMaxX = Math.max(this.dirtyMaxX, Math.min(this.canvasSize.w, x + w));
        this.dirtyMaxY = Math.max(this.dirtyMaxY, Math.min(this.canvasSize.h, y + h));
      },
      dirty,
    };
    pixelateAt(pc, cx, cy);
    this.dirtyMinX = dirty.minX;
    this.dirtyMinY = dirty.minY;
    this.dirtyMaxX = dirty.maxX;
    this.dirtyMaxY = dirty.maxY;
  }
}
