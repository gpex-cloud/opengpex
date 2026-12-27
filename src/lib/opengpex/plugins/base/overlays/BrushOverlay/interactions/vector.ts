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
 * vector.ts — The vector brush's pointer gesture.
 *
 * ROUTING: bails in `test()` when the ACTIVE brush definition's engineMode is
 * the texture-stamp mode — that gesture belongs to the sibling handler
 * (`./dab.ts`, same priority rung, mutually exclusive through the engineMode
 * gate). The rest of this gesture knows nothing about the other engine.
 *
 * SAMPLING: the trajectory state machine (rope stabilizer, pen-pressure
 * tracking, velocity dynamics, incremental taper trajectory) is the shared
 * core session (`core/brush/strokeSampling`) — the same sampler the retouch
 * coverage session consumes. This handler owns only the DOM-facing halves:
 * coalesced input expansion, the ephemeral preview stream, and the commit.
 *
 * @module plugins/base/overlays/BrushOverlay/interactions/vector
 */

import { InteractionEvent, InteractionHandler, Layer, StrokeData, StrokePoint, asLocalShape } from '@opengpex/editor/core/types';
import { LayerFactory } from '@opengpex/editor/core/layer';
import { VECTOR_TRANSIENT_KEY } from '@opengpex/editor/core/state/volatile/stations/vector';
import { InteractionTransaction } from '@opengpex/editor/stage/interaction/Transaction';
import { tightenStroke } from '@opengpex/editor/core/brush/strokeGeometry';
import {
  VectorStrokeSampler,
  buildStrokeData,
  type StrokeSampleInput,
  type VectorSamplingParams,
} from '@opengpex/editor/core/brush/strokeSampling';
import { publishProbeStroke } from '@opengpex/editor/core/brush/strokeProbe';
import { buildVectorStrokePreviewData } from '@opengpex/editor/core/brush/strokePayload';
import { CraftContainerAPI } from '../../../drawers/CraftContainer/protocols';
import * as P from '../protocols';
import { collectPointerSamples } from './shared/input';
import { readPaintParams } from './paintParams';
import { geometry } from '@opengpex/editor/core/geometry';

const ACTIVE_CRAFT_KEY = CraftContainerAPI.signals.activeCraft;
const DRAWING_STROKE_KEY = P.BrushOverlayAPI.signals.drawingStroke;

let ephemeralPreviewSeq = 0;

/** Projects one interaction event into the core session's plain sample input. */
const sampleInput = (
  e: InteractionEvent,
  x: number,
  y: number,
  rawPressure: number,
): StrokeSampleInput => ({
  x,
  y,
  rawPressure,
  pointerType: e.pointer.pointerType,
  cameraK: e.activeFrame.camera.k,
  nowMs: performance.now(),
});

/** Builds the persisted stroke layer (committed once on pointer-up). */
const buildCommittedLayer = (
  e: InteractionEvent,
  params: PaintParamsWithOpacity,
  strokeData: StrokeData,
  geom: { w: number; h: number; cx: number; cy: number },
): Layer => {
  const frame = e.activeFrame;

  return LayerFactory.createLayer('vector', {
    name: e.layers.factory.getNewLayerNameFor(frame, 'Stroke'),
    cx: geom.cx,
    cy: geom.cy,
    bounding: { w: geom.w, h: geom.h },
    visibleShape: asLocalShape({ x: 0, y: 0, w: geom.w, h: geom.h }),
    visible: true,
    opacity: params.opacity ?? 1,
    crafts: { strokes: [{ ...strokeData, box: { x: 0, y: 0, w: geom.w, h: geom.h } }] },
    metadata: { sourceTool: 'brush' },
  });
};

// ─── BrushStrokeHandler ───────────────────────────────────────────────────────

/**
 * BrushStrokeHandler: drag on the canvas to paint a brush stroke.
 *
 * Priority 145, the same rung as marker-draw — the two are mutually exclusive
 * through the `activeCraft` gate, so they never compete for the same event.
 */
export const createBrushStrokeHandler = (): InteractionHandler => {
  let tx: InteractionTransaction | null = null;
  let previewLayerId: string | null = null;
  let insertAfterLayerId: string | undefined;
  let sampler: VectorStrokeSampler | null = null;
  let params: (PaintParamsWithOpacity) | null = null;
  let drawing = false;
  // The active brush library id, captured ONLY in the engineMode routing gate
  // (test()) — the one routing hook this handler owns. Carried for the probe
  // sink's snapshot below; the gesture itself never re-reads the slot.
  let activeDefId: string | null = null;
  // Selection confinement, captured at GESTURE START (frozen semantics): the
  // live selection object is held by reference — it is never mutated in place
  // (the reducer replaces it), so this reference IS the gesture-start state and
  // the selection cannot change mid-drag anyway. The in-drag layer is
  // canvas-sized with cx=cy=0, so its layer-local space IS canvas coordinates
  // and the canvas-space snapshot attaches verbatim for the live preview; at
  // commit the snapshot is re-based by the same (x0, y0) shift as the
  // trajectory (core translatePolygon) and deep-copied. `null` = unconstrained stroke.
  let confinement: StrokeData['confinement'] = undefined;

  const reset = (e: InteractionEvent) => {
    tx = null;
    previewLayerId = null;
    insertAfterLayerId = undefined;
    sampler = null;
    params = null;
    drawing = false;
    activeDefId = null;
    confinement = undefined;
    e.actions.setStateSignal(DRAWING_STROKE_KEY, false);
  };

  /** Stream the O(1) incremental trajectory into the engine-neutral ephemeral preview slot. */
  const streamPreview = (e: InteractionEvent, previewTail?: StrokePoint) => {
    if (!params || !previewLayerId || !sampler) return;
    const { w, h } = e.activeFrame.canvas;
    const { points, solidifiedCount } = sampler.buildPointsView(previewTail);
    const previewLayer: Layer = {
      ...LayerFactory.createLayer('vector', {
        name: 'Brush Preview',
        cx: 0,
        cy: 0,
        bounding: { w, h },
        visibleShape: asLocalShape({ x: 0, y: 0, w, h }),
        visible: true,
        opacity: params.opacity,
        blendMode: 'source-over',
        crafts: {
          // The SINGLE preview payload producer (core/brush/strokePayload)
          // wraps the O(1) incremental view into the business payload — the
          // commit path (`buildStrokeData`) and the retouch coverage
          // producers live in the same module, so every surface's payload
          // assembly is one shared seam.
          strokeData: buildVectorStrokePreviewData(params, points, solidifiedCount, { w, h }, confinement),
        },
      }),
      id: previewLayerId,
    };
    e.actions.fast.setTransient(VECTOR_TRANSIENT_KEY, {
      frameId: e.activeFrame.id,
      layer: previewLayer,
      insertAfterLayerId,
    });
    // Stabilizer pull-string guide: publish the pointer↔rope gap so the
    // overlay can draw the lag while dragging (only meaningful when the
    // stabilizer is actually on).
    if (params.stabilizer > 0) {
      e.actions.fast.setTransient(P.BRUSH_STABILIZER_GUIDE_KEY, {
        pointerCanvas: e.point.canvas,
        ropeCanvas: sampler.ropePosition,
      });
    }
  };

  /** Clear the ephemeral preview channel and abort the silent interaction transaction. */
  const clearPreview = (e: InteractionEvent) => {
    e.actions.fast.setTransient(VECTOR_TRANSIENT_KEY, null);
    e.actions.fast.setTransient(P.BRUSH_STABILIZER_GUIDE_KEY, null);
    tx?.abort();
  };

  return {
    id: 'brush-stroke',
    priority: 145,

    test: (e) => {
      if (e.state.interaction.interactionMode !== 'craft') return false;
      const craft = e.state.interaction.signals[ACTIVE_CRAFT_KEY];
      if (craft !== 'brush') return false;
      // Engine routing: an ACTIVE brush whose engineMode is the texture-stamp
      // mode belongs to the sibling handler (same priority rung — see dab.ts).
      // The vector path itself is untouched; this is the only gate.
      if (e.brushes.resolveActiveBrushForTool('brush')?.engineMode === 'dab') return false;

      const target = e.nativeEvent.target as HTMLElement;
      if (target.closest('button, a, input, [data-role="ui"], [data-handle], [data-gizmo-handle]')) return false;

      const frame = e.activeFrame;
      const claims = geometry.space.isPointInRect(e.point.canvas, {
        x: 0, y: 0, w: frame.canvas.w, h: frame.canvas.h,
      });
      // Mirror the slot's id only when this handler actually claims the event
      // (the probe sink's snapshot carries it; no routing read happens after
      // the gate).
      if (claims) activeDefId = e.brushes.resolveActiveBrushForTool('brush')?.id ?? null;
      return claims;
    },

    onStart: (e) => {
      params = readPaintParams(e);
      confinement = e.activeFrame.confinement ?? undefined;
      previewLayerId = `__ephemeral_vector__-${++ephemeralPreviewSeq}`;
      insertAfterLayerId = e.activeFrame.activeLayerId ?? undefined;
      sampler = new VectorStrokeSampler(params);
      const p = e.point.canvas;
      sampler.begin(sampleInput(e, p.x, p.y, e.pointer.pressure));
      drawing = true;

      // The bare transaction is a flag-lifecycle shell only (begin/abort own
      // interacting): the vector preview rides the transient vector channel
      // and its below-cache engagement comes from the assembled preview
      // node's own useIncreComp stamp, never from a writer declaration.
      tx = new InteractionTransaction(e);
      tx.begin(true);
      streamPreview(e);
      e.actions.setStateSignal(DRAWING_STROKE_KEY, true);
    },

    onMove: (e) => {
      if (!drawing || !params || !sampler) return;

      // One sample step per coalesced sub-event: the core session advances
      // the rope and lands or parks the sample; the batch publishes at most
      // one preview frame carrying the last sub-threshold tail.
      let pendingPreviewTail: StrokePoint | undefined;
      for (const sample of collectPointerSamples(e)) {
        sampler.advance(sampleInput(e, sample.x, sample.y, sample.pressure ?? e.pointer.pressure));
        pendingPreviewTail = sampler.previewTail;
      }

      // One preview stream per batch, carrying at most the last sub-threshold tail.
      streamPreview(e, pendingPreviewTail);
    },

    onEnd: (e) => {
      if (!drawing || !params || !sampler) {
        clearPreview(e);
        reset(e);
        return;
      }

      const frame = e.activeFrame;
      const p = e.point.canvas;
      const rawPoints = sampler.settleEnd(sampleInput(e, p.x, p.y, e.pointer.pressure));
      const strokePoints =
        rawPoints.length === 1 ? [rawPoints[0], { ...rawPoints[0] }] : rawPoints;

      const featherPad = confinement?.feather ? Math.ceil(confinement.feather) : 0;
      const clipRect = confinement
        ? {
          x: confinement.rect.x - featherPad - 1,
          y: confinement.rect.y - featherPad - 1,
          w: confinement.rect.w + 2 * featherPad + 2,
          h: confinement.rect.h + 2 * featherPad + 2,
        }
        : undefined;
      const tight = tightenStroke(strokePoints, params.size, frame.canvas, clipRect);

      clearPreview(e);

      if (!tight) {
        reset(e);
        return;
      }

      // Probe seam (harness GPU parity gate): publish the frozen CANVAS-space
      // stream + params exactly as this commit consumed them, so the offscreen
      // coverage producer can replay the same stroke byte for byte. The stream
      // is pre-tighten / pre-taper (the committed record only stores the
      // post-taper payload, which must never be re-fed through the producer).
      // Read-only bookkeeping — no rendering behavior.
      publishProbeStroke({
        mode: 'vector',
        defId: activeDefId,
        points: strokePoints.map((pt) => ({ ...pt })),
        params: { ...params },
      });

      const strokeData = buildStrokeData(
        params,
        tight.points,
        tight.box,
        confinement ? geometry.polygon.translatePolygon(confinement, -tight.box.x, -tight.box.y) : undefined,
      );

      e.actions.executeCommand(P._CMD_PLACE_UID, {
        frameId: frame.id,
        layer: buildCommittedLayer(e, params, strokeData, {
          w: tight.box.w,
          h: tight.box.h,
          cx: tight.cx,
          cy: tight.cy,
        }),
      });

      reset(e);
    },

    onCancel: (e) => {
      clearPreview(e);
      reset(e);
    },
  };
};

/**
 * The overlay-level paint params: the core sampling params plus the two
 * downstream lanes the committed layer carries (opacity lands on
 * `layer.opacity`; the shape lanes ride the payload).
 */
type PaintParamsWithOpacity = VectorSamplingParams & { opacity: number };
