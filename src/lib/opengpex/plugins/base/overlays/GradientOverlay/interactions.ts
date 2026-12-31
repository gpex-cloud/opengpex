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

/**
 * interactions.ts — the gradient-mask canvas gesture: one InteractionHandler
 * serving BOTH the draw gesture (press-drag defines a linear gradient or a
 * radial ellipse) and the handle re-edit gesture (armed from a LayersDrawer
 * gradient row or an arm row's click-to-preset; dragging a handle previews
 * live). A non-degenerate release COMMITS through the consumer-owned command
 * carried in the arm payload and closes the session; Esc (mid-stroke, via
 * the dispatcher's cancelAll) discards it.
 *
 * Arm contract: the handler only claims drags while
 * `GradientOverlayAPI.signals.gradientDraw` carries a `GradientDrawState`
 * (the arm rows and the LayersDrawer mask rows write it; `null` = disarmed;
 * a preset arm carries `preset: true` — an empty-canvas press starts a fresh
 * draw replacing the preset, and a degenerate release accepts the preset).
 * Esc rides the dispatcher's cancelAll → `onCancel` (discard + disarm).
 * The overlay component's ticker loop is the SINGLE renderer: it writes the
 * shared draft's markup straight into the module-level SVG group (the
 * writers in ./overlayLayer) via innerHTML — the lasso preview path's
 * "no React / no store per frame" posture; the handler only mutates the
 * draft.
 *
 * Coordinates: the interaction event's `point.canvas` is FRAME canvas px;
 * gradient parameters are LAYER-LOCAL px (the mask's own space), converted
 * through `geometry.transform.getLayerLocalMatrix(layer, frame).inverse()`
 * — the Retouch/Pen sessions' mapping. Screen-space rendering converts back
 * with the forward matrix + `space.localToScreen` (camera).
 */

import type { InteractionEvent, InteractionHandler } from '@opengpex/editor/core/types/plugins';
import type { Layer } from '@opengpex/editor/core/types';
import type { GradientCoverage } from '@opengpex/editor/core/types/models';
import { GradientOverlayAPI, type GradientDrawState } from './protocols';
import { clearGradientOverlay } from './gradient/overlay';
import {
  setGradientToolDraft,
  setGradientToolActiveHandle,
  setGradientToolDragging,
  getGradientToolDraft,
  resetGradientToolState,
} from './gradient/toolState';
import { getClipBox } from '@opengpex/editor/core/helpers/selection';
import { geometry } from '@opengpex/editor/core/geometry';
import { FILTER_PREVIEW_WINDOW_KEY } from '@opengpex/editor/core/state/volatile/stations/filter';

/** The gradient-draw signal's full uid (the key under interaction.signals). */
const ARM_UID = GradientOverlayAPI.signals.gradientDraw;

/** Handle grab tolerance in SCREEN px (converted per-press to layer-local). */
const HANDLE_TOLERANCE_SCREEN_PX = 10;

/** A drag shorter than this (screen px) is a click, not a gradient draw. */
const MIN_DRAW_SCREEN_PX = 4;

/** The event's active layer — resolved off the frame (the Retouch handler's shape). */
function activeLayerOf(e: InteractionEvent): Layer | null {
  const frame = e.activeFrame;
  const id = frame.activeLayerId;
  return id ? frame.layers.byId[id] ?? null : null;
}

/** Read the armed payload off the event's interaction state. */
function readArm(e: InteractionEvent): GradientDrawState | null {
  const raw = e.state.interaction.signals[ARM_UID];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  // Signal payloads cross the store as untyped interaction values.
  const arm = raw as unknown as GradientDrawState;
  return arm.layerId ? arm : null;
}

/** Whether the pointer event lands on floating UI (never a canvas gesture). */
function overUi(e: InteractionEvent): boolean {
  const target = (e.nativeEvent as MouseEvent | undefined)?.target;
  return target instanceof Element && !!target.closest('button, a, input, [data-role="ui"], [contenteditable]');
}

export function createGradientToolHandler(): InteractionHandler {
  // ── Gesture-scoped state (the handler instance lives for the session) ──
  // The DRAFT itself lives in ./toolState (the rAF renderer's read side);
  // this closure keeps only the press-scoped bookkeeping.
  let arm: GradientDrawState | null = null;
  /** Press anchor in layer-local px (move-mode delta base). */
  let pressLocal: { x: number; y: number } | null = null;
  /** Draft snapshot at press — the base every move-delta applies to. */
  let draftAtPress: GradientCoverage | null = null;
  /** Active handle id in re-edit mode ('p0' | 'p1' | 'mid' | 'move' | 'center' | 'rx' | 'ry'), or null. */
  let activeHandle: string | null = null;
  /** Press screen point (degenerate-draw gate). */
  let pressScreen: { x: number; y: number } | null = null;
  /**
   * Preset-arm empty-canvas press: the drag from here is a FRESH DRAW that
   * replaces the preset (the ACR posture) instead of a handle/whole-move.
   * A degenerate release accepts the preset unchanged — see onEnd.
   */
  let freshDraw = false;

  const clearPreviewFlag = (e: InteractionEvent) => {
    // The drag-time freeze flag: the whole-chain preview flag the gradient
    // drag used to write is retired — the feedback moved to the drawer's
    // preview window (per-tick crop renders, fed by the preview command's
    // draft writes) + the overlay's weight shading, and the MAIN canvas
    // freezes for the gesture, rendering 1:1 once at release.
    if (arm?.commit.previewCmdUid) {
      e.actions.fast.setTransient(FILTER_PREVIEW_WINDOW_KEY, null);
    }
  };

  const disarm = (e: InteractionEvent) => {
    clearPreviewFlag(e);
    pressLocal = null;
    draftAtPress = null;
    activeHandle = null;
    pressScreen = null;
    freshDraw = false;
    resetGradientToolState();
    // Immediate clear: the overlay component's rAF stops on the arm flip,
    // and this clears any last frame in between.
    clearGradientOverlay();
    e.actions.setStateSignal(ARM_UID, null);
  };

  /** Frame canvas px → layer-local px through the active layer's inverse pose. */
  const toLayer = (e: InteractionEvent): { x: number; y: number } => {
    const layer = activeLayerOf(e)!;
    const inv = geometry.transform.getLayerLocalMatrix(layer, e.activeFrame).inverse();
    return inv.apply({ x: e.point.canvas.x, y: e.point.canvas.y });
  };

  /** The gesture's current draft (lives in toolState, shared with the renderer). */
  const getDraft = () => getGradientToolDraft();

  /** Screen px → layer-local px at the CURRENT camera + layer pose. */
  const toleranceLocal = (e: InteractionEvent): number => {
    const layer = activeLayerOf(e)!;
    const fwd = geometry.transform.getLayerLocalMatrix(layer, e.activeFrame);
    const layerScale = Math.hypot(fwd.a, fwd.b) || 1;
    const cameraZoom = e.activeFrame.camera?.k || 1;
    return HANDLE_TOLERANCE_SCREEN_PX / (cameraZoom * layerScale);
  };

  /** Nearest handle of the draft within tolerance, or null. */
  function pickHandle(e: InteractionEvent, g: GradientCoverage): string | null {
    const p = toLayer(e);
    const tol = toleranceLocal(e);
    const near = (hx: number, hy: number) => Math.hypot(p.x - hx, p.y - hy) <= tol;
    if (g.kind === 'linear') {
      if (near(g.x0, g.y0)) return 'p0';
      if (near(g.x1, g.y1)) return 'p1';
      const m = Math.min(0.95, Math.max(0.05, g.midpoint ?? 0.5));
      if (near(g.x0 + (g.x1 - g.x0) * m, g.y0 + (g.y1 - g.y0) * m)) return 'mid';
    } else {
      const plateau = Math.min(1, Math.max(0, g.plateau ?? 0));
      if (near(g.cx - g.rx * Math.max(0.08, plateau), g.cy)) return 'plateau';
      if (near(g.cx, g.cy)) return 'center';
      if (near(g.cx + g.rx, g.cy)) return 'rx';
      if (near(g.cx, g.cy + g.ry)) return 'ry';
    }
    return null;
  }

  return {
    id: 'gradient-tool',
    // 135: above clip-selection-move (130) — an ARMED gradient session owns
    // the canvas (handles + redraw/move), even when the document holds an
    // active selection whose move-handler would otherwise swallow every
    // in-selection drag; below the real drawing tools (brush/eraser/marker/
    // pen/retouch ≥ 145) so an armed gradient never steals their presses.
    //
    // springOverride 'meta': while CMD is held, this handler claims presses
    // (instead of the global layer-move fallback) as WHOLE-GRADIENT MOVE —
    // the platform's "spring key = move the object" semantics applied to the
    // armed gradient (translate both points, shape untouched). Requires an
    // armed session: with none, test returns false and Cmd+drag stays the
    // layer move.
    priority: 135,
    springOverride: 'meta',
    test(e: InteractionEvent): boolean {
      const armed = readArm(e);
      if (!armed) return false;
      if (e.spring.alt) return false;
      if (overUi(e)) return false;
      const layer = activeLayerOf(e);
      if (!layer || layer.id !== armed.layerId) return false;
      const frame = e.activeFrame;
      return geometry.space.isPointInRect(
        e.point.canvas,
        { x: 0, y: 0, w: frame.canvas.w, h: frame.canvas.h },
      );
    },

    onStart(e: InteractionEvent): void {
      arm = readArm(e);
      if (!arm) return;
      pressLocal = toLayer(e);
      pressScreen = { x: e.point.screen.x, y: e.point.screen.y };
      setGradientToolDragging(true);
      // The main-canvas freeze engages at PRESS (the mask shows immediately
      // over a frozen frame); a preview-consumer-less arm never freezes —
      // nothing would update behind it.
      if (arm.commit.previewCmdUid) {
        e.actions.fast.setTransient(FILTER_PREVIEW_WINDOW_KEY, true);
      }

      if (arm.mode === 'edit' && arm.editGradient) {
        // Pick the FRESHEST geometry: the live draft when one exists, else
        // the arm-time snapshot. Both are correct by construction — a sticky
        // session keeps the draft across releases (the draft IS the committed
        // value), and a consumer that re-projects its sessions resets the
        // draft with every re-arm, making the snapshot fresh. The snapshot is
        // only ever the pre-stroke baseline (the consumer snapshotted the
        // carrier's committed gradient / the synthesized preset at arm time;
        // this plugin never reaches into consumer entry lists).
        const g = getDraft() ?? arm.editGradient;
        draftAtPress = { ...g };
        // CMD (the meta spring) = WHOLE-GRADIENT MOVE: translate both points,
        // shape untouched — it overrides handle-adjust and fresh-draw for the
        // duration of the press (the spring key means "move the object").
        if (e.spring.meta) {
          activeHandle = g.kind === 'linear' ? 'move' : 'center';
          setGradientToolDraft(draftAtPress);
          setGradientToolActiveHandle(activeHandle);
          return;
        }
        activeHandle = pickHandle(e, g);
        if (!activeHandle && arm.preset) {
          // Preset arm, empty-canvas press: a FRESH DRAW replaces the preset
          // (ACR posture — drag anywhere to redefine; the preset's own
          // handles still adjust/move). The seed draft anchors at the press
          // point exactly like draw mode; a degenerate release accepts the
          // preset unchanged (see onEnd).
          freshDraw = true;
          activeHandle = null;
          setGradientToolActiveHandle(null);
          setGradientToolDraft(
            arm.kind === 'linear'
              ? { kind: 'linear', x0: pressLocal.x, y0: pressLocal.y, x1: pressLocal.x, y1: pressLocal.y }
              : { kind: 'radial', cx: pressLocal.x, cy: pressLocal.y, rx: 0, ry: 0, angleDeg: 0 },
          );
          return;
        }
        if (!activeHandle) {
          // Press outside every handle but inside the gesture: treat as a
          // whole-gradient MOVE (translates p0/p1 without altering midpoint).
          activeHandle = g.kind === 'linear' ? 'move' : 'center';
        }
        setGradientToolDraft(draftAtPress);
        setGradientToolActiveHandle(activeHandle);
        return;
      }

      // Draw mode: the press seeds the gradient's anchor point.
      const draft: GradientCoverage =
        arm.kind === 'linear'
          ? { kind: 'linear', x0: pressLocal.x, y0: pressLocal.y, x1: pressLocal.x, y1: pressLocal.y }
          : { kind: 'radial', cx: pressLocal.x, cy: pressLocal.y, rx: 0, ry: 0, angleDeg: 0 };
      setGradientToolDraft(draft);
      // One-shot hint: with an active selection the tail's frozen shape keeps
      // intersecting the gradient (shape ∩ gradient product coverage).
      if (getClipBox(e.activeFrame)) {
        e.actions.notifyHUD('Gradient combines with the active selection (intersection).', 'info');
      }
    },

    onMove(e: InteractionEvent): void {
      if (!arm || !pressLocal) return;
      const p = toLayer(e);
      const draft = getDraft();
      let nextDraft: GradientCoverage | null = null;

      if (arm.mode === 'edit' && !freshDraw && draft && draftAtPress) {
        // Handle drags rewrite the draft from the press-time snapshot
        // (parameters are readonly — every branch builds the next value).
        const base = draftAtPress;
        let g: GradientCoverage = base;
        if (activeHandle === 'move' || activeHandle === 'center') {
          const dx = p.x - pressLocal.x;
          const dy = p.y - pressLocal.y;
          g = base.kind === 'linear'
            ? { ...base, x0: base.x0 + dx, y0: base.y0 + dy, x1: base.x1 + dx, y1: base.y1 + dy }
            : { ...base, cx: base.cx + dx, cy: base.cy + dy };
        } else if (base.kind === 'linear' && activeHandle === 'mid') {
          // Project pointer onto p0 -> p1 and clamp to [0.05, 0.95] so the
          // 50% transition isoline slides along the axis without moving p0/p1.
          const vx = base.x1 - base.x0;
          const vy = base.y1 - base.y0;
          const lenSq = vx * vx + vy * vy;
          const rawM = lenSq > 1e-6 ? ((p.x - base.x0) * vx + (p.y - base.y0) * vy) / lenSq : 0.5;
          const midpoint = Math.min(0.95, Math.max(0.05, rawM));
          g = { ...base, midpoint };
        } else if (base.kind === 'linear' && (activeHandle === 'p0' || activeHandle === 'p1')) {
          g = activeHandle === 'p0'
            ? { ...base, x0: p.x, y0: p.y }
            : { ...base, x1: p.x, y1: p.y };
        } else if (base.kind === 'radial' && activeHandle === 'plateau') {
          // Track the negative rx axis from center (0) to outer rim (1).
          const plateau = Math.min(1, Math.max(0, (base.cx - p.x) / Math.max(base.rx, 1)));
          g = { ...base, plateau };
        } else if (base.kind === 'radial' && (activeHandle === 'rx' || activeHandle === 'ry')) {
          // Radius handles track the pointer distance from the centre along
          // their own axis (unsigned, minimum 1px keeps the ellipse real).
          const dx = Math.abs(p.x - base.cx);
          const dy = Math.abs(p.y - base.cy);
          g = activeHandle === 'rx'
            ? { ...base, rx: Math.max(1, dx) }
            : { ...base, ry: Math.max(1, dy) };
        }
        nextDraft = g;
        setGradientToolDraft(g);
      } else if (draft) {
        // Draw mode: the drag defines the free end / radii.
        nextDraft = draft.kind === 'linear'
          ? { ...draft, x1: p.x, y1: p.y }
          : {
            ...draft,
            rx: Math.max(0, Math.abs(p.x - draft.cx)),
            ry: Math.max(0, Math.abs(p.y - draft.cy)),
          };
        setGradientToolDraft(nextDraft);
      }
      // Forward the in-flight draft to the consumer's volatile preview command
      // (when supplied) so rendered pixels track the drag without writing
      // undoable Redux state. Mark the layer as in interactive preview so the
      // coverage bake downsamples during drag and re-bakes exact 1:1 on release.
      if (nextDraft && arm.commit.previewCmdUid) {
        // Freeze the main canvas for the gesture (the feedback lives in the
        // preview window + the overlay shading); the preview command's draft
        // write below still lands per tick, which is exactly what feeds the
        // window's per-frame render.
        e.actions.fast.setTransient(FILTER_PREVIEW_WINDOW_KEY, true);
        e.actions.executeCommand(arm.commit.previewCmdUid, { ...arm.commit.base, gradient: nextDraft });
      }
      // NO DOM write here: the overlay component's ticker loop is the single
      // renderer — it re-projects the draft every frame, so pan/zoom (the
      // volatile camera lane, invisible to React) tracks live too.
    },

    onEnd(e: InteractionEvent): void {
      const draft = getDraft();
      const previewLayerId = arm?.commit.previewCmdUid ? arm.layerId : null;
      const discardPreview = () => {
        if (previewLayerId) {
          e.actions.fast.setTransient(FILTER_PREVIEW_WINDOW_KEY, null);
          e.actions.fast.discardLayerDraft(previewLayerId);
        }
      };
      if (!arm || !draft) {
        discardPreview();
        disarm(e);
        return;
      }
      const g = draft;

      if (arm.mode === 'draw' || freshDraw) {
        // Draw-mode degeneracy: a shorter-than-click drag is a withdrawal,
        // not a gradient (lasso's degenerate-ring drop, in screen distance);
        // a radial with a collapsed axis never reaches the document either.
        // On a PRESET arm the degenerate release means a bare click — that
        // ACCEPTS the preset unchanged (commit it; a sticky session keeps
        // rendering the accepted geometry, so the draft must follow).
        const screenDist = pressScreen
          ? Math.hypot(e.point.screen.x - pressScreen.x, e.point.screen.y - pressScreen.y)
          : 0;
        const degenerate =
          screenDist < MIN_DRAW_SCREEN_PX ||
          (g.kind === 'radial' && (g.rx < 1 || g.ry < 1));
        if (degenerate) {
          if (freshDraw && draftAtPress) {
            // In-session releases ride NOUNDO (no undo boundary) — the
            // session's entry checkpoint owns the undo step (one gradient
            // session = one undo entry).
            e.actions.executeCommand(arm.commit.cmdUid, { ...arm.commit.base, gradient: draftAtPress }, { noundo: true });
            setGradientToolDraft(draftAtPress);
          }
          discardPreview();
          if (!arm.sticky) {
            disarm(e);
            return;
          }
        } else {
          e.actions.executeCommand(arm.commit.cmdUid, { ...arm.commit.base, gradient: g }, { noundo: true });
          discardPreview();
          if (!arm.sticky) {
            disarm(e);
            return;
          }
        }
      } else {
        e.actions.executeCommand(
          arm.commit.cmdUid,
          { ...arm.commit.base, gradient: g },
          arm.sticky ? { noundo: true } : undefined,
        );
        discardPreview();
        if (!arm.sticky) {
          disarm(e);
          return;
        }
      }

      // A STICKY session survives the committing release: the overlay stays
      // up for further drags — show/hide belongs to the consumer's lifecycle
      // state, never to the gesture. Only the press-scoped bookkeeping
      // resets; the draft (== the committed gradient) keeps rendering until
      // the consumer's re-arm refreshes the arm snapshot.
      pressLocal = null;
      draftAtPress = null;
      activeHandle = null;
      setGradientToolActiveHandle(null);
      setGradientToolDragging(false);
      pressScreen = null;
      freshDraw = false;
    },

    onCancel(e: InteractionEvent): void {
      if (arm?.commit.previewCmdUid) {
        e.actions.fast.setTransient(FILTER_PREVIEW_WINDOW_KEY, null);
        e.actions.fast.discardLayerDraft(arm.layerId);
      }
      // Esc cancels the STROKE, not the session: a sticky session restores
      // the press-time baseline and stays armed (its show/hide owner is the
      // consumer's lifecycle state); a gesture-lifetime session discards.
      if (arm?.sticky) {
        if (draftAtPress) setGradientToolDraft(draftAtPress);
        pressLocal = null;
        draftAtPress = null;
        activeHandle = null;
        setGradientToolActiveHandle(null);
        setGradientToolDragging(false);
        pressScreen = null;
        freshDraw = false;
        return;
      }
      disarm(e);
    },
  };
}
