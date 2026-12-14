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
 * Pure domain helpers for bidirectional cut-link relationships between a
 * source layer's hole vector mask (`assocLayerId`) and its cut fragment's
 * metadata (`sourceLayerId` + `assocMaskId`).
 *
 * @module core/layer/cut-link
 */

import type { Layer } from '@opengpex/editor/core/types';
import type { LayerStackSnapshot } from './types';

export interface CutLink {
  readonly sourceLayerId: string;
  readonly assocMaskId: string;
}

/** Read a fragment's bidirectional cut-link pair when both ids are present. */
export function readCutLink(layer: Pick<Layer, 'metadata'> | undefined): CutLink | null {
  const sourceLayerId = layer?.metadata?.sourceLayerId as string | undefined;
  const assocMaskId = layer?.metadata?.assocMaskId as string | undefined;
  if (!sourceLayerId || !assocMaskId) return null;
  return { sourceLayerId, assocMaskId };
}

/** True when `layer` carries a full bidirectional cut-link pair. */
export function isCutFragment(layer: Pick<Layer, 'metadata'> | undefined): boolean {
  return readCutLink(layer) !== null;
}

/** Stamp provenance (`sourceLayerId`) and optional hole link (`assocMaskId`) onto metadata. */
export function stampCutLinkMetadata(
  metadata: Layer['metadata'],
  sourceLayerId: string,
  assocMaskId?: string,
): Record<string, unknown> {
  return {
    ...(metadata ?? {}),
    sourceLayerId,
    ...(assocMaskId ? { assocMaskId } : {}),
  };
}

/** Strip both `sourceLayerId` and `assocMaskId` from metadata. */
export function stripCutLinkMetadata(metadata: Layer['metadata']): Record<string, unknown> {
  const { sourceLayerId: _src, assocMaskId: _mask, ...rest } = (metadata ?? {}) as Record<string, unknown>;
  return rest;
}

/** Strip only `assocMaskId` from metadata (degrades a cut fragment to a copy). */
export function stripAssocMaskId(metadata: Layer['metadata']): Record<string, unknown> {
  const { assocMaskId: _mask, ...rest } = (metadata ?? {}) as Record<string, unknown>;
  return rest;
}

/**
 * Count live cut fragments referencing `sourceLayer` (bidirectional check:
 * the target layer must still exist and point back at the mask via `assocMaskId`).
 */
export function countLiveCutFragments(
  layers: LayerStackSnapshot,
  sourceLayer: Layer,
): number {
  let live = 0;
  for (const m of sourceLayer.vectorMasks ?? []) {
    const target = m.assocLayerId ? layers.byId[m.assocLayerId] : undefined;
    if (target && target.metadata?.assocMaskId === m.id) live++;
  }
  return live;
}

/** True when `layer` is a cut fragment whose source layer still exists in `layers`. */
export function canMergeBackFragment(
  layers: LayerStackSnapshot,
  layer: Layer,
): boolean {
  const link = readCutLink(layer);
  return Boolean(link && layers.byId[link.sourceLayerId]);
}

/** Collect all non-host cut fragments whose `sourceLayerId` points to `sourceId`. */
export function collectDownstreamCutFragments(
  layers: LayerStackSnapshot,
  sourceId: string,
): Layer[] {
  const result: Layer[] = [];
  for (const id of layers.order) {
    const l = layers.byId[id];
    if (!l || l.hostId) continue;
    if (readCutLink(l)?.sourceLayerId === sourceId) result.push(l);
  }
  return result;
}

/**
 * Build source-mask unlink patches for deleted cut fragments: clears
 * `assocLayerId` on each surviving source's hole mask while keeping the hole
 * geometry intact.
 */
export function buildCutLinkUnlinkPatches(
  layers: LayerStackSnapshot,
  removedIds: ReadonlySet<string>,
): Array<{ layerId: string; patch: Partial<Layer> }> {
  const maskIdsBySource = new Map<string, Set<string>>();
  for (const removeId of removedIds) {
    const layer = layers.byId[removeId];
    if (!layer || layer.hostId) continue;
    const link = readCutLink(layer);
    if (!link || removedIds.has(link.sourceLayerId)) continue;
    let set = maskIdsBySource.get(link.sourceLayerId);
    if (!set) {
      set = new Set();
      maskIdsBySource.set(link.sourceLayerId, set);
    }
    set.add(link.assocMaskId);
  }

  const patches: Array<{ layerId: string; patch: Partial<Layer> }> = [];
  for (const [sourceLayerId, maskIds] of maskIdsBySource) {
    const sourceLayer = layers.byId[sourceLayerId];
    if (!sourceLayer?.vectorMasks) continue;
    const original = sourceLayer.vectorMasks;
    const updatedMasks = original.map(m =>
      maskIds.has(m.id) ? { ...m, assocLayerId: undefined } : m,
    );
    const changed = updatedMasks.length !== original.length
      || updatedMasks.some((m, i) => m !== original[i]);
    if (changed) {
      patches.push({ layerId: sourceLayerId, patch: { vectorMasks: updatedMasks } });
    }
  }
  return patches;
}

/**
 * Build the fragment degradation patch when a hole mask is removed from its
 * source layer (clears `assocMaskId`, degrading cut → copy).
 */
export function buildMaskRemoveCutLinkPatch(
  layers: LayerStackSnapshot,
  maskId: string,
  assocLayerId: string | undefined,
): { layerId: string; patch: Partial<Layer> } | null {
  if (!assocLayerId) return null;
  const fragLayer = layers.byId[assocLayerId];
  if (!fragLayer || fragLayer.metadata?.assocMaskId !== maskId) return null;
  return {
    layerId: assocLayerId,
    patch: { metadata: stripAssocMaskId(fragLayer.metadata) },
  };
}

/**
 * Sever all cut-link relationships involving `targetId` in both directions
 * (when `targetId` is a fragment, unlink its source's hole mask; when
 * `targetId` is a source, strip provenance from all referencing fragments).
 */
export function buildSeverCutLinksPatches(
  layers: LayerStackSnapshot,
  targetId: string,
): {
  targetPatch: Partial<Layer>;
  otherPatches: Array<{ layerId: string; patch: Partial<Layer> }>;
} {
  const target = layers.byId[targetId];
  if (!target) return { targetPatch: {}, otherPatches: [] };

  const sourceLayerId = target.metadata?.sourceLayerId as string | undefined;
  const assocMaskId = target.metadata?.assocMaskId as string | undefined;

  const targetPatch: Partial<Layer> = {};
  const otherPatches: Array<{ layerId: string; patch: Partial<Layer> }> = [];

  if (sourceLayerId || assocMaskId) {
    targetPatch.metadata = stripCutLinkMetadata(target.metadata);
  }
  if (sourceLayerId && assocMaskId) {
    const source = layers.byId[sourceLayerId];
    if (source?.vectorMasks?.some(m => m.id === assocMaskId && m.assocLayerId)) {
      otherPatches.push({
        layerId: sourceLayerId,
        patch: {
          vectorMasks: source.vectorMasks.map(m =>
            m.id === assocMaskId ? { ...m, assocLayerId: undefined } : m,
          ),
        },
      });
    }
  }

  for (const id of layers.order) {
    if (id === targetId) continue;
    const fragment = layers.byId[id];
    if (!fragment || fragment.metadata?.sourceLayerId !== targetId) continue;
    otherPatches.push({
      layerId: id,
      patch: { metadata: stripCutLinkMetadata(fragment.metadata) },
    });
  }

  return { targetPatch, otherPatches };
}
