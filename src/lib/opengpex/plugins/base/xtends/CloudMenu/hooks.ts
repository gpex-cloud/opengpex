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

/* eslint-disable react-hooks/set-state-in-effect */

import { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import { useGpexCloud, gpexStorage, type GpexFileItem, type GpexFileProgress } from '@opengpex/editor/core/cloud';
import type { GpexManifest } from '@opengpex/editor/core/helpers/gpex-format';
import { useEditorState, useEditorServices, usePluginCommands } from '@opengpex/editor/core/context';
import type { CloudMenuCommandsMap } from './commands.d';
import { hasUnsavedChanges, saveSyncRecord, loadSyncRecord, clearSyncRecord } from './commands';
import type { SavePhase } from './protocols';
import type { Frame } from '@opengpex/editor/core/types';

// ─── Types ───────────────────────────────────────────────────────────────────

export type SyncStatus = 'SYNCED' | 'LOCAL_AHEAD' | 'NEVER_SAVED' | 'OFFLINE';

/** Result from the last successful save, used for refined UI feedback */
export interface LastSaveResult {
  fileId: string;
  version: number;
  isNewFile: boolean;  // version === 1 means first upload
  savedAt: string;
}

interface ConflictState {
  existingFrame: Frame;
  manifest: GpexManifest;
  resolve: (decision: 'overwrite' | 'cancel') => void;
}

// ─── Hook ────────────────────────────────────────────────────────────────────

/**
 * useCloudMenu: State management hook for the CloudMenu plugin.
 * Handles menu open/close, cloud auth, save/open operations, conflict resolution,
 * and sync status tracking via history-based dirty detection.
 */
export const useCloudMenu = () => {
  const { user, isSignedIn, openLogin, signOut } = useGpexCloud();
  const { state, activeFrame } = useEditorState();
  const { saveToCloudCmd, openFromCloudCmd, deleteFromCloudCmd } = usePluginCommands<CloudMenuCommandsMap>();
  const { actions } = useEditorServices();

  // ─── Menu toggle state ──────────────────────────────────────────
  const [isOpen, setIsOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node)
      ) {
        setIsOpen(false);
      }
    };
    const rafId = requestAnimationFrame(() => {
      document.addEventListener('mousedown', handleClickOutside);
    });
    return () => {
      cancelAnimationFrame(rafId);
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [isOpen]);

  const toggleMenu = () => setIsOpen((prev) => !prev);

  // ─── Cloud operations state ─────────────────────────────────────
  const [savePhase, setSavePhase] = useState<SavePhase>('IDLE');
  const [lastSaveResult, setLastSaveResult] = useState<LastSaveResult | null>(null);
  const [showBrowser, setShowBrowser] = useState(false);
  const [conflictState, setConflictState] = useState<ConflictState | null>(null);

  // Trigger for re-computing syncStatus when localStorage changes (save/delete/clear)
  const [syncTick, setSyncTick] = useState(0);
  const bumpSyncTick = useCallback(() => setSyncTick(t => t + 1), []);

  // ─── Sync Status (Edit-Counter-based Dirty Detection) ───────────
  // The dirty signal is the active frame's per-frame edit counter — a
  // monotonically increasing count the core reducer bumps on every
  // state-accepted document write. Unlike history.past.length it cannot
  // absorb the first edit after a cold checkpoint, coalesce gestures, or
  // saturate at MAX_HISTORY_STEPS, and undo/redo keep it monotonic so an
  // undo-then-re-edit never collides with the saved baseline.
  const activeFrameEditCounter = activeFrame ? (state.editCounter?.[activeFrame.id] ?? 0) : 0;

  const syncStatus: SyncStatus = useMemo(() => {
    if (!isSignedIn) return 'OFFLINE';
    if (!activeFrame) return 'NEVER_SAVED';

    const record = loadSyncRecord(activeFrame.id);
    if (!record) return 'NEVER_SAVED';

    return hasUnsavedChanges(activeFrame.id, activeFrameEditCounter) ? 'LOCAL_AHEAD' : 'SYNCED';
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeFrame, isSignedIn, activeFrameEditCounter, syncTick]);

  // Populate lastSaveResult from localStorage when frame changes,
  // and validate that the cloud file still exists (handles remote deletion / stale records).
  useEffect(() => {
    if (!activeFrame) return;
    const record = loadSyncRecord(activeFrame.id);
    if (record && (!lastSaveResult || lastSaveResult.fileId !== activeFrame.id)) {
      setLastSaveResult({
        fileId: activeFrame.id,
        version: record.version,
        isNewFile: false,
        savedAt: record.savedAt,
      });
    }

    // Validate: check if cloud still has a file with this frameLocalId.
    // If the file was deleted remotely, clear the stale sync record.
    if (record && isSignedIn) {
      gpexStorage.list().then((files) => {
        const exists = files.some(f => f.fileLocalId === activeFrame.id);
        if (!exists) {
          clearSyncRecord(activeFrame.id);
          setLastSaveResult(null);
          bumpSyncTick();
        }
      }).catch(() => { /* network error — keep existing record */ });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeFrame?.id, isSignedIn]);

  // ─── Save to Cloud ──────────────────────────────────────────────
  const handleSaveToCloud = useCallback(async () => {
    if (!activeFrame || savePhase === 'PACKING' || savePhase === 'UPLOADING') return;

    // Prevent unnecessary save when already synced (no local changes since last save)
    if (!hasUnsavedChanges(activeFrame.id, state.editCounter?.[activeFrame.id] ?? 0) && loadSyncRecord(activeFrame.id)) return;

    // Baseline the counter BEFORE the async save starts. The upload window is
    // not an edit boundary — the packing/packing commands dispatch no
    // document writes — and capturing the callback-fresh value here keeps
    // the record immune to the stale-closure problem a post-await read
    // would have. If the user edits DURING the upload, the live counter moves
    // past this baseline and the status correctly reports LOCAL_AHEAD.
    const savedCounter = state.editCounter?.[activeFrame.id] ?? 0;

    try {
      const result = await saveToCloudCmd.execute({
        frame: activeFrame,
        onPhaseChange: setSavePhase,
      });

      // Record sync state: the counter snapshot taken before the upload began
      saveSyncRecord(activeFrame.id, {
        version: result.version,
        savedAt: new Date().toISOString(),
        savedCounter,
      });

      setLastSaveResult({
        fileId: result.fileId,
        version: result.version,
        isNewFile: result.version === 1,
        savedAt: new Date().toISOString(),
      });

      bumpSyncTick(); // Force syncStatus re-computation

      // Auto-reset phase after a short delay
      setTimeout(() => setSavePhase('IDLE'), 2500);
    } catch (err) {
      console.error('[CloudSync] Save failed:', err);
      setSavePhase('ERROR');
      const message = err instanceof Error ? err.message : 'Failed to save to cloud';
      actions.notifyHUD(`⚠️ ${message}`, 'error');
      setTimeout(() => setSavePhase('IDLE'), 3000);
    }
  }, [activeFrame, savePhase, saveToCloudCmd, state.editCounter, bumpSyncTick, actions]);

  // ─── Cloud Gallery ────────────────────────────────────────────
  const handleOpenBrowser = useCallback(() => {
    setShowBrowser(true);
    setIsOpen(false); // Collapse the menu when browser opens
  }, []);

  const handleCloseBrowser = useCallback(() => {
    setShowBrowser(false);
  }, []);

  const handleSelectFile = useCallback(async (file: GpexFileItem, onProgress?: GpexFileProgress) => {
    try {
      const result = await openFromCloudCmd.execute({
        fileId: file.fileId,
        fileLocalId: file.fileLocalId,
        fileManifest: file.manifest,
        fileSize: file.fileSize,
        onProgress,
        onConflict: (existingFrame: Frame, manifest: GpexManifest) => {
          // Return a promise that resolves when user makes a decision
          return new Promise<'overwrite' | 'cancel'>((resolve) => {
            setConflictState({ existingFrame, manifest, resolve });
          });
        },
      });
      // Only close browser if file was actually opened (not cancelled)
      if (result) {
        setShowBrowser(false);

        // Establish SyncRecord for the downloaded frame, baselined on the
        // frame's edit counter. The import dispatches (ADD_FRAME or
        // REPLACE_FRAME) have been enqueued by the unpack command, but this
        // closure still holds the PRE-import state snapshot — which is
        // exactly what the baseline needs, deterministically:
        //   • new frame (ADD_FRAME): the reducer initializes its counter at 0
        //     and this snapshot has no entry for it → baseline 0.
        //   • overwrite (REPLACE_FRAME): the reducer bumps the replaced
        //     frame's counter by exactly one, and this snapshot still holds
        //     the pre-replace value → baseline = pre + 1.
        // Reading a "fresher" counter here would race React's commit (the
        // store's state ref syncs in a passive effect, after this
        // continuation), so the deterministic arithmetic is used instead.
        // result.id === file.fileLocalId in both paths (the hydrated frame
        // keeps the manifest's frameLocalId); the fileLocalId-guarded
        // existence check only decides whether the replace bump applies.
        const hadLocalFrame = !!file.fileLocalId && !!state.frames.byId[file.fileLocalId];
        const preCounter = file.fileLocalId ? (state.editCounter?.[file.fileLocalId] ?? 0) : 0;
        saveSyncRecord(result.id, {
          version: file.version,
          savedAt: new Date().toISOString(),
          savedCounter: hadLocalFrame ? preCounter + 1 : 0,
        });

        setLastSaveResult({
          fileId: file.fileId,
          version: file.version,
          isNewFile: false,
          savedAt: new Date().toISOString(),
        });

        // Notify user
        const name = file.manifest?.frameName || 'File';
        actions.notifyHUD(`☁️ Opened "${name}" from cloud`);
      }
    } catch (err) {
      console.error('[CloudSync] Open failed:', err);
    }
  }, [openFromCloudCmd, actions, state.frames, state.editCounter]);

  // ─── Conflict resolution ────────────────────────────────────────
  const handleConfirmOverwrite = useCallback(() => {
    if (conflictState) {
      conflictState.resolve('overwrite');
      setConflictState(null);
    }
  }, [conflictState]);

  const handleCancelOverwrite = useCallback(() => {
    if (conflictState) {
      conflictState.resolve('cancel');
      setConflictState(null);
    }
  }, [conflictState]);

  // ─── Delete file ────────────────────────────────────────────────
  const handleDeleteFile = useCallback(async (fileId: string) => {
    await deleteFromCloudCmd.execute({ fileId });

    // If the deleted cloud file corresponds to the active frame, clear its sync record
    // so the UI correctly shows "NEVER_SAVED" instead of stale "SYNCED".
    // The cloud fileId is derived from frameLocalId (stored in manifest), so we check
    // all sync records. For simplicity, scan all frames for a matching record.
    if (activeFrame) {
      // The cloud uses frameLocalId as the dedup key, so if active frame was synced
      // to this cloud file, clear its record.
      const record = loadSyncRecord(activeFrame.id);
      if (record) {
        clearSyncRecord(activeFrame.id);
        setLastSaveResult(null);
        bumpSyncTick(); // Force syncStatus re-computation
      }
    }
  }, [deleteFromCloudCmd, activeFrame, bumpSyncTick]);

  // ─── Return ────────────────────────────────────────────────────

  return {
    // Menu state
    isOpen,
    containerRef,
    toggleMenu,
    setIsOpen,

    // Auth
    user,
    isSignedIn,
    openLogin,
    signOut,

    // Cloud operations
    hasActiveFrame: !!activeFrame,
    savePhase,
    syncStatus,
    lastSaveResult,
    handleSaveToCloud,

    // Browser modal
    showBrowser,
    handleOpenBrowser,
    handleCloseBrowser,
    handleSelectFile,
    handleDeleteFile,

    // Conflict resolution
    conflictState,
    handleConfirmOverwrite,
    handleCancelOverwrite,
  };
};
