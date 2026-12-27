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
 * useTatSnapshot — the Targeted Adjustment Tool's freeze-snapshot capture.
 *
 * The capture DISCIPLINE is deliberately mirrored from the colour sampler's
 * `useColorOptions` (plugins/base/options/ColorOptions/hooks.ts): same ROI
 * rule (visible viewport ∩ document, padded, screen-resolution
 * `scale = min(1, camera.k)`), same texel cap centred on the press point,
 * same serial capture queue (`.then(job, job)` — a rejected predecessor must
 * never poison the tail) and same monotonic stale-sequence guard (a request
 * still queued when a newer press arrives bails instead of decoding tens of
 * MB nobody will read).
 *
 * WHY A PORT INSTEAD OF A SHARED EXTRACTION: the sampler's pipeline is fused
 * with its plugin state — `applySnapshot` React state, the all-layers/one-
 * layer scope toggle, the enter-time `warmPredraw` and the commit-time 1:1
 * `captureExactAt`, all sequenced against the SAME queue and sequence
 * counter. Threading a generic seam through those (with this tool consuming
 * a disjoint subset) risked regressions on a behaviour that must stay
 * byte-identical, for ~60 lines of queue code. The two implementations are
 * kept honest by this comment and by the guards below matching line-for-line
 * in intent; if a third consumer ever appears, promote both to a shared hook
 * in one sweep.
 *
 * Deltas vs the sampler: no warm-up predraw (the TAT is entered from a
 * panel button and captures on press — a cold first press costing one
 * shader-compile hitch is acceptable there), no per-scope `layers` toggle
 * (the TAT always reads what the user sees: the visible render layers), and
 * no release-time micro-capture (band classification is hue-only — screen
 * resolution already resolves the hue at any zoom a drag is legible at).
 */

import { useCallback, useRef } from 'react';
import { useEditorServices } from '@opengpex/editor/core/context';
import type { Frame, WorldShape } from '@opengpex/editor/core/types';
import { asWorldShape } from '@opengpex/editor/core/types';
import { LayerUtils } from '@opengpex/editor/core/layer/utils';
import type { SampledPixels } from '@opengpex/editor/core/engine/types';
import { geometry } from '@opengpex/editor/core/geometry';

/** Backstop on the snapshot's TEXEL dimensions (see the sampler's identical cap). */
const MAX_SNAPSHOT_DIM = 4096;
/** Coverage margin beyond the visible rect, as a ratio of the viewport side. */
const ROI_PAD_RATIO = 0.1;

/** The document's world-space rect (world origin is the artboard CENTRE). */
function docRect(frame: Frame) {
  return { x: -frame.canvas.w / 2, y: -frame.canvas.h / 2, w: frame.canvas.w, h: frame.canvas.h };
}

/**
 * Compute the freeze-snapshot ROI + capture resolution — the sampler's
 * `computeSnapshotRoi` verbatim: the window is what you can see, the scale
 * is what you can resolve, and the texel cap recentres on the press point.
 */
function computeRoi(
  geometry: typeof import('@opengpex/editor/core/geometry').geometry,
  frame: Frame,
  cam: Frame['camera'],
  vw: number,
  vh: number,
  focus?: { x: number; y: number },
): { roi: WorldShape; scale: number } {
  const pad = Math.round(ROI_PAD_RATIO * Math.max(vw, vh));
  const world = geometry.camera.getViewportWorldRect({ w: vw, h: vh }, cam, frame.canvas, pad);
  const doc = docRect(frame);

  const x1 = Math.max(world.x, doc.x);
  const y1 = Math.max(world.y, doc.y);
  const x2 = Math.min(world.x + world.w, doc.x + doc.w);
  const y2 = Math.min(world.y + world.h, doc.y + doc.h);
  let rx = x1, ry = y1, rw = x2 - x1, rh = y2 - y1;
  if (rw <= 0 || rh <= 0) { rx = doc.x; ry = doc.y; rw = doc.w; rh = doc.h; }

  const scale = Math.min(1, cam.k > 0 ? cam.k : 1);
  const maxWorld = MAX_SNAPSHOT_DIM / scale;
  if (rw > maxWorld) {
    const cxw = focus ? focus.x : rx + rw / 2;
    rx = Math.min(Math.max(cxw - maxWorld / 2, rx), rx + rw - maxWorld);
    rw = maxWorld;
  }
  if (rh > maxWorld) {
    const cyw = focus ? focus.y : ry + rh / 2;
    ry = Math.min(Math.max(cyw - maxWorld / 2, ry), ry + rh - maxWorld);
    rh = maxWorld;
  }

  return { roi: asWorldShape({ x: rx, y: ry, w: rw, h: rh }), scale };
}

/**
 * The capture seam the overlay consumes: `requestSnapshot(world)` resolves
 * with the frozen composite (or `null` on failure/supersede), serialized
 * through the queue and stale-guarded; `releaseSnapshot` drops the retained
 * reference so the readback memory can go to GC.
 */
export function useTatSnapshot(activeFrame: Frame | undefined): {
  requestSnapshot: (world?: { x: number; y: number }) => Promise<SampledPixels | null>;
  releaseSnapshot: () => void;
} {
  const { actions, pixels } = useEditorServices();

  const snapshotRef = useRef<SampledPixels | null>(null);
  const releaseSnapshot = useCallback(() => {
    snapshotRef.current = null;
  }, []);

  // ── Capture serialization (the sampler's queue, ported verbatim) ──
  const captureQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const enqueueCapture = useCallback(<T,>(job: () => Promise<T>): Promise<T> => {
    const run = captureQueueRef.current.then(job, job);
    captureQueueRef.current = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }, []);

  /** Monotonic press counter — a queued stale request bails (see above). */
  const snapshotSeqRef = useRef(0);

  const requestSnapshot = useCallback(
    async (world?: { x: number; y: number }): Promise<SampledPixels | null> => {
      if (!activeFrame) return null;
      const seq = ++snapshotSeqRef.current;
      return enqueueCapture(async () => {
        // Superseded while queued: the newer press captures for itself.
        if (seq !== snapshotSeqRef.current) return snapshotRef.current;
        try {
          const container = document.querySelector('.editor-viewport-container');
          const rect = container?.getBoundingClientRect();
          const vw = rect?.width || window.innerWidth;
          const vh = rect?.height || window.innerHeight;
          const cam = actions.fast.latestCamera(activeFrame.id);
          const plan = computeRoi(geometry, activeFrame, cam, vw, vh, world);
          const cap = await pixels.render.capture(activeFrame, {
            roi: plan.roi,
            scale: plan.scale,
            // Always what the user SEES — the visible render layers. No scope
            // toggle: a band chosen from a hidden layer's composite would
            // route drags nobody can justify on screen.
            layers: LayerUtils.getVisibleRenderLayers(activeFrame),
          });
          snapshotRef.current = cap;
          return cap;
        } catch {
          snapshotRef.current = null;
          return null;
        }
      });
    },
    [activeFrame, actions, pixels, enqueueCapture],
  );

  return { requestSnapshot, releaseSnapshot };
}
