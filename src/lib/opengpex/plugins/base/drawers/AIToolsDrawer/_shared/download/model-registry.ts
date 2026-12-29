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
 * modelRegistryStore — Module-level single source of truth for AI model cache
 * presence checks, shared between drawer panels (useModelManager) and settings
 * panels (useModelSettings).
 *
 * Keeps resolved IndexedDB state outside React component lifetimes so:
 * - Remounting a drawer tab renders the true state synchronously on frame 1
 *   (no 'checking' regression or post-mount height jump).
 * - Concurrent mounts deduplicate into a single IndexedDB check.
 * - Downloads, imports, and deletions update both drawers and settings in sync.
 * - Per-key subscriptions avoid re-rendering unrelated model cards.
 */

import type { ModelFile } from './model-download';
import {
  areFilesCached,
  deleteModelCache,
  exportModelAsZip,
  isModelCached,
} from './model-cache';

export type CacheState = 'checking' | 'cached' | 'not-cached';
export type ResolvedCacheState = Exclude<CacheState, 'checking'>;

type Listener = () => void;

const cacheStateMap = new Map<string, ResolvedCacheState>();
const inFlightChecks = new Map<string, Promise<ResolvedCacheState>>();
const keyListeners = new Map<string, Set<Listener>>();
const globalListeners = new Set<Listener>();

/** Canonical key combining modelId and its ordered file manifest. */
export function buildModelCacheKey(modelId: string | undefined, files: ModelFile[]): string {
  if (!modelId) return '';
  const filesKey = files.map((f) => f.filename).join('|');
  return `${modelId}::${filesKey}`;
}

function notifyKey(key: string): void {
  const subs = keyListeners.get(key);
  if (subs) {
    subs.forEach((fn) => fn());
  }
  globalListeners.forEach((fn) => fn());
}

/** Synchronous snapshot for useSyncExternalStore and initial renders. */
export function getModelCacheState(key: string): CacheState {
  if (!key) return 'not-cached';
  return cacheStateMap.get(key) ?? 'checking';
}

/** Commit a resolved cache state for a specific manifest key. */
export function setModelCacheState(key: string, next: ResolvedCacheState): void {
  if (!key) return;
  if (cacheStateMap.get(key) === next) return;
  cacheStateMap.set(key, next);
  notifyKey(key);
}

/** Update every tracked manifest entry belonging to a modelId. */
export function setModelCacheStateById(modelId: string, next: ResolvedCacheState): void {
  if (!modelId) return;
  const prefix = `${modelId}::`;
  let touched = false;
  for (const key of cacheStateMap.keys()) {
    if (key.startsWith(prefix) && cacheStateMap.get(key) !== next) {
      cacheStateMap.set(key, next);
      notifyKey(key);
      touched = true;
    }
  }
  if (!touched) {
    const bareKey = `${modelId}::`;
    if (cacheStateMap.get(bareKey) !== next) {
      cacheStateMap.set(bareKey, next);
      notifyKey(bareKey);
    }
  }
}

/** Subscribe to updates for a single model manifest key. */
export function subscribeModelCache(key: string, listener: Listener): () => void {
  if (!key) return () => {};
  let subs = keyListeners.get(key);
  if (!subs) {
    subs = new Set();
    keyListeners.set(key, subs);
  }
  subs.add(listener);
  return () => {
    subs?.delete(listener);
    if (subs && subs.size === 0) {
      keyListeners.delete(key);
    }
  };
}

/** Subscribe to updates across any model key (used by list views like settings). */
export function subscribeModelCacheAny(listener: Listener): () => void {
  globalListeners.add(listener);
  return () => {
    globalListeners.delete(listener);
  };
}

/**
 * Deduplicated IndexedDB presence check. Updates the store only when the
 * resolved state actually changes so warm caches never trigger extra renders.
 */
export function checkModelCache(
  modelId: string,
  files: ModelFile[],
): Promise<ResolvedCacheState> {
  if (!modelId) return Promise.resolve('not-cached');
  const key = buildModelCacheKey(modelId, files);
  const existing = inFlightChecks.get(key);
  if (existing) return existing;

  const task = (async (): Promise<ResolvedCacheState> => {
    const cached =
      files.length > 0
        ? await areFilesCached(modelId, files.map((f) => f.filename))
        : await isModelCached(modelId);
    const next: ResolvedCacheState = cached ? 'cached' : 'not-cached';
    setModelCacheState(key, next);
    return next;
  })().finally(() => {
    inFlightChecks.delete(key);
  });

  inFlightChecks.set(key, task);
  return task;
}

/** Delete cached model files and immediately update all subscribers. */
export async function deleteCachedModel(
  modelId: string,
  files?: ModelFile[],
): Promise<boolean> {
  if (!modelId) return false;
  const filenames = files && files.length > 0 ? files.map((f) => f.filename) : undefined;
  const deleted = await deleteModelCache(modelId, filenames);
  if (deleted) {
    if (files && files.length > 0) {
      setModelCacheState(buildModelCacheKey(modelId, files), 'not-cached');
    } else {
      setModelCacheStateById(modelId, 'not-cached');
    }
  } else {
    const stillCached = await isModelCached(modelId);
    if (!stillCached) {
      setModelCacheStateById(modelId, 'not-cached');
    }
  }
  return deleted;
}

/**
 * Shared browser zip export helper for both drawer and settings panels.
 * Returns false if the model is not fully cached and cannot be exported.
 */
export async function exportModelZip(
  modelId: string,
  modelName: string,
  files: ModelFile[],
  categorySlug?: string,
): Promise<boolean> {
  const blob = await exportModelAsZip(modelId, modelName, files);
  if (!blob) return false;
  const safeName = modelName.replace(/[^a-zA-Z0-9._-]/g, '-');
  const suffix = categorySlug ? `.${categorySlug.replace(/\s+/g, '-')}` : '';
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${safeName}${suffix}.gpex.zip`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  return true;
}
