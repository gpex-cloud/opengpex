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
 * index.ts — the `ResidentRegistry` assembly + the `RegistryCapabilities`
 * narrow interface `IEngine.getRegistry()` hands out.
 *
 * WHY A REGISTRY OF FAMILIES (lifecycle taxonomy, not one flat table): the
 * registry hosts three kinds of resident whose lifecycles genuinely differ,
 * and the eviction / reconciliation / leak discipline is valid PER FAMILY —
 * keeping them in one class meant "discipline by tribal memory":
 *   • assets      — identity content-addressed, evictable (uploadSource /
 *                   release, trc/gamut identity arbitration, version re-transfer);
 *   • luts        — upload-once immutable small resources (no epoch traffic);
 *   • volatile    — live session state: in-place mutation, explicit lifetime,
 *                   never evicted mid-gesture (uploadPreview / adopt / bump /
 *                   release / hosted offscreen sources).
 * What they SHARE is the resolution substrate: one textures map (the
 * RenderGraph's `assets: Map` contract, `getAssetsMap()` — unchanged for every
 * consumer) and one epoch ledger (asset re-transfers and volatile bumps stamp
 * the same global composite-signature version).
 *
 * KEY-SPACE DISJOINTNESS (invariant the families rely on): asset-derived ids
 * are content hashes, LUT ids are content hashes in their own private maps,
 * and volatile ids are namespaced handles (`volatile-…` prefixes). The asset
 * and volatile families share the physical map precisely because the prefix
 * conventions keep their keys disjoint.
 *
 * THE NARROW CAPABILITY VIEW: `getRegistry()` returns `RegistryCapabilities`
 * — a plain object exposing exactly the three families' legal operations.
 * It deliberately does NOT return the concrete registry: the concrete class
 * carries the mutable `getAssetsMap()` reference and the family internals,
 * and handing those out would push the map/eviction invariants back onto
 * caller self-discipline. The narrow shape makes every legal operation
 * type-enforced and nothing else reachable. (Type-only consumers import
 * `RegistryCapabilities` from here — e.g. `IEngine` — at zero runtime cost.)
 *
 * @module core/engine/gpu/registry
 */

import { EpochLedger } from './epochLedger';
import {
  AssetResidents,
  ResidentAssetTable,
  type ResidentAssetHost,
} from './assetResidents';
import { LutResidents } from './lutResidents';
import { TempResidents, type TempTextureUpload } from './tempResidents';
import {
  OffscreenResidents,
  type OffscreenResidentsHost,
  type OffscreenTexture,
} from './offscreenResidents';
import type { LayerTexture } from '../resources/LayerTexture';
import type { UploadSource, LutUpload } from '@opengpex/editor/core/engine/pipeline/IEngine';
import type { Lut3dUpload } from '@opengpex/editor/core/engine/pipeline/scene/lut3dPlan';

export { EpochLedger } from './epochLedger';
export {
  AssetResidents,
  ResidentAssetTable,
  type ResidentAssetHost,
  type ResidentAssetMeta,
} from './assetResidents';
export { LutResidents } from './lutResidents';
export { TempResidents, type TempTextureUpload } from './tempResidents';
export {
  OffscreenResidents,
  type OffscreenResidentsHost,
  type OffscreenTexture,
} from './offscreenResidents';

/** The host the registry resolves device readiness + pool releases through. */
export type ResidentRegistryHost = ResidentAssetHost & OffscreenResidentsHost;

/**
 * The NARROW engine-facing registry surface (what `IEngine.getRegistry()`
 * returns). Three families, three disjoint key spaces, one shared resolution
 * table behind them. This is an interface over operations — never the
 * concrete registry class, never a raw map.
 */
export interface RegistryCapabilities {
  /** Asset-derived residents: identity = content-hash assetId. */
  readonly assets: {
    has(assetId: string): boolean;
    uploadSource(assetId: string, src: UploadSource, version?: number): void;
    release(assetId: string): void;
    getAssetEpoch(assetId: string): number;
  };
  /** 1D/3D LUT residents: upload-once immutable, no epoch participation. */
  readonly luts: {
    uploadLut(lut: LutUpload): void;
    releaseLut(lutId: string): void;
    getLutView(lutId: string): GPUTextureView | undefined;
    uploadLut3d(lut: Lut3dUpload): void;
    releaseLut3d(lutId: string): void;
    getLut3dView(lutId: string): GPUTextureView | undefined;
  };
  /** Temporary gesture/preview textures (`upload` / `adopt` / `bump` /
   * `release`). `adopt` takes an optional per-entry release observer (the
   * owning session's private teardown — fired after the entry left the table;
   * the hook must not call `release` for its own handle). */
  readonly temp: {
    upload(request: TempTextureUpload): void;
    adopt(id: string, texture: LayerTexture, onRelease?: () => void): void;
    bump(id: string): void;
    release(id: string): void;
  };
  /** Hosted offscreen render products (`host` / `take` / `release`). */
  readonly offscreen: {
    host(retained: OffscreenTexture): string;
    take(sourceId: string): OffscreenTexture | null;
    release(sourceId: string): void;
  };
}

/**
 * The assembled registry: four resident families (`assets`, `luts`, `temp`,
 * `offscreen`) exposed to the engine as a unified resolution view plus the
 * narrow {@link RegistryCapabilities} hand-out.
 */
export class ResidentRegistry {
  private readonly ledger = new EpochLedger();
  private readonly table = new ResidentAssetTable();
  readonly assetResidents: AssetResidents;
  readonly lutResidents: LutResidents;
  readonly tempResidents: TempResidents;
  readonly offscreenResidents: OffscreenResidents;

  /** The narrow capability view (assembled once — a stable plain object). */
  readonly capabilities: RegistryCapabilities;

  constructor(host: ResidentRegistryHost) {
    this.assetResidents = new AssetResidents(host, this.table, this.ledger);
    this.lutResidents = new LutResidents(host);
    this.tempResidents = new TempResidents(host, this.ledger, this.table);
    this.offscreenResidents = new OffscreenResidents(host);

    this.capabilities = {
      assets: {
        has: (assetId) => this.assetResidents.has(assetId),
        uploadSource: (assetId, src, version) =>
          this.assetResidents.uploadSource(assetId, src, version),
        release: (assetId) => this.assetResidents.release(assetId),
        getAssetEpoch: (assetId) => this.assetResidents.getAssetEpoch(assetId),
      },
      luts: {
        uploadLut: (lut) => this.lutResidents.uploadLut(lut),
        releaseLut: (lutId) => this.lutResidents.releaseLut(lutId),
        getLutView: (lutId) => this.lutResidents.getLutView(lutId),
        uploadLut3d: (lut) => this.lutResidents.uploadLut3d(lut),
        releaseLut3d: (lutId) => this.lutResidents.releaseLut3d(lutId),
        getLut3dView: (lutId) => this.lutResidents.getLut3dView(lutId),
      },
      temp: {
        upload: (request) => this.tempResidents.upload(request),
        adopt: (id, texture, onRelease) =>
          this.tempResidents.adopt(id, texture, onRelease),
        bump: (id) => this.tempResidents.bump(id),
        release: (id) => this.tempResidents.release(id),
      },
      offscreen: {
        host: (retained) => this.offscreenResidents.hostTexture(retained),
        take: (sourceId) => this.offscreenResidents.take(sourceId),
        release: (sourceId) => this.offscreenResidents.release(sourceId),
      },
    };
  }

  // ── The unified resolution view (the RenderGraph contract — unchanged) ──

  /** The ONE `assets: Map` the RenderGraph resolves draw sources against. */
  getAssetsMap(): Map<string, LayerTexture> {
    return this.table.textures;
  }

  /** Per-key read of one resident texture (present-time narrow resolver). */
  getAsset(assetId: string): LayerTexture | undefined {
    return this.table.get(assetId);
  }

  getAssetEpoch(assetId: string): number {
    return this.ledger.epochOf(assetId);
  }

  /** The global composite-signature version (asset re-transfers AND volatile
   * bumps both stamp it — one ledger, one invalidation currency). */
  getEpochVersion(): number {
    return this.ledger.versionOf();
  }

  getLutView(lutId: string): GPUTextureView | undefined {
    return this.lutResidents.getLutView(lutId);
  }

  getLut3dView(lutId: string): GPUTextureView | undefined {
    return this.lutResidents.getLut3dView(lutId);
  }

  /** The narrow hand-out for `IEngine.getRegistry()`. */
  getRegistry(): RegistryCapabilities {
    return this.capabilities;
  }

  /**
   * Wholesale sweep (device loss / engine destroy): the volatile family runs
   * FIRST so adopted entries release through the standard path (their
   * observers fire and the owning sessions tear their private state down
   * before anything is wholesale-destroyed), then every family drops its
   * remaining residents, hosted offscreen sources go back to the pool, and
   * the ledger stamps the global version so every composite signature memo
   * drops.
   */
  clear(): void {
    this.tempResidents.clear();
    this.offscreenResidents.clear();
    this.assetResidents.clear();
    this.lutResidents.clear();
    this.ledger.clear();
  }
}
