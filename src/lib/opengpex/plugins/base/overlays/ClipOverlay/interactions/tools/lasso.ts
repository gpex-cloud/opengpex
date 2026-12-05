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

import {
  InteractionHandler,
  LocalPoint,
  LocalPolygon,
  Frame,
  GeometryService,
  asLocalPoint,
} from '@opengpex/editor/core/types';
import { getClipBox } from '@opengpex/editor/core/helpers/selection';
import { ClipOptionsAPI } from '../../../../options/ClipOptions/protocols';
import type { ClipToolAAMap } from '../../../../options/ClipOptions/protocols';
import { makeClipToolGuard, commitPeelOnFreshDraw } from '../guard';
import { booleanOpFromModifiers, combineWithSelection, intersectPolygonWithCanvas } from '../boolean';


/**
 * lassoPreviewPathRef
 *
 * Module-level shared ref slot for the live lasso preview SVG <path>. The
 * ClipOverlay component (`components.tsx`) installs the DOM element here on
 * mount, and `createLassoHandler` reads it during `onStart` / `onMove` / `onEnd`
 * to update the screen-space `d` attribute **without going through React or
 * the redux store**.
 *
 * Rationale: the lasso trail is a high-frequency, throwaway visual — pushing
 * it through `setIrregularCropBox` per pointermove would (a) spam the undo
 * stack, (b) re-render the entire React tree, (c) defeat fast-track. Mirrors
 * the BrushOverlay's "draw on offscreen canvas, commit on pointerup" pattern.
 */
export const lassoPreviewPathRef: { current: SVGPathElement | null } = { current: null };

// ─── Internal Helpers ──────────────────────────────────────────────────────────

/**
 * Encode a frame-local LocalPoint trail into a screen-space SVG `d` attribute.
 * The lasso preview path lives at viewport (0, 0) (no group transform), so we
 * project frame-local → screen on every emit.
 *
 * We deliberately do NOT append a trailing `Z` here: while the user is still
 * dragging, the polygon is unfinished and a closing segment would spuriously
 * connect the cursor back to the start point.
 */
function buildScreenPathD(
  trail: LocalPoint[],
  e: { activeFrame: Frame; geometry: GeometryService }
): string {
  if (trail.length < 2) return '';
  const segs: string[] = [];
  for (let i = 0; i < trail.length; i++) {
    const p = trail[i];
    const sp = e.geometry.space.localToScreen(p.x, p.y, e.activeFrame.camera);
    segs.push(`${i === 0 ? 'M' : 'L'} ${sp.x} ${sp.y}`);
  }
  return segs.join(' ');
}

// Dev-only trace for debugging lasso event dispatch issues.
const LASSO_TRACE = false;
function lassoTrace(...args: unknown[]) {
  if (LASSO_TRACE) console.info('[Lasso]', ...args);
}

function clearPreview() {
  if (lassoPreviewPathRef.current) {
    lassoPreviewPathRef.current.setAttribute('d', '');
  }
}

// ─── Handler ───────────────────────────────────────────────────────────────────

/**
 * createLassoHandler — free-form polygon selection
 *
 * Lifecycle:
 *   onStart     start trail with first frame-local point + clear preview
 *   onMove      append point, repaint preview path d (screen space, no redux)
 *   onEnd       (≥3 points) → compute bounds → asLocalPolygon → write clip slot
 *               always clear preview + reset trail
 */
/**
 * Snap-to-start threshold in screen pixels.
 * Uses the same dynamic-threshold concept from core/geometry/operators/snapping.ts:
 *   screenThreshold / cameraScale → constant visual radius regardless of zoom.
 */
const SNAP_TO_START_SCREEN_PX = 10;

export const createLassoHandler = (): InteractionHandler => {
  let trail: LocalPoint[] = [];
  let active = false;
  // Cached AA state for the current gesture — read once at onStart.
  let gestureAA = true;
  // Cached toolbar feather for the current gesture — a fresh (replacing)
  // draw bakes the current slider value into the new selection; a boolean
  // combine ignores this (the result inherits the BASE selection's flags).
  let gestureFeather = 0;
  // Selection entity present when the gesture started. Boolean combine
  // (Shift/Alt) folds the freshly drawn polygon into this base instead of
  // replacing it. Immutable store updates keep the captured reference intact
  // while the gesture runs.
  let gestureBase: LocalPolygon | null = null;
  // Whether the current pointer is snapped to start (within threshold).
  let snappedToStart = false;

  return {
    id: 'clip-lasso',
    priority: 110,
    // Shift/Alt spring channels: lasso drawing claims them for boolean
    // union/difference (see the rect handler for the full rationale).
    springOverride: ['shift', 'alt'],

    test: (e) => {
      if (!makeClipToolGuard('lasso')(e)) return false;

      const me = e.nativeEvent as MouseEvent;
      const target = me.target as HTMLElement;
      if (target.closest('button, a, input, [data-role="ui"], [contenteditable]')) return false;

      // Accept clicks outside canvas — onStart will clamp to canvas edge.
      // This allows starting a lasso selection from the canvas border
      // (Photoshop-style edge-aligned selection workflow).
      // Bare spring fallback: Shift/Alt held with no selection to combine
      // into → yield the press to the global layer-move spring. The handler
      // declares the channels via springOverride (boolean union/difference).
      if ((e.spring.shift || e.spring.alt) && !getClipBox(e.activeFrame)) return false;
      return true;
    },

    onStart: (e) => {
      // A fresh plain draw while a peel session is undecided is an
      // implicit COMMIT (the settle bakes async) and the gesture is
      // CONSUMED: `active` stays false, so onMove never trails and onEnd
      // never writes a replacement selection or clears the slot
      // (ruling 2026-12-06, superseding the 2026-11-04 implicit-cancel).
      if (commitPeelOnFreshDraw(e)) return;
      active = true;
      const clipBox = getClipBox(e.activeFrame);
      // Fresh gesture with no selection on canvas: inherit the lasso tool's
      // persistent AA preset; an existing selection keeps its own entity flag.
      const toolAAMap = e.state.getStateSignal<ClipToolAAMap | undefined>(ClipOptionsAPI.signals.clipToolAA);
      gestureAA = clipBox ? (clipBox.antiAliased ?? true) : (toolAAMap?.lasso ?? false);
      gestureFeather = e.state.getStateSignal<number | undefined>(ClipOptionsAPI.signals.clipFeather) ?? 0;
      gestureBase = clipBox;

      let { x: clampedX, y: clampedY } = e.geometry.space.clampPointToRect(e.point.canvas, e.activeFrame.canvas);
      // Always snap to pixel grid — ensures integer coordinates regardless of AA mode.
      // This aligns lasso behavior with rect/wand (always pixel-aligned vertices),
      // fixes floating-point dimensions in LayerDimensionsPanel, and guarantees
      // correct stair-stepping when AA is toggled off after drawing.
      const snappedStart = e.geometry.snapping.snapToPixel({ x: clampedX, y: clampedY });
      clampedX = snappedStart.x;
      clampedY = snappedStart.y;
      trail = [asLocalPoint({ x: clampedX, y: clampedY })];
      if (lassoPreviewPathRef.current) {
        const sp = e.geometry.space.localToScreen(clampedX, clampedY, e.activeFrame.camera);
        lassoPreviewPathRef.current.setAttribute('d', `M ${sp.x} ${sp.y}`);
      }
      lassoTrace('onStart', 'trail=', trail.length, 'previewRef=', !!lassoPreviewPathRef.current, 'aa=', gestureAA);
    },

    onMove: (e) => {
      if (!active) return;
      // Drag-time freedom: the trail may wander outside the canvas (the
      // preview line draws into the workspace — accepted display state). The
      // canvas constraint applies at COMMIT time (onEnd intersects the ring
      // with the canvas). The start point stays edge-clamped in onStart: an
      // outside-canvas press begins the trail at the nearest canvas edge
      // (Photoshop Marquee behavior).
      const snappedMove = e.geometry.snapping.snapToPixel({ x: e.point.canvas.x, y: e.point.canvas.y });
      const pointX = snappedMove.x;
      const pointY = snappedMove.y;

      // ── Snap-to-start: dynamic threshold (constant screen px regardless of zoom) ──
      // Mirrors the pattern from core/geometry/operators/snapping.ts:
      //   dynamicThreshold = screenThreshold / cameraScale
      const start = trail[0];
      if (trail.length >= 8 && start) {
        const startScreen = e.geometry.space.localToScreen(start.x, start.y, e.activeFrame.camera);
        const curScreen = e.geometry.space.localToScreen(pointX, pointY, e.activeFrame.camera);
        const screenDist = Math.hypot(curScreen.x - startScreen.x, curScreen.y - startScreen.y);

        if (screenDist < SNAP_TO_START_SCREEN_PX) {
          // Snap: don't append the wobbly point, just show closed preview
          snappedToStart = true;
          if (lassoPreviewPathRef.current) {
            lassoPreviewPathRef.current.setAttribute('d', buildScreenPathD(trail, e) + ' Z');
          }
          return;
        }
      }

      // Not snapped — reset flag and append normally
      snappedToStart = false;
      const p = asLocalPoint({ x: pointX, y: pointY });
      trail.push(p);
      if (lassoPreviewPathRef.current) {
        lassoPreviewPathRef.current.setAttribute('d', buildScreenPathD(trail, e));
      }
      if (trail.length % 5 === 0) {
        lassoTrace('onMove', 'trail=', trail.length);
      }
    },

    onEnd: (e) => {
      let committed = false;
      try {
        if (!active) return;

        // Static click (no meaningful drag) = clear selection (Photoshop behavior).
        // Unified with clipbox: single click dismisses, no double-click needed.
        if (trail.length < 3) {
          e.actions.executeCommand(ClipOptionsAPI.commands.resetBox.uid);
          return;
        }

        // ── Snap-to-start spike trim ──
        // If the user released while snapped to start, trim trailing points
        // that wandered into the snap radius. This removes the V-shaped spike
        // that forms when the cursor oscillates near the start point.
        if (snappedToStart && trail.length > 3) {
          const start = trail[0];
          // Use canvas-local distance with a generous radius (dynamic threshold
          // converted to local space). We trim from the end while points are
          // within 2× the snap threshold in local coords.
          const cameraScale = e.activeFrame.camera?.k || 1;
          const localThreshold = (SNAP_TO_START_SCREEN_PX * 2) / cameraScale;
          while (trail.length > 3) {
            const last = trail[trail.length - 1];
            const dist = Math.hypot(last.x - start.x, last.y - start.y);
            if (dist < localThreshold) {
              trail.pop();
            } else {
              break;
            }
          }
        }

        const ring = trail.slice();

        // ── Draw-entry canvas intersection ──
        // The draw entry is the one canvas-constrained entry: the committed
        // ring is intersected with the canvas first. A ring entirely outside
        // clips to nothing → discard the write ("drawn outside the canvas =
        // nothing drawn"). Area validation runs AFTER the clip so a huge
        // sweep that lands entirely outside the canvas is not counted as a
        // valid selection.
        const clipped = intersectPolygonWithCanvas([ring], e.activeFrame.canvas, e.geometry, {
          antiAliased: gestureAA,
          feather: gestureFeather,
        });
        if (!clipped) {
          return;
        }

        // Area validation: discard micro-drags (measured on the clipped ring
        // — the part that will actually become the selection).
        const MIN_LASSO_AREA = 8;
        if (e.geometry.polygon.computeRingArea(clipped.rings[0]) < MIN_LASSO_AREA) {
          return;
        }

        const polygon = clipped;

        // Boolean combine (P5): Shift unions / Alt subtracts the new lasso
        // into the selection that existed when the gesture started. The
        // worker roundtrip is awaited in a detached async block — onEnd's
        // return value is ignored by the dispatcher, and the single
        // updateFrame below (whether raw or combined) keeps one undo step.
        const op = booleanOpFromModifiers(e.spring.shift, e.spring.alt);
        if (op && gestureBase) {
          const base = gestureBase;
          void combineWithSelection(base, polygon, op, e.geometry).then((combined) => {
            e.actions.updateFrame(e.activeFrame.id, { confinement: combined });
          });
        } else {
          e.actions.updateFrame(e.activeFrame.id, { confinement: polygon });
        }
        committed = true;

      } finally {
        lassoTrace('onEnd  ', 'trail=', trail.length, 'committed=', committed, 'snapped=', snappedToStart);
        trail = [];
        active = false;
        gestureAA = true;
        gestureFeather = 0;
        gestureBase = null;
        snappedToStart = false;
        clearPreview();
      }
    },
  };
};
