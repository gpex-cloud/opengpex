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

/**
 * TatTool — the Targeted Adjustment Tool's on-canvas gesture surface (press-the-pixel
 * "press the pixel, drag the band"). Named a TOOL, not an overlay: it MOUNTS
 * on the core `VIEWPORT_OVERLAY` slot, but `plugins/base/overlays/` is a
 * plugin CATEGORY (dock widgets like TabDock) — the shared word would make
 * this read as one of those. It is a tool session that happens to render
 * through the viewport-overlay mounting point.
 *
 * Interaction model (one gesture = ONE undo step):
 *
 * 1. ENTER — only via the HSL panel's bullseye button, which switches
 *    `interactionMode` to `'tat'`. The open string union makes `'tat'` a
 *    first-class mode with zero core changes, and the canvas interaction
 *    layer's handlers gate positively on `'pan'` — so bare-drag panning and
 *    layer-moving are already suppressed here, exactly as they are in
 *    `'sample'` mode. Exit: Escape or right-click (restore `'pan'`) — the
 *    colour sampler's "exit without moving the canvas" semantics.
 *
 * 2. PRESS (primary button, over the document) — opens the undo checkpoint
 *    (`beginHslBandsEdit`, the gesture's ONLY undoable command) and freezes
 *    a GPU snapshot via {@link useTatSnapshot}. When the readback lands the
 *    centre texel under the press point is classified into its HSL band
 *    (document gamut → working gamut → hue → `classifyBand`) and the band is
 *    LOCKED for the whole drag: classification runs ONCE per press, never
 *    per move, so dragging cannot re-route to a neighbouring band mid-gesture
 *    (the classify-once lock — the lock is what makes "pull the greens down"
 *    mean one band for the whole pull).
 *
 * 3. DRAG — vertical only: 1 px = 1 slider unit, up = plus, clamped ±100
 *    (see {@link tatMath}). Each frame parks the merged trio on the volatile
 *    buffer via `fastUpdateHslBands` (live canvas, no Redux dispatch or
 *    React re-render per move); the press checkpoint bookends the whole run.
 *
 * 4. RELEASE — lands the exact final value with one `exact: true` write,
 *    flushes the volatile draft into Redux through the shared commit command
 *    (its body is generic over the buffer, despite the legacy name), closes
 *    the gesture and clears the band lock so the panel's chip highlight
 *    reverts.
 *
 * Feedback: a bullseye reticle follows the pointer over the document (hover
 * does NOT classify — press-only lock); during a drag a floating label near
 * the cursor shows `band · param ±N` with a band-coloured dot.
 *
 * FRAGILITY NOTE (the handlersRef bridge): every handler the native listeners
 * invoke is read through a ref updated on every render, so the listener
 * effect binds ONCE per activation (deps: `[active]`) and a snapshot or
 * signal update mid-press can never tear the listeners down — the colour
 * sampler fixed this exact failure mode the hard way; the bridge is copied
 * discipline, not optional style.
 */

import React, { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useEditorState, useEditorServices, usePluginCommands, usePluginSignals } from "@opengpex/editor/core/context";
import { EDITOR_Z_INDEX } from "@opengpex/editor/core/helpers/config";
import { sampleGpuRawData } from "@opengpex/editor/core/engine/utils/sample-utils";
import type { AdjustmentDrawerCommandsMap, AdjustmentDrawerSignalsMap } from "../commands.d";
import {
  DEFAULT_ARMED_PARAM,
  HSL_BAND_KEYS,
} from "../protocols";
import type { HslBandName, HslBandParam, HslTatSignalValue } from "../protocols";
import { useDragEditGesture, useFilterPreviewCallback, useHotTailGrade } from "../hooks";
import { useTatSnapshot } from "./useTatSnapshot";
import { bandCssColor, classifySampledRgb, cycleTatParam, tatTargetValue } from "./tatMath";
import { geometry } from '@opengpex/editor/core/geometry';

/** Container marker that scopes the hidden-cursor style while TAT is armed. */
const TAT_PICK_ATTR = "data-tat-pick";

/**
 * Topmost-element guard for the "is the pointer ON the image" test. The
 * document RECT alone cannot answer this: the canvas is full-window and the
 * drawers/panels FLOAT over it, so a rect hit-test reports "on the image"
 * while the pointer is actually on drawer chrome — drawing the bullseye
 * under the panel's own cursor (and, worse, letting a panel press start a
 * TAT gesture). The pointer is on the image only when the topmost hit
 * target at that pixel belongs to the VIEWPORT container: drawer bodies,
 * portaled floating panels and HUD chrome all live outside it, while the
 * viewport's own gesture-capture layers (the div stacked over the canvas)
 * live inside. Pointer-events-none overlays are skipped by elementFromPoint.
 * Returns false when the container is unknown (not armed yet).
 */
function pointerOverViewportSurface(
  clientX: number,
  clientY: number,
  container: Element | null,
): boolean {
  if (!container) return false;
  const el = document.elementFromPoint(clientX, clientY);
  return !!el && container.contains(el);
}

/** The armed row's label in the drag readout (house title-case). */
const PARAM_LABELS: Record<HslBandParam, string> = {
  hue: "Hue",
  saturation: "Saturation",
  lightness: "Lightness",
};

export function TatTool() {
  const { state, activeFrame, activeLayer } = useEditorState();
  const { actions } = useEditorServices();
  const {
    beginHslBandsEditCmd,
    fastUpdateHslBandsCmd,
    commitAdjustmentsCmd,
  } = usePluginCommands<AdjustmentDrawerCommandsMap>();
  const { hslTatSignal } = usePluginSignals<AdjustmentDrawerSignalsMap>();

  // Single source of truth for the mode (the panel button toggles it).
  const active = state.interaction.interactionMode === "tat";

  // Gesture bookending: begin() dispatches the undoable checkpoint, end()
  // closes it; the preview-flag callback drops layer resolution while a drag
  // runs on an expensive chain (the shared policy every panel composes).
  const setFilterPreview = useFilterPreviewCallback();
  const gesture = useDragEditGesture(beginHslBandsEditCmd, setFilterPreview);

  // The editable hot tail's hsl arm — read at classification time through a
  // ref so the drag base value is the value the user sees at press, not a
  // stale closure from an earlier render.
  const { grade: tailGrade } = useHotTailGrade("hsl");

  const { requestSnapshot, releaseSnapshot } = useTatSnapshot(activeFrame ?? undefined);

  // ── Overlay render state (display only; the gesture runs on refs) ──
  const [mousePos, setMousePos] = useState({ x: -100, y: -100 });
  const [insideImage, setInsideImage] = useState(false);
  const [pressing, setPressing] = useState(false);
  /** Band the current drag locked onto (null until the readback classifies). */
  const [lockedBand, setLockedBand] = useState<HslBandName | null>(null);
  /** Live slider value for the drag label (null while not dragging). */
  const [dragValue, setDragValue] = useState<number | null>(null);
  /** Display mirror of the armed row (refs drive the gesture; the label renders from state). */
  const [armedParamDisplay, setArmedParamDisplay] = useState<HslBandParam>(DEFAULT_ARMED_PARAM);

  const containerRef = useRef<Element | null>(null);
  const rectRef = useRef<DOMRect | null>(null);
  const rafRef = useRef<number>(0);
  const lastPosRef = useRef<{ x: number; y: number } | null>(null);
  const insideImageRef = useRef(false);
  const pressingRef = useRef(false);
  // ── Press-scoped gesture refs ──
  const pressWorldRef = useRef<{ x: number; y: number } | null>(null);
  const pressClientYRef = useRef(0);
  const baseValueRef = useRef(0);
  const lockedBandRef = useRef<HslBandName | null>(null);
  const armedParamRef = useRef<HslBandParam>(DEFAULT_ARMED_PARAM);
  /** Last value parked on the volatile buffer this drag (skip redundant writes). */
  const lastDispatchRef = useRef<number | null>(null);
  /** Freshest hot-tail grade for the classification-time base read. */
  const gradeRef = useRef(tailGrade.hsl);

  useEffect(() => {
    gradeRef.current = tailGrade.hsl;
  });

  // Per-param values dispatched DURING this gesture. Tab can switch the
  // armed param mid-drag, so the accumulation base must be tracked per
  // param: re-seeding from committed state on a round-trip (sat → hue →
  // sat) would silently drop the draft the first leg already dispatched
  // (the volatile draft is invisible to `gradeRef` until commit).
  const gestureValuesRef = useRef<Record<HslBandParam, number>>({
    hue: 0,
    saturation: 0,
    lightness: 0,
  });

  /** Merge one patch into the shared TAT signal, preserving the other side's field. */
  const writeSignal = useCallback(
    (patch: Partial<HslTatSignalValue>) => {
      if (!hslTatSignal) return;
      const cur = (hslTatSignal.value as HslTatSignalValue | null | undefined) ?? null;
      hslTatSignal.set({
        armedParam: patch.armedParam ?? cur?.armedParam ?? DEFAULT_ARMED_PARAM,
        lockedBand: patch.lockedBand !== undefined ? patch.lockedBand : (cur?.lockedBand ?? null),
      });
    },
    [hslTatSignal],
  );

  // ── Projection helpers (the sampler's cached-rect + live-camera pattern) ──
  const worldAt = useCallback(
    (clientX: number, clientY: number) => {
      const rect = rectRef.current;
      if (!rect || !activeFrame) return null;
      const cam = actions.fast.latestCamera(activeFrame.id);
      if (!cam) return null;
      return geometry.space.screenToWorld(clientX - rect.left, clientY - rect.top, activeFrame.canvas, cam);
    },
    [activeFrame, actions],
  );

  const docContains = useCallback(
    (world: { x: number; y: number }) => {
      if (!activeFrame) return false;
      const x0 = -activeFrame.canvas.w / 2;
      const y0 = -activeFrame.canvas.h / 2;
      return (
        world.x >= x0 &&
        world.y >= y0 &&
        world.x < x0 + activeFrame.canvas.w &&
        world.y < y0 + activeFrame.canvas.h
      );
    },
    [activeFrame],
  );

  // ── Drag write (reads every mutable through refs — called from rAF) ──
  const dispatchDragRef = useRef<(clientY: number) => void>(() => {});
  useEffect(() => {
    dispatchDragRef.current = (clientY: number) => {
      const band = lockedBandRef.current;
      if (!band || !fastUpdateHslBandsCmd) return;
      const value = tatTargetValue(baseValueRef.current, pressClientYRef.current, clientY);
      if (value === lastDispatchRef.current) return; // already parked — byte-stable frame
      lastDispatchRef.current = value;
      gestureValuesRef.current[armedParamRef.current] = value;
      fastUpdateHslBandsCmd.execute({
        patch: { band, patch: { [armedParamRef.current]: value } },
        exact: false,
      });
      setDragValue(value);
    };
  }, [fastUpdateHslBandsCmd]);

  // ── Release: exact write → draft flush → gesture close → unlock ──
  const finishDrag = useCallback(() => {
    if (!pressingRef.current) return;
    pressingRef.current = false;
    setPressing(false);
    const band = lockedBandRef.current;
    // Land the exact final value (also deterministically clears the
    // reduced-resolution preview flag), then flush the volatile draft into
    // Redux. The commit command's body is generic over the buffer — the
    // legacy "Adjustments" name notwithstanding, it commits the active
    // layer's fast-tracked draft regardless of which panel parked it.
    if (band && fastUpdateHslBandsCmd && lastDispatchRef.current !== null) {
      fastUpdateHslBandsCmd.execute({
        patch: { band, patch: { [armedParamRef.current]: lastDispatchRef.current } },
        exact: true,
      });
    }
    commitAdjustmentsCmd?.execute();
    gesture.end();
    lockedBandRef.current = null;
    setLockedBand(null);
    setDragValue(null);
    writeSignal({ lockedBand: null });
    releaseSnapshot();
  }, [fastUpdateHslBandsCmd, commitAdjustmentsCmd, gesture, writeSignal, releaseSnapshot]);
  const finishDragRef = useRef(finishDrag);
  useEffect(() => {
    finishDragRef.current = finishDrag;
  });

  /** Exit TAT mode (Escape / right-click). An in-flight drag is flushed
   *  first so the canvas never keeps a draft the layer state dropped. */
  const exitTat = useCallback(() => {
    finishDragRef.current();
    releaseSnapshot();
    actions.setInteraction({ interactionMode: "pan" });
  }, [actions, releaseSnapshot]);
  const exitTatRef = useRef(exitTat);
  useEffect(() => {
    exitTatRef.current = exitTat;
  });

  // ── Per-activation scope: resolve the viewport container once, track its
  //    page rect (refresh on resize/scroll — pan/zoom does not move it), and
  //    hide the system cursor over the document while the tool is armed. ──
  useEffect(() => {
    if (!active) {
      containerRef.current = null;
      rectRef.current = null;
      return;
    }
    const el = document.querySelector(".editor-viewport-container");
    containerRef.current = el;
    const refreshRect = () => {
      rectRef.current = el?.getBoundingClientRect() ?? null;
    };
    refreshRect();
    window.addEventListener("resize", refreshRect);
    window.addEventListener("scroll", refreshRect, true);
    const style = document.createElement("style");
    style.id = "opengpex-tat-cursor";
    style.textContent = `[${TAT_PICK_ATTR}], [${TAT_PICK_ATTR}] * { cursor: none !important; }\n`;
    document.head.appendChild(style);
    return () => {
      window.removeEventListener("resize", refreshRect);
      window.removeEventListener("scroll", refreshRect, true);
      style.remove();
      (el as HTMLElement | null)?.removeAttribute(TAT_PICK_ATTR);
    };
  }, [active]);

  // ── Native listeners: bound ONCE per activation, handlers via refs ──
  useEffect(() => {
    if (!active) return;

    /** Update the document hit-test → reticle visibility + cursor scope.
     * The rect test (docContains) is necessary but not sufficient: floating
     * panels over the canvas share the document rect, so the viewport-
     * containment guard has the final say. */
    const updateInside = (world: { x: number; y: number } | null, clientX: number, clientY: number) => {
      const inside =
        !!world &&
        !!activeFrame &&
        docContains(world) &&
        pointerOverViewportSurface(clientX, clientY, containerRef.current);
      if (inside === insideImageRef.current) return;
      insideImageRef.current = inside;
      setInsideImage(inside);
      const c = containerRef.current as HTMLElement | null;
      if (!c) return;
      if (inside) c.setAttribute(TAT_PICK_ATTR, "");
      else c.removeAttribute(TAT_PICK_ATTR);
    };

    /**
     * Coalesce pointer work into one animation frame (the sampler's
     * scheduleFrame): the event only records the position; the frame does
     * the projection, the hit-test and the drag dispatch.
     */
    const scheduleFrame = () => {
      if (rafRef.current) return;
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = 0;
        const p = lastPosRef.current;
        if (!p) return;
        setMousePos((prev) =>
          prev.x === p.x && prev.y === p.y ? prev : { x: p.x, y: p.y },
        );
        const world = worldAt(p.x, p.y);
        updateInside(world, p.x, p.y);
        if (pressingRef.current) dispatchDragRef.current(p.y);
      });
    };

    const handleMouseMove = (e: MouseEvent) => {
      lastPosRef.current = { x: e.clientX, y: e.clientY };
      scheduleFrame();
    };

    // Zoom moves the document under a stationary pointer — re-project next
    // frame (the viewport's own wheel handler commits the camera first).
    const handleWheel = () => {
      scheduleFrame();
    };

    const handleMouseDown = (e: MouseEvent) => {
      if (e.button !== 0) return;
      if (!activeFrame || !activeLayer) return;
      // A drag starts ONLY on the document SURFACE; the pasteboard stays
      // native, and floating panels over the document rect are chrome — a
      // press on them must reach the panel, never start a TAT gesture.
      if (!pointerOverViewportSurface(e.clientX, e.clientY, containerRef.current)) return;
      const world = worldAt(e.clientX, e.clientY);
      if (!world || !docContains(world)) return;
      e.preventDefault();
      e.stopPropagation();
      pressingRef.current = true;
      setPressing(true);
      lastPosRef.current = { x: e.clientX, y: e.clientY };
      setMousePos({ x: e.clientX, y: e.clientY });
      pressWorldRef.current = world;
      pressClientYRef.current = e.clientY;
      baseValueRef.current = 0;
      // Tab can re-target the armed row mid-drag: all three bases start at
      // the identity and are re-seeded per band at lock time.
      gestureValuesRef.current = { hue: 0, saturation: 0, lightness: 0 };
      lastDispatchRef.current = null;
      // Arm the row the panel last interacted with (session-wide via the
      // shared signal; falls back to the default row: saturation).
      const sig = (hslTatSignal?.value as HslTatSignalValue | null | undefined) ?? null;
      armedParamRef.current = sig?.armedParam ?? DEFAULT_ARMED_PARAM;
      setArmedParamDisplay(armedParamRef.current);
      // The undoable checkpoint — the ONLY undoable dispatch of the gesture.
      gesture.begin();
      // Freeze the snapshot; classification locks the band when the readback
      // lands (async by nature — GPU render + readback after mousedown).
      void requestSnapshot(world).then((cap) => {
        if (!pressingRef.current || !cap || !pressWorldRef.current) return;
        const block = sampleGpuRawData(cap, pressWorldRef.current.x, pressWorldRef.current.y, 0);
        if (!block) return;
        const i = block.centerIndex;
        const band = classifySampledRgb(
          [block.float[i], block.float[i + 1], block.float[i + 2]],
          cap.gamut,
        );
        // Base = the armed row's committed value for THIS band at lock time.
        lockedBandRef.current = band;
        setLockedBand(band);
        baseValueRef.current = gradeRef.current?.[band]?.[armedParamRef.current] ?? 0;
        // Seed the other rows' bases too — a mid-drag Tab re-target continues
        // from the band's committed value on first visit to that row.
        const lockedTrio = gradeRef.current?.[band] ?? {};
        gestureValuesRef.current = {
          hue: lockedTrio.hue ?? 0,
          saturation: lockedTrio.saturation ?? 0,
          lightness: lockedTrio.lightness ?? 0,
        };
        gestureValuesRef.current[armedParamRef.current] = baseValueRef.current;
        writeSignal({ lockedBand: band });
        // A drag may already be in flight: catch the pointer up so the
        // readback latency never swallows the first travelled units.
        const p = lastPosRef.current;
        if (p) dispatchDragRef.current(p.y);
      });
    };

    const handleMouseUp = (e: MouseEvent) => {
      if (e.button !== 0 || !pressingRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      finishDragRef.current();
    };

    const handleContextMenu = (e: MouseEvent) => {
      // Right-click exits (restore pan) — the sampler's "exit without moving
      // the canvas" semantics. No chrome exception: the TAT has none.
      e.preventDefault();
      e.stopPropagation();
      exitTatRef.current();
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        exitTatRef.current();
      }
      // Mid-drag Tab retargets the armed row (hue → saturation → lightness →
      // hue) — the gesture of "flip the slider I'm driving without
      // letting go of the pixel". Gated on an ACTIVE drag: TAT press is
      // exclusive with every other Tab consumer's mode (clip-mode tool
      // cycling, craft overlays and modal focus loops all require
      // interactionMode ≠ 'tat'), and outside a drag the key passes through
      // untouched — no co-occurrence by construction.
      if (e.key === "Tab" && pressingRef.current) {
        e.preventDefault();
        e.stopPropagation();
        const next = cycleTatParam(armedParamRef.current);
        armedParamRef.current = next;
        setArmedParamDisplay(next);
        // Continue accumulating from THIS gesture's latest dispatched value
        // for the new row (see gestureValuesRef — committed state is stale
        // mid-gesture).
        baseValueRef.current = gestureValuesRef.current[next];
        lastDispatchRef.current = null;
        writeSignal({ armedParam: next });
      }
      // Space (pan) and every other key pass through untouched.
    };

    // Capture phase so this overlay gets first refusal on press / menu / key
    // events; mousemove stays in the bubble phase (viewport hover states).
    document.addEventListener("mousemove", handleMouseMove, false);
    document.addEventListener("wheel", handleWheel, { passive: true });
    document.addEventListener("mousedown", handleMouseDown, true);
    document.addEventListener("mouseup", handleMouseUp, true);
    document.addEventListener("contextmenu", handleContextMenu, true);
    document.addEventListener("keydown", handleKeyDown, true);

    return () => {
      document.removeEventListener("mousemove", handleMouseMove, false);
      document.removeEventListener("wheel", handleWheel);
      document.removeEventListener("mousedown", handleMouseDown, true);
      document.removeEventListener("mouseup", handleMouseUp, true);
      document.removeEventListener("contextmenu", handleContextMenu, true);
      document.removeEventListener("keydown", handleKeyDown, true);
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
      // Teardown mid-drag (mode switched externally, drawer unmounted): the
      // shared finishDrag lands the exact value, flushes the volatile draft
      // into Redux, closes the gesture and clears the band lock — otherwise
      // a stuck checkpoint would swallow the next undo.
      finishDragRef.current();
    };
    // Every handler is read through refs (updated per render), so this
    // effect's identity is `[active]` alone — the sampler's bridge discipline.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  if (!active) return null;

  const bandIndex = lockedBand ? HSL_BAND_KEYS.indexOf(lockedBand) : -1;

  return createPortal(
    <div className="fixed inset-0 select-none pointer-events-none" style={{ zIndex: EDITOR_Z_INDEX.TOP.ACTIVE_TOOL_OVERLAY }}>
      {/* Bullseye reticle over the document (or while a drag is held). The
          concentric-ring target — the classic TAT mark — is deliberately a
          DIFFERENT shape family from the eyedropper's fine crosshair: this
          tool locks onto a colour region and adjusts it, it never samples a
          swatch. On lock the rings take the band's colour, so "which band am
          I driving" is answered by the cursor itself before the readout
          even appears. */}
      {(insideImage || pressing) && (
        <div className="fixed pointer-events-none" style={{ left: mousePos.x, top: mousePos.y, transform: "translate(-50%, -50%)" }}>
          <svg width="40" height="40" viewBox="0 0 40 40" fill="none" className="overflow-visible">
            {(() => {
              const accent = pressing && lockedBand ? bandCssColor(bandIndex) : null;
              return (
                <>
                  <g stroke="#000" strokeOpacity="0.4" strokeWidth="3.25" fill="none">
                    <circle cx="20" cy="20" r="13" />
                    <circle cx="20" cy="20" r="7" stroke={accent ?? undefined} />
                    <circle cx="20" cy="20" r="2" fill={accent ?? "none"} stroke="none" />
                  </g>
                  <g stroke="#fff" strokeWidth="1.5" fill="none">
                    <circle cx="20" cy="20" r="13" />
                    <circle cx="20" cy="20" r="7" stroke={accent ?? undefined} />
                    <circle cx="20" cy="20" r="2" fill={accent ?? "none"} stroke="none" />
                  </g>
                </>
              );
            })()}
          </svg>
        </div>
      )}

      {/* Drag readout: band · param ±N with a band-coloured dot. Hover shows
          the reticle only — classification is press-only, never per-move. */}
      {pressing && lockedBand && dragValue !== null && bandIndex >= 0 && (
        <div
          className="fixed pointer-events-none flex items-center gap-1.5 px-2 py-1 rounded-md border border-zinc-700/60 bg-black/75 backdrop-blur-sm text-[10px] font-black tracking-widest text-white"
          style={{ left: mousePos.x + 18, top: mousePos.y + 18 }}
        >
          <span
            className="inline-block w-2.5 h-2.5 rounded-full ring-1 ring-white/60"
            style={{ background: bandCssColor(bandIndex) }}
          />
          <span className="uppercase">
            {lockedBand} · {PARAM_LABELS[armedParamDisplay]}
          </span>
          <span className="font-mono">
            {dragValue > 0 ? "+" : ""}
            {dragValue}
          </span>
        </div>
      )}
    </div>,
    document.body,
  );
}

export default TatTool;
