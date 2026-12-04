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
import { useBrushCursorFastSync } from './useFastSync';
import { CraftContainerAPI } from '../../drawers/CraftContainer/protocols';
import { BrushOverlayAPI, type BrushOverlayConfig } from '../BrushOverlay/protocols';
import {
  LEGACY_CRAFT_DRAWER_CONFIG_KEY,
  resolveBrushConfig,
  type LegacyBrushFields,
} from '../BrushOverlay/panel/useBrushPanel';
import { DEFAULT_BRUSH_SIZE } from './protocols';

// ─── useEraserOverlayState ─────────────────────────────────────────────────────

/**
 * useEraserOverlayState: Hook for EraserOverlay main component state.
 *
 * Manages cursor hiding (base cursor 'none') in eraser/restore mode and
 * Escape exit logic. Returns whether in active eraser/restore mode.
 */
export function useEraserOverlayState() {
  const { state, activeFrame } = useEditorState();
  const { actions } = useEditorServices();

  const activeCraft = state.interaction.signals[CraftContainerAPI.signals.activeCraft] as string | null;
  const isEraserMode = activeCraft === 'eraser' || activeCraft === 'restore';

  // Registers the 'none' base cursor so the DOM circle replaces the system
  // cursor; unregistering is owner-scoped to this tool.
  useEffect(() => {
    if (!isEraserMode) return;
    actions.fast.cursor.register('eraser', 'none');
    return () => {
      actions.fast.cursor.register('eraser', null);
    };
  }, [isEraserMode]); // eslint-disable-line react-hooks/exhaustive-deps

  // Escape key exits eraser/restore mode (via CraftDrawer's deactivate command, following cross-plugin boundaries)
  useEffect(() => {
    if (!isEraserMode) return;

    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        // Deactivate tool via CraftDrawer's command system (following signal ownership boundaries)
        actions.executeCommand(CraftContainerAPI.commands.deactivate.uid);
      }
    };

    document.addEventListener('keydown', handleEscape);
    return () => document.removeEventListener('keydown', handleEscape);
  }, [isEraserMode, actions]);

  return {
    isEraserMode,
    activeCraft,
    activeFrame,
  };
}

// ─── useBrushCursorTracking ────────────────────────────────────────────────────

/**
 * useBrushCursorTracking: 60fps mouse position tracking + camera.k real-time synchronization.
 *
 * Updates cursor DOM position in real time via pointermove event listener,
 * and synchronizes cursor size in real time via useFastSync Ticker (follows camera.k zoom).
 * Both directly manipulate the DOM (bypassing React) to achieve zero-redraw cursor following.
 * Modifier badges follow the springChannels volatile state (no React re-render).
 *
 * @param cursorRef Cursor DOM element reference
 * @param isActive Whether tracking is active
 * @param brushSize Current brush size (pixels)
 */
export function useBrushCursorTracking(
  cursorRef: React.RefObject<HTMLDivElement | null>,
  isActive: boolean,
  brushSize: number = DEFAULT_BRUSH_SIZE,
) {
  // Store latest mouse screen coordinates (relative to viewport container)
  const pointerRef = useRef({ x: 0, y: 0 });
  const rafIdRef = useRef<number>(0);
  const isVisibleRef = useRef(false);
  const springMetaRef = useRef(false);
  const springAltRef = useRef(false);
  const springShiftRef = useRef(false);
  const springChannels = useVolatileInteraction('springChannels');

  // Spring channel refs, read by the tracking loop and the badge effect below.
  // While meta is held the press routes away from this tool, so the ring must
  // not REVEAL itself. The hide half (muting a visible ring while Cmd is down,
  // restoring on release) is infrastructure: SpringKeyManager mirrors the flag
  // onto <html data-spring-meta> and one global CSS rule mutes every element
  // tagged `data-cursor-indicator` — no per-tool DOM write here.
  useLayoutEffect(() => {
    springMetaRef.current = springChannels.meta;
    springAltRef.current = springChannels.alt;
    springShiftRef.current = springChannels.shift;
  }, [springChannels]);

  // ─── Fast track: camera.k real-time synchronization of cursor size (extracted to useFastSync.ts)
  useBrushCursorFastSync(cursorRef, isActive, brushSize);

  // ─── Pointer position tracking ─────────────────────────────────────────────────────────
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

  // ─── Modifier badges: imperative visibility driven by the springChannels state ───────────────────────
  // Modifiers are read from springChannels — SpringKeyManager is the sole
  // keyboard writer and its window-blur fallback clears stuck states — NEVER
  // from self-made keydown/keyup listeners (a self-made listener misses the
  // blur path and leaves a badge lit after a system focus steal). Alt held
  // shows the restore badge (the op IS restore while the channel is engaged);
  // Shift held WITHOUT Alt shows the "+" new-mask badge (erase-side semantics);
  // BOTH held shows the restore badge only — the op is restore then, and "+"
  // never applies to restore strokes. Neither held hides both.
  useEffect(() => {
    const el = cursorRef.current;
    if (!el) return;

    const restoreBadge = el.querySelector('[data-badge="mode-restore"]') as HTMLElement | null;
    const newMaskBadge = el.querySelector('[data-badge="new-mask"]') as HTMLElement | null;
    const showRestore = springChannels.alt;
    const showNewMask = !springChannels.alt && springChannels.shift;
    if (restoreBadge) restoreBadge.style.opacity = showRestore ? '1' : '0';
    if (newMaskBadge) newMaskBadge.style.opacity = showNewMask ? '1' : '0';
  }, [springChannels, cursorRef]);
}

// ─── useBrushParams (read) ─────────────────────────────────────────────────────

/**
 * useBrushParams: Reads current brush parameters.
 *
 * Reads brush parameters from BrushOverlay's scoped config slice (with
 * read-only fallback to the legacy CraftDrawer slice), returning currently
 * active size/opacity/hardness.
 */
export function useBrushParams() {
  const [ownConfig] = usePluginConfig<BrushOverlayConfig>(BrushOverlayAPI.configKey);
  const [legacyConfig] = usePluginConfig<LegacyBrushFields>(LEGACY_CRAFT_DRAWER_CONFIG_KEY);
  const effectiveConfig = resolveBrushConfig(ownConfig, legacyConfig);

  const brushSize = effectiveConfig.brushSize ?? DEFAULT_BRUSH_SIZE;
  const brushOpacity = effectiveConfig.brushOpacity ?? 100;
  const brushHardness = effectiveConfig.brushHardness ?? 80;

  return { brushSize, brushOpacity, brushHardness };
}
