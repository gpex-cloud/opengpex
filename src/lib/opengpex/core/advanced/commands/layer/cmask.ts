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

import { EditorContextValue, EditorCommand, Layer } from '@opengpex/editor/core/types';
import { LayerFactory } from '@opengpex/editor/core/layer';
import * as P from '@opengpex/editor/core/advanced/protocols';

/**
 * LayerClippingMaskCommands: Core clipping-mask command set.
 * Contains: toggling clipping mask on target layer(s) and releasing an entire
 * contiguous clipping group in one undoable batch.
 */
export const LayerClippingMaskCommands = {
  toggleClipMask: {
    id: P.ADV_LAYER_CLIP_MASK_TOGGLE,
    name: 'Toggle Clipping Mask',
    undoable: true,
    // Cmd+Opt+G: Cmd+G alone is Create Group — the extra Alt channel
    // separates the two group-adjacent operations on the same key.
    shortcuts: [{ key: 'g', meta: true, alt: true }],
    execute: (ctx: EditorContextValue, payload?: { frameId?: string; layerIds?: string[] }): void => {
      const frame = payload?.frameId ? ctx.state.frames.byId[payload.frameId] : ctx.activeFrame;
      if (!frame) return;

      const requestedIds = payload?.layerIds ?? (ctx.activeLayer ? [ctx.activeLayer.id] : []);
      const targets = requestedIds
        .map((id) => frame.layers.byId[id])
        .filter((l): l is Layer => !!l && LayerFactory.isClipEligible(l));
      if (targets.length === 0) return;

      const { order, byId } = frame.layers;
      const nextClipped = targets[0].clipMasked !== true;

      if (nextClipped) {
        const allPairable = targets.every(
          (l) => LayerFactory.resolveClipBaseId(order, byId, l.id) !== undefined,
        );
        if (!allPairable) {
          ctx.actions.notifyHUD('No base layer below to clip to', 'info');
          return;
        }
      }

      const patches: Record<string, Partial<Layer>> = {};
      for (const target of targets) {
        patches[target.id] = { clipMasked: nextClipped };
      }
      if (ctx.layers?.factory?.patchLayers) {
        ctx.layers.factory.patchLayers(frame.id, patches);
      } else {
        ctx.actions.batchUpdateLayers(frame.id, patches);
      }
    },
  } as EditorCommand<{ frameId?: string; layerIds?: string[] } | undefined, void>,

  releaseClipGroup: {
    id: P.ADV_LAYER_CLIP_MASK_RELEASE_GROUP,
    name: 'Release Clipping Group',
    undoable: true,
    execute: (ctx: EditorContextValue, payload?: { frameId?: string; layerId?: string }): void => {
      const frameId = payload?.frameId || ctx.activeFrame?.id;
      const anchorId = payload?.layerId || ctx.activeLayer?.id;
      if (!frameId || !anchorId) return;

      const frame = ctx.state.frames.byId[frameId];
      if (!frame) return;

      const memberIds = LayerFactory.collectClipGroupReleaseIds(
        frame.layers.order,
        frame.layers.byId,
        anchorId,
      );
      if (memberIds.length === 0) return;

      const patches: Record<string, Partial<Layer>> = {};
      for (const id of memberIds) {
        patches[id] = { clipMasked: false };
      }
      if (ctx.layers?.factory?.patchLayers) {
        ctx.layers.factory.patchLayers(frame.id, patches);
      } else {
        ctx.actions.batchUpdateLayers(frame.id, patches);
      }
    },
  } as EditorCommand<{ frameId?: string; layerId?: string } | undefined, void>,
};
