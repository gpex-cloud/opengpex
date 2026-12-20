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
 * registry, PLUS the per-tool memory slots (last picked brush per consuming
 * tool: brush / eraser / retouch) and the per-tool tuned accounts (dialed
 * values remembered per definition PER TOOL). All ledgers are GLOBAL user
 * assets — PS brush-preset semantics — persisted in the service's own
 * IndexedDB instance (`BrushDriver`), deliberately NOT pluginConfig
 * (document-level state: a document-scoped channel would make brushes/memory
 * authored in one document invisible in another).
 *
 * Per-tool isolation covers BOTH layers: which brush a tool has picked
 * (`activeBrushIdByTool` slots) and which values the user dialed for it
 * (`tunedByTool` accounts). Dialing Flow for charcoal while painting moves
 * neither the eraser's nor the retouch clone's charcoal — the two isolation
 * layers are what make one shared brush library serve three independent
 * postures. An empty/absent tool account means "never dialed in this
 * posture": readers fall back to the definition's factory defaults (a fresh
 * start), never to another tool's values.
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
 * load. Two mutation channels feed the same BrushDriver record with
 * different urgency: slot/library mutations (a discrete user action — a
 * pick, a custom-brush edit) write through IMMEDIATELY, while tuned-snapshot
 * writes (one per slider-drag release, but burstable) ride a ~200ms
 * trailing-debounced write so per-frame bursts collapse into one. Both are
 * flushed on `visibilitychange→hidden` / `pagehide` so closing the page
 * never drops the tail of the window. `registry.replaceAll` is silent at the
 * registry on purpose — hydration loads with it (no echo write), and the one
 * legitimate bulk mutation (legacy preset migration) goes through
 * `brushService.replaceAll`, which persists explicitly.
 */

import { BrushDriver } from '@opengpex/editor/core/storage/Driver';
import { brushRegistry } from './registry';
import { DEFAULT_BRUSH_ID } from './builtins';
import type {
  BrushConsumerTool,
  BrushDefinition,
  BrushTunedParams,
} from '@opengpex/editor/core/types/brush';

// ─── Persistence record ────────────────────────────────────────────────────────

/** Every consuming tool, in one canonical order (spread/iteration stability). */
const CONSUMER_TOOLS: readonly BrushConsumerTool[] = ['brush', 'eraser', 'retouch'];

/** Shape persisted under the BrushDriver `brush_library` key. */
export interface BrushLibraryConfig {
  custom?: BrushDefinition[];
  /** Per-tool slot ids — the memory ledger's persisted shape. The legacy
   *  cross-tool lock keys below are read at hydration for migration only. */
  activeBrushIdByTool?: Partial<Record<BrushConsumerTool, string>>;
  /** Per-tool tuned accounts — the tuned ledger's persisted shape. */
  tunedByTool?: Partial<Record<BrushConsumerTool, Record<string, BrushTunedParams>>>;
  /** @deprecated Pre-per-tool cross-tool lock id. Read at hydration to seed
   *  the brush + eraser slots (the retouch slot never inherits it); never
   *  written. Kept one version for the slot migration. */
  activeBrushId?: string;
  /** @deprecated Pre-per-tool tuned ledger (one account shared by every
   *  tool). Read at hydration into the BRUSH account; written back as a
   *  one-version mirror of the brush account so older builds keep reading
   *  their tuning across an upgrade/downgrade window. */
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
   * Boot-time hydration: load ALL ledgers (library / per-tool memory /
   * per-tool tuned) from BrushDriver and run the legacy-shape migrations
   * (cross-tool lock id → slots, shared tuned ledger → brush account). Call
   * once at editor boot (fire-and-forget is fine — mutations cannot happen
   * before hydration completes anyway, the only writers are user panel
   * actions).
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
  /** Resolve a tool's ACTIVE brush straight from its memory slot. */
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

  // ── memory ledger (one active brush id PER tool) ──
  /**
   * The BRUSH slot's active id — the legacy-compatibility read surface from
   * the era when one id was locked across tools. Per-tool reads go through
   * `getActiveBrushId(tool)`; this getter deliberately does NOT move when
   * another tool picks.
   */
  readonly activeBrushId: string | undefined;
  /** A tool slot's active brush id (undefined = never picked / forgotten). */
  getActiveBrushId(tool: BrushConsumerTool): string | undefined;
  /** Set one tool slot's active brush id (`undefined` = forget that slot). */
  setActiveBrushId(tool: BrushConsumerTool, brushId: string | undefined): void;

  // ── tuned ledger (per-tool, per-definition dialed snapshots) ──
  /**
   * The BRUSH account's tuned snapshot record — the legacy-compatibility
   * read surface from the era when one ledger was shared by every tool.
   * Stable ref between writes; per-tool reads go through `getTunedParams`.
   */
  readonly tunedParams: Record<string, BrushTunedParams>;
  /** Read one definition's tuned snapshot from the BRUSH account (legacy surface). */
  getTunedParams(brushId: string): BrushTunedParams | undefined;
  /** Read one definition's tuned snapshot from a tool's own account. An
   *  absent account entry means "never dialed in this tool" — readers fall
   *  back to the definition's factory defaults; there is NO cross-tool
   *  fallback (a brush tool dial must not bleed into eraser/retouch). */
  getTunedParams(tool: BrushConsumerTool, brushId: string): BrushTunedParams | undefined;
  /** Write/DELETE one definition's snapshot in the BRUSH account
   *  (`undefined` = drop the entry) — the legacy two-argument surface. */
  setTunedEntry(brushId: string, tuned: BrushTunedParams | undefined): void;
  /** Write/DELETE one definition's snapshot in a tool's own account
   *  (`undefined` = drop the entry). Writes never touch another tool's
   *  account: each posture dials its own copy of the same brush. */
  setTunedEntry(tool: BrushConsumerTool, brushId: string, tuned: BrushTunedParams | undefined): void;
  /**
   * Clear tuned overrides in one operation ("Reset all to defaults").
   * WITHOUT an argument the wipe covers EVERY tool's account: every brush —
   * builtin AND custom — falls back to its definition defaults in all three
   * postures and every "modified" dot turns off. WITH a `tools` argument
   * (one tool, or a list) the wipe narrows to the LISTED postures' OWN
   * accounts (the retouch panel names 'retouch'; the brush family's panel
   * names ['brush', 'eraser'] — its reset-all must not reach another
   * posture's dialed copies): unlisted postures keep theirs. ONLY the tuned
   * ledger is wiped in both forms: brush definitions (the custom library is
   * the user's asset) and the per-tool slot selections are untouched; panels
   * re-seed the ACTIVE brush's dials from its definition defaults
   * afterwards. Notify + persist ride the SAME channel as setTunedEntry.
   */
  clearAllTunedEntries(tools?: BrushConsumerTool | BrushConsumerTool[]): void;
}

// ─── Implementation ────────────────────────────────────────────────────────────

export function createBrushService(): BrushService {
  let hydrated = false;

  // Per-tool memory + tuned ledgers live HERE (no gesture-level consumer).
  // Replace on write so the object references stay stable between changes
  // (useSyncExternalStore snapshot contract).
  let activeSlotIds: Record<BrushConsumerTool, string | undefined> = {
    brush: undefined,
    eraser: undefined,
    retouch: undefined,
  };
  let tunedByTool: Record<BrushConsumerTool, Record<string, BrushTunedParams>> = {
    brush: {},
    eraser: {},
    retouch: {},
  };

  const listeners = new Set<() => void>();
  function notifyListeners(): void {
    for (const listener of listeners) listener();
  }

  /**
   * Discrete-action mutation channel (slot picks, custom-brush edits):
   * notify once and write the full record through immediately. A pick is a
   * single decisive user action — deferring it behind the debounce window
   * risks losing it to a fast tab close for no coalescing benefit.
   */
  function changed(): void {
    notifyListeners();
    if (!hydrated) return;
    writePersistRecord();
  }

  /**
   * Burstable mutation channel (tuned snapshots): notify immediately but
   * defer the IDB mirror into the trailing-debounce window.
   */
  function tunedChanged(): void {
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
   * "dirty" flag for the tuned lane; slot/library lanes land here directly.
   * Every write mirrors ALL ledgers (full record), so an immediate write
   * also covers whatever the pending window would have carried — the timer
   * is drained to keep an idle follow-up write from duplicating it.
   */
  function writePersistRecord(): void {
    if (persistTimer !== null) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    BrushDriver.setItem(BRUSH_LIBRARY_KEY, {
      custom: [...brushRegistry.customs],
      activeBrushIdByTool: { ...activeSlotIds },
      tunedByTool: {
        brush: { ...tunedByTool.brush },
        eraser: { ...tunedByTool.eraser },
        retouch: { ...tunedByTool.retouch },
      },
      // One-version write-compat mirror of the BRUSH account under the
      // legacy key (see BrushLibraryConfig.tunedParams).
      tunedParams: { ...tunedByTool.brush },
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

  /**
   * Migrate the persisted memory ledger into the per-tool slots. One rule
   * covers every historical shape: a NON-EMPTY per-tool map is the current
   * shape and each slot adopts its own entry (a missing retouch entry seeds
   * the factory default — the retouch posture postdates the map, so absence
   * means "never picked", not "inherit"); anything else (empty map, or the
   * legacy cross-tool lock) falls back to the shared id for brush + eraser,
   * while retouch ALWAYS seeds the parametric default — the legacy lock was
   * authored by painting postures, and a textured/ink legacy pick must never
   * silently become the clone stamp.
   */
  function migrateSlots(saved: BrushLibraryConfig | null | undefined): void {
    const savedMap = saved?.activeBrushIdByTool;
    if (savedMap && Object.keys(savedMap).length > 0) {
      activeSlotIds = {
        brush: savedMap.brush,
        eraser: savedMap.eraser,
        retouch: savedMap.retouch ?? DEFAULT_BRUSH_ID,
      };
      return;
    }
    const shared = saved?.activeBrushId;
    activeSlotIds = {
      brush: shared ?? DEFAULT_BRUSH_ID,
      eraser: shared ?? DEFAULT_BRUSH_ID,
      retouch: DEFAULT_BRUSH_ID,
    };
  }

  /**
   * Migrate the persisted tuned ledger into the per-tool accounts. The
   * pre-per-tool ledger was authored by the painting posture, so it lands in
   * the BRUSH account wholesale; the eraser/retouch accounts start EMPTY
   * (reads fall back to definition defaults — a fresh start per posture).
   */
  function migrateTuned(saved: BrushLibraryConfig | null | undefined): void {
    tunedByTool = {
      brush: saved?.tunedByTool?.brush ?? saved?.tunedParams ?? {},
      eraser: saved?.tunedByTool?.eraser ?? {},
      retouch: saved?.tunedByTool?.retouch ?? {},
    };
  }

  return {
    async hydrate(): Promise<void> {
      try {
        const saved = await BrushDriver.getItem<BrushLibraryConfig>(BRUSH_LIBRARY_KEY);
        brushRegistry.replaceAll(saved?.custom ?? []);
        migrateSlots(saved);
        migrateTuned(saved);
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
    resolveActiveBrushForTool: (tool) => brushRegistry.resolveActiveBrush(activeSlotIds[tool]),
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

    // ── memory ledger (one id PER tool) ──
    get activeBrushId() {
      return activeSlotIds.brush;
    },
    getActiveBrushId: (tool) => activeSlotIds[tool],
    setActiveBrushId: (tool, brushId) => {
      activeSlotIds = { ...activeSlotIds, [tool]: brushId };
      changed();
    },

    // ── tuned ledger (per-tool accounts) ──
    get tunedParams() {
      return tunedByTool.brush;
    },
    // Legacy two-argument surface → the BRUSH account; the tool-first form
    // addresses the tool's own account. Argument-shape discrimination: the
    // per-tool form always carries the brush id as the SECOND string.
    getTunedParams: (toolOrBrushId: string, brushId?: string) => {
      const tool = brushId !== undefined ? (toolOrBrushId as BrushConsumerTool) : 'brush';
      const id = brushId ?? toolOrBrushId;
      return tunedByTool[tool][id];
    },
    setTunedEntry: (
      toolOrBrushId: string,
      brushIdOrTuned: string | BrushTunedParams | undefined,
      tunedArg?: BrushTunedParams | undefined,
    ) => {
      // Legacy form: (brushId, tuned?) — the second argument is the snapshot
      // (or undefined for a delete). Per-tool form: (tool, brushId, tuned?).
      const legacy = typeof brushIdOrTuned !== 'string';
      const tool = legacy ? 'brush' : (toolOrBrushId as BrushConsumerTool);
      const brushId = legacy ? toolOrBrushId : brushIdOrTuned;
      const tuned = legacy ? brushIdOrTuned : tunedArg;
      const account = { ...tunedByTool[tool] };
      if (tuned === undefined) delete account[brushId];
      else account[brushId] = tuned;
      tunedByTool = { ...tunedByTool, [tool]: account };
      tunedChanged();
    },
    clearAllTunedEntries: (tools?: BrushConsumerTool | BrushConsumerTool[]) => {
      // Replace (not mutate) so useSyncExternalStore sees a new snapshot;
      // notify + persist ride the SAME channel as setTunedEntry. The no-tool
      // wipe covers every tool's account in one call (the full-ledger form;
      // no panel ships it anymore — both reset-alls are narrowed). A
      // narrowed wipe (one tool or a list) clears ONLY the listed postures'
      // own accounts: the brush panel names ['brush', 'eraser'] (the two
      // postures its crafts map to) so the retouch account's dialed copies
      // stay theirs, and per-tool isolation survives the reset.
      const wipeTools = tools
        ? Array.isArray(tools)
          ? tools
          : [tools]
        : CONSUMER_TOOLS;
      tunedByTool = {
        ...tunedByTool,
        ...Object.fromEntries(wipeTools.map((t) => [t, {}])),
      } as Record<BrushConsumerTool, Record<string, BrushTunedParams>>;
      tunedChanged();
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
