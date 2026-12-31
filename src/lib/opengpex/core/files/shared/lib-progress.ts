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
 * Shared download/initialization progress registry for runtime library assets
 * (WASM codecs today; reusable for model weights, font packs, or LUT bundles).
 *
 * Known static libraries declare their exact byte size here so progress
 * reporting only needs the received byte count and never depends on HTTP
 * Content-Length headers (which may be missing or distorted by compression).
 * Callers fetching dynamic remote libraries may still supply `total` explicitly.
 */

import { setProgressHud } from '../../helpers/progress-hud';

/** Channel key used when publishing runtime library progress to `ProgressHUD`. */
const LIB_PROGRESS_HUD_CHANNEL = 'lib-download';
const LIB_PROGRESS_HUD_PRIORITY = 20;
const LIB_PROGRESS_HUD_DELAY_MS = 250;

export const LIB_PROGRESS_MESSAGE_TYPE = 'lib-download';

export type LibResourceId =
  | 'vips'
  | 'gs'
  | 'avif-enc'
  | 'avif-dec'
  | 'resvg'
  | 'libheif'
  | 'libraw';

export interface LibResourceMeta {
  /** Human-readable name displayed in progress UI. */
  label: string;
  /** Exact uncompressed byte size on disk used as default progress total. */
  bytes: number;
}

export const LIB_RESOURCES: Record<LibResourceId, LibResourceMeta> = {
  gs: { label: 'PostScript engine', bytes: 15_533_045 },
  vips: { label: 'Image engine', bytes: 5_084_614 },
  'avif-enc': { label: 'AVIF encoder', bytes: 3_485_872 },
  resvg: { label: 'SVG engine', bytes: 2_478_606 },
  libheif: { label: 'HEIC decoder', bytes: 1_463_506 },
  libraw: { label: 'RAW decoder', bytes: 1_257_419 },
  'avif-dec': { label: 'AVIF decoder', bytes: 1_170_930 },
};

export type LibLoadPhase =
  | 'loading'
  | 'downloading'
  | 'initializing'
  | 'ready'
  | 'error';

export interface LibProgressEvent {
  id: LibResourceId;
  phase: LibLoadPhase;
  loaded?: number;
  /** Optional override for dynamic resources not sized in `LIB_RESOURCES`. */
  total?: number;
  /** Optional display label override for dynamic resources. */
  label?: string;
}

export interface LibLoadProgress {
  id: LibResourceId;
  label: string;
  phase: LibLoadPhase;
  loaded: number;
  total: number;
  percent: number;
}

const activeResources = new Map<LibResourceId, LibLoadProgress>();
const listeners = new Set<(progress: LibLoadProgress | null) => void>();

function getPrimaryActive(): LibLoadProgress | null {
  let latest: LibLoadProgress | null = null;
  for (const entry of activeResources.values()) {
    latest = entry;
  }
  return latest;
}

function syncProgressHud(progress: LibLoadProgress | null): void {
  // Only surface the HUD while actively downloading bytes; keep `loading` and
  // `initializing` silent so cached hits never interrupt importing/creating UI.
  if (!progress || progress.phase !== 'downloading') {
    setProgressHud(LIB_PROGRESS_HUD_CHANNEL, null);
    return;
  }
  const subtitle = progress.total > 0
    ? `${progress.percent}% · ${formatLibSize(progress.loaded)} / ${formatLibSize(progress.total)}`
    : formatLibSize(progress.loaded);
  setProgressHud(LIB_PROGRESS_HUD_CHANNEL, {
    title: `Downloading ${progress.label}…`,
    subtitle,
    priority: LIB_PROGRESS_HUD_PRIORITY,
    delayMs: LIB_PROGRESS_HUD_DELAY_MS,
    deferToPrompt: true,
  });
}

function notifyListeners(): void {
  const current = getPrimaryActive();
  syncProgressHud(current);
  for (const listener of listeners) {
    listener(current);
  }
}

/**
 * Publish a progress update for a runtime library.
 * Terminal phases (`ready` and `error`) remove the entry from the active set.
 */
export function reportLibProgress(event: LibProgressEvent): void {
  if (event.phase === 'ready' || event.phase === 'error') {
    if (activeResources.delete(event.id)) {
      notifyListeners();
    }
    return;
  }

  const meta = LIB_RESOURCES[event.id];
  const label = event.label ?? meta?.label ?? event.id;
  const total = typeof event.total === 'number' && event.total > 0
    ? event.total
    : (meta?.bytes ?? 0);
  const loaded = typeof event.loaded === 'number' && event.loaded > 0
    ? event.loaded
    : 0;
  const percent = event.phase === 'initializing'
    ? 100
    : total > 0
      ? Math.min(100, Math.round((loaded / total) * 100))
      : 0;

  activeResources.set(event.id, {
    id: event.id,
    label,
    phase: event.phase,
    loaded,
    total,
    percent,
  });
  notifyListeners();
}

/**
 * Inspect a raw worker message and report it when it carries a `lib-download`
 * progress event. Returns true if the message was consumed.
 */
export function handleLibProgressMessage(
  data: unknown,
  fallbackId?: LibResourceId,
): boolean {
  if (
    !data
    || typeof data !== 'object'
    || (data as { type?: unknown }).type !== LIB_PROGRESS_MESSAGE_TYPE
  ) {
    return false;
  }
  const msg = data as {
    id?: LibResourceId;
    phase?: LibLoadPhase;
    loaded?: unknown;
    total?: unknown;
    label?: unknown;
  };
  const id = msg.id ?? fallbackId;
  if (!id || !msg.phase) return true;
  reportLibProgress({
    id,
    phase: msg.phase,
    loaded: typeof msg.loaded === 'number' ? msg.loaded : 0,
    total: typeof msg.total === 'number' ? msg.total : undefined,
    label: typeof msg.label === 'string' ? msg.label : undefined,
  });
  return true;
}

/**
 * Attach a unified `message` listener to a worker to forward `lib-download`
 * progress events without interfering with its RPC `onmessage` or per-call
 * listeners.
 */
export function attachLibProgressListener(
  worker: Worker,
  fallbackId?: LibResourceId,
): () => void {
  const onMessage = (e: MessageEvent) => {
    handleLibProgressMessage(e.data, fallbackId);
  };
  worker.addEventListener('message', onMessage);
  return () => {
    worker.removeEventListener('message', onMessage);
  };
}

/**
 * Subscribe to the currently active library load progress.
 * Calls `listener` immediately if a load is already in flight.
 */
export function subscribeLibProgress(
  listener: (progress: LibLoadProgress | null) => void,
): () => void {
  listeners.add(listener);
  const current = getPrimaryActive();
  if (current) {
    listener(current);
  }
  return () => {
    listeners.delete(listener);
  };
}

/** Format a byte count concisely as megabytes (e.g. `2.4 MB`). */
export function formatLibSize(bytes: number): string {
  return `${(Math.max(0, bytes) / (1024 * 1024)).toFixed(1)} MB`;
}
