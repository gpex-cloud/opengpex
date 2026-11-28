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
 * You should have received a copy of the GNU General Public License,
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 *
 * SPDX-License-Identifier: GPL-3.0-only
 */

/**
 * BrushRegistry — the single data authority for the brush library.
 *
 * Owns BOTH ledgers: the built-in definitions (shipped with the app, never
 * persisted) and the user's custom definitions (registered at runtime). Every
 * consumer (brush/eraser/retouch slots, the CraftDrawer picker panels) reads
 * through `resolve` / `customs` and writes through `upsert` / `remove` — no
 * consumer holds its own copy of the custom list, so no consumer needs to
 * know where the library is stored.
 *
 * Persistence contract: persistence is OWNED BY the service
 * (`service.ts` — BrushDriver, an IndexedDB instance dedicated to the brush
 * library, fonts-pattern). The registry itself stays storage-agnostic and
 * pure-in-memory.
 *
 * Reactivity: a minimal listener set (useSyncExternalStore compatible).
 * Mutations notify after the write; `replaceAll` suppresses notification
 * during hydration so a boot-time load never echoes a write back.
 */

import { BUILTIN_BRUSHES } from './builtins';
import { resolveBrush, DEFAULT_BRUSH_ID } from './library';
import type { BrushDefinition } from '@opengpex/editor/core/types/brush';

/** Persisted shape under the core-owned uid. */
export interface BrushLibraryConfig {
  custom?: BrushDefinition[];
  /** Structural index signature: the record is persisted as a plain JSON object in BrushDriver. */
  [key: string]: unknown;
}

class BrushRegistry {
  private customList: BrushDefinition[] = [];
  private listeners = new Set<() => void>();

  /** The shipped definitions (immutable registry — read-only for everyone). */
  readonly builtins: readonly BrushDefinition[] = BUILTIN_BRUSHES;

  /** Current custom definitions (read-only view). */
  get customs(): readonly BrushDefinition[] {
    return this.customList;
  }

  /** Look up a definition across custom entries first, then built-ins. */
  resolve(brushId: string | undefined): BrushDefinition | null {
    return resolveBrush(brushId, this.customList);
  }

  /**
   * Resolve a tool slot's ACTIVE brush: an empty slot backfills to the
   * factory default id (never-selected = default brush, never an error).
   */
  resolveActiveBrush(brushId: string | undefined): BrushDefinition | null {
    return this.resolve(brushId ?? DEFAULT_BRUSH_ID);
  }

  /**
   * Hydration / bulk load (boot restore, legacy preset migration). Replaces
   * the whole custom ledger WITHOUT notifying — persistence mirrors this
   * state already; an echo write would be a no-op at best.
   */
  replaceAll(defs: readonly BrushDefinition[]): void {
    this.customList = [...defs];
  }

  /** Insert or update one custom definition (notifies). */
  upsert(def: BrushDefinition): void {
    const idx = this.customList.findIndex((b) => b.id === def.id);
    if (idx >= 0) {
      const next = [...this.customList];
      next[idx] = def;
      this.customList = next;
    } else {
      this.customList = [...this.customList, def];
    }
    this.notify();
  }

  /** Drop one custom definition (notifies). Unknown ids are a no-op. */
  remove(brushId: string): void {
    if (!this.customList.some((b) => b.id === brushId)) return;
    this.customList = this.customList.filter((b) => b.id !== brushId);
    this.notify();
  }

  /** Subscribe to mutations (useSyncExternalStore compatible). */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}

/** Module-level singleton — one library per editor session. */
export const brushRegistry = new BrushRegistry();
