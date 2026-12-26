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

import { useReducer, useMemo, useRef, useCallback, useEffect } from 'react';
import {
  EditorData, EditorState, EditorAction, Layer, Frame, CameraState, UIConfig,
  BuiltPlugin, EditorShortcut, BuiltCommand, Dimensions, NormalizedState,
  EditorActions, EditorContextValue, GlobalHistoryState, LocalShape,
  InteractionSignalValue, ClipboardLayerMetadata, BitmapMask, BitmapMaskBatchOp,
  FrameExportResult, FrameUnpackPayload,
  FrameExportEncodePayload, FrameExportEncodeResult,
  ChoiceSwitchConfig, ChoiceResult,
  FilterCategory, FilterMask, LayerFilterParams,
} from '@opengpex/editor/core/types';
import { LayerUtils } from '@opengpex/editor/core/layer/utils';
import { initialState, editorReducer } from './reducer';
import { useVolatileState, createFastFacade } from './volatile';
import * as P from '@opengpex/editor/core/advanced/protocols';

/**
 * useEditorStore: Core state and action integration Hook
 * 
 * This Hook is the "engine" of the entire editor. It aggregates:
 * 1. State management (useReducer)
 * 2. Command interception and dispatching (Enhanced Dispatcher / Plugin Interceptors)
 * 3. Asset lifecycle sentinel (Asset Sentinel)
 * 4. Semantic action definition (Semantic Actions)
 * 5. High-frequency interaction fast-track reference (Volatile Refs)
 */
export function useEditorStore() {
  const [state, dispatch] = useReducer(editorReducer, initialState);

  // --- 1. Core Reference Management (Internal Refs) ---
  const isHydrated = useRef(false);
  const stateRef = useRef<EditorData>(state);
  const frameRef = useRef<Frame | null>(null);
  const layerRef = useRef<Layer | null>(null);
  const contextValueRef = useRef<EditorContextValue | null>(null);

  const {
    volatileRef,
    mutate: mutateVolatile,
    update: updateVolatile,
    commit: commitVolatile,
    reset: resetVolatile,
    cleanup: cleanupVolatile
  } = useVolatileState();

  // Volatile Interaction event bus: lightweight per-field listener map
  const viListenersRef = useRef(new Map<string, Set<() => void>>());
  const viNotify = useCallback((key: string) => {
    viListenersRef.current.get(key)?.forEach(fn => fn());
  }, []);

  // --- 2. Asset Sentinel Scheduler (Asset Sentinel) ---
  const syncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ASSET_CRITICAL_ACTIONS = useMemo<Set<EditorAction['type']>>(() => new Set([
    'ADD_LAYER', 'REMOVE_LAYERS', 'REMOVE_FRAME', 'CLEAR_ALL_DATA',
    'HISTORY_UNDO', 'HISTORY_REDO', 'HYDRATE', 'SET_HISTORY'
    /**
     * [Critical Architecture Warning] Do not add persistent storage operations to this set!
     * Reason: After GC (Garbage Collection) execution completes, state synchronization may be triggered.
     * If a synchronous action is included in this set, it will trigger an infinite loop: GC -> sync -> scheduleSync -> GC.
     *
     * [Perf Optimization 2026-08-13] Removed SIGNAL_COMMIT from this set.
     * SIGNAL_COMMIT fires on EVERY undoable command (including pure geometry ops like move/resize/rotate).
     * These geometry-only operations never change asset references, so triggering GC was wasteful.
     * Actual asset-changing operations are already covered by ADD_LAYER, REMOVE_LAYERS, UPDATE_LAYER
     * (with assetId changes), HISTORY_UNDO/REDO, HYDRATE, and SET_HISTORY.
     */
  ]), []);

  const scheduleAssetSync = useCallback((force = false) => {
    if (syncTimerRef.current) clearTimeout(syncTimerRef.current);
    syncTimerRef.current = setTimeout(() => {
      const ctx = contextValueRef.current;
      if (!ctx) return;
      // 💡 Directly call the gc of the underlying storage service for garbage collection, bypassing the command link dispatched by Action, to maintain the purity of background cleanup
      ctx.storage.gc(stateRef.current, force).catch(err => {
        console.error('[AssetSentinel] Background GC failed:', err);
      });
    }, 2000);
  }, []);

  // --- 3. Enhanced Dispatcher (Enhanced Dispatcher) ---
  const enhancedDispatch = useCallback((action: EditorAction) => {
    const currentState = stateRef.current;

    if (isHydrated.current) {
      // A. Plugin system broadcast (triggered asynchronously via microtask)
      queueMicrotask(() => {
        const context = contextValueRef.current;
        if (!context) return;

        context.plugins.getAllPlugins().forEach(p => {
          if (p.onAction) {
            try {
              p.onAction(action, currentState as unknown as EditorState, context.actions);
            } catch (err) {
              console.error(`Plugin ${p.uid} onAction failed:`, err);
            }
          }
        });
      });

      // B. Smart asset sentinel interception (Smart Asset Sentinel)
      let needsSync = ASSET_CRITICAL_ACTIONS.has(action.type);
      if (action.type === 'UPDATE_LAYER' && action.payload.patch?.assetId) {
        needsSync = true;
      }
      if (needsSync) {
        const force = action.type === 'REMOVE_FRAME' || action.type === 'CLEAR_ALL_DATA';
        scheduleAssetSync(force);
      }
      // Sanction the empty-index save this deletion will produce (see the
      // EMPTY-INDEX GUARD in StateStorage.save): removing the LAST frame (or
      // CLEAR_ALL_DATA) legitimately transitions the persisted index to zero.
      // The confirmed-dialog gating lives in the command layer; this is the
      // storage-side receipt that makes the transition writable.
      if (action.type === 'REMOVE_FRAME' && currentState.frames.order.length <= 1) {
        contextValueRef.current?.storage.authorizeEmptyIndexSave();
      } else if (action.type === 'CLEAR_ALL_DATA') {
        contextValueRef.current?.storage.authorizeEmptyIndexSave();
      }

      // C. [Architecture Fix] Fast-track Garbage Collection
      // The logic here is like Redux Middleware, ensuring that when slow-track data is deleted, fast-track shadows are removed synchronously.
      // Uses `cleanupVolatile` (flag-neutral), NOT `mutateVolatile`: GC is not a
      // user interaction. mutateVolatile would set interacting=true, and after
      // REMOVE_FRAME (with no following commit) that left the flag stuck true.
      if (action.type === 'REMOVE_LAYERS') {
        const { frameId, layerIds } = action.payload;
        cleanupVolatile(v => {
          layerIds.forEach(layerId => {
            delete v.buffered.layers[LayerUtils.getCompositeKey(frameId, layerId)];
          });
        });
      } else if (action.type === 'REMOVE_FRAME') {
        const { frameIds } = action.payload;
        cleanupVolatile(v => {
          frameIds.forEach(fId => {
            Object.keys(v.buffered.layers).forEach(key => {
              if (key.startsWith(`${fId}:`)) delete v.buffered.layers[key];
            });
            delete v.buffered.frames[fId];
          });
        });
      }
    }

    // D. [Unified Architecture Snapping Gateway]
    // confinement (LocalPolygon) needs no snapping for SET_CONFINEMENT / UPDATE_FRAME.
    // canvasClipBox (LocalShape) snapping is handled at the SET_CANVAS_CLIP_BOX level
    // if needed in the future. For now, pass all actions through unmodified.
    dispatch(action);
  }, [scheduleAssetSync, ASSET_CRITICAL_ACTIONS, cleanupVolatile]);

  const confirmResolverRef = useRef<((val: boolean) => void) | null>(null);
  const choiceResolverRef = useRef<((val: string | ChoiceResult | null) => void) | null>(null);

  // --- 4. Semantic Action Definition (Semantic Actions) ---
  const actions: EditorActions = useMemo(() => {
    /**
     * executeCommand: Central command dispatcher.
     *
     * @param id       - Registered command ID (e.g. 'adv.layer.merge.host')
     * @param payload  - Business payload forwarded to command.execute()
     * @param options  - Runtime dispatch options:
     *   • noundo: When true, suppresses the pre-execution SIGNAL_COMMIT even if
     *     the command declares `undoable: true`. This allows callers inside an
     *     interaction transaction (e.g. peel commit/cancel) to invoke a normally-
     *     undoable command without creating an additional undo checkpoint.
     *     The command's static `undoable` declaration remains the *default*
     *     behaviour; `noundo` is a per-call override controlled by the caller
     *     who owns the broader transaction context.
     */
    const executeCommand = <P = unknown, R = unknown>(id: string, payload?: P, options?: { noundo?: boolean }): R => {
      const currentStore = stateRef.current;
      const context = contextValueRef.current;
      if (!context) return undefined as R;

      // Helper function: construct context under a specific plugin scope
      const createScopedContext = (pluginUid: string, initialConfig?: Record<string, unknown>): EditorContextValue => {
        return {
          ...context,
          scoped: {
            selfConfig: {
              ...(initialConfig || {}),
              ...(currentStore.pluginConfig[pluginUid] || {}),
            },
            setSelfConfig: (patch: Record<string, unknown>) => {
              context.actions.updatePluginConfig(pluginUid, patch);
            },
            getSignal: <T = boolean>(key: string, defaultValue?: T): T => {
              const targetKey = key.startsWith(pluginUid) ? key : `${pluginUid}.${key}`;
              return context.state.getStateSignal(targetKey, defaultValue);
            },
            setSignal: (key: string, value: InteractionSignalValue) => {
              const targetKey = key.startsWith(pluginUid) ? key : `${pluginUid}.${key}`;
              context.actions.setStateSignal(targetKey, value);
            },
            toggleSignal: (key: string) => {
              const targetKey = key.startsWith(pluginUid) ? key : `${pluginUid}.${key}`;
              context.actions.toggleStateSignal(targetKey);
            },
            setBusy: (busy: boolean) => {
              context.plugins.setBusy(pluginUid, busy);
            }
          }
        };
      };

      // 1. Command interceptors (Interceptors)
      const allPlugins = context.plugins.getAllPlugins();
      if (allPlugins) {
        for (const plugin of allPlugins) {
          const commandInterceptor = plugin.interceptors?.command;
          if (commandInterceptor?.beforeExecute) {
            if (id.startsWith('adv.')) continue;
            try {
              const scopedContext = createScopedContext(plugin.uid, plugin.initialConfig);
              const isConsumed = commandInterceptor.beforeExecute(id, scopedContext);
              if (isConsumed === true) return undefined as R;
            } catch (error) {
              console.error(`[OpenGPEX Error] Interceptor Failed in Plugin ${plugin.uid}:`, error);
            }
          }
        }
      }

      // 2. Default execution logic
      const command = context.plugins.getCommand(id);
      if (command) {
        if (command.undoable && !options?.noundo && currentStore.activeFrameId) {
          dispatch({ type: 'SIGNAL_COMMIT', payload: { frameId: currentStore.activeFrameId } });
        }

        const allPlugins = context.plugins.getAllPlugins();
        const owningPlugin = allPlugins.find(p =>
          p.commands?.some(cmd => cmd.uid === id)
        );

        const scopedContext = owningPlugin
          ? createScopedContext(owningPlugin.uid, owningPlugin.initialConfig)
          : context;

        try {
          return command.execute(scopedContext, payload as never) as R;
        } catch (error) {
          console.error(`[OpenGPEX Error] Command Execution Failed (${id}):`, error);
          // Graceful degradation: prevents crashes from bubbling up and causing React or Zustand to be unmounted entirely. If there is a toast, it can be popped here.
          return undefined as R;
        }
      }
      return undefined as R;
    };

    /**
     * settleOutgoingPeel — the frame-switch peel guard (Phase 2 P2-3).
     *
     * A peel session lives in `frame.drafts['peel']` of the frame it was
     * started on, so navigating away must not carry an UNDECIDED session
     * across frames: every frame switch fires a settle(COMMIT) for the
     * outgoing frame first (work-preserving — the fragment is baked into a
     * regular layer and the hole becomes a permanent removable mask, both
     * one undo step away; a silent DISCARD here would destroy user work on
     * mere navigation).
     *
     * Fire-and-forget by design: settle is mode-agnostic and every write it
     * eventually performs is keyed by the outgoing frame's id (captured in
     * the command context before the switch dispatch), so the async bake
     * lands on the old frame even after SWITCH_FRAME has flushed. The
     * dispatch is UNCONDITIONAL: with no undecided session the command is a
     * zero-cost no-op ("callers never need to know what happened before
     * they arrived"), and a commit already in flight is voided by the
     * settle lock, never queued. The core does not read the session record
     * itself — the record is plugin-owned domain knowledge
     * (ClipOverlay/commands/session.ts); dispatch is by protocol id only.
     */
    const settleOutgoingPeel = (): void => {
      const currentStore = stateRef.current;
      const outgoingId = currentStore.activeFrameId;
      if (!outgoingId) return;
      if (!currentStore.frames.byId[outgoingId]) return;
      // The id literal is the plugin-owned peel protocol's settle command
      // (ClipOverlay/commands/protocols.ts is the single source of truth); the
      // core cannot import plugin modules, so the global id string is the
      // contract — the registry resolves it via the declared-id fallback.
      void executeCommand('cmd.peel.settle', { mode: 'commit' });
    };

    const frameActions = {
      addFrame: (frame: Frame, switchFrame = true) => {
        const currentStore = stateRef.current;
        // [Defensive Programming: Idempotent Defense Line]
        // - If the artboard to be added or activated is already the currently active artboard, intercept and return directly; never execute reset and subsequent dispatch.
        // - This significantly optimizes React rendering performance under high-frequency interactions/redraws, and fundamentally eliminates the risk of history stack clearing due to repeated state synchronization or side effect backflow.
        if (currentStore.activeFrameId === frame.id) return;
        if (switchFrame) {
          settleOutgoingPeel();
          resetVolatile();
        }
        if (currentStore.activeFrameId) {
          enhancedDispatch({ type: 'SIGNAL_COMMIT', payload: { frameId: currentStore.activeFrameId } });
        }
        enhancedDispatch({ type: 'ADD_FRAME', payload: { frame, switchFrame } });
      },
      switchFrame: (id: string) => {
        const currentStore = stateRef.current;
        // [Defensive Programming: Idempotent Defense Line]
        // If the target frame is already the currently active artboard, immediately return idempotently to prevent repeated SIGNAL_COMMIT from wiping out the Redo stack.
        if (currentStore.activeFrameId === id) return;
        settleOutgoingPeel();
        resetVolatile();
        if (currentStore.activeFrameId) {
          enhancedDispatch({ type: 'SIGNAL_COMMIT', payload: { frameId: currentStore.activeFrameId } });
        }
        enhancedDispatch({ type: 'SWITCH_FRAME', payload: id });
      },
      updateFrame: (id: string, patch: Partial<Frame>) => enhancedDispatch({ type: 'UPDATE_FRAME', payload: { id, patch } }),
      removeFrame: (frameIds: string[], nextActiveFrameId: string | null) => {
        const currentStore = stateRef.current;
        // The guard only fires when the currently active frame SURVIVES the
        // removal but loses focus: a removed frame dies together with its
        // session record, and staying on the same frame keeps the session
        // undecided on purpose.
        const survivesButSwitches =
          currentStore.activeFrameId !== null &&
          !frameIds.includes(currentStore.activeFrameId) &&
          nextActiveFrameId !== currentStore.activeFrameId;
        if (survivesButSwitches) settleOutgoingPeel();
        resetVolatile();
        enhancedDispatch({ type: 'REMOVE_FRAME', payload: { frameIds, nextActiveFrameId } });
      },
      reorderFrames: (oldIndex: number, newIndex: number) => enhancedDispatch({ type: 'REORDER_FRAMES', payload: { oldIndex, newIndex } }),
      setFrames: (frames: Frame[] | NormalizedState<Frame>) => {
        const payload = Array.isArray(frames)
          ? { byId: Object.fromEntries(frames.map(f => [f.id, f])), order: frames.map(f => f.id) }
          : frames;
        enhancedDispatch({ type: 'SET_FRAMES', payload });
      },
      setCanvasClipBox: (frameId: string, clipBox: LocalShape) => enhancedDispatch({ type: 'SET_CANVAS_CLIP_BOX', payload: { frameId, clipBox } }),

      setImageAspect: (frameId: string, aspect: number | undefined) => enhancedDispatch({ type: 'SET_IMAGE_ASPECT', payload: { frameId, aspect } }),
      setCanvasAspect: (frameId: string, aspect: number | undefined) => enhancedDispatch({ type: 'SET_CANVAS_ASPECT', payload: { frameId, aspect } }),
      updateCamera: (frameId: string, camera: CameraState) => enhancedDispatch({ type: 'UPDATE_CAMERA', payload: { frameId, camera } }),
    };
    const layerActions = {
      addLayers: (frameId: string, layers: Layer[], index?: number) => {
        enhancedDispatch({ type: 'ADD_LAYER', payload: { frameId, layers, index } });
      },
      updateLayer: (frameId: string, layerId: string, patch: Partial<Layer>) => {
        enhancedDispatch({ type: 'UPDATE_LAYER', payload: { frameId, layerId, patch } });
      },
      batchUpdateLayers: (frameId: string, patches: Record<string, Partial<Layer>>) => {
        enhancedDispatch({ type: 'BATCH_UPDATE_LAYER', payload: { frameId, patches } });
      },
      removeLayers: (frameId: string, layerIds: string[], nextActiveLayerId?: string | null) =>
        enhancedDispatch({
          type: 'REMOVE_LAYERS',
          payload: { frameId, layerIds, nextActiveLayerId }
        }),
      reorderLayers: (frameId: string, oldIndex: number, newIndex: number) =>
        enhancedDispatch({ type: 'REORDER_LAYERS', payload: { frameId, oldIndex, newIndex } }),
      setLayers: (frameId: string, layers: Layer[], movedIds?: string[]) => {
        enhancedDispatch({ type: 'SET_LAYERS', payload: { frameId, layers, movedIds } });
      },
      setActiveLayer: (frameId: string, layerId: string | null) => {
        enhancedDispatch({ type: 'SET_ACTIVE_LAYER', payload: { frameId, layerId } });
      },
    };
    const uiActions = {
      updateUI: (patch: Partial<UIConfig>) => enhancedDispatch({ type: 'UPDATE_UI', payload: patch }),
      updateViewSize: (size: { w: number; h: number }) => enhancedDispatch({ type: 'UPDATE_VIEW_SIZE', payload: size }),
      setInteraction: (patch: Partial<EditorData['interaction']>) => enhancedDispatch({ type: 'SET_INTERACTION', payload: patch }),
      setActiveEdit: (focus: EditorData['interaction']['activeEdit']) => {
        const current = stateRef.current.interaction;
        if (focus === null && current.activeEdit?.returnTool) {
          const rt = current.activeEdit.returnTool;
          enhancedDispatch({
            type: 'SET_INTERACTION',
            payload: {
              activeEdit: null,
              interactionMode: rt.mode,
              activeTool: rt,
              ...(rt.signalKey && rt.signalValue !== undefined
                ? { signals: { [rt.signalKey]: rt.signalValue } }
                : {}),
            },
          });
          return;
        }
        const nextPayload =
          focus?.boundMode && current.interactionMode !== focus.boundMode
            ? { activeEdit: focus, interactionMode: focus.boundMode }
            : { activeEdit: focus };
        enhancedDispatch({ type: 'SET_INTERACTION', payload: nextPayload });
      },
      setStateSignal: (key: string, value: InteractionSignalValue) => enhancedDispatch({ type: 'SET_INTERACTION', payload: { signals: { [key]: value } } }),
      toggleStateSignal: (key: string) => enhancedDispatch({ type: 'TOGGLE_INTERACTION_SIGNAL', payload: key }),
      withSignal: async <T>(key: string, task: () => Promise<T>): Promise<T> => {
        enhancedDispatch({ type: 'SET_INTERACTION', payload: { signals: { [key]: true } } });
        try {
          return await task();
        } finally {
          enhancedDispatch({ type: 'SET_INTERACTION', payload: { signals: { [key]: false } } });
        }
      },
      notifyHUD: (message: string, type: 'info' | 'success' | 'error' = 'info', subtitle?: string) => {
        enhancedDispatch({ type: 'SET_INTERACTION', payload: { hud: { message, type, subtitle } } });
      },
      askConfirm: (title: string, message: string, type: 'info' | 'danger' | 'warning' = 'info', variant: 'square' | 'rect' = 'square') => {
        return new Promise<boolean>((resolve) => {
          confirmResolverRef.current = resolve;
          enhancedDispatch({ type: 'SHOW_CONFIRM', payload: { title, message, type, variant } });
        });
      },
      confirm: (val: boolean) => {
        if (confirmResolverRef.current) {
          confirmResolverRef.current(val);
          confirmResolverRef.current = null;
        }
        enhancedDispatch({ type: 'HIDE_CONFIRM' });
      },
      askChoice: ((
        title: string,
        options: Array<{ id: string; label: string; description?: string; icon?: string; iconGradient?: string; primary?: boolean }>,
        helpText?: string,
        switchConfig?: ChoiceSwitchConfig,
      ) => {
        return new Promise<string | ChoiceResult | null>((resolve) => {
          choiceResolverRef.current = (result: string | ChoiceResult | null) => {
            if (switchConfig) {
              if (result === null) resolve(null);
              else if (typeof result === 'string') resolve({ id: result, switchValue: switchConfig.defaultValue ?? false });
              else resolve(result);
            } else {
              if (result === null) resolve(null);
              else if (typeof result === 'string') resolve(result);
              else resolve(result.id);
            }
          };
          enhancedDispatch({ type: 'SHOW_CHOICE', payload: { title, options, helpText, switchConfig } });
        });
      }) as EditorActions['askChoice'],
      resolveChoice: (val: string | ChoiceResult | null) => {
        if (choiceResolverRef.current) {
          choiceResolverRef.current(val);
          choiceResolverRef.current = null;
        }
        enhancedDispatch({ type: 'HIDE_CHOICE' });
      },
    };

    const pluginActions = {
      registerPlugin: (plugin: BuiltPlugin) => {
        const ctx = contextValueRef.current;
        if (ctx) ctx.plugins.registerPlugin(plugin);

        // Automatically initialize default values of registered signals into the
        // state machine — but ONLY for signals that have no current value yet.
        //
        // [Bug fix 2026-06-23] Previously this branch unconditionally wrote
        // `sig.defaultValue` over whatever was already in `state.interaction.signals[uid]`.
        // That broke any flow in which a plugin gets re-registered after the
        // user has already changed a signal:
        //   • React Strict Mode double-mount on first render
        //   • HMR re-evaluating the plugin module
        //   • Any conditional unmount+remount of the host component (e.g.
        //     ClipOptions briefly unmounting due to a parent re-render around
        //     re-canvas toggle) would slam SIGNAL_CLIP_TOOL back to 'rect',
        //     even though the user had just selected pathellipse / lasso / wand.
        //
        // The user-visible symptom that motivated this fix: select pathellipse →
        // switch to lasso → click re-canvas → press Esc → toolbar reverts to
        // 'rect' even though the on-canvas selection is still the ellipse.
        //
        // Correct semantics: defaults are *initial* values, not *reset* values.
        // Use the existing value if present; only fall back to defaultValue
        // when the slot is genuinely uninitialised.
        if (plugin.signals) {
          const currentSignals = stateRef.current.interaction.signals;
          const initialSignals: Record<string, InteractionSignalValue> = {};
          let hasNewSignals = false;
          plugin.signals.forEach(sig => {
            const key = sig.uid;
            if (currentSignals[key] === undefined) {
              initialSignals[key] = sig.defaultValue;
              hasNewSignals = true;
            }
          });
          if (hasNewSignals) {
            enhancedDispatch({ type: 'SET_INTERACTION', payload: { signals: initialSignals } });
          }
        }


        if (plugin.initialConfig) {
          enhancedDispatch({ type: 'INIT_PLUGIN_CONFIG', payload: { pluginId: plugin.uid, initialConfig: plugin.initialConfig } });
        }
      },
      unregisterPlugin: (id: string) => {
        const ctx = contextValueRef.current;
        if (ctx) ctx.plugins.unregisterPlugin(id);
      },
      updatePluginConfig: (pluginId: string, patch: Record<string, unknown>) => enhancedDispatch({ type: 'UPDATE_PLUGIN_CONFIG', payload: { pluginId, patch } }),
      getPluginConfig: (pluginId: string) => stateRef.current.pluginConfig[pluginId] as Record<string, unknown> | undefined,
      registerShortcut: (shortcut: EditorShortcut) => {
        const ctx = contextValueRef.current;
        if (ctx) ctx.plugins.registerShortcut(shortcut);
      },
      unregisterShortcut: (id: string) => {
        const ctx = contextValueRef.current;
        if (ctx) ctx.plugins.unregisterShortcut(id);
      },
      registerCommand: (command: BuiltCommand) => {
        const ctx = contextValueRef.current;
        if (ctx) ctx.plugins.registerCommand(command);
      },
    };

    // Helper: Create advanced command rich reference object (AdvCommandRef)
    // Both name and shortcutLabel are dynamically obtained from the plugins service, avoiding hardcoded redundancy
    //
    // Each advRef exposes two execution paths:
    //   • execute(...)        — normal dispatch, respects the command's `undoable` declaration
    //   • execute.noundo(...) — suppresses SIGNAL_COMMIT for this call, even if command is undoable.
    //                           Use inside interaction transactions (e.g. peel commit/cancel) where
    //                           the outer gesture already owns the undo boundary.
    /* eslint-disable react-hooks/refs */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    function advRef(cmdId: string, executor: (...args: any[]) => any) {
      // Attach .noundo() as a property on the execute function itself.
      // This gives callers a fluent API: `cmd.execute.noundo(payload)`
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const execute: any = (...args: unknown[]) => executor(...args);
      execute.noundo = (...args: unknown[]) => executeCommand(cmdId, args[0], { noundo: true });

      return {
        id: cmdId,
        get name() {
          const ctx = contextValueRef.current;
          return ctx?.plugins.getCommand(cmdId)?.name || cmdId;
        },
        get shortcutLabel() {
          const ctx = contextValueRef.current;
          return ctx ? ctx.plugins.getShortcutLabel(cmdId, true) : '';
        },
        execute,
      };
    }

    const advActions = {
      adv: {
        viewport: {
          transform: {
            rotate: advRef(P.ADV_VIEWPORT_ROTATE, (payload: { direction: 'left' | 'right' }) => executeCommand(P.ADV_VIEWPORT_ROTATE, payload)),
            rotateLeft: advRef(P.ADV_VIEWPORT_ROTATE_LEFT, () => executeCommand(P.ADV_VIEWPORT_ROTATE_LEFT)),
            rotateRight: advRef(P.ADV_VIEWPORT_ROTATE_RIGHT, () => executeCommand(P.ADV_VIEWPORT_ROTATE_RIGHT)),
            flip: advRef(P.ADV_VIEWPORT_FLIP, (payload: { direction: 'horizontal' | 'vertical' }) => executeCommand(P.ADV_VIEWPORT_FLIP, payload)),
            flipH: advRef(P.ADV_VIEWPORT_FLIP_H, () => executeCommand(P.ADV_VIEWPORT_FLIP_H)),
            flipV: advRef(P.ADV_VIEWPORT_FLIP_V, () => executeCommand(P.ADV_VIEWPORT_FLIP_V)),
            reset: advRef(P.ADV_VIEWPORT_RESET, () => executeCommand(P.ADV_VIEWPORT_RESET)),
            straighten: advRef(P.ADV_VIEWPORT_STRAIGHTEN, (payload: { thetaDeg: number }) => executeCommand(P.ADV_VIEWPORT_STRAIGHTEN, payload)),
          },
          translate: {
            fit: advRef(P.ADV_VIEWPORT_FIT, () => executeCommand(P.ADV_VIEWPORT_FIT)),
            actualSize: advRef(P.ADV_VIEWPORT_ACTUAL, () => executeCommand(P.ADV_VIEWPORT_ACTUAL)),
            zoom: advRef(P.ADV_VIEWPORT_ZOOM, (k: number) => executeCommand(P.ADV_VIEWPORT_ZOOM, k)),
          },
        },
        gpex: {
          pack: advRef(P.ADV_GPEX_PACK, (frame: Frame) => executeCommand<Frame, Promise<FrameExportResult>>(P.ADV_GPEX_PACK, frame)),
          unpack: advRef(P.ADV_GPEX_UNPACK, (payload: FrameUnpackPayload) => executeCommand<unknown, Promise<Frame>>(P.ADV_GPEX_UNPACK, payload)),
        },
        frame: {
          create: {
            trunk: advRef(P.ADV_FRAME_TRUNK, (payload: { source: File | string; switchFrame?: boolean; extra?: Record<string, unknown> }) => executeCommand<unknown, Promise<string>>(P.ADV_FRAME_TRUNK, payload)),
            branch: {
              fromFile: advRef(P.ADV_FRAME_BRANCH_FILE, (payload: { source: File; extra?: Record<string, unknown> }) => executeCommand<{ source: File; extra?: Record<string, unknown> }, Promise<string | undefined>>(P.ADV_FRAME_BRANCH_FILE, payload)),
              fromSelection: advRef(P.ADV_FRAME_BRANCH_CROP, () => executeCommand<void, Promise<string | undefined>>(P.ADV_FRAME_BRANCH_CROP)),
            },
          },
          revert: advRef(P.ADV_FRAME_REVERT, () => executeCommand(P.ADV_FRAME_REVERT)),
          remove: advRef(P.ADV_FRAME_REMOVE, (id?: string) => executeCommand(P.ADV_FRAME_REMOVE, id)),
          setDraft: advRef(P.ADV_FRAME_SET_DRAFT, (payload: { frameId: string; toolId: string; payload: unknown }) => executeCommand(P.ADV_FRAME_SET_DRAFT, payload)),
          gpex: {
            pack: advRef(P.ADV_GPEX_PACK, (frame: Frame) => executeCommand<Frame, Promise<FrameExportResult>>(P.ADV_GPEX_PACK, frame)),
            unpack: advRef(P.ADV_GPEX_UNPACK, (payload: FrameUnpackPayload) => executeCommand<unknown, Promise<Frame>>(P.ADV_GPEX_UNPACK, payload)),
          },
          export: {
            encode: advRef(P.ADV_FRAME_EXPORT_ENCODE, (payload: FrameExportEncodePayload) =>
              executeCommand<FrameExportEncodePayload, Promise<FrameExportEncodeResult>>(P.ADV_FRAME_EXPORT_ENCODE, payload)),
          },
          resize: {
            resizeCanvas: advRef(P.ADV_FRAME_RESIZE_CANVAS, () => executeCommand(P.ADV_FRAME_RESIZE_CANVAS)),
            resample: advRef(P.ADV_FRAME_RESAMPLE, (payload: { targetDim: Dimensions; dpi?: number }) => executeCommand<{ targetDim: Dimensions; dpi?: number }, Promise<void>>(P.ADV_FRAME_RESAMPLE, payload)),
            replace: advRef(P.ADV_FRAME_REPLACE, (payload: { source: File; dpi?: number }) => executeCommand<{ source: File; dpi?: number }, Promise<void>>(P.ADV_FRAME_REPLACE, payload)),
          },
        },
        layer: {
          toggle: {
            all: advRef(P.ADV_LAYER_TOGGLE_ALL, () => {
              const frameId = stateRef.current.activeFrameId;
              if (frameId) executeCommand(P.ADV_LAYER_TOGGLE_ALL, { frameId });
            }),
            others: advRef(P.ADV_LAYER_TOGGLE_OTHERS, (activeLayerId: string) => {
              const frameId = stateRef.current.activeFrameId;
              if (frameId) executeCommand(P.ADV_LAYER_TOGGLE_OTHERS, { frameId, activeLayerId });
            }),
          },
          clip: {
            cut: advRef(P.ADV_LAYER_CLIP_CUT, (payload?: { keepClipBoxAfter?: boolean }) => executeCommand(P.ADV_LAYER_CLIP_CUT, payload)),
            copy: advRef(P.ADV_LAYER_CLIP_COPY, () => executeCommand(P.ADV_LAYER_CLIP_COPY, undefined)),
            paste: advRef(P.ADV_LAYER_CLIP_PASTE, (payload?: ClipboardLayerMetadata | { e?: ClipboardEvent } | undefined) => executeCommand(P.ADV_LAYER_CLIP_PASTE, payload)),
            drill: advRef(P.ADV_LAYER_CLIP_DRILL, () => executeCommand(P.ADV_LAYER_CLIP_DRILL, undefined)),
            toMask: advRef(P.ADV_LAYER_CLIP_TO_MASK, (payload?: { layerId?: string }) => executeCommand<{ layerId?: string } | undefined, Promise<void>>(P.ADV_LAYER_CLIP_TO_MASK, payload)),
          },
          cmdj: {
            copy: advRef(P.ADV_LAYER_CMDJ_COPY, (payload?: { keepClipBoxAfter?: boolean }) => executeCommand(P.ADV_LAYER_CMDJ_COPY, payload)),
            cut: advRef(P.ADV_LAYER_CMDJ_CUT, (payload?: { keepClipBoxAfter?: boolean }) => executeCommand(P.ADV_LAYER_CMDJ_CUT, payload)),
          },
          mask: {
            toggle: advRef(P.ADV_LAYER_MASK_TOGGLE, (payload: { layerId: string; maskId: string; frameId?: string }) => executeCommand(P.ADV_LAYER_MASK_TOGGLE, payload)),
            invert: advRef(P.ADV_LAYER_MASK_INVERT, (payload: { layerId: string; frameId?: string }) => executeCommand(P.ADV_LAYER_MASK_INVERT, payload)),
            remove: advRef(P.ADV_LAYER_MASK_REMOVE, (payload: { layerId: string; maskId: string; frameId?: string }) => executeCommand(P.ADV_LAYER_MASK_REMOVE, payload)),
            clearAll: advRef(P.ADV_LAYER_MASK_CLEAR, (payload: { layerId: string; frameId?: string }) => executeCommand(P.ADV_LAYER_MASK_CLEAR, payload)),
          },
          bitmapMask: {
            add: advRef(P.ADV_LAYER_BITMAP_MASK_ADD, (payload: { frameId?: string; layerId: string; assetId: string; bounds: LocalShape['rect']; hard?: boolean; inverted?: boolean; painted?: boolean }) => executeCommand(P.ADV_LAYER_BITMAP_MASK_ADD, payload)),
            update: advRef(P.ADV_LAYER_BITMAP_MASK_UPDATE, (payload: { frameId?: string; layerId: string; maskId: string; patch: Partial<BitmapMask> }) => executeCommand(P.ADV_LAYER_BITMAP_MASK_UPDATE, payload)),
            applyBatch: advRef(P.ADV_LAYER_BITMAP_MASK_APPLY_BATCH, (payload: { frameId?: string; layerId: string; ops: BitmapMaskBatchOp[] }) => executeCommand(P.ADV_LAYER_BITMAP_MASK_APPLY_BATCH, payload)),
            toggle: advRef(P.ADV_LAYER_BITMAP_MASK_TOGGLE, (payload: { frameId?: string; layerId: string; maskId: string }) => executeCommand(P.ADV_LAYER_BITMAP_MASK_TOGGLE, payload)),
            remove: advRef(P.ADV_LAYER_BITMAP_MASK_REMOVE, (payload: { frameId?: string; layerId: string; maskId: string }) => executeCommand(P.ADV_LAYER_BITMAP_MASK_REMOVE, payload)),
            clearAll: advRef(P.ADV_LAYER_BITMAP_MASK_CLEAR, (payload: { frameId?: string; layerId: string }) => executeCommand(P.ADV_LAYER_BITMAP_MASK_CLEAR, payload)),
          },
          clipMask: {
            toggle: advRef(P.ADV_LAYER_CLIP_MASK_TOGGLE, (payload?: { frameId?: string; layerIds?: string[] }) => executeCommand(P.ADV_LAYER_CLIP_MASK_TOGGLE, payload)),
            releaseGroup: advRef(P.ADV_LAYER_CLIP_MASK_RELEASE_GROUP, (payload?: { frameId?: string; layerId?: string }) => executeCommand(P.ADV_LAYER_CLIP_MASK_RELEASE_GROUP, payload)),
          },
          adjustMask: {
            toggle: advRef(P.ADV_LAYER_ADJUST_MASK_TOGGLE, (payload: { frameId?: string; layerId: string; maskId: string }) => executeCommand(P.ADV_LAYER_ADJUST_MASK_TOGGLE, payload)),
            remove: advRef(P.ADV_LAYER_ADJUST_MASK_REMOVE, (payload: { frameId?: string; layerId: string; maskId: string }) => executeCommand(P.ADV_LAYER_ADJUST_MASK_REMOVE, payload)),
            removeAll: advRef(P.ADV_LAYER_ADJUST_MASK_REMOVE_ALL, (payload: { layerId: string }) => executeCommand(P.ADV_LAYER_ADJUST_MASK_REMOVE_ALL, payload)),
          },
          effect: {
            toggle: advRef(P.ADV_LAYER_EFFECT_TOGGLE, (payload: { frameId?: string; layerId: string; instanceId: string; enabled: boolean }) => executeCommand(P.ADV_LAYER_EFFECT_TOGGLE, payload)),
          },
          filter: {
            add: advRef(P.ADV_LAYER_FILTER_ADD, (payload: { layerId: string; category: FilterCategory; params?: Partial<LayerFilterParams>; enabled?: boolean }) => executeCommand(P.ADV_LAYER_FILTER_ADD, payload)),
            setMask: advRef(P.ADV_LAYER_FILTER_SET_MASK, (payload: { layerId: string; instanceId?: string; mask: FilterMask; category?: FilterCategory; params?: Partial<LayerFilterParams>; enabled?: boolean }) => executeCommand(P.ADV_LAYER_FILTER_SET_MASK, payload)),
            updateParams: advRef(P.ADV_LAYER_FILTER_UPDATE_PARAMS, (payload: { layerId: string; instanceId: string; params: Partial<LayerFilterParams> }) => executeCommand(P.ADV_LAYER_FILTER_UPDATE_PARAMS, payload)),
            toggle: advRef(P.ADV_LAYER_FILTER_TOGGLE, (payload: { layerId: string; instanceId: string; enabled?: boolean }) => executeCommand(P.ADV_LAYER_FILTER_TOGGLE, payload)),
            remove: advRef(P.ADV_LAYER_FILTER_REMOVE, (payload: { layerId: string; instanceId: string }) => executeCommand(P.ADV_LAYER_FILTER_REMOVE, payload)),
            removeAll: advRef(P.ADV_LAYER_FILTER_REMOVE_ALL, (payload: { layerId: string }) => executeCommand(P.ADV_LAYER_FILTER_REMOVE_ALL, payload)),
          },
          merge: {
            down: advRef(P.ADV_LAYER_MERGE_DOWN, () => executeCommand(P.ADV_LAYER_MERGE_DOWN)),
            visible: advRef(P.ADV_LAYER_MERGE_VISIBLE, () => executeCommand(P.ADV_LAYER_MERGE_VISIBLE)),
            rasterize: advRef(P.ADV_LAYER_MERGE_RASTERIZE, (payload: { layerId?: string }) => executeCommand(P.ADV_LAYER_MERGE_RASTERIZE, payload)),
            rasterizeGroup: advRef(P.ADV_LAYER_MERGE_RASTERIZE_GROUP, (payload: { groupId?: string }) => executeCommand(P.ADV_LAYER_MERGE_RASTERIZE_GROUP, payload)),
            mergeGroupDown: advRef(P.ADV_LAYER_MERGE_GROUP_DOWN, (payload: { groupId?: string }) => executeCommand(P.ADV_LAYER_MERGE_GROUP_DOWN, payload)),
            back: advRef(P.ADV_LAYER_MERGE_BACK, (payload: { layerId?: string }) => executeCommand(P.ADV_LAYER_MERGE_BACK, payload)),
            selected: advRef(P.ADV_LAYER_MERGE_SELECTED, (payload: { layerIds: string[] }) => executeCommand(P.ADV_LAYER_MERGE_SELECTED, payload)),
          },
        },
        system: {
          assets: {
            sync: advRef(P.ADV_ASSET_SYNC, (payload?: { force?: boolean }) => executeCommand(P.ADV_ASSET_SYNC, payload)),
          },
        },
      }
    };

    const fastActions = {
      fast: createFastFacade({
        volatileRef,
        stateRef,
        mutateVolatile,
        resetVolatile,
        dispatch: enhancedDispatch,
        notify: viNotify,
        listenersRef: viListenersRef,
      }),
    };

    return {
      executeCommand,
      ...frameActions,
      ...layerActions,
      ...uiActions,
      ...pluginActions,
      ...advActions,
      ...fastActions,
      updateStorageStats: () => { enhancedDispatch({ type: 'SET_STORAGE_USAGE', payload: { totalBytes: 0, blobCount: 0 } }); },
      setHistory: (history: GlobalHistoryState) => enhancedDispatch({ type: 'SET_HISTORY', payload: history }),
      resetHistory: () => enhancedDispatch({ type: 'HISTORY_RESET' }),
      replaceFrame: (frameId: string, frame: Frame) => enhancedDispatch({ type: 'REPLACE_FRAME', payload: { frameId, frame } }),
      history: {
        // Single ledger: every undoable change — including tool drafts on
        // frame.drafts — flows through the per-frame history, so undo/redo
        // need no per-tool takeover or fence.
        undo: () => enhancedDispatch({ type: 'HISTORY_UNDO' }),
        redo: () => enhancedDispatch({ type: 'HISTORY_REDO' }),
        purge: () => enhancedDispatch({ type: 'SET_HISTORY', payload: { byFrameId: {} } }),
        /**
         * commitCheckpoint: establish the history checkpoint AT the current
         * frame state, recording one step that reverts to the previous
         * checkpoint. This is the session-commit bookend for writers that
         * mutate Redux directly (the inline text editing session): their
         * interim edits sit ABOVE a stale checkpoint (one from BEFORE the
         * layer existed), so the next undoable command's baseline diff spans
         * the whole creation — one undo then reverted the entire layer
         * instead of just that command's change. This dispatches the same
         * SIGNAL_COMMIT the undoable-command wrapper performs, but AFTER the
         * raw session write has landed instead of before a command executes.
         */
        commitCheckpoint: (frameId: string) =>
          enhancedDispatch({ type: 'SIGNAL_COMMIT', payload: { frameId } }),
        /**
         * mark / rewindTo: the session-cancel pair for undo steps recorded
         * inside a session scope. `mark` snapshots the current past length;
         * `rewindTo` drops every step recorded after that mark (the undo
         * stack is a linear patch chain, so steps whose surrounding states
         * were replaced by an out-of-band restore must be dropped, not kept).
         * The caller restores state itself and rebases the checkpoint with
         * `commitCheckpoint` if needed.
         */
        mark: (frameId: string) =>
          stateRef.current.history.byFrameId[frameId]?.past.length ?? 0,
        rewindTo: (frameId: string, pastLength: number) =>
          enhancedDispatch({ type: 'HISTORY_TRUNCATE', payload: { frameId, pastLength } }),
        canUndo: () => {
          const s = stateRef.current;
          const frameId = s.activeFrameId;
          const h = (frameId && s.history.byFrameId[frameId]) || { past: [], future: [], checkpoint: null };
          // O(1) reference-equality tail test: since undo/redo re-base the
          // checkpoint on the restored frame, a checkpoint that is NOT the
          // current frame object proves unsolicited writes exist above the
          // last boundary (a pending tail that the next undo would fold).
          // Plain camera/viewport writes also swap the frame reference, so
          // the button may light up for a harmless no-op — accepted. This
          // must NOT be mirrored into canRedo: a camera write would
          // wrongly gray out a live redo chain there.
          return h.past.length > 0 || (!!h.checkpoint && s.frames.byId[frameId!] !== h.checkpoint);
        },
        canRedo: () => {
          const s = stateRef.current;
          const frameId = s.activeFrameId;
          const h = (frameId && s.history.byFrameId[frameId]) || { past: [], future: [], checkpoint: null };
          return h.future.length > 0;
        },
      },
      clearAllData: () => { resetVolatile(); enhancedDispatch({ type: 'CLEAR_ALL_DATA' }); },
      mutateVolatile,
      updateVolatile,
      commitVolatile,
      resetVolatile,
    };
  }, [enhancedDispatch, mutateVolatile, updateVolatile, commitVolatile, resetVolatile, volatileRef, viNotify]);

  // --- 5. State Synchronization and Facade ---
  const activeFrame = useMemo<Frame | null>(() =>
    state.activeFrameId ? state.frames.byId[state.activeFrameId] || null : null,
    [state.frames, state.activeFrameId]
  );

  const activeLayer = useMemo<Layer | null>(() =>
    (activeFrame && activeFrame.activeLayerId) ? activeFrame.layers.byId[activeFrame.activeLayerId] || null : null,
    [activeFrame]
  );

  const stateFacade = useMemo<EditorState>(() => ({
    ...state,
    getStateSignal: <T = boolean>(key: string, defaultValue?: T): T => {
      const val = state.interaction.signals[key];
      return (val !== undefined ? val : (defaultValue ?? (false as unknown as T))) as T;
    }
  }), [state]);

  useEffect(() => {
    stateRef.current = state;
    frameRef.current = activeFrame;
    layerRef.current = activeLayer;
  }, [state, activeFrame, activeLayer]);

  // HUD auto-dismiss is handled at the GlobalUI layer so that hovering the
  // notification can freeze it and delay dismissal until the pointer leaves.

  // Exposed interface
  return {
    state: stateFacade,
    dispatch: enhancedDispatch,
    actions,
    activeFrame,
    activeLayer,
    volatileRef,
    contextValueRef, // Used in index.tsx to mount contextValue
    isHydrated,      // Used in index.tsx for state synchronization
  };
}
