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
 * assetResidents.ts — the ASSET-DERIVED resident family + the shared
 * resolution table it (and the volatile family) park entries in.
 *
 * Family contract: identity = content-addressed `assetId`, lifecycle = the
 * asset's own. `uploadSource` is the entry: it arbitrates identity by source
 * reference + version stamp (identical source object AND version ⇒ the pixels
 * already landed — no copy, no epoch bump), re-transfers on genuine change,
 * and bumps the shared epoch ledger. Eviction (`release`) is explicit and
 * caller-driven; there is no gesture-period protection because these residents
 * are not gesture-scoped.
 *
 * The SINGLE resolution table (`ResidentAssetTable`) is deliberately a shared
 * substrate: the RenderGraph contract resolves draw sources from ONE
 * `assets: Map<string, LayerTexture>` (see `getAssetsMap`), so committed
 * assets, volatile tool-gesture previews, and adopted session textures must
 * all live in that one map. The families split the LIFECYCLE DISCIPLINE, not
 * the physical table — the volatile family composes this table for its own
 * entries (see tempResidents.ts).
 *
 * @module core/engine/gpu/registry/assetResidents
 */

import { LayerTexture } from '../resources/LayerTexture';
import { GPUTextureUsage } from '../constants';
import type { EpochLedger } from './epochLedger';
import type { UploadSource } from '@opengpex/editor/core/engine/pipeline/IEngine';

/** The device-backed host every resident family resolves through. */
export interface ResidentAssetHost {
  isReady(): boolean;
  getDevice(): GPUDevice | null;
}

/** Bookkeeping for one resident entry's dedup arbitration (source identity). */
export interface ResidentAssetMeta {
  source: ImageBitmap | VideoFrame | OffscreenCanvas | Float32Array | Uint16Array;
  version?: number;
}

/**
 * The SINGLE shared resolution table: one textures map (what the RenderGraph's
 * `assets: Map` contract resolves against) + one source-meta map (what the
 * upload dedup arbitrates against). Both the asset family and the volatile
 * family write their entries here; `release` is the one destroy-and-drop
 * primitive either family uses.
 */
export class ResidentAssetTable {
  readonly textures = new Map<string, LayerTexture>();
  readonly sources = new Map<string, ResidentAssetMeta>();

  get(assetId: string): LayerTexture | undefined {
    return this.textures.get(assetId);
  }

  has(assetId: string): boolean {
    return this.textures.has(assetId);
  }

  /** Destroy one resident texture and drop both of its entries. Idempotent on
   * unknown ids. */
  release(assetId: string): void {
    const layerTex = this.textures.get(assetId);
    if (layerTex) {
      layerTex.destroy();
      this.textures.delete(assetId);
    }
    this.sources.delete(assetId);
  }
}

export class AssetResidents {
  private readonly table: ResidentAssetTable;
  private readonly ledger: EpochLedger;
  private alphaRedScratch: OffscreenCanvas | HTMLCanvasElement | null = null;

  constructor(
    private readonly host: ResidentAssetHost,
    table: ResidentAssetTable,
    ledger: EpochLedger,
  ) {
    this.table = table;
    this.ledger = ledger;
  }

  /** The unified resolution view — the RenderGraph's `assets: Map` contract. */
  getAssetsMap(): Map<string, LayerTexture> {
    return this.table.textures;
  }

  /** Per-key read of one resident texture — the narrow accessor contexts
   * expose as a resolver function when they must not hold the whole map. */
  getAsset(assetId: string): LayerTexture | undefined {
    return this.table.get(assetId);
  }

  getAssetEpoch(assetId: string): number {
    return this.ledger.epochOf(assetId);
  }

  has(assetId: string): boolean {
    return this.table.has(assetId);
  }

  release(assetId: string): void {
    this.table.release(assetId);
  }

  uploadSource(assetId: string, src: UploadSource, version?: number): void {
    if (!this.host.isReady()) return;

    const existing = this.table.get(assetId);
    const meta = this.table.sources.get(assetId);
    if (existing && meta) {
      // Skip upload only when the source object is the SAME reference AND
      // (when versioned) the version matches. A new canvas/bitmap object
      // always re-uploads regardless of version; unversioned uploads retain
      // exact source-reference equality deduplication.
      const unchanged =
        meta.source === src.data && (version === undefined || meta.version === version);
      if (unchanged) return;
    }

    const device = this.host.getDevice()!;
    this.table.release(assetId);

    let layerTex: LayerTexture;

    if (src.kind === 'bitmap') {
      const bitmap = src.data;
      const width = 'displayWidth' in bitmap ? bitmap.displayWidth : bitmap.width;
      const height = 'displayHeight' in bitmap ? bitmap.displayHeight : bitmap.height;

      const isMask = src.channel === 'r';
      const copySource: ImageBitmap | VideoFrame | OffscreenCanvas | HTMLCanvasElement = isMask
        ? this.maskAlphaToRed(bitmap, width, height)
        : bitmap;
      const format: GPUTextureFormat = isMask ? 'r8unorm' : 'rgba8unorm';

      const texture = device.createTexture({
        size: [width, height, 1],
        format,
        usage:
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_DST |
          GPUTextureUsage.RENDER_ATTACHMENT,
        label: `LayerAsset (${assetId})`,
      });

      const destColorSpace: GPUPredefinedColorSpace =
        src.gamut === 'display-p3' ? 'display-p3' : 'srgb';

      device.queue.copyExternalImageToTexture(
        { source: copySource },
        { texture, colorSpace: destColorSpace },
        [width, height],
      );

      layerTex = new LayerTexture({ texture, width, height, format });
    } else {
      const { w, h, format } = src.desc;
      const bytesPerPixel = format === 'rgba32float' ? 16 : 8;

      const texture = device.createTexture({
        size: [w, h, 1],
        format,
        usage:
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_DST |
          GPUTextureUsage.RENDER_ATTACHMENT,
        label: `LayerAsset (${assetId})`,
      });

      device.queue.writeTexture(
        { texture },
        src.data,
        { bytesPerRow: w * bytesPerPixel, rowsPerImage: h },
        [w, h, 1],
      );

      layerTex = new LayerTexture({ texture, width: w, height: h, format });
    }

    this.table.textures.set(assetId, layerTex);
    this.table.sources.set(assetId, { source: src.data, version });
    this.ledger.bump(assetId);
  }

  /** Destroy every resident and drop the whole table (device loss / engine
   * destroy). The ledger clear itself stamps the global version. */
  clear(): void {
    for (const asset of this.table.textures.values()) {
      asset.destroy();
    }
    this.table.textures.clear();
    this.table.sources.clear();
  }

  private maskAlphaToRed(
    bitmap: ImageBitmap | VideoFrame | OffscreenCanvas,
    width: number,
    height: number,
  ): OffscreenCanvas | HTMLCanvasElement {
    if (!this.alphaRedScratch) {
      this.alphaRedScratch =
        typeof OffscreenCanvas !== 'undefined'
          ? new OffscreenCanvas(width, height)
          : document.createElement('canvas');
    }
    const scratch = this.alphaRedScratch;
    if (scratch.width !== width) scratch.width = width;
    if (scratch.height !== height) scratch.height = height;
    const ctx = scratch.getContext('2d') as
      | CanvasRenderingContext2D
      | OffscreenCanvasRenderingContext2D
      | null;
    if (!ctx) {
      throw new Error('2D context unavailable for mask alpha→red upload conversion');
    }
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(bitmap as CanvasImageSource, 0, 0, width, height);
    return scratch;
  }
}
