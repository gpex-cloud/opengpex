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

import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { useEditorState, useEditorServices, usePluginConfig, useVolatileInteraction } from '@opengpex/editor/core/context';
import { useFastSync } from '@opengpex/editor/core/state/volatile';
import { RETOUCH_MODE_DESCRIPTORS } from './stroke/modes';
import { exportCloneSources, getCloneOriginFor, getCloneSourceFor, restoreCloneSource, subscribeCloneSource } from './stroke/clone/cloneSource';
import { clearCloneSourceFor, hasCloneSourceFor } from './stroke/clone/cloneSource';
import { useRetouchCursorFastSync } from './useFastSync';
import { CraftContainerAPI } from '../../drawers/CraftContainer/protocols';
import { RETOUCH_SIZE_PRESETS } from './paramSpecs';
import { RetouchOverlayAPI, type RetouchOverlayConfig } from './protocols';
import {
  LEGACY_CRAFT_DRAWER_CONFIG_KEY,
  resolveRetouchConfig,
  type LegacyRetouchFields,
} from './panel/useRetouchPanel';
import { normalizeRetouchMode, type RetouchMode } from './stroke/types';
import { findLastPaintedApplication } from '@opengpex/editor/core/layer/filters';
import type { FilterCategory, Layer, MaskTintTransientTarget } from '@opengpex/editor/core/types';

// ─── useRetouchOverlayState ─────────────────────────────────────────────────────

/**
 * useRetouchOverlayState: Hook for RetouchOverlay main component state
 *
 * Manages cursor hiding (base cursor 'none'), Escape exit, and Tab / Shift+Tab
 * retouch mode cycling while in mosaic mode. Returns whether in active mosaic mode.
 */
export function useRetouchOverlayState() {
  const { state, activeFrame } = useEditorState();
  const { actions } = useEditorServices();

  const activeCraft =
    (state.interaction.signals[CraftContainerAPI.signals.activeCraft] as
      | string
      | null
      | undefined) ?? null;
  const isRetouchMode = activeCraft === 'retouch';

  // Registers the 'none' base cursor so the DOM circle replaces the system
  // cursor; unregistering is owner-scoped to this tool.
  useEffect(() => {
    if (!isRetouchMode) return;
    actions.fast.cursor.register('retouch', 'none');
    return () => {
      actions.fast.cursor.register('retouch', null);
    };
  }, [isRetouchMode]); // eslint-disable-line react-hooks/exhaustive-deps

  // Escape is STAGED while a clone source anchor is on file: the first press
  // cancels the sampling point and STAYS in the tool (the intuitive gesture
  // right after an Alt+Click pick), and with no anchor on file it exits
  // retouch mode. Leaving the tool therefore never leaves a stale sample
  // origin behind — the anchor is consumed by the first stage, and a plain
  // exit has nothing left to clear.
  useEffect(() => {
    if (!isRetouchMode || !activeFrame) return;

    const handleEscape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      if (hasCloneSourceFor(activeFrame.id)) {
        clearCloneSourceFor(activeFrame.id);
        return;
      }
      actions.executeCommand(CraftContainerAPI.commands.deactivate.uid);
    };

    document.addEventListener('keydown', handleEscape);
    return () => document.removeEventListener('keydown', handleEscape);
  }, [isRetouchMode, actions, activeFrame]);

  // Tab / Shift+Tab cycling over retouch sub-modes while the retouch tool is active.
  useEffect(() => {
    if (!isRetouchMode) return;

    const handleTab = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return;

      const target = e.target as HTMLElement | null;
      const isTextInput =
        (target?.tagName === 'INPUT' && (target as HTMLInputElement).type !== 'range') ||
        target?.tagName === 'TEXTAREA' ||
        target?.isContentEditable;
      if (isTextInput) return;

      e.preventDefault();
      e.stopPropagation();
      if (e.shiftKey) {
        actions.executeCommand(RetouchOverlayAPI.commands.cycleRetouchBackward.uid);
      } else {
        actions.executeCommand(RetouchOverlayAPI.commands.cycleRetouchForward.uid);
      }
    };

    document.addEventListener('keydown', handleTab, true);
    return () => document.removeEventListener('keydown', handleTab, true);
  }, [isRetouchMode, actions]);

  return {
    isRetouchMode,
    activeCraft,
    activeFrame,
  };
}

// ─── useRetouchCursorTracking ───────────────────────────────────────────────────

/**
 * useRetouchCursorTracking: 60fps mouse position tracking + camera.k real-time synchronization
 */
export function useRetouchCursorTracking(
  cursorRef: React.RefObject<HTMLDivElement | null>,
  isActive: boolean,
  brushDiameter: number,
  mode: RetouchMode,
  hardness: number,
) {
  const pointerRef = useRef({ x: 0, y: 0 });
  const rafIdRef = useRef<number>(0);
  const isVisibleRef = useRef(false);
  const springMetaRef = useRef(false);
  const springChannels = useVolatileInteraction('springChannels');

  // Cmd spring key state, read by the tracking loop below: while held the
  // press routes away from this tool, so the ring must not REVEAL itself.
  // The hide half (muting a visible ring while Cmd is down, restoring on
  // release) is infrastructure: SpringKeyManager mirrors the flag onto
  // <html data-spring-meta> and one global CSS rule mutes every element
  // tagged `data-cursor-indicator` — no per-tool DOM write here.
  useLayoutEffect(() => {
    springMetaRef.current = springChannels.meta;
  }, [springChannels]);

  // Real-time synchronization of cursor size and hardness inner ring
  useRetouchCursorFastSync(cursorRef, isActive, brushDiameter, mode, hardness);

  // Pointer position tracking
  useEffect(() => {
    if (!isActive) {
      const el = cursorRef.current;
      if (el) {
        el.style.opacity = '0';
      }
      isVisibleRef.current = false;
      return;
    }

    const handlePointerMove = (e: PointerEvent) => {
      const viewportContainer = cursorRef.current?.closest('.editor-viewport-container');
      if (!viewportContainer) return;

      const rect = viewportContainer.getBoundingClientRect();
      pointerRef.current.x = e.clientX - rect.left;
      pointerRef.current.y = e.clientY - rect.top;

      if (!rafIdRef.current) {
        rafIdRef.current = requestAnimationFrame(() => {
          rafIdRef.current = 0;
          const el = cursorRef.current;
          if (!el) return;

          el.style.transform = `translate(${pointerRef.current.x}px, ${pointerRef.current.y}px)`;

          if (!isVisibleRef.current && !springMetaRef.current) {
            el.style.opacity = '1';
            isVisibleRef.current = true;
          }
        });
      }
    };

    const handlePointerLeave = () => {
      const el = cursorRef.current;
      if (el) {
        el.style.opacity = '0';
        isVisibleRef.current = false;
      }
    };

    const viewportContainer = cursorRef.current?.closest('.editor-viewport-container');
    if (viewportContainer) {
      viewportContainer.addEventListener('pointermove', handlePointerMove as EventListener);
      viewportContainer.addEventListener('pointerleave', handlePointerLeave as EventListener);
    }

    return () => {
      if (viewportContainer) {
        viewportContainer.removeEventListener('pointermove', handlePointerMove as EventListener);
        viewportContainer.removeEventListener('pointerleave', handlePointerLeave as EventListener);
      }
      if (rafIdRef.current) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = 0;
      }
    };
  }, [isActive, cursorRef]);

  // Alt (spring `alt` channel) drives the mode badge imperatively — the
  // channel state is read here, NEVER from self-made key listeners, so the
  // SpringKeyManager's window-blur fallback covers system focus steals. The
  // active mode's descriptor picks the ONE badge it owns and its DOM
  // selector (the DOM-id/glyph vocabulary stays in this UI layer):
  //   - 'pick-source' (clone): the crosshair badge lights while Alt is held
  //     ("Alt+Click = pick source");
  //   - 'momentary-restore' (masked-filter modes): the undo-2 badge lights
  //     while Alt is held (the stroke op IS Restore then);
  //   - null: no badge exists in the DOM, nothing to drive.
  // `badgeSelector` is a dependency: a mode swap re-runs this effect to
  // apply the current channel state to the freshly rendered badge (otherwise
  // it would stay hidden until the next Alt flip).
  const badgeSelector =
    RETOUCH_MODE_DESCRIPTORS[mode].altAffordance === 'pick-source'
      ? '[data-badge="clone-source"]'
      : RETOUCH_MODE_DESCRIPTORS[mode].altAffordance === 'momentary-restore'
        ? '[data-badge="mask-restore"]'
        : null;
  useLayoutEffect(() => {
    const el = cursorRef.current;
    if (!el || !badgeSelector) return;
    const badge = el.querySelector(badgeSelector) as HTMLElement | null;
    if (!badge) return;
    badge.style.opacity = springChannels.alt ? '1' : '0';
  }, [springChannels, isActive, cursorRef, badgeSelector]);
}

// ─── Transient mask-coverage-tint gate (Alt momentary restore) ────────────────

/**
 * The pure Alt→tint mapping for the masked-filter modes' momentary-restore
 * affordance: WHICH mask the coverage tint should preview while Alt is held,
 * or null when nothing may glow. Extracted so the wiring contract is
 * testable without React:
 *
 *   - only the `momentary-restore` affordance (blur / sharpen / mosaic)
 *     ever maps to a target — clone's `pick-source` and the affordance-less
 *     modes yield null;
 *   - Alt released yields null (the gate mirrors the Alt badge exactly —
 *     both read the same blur-safe spring channel);
 *   - the target is the category's most recent PAINTED application instance
 *     (`findLastPaintedApplication`), host-scoped (`hostId ?? id`): it
 *     mirrors BOTH stroke paths of the stacked-application ruling — the
 *     erase op targets exactly this instance, and a paint stroke merges
 *     into it when the stroke params match. With no painted application
 *     (the stroke would materialize a brand-new painted instance, and a
 *     maskless whole-image panel binding is never a stroke target) the gate
 *     yields null — there is no committed mask to preview yet, and nothing
 *     may be fabricated here. The resolution is pure: it only reads the
 *     chain and never touches the layer.
 */
export interface TransientMaskTintGateInput {
  mode: RetouchMode;
  altActive: boolean;
  /** The active frame's active layer, null when the frame has none. */
  layer: Pick<Layer, 'id' | 'hostId' | 'filters'> | null;
}

export function resolveTransientMaskTintTarget(
  input: TransientMaskTintGateInput,
): MaskTintTransientTarget | null {
  if (!input.altActive) return null;
  const descriptor = RETOUCH_MODE_DESCRIPTORS[input.mode];
  if (descriptor.altAffordance !== 'momentary-restore') return null;
  if (descriptor.family !== 'filter-mask') return null;
  const layer = input.layer;
  if (!layer) return null;
  // For the filter-mask family the category IS the mode name (the same
  // narrowing the stroke factory applies).
  const application = findLastPaintedApplication(layer, input.mode as FilterCategory);
  if (!application) return null;
  return { layerId: layer.hostId ?? layer.id, maskId: application.id };
}

/**
 * useMaskTintAltGate: drives the transient mask-coverage-tint preview from
 * the SAME state machine the Alt badge reads — the `springChannels.alt`
 * spring channel (never self-made key listeners, so SpringKeyManager's
 * window-blur fallback covers system focus steals). While the retouch tool
 * is in a masked-filter mode AND Alt is engaged, the current filter
 * instance's coverage tints pink; every exit path converges on a single
 * clear write:
 *
 *   - Alt released (keyup) — channel flips false;
 *   - window blur / system focus steal — SpringKeyManager's blur safety net
 *     clears the channel;
 *   - mode switch (Tab cycle) — a non-filter mode resolves no target, and a
 *     filter→filter swap re-resolves to the new category's instance;
 *   - tool exit (Escape / deactivate / CraftContainer switch) —
 *     `isRetouchMode` drops;
 *   - frame or active-layer switch while held — the target re-resolves
 *     against the new layer (a non-hostable layer resolves null);
 *   - overlay unmount — the unmount cleanup clears as a safety net;
 *   - pointer cancel mid-stroke needs NO dedicated path: the stroke session's
 *     per-move op rides the same channel, and the tint follows the channel —
 *     the badge and the tint can never disagree.
 *
 * One transient slot exists station-side, so a re-arm simply replaces the
 * old target. The writes themselves are cheap volatile-ref writes; the only
 * React cost is the boolean snapshot flip on the subscribed rows.
 */
export function useMaskTintAltGate(isRetouchMode: boolean, mode: RetouchMode): void {
  const { activeFrame } = useEditorState();
  const { actions } = useEditorServices();
  const springChannels = useVolatileInteraction('springChannels');

  // Keep the clear callable stable for the unmount cleanup (the house
  // ref-mirror pattern — actions identity is not guaranteed stable).
  const clearRef = useRef<() => void>(() => undefined);
  useLayoutEffect(() => {
    clearRef.current = () => {
      actions.fast.setTransientMaskTint(null);
    };
  }, [actions]);

  useEffect(() => {
    // Any inactive combination converges on ONE clear write — idempotent:
    // the station stores a fresh null and the render bridge's reference
    // diff reads two nulls as unchanged.
    if (!isRetouchMode || !activeFrame || !springChannels.alt) {
      actions.fast.setTransientMaskTint(null);
      return;
    }
    const activeLayerId = activeFrame.activeLayerId;
    const layer = activeLayerId ? activeFrame.layers.byId[activeLayerId] : null;
    actions.fast.setTransientMaskTint(
      resolveTransientMaskTintTarget({ mode, altActive: true, layer }),
    );
  }, [isRetouchMode, activeFrame, springChannels, actions, mode]);

  // Unmount safety net: the overlay plugin's subtree can be torn down
  // wholesale (framework re-mounts, HMR); a stuck transient target would
  // otherwise glow forever.
  useEffect(() => () => clearRef.current(), []);
}

// ─── useRetouchParams ───────────────────────────────────────────────────────────

/**
 * useRetouchParams: Reads current retouch parameters from RetouchOverlay's
 * scoped config slice with read-only legacy CraftDrawer fallback.
 */
export function useRetouchParams() {
  const [ownSlice] = usePluginConfig<RetouchOverlayConfig>(RetouchOverlayAPI.configKey);
  const [legacySlice] = usePluginConfig<LegacyRetouchFields>(LEGACY_CRAFT_DRAWER_CONFIG_KEY);
  const effective = resolveRetouchConfig(ownSlice, legacySlice);
  const sizePreset = effective.retouchSizePreset ?? 'M';
  const presetData = RETOUCH_SIZE_PRESETS[sizePreset as keyof typeof RETOUCH_SIZE_PRESETS] ?? RETOUCH_SIZE_PRESETS['M'];
  const mode = normalizeRetouchMode(effective.retouchToolMode);
  const customDiameter = effective.retouchStampDiameter;
  const brushDiameter = customDiameter != null && customDiameter > 0 ? customDiameter : presetData.brushDiameter;
  const hardness = effective.retouchHardness ?? 75;

  return {
    mode,
    brushDiameter,
    hardness,
  };
}

// ─── Clone indicator hooks (moved from useCloneIndicator.ts) ──────────────────

/**
 * Clone indicator hooks — the CONTROL half of the clone visual affordances
 * (the render half lives in `components.tsx` CloneSourceMarker, which only
 * mounts the DOM these refs bind to).
 *
 * - `useCloneSourcePersistence`: mirrors the in-memory per-frame clone source
 *   registry into pluginConfig (survives refreshes) and restores it back.
 * - `useCloneGhostTracking`: pointer capture + camera math + the ghost
 *   writer's visibility policy, driving the source marker container and the
 *   dashed "copy-from" ghost ring through refs (zero React renders per frame).
 *
 * Performance contract (see core/motion/index.ts pointermove ruling): the
 * pointer-following ghost updates EVENT-SIDE (never waits for ticker ticks —
 * bare pointermove deliberately doesn't wake the ticker from its 4Hz idle
 * throttle), with zero layout reads in handlers or ticks (viewport element +
 * rect cached, rect refreshed by ResizeObserver only), one stable fast-sync
 * subscription (callback identity never changes), and deduplicated DOM writes.
 */


// ─── useCloneSourcePersistence ─────────────────────────────────────────────────

/**
 * Mirrors the per-frame clone source registry into pluginConfig and restores
 * it when (re)entering the tool or switching frames. Restore is validated by
 * frame id + canvas bounds inside the registry module; the module's live
 * state always wins over a stale persisted copy.
 */
export function useCloneSourcePersistence(isRetouchMode: boolean): void {
  const { activeFrame } = useEditorState();
  const { actions } = useEditorServices();
  const [ownSlice] = usePluginConfig<RetouchOverlayConfig>(RetouchOverlayAPI.configKey);
  const [legacySlice] = usePluginConfig<LegacyRetouchFields>(LEGACY_CRAFT_DRAWER_CONFIG_KEY);
  const effective = resolveRetouchConfig(ownSlice, legacySlice);
  const frameId = activeFrame?.id ?? null;

  useEffect(() => {
    if (!isRetouchMode || !frameId || !activeFrame) return;
    restoreCloneSource(frameId, activeFrame.canvas, effective.retouchCloneSources?.[frameId]);
    // Deliberately narrow deps: re-restoring on every config write would
    // fight the persist effect below; the module registry is authoritative.
  }, [isRetouchMode, frameId]); // eslint-disable-line react-hooks/exhaustive-deps

  const frameIdRef = useRef(frameId);
  useLayoutEffect(() => { frameIdRef.current = frameId; }, [frameId]);
  const actionsRef = useRef(actions);
  useLayoutEffect(() => { actionsRef.current = actions; }, [actions]);
  useEffect(() => subscribeCloneSource(() => {
    const fid = frameIdRef.current;
    if (!fid) return;
    actionsRef.current.updatePluginConfig(RetouchOverlayAPI.configKey, {
      retouchCloneSources: exportCloneSources(),
    });
  }), []);
}

// ─── useCloneGhostTracking ─────────────────────────────────────────────────────

/**
 * Drives the clone visual affordances through refs:
 * - `containerRef`: camera-follow transform on the marker container;
 * - `ghostRef`: the dashed "copy-from" ring, positioned per pointer move
 *   (event-side — never waits for the throttled ticker) and refreshed per
 *   tick for camera-driven motion;
 * - `source`: the frame's clone source snapshot for rendering the solid
 *   anchor marker (null = nothing to render).
 * MOUNT CONTRACT: the parent gates this hook's owner (CloneSourceMarker) to
 * the pick-source affordance, so non-clone modes never run these
 * subscriptions at all. Visibility policy (ghost hidden until the first
 * stroke establishes the aligned offset, hidden while Alt picks, hidden
 * off-canvas) lives HERE, not in the component.
 */
export function useCloneGhostTracking(): {
  containerRef: React.RefObject<HTMLDivElement | null>;
  ghostRef: React.RefObject<HTMLDivElement | null>;
  source: { anchor: { x: number; y: number }; origin: { x: number; y: number } | null } | null;
} {
  const containerRef = useRef<HTMLDivElement>(null);
  const ghostRef = useRef<HTMLDivElement>(null);
  const { activeFrame } = useEditorState();
  const { geometry } = useEditorServices();
  const springChannels = useVolatileInteraction('springChannels');
  const frameId = activeFrame?.id ?? '';
  const source = useSyncExternalStore(
    subscribeCloneSource,
    () => (frameId ? getCloneSourceFor(frameId) : null),
  );

  // Pointer cache — viewport-relative coords + inside flag. Zero layout
  // reads per event: the viewport element + rect are cached (ResizeObserver
  // refreshes the rect; handlers only do arithmetic).
  const pointerRef = useRef({ vx: 0, vy: 0, inside: false });
  const vpRectRef = useRef({ left: 0, top: 0, right: 0, bottom: 0 });
  // Latest camera, cached from the ticker for the pointer-side fast path.
  const camRef = useRef<{ x: number; y: number; k: number }>({ x: 0, y: 0, k: 1 });
  useEffect(() => {
    const vp = document.querySelector('.editor-viewport-container') as HTMLElement | null;
    if (!vp) return;
    const refreshRect = () => {
      const r = vp.getBoundingClientRect();
      vpRectRef.current = { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    };
    refreshRect();
    const ro = new ResizeObserver(refreshRect);
    ro.observe(vp);
    const onLeave = () => { pointerRef.current.inside = false; };
    vp.addEventListener('pointerleave', onLeave);
    return () => {
      ro.disconnect();
      vp.removeEventListener('pointerleave', onLeave);
    };
  }, []);

  // Alt (pick-source chord) suppresses the ghost: while picking, the pointer
  // means "choose a new origin", not "preview the copy location".
  const altRef = useRef(false);
  useLayoutEffect(() => { altRef.current = springChannels.alt; }, [springChannels]);
  const frameRef = useRef(activeFrame);
  useLayoutEffect(() => { frameRef.current = activeFrame; }, [activeFrame]);
  const sourceRef = useRef(source);
  useLayoutEffect(() => { sourceRef.current = source; }, [source]);
  const frameIdRef = useRef(frameId);
  useLayoutEffect(() => { frameIdRef.current = frameId; }, [frameId]);
  const geometryRef = useRef(geometry);
  useLayoutEffect(() => { geometryRef.current = geometry; }, [geometry]);

  // ── Ghost writer ──
  // No ghost before the first stroke: with no offset the copied-from
  // location is always the anchor itself (already shown by the source
  // marker) — a cursor-following ring there would imply the source moves
  // with the pointer, which it does not.
  const writeGhost = useCallback((cam: { x: number; y: number; k: number }) => {
    const ghost = ghostRef.current;
    if (!ghost) return;
    const src = sourceRef.current;
    const frame = frameRef.current;
    const p = pointerRef.current;
    if (!getCloneOriginFor(frameIdRef.current)) {
      if (ghost.style.opacity !== '0') ghost.style.opacity = '0';
      return;
    }
    // Non-clone modes never reach here: the parent gates this hook's owner
    // to the pick-source affordance (component unmount = subscriptions gone).
    if (!src || !frame || !p.inside || altRef.current) {
      if (ghost.style.opacity !== '0') ghost.style.opacity = '0';
      return;
    }
    const worldPt = geometryRef.current.space.screenToWorld(p.vx, p.vy, frame.canvas, cam);
    const canvasPt = geometryRef.current.space.worldToLocal(worldPt.x, worldPt.y, frame.canvas);
    const origin = getCloneOriginFor(frameIdRef.current);
    if (!origin) return;
    const t = `translate(${src.anchor.x + (canvasPt.x - origin.x)}px, ${src.anchor.y + (canvasPt.y - origin.y)}px)`;
    if (ghost.dataset.t !== t) {
      ghost.dataset.t = t;
      ghost.style.opacity = '1';
      ghost.style.transform = t;
    }
  }, []);

  // Pointermove: the ghost's PRIMARY driver — event-side, synchronous, never
  // gated by the ticker's idle throttle (see the motion governor's comment on
  // pointer-following UI).
  useEffect(() => {
    const vp = document.querySelector('.editor-viewport-container');
    if (!vp) return;
    const onMove = (e: Event) => {
      const pe = e as PointerEvent;
      const { left, top, right, bottom } = vpRectRef.current;
      pointerRef.current.vx = pe.clientX - left;
      pointerRef.current.vy = pe.clientY - top;
      pointerRef.current.inside =
        pe.clientX >= left && pe.clientX <= right && pe.clientY >= top && pe.clientY <= bottom;
      writeGhost(camRef.current);
    };
    vp.addEventListener('pointermove', onMove, { passive: true });
    return () => vp.removeEventListener('pointermove', onMove);
  }, [writeGhost]);

  // ONE stable fast-sync subscription: container transform + ghost refresh
  // for camera-driven motion (pointer stationary, view panning/zooming).
  const ghostTick = useCallback((_v: unknown, _f: unknown, cam: { x: number; y: number; k: number }) => {
    const container = containerRef.current;
    if (container) {
      container.style.transform = `translate(${cam.x}px, ${cam.y}px) scale(${cam.k})`;
    }
    camRef.current = cam;
    writeGhost(cam);
  }, [writeGhost]);
  useFastSync(containerRef, true, ghostTick);

  return { containerRef, ghostRef, source };
}
