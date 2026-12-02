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
import { ArcLengthFollower } from '../shared/follow';
import { BaseTiledStrokeSession } from '../shared/baseSession';
import { RETOUCH_HARD_SPACING_RATIO, RETOUCH_SPACING_RATIO, type Point2D } from '../types';
import { cloneStamp } from './cloneKernel';
import { beginCloneStroke, getCloneOriginFor } from './cloneSource';

export interface CloneSessionConfig {
  readonly brushDiameter: number;
  readonly hardness?: number;
  readonly cloneSource: Point2D;
  readonly cloneFrameId?: string;
  readonly canvasSize: { w: number; h: number };
  readonly layers: LayerService;
  readonly sampleScale: number;
  readonly tipFootprint?: { data: Float32Array; side: number };
}

/** Aligned clone-stamp stroke session sampling from a user-picked source anchor. */
export class CloneStrokeSession extends BaseTiledStrokeSession {
  private readonly config: CloneSessionConfig;
  private strokeStart: Point2D | null = null;

  constructor(
    config: CloneSessionConfig,
    compositePromise: Promise<ImageData>,
    confinement: LocalPolygon | null = null,
  ) {
    const hard = (config.hardness ?? 75) / 100 >= 0.9;
    const ratio = hard ? RETOUCH_HARD_SPACING_RATIO : RETOUCH_SPACING_RATIO;
    const follower = new ArcLengthFollower(Math.max(1, config.brushDiameter * ratio));
    super(
      {
        mode: 'clone',
        canvasSize: config.canvasSize,
        layers: config.layers,
        sampleScale: config.sampleScale,
      },
      compositePromise,
      confinement,
      follower,
    );
    this.config = config;
  }

  protected override onBeforeBegin(point: Point2D): void {
    const frameId = this.config.cloneFrameId ?? '';
    beginCloneStroke(frameId, point);
    this.strokeStart = getCloneOriginFor(frameId) ?? { x: point.x, y: point.y };
  }

  protected stampAt(cx: number, cy: number): void {
    const { cloneSource, hardness } = this.config;
    const radius = this.config.brushDiameter / 2;
    if ((hardness ?? 75) / 100 >= 0.9) {
      cx = Math.round(cx);
      cy = Math.round(cy);
    }

    if (this.outsideConfinement(cx, cy, radius)) return;

    const start = this.strokeStart ?? { x: cx, y: cy };
    const sourceData = this.sourceImageData!;
    const patch = cloneStamp({
      source: sourceData,
      cx: cx * this.sampleScale,
      cy: cy * this.sampleScale,
      sx: (cloneSource.x + (cx - start.x)) * this.sampleScale,
      sy: (cloneSource.y + (cy - start.y)) * this.sampleScale,
      radius: Math.max(1, radius * this.sampleScale),
      hardness: (hardness ?? 75) / 100,
      footprint: this.config.tipFootprint,
    });
    if (patch.size <= 0) return;

    const targetSize = Math.ceil(radius) * 2;
    const linearPatch = BaseTiledStrokeSession.upscalePatchBilinear(
      BaseTiledStrokeSession.decodeSrgbPatch(patch.data, patch.size),
      targetSize,
    );
    this.blendPatch(cx - targetSize / 2, cy - targetSize / 2, linearPatch);
  }
}
