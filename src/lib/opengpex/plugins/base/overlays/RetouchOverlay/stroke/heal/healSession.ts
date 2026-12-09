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
import { BaseTiledStrokeSession, type RetouchSourceWindow } from '../shared/baseSession';
import { RETOUCH_HARD_SPACING_RATIO, RETOUCH_SPACING_RATIO } from '../types';
import { healStamp } from './healKernel';

export interface HealSessionConfig {
  readonly brushDiameter: number;
  readonly hardness?: number;
  readonly canvasSize: { w: number; h: number };
  readonly layers: LayerService;
  readonly sampleScale: number;
}

/** Spot-heal stroke session: harmonic fill + ring-band texture residual transfer. */
export class HealStrokeSession extends BaseTiledStrokeSession {
  private readonly brushDiameter: number;

  constructor(
    config: HealSessionConfig,
    compositePromise: Promise<RetouchSourceWindow | ImageData>,
    confinement: LocalPolygon | null = null,
  ) {
    const hard = (config.hardness ?? 75) / 100 >= 0.9;
    const ratio = hard ? RETOUCH_HARD_SPACING_RATIO : RETOUCH_SPACING_RATIO;
    const follower = new ArcLengthFollower(Math.max(1, config.brushDiameter * ratio));
    super(
      {
        mode: 'heal',
        canvasSize: config.canvasSize,
        layers: config.layers,
        sampleScale: config.sampleScale,
      },
      compositePromise,
      confinement,
      follower,
    );
    this.brushDiameter = config.brushDiameter;
  }

  protected stampAt(cx: number, cy: number): void {
    const radius = this.brushDiameter / 2;
    if (this.outsideConfinement(cx, cy, radius)) return;

    const sourceData = this.sourceWindow!;
    const targetSize = Math.ceil(radius) * 2;
    if (targetSize <= 0) return;

    // Perceptual sandwich: the kernel runs its calibrated math on the
    // transfer-encoded source (8-bit bytes feed verbatim — they are already
    // encoded), and this exit leg decodes the patch into the buffer's
    // working-gamut linear domain.
    const patch = healStamp({
      source: sourceData,
      cx: cx * this.sampleScale,
      cy: cy * this.sampleScale,
      radius: radius * this.sampleScale,
    });
    if (patch.size <= 0) return;

    const linearPatch = BaseTiledStrokeSession.upscalePatchBilinear(
      BaseTiledStrokeSession.decodePerceptualPatch(patch.data, patch.size, this.sourceGamut),
      targetSize,
    );
    this.blendPatch(cx - targetSize / 2, cy - targetSize / 2, linearPatch);
  }
}
