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

import { GeometryService, PixelService, AssetService, LayerService, LayerUpdateTx, LayerEditor, asLocalShape, EditorActions, EditorData, Layer, VectorMask, BitmapMask, GamutId } from '@opengpex/editor/core/types';
import { sniffPngGamut } from '@opengpex/editor/core/files/utils';
import { LayerFactory } from './factory';
import { buildCutLinkUnlinkPatches } from './cut-link';
import { createPropagatingPolicies } from './propagating';
import { createFragmentOperations } from './services/clipping/strategies';
import { createResampleOperations } from './services/resizing';
import { createBakeOperations } from './services/baking';
import { createPaintOperations } from './services/painting';
import { createClipRoutingOperations } from './services/clipping/route';
import { createMergeOperations } from './services/merging';

export function createLayerService(
  geometry: GeometryService,
  pixels: PixelService,
  assets: AssetService,
  actions: EditorActions,
  getState: () => EditorData
): LayerService {
  // ── Delegate fragment and resample operations to dedicated modules ──
  const fragmentOps = createFragmentOperations(geometry, pixels, assets);
  const resampleOps = createResampleOperations(geometry, pixels, assets);
  const bakeOps = createBakeOperations(geometry, pixels, assets);
  // Paint ops need the factory namespace — created after `factory` below,
  // wired with a late-bound reference like mergeOps.
  const paintOps: { impl: LayerService['paint']['commit'] } = {
    impl: (_frame, _request) => {
      throw new Error('[LayerService] paint.commit is wired after service construction');
    },
  };
  const clipRoutingOps = createClipRoutingOperations(assets, fragmentOps, bakeOps);
  const {
    propagatingAddPolicies,
    propagatingRemovePolicies,
    propagatingReorderPolicies,
    propagatingPatchPolicies,
  } = createPropagatingPolicies(actions);

  // The merge entry consumes the service itself (bakeToAsset, updateLayer,
  // removeLayers, activate), so it cannot be built inside the literal — the
  // method here just delegates to an implementation that is wired right
  // after the literal, over the assembled service.
  const mergeOps: { impl: LayerService['bake']['mergeLayers'] } = {
    // Replaced synchronously right after the service literal below — never
    // called before that.
    impl: (_frame, _participants, _options) => {
      throw new Error('[LayerService] bake.mergeLayers is wired after service construction');
    },
  };

  // ── factory namespace ────────────────────────────────────────────────────
  // Synchronous layer/frame record operations: creation, state changes and
  // reads, all driven through the LayerKind table. The pure record members
  // come from LayerFactory; the stateful members below are the same logic
  // that used to sit flat on the service, moved verbatim into the group.
  const factory: LayerService['factory'] = {
    ...LayerFactory,
    bakedLayerPatch: bakeOps.bakedLayerPatch,
    findHostOfLayer: (layerId) => LayerFactory.findHostLayerInFrames(getState().frames, layerId),
    getTriplet: (frameId, layerId) => {
      const state = getState();
      const frame = state.frames.byId[frameId];
      const layer = frame?.layers.byId[layerId];
      if (!layer || !frame) return null;

      return LayerFactory.getTriplet(layer, frame.layers.order.map(id => frame.layers.byId[id]));
    },

    updateLayer: (frameId, runner) => {
      const state = getState();
      const frame = state.frames.byId[frameId];
      if (!frame) return;

      const patches: Record<string, Partial<Layer>> = {};

      const tx: LayerUpdateTx = {
        edit: (layerId) => {
          const layer = frame.layers.byId[layerId];
          if (!layer) {
            console.warn(`[LayerTx] Layer ${layerId} not found in frame ${frameId}`);
          }

          // 🌟 Initialize vectorMasks in draft to avoid duplicate fallbacks later
          if (!patches[layerId]) {
            patches[layerId] = {};
          }
          if (patches[layerId].vectorMasks === undefined) {
            patches[layerId].vectorMasks = layer?.vectorMasks || [];
          }

          const editor: LayerEditor = {
            setAsset: (asset) => {
              // Lazy display-URL semantics: UI surfaces mint the display URL on
              // demand via `assets.getObjectURL(asset.assetId)`.
              patches[layerId] = { ...patches[layerId], assetId: asset.assetId };
              return editor;
            },
            setShape: (shape) => {
              patches[layerId] = { ...patches[layerId], ...shape };
              return editor;
            },
            removeMask: (pattern) => {
              const currentMasks = patches[layerId].vectorMasks || [];
              const newMasks = currentMasks.filter((m: VectorMask) => !m.id.includes(pattern));
              patches[layerId].vectorMasks = newMasks;
              return editor;
            },
            applyMask: (shape, options?) => {
              const currentMasks = patches[layerId].vectorMasks || [];
              const newMask = LayerFactory.getNewVectorMask(shape, options);
              patches[layerId].vectorMasks = [...currentMasks, newMask];
              return editor;
            },
            patch: (data) => {
              patches[layerId] = { ...patches[layerId], ...data };
              return editor;
            },
            reset: () => {
              patches[layerId] = { ...LayerFactory.getBlank() };
              return editor;
            },
            maskLayer: () => {
              const currentLayer = layer;
              if (!currentLayer) return editor;

              const fullMask = LayerFactory.getNewVectorMask(
                asLocalShape({ x: 0, y: 0, w: currentLayer.bounding.w, h: currentLayer.bounding.h }, 'rect'),
                { inverted: true }
              );

              patches[layerId].vectorMasks = [...(patches[layerId].vectorMasks || []), fullMask];
              return editor;
            },
            resetWithBounds: (w, h, cx, cy) => {
              // Default-shape probe (flip/opacity/mask containers) — reads the template.
              const { flip, opacity, vectorMasks } = LayerFactory.createLayer('blank');
              patches[layerId] = {
                ...patches[layerId],
                // Shared physical-record core (services/baking.ts): pose reset,
                // full-bounds rect crop release, grade chain stripped. The
                // patch is rect-driven (it derives the center from the rect),
                // so the incoming center is reconstructed into a bounds rect
                // — values come out identical (no rounding on this path).
                ...bakeOps.bakedLayerPatch({ x: cx - w / 2, y: cy - h / 2, w, h }),
                // A reset layer holds freshly baked pixels: pose extras that
                // the shared core deliberately leaves to the caller.
                flip, opacity, vectorMasks,
                // The physical-layer declaration (see services/baking.ts): a
                // reset layer OWNS its pixels.
                nature: 'physical',
              };
              return editor;
            },
            setOpacity: (opacity) => {
              patches[layerId] = { ...patches[layerId], opacity };
              return editor;
            },
            setVisible: (visible) => {
              patches[layerId] = { ...patches[layerId], visible };
              return editor;
            },

            // --- Bitmap Mask operations ---
            applyBitmapMask: (assetId, bounds) => {
              const currentBitmapMasks = patches[layerId].bitmapMasks || layer?.bitmapMasks || [];
              const newMask = LayerFactory.getNewBitmapMask(assetId, bounds);
              patches[layerId].bitmapMasks = [...currentBitmapMasks, newMask];
              return editor;
            },
            removeBitmapMask: (maskId) => {
              const currentBitmapMasks = patches[layerId].bitmapMasks || layer?.bitmapMasks || [];
              patches[layerId].bitmapMasks = currentBitmapMasks.filter((m: BitmapMask) => m.id !== maskId);
              return editor;
            },
            updateBitmapMask: (maskId, maskPatch) => {
              const currentBitmapMasks = patches[layerId].bitmapMasks || layer?.bitmapMasks || [];
              patches[layerId].bitmapMasks = currentBitmapMasks.map((m: BitmapMask) =>
                m.id === maskId ? { ...m, ...maskPatch } : m
              );
              return editor;
            }
          };
          return editor;
        }
      };

      // Execute transaction logic
      runner(tx);

      // --- Core Enhancement: Cascade Calculation ---
      const finalPatches: Record<string, Partial<Layer>> = {};

      const layersArray = frame.layers.order.map(id => frame.layers.byId[id]);
      Object.entries(patches).forEach(([layerId, patch]) => {
        const cascade = LayerFactory.getLayerCascadePatches(layersArray, layerId, patch);
        Object.assign(finalPatches, cascade);
      });

      // Summarize and commit
      if (Object.keys(finalPatches).length > 0) {
        const prevLayers = getState().frames.byId[frameId]?.layers;
        actions.batchUpdateLayers(frameId, finalPatches);
        if (prevLayers) {
          propagatingPatchPolicies(frameId, prevLayers, finalPatches);
        }
      }
    },

    patchLayer: (frameId, layerId, patch) => {
      const prevLayers = getState().frames.byId[frameId]?.layers;
      actions.updateLayer(frameId, layerId, patch);
      if (prevLayers) {
        propagatingPatchPolicies(frameId, prevLayers, { [layerId]: patch });
      }
    },

    patchLayers: (frameId, patches) => {
      const prevLayers = getState().frames.byId[frameId]?.layers;
      actions.batchUpdateLayers(frameId, patches);
      if (prevLayers) {
        propagatingPatchPolicies(frameId, prevLayers, patches);
      }
    },

    addLayer: (frameId, layer, index) => {
      const prevLayers = getState().frames.byId[frameId]?.layers;
      const expanded = LayerFactory.expandLayers([layer]);
      actions.addLayers(frameId, expanded, index);
      if (prevLayers) {
        propagatingAddPolicies(frameId, prevLayers, expanded, index);
      }
    },

    addFrame: (frame, switchFrame = true) => {
      actions.addFrame(frame, switchFrame);
    },

    activate: (frameId, layerId) => {
      if (layerId) {
        const state = getState();
        const frame = state.frames.byId[frameId];
        const layer = frame?.layers.byId[layerId];
        if (layer && !LayerFactory.canLayerBeActivated(layer)) return;
      }
      actions.setActiveLayer(frameId, layerId);
    },

    // Upgraded version: supports passing either a single ID or an array of IDs (multi-selection delete)
    removeLayers: (frameId: string, layerIds: string | string[], opts?: { cutLinks?: 'break-link' | 'ignore-link' }) => {
      const frame = getState().frames.byId[frameId];
      if (!frame) return;

      // What happens to a removed cut fragment's hole on its source:
      //   'break-link' (default — a plain delete): deletion never heals (2026-11-08
      //     ruling). The hole stays as content but loses its `assocLayerId`,
      //     so it renders at its true cut line (the renderer reads that
      //     field's presence as the cut-seam backing switch) and no longer
      //     counts as a mergeable fragment. Restoring the source is Merge
      //     Back / Merge Fragments' job.
      //   'ignore-link': touch no mask — for callers that already wrote the
      //     sources' masks themselves (Merge Back) or must leave the
      //     rendering exactly as it is (bake: the merge preserves
      //     the picture, and a backed hole re-rendered unlinked would grow by
      //     the backing bias). Writing from this snapshot would also clobber
      //     those callers' just-dispatched mask writes.
      const targetIds = Array.isArray(layerIds) ? layerIds : [layerIds];
      const allLayers = frame.layers.order.map(id => frame.layers.byId[id]);
      const idsToRemove = LayerFactory.collectDescendants(targetIds, allLayers);

      // Clear assocLayerId on surviving sources when cut fragments are deleted.
      if (opts?.cutLinks !== 'ignore-link') {
        for (const { layerId: sourceLayerId, patch } of buildCutLinkUnlinkPatches(frame.layers, idsToRemove)) {
          actions.updateLayer(frameId, sourceLayerId, patch);
        }
      }

      // Focus migration: pick nearest host layer if active is being removed
      let nextActiveId: string | null = frame.activeLayerId ?? null;
      if (!nextActiveId || idsToRemove.has(nextActiveId)) {
        const candidates = LayerFactory.getHostLayers(allLayers.filter(l => !idsToRemove.has(l.id)));
        const targetIndex = frame.layers.order.indexOf(targetIds[0]);
        const safeIndex = Math.min(targetIndex, candidates.length - 1);
        nextActiveId = candidates[safeIndex >= 0 ? safeIndex : 0]?.id ?? null;
      }

      const prevLayers = frame.layers;
      actions.removeLayers(frameId, Array.from(idsToRemove), nextActiveId);
      propagatingRemovePolicies(frameId, prevLayers, idsToRemove);
    },

    reorderLayers: (frameId: string, oldIndex: number, newIndex: number) => {
      const prevLayers = getState().frames.byId[frameId]?.layers;
      actions.reorderLayers(frameId, oldIndex, newIndex);
      const movedId = prevLayers?.order[oldIndex];
      if (!prevLayers || !movedId) return;
      const nextOrder = [...prevLayers.order];
      nextOrder.splice(oldIndex, 1);
      nextOrder.splice(newIndex, 0, movedId);
      propagatingReorderPolicies(
        frameId,
        prevLayers,
        { order: nextOrder, byId: prevLayers.byId },
        [movedId],
      );
    },

    setLayers: (frameId: string, layers: Layer[], movedIds?: string[]) => {
      const prevLayers = getState().frames.byId[frameId]?.layers;
      actions.setLayers(frameId, layers, movedIds);
      if (!prevLayers) return;
      const nextById: Record<string, Layer> = {};
      for (const l of layers) nextById[l.id] = l;
      propagatingReorderPolicies(
        frameId,
        prevLayers,
        { order: layers.map(l => l.id), byId: nextById },
        movedIds,
      );
    },

    removeFrame: (frameId: string) => {
      const state = getState();
      const allFrames = state.frames.order.map(id => state.frames.byId[id]);
      // Map Frame.parentId → hostId so collectDescendants can traverse the trunk→branch tree
      const asHostItems = allFrames.map(f => ({ id: f.id, hostId: f.parentId ?? null }));
      const idsToRemove = LayerFactory.collectDescendants([frameId], asHostItems);

      // Focus migration. The active frame keeps focus when it survives the
      // removal. Otherwise the nearest surviving neighbour takes over:
      // deleting a branch hands focus to its ancestor trunk; deleting a trunk
      // hands focus to the previous trunk (the dock strip's left neighbour),
      // falling back to the first surviving trunk when the leftmost trunk is
      // deleted. The first surviving frame stays as the last-resort fallback
      // for malformed parent chains.
      const firstSurvivor = allFrames.find(f => !idsToRemove.has(f.id))?.id ?? null;
      let nextActiveFrameId: string | null = state.activeFrameId ?? null;
      if (nextActiveFrameId && idsToRemove.has(nextActiveFrameId)) {
        const removed = state.frames.byId[frameId];
        if (removed?.parentId) {
          const trunk = state.frames.byId[removed.parentId];
          nextActiveFrameId = trunk?.id ?? firstSurvivor;
        } else {
          const trunks = allFrames.filter(f => !f.parentId);
          const idx = trunks.findIndex(f => f.id === frameId);
          const leftNeighbour =
            trunks[idx - 1] ?? trunks.find(f => !idsToRemove.has(f.id));
          nextActiveFrameId = leftNeighbour?.id ?? firstSurvivor;
        }
      }

      actions.removeFrame(Array.from(idsToRemove), nextActiveFrameId);
    },

    // Ingest composition (the factory group's single async member): the first
    // half is asset-domain ingest (decode / gamut sniff / registration —
    // delegated to AssetService), the second half is layer production.
    createLayerFromBlob: async (blob, frame, screenPoint) => {
      const bmp = await createImageBitmap(blob);
      const dim = { w: bmp.width, h: bmp.height };
      bmp.close();

      // Best-effort gamut sniff from the blob's embedded ICC profile: external
      // pastes carry no ingest metadata, and tagging a Display-P3 screenshot
      // as sRGB would shift every hue. The sniff only ever returns gamuts the
      // 8-bit resident lane decodes correctly (see gamutSniff.ts) — anything
      // else falls through to the untagged sRGB default. Never throws.
      let snGamut: GamutId | undefined;
      try {
        snGamut = await sniffPngGamut(new Uint8Array(await blob.arrayBuffer()));
      } catch {
        snGamut = undefined; // enrichment only — default identity wins
      }
      const { assetId } = await assets.register({
        displayBlob: blob,
        width: dim.w,
        height: dim.h,
        colorIdentity: snGamut ? { gamut: snGamut } : undefined,
      });

      // layer.cx/cy uses the world coordinate system (origin at canvas center), directly using the screenToWorld result
      let cx, cy;
      if (screenPoint) {
        const worldPos = geometry.space.screenToWorld(screenPoint.x, screenPoint.y, frame.canvas, frame.camera);
        cx = worldPos.x;
        cy = worldPos.y;
      } else {
        const state = getState();
        const vDim = state.ui.viewportDim;
        const worldCenter = geometry.space.screenToWorld(vDim.w / 2, vDim.h / 2, frame.canvas, frame.camera);
        cx = worldCenter.x;
        cy = worldCenter.y;
      }

      const layersArray = frame.layers.order.map(id => frame.layers.byId[id]);
      const smartName = LayerFactory.getNewLayerName(layersArray, 'Pasted');

      return LayerFactory.createLayer('image', {
        name: smartName,
        assetId: assetId,
        cx,
        cy,
        bounding: dim,
        visibleShape: asLocalShape({ x: 0, y: 0, w: dim.w, h: dim.h }),
        birthCenter: { cx, cy }
      });
    },
  };

  // ── clip namespace ───────────────────────────────────────────────────────
  // Heavy async pixel operations routed through the clip decision table.
  const clip: LayerService['clip'] = {
    clipToLogicalLayer: fragmentOps.clipToLogicalLayer,
    clipToPhysicalLayer: fragmentOps.clipToPhysicalLayer,
    clipToExchangeLayer: fragmentOps.clipToExchangeLayer,
    clipFragment: clipRoutingOps.clipFragment,
  };

  // ── bake namespace ───────────────────────────────────────────────────────
  // Heavy async pixel operations running the asset pipeline. mergeLayers is
  // wired after service construction (see mergeOps above).
  const bake: LayerService['bake'] = {
    mergeLayers: (frame, participants, options) => mergeOps.impl(frame, participants, options),
    bakeToAsset: bakeOps.bakeToAsset,
    traceAlphaOutline: bakeOps.traceAlphaOutline,
    resampleLayer: resampleOps.resampleLayer,
  };

  // ── snap namespace ───────────────────────────────────────────────────────
  // The placement business posture (see LayerSnapNamespace). The operator is
  // pure math; THIS namespace is the only sanctioned access path for feature
  // code — the "does this box align to the pixel lattice" decision lives here,
  // never at the call site.
  const snap: LayerService['snap'] = {
    // Input and operator output are both branded LocalRect; the world views
    // ride the same result: a placement IS rect + world rect + anchor. The
    // conversions need only the canvas dimensions (lattice extent), not the
    // whole frame — same contract as the geometry operators beneath it.
    snapLayerPlacement: (rect, canvasDim, opts) => {
      const aligned = geometry.snapping.snapLocalRectToLatticeRounded(rect, opts);
      return {
        rect: aligned,
        worldRect: geometry.space.localToWorldRect(aligned, canvasDim),
        worldCenter: geometry.space.getWorldRectCenter(aligned, canvasDim),
      };
    },
  };

  // ── paint namespace ──────────────────────────────────────────────────────
  // Per-stroke paint incremental-commit pipeline; impl is late-bound below
  // (needs the assembled factory namespace, same pattern as mergeOps).
  const paint: LayerService['paint'] = {
    commit: (frame, request) => paintOps.impl(frame, request),
  };

  // ── Public facade ────────────────────────────────────────────────────────
  // The service is exactly the five namespaces. Pure record helpers live on
  // LayerFactory (this module's export) — call them there, not on the facade.
  const service: LayerService = { factory, clip, bake, paint, snap };

  mergeOps.impl = createMergeOperations(geometry, service, actions).mergeLayers;
  paintOps.impl = createPaintOperations(pixels, assets, actions, factory).commit;

  return service;
}

export * from './factory';
export * from './amask';
export * from './cmask';
export * from './cut-link';
export * from './vmask';
export * from './bmask';
export * from './effects';
export * from './filters';
