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

import type {
  EditorCommand,
  EditorContextValue,
  FilterCategory,
  FilterMask,
  LayerFilterParams,
} from '@opengpex/editor/core/types';
import * as P from '@opengpex/editor/core/advanced/protocols';
import {
  appendFilterInstance,
  clearFilterInstances,
  ensureFilterCategoryInstance,
  findFilterInstance,
  pruneIdentityFilterInstances,
  removeFilterInstance,
  setFilterInstanceEnabled,
  updateFilterMask,
  updateFilterParams,
} from '@opengpex/editor/core/layer/filters';
import { selectionShapeToLayerLocal } from '@opengpex/editor/core/helpers/selection';

/**
 * Non-destructive pixel filter chain commands (`Layer.filters`).
 *
 * All six commands are undoable and resolve the owning frame and target host
 * layer (`hostId ?? id`) via `ctx.layers.factory.findHostOfLayer(layerId)`:
 * - `add`: atomically appends a brand-new instance born WITHOUT a mask — the
 *   B2 whole-image semantics (`mask === undefined` acts on the entire layer);
 *   parameters ride the payload or the category defaults.
 * - `setMask`: replaces a filter instance's spatial mask, or materializes a
 *   new instance + mask atomically in one undo step on a cold stroke.
 * - `updateParams`: updates parameters on an existing filter instance, then
 *   runs the identity sweep (the basic panel's 2026-12-06 ruling): an ENABLED
 *   instance whose parameters became fully identical is pruned in the SAME
 *   write (one undo step), while DISABLED instances are kept unconditionally.
 * - `toggle`: flips or explicitly sets `enabled` on an existing instance.
 * - `remove`: deletes an existing filter instance (clearing `filters` to
 *   `undefined` when the last entry is removed).
 * - `removeAll`: deletes the layer's whole filter chain in one undo step
 *   (no-op without a history entry when the chain is already empty).
 */
export const LayerFilterCommands = {
  add: {
    id: P.ADV_LAYER_FILTER_ADD,
    name: 'Add Filter Instance',
    undoable: true,
    execute: (
      ctx: EditorContextValue,
      payload: {
        layerId: string;
        category: FilterCategory;
        params?: Partial<LayerFilterParams>;
        enabled?: boolean;
      },
    ): void => {
      if (!payload?.layerId || !payload.category) return;
      const target = ctx.layers.factory.findHostOfLayer(payload.layerId);
      if (!target) return;

      // Maskless whole-image birth: no identity interception here ON PURPOSE —
      // the panel only births on the gesture that leaves the identity point,
      // and a command-level identity birth is harmless (the instance renders
      // nothing) because the `updateParams` sweep prunes it on the next write.
      // Whole-image birth WITH selection confinement: an active selection
      // freezes into the instance's `shape` snapshot (layer-local rings), so
      // the filter composes through the selection's baked coverage weight
      // for the instance's lifetime instead of acting on the whole layer.
      const selectionShape = selectionShapeToLayerLocal(target.frame, target.layer);
      const patch = appendFilterInstance(target.layer, payload.category, {
        params: payload.params,
        enabled: payload.enabled,
        ...(selectionShape ? { shape: selectionShape } : {}),
      });
      ctx.actions.updateLayer(target.frame.id, target.layer.id, patch);
    },
  } as EditorCommand<{
    layerId: string;
    category: FilterCategory;
    params?: Partial<LayerFilterParams>;
    enabled?: boolean;
  }, void>,

  setMask: {
    id: P.ADV_LAYER_FILTER_SET_MASK,
    name: 'Set Filter Mask',
    undoable: true,
    execute: (
      ctx: EditorContextValue,
      payload: {
        layerId: string;
        instanceId?: string;
        mask: FilterMask;
        category?: FilterCategory;
        params?: Partial<LayerFilterParams>;
        enabled?: boolean;
      },
    ): void => {
      if (!payload?.layerId || !payload.mask) return;
      const target = ctx.layers.factory.findHostOfLayer(payload.layerId);
      if (!target) return;

      const { frame, layer } = target;
      if (payload.instanceId) {
        const fallbackMeta = payload.category
          ? {
              category: payload.category,
              params: payload.params,
              enabled: payload.enabled,
            }
          : undefined;
        const patch = updateFilterMask(layer, payload.instanceId, payload.mask, fallbackMeta);
        if (patch) ctx.actions.updateLayer(frame.id, layer.id, patch);
        return;
      }

      if (!payload.category) return;
      const ensured = ensureFilterCategoryInstance(layer, payload.category, {
        mode: 'add',
        params: payload.params,
      });
      const chainWithEnabled =
        ensured.created && payload.enabled === false
          ? ensured.filters.map((item) =>
              item.id === ensured.instance.id ? { ...item, enabled: false } : item,
            )
          : ensured.filters;
      const patch = updateFilterMask(
        { filters: chainWithEnabled },
        ensured.instance.id,
        payload.mask,
      );
      if (patch) ctx.actions.updateLayer(frame.id, layer.id, patch);
    },
  } as EditorCommand<{
    layerId: string;
    instanceId?: string;
    mask: FilterMask;
    category?: FilterCategory;
    params?: Partial<LayerFilterParams>;
    enabled?: boolean;
  }, void>,

  updateParams: {
    id: P.ADV_LAYER_FILTER_UPDATE_PARAMS,
    name: 'Update Filter Parameters',
    undoable: true,
    execute: (
      ctx: EditorContextValue,
      payload: { layerId: string; instanceId: string; params: Partial<LayerFilterParams> },
    ): void => {
      if (!payload?.layerId || !payload.instanceId || !payload.params) return;
      const target = ctx.layers.factory.findHostOfLayer(payload.layerId);
      if (!target) return;

      const patch = updateFilterParams(target.layer, payload.instanceId, payload.params);
      if (!patch) return;
      // Identity sweep (the basic panel's 2026-12-06 ruling): an ENABLED
      // instance whose parameters became fully identical prunes in the SAME
      // write — "dial back to zero unlinks the chain" — while DISABLED
      // instances survive unconditionally. Riding the same `updateLayer`
      // call keeps the param edit and the prune in ONE undo step.
      ctx.actions.updateLayer(target.frame.id, target.layer.id, {
        filters: pruneIdentityFilterInstances(patch.filters ?? []),
      });
    },
  } as EditorCommand<{ layerId: string; instanceId: string; params: Partial<LayerFilterParams> }, void>,

  toggle: {
    id: P.ADV_LAYER_FILTER_TOGGLE,
    name: 'Toggle Filter Instance',
    undoable: true,
    execute: (
      ctx: EditorContextValue,
      payload: { layerId: string; instanceId: string; enabled?: boolean },
    ): void => {
      if (!payload?.layerId || !payload.instanceId) return;
      const target = ctx.layers.factory.findHostOfLayer(payload.layerId);
      if (!target) return;

      const existing = findFilterInstance(target.layer, payload.instanceId);
      if (!existing) return;

      const nextEnabled = payload.enabled ?? !existing.enabled;
      const patch = setFilterInstanceEnabled(target.layer, payload.instanceId, nextEnabled);
      if (patch) ctx.actions.updateLayer(target.frame.id, target.layer.id, patch);
    },
  } as EditorCommand<{ layerId: string; instanceId: string; enabled?: boolean }, void>,

  remove: {
    id: P.ADV_LAYER_FILTER_REMOVE,
    name: 'Remove Filter Instance',
    undoable: true,
    execute: (
      ctx: EditorContextValue,
      payload: { layerId: string; instanceId: string },
    ): void => {
      if (!payload?.layerId || !payload.instanceId) return;
      const target = ctx.layers.factory.findHostOfLayer(payload.layerId);
      if (!target) return;

      const patch = removeFilterInstance(target.layer, payload.instanceId);
      if (patch) ctx.actions.updateLayer(target.frame.id, target.layer.id, patch);
    },
  } as EditorCommand<{ layerId: string; instanceId: string }, void>,

  removeAll: {
    id: P.ADV_LAYER_FILTER_REMOVE_ALL,
    name: 'Remove All Filter Instances',
    undoable: true,
    execute: (
      ctx: EditorContextValue,
      payload: { layerId: string },
    ): void => {
      if (!payload?.layerId) return;
      const target = ctx.layers.factory.findHostOfLayer(payload.layerId);
      if (!target) return;

      const patch = clearFilterInstances(target.layer);
      if (patch) ctx.actions.updateLayer(target.frame.id, target.layer.id, patch);
    },
  } as EditorCommand<{ layerId: string }, void>,
};
