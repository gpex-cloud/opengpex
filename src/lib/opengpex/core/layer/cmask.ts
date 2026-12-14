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
 * Pure domain helpers for document-level clipping-mask pairing.
 *
 * A clipping mask binds a run of "member" layers (clipMasked === true) to the
 * first unclipped eligible layer directly below them ("base"). Pairing is a
 * DOCUMENT-level relationship: it is resolved against `frame.layers`
 * (`order` bottom-up, index 0 = bottommost, groups stored as header directly
 * below their children, triplet `hostId` sublayers interleaved), never
 * against an already-flattened scene list.
 *
 * Group boundary rule: pairing may only happen between layers of the SAME
 * user-facing group (`groupId` strict equality; both undefined counts as the
 * same top-level realm). The downward scan therefore STOPS at the first
 * layer whose groupId differs — a top-level layer can never clip into a
 * group's children and a group child can never clip below its group header.
 * Triplet `hostId` sublayers and missing ids are passed over: they neither
 * block the scan nor become a base or a member.
 *
 * @module core/layer/cmask
 */

import type { Layer } from '@opengpex/editor/core/types';
import type { LayerMutationPolicy } from './types';

/** Display role of a layer row inside the layers panel's clip pairing. */
export type ClipDisplayRole = 'base' | 'member' | 'none';

/**
 * Vertical slot of a row inside its clip run in top-down panel order:
 * 'top' = topmost clipped member, 'middle' = interior member, 'bottom' = base.
 */
export type ClipRunPosition = 'top' | 'middle' | 'bottom';

export interface ClipDisplayInfo {
  readonly role: ClipDisplayRole;
  /** Member role only: id of the base layer this row is clipped to. */
  readonly baseId?: string;
  /** Base role only: number of contiguous member rows clipped to this base. */
  readonly memberCount?: number;
  /** Position within the clip run for continuous group-backdrop rendering. */
  readonly runPosition?: ClipRunPosition;
}

/** A layer can act as a clip base or member only when it is a plain host content layer. */
export function isClipEligibleLayer(layer: Layer): boolean {
  return !layer.hostId && layer.type !== 'group';
}

/** Strict groupId equality: two undefined values mean the same top-level realm. */
function sameClipGroup(a: Layer, b: Layer): boolean {
  return (a.groupId ?? undefined) === (b.groupId ?? undefined);
}

/**
 * Resolve the document-level clip base id for `targetId`.
 *
 * Scans downward (index - 1) from the target's position in `order`:
 * - missing ids and `hostId` triplet sublayers are passed over (no block);
 * - the first layer whose groupId differs from the target's STOPS the scan
 *   with `undefined` (blocks pairing across group boundaries);
 * - eligible layers with `clipMasked === true` are passed over (they are
 *   members of a run between the target and its base);
 * - the first eligible layer with `clipMasked !== true` is the base.
 *
 * Returns `undefined` when no legal base exists (the clipped layer is an
 * orphan and must not render clipped).
 */
export function resolveClipBaseId(
  order: readonly string[],
  byId: Readonly<Record<string, Layer>>,
  targetId: string,
): string | undefined {
  const targetIndex = order.indexOf(targetId);
  if (targetIndex === -1) return undefined;
  const target = byId[targetId];
  if (!target) return undefined;

  for (let i = targetIndex - 1; i >= 0; i--) {
    const candidate = byId[order[i]];
    if (!candidate || candidate.hostId) continue;
    if (!sameClipGroup(candidate, target)) return undefined;
    if (!isClipEligibleLayer(candidate)) continue;
    if (!candidate.clipMasked) return candidate.id;
  }
  return undefined;
}

/**
 * Collect the contiguous clip members sitting directly above `baseId`:
 * eligible layers with `clipMasked === true`, same groupId as the base,
 * scanned upward until the first break (ineligible layer, different group,
 * unclipped layer, or a missing id).
 */
export function collectClipGroupMemberIds(
  order: readonly string[],
  byId: Readonly<Record<string, Layer>>,
  baseId: string,
): string[] {
  const base = byId[baseId];
  if (!base) return [];
  const baseIndex = order.indexOf(baseId);
  if (baseIndex === -1) return [];

  const memberIds: string[] = [];
  for (let i = baseIndex + 1; i < order.length; i++) {
    const candidate = byId[order[i]];
    if (!candidate) break;
    if (candidate.hostId) continue;
    if (!sameClipGroup(candidate, base)) break;
    if (!isClipEligibleLayer(candidate)) break;
    if (candidate.clipMasked !== true) break;
    memberIds.push(candidate.id);
  }
  return memberIds;
}

/**
 * Collect every member id of the clipping group anchored at `anchorLayerId`
 * (whether the anchor is the base itself or any clipped member of the run).
 */
export function collectClipGroupReleaseIds(
  order: readonly string[],
  byId: Readonly<Record<string, Layer>>,
  anchorLayerId: string,
): string[] {
  const anchor = byId[anchorLayerId];
  if (!anchor) return [];
  const baseId = anchor.clipMasked === true
    ? resolveClipBaseId(order, byId, anchorLayerId)
    : anchorLayerId;
  if (!baseId) return [];
  return collectClipGroupMemberIds(order, byId, baseId);
}

/**
 * Single O(N) pass producing the panel's per-row clip display info.
 *
 * `hostLayers` MUST be BOTTOM-UP document order (index 0 = bottommost) —
 * exactly the array the layers panel derives from `frame.layers.order`
 * (mapped through `byId`, `hostId` sublayers filtered out). Members sit
 * contiguously ABOVE their base in this array, so one forward pass finds
 * every base/run pair: an eligible unclipped layer followed by a contiguous
 * run of eligible clipped same-group layers becomes a `base` entry with its
 * `memberCount`, each run layer becomes a `member` entry pointing at it.
 * Rows that are neither (plain layers, orphan clipped layers) get no entry —
 * the panel treats an absent entry as role 'none'.
 */
export function computeClipDisplayMap(
  hostLayers: readonly Layer[],
): ReadonlyMap<string, ClipDisplayInfo> {
  const map = new Map<string, ClipDisplayInfo>();
  let i = 0;
  while (i < hostLayers.length) {
    const candidate = hostLayers[i];
    if (candidate && isClipEligibleLayer(candidate) && candidate.clipMasked !== true) {
      // Look ahead over the contiguous clipped member run directly above.
      let j = i + 1;
      while (j < hostLayers.length) {
        const member = hostLayers[j];
        if (!member || !isClipEligibleLayer(member) || member.clipMasked !== true) break;
        if (!sameClipGroup(member, candidate)) break;
        j++;
      }
      const memberCount = j - i - 1;
      if (memberCount > 0) {
        map.set(candidate.id, { role: 'base', memberCount, runPosition: 'bottom' });
        for (let k = i + 1; k < j; k++) {
          map.set(hostLayers[k].id, {
            role: 'member',
            baseId: candidate.id,
            runPosition: k === j - 1 ? 'top' : 'middle',
          });
        }
        i = j;
        continue;
      }
    }
    i++;
  }
  return map;
}

/**
 * Single bottom-up pass answering "does an unclipped eligible layer have a
 * legal base directly below it" for every host row, mirroring the
 * `resolveClipBaseId` downward scan without an O(N²) sweep.
 *
 * `hostLayers` MUST be BOTTOM-UP document order (index 0 = bottommost). The
 * scan stops at the first layer whose groupId differs from the target's, so
 * whenever a layer is reached it invalidates every OTHER group's
 * "base exists below" state (its own group's state survives, mirroring the
 * pass-over of same-group ineligible layers). The resulting map contains an
 * entry (true) for every eligible unclipped layer that would find a base;
 * eligible unclipped layers without one map to false; clipped layers get no
 * entry (they are members — release semantics, not create).
 */
export function computeClipBaseAvailability(
  hostLayers: readonly Layer[],
): ReadonlyMap<string, boolean> {
  const result = new Map<string, boolean>();
  // groupId (undefined = top-level realm) → a legal base exists below the
  // current position for targets of that group.
  const baseBelowByGroup = new Map<string | undefined, boolean>();

  for (const layer of hostLayers) {
    if (!layer || layer.hostId) continue;
    const gid = layer.groupId ?? undefined;
    // Reaching this layer blocks the downward scan of every other group.
    for (const key of baseBelowByGroup.keys()) {
      if (key !== gid) baseBelowByGroup.delete(key);
    }
    if (!isClipEligibleLayer(layer)) continue;
    if (layer.clipMasked === true) continue;
    // Read BEFORE recording this layer: a layer can never be its own base.
    result.set(layer.id, baseBelowByGroup.get(gid) === true);
    baseBelowByGroup.set(gid, true);
  }
  return result;
}

/**
 * Scan all `clipMasked === true` layers and return the ids of orphans —
 * layers whose `resolveClipBaseId` no longer resolves (their base was
 * deleted, moved, or the pairing was broken by a group change). The store
 * resets exactly these layers to `clipMasked: false` after removals,
 * reorders and group moves.
 */
export function collectOrphanClipResets(
  order: readonly string[],
  byId: Readonly<Record<string, Layer>>,
): string[] {
  const orphanIds: string[] = [];
  for (const id of order) {
    const layer = byId[id];
    if (layer?.clipMasked === true && resolveClipBaseId(order, byId, id) === undefined) {
      orphanIds.push(id);
    }
  }
  return orphanIds;
}

/** Normalized layer stack slice matching `Frame['layers']`. */
export interface ClipLayerCollection {
  readonly order: readonly string[];
  readonly byId: Readonly<Record<string, Layer>>;
}

/**
 * Atomic clipping-mask fallback: every clip member whose base no longer
 * resolves is reset to `clipMasked: false`. Returns the SAME object reference
 * when no orphan exists so hot callers keep referential stability.
 */
export function applyOrphanClipResets<T extends ClipLayerCollection>(layers: T): T {
  const orphanIds = collectOrphanClipResets(layers.order, layers.byId);
  if (orphanIds.length === 0) return layers;
  const nextById = { ...layers.byId };
  for (const id of orphanIds) {
    nextById[id] = { ...nextById[id], clipMasked: false };
  }
  return { ...layers, byId: nextById };
}

/** True when a layer patch touches group membership or clip state. */
export function patchTouchesClipPairing(patch: Partial<Layer>): boolean {
  return 'groupId' in patch || 'clipMasked' in patch;
}

function anchorsClippedMembers(layers: ClipLayerCollection, baseId: string): boolean {
  for (const id of layers.order) {
    const l = layers.byId[id];
    if (l?.clipMasked === true && resolveClipBaseId(layers.order, layers.byId, id) === baseId) {
      return true;
    }
  }
  return false;
}

function closestClipNeighbor(
  order: readonly string[],
  byId: Readonly<Record<string, Layer>>,
  fromIndex: number,
  step: -1 | 1,
): Layer | undefined {
  const origin = byId[order[fromIndex]];
  if (!origin) return undefined;
  for (let i = fromIndex + step; i >= 0 && i < order.length; i += step) {
    const candidate = byId[order[i]];
    if (!candidate || candidate.hostId) continue;
    if (!sameClipGroup(candidate, origin)) return undefined;
    if (!isClipEligibleLayer(candidate)) continue;
    return candidate;
  }
  return undefined;
}

/**
 * Moved-id fallback diff for programmatic full-order replacements without
 * explicit gesture `movedIds`: ids outside the longest common subsequence
 * are treated as moved/inserted.
 */
export function diffMovedOrderIds(prevOrder: readonly string[], nextOrder: readonly string[]): string[] {
  const n = prevOrder.length;
  const m = nextOrder.length;
  if (n === 0 || m === 0) return [...nextOrder];
  const lcs = new Uint32Array((n + 1) * (m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * (m + 1) + j] = prevOrder[i] === nextOrder[j]
        ? lcs[(i + 1) * (m + 1) + j + 1] + 1
        : Math.max(lcs[(i + 1) * (m + 1) + j], lcs[i * (m + 1) + j + 1]);
    }
  }
  const stationary = new Set<string>();
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (prevOrder[i] === nextOrder[j]) {
      stationary.add(prevOrder[i]);
      i++;
      j++;
    } else if (lcs[(i + 1) * (m + 1) + j] >= lcs[i * (m + 1) + j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  return nextOrder.filter(id => !stationary.has(id));
}

function settleClipAfterReorder(
  order: readonly string[],
  byId: Readonly<Record<string, Layer>>,
  movedIds: readonly string[],
  prevLayers: ClipLayerCollection,
): Readonly<Record<string, Layer>> {
  let hasClipped = false;
  for (const id of order) {
    if (byId[id]?.clipMasked === true) {
      hasClipped = true;
      break;
    }
  }
  if (!hasClipped) return byId;

  const movedSet = new Set(movedIds);
  let nextById: Record<string, Layer> = byId;
  const setClip = (id: string, clipped: boolean) => {
    const current = nextById[id];
    if (!current || (current.clipMasked === true) === clipped) return;
    if (nextById === byId) nextById = { ...byId };
    nextById[id] = { ...current, clipMasked: clipped };
  };

  for (let i = order.length - 1; i >= 0; i--) {
    const layer = byId[order[i]];
    if (!layer || layer.hostId || !isClipEligibleLayer(layer)) continue;
    if (!layer.clipMasked) {
      if (!movedSet.has(layer.id)) continue;
      if (!anchorsClippedMembers(prevLayers, layer.id)) {
        // Rule 1 — absorb a moved plain layer sitting inside a run.
        const below = closestClipNeighbor(order, byId, i, -1);
        const above = closestClipNeighbor(order, byId, i, 1);
        if (below && above?.clipMasked === true) setClip(layer.id, true);
      } else {
        // A moved base stays plain, and plain layers sandwiched between its
        // new slot and its former members are absorbed so the run travels
        // with its base.
        let j = i + 1;
        const sandwiched: string[] = [];
        while (j < order.length) {
          const candidate = byId[order[j]];
          if (!candidate) break;
          // Triplet hostId sublayers sit interleaved right after their host
          // in order; skip them like resolveClipBaseId / closestClipNeighbor.
          if (candidate.hostId) {
            j++;
            continue;
          }
          if (!isClipEligibleLayer(candidate) || !sameClipGroup(candidate, layer)) break;
          if (candidate.clipMasked === true) {
            if (resolveClipBaseId(prevLayers.order, prevLayers.byId, candidate.id) === layer.id) {
              for (const absorbed of sandwiched) setClip(absorbed, true);
            }
            break;
          }
          if (movedSet.has(candidate.id) || anchorsClippedMembers(prevLayers, candidate.id)) break;
          if (prevLayers.byId[candidate.id]?.clipMasked === true) break;
          sandwiched.push(candidate.id);
          j++;
        }
      }
    } else if (movedSet.has(layer.id) && prevLayers.byId[layer.id]?.clipMasked === true) {
      // Rule 2 — a previously-clipped member follows its chain below.
      const below = closestClipNeighbor(order, byId, i, -1);
      const keepsClip = !!below && (
        below.clipMasked === true ||
        resolveClipBaseId(prevLayers.order, prevLayers.byId, layer.id) === below.id
      );
      if (!keepsClip) setClip(layer.id, false);
    }
  }
  return nextById;
}

/**
 * Re-establish clip runs after a structural layer change (reorder, insert,
 * group move), then sweep any remaining baseless orphans in one pass.
 */
export function applyClipSettleThenSweep<T extends ClipLayerCollection>(
  layers: T,
  prevLayers: ClipLayerCollection,
  movedIds: readonly string[],
): T {
  return applyOrphanClipResets({
    ...layers,
    byId: settleClipAfterReorder(layers.order, layers.byId, movedIds, prevLayers),
  });
}

/**
 * Release members whose clip base was removed (preventing silent re-pairing
 * onto whatever sits below the deleted base), then sweep any leftover orphans.
 */
export function settleClipAfterRemove<T extends ClipLayerCollection>(
  layers: T,
  prevLayers: ClipLayerCollection,
  removedIds: ReadonlySet<string>,
): T {
  let nextById: Record<string, Layer> | null = null;
  for (const id of prevLayers.order) {
    const member = prevLayers.byId[id];
    if (member?.clipMasked !== true || removedIds.has(id)) continue;
    if (removedIds.has(resolveClipBaseId(prevLayers.order, prevLayers.byId, id) ?? '')) {
      if (!nextById) nextById = { ...layers.byId };
      nextById[id] = { ...member, clipMasked: false };
    }
  }
  const updated = nextById ? { ...layers, byId: nextById } : layers;
  return applyOrphanClipResets(updated);
}

/**
 * Post-mutation policy keeping clipping-mask pairings consistent after any
 * structural layer write (add, remove, reorder, set, or group/clip patch).
 */
export const clipMaskPolicy: LayerMutationPolicy = (event) => {
  const { prevLayers, afterLayers } = event;
  let settled: ClipLayerCollection;
  switch (event.kind) {
    case 'add':
      settled = applyClipSettleThenSweep(afterLayers, prevLayers, event.addedIds);
      break;
    case 'remove':
      settled = settleClipAfterRemove(afterLayers, prevLayers, event.removedIds);
      break;
    case 'reorder': {
      const movedIds = event.movedIds
        ? event.movedIds.filter(id => id in afterLayers.byId)
        : diffMovedOrderIds(prevLayers.order, afterLayers.order);
      settled = applyClipSettleThenSweep(afterLayers, prevLayers, movedIds);
      break;
    }
    case 'patch': {
      if (!Object.values(event.patches).some(patchTouchesClipPairing)) return null;
      const groupMoveIds = Object.keys(event.patches).filter(
        id => !!event.patches[id] && 'groupId' in event.patches[id],
      );
      settled = applyClipSettleThenSweep(afterLayers, prevLayers, groupMoveIds);
      break;
    }
  }
  if (settled.byId === afterLayers.byId) return null;
  const patches: Record<string, Partial<Layer>> = {};
  for (const id of afterLayers.order) {
    const before = afterLayers.byId[id];
    const after = settled.byId[id];
    if (before && after && (before.clipMasked === true) !== (after.clipMasked === true)) {
      patches[id] = { clipMasked: after.clipMasked };
    }
  }
  return Object.keys(patches).length > 0 ? patches : null;
};
