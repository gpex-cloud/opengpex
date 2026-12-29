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
 * useModelManager — Thin React hook subscribing to modelRegistryStore and the
 * global download singleton for a single AI model.
 *
 * All cache presence state lives in modelRegistryStore so remounting a drawer
 * renders the true state synchronously on frame 1 and stays synchronized with
 * the Settings panel.
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { INITIAL_DOWNLOAD_PROGRESS } from './model-download';
import type { ModelFile, DownloadProgress } from './model-download';
import { importModelFromZip } from './model-cache';
import { useDownloadTask } from './useDownloadTask';
import {
  buildModelCacheKey,
  checkModelCache,
  deleteCachedModel,
  exportModelZip,
  getModelCacheState,
  setModelCacheState,
  subscribeModelCache,
  type CacheState,
} from './model-registry';

export type { CacheState };

/** Progress snapshot for zip import operation. */
export interface ImportProgress {
  current: number;
  total: number;
  currentFile: string;
}

/** Minimal store interface for auto-deriving download lifecycle callbacks. */
export interface MinimalTaskStore {
  setState(patch: { task?: null; error?: string | null }): void;
  reset(): void;
}

/** Minimal actions interface for HUD toast messages. */
export interface MinimalHudActions {
  setInteraction(patch: { hud?: { message: string; type: 'error' | 'info' | 'success' } }): void;
}

export interface ModelManagerOptions {
  /** Model identifier (e.g. HuggingFace repo ID). */
  modelId: string | undefined;
  /** Human-readable model name (used in HUD messages). */
  modelName: string | undefined;
  /** Tool category identifier (e.g. 'bgremover', 'upscaler') — used in export filename. */
  toolId?: string;
  /** Files required for this model (passed to startDownload and cache check). */
  files: ModelFile[];
  /** Editor actions (for HUD toast messages). */
  actions: MinimalHudActions;
  /**
   * Optional tool store — when provided, onDone/onCancelled/onError are
   * auto-derived (`setState({ task: null })`, `reset()`, `setState({ task: null, error })`).
   * Explicit callbacks override the store-derived ones.
   */
  store?: MinimalTaskStore;
  /** Called when download completes (stage -> 'done'). Overrides store. */
  onDone?: () => void;
  /** Called when download is cancelled (stage -> 'cancelled'). Overrides store. */
  onCancelled?: () => void;
  /** Called when download fails (stage -> 'error'). Overrides store. */
  onError?: (errorMessage: string) => void;
}

export interface ModelManagerReturn {
  /** Deterministic cache state from modelRegistryStore. */
  cacheState: CacheState;
  /** Convenience: cacheState === 'cached'. */
  isCached: boolean;
  /** Convenience: cacheState === 'checking'. */
  checkingCache: boolean;
  /** True when THIS model is actively downloading. */
  isDownloading: boolean;
  /** Current download progress (INITIAL_DOWNLOAD_PROGRESS when idle). */
  downloadState: DownloadProgress;
  /** Start downloading this model. */
  startDownload: () => void;
  /** Cancel the active download. */
  cancelDownload: () => void;
  /** Delete cached files for this model. */
  deleteCache: () => Promise<void>;
  /** Export cached model files as a downloadable zip. */
  exportModel: () => Promise<void>;
  /** Import model files from a local zip file. */
  importModel: (file: File) => Promise<void>;
  /** True while importing a local zip file. */
  isImporting: boolean;
  /** Current import progress (null when idle). */
  importProgress: ImportProgress | null;
}

// ─── Hook ────────────────────────────────────────────────────────────────────

export function useModelManager(options: ModelManagerOptions): ModelManagerReturn {
  const { modelId, modelName, toolId, files, actions, store } = options;

  // Derive callbacks: explicit callbacks take priority over store-derived ones.
  const onDoneRef = useRef(options.onDone ?? (store ? () => store.setState({ task: null }) : undefined));
  const onCancelledRef = useRef(options.onCancelled ?? (store ? () => store.reset() : undefined));
  const onErrorRef = useRef(options.onError ?? (store ? (msg: string) => store.setState({ task: null, error: msg }) : undefined));
  useEffect(() => {
    onDoneRef.current = options.onDone ?? (store ? () => store.setState({ task: null }) : undefined);
    onCancelledRef.current = options.onCancelled ?? (store ? () => store.reset() : undefined);
    onErrorRef.current = options.onError ?? (store ? (msg: string) => store.setState({ task: null, error: msg }) : undefined);
  });

  // ─── Download (singleton) ─────────────────────────────────────────────────
  const { task, isDownloading: singletonBusy, start, cancel, clear } = useDownloadTask();

  const isThisModel = task?.modelId === modelId;
  const isDownloading = isThisModel && singletonBusy;
  const downloadState: DownloadProgress = isThisModel && task
    ? task.progress
    : INITIAL_DOWNLOAD_PROGRESS;

  // ─── Cache status (per-key subscription to modelRegistryStore) ────────────
  const cacheKey = buildModelCacheKey(modelId, files);
  const subscribe = useCallback(
    (onStoreChange: () => void) => subscribeModelCache(cacheKey, onStoreChange),
    [cacheKey],
  );
  const getSnapshot = useCallback(
    () => getModelCacheState(cacheKey),
    [cacheKey],
  );
  const cacheState = useSyncExternalStore(subscribe, getSnapshot, () => 'checking' as CacheState);

  // Trigger a deduplicated background IndexedDB check on mount / manifest change.
  // Subscribers only re-render if the resolved value actually changed.
  const filesRef = useRef(files);
  useEffect(() => { filesRef.current = files; });

  useEffect(() => {
    if (!modelId) return;
    void checkModelCache(modelId, filesRef.current);
  }, [modelId, cacheKey]);

  // ─── Lifecycle callbacks on download stage transitions ────────────────────
  const prevStageRef = useRef<string>('idle');
  useEffect(() => {
    if (!isThisModel || !task) return;

    const stage = task.progress.stage;
    const prev = prevStageRef.current;
    prevStageRef.current = stage;
    if (prev === stage) return;

    if (stage === 'done') {
      setModelCacheState(cacheKey, 'cached');
      actions.setInteraction({ hud: { message: `Model downloaded: ${modelName ?? 'unknown'}`, type: 'success' } });
      onDoneRef.current?.();
      clear();
    } else if (stage === 'cancelled') {
      actions.setInteraction({ hud: { message: 'Download cancelled', type: 'info' } });
      onCancelledRef.current?.();
      clear();
    } else if (stage === 'error') {
      const msg = task.progress.error ?? 'Download failed';
      onErrorRef.current?.(msg);
      clear();
    }
  }, [task, isThisModel, actions, modelName, cacheKey, clear]);

  // ─── Actions ──────────────────────────────────────────────────────────────
  const startDownload = useCallback(() => {
    if (!modelId) return;
    start(modelId, filesRef.current);
  }, [modelId, start]);

  const cancelDownload = useCallback(() => {
    cancel();
  }, [cancel]);

  const deleteCache = useCallback(async () => {
    if (!modelId) return;
    try {
      const deleted = await deleteCachedModel(modelId, filesRef.current);
      if (deleted) {
        actions.setInteraction({ hud: { message: `Model cache cleared: ${modelName}`, type: 'success' } });
      } else {
        actions.setInteraction({ hud: { message: 'No cached files found for this model', type: 'info' } });
      }
    } catch {
      actions.setInteraction({ hud: { message: 'Failed to clear model cache', type: 'error' } });
    }
  }, [modelId, modelName, actions]);

  // ─── Export / Import ──────────────────────────────────────────────────────
  const [isImporting, setIsImporting] = useState(false);
  const [importProgress, setImportProgress] = useState<ImportProgress | null>(null);

  const exportModel = useCallback(async () => {
    if (!modelId || !modelName) return;
    try {
      const ok = await exportModelZip(modelId, modelName, filesRef.current, toolId);
      if (!ok) {
        actions.setInteraction({ hud: { message: 'Model not fully cached — cannot export', type: 'error' } });
        return;
      }
      actions.setInteraction({ hud: { message: `Model exported: ${modelName}`, type: 'success' } });
    } catch {
      actions.setInteraction({ hud: { message: 'Failed to export model', type: 'error' } });
    }
  }, [modelId, modelName, toolId, actions]);

  const importModel = useCallback(async (file: File) => {
    if (!modelId) return;
    setIsImporting(true);
    setImportProgress({ current: 0, total: filesRef.current.length, currentFile: '' });
    try {
      const result = await importModelFromZip(
        modelId,
        filesRef.current,
        file,
        (current, total, currentFile) => {
          setImportProgress({ current, total, currentFile });
        },
      );
      if (result.success) {
        setModelCacheState(cacheKey, 'cached');
        actions.setInteraction({ hud: { message: `Model imported: ${modelName ?? 'unknown'}`, type: 'success' } });
      } else {
        actions.setInteraction({ hud: { message: result.error ?? 'Import failed', type: 'error' } });
      }
    } catch {
      actions.setInteraction({ hud: { message: 'Failed to import model', type: 'error' } });
    } finally {
      setIsImporting(false);
      setImportProgress(null);
    }
  }, [modelId, modelName, cacheKey, actions]);

  return {
    cacheState,
    isCached: cacheState === 'cached',
    checkingCache: cacheState === 'checking',
    isDownloading: !!isDownloading,
    downloadState,
    startDownload,
    cancelDownload,
    deleteCache,
    exportModel,
    importModel,
    isImporting,
    importProgress,
  };
}
