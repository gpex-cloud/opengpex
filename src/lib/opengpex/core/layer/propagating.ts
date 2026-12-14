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

import type { EditorActions, Layer } from '@opengpex/editor/core/types';
import { clipMaskPolicy } from './cmask';
import type { LayerMutationEvent, LayerMutationPolicy, LayerStackSnapshot } from './types';

/**
 * Ordered list of post-mutation propagation policies evaluated after each
 * structural layer write (add, remove, reorder, set, or patch). Add new
 * cross-layer invariant policies here rather than hardcoding them into
 * individual factory methods.
 */
const postMutationPolicies: readonly LayerMutationPolicy[] = [clipMaskPolicy];

/**
 * Creates kind-specific post-mutation policy propagators bound to
 * `actions.batchUpdateLayers` so follow-up cross-layer invariant patches
 * commit in the same undo step as the primary mutation.
 */
export function createPropagatingPolicies(
  actions: Pick<EditorActions, 'batchUpdateLayers'>,
) {
  /**
   * Evaluates all registered `postMutationPolicies` against a completed
   * `LayerMutationEvent`, merging any follow-up patches into one
   * `batchUpdateLayers` call.
   */
  const runPolicies = (frameId: string, event: LayerMutationEvent) => {
    const merged: Record<string, Partial<Layer>> = {};
    for (const policy of postMutationPolicies) {
      const delta = policy(event);
      if (!delta) continue;
      for (const [id, patch] of Object.entries(delta)) {
        merged[id] = merged[id] ? { ...merged[id], ...patch } : patch;
      }
    }
    if (Object.keys(merged).length > 0) {
      actions.batchUpdateLayers(frameId, merged);
    }
  };

  /** Projects `afterLayers` for an `add` mutation and runs post-mutation policies. */
  const propagatingAddPolicies = (
    frameId: string,
    prevLayers: LayerStackSnapshot,
    addedLayers: Layer[],
    index?: number,
  ) => {
    const nextOrder = [...prevLayers.order];
    const nextById = { ...prevLayers.byId };
    const addedIds = addedLayers.map(l => {
      nextById[l.id] = l;
      return l.id;
    });
    if (typeof index === 'number') nextOrder.splice(index, 0, ...addedIds);
    else nextOrder.push(...addedIds);
    runPolicies(frameId, {
      kind: 'add',
      addedIds,
      prevLayers,
      afterLayers: { order: nextOrder, byId: nextById },
    });
  };

  /** Projects `afterLayers` for a `remove` mutation and runs post-mutation policies. */
  const propagatingRemovePolicies = (
    frameId: string,
    prevLayers: LayerStackSnapshot,
    removedIds: ReadonlySet<string>,
  ) => {
    const nextOrder = prevLayers.order.filter(id => !removedIds.has(id));
    const nextById = { ...prevLayers.byId };
    for (const id of removedIds) delete nextById[id];
    runPolicies(frameId, {
      kind: 'remove',
      removedIds,
      prevLayers,
      afterLayers: { order: nextOrder, byId: nextById },
    });
  };

  /** Runs post-mutation policies for a `reorder` mutation. */
  const propagatingReorderPolicies = (
    frameId: string,
    prevLayers: LayerStackSnapshot,
    afterLayers: LayerStackSnapshot,
    movedIds?: string[],
  ) => {
    runPolicies(frameId, {
      kind: 'reorder',
      movedIds,
      prevLayers,
      afterLayers,
    });
  };

  /**
   * Projects `afterLayers` synchronously from `prevLayers` + `patches` (needed
   * because React `useReducer` dispatch is async) and runs post-mutation policies.
   */
  const propagatingPatchPolicies = (
    frameId: string,
    prevLayers: LayerStackSnapshot,
    patches: Record<string, Partial<Layer>>,
  ) => {
    const nextById = { ...prevLayers.byId };
    for (const [id, patch] of Object.entries(patches)) {
      if (nextById[id]) nextById[id] = { ...nextById[id], ...patch };
    }
    runPolicies(frameId, {
      kind: 'patch',
      prevLayers,
      afterLayers: { order: prevLayers.order, byId: nextById },
      patches,
    });
  };

  return {
    propagatingAddPolicies,
    propagatingRemovePolicies,
    propagatingReorderPolicies,
    propagatingPatchPolicies,
  };
}
