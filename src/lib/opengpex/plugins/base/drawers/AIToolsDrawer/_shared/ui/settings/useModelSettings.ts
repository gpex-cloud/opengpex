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

/**
 * useModelSettings — Unified hook for AI model settings panels.
 *
 * Shares modelRegistryStore with drawer panels (useModelManager) so cache
 * presence checks, deletions, imports, and downloads stay synchronized across
 * both surfaces without redundant IndexedDB scans.
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ModelEntry, ModelCatalog } from '../../types';
import type { ModelFile } from '../../download/model-download';
import { importModelFromZip } from '../../download/model-cache';
import { useDownloadTask } from '../../download/useDownloadTask';
import {
  buildModelCacheKey,
  checkModelCache,
  deleteCachedModel,
  exportModelZip,
  getModelCacheState,
  setModelCacheState,
  subscribeModelCacheAny,
} from '../../download/model-registry';
import { updateModelList } from '../../utils';
import { useToolConfig } from '../../useToolConfig';

// ─── Types ───────────────────────────────────────────────────────────────────

export interface UseModelSettingsOptions<TModel extends ModelEntry> {
  /** Config namespace key (e.g. 'bgremover', 'seg', 'upscale', 'inpaintEraser'). */
  configKey: string;
  /** Human-readable tool category name for export filename (e.g. "BG Remover", "Upscaler"). Spaces → hyphens. */
  toolDisplayName?: string;
  /** Default config for this tool (used when config key doesn't exist yet). */
  defaultConfig: ModelCatalog;
  /** Built-in models defined in code (used for sync). */
  builtins: TModel[];
  /** Factory to create a new blank custom model entry. */
  defaultNewModel: () => TModel;
  /** Function to get download file manifest for a model. */
  getFiles: (model: TModel) => ModelFile[];
}

export interface UseModelSettingsReturn<TModel extends ModelEntry> {
  /** Synced model list (builtins refreshed + user customs preserved). */
  models: TModel[];
  /** Update a model entry (partial patch). */
  updateModel: (id: string, patch: Partial<TModel>) => void;
  /** Add a new custom model. */
  addModel: () => void;
  /** Remove a model by id. */
  removeModel: (id: string) => void;
  /** Cache status per modelId. */
  cacheStatus: Record<string, boolean>;
  /** Busy (loading) state per modelId. */
  busyModels: Record<string, boolean>;
  /** Whether any download is in progress. */
  isDownloading: boolean;
  /** Active download task (or null). */
  task: ReturnType<typeof useDownloadTask>['task'];
  /** Start downloading a model. */
  handleDownload: (modelId: string) => void;
  /** Cancel the active download. */
  handleCancelDownload: () => void;
  /** Delete cached model files. */
  handleDeleteCache: (modelId: string) => Promise<void>;
  /** Export a cached model as zip file download. */
  handleExport: (modelId: string) => Promise<void>;
  /** Import a model from a local zip file. */
  handleImport: (modelId: string, file: File) => Promise<void>;
}

// ─── Hook ────────────────────────────────────────────────────────────────────

export function useModelSettings<TModel extends ModelEntry>(
  options: UseModelSettingsOptions<TModel>,
): UseModelSettingsReturn<TModel> {
  const { configKey, toolDisplayName, defaultConfig, builtins, defaultNewModel, getFiles } = options;

  // ─── Config (namespaced access via useToolConfig) ───────────────────────
  const [config, setConfig] = useToolConfig<ModelCatalog>(configKey, defaultConfig);

  const models = useMemo(
    () => updateModelList((config?.models ?? []) as TModel[], builtins),
    [config?.models, builtins],
  );

  const getFilesRef = useRef(getFiles);
  useEffect(() => { getFilesRef.current = getFiles; });

  // ─── CRUD Callbacks ─────────────────────────────────────────────────────
  const updateModel = useCallback((id: string, patch: Partial<TModel>) => {
    const nextModels = models.map(m => m.id === id ? { ...m, ...patch } : m);
    setConfig({ models: nextModels });
  }, [models, setConfig]);

  const addModel = useCallback(() => {
    setConfig({ models: [...models, defaultNewModel()] });
  }, [models, defaultNewModel, setConfig]);

  const removeModel = useCallback((id: string) => {
    const nextModels = models.filter(m => m.id !== id);
    let nextActiveId = config?.activeModelId;
    if (nextActiveId === id && nextModels.length > 0) nextActiveId = nextModels[0].id;
    setConfig({ models: nextModels, activeModelId: nextActiveId });
  }, [config?.activeModelId, models, setConfig]);

  // ─── Shared Cache & Download State ──────────────────────────────────────
  const [busyModels, setBusyModels] = useState<Record<string, boolean>>({});
  const { task, isDownloading, start: startDownload, cancel: cancelDownload } = useDownloadTask();

  // Derive cache status snapshot directly from modelRegistryStore.
  const storeSnapshot = useSyncExternalStore(
    subscribeModelCacheAny,
    () =>
      models
        .map((m) => {
          const key = buildModelCacheKey(m.modelId, getFilesRef.current(m));
          return `${m.modelId}:${getModelCacheState(key)}`;
        })
        .join('|'),
    () => '',
  );

  const cacheStatus = useMemo(() => {
    const result: Record<string, boolean> = {};
    if (!storeSnapshot) return result;
    for (const entry of storeSnapshot.split('|')) {
      const idx = entry.lastIndexOf(':');
      if (idx <= 0) continue;
      const modelId = entry.slice(0, idx);
      const state = entry.slice(idx + 1);
      result[modelId] = state === 'cached';
    }
    return result;
  }, [storeSnapshot]);

  // Run deduplicated background checks for all listed models.
  useEffect(() => {
    for (const model of models) {
      if (model.modelId) {
        void checkModelCache(model.modelId, getFilesRef.current(model));
      }
    }
  }, [models]);

  // When an active download clears (finished/cancelled/errored), refresh cache
  // state through the shared store and clear per-model busy indicators.
  const prevHadTaskRef = useRef(false);
  useEffect(() => {
    const hasTask = task !== null;
    if (prevHadTaskRef.current && !hasTask) {
      for (const model of models) {
        if (model.modelId) {
          void checkModelCache(model.modelId, getFilesRef.current(model));
        }
      }
      setBusyModels({});
    }
    prevHadTaskRef.current = hasTask;
  }, [task, models]);

  const handleDownload = useCallback((modelId: string) => {
    const model = models.find(m => m.modelId === modelId);
    if (!model) return;
    setBusyModels(prev => ({ ...prev, [modelId]: true }));
    startDownload(modelId, getFilesRef.current(model));
  }, [startDownload, models]);

  const handleCancelDownload = useCallback(() => {
    cancelDownload();
    setBusyModels({});
  }, [cancelDownload]);

  const handleDeleteCache = useCallback(async (modelId: string) => {
    const model = models.find(m => m.modelId === modelId);
    setBusyModels(prev => ({ ...prev, [modelId]: true }));
    try {
      await deleteCachedModel(modelId, model ? getFilesRef.current(model) : undefined);
    } finally {
      setBusyModels(prev => ({ ...prev, [modelId]: false }));
    }
  }, [models]);

  // ─── Export / Import ────────────────────────────────────────────────────
  const handleExport = useCallback(async (modelId: string) => {
    const model = models.find(m => m.modelId === modelId);
    if (!model) return;
    try {
      await exportModelZip(
        modelId,
        model.name,
        getFilesRef.current(model),
        toolDisplayName ?? configKey,
      );
    } catch {
      // Silently fail — HUD is only available in ModelPanel context
    }
  }, [models, configKey, toolDisplayName]);

  const handleImport = useCallback(async (modelId: string, file: File) => {
    const model = models.find(m => m.modelId === modelId);
    if (!model) return;
    setBusyModels(prev => ({ ...prev, [modelId]: true }));
    try {
      const files = getFilesRef.current(model);
      const result = await importModelFromZip(modelId, files, file);
      if (result.success) {
        setModelCacheState(buildModelCacheKey(modelId, files), 'cached');
      }
    } catch {
      // Silently fail
    } finally {
      setBusyModels(prev => ({ ...prev, [modelId]: false }));
    }
  }, [models]);

  return {
    models,
    updateModel,
    addModel,
    removeModel,
    cacheStatus,
    busyModels,
    isDownloading,
    task,
    handleDownload,
    handleCancelDownload,
    handleDeleteCache,
    handleExport,
    handleImport,
  };
}
