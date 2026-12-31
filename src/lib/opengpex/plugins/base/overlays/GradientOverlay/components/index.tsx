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

/**
 * GradientTool — the gradient gesture's canvas surface, mounted on the
 * viewport overlay slot while armed. The sibling of TatTool (same slot
 * family): pointer decisions live in the InteractionHandler
 * (`createGradientToolHandler`); THIS component owns only the pixels, and —
 * exactly like TatTool — it renders on a fixed frame clock reading the
 * freshest camera. Pan/zoom rides the volatile camera lane that never touches React,
 * so a render-on-state-change would leave the guides stale mid-pan; instead
 * the overlay renders ON THE GLOBAL GSAP TICKER (`useTicker`) — the same
 * frame clock the canvas pipeline itself renders on (CanvasStage's
 * useFastSync). A private rAF loop would interleave with the canvas on
 * high-refresh displays (raw rAF at 120 Hz vs the canvas's governed 60 fps
 * tick): one painted frame mixing the new camera with the old projection is
 * exactly the one-frame flash this replaces. Each tick re-projects the
 * current draft (gesture in flight, from ./toolState) or the re-edit target
 * carrier's gradient (at rest) through the layer pose + camera, and the tick is
 * the SINGLE writer of the overlay SVG — the handler only mutates the shared
 * draft.
 *
 * Pure SVG display layer by contract — gradient masks have NO GPU mask tint
 * (that family needs a resident bitmap; an analytic field does not fit the
 * tint pipeline).
 */

import { useCallback, useEffect, useRef } from 'react';
import { ArrowUpDown } from 'lucide-react';
import { useEditorState, useEditorServices } from '@opengpex/editor/core/context';
import { useTicker } from '@opengpex/editor/core/motion/hooks/animation';
import { GradientOverlayAPI, type GradientDrawState } from '../protocols';
import { EDITOR_Z_INDEX } from '@opengpex/editor/core/helpers/config';
import {
  renderGradientOverlayMarkup,
  bindGradientOverlay,
  writeGradientOverlay,
  clearGradientOverlay,
} from '../gradient/overlay';
import {
  getGradientToolDraft,
  setGradientToolDraft,
  getGradientToolActiveHandle,
  getGradientToolDragging,
  resetGradientToolState,
} from '../gradient/toolState';
import type { Frame, Layer } from '@opengpex/editor/core/types';
import { geometry } from '@opengpex/editor/core/geometry';


export function GradientTool() {
  const { activeFrame, activeLayer, state } = useEditorState();
  const { actions } = useEditorServices();
  // Typed signal read, unscoped by uid (the same store helper everywhere in
  // this plugin reads through).
  const arm = state.getStateSignal<GradientDrawState | null>(GradientOverlayAPI.signals.gradientDraw, null) ?? null;

  const layer = arm && activeLayer && activeLayer.id === arm.layerId ? activeLayer : undefined;
  const frame = activeFrame;
  const armed = !!(arm && layer && frame);

  // At-rest re-edit target: the mask's committed gradient, mirrored into a
  // ref per render so the ticker loop (subscribed only to `armed`) always
  // projects the freshest state without re-subscribing — everything the tick
  // reads arrives through refs, never through the render closure.
  const restGradientRef = useRef<GradientDrawState['editGradient'] | null>(null);
  const restModeRef = useRef<boolean>(false);
  const layerRef = useRef<Layer | null>(null);
  const frameRef = useRef<Frame | null>(null);
  const armedRef = useRef(false);
  const armRef = useRef<GradientDrawState | null>(null);
  const invertBtnRef = useRef<HTMLButtonElement | null>(null);
  const pointerViewportRef = useRef<{ x: number; y: number } | null>(null);
  const lastMarkupRef = useRef<string>('');
  const lastBtnKeyRef = useRef<string>('');
  // Viewport dims for the drag-time weight shading (mirrored per render —
  // the ticker stays subscription-free).
  const viewportDimsRef = useRef<{ w: number; h: number }>({ w: 0, h: 0 });
  useEffect(() => {
    // At-rest re-edit target: the consumer snapshots the carrier's committed
    // gradient INTO the arm payload (`editGradient`) — no consumer list
    // access here.
    restGradientRef.current = (arm?.mode === 'edit' ? arm.editGradient : undefined) ?? null;
    restModeRef.current = arm?.mode === 'edit';
    layerRef.current = (layer as Layer | null) ?? null;
    frameRef.current = (frame as Frame | null) ?? null;
    armedRef.current = armed;
    armRef.current = arm;
    viewportDimsRef.current = { w: state.ui.viewportDim.w, h: state.ui.viewportDim.h };
  });

  // Draft lineage guard: the module draft is the render-side in-flight
  // buffer of ONE arm generation. A new arm nonce (a re-arm after a commit,
  // or another consumer's session taking the shared signal over) must not
  // inherit the previous generation's draft — reset it so the tick falls
  // back to the fresh arm snapshot instead.
  const armNonce = arm?.nonce;
  useEffect(() => {
    resetGradientToolState();
    lastMarkupRef.current = '';
    lastBtnKeyRef.current = '';
    clearGradientOverlay();
  }, [armNonce]);

  // The session-close path owned by THIS component (the stale-target guard;
  // the gesture's own release/cancel paths disarm inside the handler): drop
  // the arm signal and any gesture state in one place.
  const closeSession = useCallback(() => {
    actions.setStateSignal(GradientOverlayAPI.signals.gradientDraw, null);
    resetGradientToolState();
    clearGradientOverlay();
  }, [actions]);

  // ── Stale-target guard ──────────────────────────────────────────────────
  // An armed session must not outlive its target: if the
  // armed layer is deleted, or an edit session's carrier mask is removed
  // (row delete button, undo, reset), the overlay would keep showing handles
  // for a gradient the document no longer holds — disarm instead. Runs
  // reactively on every arm/frame change; a live target is a no-op.
  useEffect(() => {
    if (!arm || !frame) return;
    const targetLayer = frame.layers.byId[arm.layerId];
    if (!targetLayer) {
      closeSession();
      return;
    }
    if (arm.maskId && !(targetLayer.adjustMasks ?? []).some((m) => m.id === arm.maskId)) {
      closeSession();
    }
  }, [arm, frame, closeSession]);

  // THE overlay renderer — one tick body on the GLOBAL GSAP ticker, the same
  // frame clock the canvas pipeline renders on. Everything it reads arrives
  // through refs or volatile reads, so the callback stays subscription-free.
  const renderTick = useCallback(() => {
    if (!armedRef.current) return;
    const g = getGradientToolDraft() ?? restGradientRef.current;
    const layerTick = layerRef.current;
    const frameTick = frameRef.current;
    if (!g || !layerTick || !frameTick) {
      if (lastMarkupRef.current !== '') {
        lastMarkupRef.current = '';
        clearGradientOverlay();
      }
      if (lastBtnKeyRef.current !== 'hidden') {
        lastBtnKeyRef.current = 'hidden';
        if (invertBtnRef.current) invertBtnRef.current.style.display = 'none';
      }
      return;
    }
    // Freshest camera every tick — pan/zoom never re-renders React.
    const cam = actions.fast.latestCamera(frameTick.id) ?? frameTick.camera;
    const fwd = geometry.transform.getLayerLocalMatrix(layerTick, frameTick);
    const project = (x: number, y: number) => {
      const frameLocal = fwd.apply({ x, y });
      return geometry.space.localToScreen(frameLocal.x, frameLocal.y, cam);
    };
    const activeHandle = restModeRef.current ? getGradientToolActiveHandle() : null;
    let hoveredHandle: string | null = null;
    const ptr = pointerViewportRef.current;
    if (ptr && restModeRef.current && !activeHandle) {
      const hitR = 10;
      const near = (pt: { x: number; y: number }) => Math.hypot(ptr.x - pt.x, ptr.y - pt.y) <= hitR;
      if (g.kind === 'linear') {
        const a = project(g.x0, g.y0);
        const b = project(g.x1, g.y1);
        const m = Math.min(0.95, Math.max(0.05, g.midpoint ?? 0.5));
        const mid = { x: a.x + (b.x - a.x) * m, y: a.y + (b.y - a.y) * m };
        if (near(a)) hoveredHandle = 'p0';
        else if (near(b)) hoveredHandle = 'p1';
        else if (near(mid)) hoveredHandle = 'mid';
      } else {
        const plateau = Math.min(1, Math.max(0, g.plateau ?? 0));
        const plateauPt = project(g.cx - g.rx * Math.max(0.08, plateau), g.cy);
        const c = project(g.cx, g.cy);
        const rimR = project(g.cx + g.rx, g.cy);
        const rimB = project(g.cx, g.cy + g.ry);
        if (near(plateauPt)) hoveredHandle = 'plateau';
        else if (near(c)) hoveredHandle = 'center';
        else if (near(rimR)) hoveredHandle = 'rx';
        else if (near(rimB)) hoveredHandle = 'ry';
      }
    }
    const nextMarkup = renderGradientOverlayMarkup(
      g,
      project,
      activeHandle,
      hoveredHandle,
      viewportDimsRef.current,
      getGradientToolDragging(),
    );
    if (nextMarkup !== lastMarkupRef.current) {
      lastMarkupRef.current = nextMarkup;
      writeGradientOverlay(nextMarkup);
    }
    const btn = invertBtnRef.current;
    if (btn) {
      // Hide while dragging so a fast flick past the handle cannot hit the
      // button's pointer-events-auto target and interrupt the gesture.
      if (getGradientToolDragging()) {
        if (lastBtnKeyRef.current !== 'hidden') {
          lastBtnKeyRef.current = 'hidden';
          btn.style.display = 'none';
        }
        return;
      }
      if (g.kind === 'linear') {
        const a = project(g.x0, g.y0);
        const b = project(g.x1, g.y1);
        const dx = a.x - b.x;
        const dy = a.y - b.y;
        const len = Math.hypot(dx, dy);
        // Hide while the segment is degenerate (e.g. fresh-draw press where
        // p0 == p1) so the button never parks directly under the pointer.
        if (len < 4) {
          if (lastBtnKeyRef.current !== 'hidden') {
            lastBtnKeyRef.current = 'hidden';
            btn.style.display = 'none';
          }
          return;
        }
        const offset = 26;
        // Extend outward past p0 along the arm axis and align the arrow icon.
        const angleDeg = (Math.atan2(dy, dx) * 180) / Math.PI + 90;
        const left = `${a.x + (dx / len) * offset}px`;
        const top = `${a.y + (dy / len) * offset}px`;
        const transform = `translate(-50%, -50%) rotate(${angleDeg}deg)`;
        const inverted = g.inverted ? 'true' : 'false';
        const btnKey = `${left}|${top}|${transform}|${inverted}`;
        if (btnKey !== lastBtnKeyRef.current) {
          lastBtnKeyRef.current = btnKey;
          btn.style.left = left;
          btn.style.top = top;
          btn.style.transform = transform;
          btn.dataset.inverted = inverted;
          btn.style.display = 'flex';
        }
      } else {
        if (g.rx < 1 || g.ry < 1) {
          if (lastBtnKeyRef.current !== 'hidden') {
            lastBtnKeyRef.current = 'hidden';
            btn.style.display = 'none';
          }
          return;
        }
        const rimRight = project(g.cx + g.rx, g.cy);
        const left = `${rimRight.x + 24}px`;
        const top = `${rimRight.y}px`;
        const transform = 'translate(-50%, -50%)';
        const inverted = g.inverted ? 'true' : 'false';
        const btnKey = `${left}|${top}|${transform}|${inverted}`;
        if (btnKey !== lastBtnKeyRef.current) {
          lastBtnKeyRef.current = btnKey;
          btn.style.left = left;
          btn.style.top = top;
          btn.style.transform = transform;
          btn.dataset.inverted = inverted;
          btn.style.display = 'flex';
        }
      }
    }
  }, [actions]);

  const handleToggleInvert = useCallback((e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    const currentArm = armRef.current;
    const g = getGradientToolDraft() ?? restGradientRef.current;
    if (!currentArm || !g) return;
    const next = { ...g, inverted: !g.inverted };
    setGradientToolDraft(next);
    actions.executeCommand(
      currentArm.commit.cmdUid,
      { ...currentArm.commit.base, gradient: next },
      { noundo: true },
    );
  }, [actions]);

  useTicker(renderTick);

  // Armed cursor: the canvas becomes a drawing surface — crosshair over the
  // viewport while the gesture is armed (the TAT injected-style posture; the
  // volatile resolvedCursor service has no gradient branch, so the style
  // sheet is the self-contained seam).
  useEffect(() => {
    if (!armed) return;
    const container = document.querySelector('.editor-viewport-container');
    if (!container) return;
    const onPointerMove = (e: PointerEvent) => {
      const rect = container.getBoundingClientRect();
      pointerViewportRef.current = { x: e.clientX - rect.left, y: e.clientY - rect.top };
    };
    const onPointerLeave = () => {
      pointerViewportRef.current = null;
    };
    container.addEventListener('pointermove', onPointerMove as EventListener);
    container.addEventListener('pointerleave', onPointerLeave);
    container.setAttribute('data-gradient-armed', '');
    const style = document.createElement('style');
    style.id = 'opengpex-gradient-cursor';
    style.textContent =
      // Rule 2 rides the SpringKeyManager's <html data-spring-meta> mirror
      // (the same Cmd flag the gesture's springOverride reads): while CMD is
      // held the armed cursor becomes the MOVE cursor — the press is a
      // whole-gradient translate, not a handle adjust. Later + equally
      // specific + !important beats the crosshair rule above.
      '.editor-viewport-container[data-gradient-armed], .editor-viewport-container[data-gradient-armed] * { cursor: crosshair !important; }' +
      " [data-spring-meta='true'] .editor-viewport-container[data-gradient-armed], [data-spring-meta='true'] .editor-viewport-container[data-gradient-armed] * { cursor: move !important; }";
    document.head.appendChild(style);
    return () => {
      container.removeEventListener('pointermove', onPointerMove as EventListener);
      container.removeEventListener('pointerleave', onPointerLeave);
      pointerViewportRef.current = null;
      container.removeAttribute('data-gradient-armed');
      style.remove();
    };
  }, [armed]);

  if (!armed) return null;
  return (
    // STAGE.VIEWPORT_TOOL: this overlay's own named seat (one step above the
    // SmartGuides) — the slot host (ViewportHUD) carries no z-index, so this
    // value compares directly in the root stacking context and clears the
    // canvas stage's z-index (STAGE.CONTENT = 100). Borrowing the ants slot's
    // OVERLAY seat would leave the tie to DOM order.
    <div
      className="absolute inset-0 pointer-events-none overflow-visible"
      style={{ zIndex: EDITOR_Z_INDEX.STAGE.VIEWPORT_TOOL }}
    >
      <svg className="absolute inset-0 w-full h-full overflow-visible">
        <g ref={bindGradientOverlay} />
      </svg>
      <button
        ref={invertBtnRef}
        type="button"
        title="Invert gradient"
        data-testid="gradient-invert-toggle"
        onClick={handleToggleInvert}
        style={{ display: 'none', transform: 'translate(-50%, -50%)' }}
        className="pointer-events-auto absolute items-center justify-center w-6 h-6 rounded-full border border-white/25 bg-zinc-900/80 text-white/90 shadow-md backdrop-blur-sm outline-none hover:bg-zinc-800 data-[inverted=true]:bg-sky-500 data-[inverted=true]:border-sky-300/70 data-[inverted=true]:text-white cursor-pointer"
      >
        <ArrowUpDown size={12} />
      </button>
    </div>
  );
}
