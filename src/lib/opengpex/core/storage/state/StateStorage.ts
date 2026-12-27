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

import { AssetService, DEFAULT_COLOR_IDENTITY } from '@opengpex/editor/core/storage/asset/AssetService';
import { Hydrating, type DehydratedAsset, type DehydratedAssetPool } from './Hydrating';
import { ShardedStateDriver, StateDriver } from '@opengpex/editor/core/storage/Driver';
import { EditorData, Frame, GlobalHistoryState, UIConfig } from '@opengpex/editor/core/types';
import type { FrameExportResult } from '@opengpex/editor/core/types';
import type { GpexAssetManifest, GpexAssetMeta } from '@opengpex/editor/core/helpers/gpex-format';
import { PERF_MON } from '@opengpex/editor/core/helpers/config';

/** Sharded structure of persistent project metadata */
interface ProjectMeta {
  frameIds: string[];
  activeFrameId: string | null;
  pluginConfig: Record<string, Record<string, unknown>>;
  ui: UIConfig;
  /**
   * Per-frame monotonically increasing physical-edit counters. Optional in
   * the type because snapshots written before the field existed lack it —
   * readers fall back to an empty map (every frame at counter 0).
   */
  editCounter?: Record<string, number>;
}

/**
 * Prunes each plugin's persisted config down to only the fields that genuinely
 * differ from the plugin's source-defined `initialConfig`.
 *
 * ## Why this exists
 *
 * `INIT_PLUGIN_CONFIG` seeds the FULL `initialConfig` into `state.pluginConfig`,
 * so the runtime config always carries every default field. If we persisted that
 * verbatim, the default values would be frozen into IndexedDB — and a later change
 * to a source default (e.g. `DEFAULT_GRID_COLOR`) would be permanently masked by
 * the stale persisted copy (`{...initialConfig, ...persisted}` lets persisted win).
 * The user would have to "Wipe All" to see any default change.
 *
 * By storing only true overrides, untouched defaults are re-read live from source
 * on every load, while genuine user changes (and runtime-only keys not present in
 * `initialConfig`, e.g. `pendingColor`) survive.
 */
function prunePluginConfig(
  pluginConfig: Record<string, Record<string, unknown>>,
  initialConfigs: Record<string, Record<string, unknown>>,
): Record<string, Record<string, unknown>> {
  const pruned: Record<string, Record<string, unknown>> = {};
  for (const [uid, config] of Object.entries(pluginConfig)) {
    const defaults = initialConfigs[uid];
    // Unknown/unregistered plugin (no known defaults) — keep as-is to avoid data loss.
    if (!defaults) {
      pruned[uid] = config;
      continue;
    }
    const diff: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(config)) {
      // Keep a field only if it isn't a default field, or its value actually differs
      // from the default. Values are small (colors/numbers/booleans/small objects),
      // so JSON.stringify is a cheap, adequate deep-equality check.
      if (!(key in defaults) || JSON.stringify(value) !== JSON.stringify(defaults[key])) {
        diff[key] = value;
      }
    }
    // Omit the plugin entirely when nothing was overridden — INIT_PLUGIN_CONFIG
    // will re-seed the full defaults from source on the next load.
    if (Object.keys(diff).length > 0) pruned[uid] = diff;
  }
  return pruned;
}

/**
 * StateStorage: Persistence service dedicated to editor artboard states (JSON)
 */
export class StateStorage {
  // Artboard reference tracking in memory for $O(1)$ dirty checking
  private lastSavedFrameRefs = new Map<string, Frame>();

  /**
   * One-shot credits allowing the NEXT save to write an EMPTY frame index.
   * Minted only by sanctioned destructive flows (confirmed deletion of the
   * last frame; LandingPage Start Fresh). See the guard in `save`.
   */
  private emptyIndexAuthorizations = 0;

  /** Sanction the next empty-index save (consumed once; reset by any non-empty save). */
  authorizeEmptyIndexSave(): void {
    this.emptyIndexAuthorizations++;
  }

  /** Best-effort read of the currently persisted meta (null on any failure — the guard then stays open). */
  private async readPersistedMeta(): Promise<ProjectMeta | null> {
    try {
      return await StateDriver.getItem<ProjectMeta>('project_meta');
    } catch {
      return null;
    }
  }

  constructor(
    private assets: AssetService,
    /**
     * Resolver returning the current `uid -> initialConfig` map from the plugin
     * registry. Invoked lazily at save time (avoids service-construction ordering
     * issues). When absent, pluginConfig is persisted unpruned (legacy behavior).
     */
    private getInitialConfigs?: () => Record<string, Record<string, unknown>>,
  ) {}

  /**
   * Saves state to persistent medium (incremental sharded save)
   */
  async save(state: EditorData): Promise<void> {
    try {
      const updates: Record<string, unknown> = {};
      const frameIds: string[] = [];

      // ── EMPTY-INDEX GUARD (2026-11-14 wipe incident) ──
      // The autosave must never silently shrink a NON-EMPTY persisted index
      // to zero: that single write is what turned "workspace emptied once"
      // into permanent data loss (the next boot's orphan-shard GC then
      // physicalized it). An empty-index save is sanctioned only through
      // explicit authorization — today: the confirmed deletion of the last
      // frame (useEditorStore) and the LandingPage's Start Fresh. Anything
      // else reaching this point with an empty order is a BUG: block the
      // ENTIRE save (the previous good state stays on disk untouched) and
      // leave a forensics-grade log for the next occurrence.
      if (state.frames.order.length === 0) {
        const prev = await this.readPersistedMeta();
        const prevCount = prev?.frameIds?.length ?? 0;
        if (prevCount > 0 && this.emptyIndexAuthorizations === 0) {
          console.error(
            '[StateStorage] EMPTY-INDEX SAVE BLOCKED — a save attempted to shrink the persisted frame index ' +
            `${prevCount} → 0 without authorization. THE ENTIRE SAVE WAS SKIPPED; the previous state is intact on disk. ` +
            `Previously persisted frame ids: [${(prev?.frameIds ?? []).join(', ')}]. ` +
            'A code path emptied frames.order without a sanctioned deletion (confirmed frame-remove / Start Fresh). ' +
            'Capture this stack and report it.',
            new Error('EMPTY-INDEX SAVE BLOCKED (forensics stack)'),
          );
          return;
        }
        if (prevCount > 0) {
          this.emptyIndexAuthorizations--;
          console.info(
            '[StateStorage] Sanctioned empty-index save. ' +
            `Prev frames: [${(prev?.frameIds ?? []).join(', ')}]; credits left: ${this.emptyIndexAuthorizations}`,
          );
        }
      } else {
        // A non-empty save invalidates stale credits: authorization exists to
        // bless the ONE transition into empty, not later unrelated saves.
        this.emptyIndexAuthorizations = 0;
      }

      // 1. Physical dirty checking based on === references
      const dirtyFrames = state.frames.order.map(id => state.frames.byId[id]).filter(f => this.lastSavedFrameRefs.get(f.id) !== f);

      // Salvage pool: normally stays empty (assets are independently
      // persisted by AssetService). Only entries re-encoded by dehydrate from
      // the in-memory bitmap carry `salvaged: true` — those bytes exist
      // nowhere on disk yet and must be flushed into the asset store before
      // step 5, so the shards written below never reference an id whose
      // bytes would not survive a reload.
      const salvagedPool: DehydratedAssetPool = {};

      // 2. Dehydrate only dirty artboards, and write into shard in frame:{id} format
      await Promise.all(dirtyFrames.map(async f => {
        const serialized = await Hydrating.dehydrateSingleFrame(f, this.actionsProxyForAssets(), salvagedPool);
        updates[`frame:${f.id}`] = serialized;
        this.lastSavedFrameRefs.set(f.id, f); // Update cached reference
      }));

      // Build main index
      state.frames.order.forEach(id => frameIds.push(id));

      // 3. Dehydrate incremental history records (Patch-on-Disk)
      const serializedHistory = await Hydrating.dehydrate(state.history, this.actionsProxyForAssets(), salvagedPool);
      updates['history_index'] = serializedHistory;

      // 4. Update main config shard
      // Persist only genuine per-plugin overrides, not the seeded source defaults,
      // so later changes to a plugin's `initialConfig` take effect on reload.
      const initialConfigs = this.getInitialConfigs?.();
      updates['project_meta'] = {
        frameIds,
        activeFrameId: state.activeFrameId,
        pluginConfig: initialConfigs
          ? prunePluginConfig(state.pluginConfig, initialConfigs)
          : state.pluginConfig,
        // Persist the armed-tool snapshot only when the live mode still
        // agrees with it: other code paths switch mode directly (clip, pan
        // escapes) without clearing the plugin-written snapshot, and a stale
        // snapshot must not re-arm a tool over what the user was last in.
        // Pure equality — no mode literal in this layer. The presence check
        // guards synthetic/partial state fixtures that omit `interaction`
        // entirely (undefined === undefined would otherwise pass and the
        // inner read would throw, aborting the whole save).
        ui: {
          ...state.ui,
          activeTool:
            state.interaction?.activeTool &&
            state.interaction.activeTool.mode === state.interaction.interactionMode
              ? state.interaction.activeTool
              : undefined,
        },
        isLoaded: true,
        editCounter: state.editCounter ?? {}
      };

      // 4.5 Flush salvage re-encodes BEFORE the shard write (persistence
      // invariant: any shard referencing an assetId is written only after the
      // asset store holds that id's display bytes). Idempotent and zero-cost
      // on the normal path — only bitmap-salvaged entries are marked, and a
      // marker without salvage-provided geometry (unreachable by contract) is
      // skipped rather than flushed as garbage.
      const isFlushable = (
        collected: DehydratedAsset,
      ): collected is DehydratedAsset & { width: number; height: number } =>
        collected.salvaged === true && typeof collected.width === 'number' && typeof collected.height === 'number';
      const flushes: Array<Promise<void>> = [];
      for (const [id, collected] of Object.entries(salvagedPool)) {
        if (isFlushable(collected)) flushes.push(this.assets.persistSalvaged(id, collected));
      }
      await Promise.all(flushes);

      // 5. Call pseudo-transactional batch writing of the shard driver
      await ShardedStateDriver.setItems(updates);
    } catch (err) {
      console.error('[StateStorage] Save failed:', err);
    }
  }

  /**
   * Restores state from persistent medium
   */
  async restore(): Promise<EditorData | null> {
    try {
      // Attempt to read the new sharded format
      const meta = await StateDriver.getItem<ProjectMeta>('project_meta');
      
      if (meta) {
        const frameIds: string[] = meta.frameIds || [];
        const frames: Frame[] = [];
        
        // For now, read all frames to avoid breaking UI references; this can be optimized to Lazy Load later
        await Promise.all(frameIds.map(async id => {
          const frameData = await StateDriver.getItem<Frame>(`frame:${id}`);
          if (frameData) {
            frames.push(frameData);
          }
        }));

        const historyIndex = await StateDriver.getItem<GlobalHistoryState>('history_index');

        // Asset ignition
        const activeIds = new Set<string>();
        frames.forEach(f => Hydrating.extractAllIds(f, activeIds));
        if (historyIndex) Hydrating.extractAllIds(historyIndex, activeIds);
        
        await this.assets.hydrate(activeIds);

        // Recursive hydration
        const hydratedFrames = Hydrating.hydrate(frames) as Frame[];
        const hydratedHistory = Hydrating.hydrate(historyIndex) as GlobalHistoryState;

        // Reset dirty checking references
        this.lastSavedFrameRefs.clear();
        hydratedFrames.forEach(f => this.lastSavedFrameRefs.set(f.id, f));

        // Asynchronously initiate garbage shard collection
        setTimeout(() => this.auditOrphanShards(), 2000);

        return {
          frames: { byId: Object.fromEntries(hydratedFrames.map(f => [f.id, f])), order: hydratedFrames.map(f => f.id) },
          activeFrameId: meta.activeFrameId,
          history: hydratedHistory,
          pluginConfig: meta.pluginConfig,
          ui: meta.ui,
          // Legacy snapshots predate the counter ledger — empty map reads as
          // counter 0 for every frame until the next write bumps it.
          editCounter: meta.editCounter ?? {},
          isLoaded: true
        } as EditorData;
      }

      // If project metadata is not found, there is no restorable data
      return null;
    } catch (err) {
      console.error('[StateStorage] Restore failed:', err);
      return null;
    }
  }

  /**
   * Garbage collection: cleans up orphaned assets no longer referenced by any state
   *
   * [Perf Optimization 2026-08-13] Targeted extraction — only scans branches
   * that can actually contain asset references (frames + history), skipping
   * UI, interaction, confirm, choice, pluginConfig etc. which never hold assetIds.
   * This reduces traversal scope by ~60-80% in typical multi-frame projects.
   */
  async gc(state: EditorData, force = false): Promise<void> {
    // 1. Targeted scan: only extract from frames and history (the only branches with asset refs)
    const activeIds = new Set<string>();
    const visited = new Set<unknown>();

    // Scan all frames (layers, thumbnail, bitmapMasks, etc.)
    for (const id of state.frames.order) {
      const frame = state.frames.byId[id];
      if (frame) Hydrating.extractAllIds(frame, activeIds, visited);
    }

    // Scan history (per-frame past/future patches + checkpoints)
    if (state.history?.byFrameId) {
      Hydrating.extractAllIds(state.history, activeIds, visited);
    }

    // 2. Clean up physical assets in asset service (pool-based display assets + orphaned raw blobs)
    this.assets.sweep(activeIds, force);

    if (PERF_MON) {
      console.log('[StateStorage] GC complete. Active assets:', activeIds.size, 'Force GC:', force);
    }
  }

  /**
   * Cleans up unreferenced orphaned shards (Orphaned Shards) in database
   */
  async auditOrphanShards(): Promise<void> {
    try {
      const meta = await StateDriver.getItem<ProjectMeta>('project_meta');
      if (!meta) return;

      const validFrameKeys = new Set((meta.frameIds || []).map((id: string) => `frame:${id}`));
      validFrameKeys.add('project_meta');
      validFrameKeys.add('history_index');

      const keys = await StateDriver.keys();
      const keysToRemove = keys.filter(k => (k.startsWith('frame:') || k.startsWith('snapshot:')) && !validFrameKeys.has(k));

      if (keysToRemove.length > 0) {
        await ShardedStateDriver.removeItems(keysToRemove);
        console.log(`[StateStorage] Orphan GC: Removed ${keysToRemove.length} obsolete shards.`);
      }
    } catch (e) {
      console.error('[StateStorage] auditOrphanShards failed', e);
    }
  }

  /**
   * Clears all states and associated assets
   */
  async clear() {
    await StateDriver.clear();
    this.lastSavedFrameRefs.clear();
  }

  /**
   * Exports artboard to portable serialized form (dehydration + asset Blob collection)
   * No local persistence involved, for use by Advanced Command / external consumers.
   *
   * Unlike `save()`, this runs the dehydration with heavy provenance probing on:
   * every referenced asset is classified into one of three
   * categories and the corresponding physical payload is collected, so the
   * container is a lossless snapshot rather than a bag of 8-bit thumbnails.
   */
  async export(frame: Frame): Promise<FrameExportResult> {
    const assetsPool: DehydratedAssetPool = {};
    const state = await Hydrating.dehydrateSingleFrame(frame, this.assets, assetsPool, true);

    const assets: Record<string, Blob> = {};
    const rawBlobs: Record<string, Blob> = {};
    const decBuffers: Record<string, Uint16Array | Float32Array> = {};
    const manifest: GpexAssetManifest = { version: 1, assets: {} };

    for (const [id, collected] of Object.entries(assetsPool)) {
      assets[id] = collected.blob;

      const meta: GpexAssetMeta = {
        id,
        width: collected.width ?? 0,
        height: collected.height ?? 0,
        dprScale: collected.dprScale,
        // Pooled asset yielded no identity (only possible for the src-blob
        // fallback branch, which has no light record) — the shared 8-bit sRGB
        // baseline is the correct identity there, not a lossy guess.
        colorIdentity: collected.colorIdentity ?? DEFAULT_COLOR_IDENTITY,
        mimeType: collected.mimeType || collected.blob.type || 'image/png',
        sourceFileName: collected.sourceFileName,
      };

      if (collected.rawBlob && collected.rawFileHash) {
        // Category ②: ship the source file once per content hash; `recover()`
        // rebuilds the high-depth pixels lazily on the other side.
        meta.rawFileHash = collected.rawFileHash;
        rawBlobs[collected.rawFileHash] = collected.rawBlob;
      } else if (collected.decBuffer) {
        // Category ③: bake product — the naked pixels are the only truth.
        meta.bakedDecOnly = true;
        decBuffers[id] = collected.decBuffer;
      }

      manifest.assets[id] = meta;
    }

    return { state, assets, manifest, rawBlobs, decBuffers };
  }

  /**
   * Restores artboard from serialized form via hydration
   * Assumes assets are pre-injected into AssetService.
   */
  import(state: unknown): Frame {
    return Hydrating.hydrateSingleFrame(state);
  }

  /**
   * Internal helper: adapts Assets interface needed by Hydrating
   */
  private actionsProxyForAssets() {
    return this.assets;
  }
}

/**
 * Factory function: creates StateStorage instance
 */
export const createStateStorage = (
  assets: AssetService,
  getInitialConfigs?: () => Record<string, Record<string, unknown>>,
) => new StateStorage(assets, getInitialConfigs);
