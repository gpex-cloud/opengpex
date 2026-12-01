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

import { useEffect, useLayoutEffect, useRef } from 'react';
import { useEditorState, useEditorServices, usePluginConfig, useVolatileInteraction } from '@opengpex/editor/core/context';
import { toCssColor4, type ColorValue } from '@opengpex/editor/core/engine/color';
import { CraftContainerAPI } from '../../drawers/CraftContainer/protocols';
import { ColorOptionsAPI } from '../../options/ColorOptions/protocols';
import { BrushOverlayAPI, type BrushOverlayConfig } from './protocols';
import {
  LEGACY_CRAFT_DRAWER_CONFIG_KEY,
  resolveBrushConfig,
  type LegacyBrushFields,
} from './panel/useBrushPanel';
import { useBrushCursorFastSync } from './useFastSync';

/** Only used when BrushOverlay has no persisted size yet (mirrors interactions.ts). */
const FALLBACK_BRUSH_SIZE = 12;

// ─── useBrushOverlayState ─────────────────────────────────────────────────────

/**
 * useBrushOverlayState: reads whether the brush is the active craft,
 * which drives the overlay's early return (it renders nothing otherwise).
 */
export function useBrushOverlayState() {
  const { state, activeFrame } = useEditorState();
  const activeCraft = state.interaction.signals[CraftContainerAPI.signals.activeCraft] as string | null;
  return { isBrushMode: activeCraft === 'brush', activeCraft, activeFrame };
}

// ─── useBrushParams / useBrushColor ──────────────────────────────────────────

/**
 * Paint parameters for the CURSOR ring. The gesture itself re-reads the same
 * config in `interactions/paintParams.ts` (outside React), so these two must stay in sync.
 */
export function useBrushParams() {
  const [ownConfig] = usePluginConfig<BrushOverlayConfig>(BrushOverlayAPI.configKey);
  const [legacyConfig] = usePluginConfig<LegacyBrushFields>(LEGACY_CRAFT_DRAWER_CONFIG_KEY);
  const effectiveConfig = resolveBrushConfig(ownConfig, legacyConfig);
  return {
    brushSize: effectiveConfig.brushSize ?? FALLBACK_BRUSH_SIZE,
    brushOpacity: effectiveConfig.brushOpacity ?? 100,
    brushHardness: effectiveConfig.brushHardness ?? 80,
  };
}

/** Foreground colour as a CSS string, for the cursor ring's fill preview only. */
export function useBrushColor(): string {
  const [colorConfig] = usePluginConfig<{ pendingColor?: ColorValue }>(ColorOptionsAPI.configKey);
  // CSS Color 4 view, deliberately not `.hex` — hex is the lossy clamp+quantize
  // view, so a wide-gamut pendingColor would paint the ring visibly duller than
  // the stroke it is about to lay down. `backgroundColor` accepts color() natively.
  return colorConfig?.pendingColor ? toCssColor4(colorConfig.pendingColor) : '#FFFFFF';
}

// ─── useBrushCursorTracking ───────────────────────────────────────────────────

/**
 * useBrushCursorTracking: 60fps pointer following for the brush ring.
 *
 * Position comes from a `pointermove` listener coalesced into a rAF, size comes
 * from the volatile ticker (`useBrushCursorFastSync`, camera.k). Both write
 * `style` directly — the ring never re-renders through React.
 */
export function useBrushCursorTracking(
  cursorRef: React.RefObject<HTMLDivElement | null>,
  isActive: boolean,
  brushSize: number,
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

  useBrushCursorFastSync(cursorRef, isActive, brushSize);

  useEffect(() => {
    if (!isActive) {
      const el = cursorRef.current;
      if (el) el.style.opacity = '0';
      isVisibleRef.current = false;
      return;
    }

    const viewportContainer = cursorRef.current?.closest('.editor-viewport-container');
    if (!viewportContainer) return;

    const handlePointerMove = (ev: Event) => {
      const e = ev as PointerEvent;
      const rect = viewportContainer.getBoundingClientRect();
      pointerRef.current.x = e.clientX - rect.left;
      pointerRef.current.y = e.clientY - rect.top;

      if (rafIdRef.current) return;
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
    };

    const handlePointerLeave = () => {
      const el = cursorRef.current;
      if (el) el.style.opacity = '0';
      isVisibleRef.current = false;
    };

    viewportContainer.addEventListener('pointermove', handlePointerMove);
    viewportContainer.addEventListener('pointerleave', handlePointerLeave);

    return () => {
      viewportContainer.removeEventListener('pointermove', handlePointerMove);
      viewportContainer.removeEventListener('pointerleave', handlePointerLeave);
      if (rafIdRef.current) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = 0;
      }
    };
  }, [isActive, cursorRef]);
}

// ─── useBrushToolLifecycle ────────────────────────────────────────────────────

/**
 * useBrushToolLifecycle: cursor ownership + Escape handling for the vector brush.
 *
 * CURSOR: the native cursor is hidden (`'none'`) for the whole session, because
 * the overlay draws its own size-accurate ring (with a crosshair at its centre).
 *
 * ESCAPE: mid-stroke, the viewport-level Esc handler cancels the gesture
 * (`dispatcher.cancelAll()` → our `onCancel`, which aborts the transaction and
 * drops the half-drawn layer) and we stay in the tool; idle, Esc leaves the
 * tool through CraftDrawer's own command, respecting signal ownership.
 *
 * Called unconditionally before the overlay's early return (hook-order rule),
 * so every effect gates on `isBrushMode` itself and cleans up on tool switch.
 */
export function useBrushToolLifecycle(isBrushMode: boolean) {
  const { state } = useEditorState();
  const { actions } = useEditorServices();

  const isInteractingRef = useRef(false);
  useLayoutEffect(() => { isInteractingRef.current = !!state.interaction.isInteracting; });

  // ─── Cursor: hide the native pointer, the ring replaces it ─────────────
  useEffect(() => {
    if (!isBrushMode) return;
    actions.fast.cursor.register('brush', 'none');
    // Unregister on tool switch / unmount; owner-scoped, so it can never
    // clear another tool's declaration.
    return () => {
      actions.fast.cursor.register('brush', null);
    };
  }, [isBrushMode, actions]);

  // ─── Escape: cancel in-progress stroke / else exit the tool ────────────
  useEffect(() => {
    if (!isBrushMode) return;

    const handleEscape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (isInteractingRef.current) return; // viewport-level cancelAll owns this

      e.preventDefault();
      e.stopPropagation();
      actions.executeCommand(CraftContainerAPI.commands.deactivate.uid);
    };

    document.addEventListener('keydown', handleEscape);
    return () => document.removeEventListener('keydown', handleEscape);
  }, [isBrushMode, actions]);
}
