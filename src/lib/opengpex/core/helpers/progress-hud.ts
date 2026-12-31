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
 * Pure TypeScript channel registry for persistent progress HUD notifications.
 *
 * Any layer (file codecs, AI model downloads, batch exports, plugins) can push
 * entries into named channels without importing React or workspace UI. The
 * anti-flicker `delayMs` timer lives here so EVERY subscriber (the shell's
 * `ProgressHUD` and yielding callers such as `FileLoader`'s importing HUD)
 * observes the exact same visible state and fast cache hits never cause blinks.
 */

export interface ProgressHudEntry {
  title: string;
  subtitle: string;
  /** Higher values win when multiple channels are active (default: 0). */
  priority?: number;
  /** Anti-flicker delay in ms before notifying subscribers (default: 0). */
  delayMs?: number;
  /** Hide while a blocking confirm/choice prompt is open (default: true). */
  deferToPrompt?: boolean;
}

export interface ProgressHudSnapshot {
  channel: string;
  title: string;
  subtitle: string;
  priority: number;
  delayMs: number;
  deferToPrompt: boolean;
}

const channels = new Map<string, ProgressHudSnapshot>();
const listeners = new Set<(snapshot: ProgressHudSnapshot | null) => void>();

/** Currently exposed (post-delay) snapshot seen by all subscribers. */
let exposedSnapshot: ProgressHudSnapshot | null = null;
let delayChannel: string | null = null;
let delayTimer: ReturnType<typeof setTimeout> | null = null;

function clearDelayTimer(): void {
  if (delayTimer !== null) {
    clearTimeout(delayTimer);
    delayTimer = null;
  }
  delayChannel = null;
}

function getPrimaryEntry(): ProgressHudSnapshot | null {
  let best: ProgressHudSnapshot | null = null;
  for (const entry of channels.values()) {
    // >= lets the most recently updated entry win on equal priority.
    if (!best || entry.priority >= best.priority) {
      best = entry;
    }
  }
  return best;
}

function emit(snapshot: ProgressHudSnapshot | null): void {
  exposedSnapshot = snapshot;
  for (const listener of listeners) {
    listener(snapshot);
  }
}

function reconcile(): void {
  const best = getPrimaryEntry();
  if (!best) {
    clearDelayTimer();
    if (exposedSnapshot !== null) {
      emit(null);
    }
    return;
  }

  // Already exposing this channel, or no delay requested: update immediately.
  if (exposedSnapshot?.channel === best.channel || best.delayMs <= 0) {
    clearDelayTimer();
    emit(best);
    return;
  }

  // Already waiting for this channel's anti-flicker timer to expire; keep ticking.
  if (delayChannel === best.channel && delayTimer !== null) {
    return;
  }

  clearDelayTimer();
  delayChannel = best.channel;
  delayTimer = setTimeout(() => {
    delayTimer = null;
    delayChannel = null;
    const current = getPrimaryEntry();
    if (current) {
      emit(current);
    }
  }, best.delayMs);
}

/**
 * Set or clear a named progress HUD channel. Passing `null` removes the channel.
 */
export function setProgressHud(
  channel: string,
  entry: ProgressHudEntry | null,
): void {
  if (!entry) {
    if (channels.delete(channel)) {
      reconcile();
    }
    return;
  }

  // Re-insert so Map iteration order reflects most recent update for tie-breaks.
  channels.delete(channel);
  channels.set(channel, {
    channel,
    title: entry.title,
    subtitle: entry.subtitle,
    priority: entry.priority ?? 0,
    delayMs: entry.delayMs ?? 0,
    deferToPrompt: entry.deferToPrompt ?? true,
  });
  reconcile();
}

/**
 * Subscribe to the highest-priority *visible* (post-delay) progress HUD entry.
 * Immediately invokes `listener` if an entry is already visible.
 */
export function subscribeProgressHud(
  listener: (snapshot: ProgressHudSnapshot | null) => void,
): () => void {
  listeners.add(listener);
  if (exposedSnapshot) {
    listener(exposedSnapshot);
  }
  return () => {
    listeners.delete(listener);
  };
}
