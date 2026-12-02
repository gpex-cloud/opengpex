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
import type { RgbaFloatBuffer } from '../shared/tiledBuffer';
import { RETOUCH_SPACING_RATIO } from '../types';
import { blurStamp, sharpenStamp, SHARPEN_SIGMA } from './convKernel';

export interface BlurSharpenCpuSessionConfig {
  readonly mode: 'blur' | 'sharpen';
  readonly brushDiameter: number;
  readonly sigma: number;
  readonly strength: number;
  readonly hardness: number;
  readonly canvasSize: { w: number; h: number };
  readonly layers: LayerService;
  readonly sampleScale: number;
  readonly tipFootprint?: { data: Float32Array; side: number };
}

/** CPU fallback convolution session for blur and sharpen strokes. */
export class BlurSharpenCpuStrokeSession extends BaseTiledStrokeSession {
  private readonly config: BlurSharpenCpuSessionConfig;
  private linearStraight: RgbaFloatBuffer | null = null;

  constructor(
    config: BlurSharpenCpuSessionConfig,
    compositePromise: Promise<ImageData>,
    linearSource: Promise<RgbaFloatBuffer>,
    confinement: LocalPolygon | null = null,
  ) {
    const follower = new ArcLengthFollower(Math.max(1, config.brushDiameter * RETOUCH_SPACING_RATIO));
    const linearReady = linearSource
      .then((buf) => {
        this.linearStraight = buf;
      })
      .catch(() => {
        this.linearStraight = null;
      });
    super(
      {
        mode: config.mode,
        canvasSize: config.canvasSize,
        layers: config.layers,
        sampleScale: config.sampleScale,
      },
      compositePromise,
      confinement,
      follower,
      linearReady,
    );
    this.config = config;
  }

  protected stampAt(cx: number, cy: number): void {
    const radius = this.config.brushDiameter / 2;
    if (this.outsideConfinement(cx, cy, radius)) return;

    const linear = this.linearStraight;
    if (!linear) return;

    const scale = this.sampleScale;
    const kernelRadius = Math.max(1, radius * scale);
    const stamp = this.config.mode === 'blur' ? blurStamp : sharpenStamp;
    const patch = stamp({
      source: linear,
      cx: cx * scale,
      cy: cy * scale,
      radius: kernelRadius,
      sigma: this.config.mode === 'blur'
        ? Math.max(0.25, this.config.sigma * scale)
        : SHARPEN_SIGMA * scale,
      strength: this.config.strength,
      hardness: this.config.hardness / 100,
      footprint: this.config.tipFootprint,
    });
    if (patch.size <= 0) return;

    const targetSize = Math.ceil(radius) * 2;
    const scaledPatch = BaseTiledStrokeSession.upscalePatchBilinear(patch, targetSize);
    this.blendPatch(cx - targetSize / 2, cy - targetSize / 2, scaledPatch);
  }
}
