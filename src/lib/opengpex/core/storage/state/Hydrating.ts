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

import { AssetService } from '@opengpex/editor/core/storage/asset/AssetService';
import type { ColorIdentity } from '@opengpex/editor/core/storage/asset/AssetStore';
// The ONE sanctioned storage→engine seam: packing is the last reader of an
// asset's pixels. When the pool holds no bytes (a deferred bake whose WebP
// encode failed or whose asset was revoked) the in-memory bitmap keyed by the
// asset id is the only pixel copy left, and dehydrate must be able to reach
// it — otherwise a save would ship a layer that renders white after reload.
import { imageBitmapCache } from '@opengpex/editor/core/engine/sources/ImageBitmapCache';
import { Frame, HistoryStep } from '@opengpex/editor/core/types';
import { sanitizeFrameDrafts } from '@opengpex/editor/core/state/drafts';
import {
  migrateLegacyArrowEndpoints,
  migrateLegacyBmaskInverted,
  migrateLegacyClipBoxes,
  migrateLegacyLayerGrade,
  migrateLegacyStrokeCollection,
  migrateLegacyPaintType,
  migrateLegacyFillColorCarrier,
  migrateLegacyCraftContainer,
} from './migrators';

/**
 * DehydratedAsset — one entry of the pool `dehydrate` fills while walking a
 * state tree. Historically this was just `{ blob }` (the 8-bit display
 * bitmap), which is why packed projects came back colour-washed: the light
 * record's geometry/identity and the heavy `raw:`/`dec:` payloads were never
 * collected, so the unpacker had to re-sniff everything with
 * `createImageBitmap` and fell back to 8-bit sRGB.
 *
 * `rawBlob` / `decBuffer` are mutually exclusive and only ever populated when
 * `probeHeavy` is requested (see `dehydrate`): an asset with a source file is
 * category ②, one without is a bake product (category ③).
 */
export interface DehydratedAsset {
  blob: Blob;
  width?: number;
  height?: number;
  dprScale?: number;
  colorIdentity?: ColorIdentity;
  sourceFileName?: string;
  mimeType?: string;
  /** Category ②: the original ENCODED source file (`raw:${fileHash}`). */
  rawBlob?: Blob;
  /** Content hash the raw blob is keyed by — the `#` prefix of the asset id. */
  rawFileHash?: string;
  /** Category ③: DECODED high-depth naked pixels (`dec:${id}`). */
  decBuffer?: Uint16Array | Float32Array;
  /**
   * Internal save-path marker: set ONLY when this entry was produced by the
   * in-memory bitmap salvage re-encode instead of read from live pool/store
   * bytes. `StateStorage.save` scans for it and flushes those bytes into the
   * asset store (`persistSalvaged`) BEFORE writing any shard that references
   * the id — the salvage product exists nowhere on disk, and a shard write
   * without the flush would strand a document whose frames fail every later
   * save. Portable export (`StateStorage.export`) packs the pool directly and
   * ignores the marker.
   */
  salvaged?: boolean;
}

export type DehydratedAssetPool = Record<string, DehydratedAsset>;

/**
 * Strips the `#pageIndex` suffix to recover the physical `raw:` key. Mirrors
 * `AssetService`'s own private `fileHashOf` — `raw:` is stored once per source
 * file, so every page of a multi-page import maps onto the same hash.
 */
function fileHashOf(id: string): string {
  return id.split('#')[0];
}

/**
 * Hydrating: State conversion operators
 * Responsible for "dehydrating" (Dehydrate) and "hydrating" (Hydrate) of EditorState.
 * 
 * [Performance Optimization Log - 2026.04.25]:
 * To handle the massive increase in data volume brought by the "triplet layer architecture", dehydrate has been upgraded from "full deep recursion" to "targeted logic":
 * 1. Asset-targeted: Clones and bleaches fields only for characteristic objects containing assetId, avoiding invalid traversal of thousands of common properties.
 * 2. Container-routed: Delves deep only into core structures like frames, past, future, layers, while performing "reference pass-through" for static metadata branches.
 * 3. Performance gains: This optimization reduces CPU blocking during state saving from 180ms+ to around 10ms, completely resolving interaction stutter under the triplet architecture.
 */

const ASSET_ID_HANDLE = 'assetId';

/**
 * Emergency re-encode of an in-memory bitmap into display bytes, used when a
 * deferred bake's WebP never reached the store: draw the bitmap onto an
 * offscreen canvas and ask it for lossless WebP. Throws when no 2d context
 * can be created (the caller wraps this into an asset-id-bearing pack error).
 */
async function encodeBitmapToBlob(bitmap: ImageBitmap): Promise<Blob> {
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('OffscreenCanvas 2d context unavailable');
  ctx.drawImage(bitmap, 0, 0);
  return canvas.convertToBlob({ type: 'image/webp', quality: 1.0 });
}

export const Hydrating = {
  /**
   * Dehydrates: Deeply extracts Blobs into the asset pool
   *
   * [Bug Fix - 2026.06.19]:
   * Previously, dehydrate was optimized to only traverse keys explicitly specified in `containers`.
   * However, it missed 'checkpoint' (under history steps) and 'byId' (which holds the maps of layers and frames, e.g., layers.byId, frames.byId).
   * Since 'byId' contains dynamic keys (layer/frame IDs) which are not in the whitelisted containers array, 
   * traversal would stop, preventing layer asset extraction and image URL bleaching. This caused ERR_FILE_NOT_FOUND
   * when opening cloud-saved .gpex files since asset binaries were never packed, and local blob URLs expired.
   *
   * Solution: Added 'checkpoint' and 'byId' to the container list. Introduced the `isMap` parameter.
   * When key is 'byId', `isMap = true` is passed to traverse all dynamic map entries (e.g. layers) in O(N).
   *
   * @param probeHeavy Opt-in provenance probing for the PORTABLE-EXPORT path
   *   (`StateStorage.export`). When set, every high-depth asset (`dataFormat`
   *   present) is additionally classified by hitting IDB: `getRaw` non-empty ⇒
   *   category ② (ship the source file), empty ⇒ category ③ (ship `dec:`).
   *   Deliberately OFF for the local incremental `save()` path — those two
   *   reads per asset would drag multi-hundred-MB `dec:` buffers out of IDB on
   *   every autosave, for a pool that `save()` throws away anyway.
   */
  async dehydrate(
    obj: unknown,
    assets: AssetService,
    assetsPool: DehydratedAssetPool,
    isMap = false,
    probeHeavy = false,
  ): Promise<unknown> {
    if (!obj || typeof obj !== 'object' || obj instanceof Blob) return obj;

    // 1. Process array (e.g. frames or layers)
    if (Array.isArray(obj)) {
      return await Promise.all(obj.map(item => this.dehydrate(item, assets, assetsPool, false, probeHeavy)));
    }

    const record = obj as Record<string, unknown>;

    // Handle normalized byId maps (like layers.byId or frames.byId) containing dynamic keys
    if (isMap) {
      const result: Record<string, unknown> = {};
      let hasChanged = false;
      for (const [k, v] of Object.entries(record)) {
        const processed = await this.dehydrate(v, assets, assetsPool, false, probeHeavy);
        if (processed !== v) {
          hasChanged = true;
        }
        result[k] = processed;
      }
      return hasChanged ? result : record;
    }

    const assetId = record[ASSET_ID_HANDLE];

    // Create a shallow copy to ensure the original object (Live State) is not modified
    let result = record;
    let hasChanged = false;

    // 2. Process characteristic objects containing assetId
    if (typeof assetId === 'string' && assetId) {
      if (!hasChanged) { result = { ...record }; hasChanged = true; }

      // Extract physical assets into the pool
      if (!assetsPool[assetId]) {
        // Resolve the entry through the store-aware accessor: it waits out an
        // in-flight deferred encode (for a healthy asset that await settles
        // instantly and the pool holds the bytes, so the hot path costs the
        // same as the former gate+getPooled pair), then falls back to the
        // PERSISTED STORE when the pool holds nothing usable. That fallback
        // is what keeps dev-mode reloads from false-failing: an HMR rebuild
        // or a page refresh empties the in-memory pool, but the record in
        // IndexedDB is intact — reading only the pool misjudges that as "no
        // stored bytes" and aborts the whole save. `undefined` here means the
        // asset exists NOWHERE and the salvage branch below must throw.
        const entry = await assets.ensureEntry(assetId);
        if (entry?.blob) {
          const collected: DehydratedAsset = {
            blob: entry.blob,
            width: entry.width,
            height: entry.height,
            dprScale: entry.dprScale,
            sourceFileName: entry.sourceFileName,
            mimeType: entry.blob.type,
            colorIdentity: {
              gamut: entry.gamut,
              trc: entry.trc,
              bitDepth: entry.bitDepth,
              dataFormat: entry.dataFormat,
              rawWhiteDomain: entry.rawWhiteDomain,
            },
          };

          // Provenance split. Only high-depth assets can be anything but
          // category ①, so a plain 8-bit asset costs zero extra IDB reads.
          if (probeHeavy && entry.dataFormat) {
            const rawBlob = await assets.getRaw(assetId);
            if (rawBlob) {
              collected.rawBlob = rawBlob;
              collected.rawFileHash = fileHashOf(assetId);
            } else {
              const decBuffer = await assets.getHD(assetId);
              if (decBuffer) collected.decBuffer = decBuffer;
            }
          }

          assetsPool[assetId] = collected;
        } else {
          // Asset with no bytes anywhere persistent: a deferred bake whose
          // encode failed (pool entry still present, blob still missing) or
          // whose asset was revoked (entry gone). The in-memory bitmap —
          // keyed by the ASSET ID, the same key the paint pipeline wrote
          // under — is the last pixel copy; re-encode it on the spot rather
          // than shipping a layer that reloads blank. No bitmap either means
          // there is genuinely nothing to pack: fail loudly instead of
          // silently writing a document that renders white after reload.
          const bitmap = imageBitmapCache.get(assetId);
          if (!bitmap) {
            throw new Error(`[Hydrating] Asset ${assetId} has no stored bytes and no in-memory bitmap; refusing to pack a blank layer`);
          }
          try {
            const blob = await encodeBitmapToBlob(bitmap);
            assetsPool[assetId] = {
              blob,
              mimeType: 'image/webp',
              // Salvage marker: these bytes exist only in this pool — the
              // local save flushes them into the asset store
              // (`persistSalvaged`) before the shard write; the portable
              // export packs the pool directly.
              salvaged: true,
              // Geometry and identity prefer the pool entry — a failed encode
              // leaves it intact, only blob-less. After a revoke the entry is
              // gone, so the bitmap's own dimensions stand in and identity is
              // omitted (an 8-bit WebP re-encode is sRGB by construction).
              width: entry?.width ?? bitmap.width,
              height: entry?.height ?? bitmap.height,
              dprScale: entry?.dprScale,
              sourceFileName: entry?.sourceFileName,
              ...(entry
                ? {
                    colorIdentity: {
                      gamut: entry.gamut,
                      trc: entry.trc,
                      bitDepth: entry.bitDepth,
                      dataFormat: entry.dataFormat,
                      rawWhiteDomain: entry.rawWhiteDomain,
                    },
                  }
                : {}),
            };
          } catch (err) {
            throw new Error(`[Hydrating] Asset ${assetId} could not be re-encoded from its in-memory bitmap while packing`, { cause: err });
          }
        }
      }
    }

    // 3. Recursively process branches of specific containers
    const containers = ['frames', 'past', 'future', 'checkpoint', 'layers', 'thumbnail', 'bitmapMasks', 'filters', 'mask', 'byId'];
    for (const key of containers) {
      if (record[key]) {
        const processed = await this.dehydrate(record[key], assets, assetsPool, key === 'byId', probeHeavy);
        if (processed !== record[key]) {
          if (!hasChanged) { result = { ...record }; hasChanged = true; }
          result[key] = processed;
        }
      }
    }

    return result;
  },

  /**
   * Hydrates: Deeply rebuilds a persisted state tree back into the live editor
   * state. Asset binding is restored purely through `assetId` — every reader
   * (render translators, resample, worker caches) resolves pixels from the
   * AssetService by id. A legacy document's stray `src` key on a recovered
   * object is a harmless surplus property (no reader consumes it) and dies on
   * the next repack, which no longer emits the key.
   */
  hydrate(obj: unknown): unknown {
    if (!obj || typeof obj !== 'object' || obj instanceof Blob) return obj;

    // 1. Process array
    if (Array.isArray(obj)) {
      return obj.map(item => this.hydrate(item));
    }

    // 2. Process objects containing Asset characteristics
    const record = obj as Record<string, unknown>;
    const result: Record<string, unknown> = { ...record };

    // 3. Recursively process all child properties
    for (const [key, value] of Object.entries(result)) {
      result[key] = this.hydrate(value);
    }

    // Compatibility layer: Ensure basic properties like flip exist (if on a specific object)
    if (Array.isArray(result.layers)) {
      result.layers = result.layers.map((l: unknown) => {
        const layer = l as Record<string, unknown>;
        return {
          ...layer,
          flip: layer.flip || { h: false, v: false }
        };
      });
    }

    // Frame drafts whitelist (see core/state/drafts.ts): a document may
    // carry drafts saved by a NEWER build (tool ids this build has no codec
    // for) or a corrupted payload. Both evaporate here — keys without a
    // registered codec or failing validation are dropped, so opaque data
    // never enters the state tree and every surviving entry is guaranteed to
    // be interpretable by the readers. Frames written without drafts pass
    // through untouched.
    if (result.drafts !== undefined) {
      const sanitized = sanitizeFrameDrafts(result.drafts);
      if (sanitized) result.drafts = sanitized;
      else delete result.drafts;
    }

    // Legacy-document migrations — every migrator lives in ./migrators.ts,
    // gates itself on its own precondition and is a no-op on modern records,
    // so they simply run on every object the recursion meets (undo-history
    // snapshots migrate identically to live frames).
    migrateLegacyLayerGrade(result);
    migrateLegacyPaintType(result);
    migrateLegacyFillColorCarrier(result);
    migrateLegacyStrokeCollection(result);
    migrateLegacyClipBoxes(result);
    migrateLegacyBmaskInverted(result);
    migrateLegacyArrowEndpoints(result);
    // Craft-payload containerization runs LAST: the migrators above read and
    // write the FLAT top-level payload fields (the metadata.fillColor lift,
    // the strokeData→strokes lift, the arrow endpoint rename inside
    // markerData), so aggregating first would make them read empty and strand
    // newly produced fields outside the container.
    migrateLegacyCraftContainer(result);

    return result;
  },

  /**
   * Extracts all referenced Asset IDs (Depth-First)
   * Added path parameter to track the object tree path, facilitating troubleshooting of circular references
   */
  extractAllIds(
    obj: unknown,
    idSet: Set<string> = new Set(),
    visited: Set<unknown> = new Set(),
    path: string[] = ['root']
  ): Set<string> {
    if (!obj || typeof obj !== 'object' || obj instanceof Blob) return idSet;

    // Skip React elements and internal Fiber nodes to prevent severe performance issues and deep circular references
    const record = obj as Record<string, unknown>;
    if (record['$$typeof'] || record['_owner'] !== undefined || (path.length > 0 && path[path.length - 1].startsWith('__react'))) {
      return idSet;
    }

    if (visited.has(obj)) {
      // Already visited this object (could be a shared reference in a DAG, or a true circular reference).
      // In either case, the assetId contained within has already been extracted, so just skip it.
      return idSet;
    }
    visited.add(obj);

    if (Array.isArray(obj)) {
      obj.forEach((item, index) => this.extractAllIds(item, idSet, visited, [...path, `[${index}]`]));
      return idSet;
    }

    const assetId = record[ASSET_ID_HANDLE];
    if (typeof assetId === 'string' && assetId) {
      idSet.add(assetId);
    }

    for (const [key, value] of Object.entries(record)) {
      this.extractAllIds(value, idSet, visited, [...path, key]);
    }
    return idSet;
  },

  /**
   * Specifically for dehydrating a single Frame
   */
  async dehydrateSingleFrame(
    frame: Frame,
    assets: AssetService,
    assetsPool: DehydratedAssetPool,
    probeHeavy = false,
  ): Promise<Frame> {
    return (await this.dehydrate(frame, assets, assetsPool, false, probeHeavy)) as Frame;
  },

  /**
   * Specifically for hydrating a single Frame
   */
  hydrateSingleFrame(frame: unknown): Frame {
    return this.hydrate(frame) as Frame;
  },

  /**
   * Specifically for dehydrating a single HistoryStep snapshot
   */
  async dehydrateSnapshot(snapshot: HistoryStep, assets: AssetService, assetsPool: DehydratedAssetPool): Promise<HistoryStep> {
    return (await this.dehydrate(snapshot, assets, assetsPool)) as HistoryStep;
  },

  /**
   * Specifically for hydrating a single HistoryStep snapshot
   */
  hydrateSnapshot(snapshot: unknown): HistoryStep {
    return this.hydrate(snapshot) as HistoryStep;
  }
};
