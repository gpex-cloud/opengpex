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
 * lutResidents.ts — the 1D/3D LUT resident family.
 *
 * Family contract: upload-once-IMMUTABLE small resources. A LUT's id is a
 * deterministic content hash over its table, so "already resident" ⇒ same
 * pixels ⇒ re-upload is a guaranteed no-op and there is no version stamp, no
 * epoch participation (the composite signature never churns because of a LUT),
 * and no in-place mutation — a changed grade chain resolves to a NEW id and a
 * NEW texture, while the old one leaves via the explicit `releaseLut*`.
 *
 * Unlike the asset/volatile families, LUTs do NOT park in the shared
 * resolution table: the RenderGraph consumes them through per-key resolver
 * closures (`resolveLutView` / `resolveLut3dView`), never by enumerating a
 * map, so their own two maps stay private here.
 *
 * @module core/engine/gpu/registry/lutResidents
 */

import { GPUTextureUsage } from '../constants';
import type { ResidentAssetHost } from './assetResidents';
import type { LutUpload } from '@opengpex/editor/core/engine/pipeline/IEngine';
import type { Lut3dUpload } from '@opengpex/editor/core/engine/pipeline/scene/lut3dPlan';

export class LutResidents {
  private readonly luts = new Map<string, { texture: GPUTexture; view: GPUTextureView }>();
  private readonly luts3d = new Map<string, { texture: GPUTexture; view: GPUTextureView }>();

  constructor(private readonly host: ResidentAssetHost) {}

  uploadLut(lut: LutUpload): void {
    if (!this.host.isReady()) return;
    if (this.luts.has(lut.lutId)) return;

    const device = this.host.getDevice()!;
    const rows = Math.max(1, lut.rows);
    const texture = device.createTexture({
      size: [lut.width, rows, 1],
      dimension: '2d',
      format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      label: `LUT atlas (${lut.lutId})`,
    });
    device.queue.writeTexture(
      { texture },
      lut.data,
      { bytesPerRow: lut.width * 8, rowsPerImage: rows },
      [lut.width, rows, 1],
    );
    this.luts.set(lut.lutId, { texture, view: texture.createView({ dimension: '2d' }) });
  }

  releaseLut(lutId: string): void {
    const entry = this.luts.get(lutId);
    if (entry) {
      entry.texture.destroy();
      this.luts.delete(lutId);
    }
  }

  getLutView(lutId: string): GPUTextureView | undefined {
    return this.luts.get(lutId)?.view;
  }

  uploadLut3d(lut: Lut3dUpload): void {
    if (!this.host.isReady()) return;
    if (this.luts3d.has(lut.lutId)) return;

    const device = this.host.getDevice()!;
    const texture = device.createTexture({
      size: [lut.size, lut.size, lut.size],
      dimension: '3d',
      format: lut.format,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      label: `LUT3D (${lut.lutId})`,
    });
    device.queue.writeTexture(
      { texture },
      lut.data,
      { bytesPerRow: lut.bytesPerRow, rowsPerImage: lut.size },
      [lut.size, lut.size, lut.size],
    );
    this.luts3d.set(lut.lutId, { texture, view: texture.createView({ dimension: '3d' }) });
  }

  releaseLut3d(lutId: string): void {
    const entry = this.luts3d.get(lutId);
    if (entry) {
      entry.texture.destroy();
      this.luts3d.delete(lutId);
    }
  }

  getLut3dView(lutId: string): GPUTextureView | undefined {
    return this.luts3d.get(lutId)?.view;
  }

  clear(): void {
    for (const entry of this.luts.values()) {
      entry.texture.destroy();
    }
    this.luts.clear();
    for (const entry of this.luts3d.values()) {
      entry.texture.destroy();
    }
    this.luts3d.clear();
  }
}
