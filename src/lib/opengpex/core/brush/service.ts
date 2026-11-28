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
 * service.ts — BrushService: lifecycle + persistence facade over the brush
 * registry, PLUS the global per-tool memory slots (last picked brush per
 * tool) and the per-brush tuned snapshots (dialed values remembered per
 * definition). All three ledgers are GLOBAL user assets — PS brush-preset
 * semantics — persisted in the service's own IndexedDB instance
 * (`BrushDriver`), deliberately NOT pluginConfig (document-level state: a
 * document-scoped channel would make brushes/memory authored in one
 * document invisible in another).
 *
 * Fonts-pattern sibling (`core/fonts/index.ts`): the service owns HOW the
 * library persists and notifies; the Provider only wires one lifecycle call
 * (hydrate at boot).
 *
 * Backing store split: the LIBRARY ledger lives on the module-singleton
 * `brushRegistry` — DELIBERATELY kept importable, because gesture handlers
 * (dab/vector `onStart`, retouch/eraser factories) run OUTSIDE the React
 * tree and import it directly. Memory + tuned ledgers live in THIS closure
 * (no gesture-level consumer reads them). Persistence channels differ from
 * fonts for the same reason the instance strategy does: font binaries need
 * their own IDB store and a browser FontFace lifecycle (an instance per
 * Provider mount); brush definitions are small JSON with no network phase,
 * so a module singleton with a dedicated IDB instance is the whole
 * mechanism.
 *
 * Persistence flow: the service subscribes to the registry ONCE at module
 * load; every post-hydration mutation (library notify + memory/tuned
 * setters) mirrors ALL THREE ledgers into BrushDriver (fire-and-forget).
 * `registry.replaceAll` is silent at the registry on purpose — hydration
 * loads with it (no echo write), and the one legitimate bulk mutation
 * (legacy preset migration) goes through `brushService.replaceAll`, which
 * persists explicitly.
 */

import { BrushDriver } from '@opengpex/editor/core/storage/Driver';
import { brushRegistry } from './registry';
import type {
  BrushConsumerTool,
  BrushDefinition,
  BrushTunedParams,
} from '@opengpex/editor/core/types/brush';

// ─── Persistence record ────────────────────────────────────────────────────────

/** Shape persisted under the BrushDriver `brush_library` key. */
export interface BrushLibraryConfig {
  custom?: BrushDefinition[];
  /** Per-tool last-picked brush id (the global selection memory). */
  activeBrushIdByTool?: Partial<Record<BrushConsumerTool, string>>;
  /** Per-definition dialed snapshots ("params live on the instance"). */
  tunedParams?: Record<string, BrushTunedParams>;
  /** Structural index signature: persisted as a plain JSON object in BrushDriver. */
  [key: string]: unknown;
}

const BRUSH_LIBRARY_KEY = 'brush_library';

// ─── Service contract ──────────────────────────────────────────────────────────

export interface BrushService {
  /**
   * Boot-time hydration: load ALL THREE ledgers (library / memory / tuned)
   * from BrushDriver. Call once at editor boot (fire-and-forget is fine —
   * mutations cannot happen before hydration completes anyway, the only
   * writers are user panel actions).
   */
  hydrate(): Promise<void>;
  /**
   * Subscribe to ANY ledger mutation (library, memory, tuned) —
   * useSyncExternalStore compatible; panels re-render through this.
   * Persistence does NOT ride this — it is wired internally.
   */
  subscribe(listener: () => void): () => void;

  // ── library ledger ──
  /** Resolve a stored id across custom-first, then built-ins. */
  resolve(brushId: string | undefined): BrushDefinition | null;
  /** Resolve a tool slot's ACTIVE brush (empty slot backfills the factory default). */
  resolveActiveBrush(brushId: string | undefined): BrushDefinition | null;
  /** Resolve a tool's ACTIVE brush straight from the global memory slot. */
  resolveActiveBrushForTool(tool: BrushConsumerTool): BrushDefinition | null;
  /** The shipped definitions (immutable registry). */
  readonly builtins: readonly BrushDefinition[];
  /** Current custom definitions (read-only view). */
  readonly customs: readonly BrushDefinition[];
  /** Insert or update one custom definition (notifies; persists). */
  upsert(def: BrushDefinition): void;
  /** Drop one custom definition (notifies; persists; unknown ids are a no-op). */
  remove(brushId: string): void;
  /**
   * Bulk load WITH persistence — the legacy preset migration's entry point
   * (registry.replaceAll is silent by contract; this variant persists).
   */
  replaceAll(defs: readonly BrushDefinition[]): void;
  /**
   * Mint a fresh custom-brush id: timestamp + random suffix — the timestamp
   * alone collides when two brushes are saved within the same millisecond
   * (real incident). Id uniqueness is a property of THIS ledger, which is
   * why the minter lives on the service, not in any panel's key-map utils.
   */
  mintCustomId(): string;

  // ── memory ledger (global per-tool selection) ──
  /** The current per-tool memory map (stable ref between writes). */
  readonly activeBrushIdByTool: Partial<Record<BrushConsumerTool, string>>;
  /** Read one tool's last-picked brush id. */
  getActiveBrushId(tool: BrushConsumerTool): string | undefined;
  /** Write one tool's last-picked brush id (`undefined` = forget the slot). */
  setActiveBrushId(tool: BrushConsumerTool, brushId: string | undefined): void;

  // ── tuned ledger (per-definition dialed snapshots) ──
  /** The current tuned snapshot record (stable ref between writes). */
  readonly tunedParams: Record<string, BrushTunedParams>;
  /** Read one definition's tuned snapshot. */
  getTunedParams(brushId: string): BrushTunedParams | undefined;
  /** Write/DELETE one definition's tuned snapshot (`undefined` = drop the entry). */
  setTunedEntry(brushId: string, tuned: BrushTunedParams | undefined): void;
}

// ─── Implementation ────────────────────────────────────────────────────────────

export function createBrushService(): BrushService {
  let hydrated = false;

  // Memory + tuned ledgers live HERE (no gesture-level consumer). Replace
  // on write so the object references stay stable between changes
  // (useSyncExternalStore snapshot contract).
  let memoryByTool: Partial<Record<BrushConsumerTool, string>> = {};
  let tunedByBrush: Record<string, BrushTunedParams> = {};

  const listeners = new Set<() => void>();
  function changed(): void {
    for (const listener of listeners) listener();
    persist();
  }

  function persist(): void {
    if (!hydrated) return;
    BrushDriver.setItem(BRUSH_LIBRARY_KEY, {
      custom: [...brushRegistry.customs],
      activeBrushIdByTool: { ...memoryByTool },
      tunedParams: { ...tunedByBrush },
    } satisfies BrushLibraryConfig).catch((err) => {
      console.error('[BrushService] Failed to persist brush library:', err);
    });
  }

  // One subscription at creation: library mutations (notify) fan out to the
  // service listeners AND persistence. Hydration loads via
  // registry.replaceAll, which is silent — no echo write at boot.
  brushRegistry.subscribe(() => changed());

  return {
    async hydrate(): Promise<void> {
      try {
        const saved = await BrushDriver.getItem<BrushLibraryConfig>(BRUSH_LIBRARY_KEY);
        brushRegistry.replaceAll(saved?.custom ?? []);
        memoryByTool = saved?.activeBrushIdByTool ?? {};
        tunedByBrush = saved?.tunedParams ?? {};
      } catch (err) {
        console.warn('[BrushService] Brush library hydration failed (non-fatal):', err);
      } finally {
        hydrated = true;
      }
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    // ── library ledger ──
    resolve: (brushId) => brushRegistry.resolve(brushId),
    resolveActiveBrush: (brushId) => brushRegistry.resolveActiveBrush(brushId),
    resolveActiveBrushForTool: (tool) => brushRegistry.resolveActiveBrush(memoryByTool[tool]),
    get builtins() {
      return brushRegistry.builtins;
    },
    get customs() {
      return brushRegistry.customs;
    },
    upsert: (def) => brushRegistry.upsert(def),
    remove: (brushId) => brushRegistry.remove(brushId),
    replaceAll: (defs) => {
      brushRegistry.replaceAll(defs);
      changed();
    },
    mintCustomId: () => {
      const rand = Math.random().toString(36).slice(2, 8);
      return `brush.user_${Date.now().toString(36)}_${rand}`;
    },

    // ── memory ledger ──
    get activeBrushIdByTool() {
      return memoryByTool;
    },
    getActiveBrushId: (tool) => memoryByTool[tool],
    setActiveBrushId: (tool, brushId) => {
      const next = { ...memoryByTool };
      if (brushId === undefined) delete next[tool];
      else next[tool] = brushId;
      memoryByTool = next;
      changed();
    },

    // ── tuned ledger ──
    get tunedParams() {
      return tunedByBrush;
    },
    getTunedParams: (brushId) => tunedByBrush[brushId],
    setTunedEntry: (brushId, tuned) => {
      const next = { ...tunedByBrush };
      if (tuned === undefined) delete next[brushId];
      else next[brushId] = tuned;
      tunedByBrush = next;
      changed();
    },
  };
}

/**
 * Module-level singleton: the ONE service instance per editor session. The
 * Provider wires it onto the service context (`ctx.brushes`); non-React
 * consumers (gesture handlers, the legacy preset migration in CraftDrawer)
 * import it directly so reads and writes share one store and one
 * persistence channel.
 */
export const brushService = createBrushService();

export { brushRegistry };
