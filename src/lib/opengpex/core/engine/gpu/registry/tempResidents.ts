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
 * tempResidents.ts — temporary in-flight texture family (`registry.temp`).
 *
 * Hosts short-lived, namespaced textures whose pixels mutate in place across
 * interactive ticks (either uploaded from a 2D OffscreenCanvas via `upload`,
 * or produced directly on the GPU and registered via `adopt`). Entries share
 * the physical `ResidentAssetTable` with committed content-hash assets so the
 * RenderGraph resolves them with zero special-casing, while prefix conventions
 * keep key spaces disjoint. Every genuine mutation stamps the shared
 * `EpochLedger` so composite caches invalidate on the current frame.
 *
 * Unlike content-hash assets, temporary entries are never evicted by memory
 * pressure while active; their lifetime is strictly explicit (`upload`/`adopt`
 * → `bump` → `release` or wholesale `clear` on device loss).
 *
 * @module core/engine/gpu/registry/tempResidents
 */

import { LayerTexture } from '../resources/LayerTexture';
import { GPUTextureUsage } from '../constants';
import type { EpochLedger } from './epochLedger';
import type { ResidentAssetHost, ResidentAssetTable } from './assetResidents';

/**
 * Upload request for a temporary canvas-backed texture (`registry.temp.upload`).
 * The first upload allocates an `rgba8unorm-srgb` texture and copies the full
 * canvas; subsequent uploads with a bumped version copy only `dirtyRect`.
 */
export interface TempTextureUpload {
  readonly previewId: string;
  readonly source: OffscreenCanvas;
  readonly width: number;
  readonly height: number;
  readonly version: number;
  readonly dirtyRect?: { readonly x: number; readonly y: number; readonly w: number; readonly h: number };
}

export class TempResidents {
  /**
   * Optional per-entry release observers registered by `adopt`. Each hook
   * runs once after its texture has been removed from the table and destroyed,
   * allowing the owning session to clean up private GPU resources without
   * coupling the registry to session internals.
   */
  private readonly releaseHooks = new Map<string, () => void>();

  constructor(
    private readonly host: ResidentAssetHost,
    private readonly ledger: EpochLedger,
    private readonly table: ResidentAssetTable,
  ) {}

  /**
   * Creates or sub-rect updates a temporary `rgba8unorm-srgb` texture from an
   * OffscreenCanvas. Skips the copy when `(source, version)` matches the entry
   * already in the table.
   */
  upload(request: TempTextureUpload): void {
    if (!this.host.isReady()) return;
    const { previewId, source, width, height, version } = request;

    const existing = this.table.get(previewId);
    const meta = this.table.sources.get(previewId);
    if (existing && meta && meta.source === source && meta.version === version) return;

    const device = this.host.getDevice();
    if (!device) return;

    if (!existing) {
      const texture = device.createTexture({
        size: [width, height, 1],
        format: 'rgba8unorm-srgb',
        usage:
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_DST |
          GPUTextureUsage.RENDER_ATTACHMENT,
        label: `TempTexture (${previewId})`,
      });
      device.queue.copyExternalImageToTexture(
        { source, flipY: false },
        { texture },
        [width, height],
      );
      this.table.textures.set(previewId, new LayerTexture({ texture, width, height, format: 'rgba8unorm-srgb' }));
    } else {
      const rect = request.dirtyRect;
      const x = rect ? Math.max(0, Math.floor(rect.x)) : 0;
      const y = rect ? Math.max(0, Math.floor(rect.y)) : 0;
      const x1 = rect ? Math.min(width, Math.ceil(rect.x + rect.w)) : width;
      const y1 = rect ? Math.min(height, Math.ceil(rect.y + rect.h)) : height;
      const w = Math.max(0, x1 - x);
      const h = Math.max(0, y1 - y);
      if (w > 0 && h > 0) {
        device.queue.copyExternalImageToTexture(
          { source, origin: { x, y }, flipY: false },
          { texture: existing.texture, origin: { x, y } },
          [w, h],
        );
      }
    }

    this.table.sources.set(previewId, { source, version });
    this.ledger.bump(previewId);
  }

  /**
   * Registers an engine-owned GPU texture into the shared resolution table
   * under `id`. Ownership transfers to the table (released and destroyed via
   * `release`). If `onRelease` is provided, it runs once after the entry is
   * removed and destroyed; hooks must not call `release` for the same id.
   */
  adopt(id: string, texture: LayerTexture, onRelease?: () => void): void {
    if (this.table.has(id)) return;
    this.table.textures.set(id, texture);
    if (onRelease) this.releaseHooks.set(id, onRelease);
    this.ledger.bump(id);
  }

  /**
   * Increments the epoch for a live temporary entry so composite caches treat
   * its pixels as dirty on the next render tick. No-op if `id` is absent.
   */
  bump(id: string): void {
    if (!this.table.has(id)) return;
    this.ledger.bump(id);
  }

  /**
   * Removes a temporary entry, destroys its GPU texture, and fires its
   * release observer once if present. Idempotent on unknown ids.
   */
  release(id: string): void {
    const hook = this.releaseHooks.get(id);
    this.releaseHooks.delete(id);
    this.table.release(id);
    if (hook) hook();
  }

  /** Releases all temporary entries that carry release observers first so
   * owning sessions tear down cleanly before wholesale table cleanup. */
  clear(): void {
    for (const id of [...this.releaseHooks.keys()]) {
      this.release(id);
    }
  }
}
