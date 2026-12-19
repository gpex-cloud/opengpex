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
 * setters) mirrors ALL THREE ledgers into BrushDriver through a ~200ms
 * trailing-debounced write (bursts of per-frame tuned writes collapse into
 * one), flushed immediately on `visibilitychange→hidden` / `pagehide` so
 * closing the page never drops the tail of the window.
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
  /** The ONE active brush id, locked across tools. `activeBrushIdByTool`
   *  (the pre-lock per-tool map) is only read at hydration for migration. */
  activeBrushId?: string;
  /** Pre-lock persisted shape, read at hydration for the id migration. */
  activeBrushIdByTool?: Partial<Record<BrushConsumerTool, string>>;
  /** Per-definition dialed snapshots ("params live on the instance"). */
  tunedParams?: Record<string, BrushTunedParams>;
  /** Structural index signature: persisted as a plain JSON object in BrushDriver. */
  [key: string]: unknown;
}

const BRUSH_LIBRARY_KEY = 'brush_library';

/**
 * Trailing-debounce window collapsing bursts of ledger mutations into ONE
 * IndexedDB write. Tuned-snapshot writes used to land one full-library IDB
 * record per slider drag frame; the whole burst now coalesces into the last
 * state when the window closes.
 */
export const BRUSH_PERSIST_DEBOUNCE_MS = 200;

// ─── Page-lifecycle flush wiring ───────────────────────────────────────────────
// The debounced write must not die with the page: hiding the tab (or tearing
// it down) flushes any pending record synchronously. The listeners are
// attached ONCE per module (the app holds exactly one singleton; test-created
// instances just re-point the active flush target) so repeated
// createBrushService calls never accumulate duplicate document listeners.

let activeFlushPersist: (() => void) | null = null;
let flushListenersAttached = false;

function attachPersistFlushListeners(): void {
  if (flushListenersAttached || typeof document === 'undefined') return;
  flushListenersAttached = true;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') activeFlushPersist?.();
  });
  window.addEventListener('pagehide', () => activeFlushPersist?.());
}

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

  // ── memory ledger (ONE active brush, locked across tools) ──
  /**
   * The current active brush id — SHARED by every consuming tool. The
   * per-tool memory maps were removed (20261130): the craft slider keys the
   * pick backfills were already global, so a per-tool id only meant the
   * panel and the engine disagreed about which brush was active. The `tool`
   * parameter survives in the API for call-site stability and is ignored.
   */
  readonly activeBrushId: string | undefined;
  /** The active brush id (shared across tools). */
  getActiveBrushId(tool: BrushConsumerTool): string | undefined;
  /** Set the active brush id for ALL tools (`undefined` = forget). */
  setActiveBrushId(tool: BrushConsumerTool, brushId: string | undefined): void;

  // ── tuned ledger (per-definition dialed snapshots) ──
  /** The current tuned snapshot record (stable ref between writes). */
  readonly tunedParams: Record<string, BrushTunedParams>;
  /** Read one definition's tuned snapshot. */
  getTunedParams(brushId: string): BrushTunedParams | undefined;
  /** Write/DELETE one definition's tuned snapshot (`undefined` = drop the entry). */
  setTunedEntry(brushId: string, tuned: BrushTunedParams | undefined): void;
  /**
   * Clear ALL brushes' tuned overrides in one operation ("Reset all to
   * defaults"): every brush — builtin AND custom — falls back to its
   * definition defaults and every "modified" dot turns off. ONLY the tuned
   * ledger is wiped: brush definitions (the custom library is the user's
   * asset) and the per-tool slot selection are untouched; panels re-seed the
   * ACTIVE brush's dials from its definition defaults afterwards. When the
   * per-tool slot ledger lands later, this method stays the whole-ledger
   * wipe and naturally covers every slot.
   */
  clearAllTunedEntries(): void;
}

// ─── Implementation ────────────────────────────────────────────────────────────

export function createBrushService(): BrushService {
  let hydrated = false;

  // Memory + tuned ledgers live HERE (no gesture-level consumer). Replace
  // on write so the object references stay stable between changes
  // (useSyncExternalStore snapshot contract).
  let activeBrushId: string | undefined;
  let tunedByBrush: Record<string, BrushTunedParams> = {};

  const listeners = new Set<() => void>();
  function notifyListeners(): void {
    for (const listener of listeners) listener();
  }

  function changed(): void {
    notifyListeners();
    persist();
  }

  let persistTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Schedule a trailing-debounced persistence write. Reads never wait on
   * this — every ledger read path (`getTunedParams`, `tunedParams`, the
   * registry) serves from in-memory state, so the window only defers the
   * IDB mirror, never the observable values.
   */
  function persist(): void {
    if (!hydrated) return;
    if (persistTimer !== null) clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
      persistTimer = null;
      writePersistRecord();
    }, BRUSH_PERSIST_DEBOUNCE_MS);
  }

  /**
   * The one place that touches BrushDriver. A pending timer is exactly the
   * "dirty" flag: every mutation schedules one, so draining it writes the
   * full current ledgers once.
   */
  function writePersistRecord(): void {
    BrushDriver.setItem(BRUSH_LIBRARY_KEY, {
      custom: [...brushRegistry.customs],
      activeBrushId,
      tunedParams: { ...tunedByBrush },
    } satisfies BrushLibraryConfig).catch((err) => {
      console.error('[BrushService] Failed to persist brush library:', err);
    });
  }

  /**
   * Drain a PENDING debounced write immediately (visibilitychange→hidden,
   * pagehide). A no-op when nothing is pending: a timer being live is the
   * only way disk can lag memory, so an idle pagehide must not write.
   */
  function flushPersist(): void {
    if (persistTimer === null) return;
    clearTimeout(persistTimer);
    persistTimer = null;
    writePersistRecord();
  }

  // This instance becomes the flush target for the page-lifecycle listeners.
  // The module singleton outlives the session, so in the app this assignment
  // happens exactly once; each created instance simply replaces the pointer.
  activeFlushPersist = flushPersist;
  attachPersistFlushListeners();

  // One subscription at creation: library mutations (notify) fan out to the
  // service listeners AND persistence. Hydration loads via
  // registry.replaceAll, which is silent — no echo write at boot.
  brushRegistry.subscribe(() => changed());

  return {
    async hydrate(): Promise<void> {
      try {
        const saved = await BrushDriver.getItem<BrushLibraryConfig>(BRUSH_LIBRARY_KEY);
        brushRegistry.replaceAll(saved?.custom ?? []);
        // One shared id since the cross-tool lock; a pre-lock ledger migrates
        // its brush slot (the posture the library UI defaulted to).
        activeBrushId = saved?.activeBrushId ?? saved?.activeBrushIdByTool?.brush;
        tunedByBrush = saved?.tunedParams ?? {};
      } catch (err) {
        console.warn('[BrushService] Brush library hydration failed (non-fatal):', err);
      } finally {
        hydrated = true;
        // Notify mounted UI subscribers (e.g. BrushPicker / BrushPanel) that
        // boot hydration has landed, WITHOUT triggering an echo persist write.
        notifyListeners();
      }
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    // ── library ledger ──
    resolve: (brushId) => brushRegistry.resolve(brushId),
    resolveActiveBrush: (brushId) => brushRegistry.resolveActiveBrush(brushId),
    // The tool parameter is vestigial since the cross-tool lock: every
    // tool resolves the SAME active brush.
    resolveActiveBrushForTool: () => brushRegistry.resolveActiveBrush(activeBrushId),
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

    // ── memory ledger (one id, locked across tools) ──
    get activeBrushId() {
      return activeBrushId;
    },
    getActiveBrushId: () => activeBrushId,
    setActiveBrushId: (_tool, brushId) => {
      void _tool;
      activeBrushId = brushId;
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
    clearAllTunedEntries: () => {
      // Replace (not mutate) so useSyncExternalStore sees a new snapshot;
      // notify + persist ride the SAME `changed()` channel as setTunedEntry.
      tunedByBrush = {};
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
