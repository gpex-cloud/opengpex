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

'use client';

import { EditorContextValue, EditorCommand, Frame, Layer } from '@opengpex/editor/core/types';
import * as P from '@opengpex/editor/core/advanced/protocols';
import { EditorActions } from '@opengpex/editor/core/types';
import { LayerUtils } from '@opengpex/editor/core/layer/utils';
import { LayerFactory } from '@opengpex/editor/core/layer';
import { collectGroupRasterizeMembers } from '@opengpex/editor/core/layer/services/merging';
import { resolveClipBaseId } from '@opengpex/editor/core/layer/cmask';
import { collectDownstreamCutFragments, isCutFragment, readCutLink } from '@opengpex/editor/core/layer/cut-link';

/**
 * removeSourceHoles — remove the given hole masks from one source layer in a
 * SINGLE atomic write. Callers collect the mask set on their (stale) command
 * snapshot first; this function only performs the authoritative write. No
 * activation, no HUD, no fragment deletion — those stay with the caller
 * (mergeBack loops this once per source before its single batch delete).
 */
function removeSourceHoles(
  actions: EditorActions,
  frameId: string,
  sourceLayer: Layer,
  maskIds: ReadonlySet<string>,
): void {
  const remaining = (sourceLayer.vectorMasks ?? []).filter(m => !maskIds.has(m.id));
  actions.updateLayer(frameId, sourceLayer.id, { vectorMasks: remaining });
}

/**
 * Module-level reentry guard for the WHOLE merge family: while any one merge
 * command is executing, every other merge dispatch is void, not queued. All
 * commands read the same stale command snapshot, and the bake routes are
 * asynchronous with fire-and-forget callers — two concurrent merges would
 * compose on stale layer tables (resurrecting deleted participants, writing
 * back over rewritten layers). The lock makes such dispatches no-ops; it
 * lives outside the render tree on purpose, same adjudication rule as the
 * peel settle lock.
 */
let mergeInFlight = false;

function acquireMergeLock(): boolean {
  if (mergeInFlight) return false;
  mergeInFlight = true;
  return true;
}

function releaseMergeLock(): void {
  mergeInFlight = false;
}

/** Test isolation only: forces the merge lock open between tests. */
export function resetMergeLockForTests(): void {
  mergeInFlight = false;
}

interface MergeSelectedPayload {
  layerIds: string[];
}

/**
 * rasterizeSingleLayer — the shared single-layer rasterize core: bake the
 * layer as seen into a plain bitmap asset, sever its cut relationships
 * (the source's hole masks stay as content; downstream fragments degrade),
 * and rewrite the record into a pure `type:'image'` layer with every
 * non-destructive payload cleared (effects/masks are baked into the pixels
 * now — keeping them would double-apply at render).
 */
async function rasterizeSingleLayer(
  frameId: string,
  frame: Frame,
  layer: Layer,
  layers: EditorContextValue['layers'],
  actions: EditorActions,
): Promise<void> {
  // Shared bake primitive (services/baking.ts): composite → register → warm.
  const bake = await layers.bake.bakeToAsset(frame, [layer]);

  // Sever every cut relationship touching the rasterized layer BEFORE
  // its own record is rewritten (see the rasterize command for the full
  // contract).
  const { targetPatch, otherPatches } = LayerUtils.breakCutLinks(frame, layer.id);
  for (const { layerId, patch } of otherPatches) {
    actions.updateLayer(frameId, layerId, patch);
  }

  layers.factory.updateLayer(frameId, (tx) => {
    tx.edit(layer.id)
      .setAsset({ assetId: bake.assetId, url: bake.url })
      .resetWithBounds(bake.bounds.w, bake.bounds.h, bake.bounds.x + bake.bounds.w / 2, bake.bounds.y + bake.bounds.h / 2);
  });

  actions.updateLayer(frameId, layer.id, {
    type: 'image',
    // Baked product: the craft-payload container must not ride forward.
    crafts: undefined,
    // The composite is no longer "one act's mark": drop the craft session
    // stamp so the flattened bitmap is not re-adopted by craft auto grouping.
    metadata: { ...layer.metadata, sourceTool: undefined },
    ...targetPatch,
    contour: undefined,
    bitmapMasks: [],
    vectorMasks: [],
    adjustMasks: undefined,
    filters: undefined,
  });
}

/**
 * LayerMergeCommands: Advanced layer merge commands.
 *
 * v2: All merge / rasterize operations composite through
 * the SINGLE WebGPU RenderGraph via `pixels.render.compositeLayers()`. There is
 * no backend selection any more — the internal composite assembles a synthetic
 * ROI-box frame, reuses the same `layer.assetId` residency the preview warmed,
 * runs the identical compile + `RenderGraph.composite` path as `render()`, then
 * reads back a `CompositedImage` (plain-data bitmap). Composite pixels ≡ preview
 * pixels for the same layer subset (see CompositeDispatcher one-pipeline note).
 *
 * These commands only CONSUME the result: `assets.storeBundle()` registers the
 * bitmap (auto cache-warm via AssetService hooks) and `bounds` drives `resetWithBounds`.
 *
 * Precision: the product bit depth follows the participating
 * layers' highest source bit depth. That is resolved centrally in
 * `PixelFacade.compositeLayers` (the central bake-precision rule), so these
 * call-sites need not pass `precision` explicitly.
 */
export const LayerMergeCommands = {
  mergeDown: {
    id: P.ADV_LAYER_MERGE_DOWN,
    name: 'Merge Layer Down',
    undoable: true,
    execute: async (ctx: EditorContextValue): Promise<void> => {
      const { activeFrame, activeLayer, layers, actions } = ctx;
      if (!activeFrame || !activeLayer) return;

      const hostLayers = layers.factory.getHostLayers(activeFrame.layers.order.map(id => activeFrame.layers.byId[id]));
      const activeIndex = hostLayers.findIndex(l => l.id === activeLayer.id);

      if (activeIndex <= 0) {
        actions.setInteraction({ hud: { message: 'Cannot merge down. This is the bottom-most layer.', type: 'error' } });
        return;
      }

      // Resolve the target below the active layer. Group headers are NOT
      // mergeable layers: the active layer's own header sits at its member
      // block bottom (directly below the block's last member), so it is
      // skipped to reach the first real layer under the group.
      let belowIndex = activeIndex - 1;
      const belowDirect = hostLayers[belowIndex];
      if (belowDirect?.type === 'group' && belowDirect.id === activeLayer.groupId) {
        belowIndex--;
      }
      const targetLayer = hostLayers[belowIndex];

      if (!targetLayer) {
        actions.setInteraction({ hud: { message: 'Cannot merge down. This is the bottom-most layer.', type: 'error' } });
        return;
      }

      // Absorb path: the layer below belongs to a DIFFERENT group than the
      // active layer (or is a group header itself) — from the panel the user
      // is merging down onto a group row, so the active layer is absorbed
      // into that group as its topmost member instead of baking pixels into
      // a member it does not share a container with. Same-group pairs keep
      // the bake (the ordinary within-group merge down). The group header
      // anchors the block bottom, so the insert slot above the topmost
      // member is `getInsertIndexAbove(group)`; in the common case the
      // active layer already sits directly above the block and only the
      // membership stamp is needed.
      const belowGroupId = targetLayer.type === 'group' ? targetLayer.id : targetLayer.groupId;
      if (belowGroupId && belowGroupId !== activeLayer.groupId) {
        const insertAt = LayerFactory.getInsertIndexAbove(activeFrame, belowGroupId);
        const oldIndex = activeFrame.layers.order.indexOf(activeLayer.id);
        layers.factory.patchLayer(activeFrame.id, activeLayer.id, { groupId: belowGroupId });
        // Show the result: a collapsed target group would swallow the newly
        // absorbed member silently, so expand it in the same undoable step.
        const targetGroup = activeFrame.layers.byId[belowGroupId];
        if (targetGroup?.collapsed) {
          actions.updateLayer(activeFrame.id, belowGroupId, { collapsed: false });
        }
        if (insertAt !== undefined && oldIndex >= 0 && oldIndex !== insertAt) {
          layers.factory.reorderLayers(activeFrame.id, oldIndex, insertAt);
        }
        return;
      }

      // Restricted union merge: the participant set is fixed to the adjacent
      // pair (target below, active layer), ordered bottom to top.
      const participants = [targetLayer, activeLayer];

      // When the active layer is its group's ONLY host member, the bake
      // removes it and would leave an empty group header behind — collect
      // the header id now (the bake never touches headers) and drop it after
      // the merge in the same undoable step.
      const ownGroupId = activeLayer.groupId;
      const ownGroupIsEmptyAfter =
        ownGroupId && activeFrame.layers.order.filter(id => {
          const l = activeFrame.layers.byId[id];
          return l && l.groupId === ownGroupId && !l.hostId;
        }).length === 1;

      // Show the result: merging inside a collapsed group would leave the
      // changed pixels behind a folded row, so expand the own group in the
      // same undoable step before the bake.
      if (ownGroupId && !ownGroupIsEmptyAfter) {
        const ownGroup = activeFrame.layers.byId[ownGroupId];
        if (ownGroup?.collapsed) {
          actions.updateLayer(activeFrame.id, ownGroupId, { collapsed: false });
        }
      }

      // One merge at a time document-wide (see the family lock above).
      if (!acquireMergeLock()) return;
      try {
        // The shared merge entry: the pair bakes into the bottom layer.
        await layers.bake.mergeLayers(activeFrame, participants, { errorHud: 'Merge down failed.' });
        if (ownGroupIsEmptyAfter && activeFrame.layers.byId[ownGroupId]) {
          layers.factory.removeLayers(activeFrame.id, [ownGroupId]);
        }
      } finally {
        releaseMergeLock();
      }
    }
  } as EditorCommand<void, Promise<void>>,

  mergeVisible: {
    id: P.ADV_LAYER_MERGE_VISIBLE,
    name: 'Merge Visible Layers',
    undoable: true,
    execute: async (ctx: EditorContextValue): Promise<void> => {
      const { activeFrame, layers, actions } = ctx;
      if (!activeFrame) return;

      const hostLayers = layers.factory.getHostLayers(activeFrame.layers.order.map(id => activeFrame.layers.byId[id]));
      const visibleLayers = hostLayers.filter(l => l.visible);

      if (visibleLayers.length < 2) {
        actions.setInteraction({ hud: { message: 'Need at least 2 visible layers to merge.', type: 'error' } });
        return;
      }

      // Groups are not participants of a visible merge: they are containers
      // with no pixels, and treating one as a participant would DELETE it
      // (non-bottom) or overwrite it with a bitmap (bottom), orphaning its
      // children. Filter them out — the group and its structure stay intact.
      const mergeable = visibleLayers.filter(l => l.type !== 'group');
      if (mergeable.length < 2) {
        actions.setInteraction({ hud: { message: 'Need at least 2 visible layers to merge.', type: 'error' } });
        return;
      }

      // A group whose EVERY visible host member participates and that does
      // NOT own the survivor (the bottom participant keeps its own group)
      // ends up an empty shell after the bake — collect the headers now and
      // drop them in the same undoable step. Groups with hidden members keep
      // those members and stay.
      const participantIds = new Set(mergeable.map(l => l.id));
      const survivorGroupId = mergeable[0]?.groupId;
      const emptyGroupsAfter = activeFrame.layers.order.filter(id => {
        const g = activeFrame.layers.byId[id];
        if (!g || g.type !== 'group' || g.id === survivorGroupId) return false;
        const members = activeFrame.layers.order.filter(mid => {
          const m = activeFrame.layers.byId[mid];
          return m && m.groupId === id && !m.hostId;
        });
        return members.length > 0 && members.every(mid => participantIds.has(mid));
      });

      // Hidden-base release: a VISIBLE member whose clip base is not joining
      // the bake (base hidden, or the pairing no longer resolves) would be
      // skipped by the scene assembly inside the bake (a member over a hidden
      // base renders nothing) — its pixels would silently vanish from the
      // composite. Release such members to plain layers FIRST, in the SAME
      // undoable transaction as the merge, and hand the bake the FRESH frame
      // so it sees the released records. If the merge aborts later, the
      // release rides the same history step and one undo restores both.
      const hiddenBaseReleaseIds: string[] = [];
      for (const member of mergeable) {
        if (member.clipMasked !== true) continue;
        const baseId = resolveClipBaseId(activeFrame.layers.order, activeFrame.layers.byId, member.id);
        if (!baseId || !participantIds.has(baseId)) hiddenBaseReleaseIds.push(member.id);
      }
      if (hiddenBaseReleaseIds.length > 0) {
        const releasePatches: Record<string, Partial<Layer>> = {};
        for (const id of hiddenBaseReleaseIds) releasePatches[id] = { clipMasked: false };
        layers.factory.patchLayers(activeFrame.id, releasePatches);
      }
      const bakeFrame =
        hiddenBaseReleaseIds.length > 0
          ? (actions.fast?.latestFrame?.(activeFrame.id) ?? activeFrame)
          : activeFrame;
      // The bake composites the PARTICIPANT RECORDS — hand it fresh ones so a
      // just-released member enters the composite as a plain layer instead of
      // still carrying the stale clip flag (which scene assembly would drop).
      const bakeParticipants =
        hiddenBaseReleaseIds.length > 0
          ? mergeable.map(l => actions.fast?.latestLayer?.(activeFrame.id, l.id) ?? l)
          : mergeable;

      if (!acquireMergeLock()) return;
      try {
        await layers.bake.mergeLayers(bakeFrame, bakeParticipants, {
          errorHud: 'Merge visible failed.',
        });
        if (emptyGroupsAfter.length > 0) {
          layers.factory.removeLayers(activeFrame.id, emptyGroupsAfter, { cutLinks: 'ignore-link' });
        }
      } catch (err) {
        console.error('[LayerPanel] Merge visible failed:', err);
        actions.setInteraction({ hud: { message: 'Merge visible failed.', type: 'error' } });
      } finally {
        releaseMergeLock();
      }
    }
  } as EditorCommand<void, Promise<void>>,

  /**
   * mergeSelected: merges the user-marked N-layer selection. Refusal HUD
   * and bake execution live in the layer service (`layers.mergeLayers`):
   * the set composites as seen into the bottom participant, and group /
   * fewer-than-two sets are refused with the resolver's HUD. The command
   * only guards its payload and serializes reentries.
   */
  mergeSelected: {
    id: P.ADV_LAYER_MERGE_SELECTED,
    name: 'Merge Selected Layers',
    undoable: true,
    execute: async (ctx: EditorContextValue, payload?: MergeSelectedPayload): Promise<void> => {
      const { activeFrame, layers, actions } = ctx;
      if (!activeFrame || !payload?.layerIds || payload.layerIds.length < 2) return;
      if (!acquireMergeLock()) return;

      try {
        const participants = payload.layerIds
          .map(id => activeFrame.layers.byId[id])
          .filter(Boolean) as Layer[];

        if (participants.length < 2) {
          actions.setInteraction({ hud: { message: 'Need at least 2 valid layers to merge.', type: 'error' } });
          return;
        }

        await layers.bake.mergeLayers(activeFrame, participants, { physicalSuccessHud: `Merged ${participants.length} layers.` });
      } finally {
        releaseMergeLock();
      }
    }
  } as EditorCommand<MergeSelectedPayload, Promise<void>>,

  rasterize: {
    id: P.ADV_LAYER_MERGE_RASTERIZE,
    name: 'Rasterize Layer',
    undoable: true,
    execute: async (ctx: EditorContextValue, payload?: { layerId?: string }): Promise<void> => {
      const { activeFrame, layers, actions } = ctx;
      if (!activeFrame) return;

      const layerId = payload?.layerId || ctx.activeLayer?.id;
      if (!layerId) return;

      const layer = activeFrame.layers.byId[layerId];
      if (!layer) return;

      try {
        await rasterizeSingleLayer(activeFrame.id, activeFrame, layer, layers, actions);
      } catch (err) {
        console.error('[LayerPanel] Rasterize failed:', err);
        actions.setInteraction({ hud: { message: 'Rasterize failed.', type: 'error' } });
      }
    }
  } as EditorCommand<{ layerId?: string }, Promise<void>>,

  /**
   * rasterizeGroup: flattens a whole group into ONE plain bitmap layer.
   *
   * Semantics (Photoshop Merge Group): every VISIBLE host member composites
   * as seen (per-member opacity/blend/masks/effects) into a single image
   * that takes the GROUP's name; hidden members are discarded, the group
   * header is removed, and the product becomes a top-level layer at the
   * group's block. Member cut relationships follow the merge semantics
   * (whole set dissolves, physicalMerge's lineage handling), while the
   * degenerate single-visible-member group takes the plain layer rasterize
   * path (breakCutLinks) — the member IS the whole picture there.
   *
   * undoable: true → one undo step restores the members and the group.
   */
  rasterizeGroup: {
    id: P.ADV_LAYER_MERGE_RASTERIZE_GROUP,
    name: 'Rasterize Group',
    undoable: true,
    execute: async (ctx: EditorContextValue, payload?: { groupId?: string }): Promise<void> => {
      const { activeFrame, layers, actions } = ctx;
      if (!activeFrame) return;

      const groupId = payload?.groupId || ctx.activeLayer?.id;
      if (!groupId) return;

      const group = activeFrame.layers.byId[groupId];
      if (!group || group.type !== 'group') return;

      // Host members bottom-to-top (order order). Hosted triplet sub-layers
      // stay out — the compositor pulls them in with their hosts.
      const { visible: visibleMembers, hidden: hiddenMembers } = collectGroupRasterizeMembers(activeFrame, groupId);
      if (visibleMembers.length + hiddenMembers.length === 0) return;
      const hiddenIds = hiddenMembers.map(l => l.id);
      if (visibleMembers.length === 0) {
        actions.setInteraction({ hud: { message: 'No visible layers in this group.', type: 'error' } });
        return;
      }

      if (!acquireMergeLock()) return;
      try {
        // The product layer: the bottom visible member (merge target), or
        // the only member on the degenerate path.
        let productId: string;
        if (visibleMembers.length >= 2) {
          await layers.bake.mergeLayers(activeFrame, visibleMembers, { physicalSuccessHud: 'Group rasterized.' });
          productId = visibleMembers[0].id;
        } else {
          const only = visibleMembers[0];
          await rasterizeSingleLayer(activeFrame.id, activeFrame, only, layers, actions);
          productId = only.id;
        }

        // Discard hidden members and the group header. 'ignore-link': the
        // bake just rewrote the surviving masks from live data — a
        // stale-snapshot mask rewrite here would clobber them (same rule as
        // physicalMerge's own cleanup).
        layers.factory.removeLayers(activeFrame.id, [groupId, ...hiddenIds], { cutLinks: 'ignore-link' });

        // The product inherits the group's identity: top-level (the group no
        // longer exists), named after it.
        actions.updateLayer(activeFrame.id, productId, {
          groupId: undefined,
          name: group.name,
        });
        layers.factory.activate(activeFrame.id, productId);
      } catch (err) {
        console.error('[LayerPanel] Rasterize group failed:', err);
        actions.setInteraction({ hud: { message: 'Rasterize group failed.', type: 'error' } });
      } finally {
        releaseMergeLock();
      }
    }
  } as EditorCommand<{ groupId?: string }, Promise<void>>,

  /**
   * mergeGroupDown: flattens a whole group INTO the layer below the group
   * block (the counterpart of rasterizeGroup, which flattens in place).
   *
   * Semantics: every VISIBLE host member composites as seen (per-member
   * opacity/blend/masks/effects) together with the first real layer below
   * the block into ONE bitmap anchored to that below layer's slot; hidden
   * members are discarded (Photoshop Merge Group discard rule) and the
   * group header is removed. The below layer wins the survivor slot, so the
   * product stays at the group block's underneath position and inherits the
   * below layer's group membership.
   *
   * The below target is resolved by scanning past group headers: a plain
   * layer bakes, running into the stack bottom refuses with a HUD. This is
   * a group-row entry (groups are not selectable), unlike mergeDown which
   * works on the active layer.
   *
   * undoable: true → one undo step restores the members and the group.
   */
  mergeGroupDown: {
    id: P.ADV_LAYER_MERGE_GROUP_DOWN,
    name: 'Merge Group Down',
    undoable: true,
    execute: async (ctx: EditorContextValue, payload?: { groupId?: string }): Promise<void> => {
      const { activeFrame, layers, actions } = ctx;
      if (!activeFrame) return;

      const groupId = payload?.groupId;
      if (!groupId) return;

      const group = activeFrame.layers.byId[groupId];
      if (!group || group.type !== 'group') return;

      // Host members bottom-to-top (order order). Hosted triplet sub-layers
      // stay out — the compositor pulls them in with their hosts.
      const { visible: visibleMembers, hidden: hiddenMembers } = collectGroupRasterizeMembers(activeFrame, groupId);
      if (visibleMembers.length + hiddenMembers.length === 0) return;
      const hiddenIds = hiddenMembers.map(l => l.id);
      if (visibleMembers.length === 0) {
        actions.setInteraction({ hud: { message: 'No visible layers in this group.', type: 'error' } });
        return;
      }

      // First real layer below the group block, scanning past group headers
      // (headers are containers, not mergeable pixels). The scan runs on the
      // host list so hosted triplet sub-layers never become the target.
      const hostLayers = layers.factory.getHostLayers(activeFrame.layers.order.map(id => activeFrame.layers.byId[id]));
      const groupIndex = hostLayers.findIndex(l => l.id === groupId);
      let targetLayer: Layer | undefined;
      for (let i = groupIndex - 1; i >= 0; i--) {
        const candidate = hostLayers[i];
        if (candidate && candidate.type !== 'group') {
          targetLayer = candidate;
          break;
        }
      }
      if (!targetLayer) {
        actions.setInteraction({ hud: { message: 'Cannot merge down. This is the bottom-most group.', type: 'error' } });
        return;
      }

      if (!acquireMergeLock()) return;
      try {
        // The pair-set bake: below layer (survivor slot) + the group's
        // visible members, ordered bottom to top.
        const participants = [targetLayer, ...visibleMembers];
        await layers.bake.mergeLayers(activeFrame, participants, { physicalSuccessHud: 'Group merged down.', errorHud: 'Merge group down failed.' });

        // Discard hidden members and the group header ('ignore-link': same
        // stale-snapshot mask rule as rasterizeGroup — the bake just rewrote
        // the surviving masks from live data).
        layers.factory.removeLayers(activeFrame.id, [groupId, ...hiddenIds], { cutLinks: 'ignore-link' });
      } catch (err) {
        console.error('[LayerPanel] Merge group down failed:', err);
        actions.setInteraction({ hud: { message: 'Merge group down failed.', type: 'error' } });
      } finally {
        releaseMergeLock();
      }
    }
  } as EditorCommand<{ groupId?: string }, Promise<void>>,

  /**
   * mergeBack: Unified merge-back command — auto-detects layer role.
   *
   * - If layerId is a **cut fragment** (has sourceLayerId + assocMaskId):
   *   Recursively merges this fragment and all its downstream fragments back to the source.
   * - If layerId is a **source layer** (has hole masks with assocLayerId):
   *   Merges all direct fragments (and their downstream) back to this source.
   * - Otherwise: no-op.
   *
   * The recursive algorithm is the same in both cases — difference is only the entry point.
   * UI shows "Merge Back" on fragments and "Merge Fragments" on source layers,
   * both dispatch this same command.
   */
  mergeBack: {
    id: P.ADV_LAYER_MERGE_BACK,
    name: 'Merge Back',
    undoable: true,
    execute: (ctx: EditorContextValue, payload?: { layerId?: string }): void => {
      const { activeFrame, layers, actions } = ctx;
      if (!activeFrame) return;

      const layerId = payload?.layerId || ctx.activeLayer?.id;
      if (!layerId) return;

      const layer = activeFrame.layers.byId[layerId];
      if (!layer) return;

      /**
       * Two-phase merge-back algorithm to avoid stale-state issues.
       *
       * React's useReducer dispatch is async — getState() returns the same snapshot
       * throughout a single command execution. If we interleave reads and writes
       * (as the old per-iteration approach did), later reads see stale vectorMasks
       * and produce incorrect filtered results that overwrite earlier correct writes.
       *
       * Phase 1 (Collection): Recursively walks the fragment tree using the stale
       * snapshot (safe — tree structure is read-only). Collects:
       *   - All fragment IDs to delete
       *   - Per-source-layer: set of mask IDs to remove
       *
       * Phase 2 (Execution): Applies all mutations in batch:
       *   - Single updateLayer per source (filters ALL collected masks at once)
       *   - Single removeLayers for all collected fragments
       *
       * Example: A → B → D  (A cut to B, B cut to D)
       *   collectMergeBack('B') →
       *     finds D as downstream of B → collectMergeBack('D')
       *     collects: fragmentsToRemove=[D, B], maskRemovals={B: [mask-hole-D], A: [mask-hole-B]}
       *   Execute: remove masks from B and A, then delete [D, B]
       *   Result: only A remains, fully restored.
       */

      // ── Phase 1: Collection ──
      const fragmentsToRemove: string[] = [];
      const maskRemovalMap = new Map<string, Set<string>>(); // sourceLayerId → maskIds to remove

      function collectMergeBack(fragLayerId: string): void {
        const fragLayer = activeFrame!.layers.byId[fragLayerId];
        if (!fragLayer) return;

        // Find downstream cut fragments (depth-first: process children before parent)
        const downstreamFragments = collectDownstreamCutFragments(activeFrame!.layers, fragLayerId);
        for (const downstream of downstreamFragments) {
          collectMergeBack(downstream.id);
        }

        // Read this fragment's cut-link pointers
        const link = readCutLink(fragLayer);
        if (!link) return;
        const { sourceLayerId: sourceId, assocMaskId: maskId } = link;

        // Record fragment to delete (regardless of whether source still exists)
        fragmentsToRemove.push(fragLayerId);

        // Record mask to remove from source (skip if source was already deleted)
        const srcLayer = activeFrame!.layers.byId[sourceId];
        if (!srcLayer) return;
        if (!maskRemovalMap.has(sourceId)) maskRemovalMap.set(sourceId, new Set());
        maskRemovalMap.get(sourceId)!.add(maskId);
      }

      try {
        // ── Role detection ──
        const hasHoleMasks = !!(layer.vectorMasks?.some(m => m.assocLayerId));

        if (isCutFragment(layer)) {
          collectMergeBack(layerId);
        } else if (hasHoleMasks) {
          const directFragments = collectDownstreamCutFragments(activeFrame.layers, layerId);
          for (const frag of directFragments) {
            collectMergeBack(frag.id);
          }
        }
        // else: no-op

        if (fragmentsToRemove.length === 0) return;

        // ── Phase 2: Batch execution ──
        // Remove all collected masks from each source layer via the shared
        // primitive (single atomic write per source, stale snapshot).
        for (const [sourceId, maskIds] of maskRemovalMap) {
          const srcLayer = activeFrame.layers.byId[sourceId];
          if (!srcLayer) continue;
          removeSourceHoles(actions, activeFrame.id, srcLayer, maskIds);
        }

        // Delete all fragments in one batch (removeLayers handles triplet
        // sub-layers internally). The holes were removed above; touch no
        // mask — a plain delete would rewrite them from this snapshot,
        // unlinked.
        layers.factory.removeLayers(activeFrame.id, fragmentsToRemove, { cutLinks: 'ignore-link' });

      } catch (err) {
        console.error('[MergeBack] Failed:', err);
        actions.setInteraction({ hud: { message: 'Merge Back failed.', type: 'error' } });
      }
    }
  } as EditorCommand<{ layerId?: string }, void>
};
