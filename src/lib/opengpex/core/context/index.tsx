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

"use client";

/* eslint-disable react-hooks/refs */
/* eslint-disable react-hooks/immutability */

import { brushService } from '../brush/service';
import React, {
  createContext,
  useContext,
  useMemo,
  ReactNode,
  useEffect,
  useRef,
  useCallback,
  useSyncExternalStore,
} from "react";
import {
  EditorContextValue,
  EditorStateContextValue,
  EditorServiceContextValue,
  BuiltPlugin,
  CommandInstance,
  InteractionSignalValue,
  VolatileInteraction,
  Layer,
  Frame,
} from "@opengpex/editor/core/types";
import { createAssetService } from "@opengpex/editor/core/storage/asset/AssetService";
import { createStateStorage } from "@opengpex/editor/core/storage/state/StateStorage";
import { runV1MigrationAndHealing } from "@opengpex/editor/core/helpers/migrator/v1t2";

import { useEditorStore } from "@opengpex/editor/core/state/useEditorStore";
import { createGeometryService } from "@opengpex/editor/core/geometry";
import { createPixelFacade, WorkerBridge } from "@opengpex/editor/core/engine";
import { createLayerService } from "@opengpex/editor/core/layer";
import { createClipboardService } from "@opengpex/editor/core/clipboard/ClipboardService";
import {
  useLayerSync as useCoreLayerSync,
  useViewportSync as useCoreViewportSync,
  useOverlayRotationSync as useCoreOverlayRotationSync,
} from "@opengpex/editor/core/motion/hooks/animation";
import { createPluginService } from "@opengpex/editor/core/plugin";
import { createFileService } from "@opengpex/editor/core/files";
import { createFontService } from "@opengpex/editor/core/fonts";
import { CORE_VERSION } from "@opengpex/editor/core/plugin/version";
import { presets } from "@opengpex/editor/core/helpers/preferences";
import { ensureBuiltinTipsReady } from "@opengpex/editor/core/brush/tip-assets";
import { ensureBuiltinTexturesReady } from "@opengpex/editor/core/brush/texture-assets";
import "../../index.css";

export * from "@opengpex/editor/core/state/volatile";

/* ==========================================================================
   SECTION 1: Context Declarations
   ========================================================================== */

/**
 * EditorContext: Global editor context
 * Uses a separate static/dynamic context architecture to optimize high-frequency re-rendering performance:
 * - EditorStateContext: Contains the high-frequency changing Reducer State (e.g., activeFrame, activeLayer).
 * - EditorServiceContext: Contains singleton static services and facades (does not trigger React re-rendering).
 */
export const EditorStateContext = createContext<
  EditorStateContextValue | undefined
>(undefined);
export const EditorServiceContext = createContext<
  EditorServiceContextValue | undefined
>(undefined);

// Local environment context of the plug-in, used to locate the currently rendering plug-in instance
export const PluginContext = createContext<BuiltPlugin | null>(null);

/* ==========================================================================
   SECTION 2: Core EditorProvider Component
   ========================================================================== */

export function EditorProvider({ children }: { children: ReactNode }) {
  // 1. Integration of core state and logic (Zustand / Reducer Store)
  const {
    state,
    dispatch,
    actions,
    activeFrame,
    activeLayer,
    volatileRef,
    contextValueRef,
    isHydrated,
  } = useEditorStore();

  // 2. Initialization of pure static singleton services (does not re-render with any state, unique within the lifecycle)
  const geometry = useMemo(() => createGeometryService(), []);
  const assets = useMemo(() => createAssetService(), []);
  // WorkerBridge for engine pixel pipeline (main↔worker transport)
  const bridge = useMemo(
    () => new WorkerBridge(new Worker(new URL('../engine/worker/entry.worker.ts', import.meta.url), { type: 'module' })),
    [],
  );
  // FileService no longer depends on PixelService — construct it first so it can
  // be injected into PixelFacade for cold-recovery (`files.recover`).
  const files = useMemo(() => createFileService(assets), [assets]);
  // v2 PixelFacade — replaces createPixelService (engine integration)
  const pixels = useMemo(
    () => createPixelFacade({ geometry, assets, bridge, files }),
    [geometry, assets, bridge, files],
  );
  const layers = useMemo(
    () => createLayerService(geometry, pixels, assets, actions, () => state),
    [geometry, pixels, assets, actions, state],
  );
  const plugins = useMemo(() => createPluginService(), []);
  // Persist only real per-plugin overrides, not seeded source defaults — lets
  // changes to a plugin's initialConfig take effect on reload (resolver read lazily at save time).
  const storage = useMemo(
    () => createStateStorage(assets, () =>
      Object.fromEntries(
        plugins.getAllPlugins().map((p) => [p.uid, p.initialConfig ?? {}]),
      ),
    ),
    [assets, plugins],
  );
  const clipboard = useMemo(() => createClipboardService(), []);

  // Latest-instance holder for the auto-save effect: an HMR rebuild of the
  // service chain (it roots at `assets`) swaps the `storage` reference, and
  // re-arming the save effect on that reference churn alone would fire a
  // pointless save. The ref always holds the CURRENT instance; the effect
  // below re-arms only on real state changes.
  const storageRef = useRef(storage);
  storageRef.current = storage;

  const fonts = useMemo(() => createFontService(), []);
  const brushes = brushService;

  // 3. Construct split static/dynamic context values
  const stateContextValue = useMemo(
    () => ({
      state,
      activeFrame,
      activeLayer,
    }),
    [state, activeFrame, activeLayer],
  );

  const serviceContextValue = useMemo(
    () => ({
      actions,
      geometry,
      pixels,
      layers,
      assets,
      files,
      storage,
      clipboard,
      plugins,
      fonts,
      brushes,
      volatileRef,
      coreVersion: CORE_VERSION,
    }),
    [
      actions,
      geometry,
      pixels,
      layers,
      assets,
      files,
      storage,
      clipboard,
      plugins,
      fonts,
      brushes,
      volatileRef,
    ],
  );

  // Synchronize context reference to ensure internal Store logic can access the complete Facade
  contextValueRef.current = {
    ...stateContextValue,
    ...serviceContextValue,
  } as EditorContextValue;



  // 4. Environment-side side effects (Environment Side Effects)

  // 4.0 AssetService ↔ Engine cache wiring is now fully internal to createPixelFacade.
  // PixelFacade calls assets.setCallbacks() during construction (synchronous, no race window).
  // See the `Wire AssetService lifecycle` block in core/engine/PixelFacade.ts.

  // 4.1 Core bootstrapping and persistent recovery (Bootstrap & Hydration)
  const sysCommandsRegistered = useRef(false);
  useEffect(() => {
    // Registered only during the migration window so the browser warns before
    // closing the tab mid-migration (healing is deliberately NOT covered —
    // its flag guarantees a retry on next boot).
    const preventUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };

    async function init() {
      let savedState: Awaited<ReturnType<typeof storage.restore>> = null;
      let restoreFailed = false;

      actions.setStateSignal("core.bootStage", "checking");

      try {
        await runV1MigrationAndHealing((stage) => {
          if (stage === "migrating") {
            actions.setStateSignal("core.bootStage", "migrating");
            window.addEventListener("beforeunload", preventUnload);
          }
          // 'healing' intentionally does not switch the stage — the Workspace
          // maps it onto the migrating subtitle as a defensive fallback.
        });
      } catch (err) {
        // Defensive only: v1t2 swallows its own errors internally, so this
        // path is effectively unreachable. Migration failure is non-fatal
        // and retries automatically on next boot.
        console.warn("[EditorProvider] Migration non-fatal error:", err);
      } finally {
        window.removeEventListener("beforeunload", preventUnload);
      }

      actions.setStateSignal("core.bootStage", "restoring");

      try {
        savedState = await Promise.race([
          storage.restore(),
          new Promise<null>((_, reject) =>
            setTimeout(() => reject(new Error("RESTORE_TIMEOUT")), presets.get('RESTORE_TIMEOUT_MS'))
          ),
        ]);
      } catch (err) {
        const isTimeout = err instanceof Error && err.message === "RESTORE_TIMEOUT";
        console.warn(
          isTimeout
            ? "[EditorProvider] IndexedDB restore timed out. Loading empty workspace."
            : "[EditorProvider] State restore failed. Loading empty workspace.",
          err,
        );
        savedState = null;
        restoreFailed = true;
      }

      actions.setStateSignal("core.bootStage", "finalizing");

      if (savedState) {
        dispatch({ type: "HYDRATE", payload: savedState });
      } else {
        dispatch({ type: "SET_LOADED", payload: true });
        // If restore failed (timeout/error), set a state signal so the UI can show
        // retry/restart options and auto-save is blocked from overwriting IndexedDB data.
        if (restoreFailed) {
          actions.setStateSignal("core.restoreTimedOut", true);
        }
      }

      isHydrated.current = true;

      // Brush library hydration: the service owns its OWN IndexedDB store
      // (global user asset — deliberately NOT pluginConfig, which is
      // document-level state). Fire-and-forget, fonts-pattern.
      brushes.hydrate().catch((e) => {
        console.warn("[EditorProvider] Brush library hydration failed (non-fatal):", e);
      });

      // Builtin brush-tip prewarm (single authoritative bootstrap). The dab
      // stamp engines (Brush / Eraser / Retouch overlays) read the decoded tip
      // bitmap SYNCHRONOUSLY through `tipBitmapPeek` when a stroke session is
      // constructed, so the decode must already be warm at the first gesture —
      // a prewarm fired at the gesture itself always loses that race (PNG
      // encode → blob → asset register → createImageBitmap is several async
      // hops against an already-running synchronous pointer chain) and the
      // ENTIRE first stroke silently falls back to the analytic stamp. Editor
      // startup is the one place the assets service and the gesture layer are
      // guaranteed cold together; the per-gesture calls in the overlays stay
      // only as idempotent best-effort fallbacks. (The GPU dab preview reads
      // the same decoded cache directly — DabBrushRenderer imports
      // `tipBitmapPeek` — so no renderer-side registration is needed here.)
      //
      // Scope note: only BUILTIN tips are covered here. When user-imported
      // `kind: 'bitmap'` brushes arrive, their persisted `tipAssetId`s must
      // get the same one-shot decode prewarm (via `tipBitmapCpu`) once brush
      // hydration completes and whenever the active brush switches, or their
      // first stroke after a page refresh repeats this exact race. At that
      // point this module graduates from a deterministic builtin cache to a
      // real service (user-owned persistent tip state): provider-instantiated
      // alongside BrushService with hydrate/prewarm/registration, while
      // renderer-side reads stay a narrow resolver function on the contexts
      // (the `resolveLutView` shape) — never a service object in the render
      // path.
      ensureBuiltinTipsReady(assets).catch((e) => {
        console.warn("[EditorProvider] Builtin brush-tip prewarm failed (non-fatal):", e);
      });

      // Builtin pattern-tile prewarm (the dab engine's texture combine): the
      // SAME race shape as the tip prewarm above — the dab renderers read the
      // decoded pattern bitmap SYNCHRONOUSLY through `textureBitmapPeek` every
      // frame, so the decode must already be warm at the first gesture. A miss
      // here is graceful (the renderers degrade that frame to the 1x1 white
      // identity texture), but prewarming at startup keeps even the first
      // textured stroke faithful. The per-gesture call stays as an idempotent
      // best-effort fallback, mirroring the tip lifecycle.
      ensureBuiltinTexturesReady(assets).catch((e) => {
        console.warn("[EditorProvider] Builtin brush-texture prewarm failed (non-fatal):", e);
      });

      // Font hydration: restore cached fonts from IndexedDB (non-blocking, fire-and-forget)
      fonts.hydrate().catch((e) => {
        console.warn("[EditorProvider] Font hydration failed (non-fatal):", e);
      });

      // Register advanced system global commands
      if (!sysCommandsRegistered.current) {
        sysCommandsRegistered.current = true;
        import("../advanced").then(({ registerAdvancedCommands }) => {
          const ctx = contextValueRef.current;
          if (!ctx) return;

          registerAdvancedCommands(ctx.actions);
        });
      }
    }
    init();
  }, [dispatch, actions, isHydrated, contextValueRef, storage, fonts, brushes, assets]);

  // 4.2 Auto-save debouncing (Auto-Save)
  // SAFETY: If restoreTimedOut signal is set, do NOT auto-save the empty state —
  // this prevents overwriting the user's actual data still in IndexedDB.
  // The signal is cleared only by explicit user action ("Start Fresh" button on LandingPage).
  useEffect(() => {
    if (!state.isLoaded || !isHydrated.current) return;
    if (state.getStateSignal("core.restoreTimedOut", false)) return;
    const timer = setTimeout(() => storageRef.current.save(state), 200);
    return () => clearTimeout(timer);
  }, [state, isHydrated]);

  // 4.3 Browser global behavior correction (Environmental Fixes)
  useEffect(() => {
    const handleGlobalWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) e.preventDefault();
    };

    const handleGlobalPaste = (e: ClipboardEvent) => {
      const ctx = contextValueRef.current;
      if (!ctx) return;
      // Block paste when restore timed out — user must explicitly choose retry/restart
      if (ctx.state.getStateSignal("core.restoreTimedOut", false)) return;
      // Allow paste even without activeFrame — the paste command handles
      // creating a new frame from clipboard when no frame is open.
      ctx.actions.adv.layer.clip.paste.execute({ e });
    };

    document.addEventListener("wheel", handleGlobalWheel, { passive: false });
    document.addEventListener("paste", handleGlobalPaste);

    return () => {
      document.removeEventListener("wheel", handleGlobalWheel);
      document.removeEventListener("paste", handleGlobalPaste);
      pixels.image.clearCache();
    };
  }, [pixels.image, contextValueRef]);

  // 4.4 Deferred-persist close guard (beforeunload)
  // While a paint stroke's background WebP encode is still in flight, the last
  // strokes' bytes exist ONLY in memory — IndexedDB does not hold them yet, so
  // a silent close would lose user pixels. The guard is registered once
  // (assets is a mount-stable singleton) and probes the live pending-persist
  // set at close time, so it costs nothing outside the deferred window.
  // Note: this is the browser-standard beforeunload prompt — the browser owns
  // the dialog text and it cannot be customized.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const guardPendingPersists = (e: BeforeUnloadEvent) => {
      // The deferred-encode window means IndexedDB may not yet hold the last
      // strokes' bytes — block the silent close so the browser can ask the user.
      if (assets.hasPendingPersists()) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", guardPendingPersists);
    return () => window.removeEventListener("beforeunload", guardPendingPersists);
  }, [assets]);

  return (
    <EditorServiceContext.Provider value={serviceContextValue}>
      <EditorStateContext.Provider value={stateContextValue}>
        {children}
      </EditorStateContext.Provider>
    </EditorServiceContext.Provider>
  );
}

/* ==========================================================================
   SECTION 3: Static Service Hooks (ReadOnly & Non-Reactive)
   ========================================================================== */

/**
 * useEditorServices: Gets static editor services/command bus (components calling this hook do not re-render due to state changes)
 *
 * [Reference Stability Guarantee]
 * The reference to the `actions` property in the returned object is stable (will not be rebuilt due to changes in other services in the context).
 * This means plug-in developers can safely put `actions` in the useEffect/useCallback dependency arrays,
 * without triggering an infinite loop. This is not a hack, but because actions themselves are pure command dispatchers,
 * whose behavior indirectly accesses the latest context via refs, equivalent to Redux's dispatch reference stability contract.
 */
export function useEditorServices() {
  const context = useContext(EditorServiceContext);
  const pluginScope = useContext(PluginContext);

  if (!context)
    throw new Error("useEditorServices must be used within EditorProvider");

  // Maintain reference to the latest context, used for scope resolution to access plugins service
  const contextRef = useRef(context);
  contextRef.current = context;

  // Create a stable scoped executeCommand (only depends on pluginScope?.uid, unchanged after mounting)
  const scopedExecuteCommand = useMemo(() => {
    return <P = unknown, R = unknown>(id: string, payload?: P, options?: { noundo?: boolean }): R => {
      const ctx = contextRef.current!;
      const uid = pluginScope?.uid;
      const targetId = (uid && ctx.plugins.getCommand(id))
        ? id
        : `${uid || ""}.${id}`;
      return ctx.actions.executeCommand(targetId, payload, options);
    };
  }, [pluginScope?.uid]);

  // Stable scoped actions object: base actions (from useEditorStore, stable) + scoped executeCommand (stable)
  const scopedActions = useMemo(
    () => ({
      ...context.actions,
      executeCommand: scopedExecuteCommand,
    }),
    [context.actions, scopedExecuteCommand],
  );

  // Return the scoped service object
  // Note: the outer object may be rebuilt due to context changes (e.g., when geometry or other services update),
  // but the result.actions reference is always stable — this is the design intent.
  const scopedService = useMemo(
    () => ({
      ...context,
      actions: scopedActions,
    }),
    [context, scopedActions],
  );

  // No plug-in scope -> directly return context (where actions is already a stable reference from useEditorStore)
  if (!pluginScope) return context;

  return scopedService;
}

/**
 * usePluginCommands: Gets all available execution commands in the current plug-in scope (automatically derives short ID names and injects the fid closure)
 */
export function usePluginCommands<
  T extends Record<
    string,
    { execute: (payload: never) => unknown; readonly shortcutLabel: string }
  > = Record<string, CommandInstance<unknown, unknown>>,
>(): T {
  const scope = useContext(PluginContext);
  const { actions, plugins } = useEditorServices();

  return useMemo(() => {
    if (!scope || !scope.commands) return {} as T;

    const commandMap = {} as Record<
      string,
      {
        execute: (payload?: unknown) => unknown;
        readonly shortcutLabel: string;
      }
    >;

    scope.commands.forEach((cmd) => {
      const fullId = cmd.id;

      // 1. Tokenize cmd.id by delimiters (., -, _) and filter out empty characters
      const words = fullId.split(/[._-]/).filter(Boolean);

      // 2. Remove "cmd" from the beginning (case-insensitive, if present)
      if (words.length > 0 && words[0].toLowerCase() === "cmd") {
        words.shift();
      }

      // 3. Assemble into camelCase and append "Cmd" suffix
      const camelId =
        words.length > 0
          ? words
              .map((word, index) =>
                index === 0
                  ? word.toLowerCase()
                  : word.charAt(0).toUpperCase() + word.slice(1),
              )
              .join("")
          : "cmd";
      const cmdKey = `${camelId}Cmd`;

      const commandObj = {
        execute: (payload?: unknown) => {
          return actions.executeCommand(cmd.uid, payload);
        },
        get name() {
          return plugins.getCommand(cmd.uid)?.name || cmd.id;
        },
        get shortcutLabel() {
          return plugins.getShortcutLabel(cmd.uid, true);
        },
      };

      commandMap[fullId] = commandObj;
      commandMap[cmdKey] = commandObj;
    });

    return commandMap as unknown as T;
  }, [scope, actions, plugins]);
}

/**
 * usePluginSignals: Gets all available signals in the current plug-in scope.
 *
 * Automatically derives shorthand camelCase names (e.g. "signal.status" →
 * statusSignal) and links namespace key-value pairs.
 *
 * Design: The returned signalMap is structurally stable (only rebuilt when
 * the plugin scope changes — i.e. plugin registration/unregistration, which
 * is extremely rare at runtime). Each signal controller's `.value` getter
 * reads from a `stateRef` that always holds the latest editor state, avoiding
 * the stale-read problem that occurs when useMemo captures an old `state`
 * snapshot in its closure.
 *
 * Why useRef instead of useMemo([state]):
 *   - Prevents "flash of default value" when a command dispatches
 *     SET_INTERACTION (updating state.interaction.signals) but the React
 *     render hasn't committed yet — the getter reads the latest state via ref.
 *   - Eliminates unnecessary signalMap rebuilds on every state change
 *     (previously useMemo's `state` dep caused re-creation every render).
 *   - The signalMap reference stays stable, preventing cascading re-renders
 *     in consuming components.
 */
export function usePluginSignals<
  T extends Record<
    string,
    {
      value: InteractionSignalValue;
      set: (val: InteractionSignalValue) => void;
    }
  > = Record<
    string,
    {
      value: InteractionSignalValue;
      set: (val: InteractionSignalValue) => void;
    }
  >,
>(): T {
  const scope = useContext(PluginContext);
  const { state } = useEditorState();
  const { actions } = useEditorServices();

  // Always hold the latest state in a ref so that signal getters
  // never read stale values from a previous render's closure.
  const stateRef = useRef(state);
  stateRef.current = state;

  // Also keep actions ref stable for the setter closures.
  const actionsRef = useRef(actions);
  actionsRef.current = actions;

  // SignalMap is only rebuilt when `scope` changes (plugin register/unregister).
  // Individual signal values are read lazily via the getter → stateRef pattern.
  return useMemo(() => {
    if (!scope || !scope.signals) return {} as T;

    const signalMap = {} as Record<
      string,
      {
        value: InteractionSignalValue;
        set: (val: InteractionSignalValue) => void;
      }
    >;

    scope.signals.forEach((sig) => {
      const fullId = sig.uid;

      // 1. Tokenize sig.id by delimiters (., -, _) and filter out empty characters
      const words = sig.id.split(/[._-]/).filter(Boolean);

      // 2. Remove "signal" from the beginning (case-insensitive, if present)
      if (words.length > 0 && words[0].toLowerCase() === "signal") {
        words.shift();
      }

      // 3. Assemble into camelCase and append "Signal" suffix as key name
      const camelName =
        words.length > 0
          ? words
              .map((word, index) =>
                index === 0
                  ? word.toLowerCase()
                  : word.charAt(0).toUpperCase() + word.slice(1),
              )
              .join("")
          : "signal";
      const sigKey = `${camelName}Signal`;

      const controller = {
        get value() {
          // Read from stateRef to always get the latest committed state,
          // even if this getter is accessed before React re-renders with
          // the updated state object.
          return stateRef.current.getStateSignal(fullId, sig.defaultValue);
        },
        set: (val: InteractionSignalValue) => {
          actionsRef.current.setStateSignal(fullId, val);
        },
      };

      signalMap[sig.id] = controller;
      signalMap[sigKey] = controller;
    });

    return signalMap as unknown as T;
  }, [scope]);
}

export function usePluginList(): BuiltPlugin[] {
  const { plugins } = useEditorServices();

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      return plugins.subscribe(onStoreChange);
    },
    [plugins],
  );

  const getSnapshot = useCallback(() => {
    return plugins.getAllPlugins();
  }, [plugins]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * usePluginSelfBusy: Gets the busy status of the current plugin scope reactively.
 */
export function usePluginSelfBusy(): boolean {
  const scope = useContext(PluginContext);
  const { plugins } = useEditorServices();

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      return plugins.subscribe(onStoreChange);
    },
    [plugins],
  );

  const getSnapshot = useCallback(() => {
    if (!scope?.uid) return false;
    return plugins.isBusy(scope.uid);
  }, [plugins, scope]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}


/* ==========================================================================
   SECTION 4: Dynamic Runtime State Hooks (Reactive Subscriptions)
   ========================================================================== */

/**
 * useEditorState: Subscribes and gets the current active viewport, active layer, and the editor's full Reducer State
 */
export function useEditorState() {
  const context = useContext(EditorStateContext);
  const pluginScope = useContext(PluginContext);

  if (!context)
    throw new Error("useEditorState must be used within EditorProvider");

  return useMemo(() => {
    if (!pluginScope) return context;

    return {
      ...context,
      getSignal: <T = boolean,>(key: string, defaultValue?: T): T => {
        const targetKey = key.startsWith(pluginScope.uid)
          ? key
          : `${pluginScope.uid}.${key}`;
        return context.state.getStateSignal(targetKey, defaultValue);
      },
    };
  }, [context, pluginScope]);
}

/**
 * useBlockingPromptOpen: Reports whether a blocking prompt band overlay
 * (FancyChoice / FancyConfirm at the PROMPT seat, 4800) is currently open.
 *
 * Surfaces rendered at the NOTIFICATION seat (4810) — one step ABOVE the
 * prompt band — use this to defer to an open prompt: a progress or status HUD
 * left visible while the user is being asked a question would paint directly
 * on top of the dialog. The suppression rule is priority-based ("a blocking
 * question outranks progress feedback"), NOT a claim that background work is
 * paused, so it stays correct for future surfaces whose work genuinely
 * continues in parallel (e.g. background download progress).
 *
 * Scope: PROMPT band only. DIALOG-band modals (4020) are deliberately NOT
 * detected — the z-index spec guarantees transient error notifications stay
 * visible above dialogs, and a blanket gate here would break that contract.
 * Any future DIALOG-band suppression is a separate, per-surface decision.
 *
 * Render-time gating only: callers must keep their underlying state intact so
 * the surface reappears on its own once the prompt resolves.
 */
export function useBlockingPromptOpen(): boolean {
  const { state } = useEditorState();
  return !!state.choice?.isVisible || !!state.confirm?.isVisible;
}

/**
 * usePluginConfig: Explicitly gets the dynamic configuration for a specific plug-in ID
 * @param pluginId Unique identifier of the plug-in (uid)
 */
export function usePluginConfig<T>(
  pluginId: string,
): [T, (patch: Partial<T>) => void] {
  const { state } = useEditorState();
  const { actions } = useEditorServices();
  const pluginList = usePluginList();

  const config = useMemo(() => {
    const plugin = pluginList.find((p) => p.uid === pluginId);
    const resolvedId = plugin ? plugin.uid : pluginId;
    return {
      ...(plugin?.initialConfig || {}),
      ...(state.pluginConfig[resolvedId] || {}),
    } as T;
  }, [pluginList, state.pluginConfig, pluginId]);

  const setConfig = (patch: Partial<T>) => {
    const plugin = pluginList.find((p) => p.uid === pluginId);
    const resolvedId = plugin ? plugin.uid : pluginId;
    actions.updatePluginConfig(resolvedId, patch);
  };

  return [config, setConfig];
}

/**
 * usePluginSelfConfig: Gets the dynamic configuration in the component's own plug-in scope (zero-argument, supports adaptive Context resolution)
 */
export function usePluginSelfConfig<T>(): [T, (patch: Partial<T>) => void] {
  const scope = useContext(PluginContext);
  if (!scope?.uid) {
    throw new Error(
      "usePluginSelfConfig was called outside of a PluginContext Provider.",
    );
  }
  return usePluginConfig<T>(scope.uid);
}

/**
 * usePluginResource: Unified resource reference Hook
 * Inside a plug-in, use this Hook to reference resource files (images, fonts, docs, etc.) in the plug-in directory.
 * No need to worry about whether running on static or dynamic track, the framework automatically adapts the path.
 *
 * @param relativePath - Resource path relative to the plug-in root directory, e.g., 'media/icon.png' or 'docs/help.pdf'
 * @returns Full URL that can be directly used in attributes like <img src>
 *
 * @example
 * ```tsx
 * const icon = usePluginResource('icons/logo.svg');
 * return <img src={icon} />;
 * ```
 */
export function usePluginResource(relativePath: string): string {
  const scope = useContext(PluginContext);
  if (!scope) {
    throw new Error("usePluginResource must be called within a plugin component (PluginContext Provider).");
  }
  // Use _folderName (injected by registry/init) for serve API path resolution
  const folderName = (scope as unknown as { _folderName?: string })._folderName || scope.uid;
  return `/api/plugins/serve/${folderName}/${relativePath}`;
}

/* ==========================================================================
   SECTION 5: Motion & Sync Master Hooks (Context Aware)
   ========================================================================== */

export function useLayerSync(
  ref: React.RefObject<HTMLElement | null>,
  layer: Layer,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  extraVars?: Record<string, any>,
) {
  const { volatileRef } = useEditorServices();
  return useCoreLayerSync(ref, layer, volatileRef, extraVars);
}

export function useViewportSync(
  stageRef: React.RefObject<HTMLElement | null>,
  artboardRef: React.RefObject<HTMLElement | null>,
  frame: Frame,
) {
  const { volatileRef } = useEditorServices();
  return useCoreViewportSync(stageRef, artboardRef, frame, volatileRef);
}

export function useOverlayRotationSync(
  ref: React.RefObject<HTMLElement | null>,
  frame: Frame | null,
) {
  return useCoreOverlayRotationSync(ref, frame);
}

/* ==========================================================================
   SECTION 6: Volatile Interaction Hooks (Fast-Track Subscriptions)
   ========================================================================== */

/**
 * useVolatileInteraction: Subscribe to a specific field of the Volatile Interaction Store.
 * Only triggers a re-render when the subscribed field changes — NOT on every state update.
 *
 * This is the recommended way to read high-frequency interaction data
 * (hover, cursor, HUD) in React components without causing global re-renders.
 *
 * With the optional `derive` function, the hook returns a per-subscriber
 * DERIVED snapshot instead of the raw field value. useSyncExternalStore
 * compares snapshot values per hook instance, so with a shared key only the
 * subscribers whose derived value actually flips re-render — this is how many
 * components can subscribe to one field (e.g. `hoveredLayerId`) while a change
 * costs renders only for the few whose view of it changed. The derive must be
 * a pure function of the field value (plus stable locals): an impure or
 * constantly-varying derive would make React treat the snapshot as changed on
 * every pass. The snapshot must never be a freshly-built object/array —
 * booleans, strings, and numbers compare by value.
 *
 * @example
 * ```tsx
 * const hoveredId = useVolatileInteraction('hoveredLayerId');
 * const cursor = useVolatileInteraction('resolvedCursor');
 * // Derived: only this row re-renders when its own hover boolean flips.
 * const isHovered = useVolatileInteraction('hoveredLayerId', (v) => v === layerId);
 * ```
 *
 */
export function useVolatileInteraction<K extends keyof VolatileInteraction>(
  key: K,
): VolatileInteraction[K];
export function useVolatileInteraction<K extends keyof VolatileInteraction, T>(
  key: K,
  derive: (value: VolatileInteraction[K]) => T,
): T;
export function useVolatileInteraction<K extends keyof VolatileInteraction, T>(
  key: K,
  derive?: (value: VolatileInteraction[K]) => T,
) {
  const { actions, volatileRef } = useEditorServices();

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      return actions.fast.subscribeInteraction(key, onStoreChange);
    },
    [actions, key],
  );

  const getSnapshot = useCallback(() => {
    const value = volatileRef.current.interaction[key];
    return derive ? derive(value) : value;
  }, [volatileRef, key, derive]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
