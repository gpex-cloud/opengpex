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
 * dab.ts — The texture-stamp (dab) brush's pointer gesture.
 *
 * ROUTING: the vector handler (`./vector.ts`) bails when the ACTIVE brush
 * definition's engineMode is 'dab'; this handler takes over. Same priority
 * rung, mutually exclusive through the engineMode gate.
 *
 * ONE STROKE = ONE LAYER: the committed form of a dab stroke is a plain
 * BITMAP layer — there is no persistent dab vector layer anywhere. The drag
 * previews through the same ephemeral vector-transient channel the vector
 * stroke uses (a vector layer carrying `dabData`, rendered by the engine's
 * `DabBrushRenderer` from the same deterministic stamp stream); pointerup
 * rasterizes the SAME stream on the CPU (Canvas2D stamps of the tip bitmap —
 * same sampler, same seed, same straight source-over semantics) and bakes it
 * through the paint-commit service, so the committed layer is structurally
 * identical to a Retouch bake product and downstream (merge/rasterize/export)
 * needs zero special cases.
 *
 * UNDO CHECKPOINT: unlike the vector flow (whose CMD_PLACE at pointerdown is
 * the gesture's single undoable step), the dab flow takes NO checkpoint at
 * pointerdown — its single undoable step is the pointerup paint commit (isNew
 * layer placement), so one undo removes the whole stroke layer.
 *
 * AIRBRUSH DWELL (`dynamics.airbrush` brushes): a requestAnimationFrame loop
 * watches for a stationary pointer while the button is held — when no rope
 * sample has landed for {@link AIRBRUSH_DWELL_INTERVAL_MS}, it appends a
 * timestamped `dwell` point at the last landed position. The deterministic
 * sampler derives the stacked dwell stamps from those timestamps, so the
 * preview and the bake spray identically (same frozen point stream, same
 * property). The loop is torn down in `reset` (owned by onEnd/onCancel), and
 * every appended point rides the same `MAX_STROKE_POINTS` cap as moves.
 *
 * @module plugins/base/overlays/BrushOverlay/interactions/dab
 */

import { InteractionHandler, InteractionEvent, Layer, StrokePoint, asLocalShape } from '@opengpex/editor/core/types';
import type { DabStrokeData } from '@opengpex/editor/core/types';
import { LayerFactory } from '@opengpex/editor/core/layer';
import { AA_MARGIN } from '@opengpex/editor/core/geometry/margins';
import { VECTOR_TRANSIENT_KEY } from '@opengpex/editor/core/state/volatile/stations/vector';
import { toWorkingLinearRgba } from '@opengpex/editor/core/color';
import { WORKING_GAMUT } from '@opengpex/editor/core/color/gamut';
import { InteractionTransaction } from '@opengpex/editor/stage/interaction/Transaction';
import {
  ensureBuiltinTipsReady,
  tipBitmapPeek,
} from '@opengpex/editor/core/brush/tip-assets';
import {
  builtinTextureAssetId,
  ensureBuiltinTexturesReady,
} from '@opengpex/editor/core/brush/texture-assets';
import {
  AIRBRUSH_DWELL_INTERVAL_MS,
  packDabCapInstances,
  packDabInstances,
  sampleDabStamps,
} from '@opengpex/editor/core/brush/dab-sampler';
import { bakeDabToBitmap } from '@opengpex/editor/core/engine/pipeline/graph/build/vectorRenderers/dabRenderers/offscreenDabBake';
import { dabWetBandPx } from '@opengpex/editor/core/engine/gpu/shaders/dabWet';
import { CraftContainerAPI } from '../../../drawers/CraftContainer/protocols';
import { resolveAutoGroupPlacement } from '../../../drawers/CraftContainer/protocols';
import * as P from '../protocols';
import { makeSamplePressure } from './shared/pressure';
import { collectPointerSamples } from './shared/input';
import { createRopeSampler } from './shared/gesture';
import { readDabPaintParams, type DabPaintParams } from './paintParams';
import {
  clipBoxToRect,
  rebaseConfinement,
  selectionClipRect,
  type ConfinementCoverage,
} from './shared/confinement';

const ACTIVE_CRAFT_KEY = CraftContainerAPI.signals.activeCraft;
const DRAWING_STROKE_KEY = P.BrushOverlayAPI.signals.drawingStroke;

/**
 * The fixed builtin pattern tile behind the dab engine's texture combine.
 * Engine-fixed for now (no picker yet — the payload carries the asset id so
 * the custom-brush generation can extend it without a payload migration).
 */

/**
 * Built-in tip lifecycle: registration + decode lives in core
 * (`ensureBuiltinTipsReady`) and is prewarmed once at editor startup — the
 * startup bootstrap also registers the GPU renderer's synchronous tip lookup,
 * so this wrapper does not touch renderer state. It stays on the gesture paths
 * purely as an idempotent best-effort re-entrant prewarm: a resolved no-op
 * once the startup bootstrap has landed, and a self-healing retry if that
 * bootstrap ever failed (its promise resets on transient IDB/decode errors).
 * Until a decode has landed the GPU preview draws no stamps for a frame or
 * two — the bake awaits this and is never wrong.
 */
function ensureTipBitmapReady(assets: InteractionEvent['assets']): Promise<void> {
  return ensureBuiltinTipsReady(assets);
}

/**
 * Texture-combine pattern lifecycle: the mirror of {@link ensureTipBitmapReady}
 * for the fixed builtin pattern tile (`ensureBuiltinTexturesReady`, same
 * idempotent best-effort re-entrant prewarm semantics). Decode failure never
 * blocks the gesture — the renderers degrade that frame to the 1x1 white
 * identity texture (the multiply identity), so the stroke still paints, just
 * unmodulated, and the next frame picks the pattern up.
 */
function ensurePatternBitmapReady(assets: InteractionEvent['assets']): Promise<void> {
  return ensureBuiltinTexturesReady(assets);
}

/**
 * DabStrokeHandler: drag on the canvas to paint a textured stamp stroke.
 *
 * Priority 145 — the same rung as the vector handler; the two are mutually
 * exclusive through the ACTIVE brush's engineMode gate.
 */
export const createDabStrokeHandler = (): InteractionHandler => {
  let tx: InteractionTransaction | null = null;
  let previewLayerId: string | null = null;
  let lastPreviewLayer: Layer | null = null;
  let insertAfterLayerId: string | undefined;
  let params: DabPaintParams | null = null;
  let points: StrokePoint[] = [];
  let drawing = false;
  let samplePressure = makeSamplePressure();
  // Stroke clock origin (performance.now() at pointerdown): every point's `t`
  // is ms since this instant. Timestamps ride the frozen point stream into the
  // sampler, so preview and bake derive identical dwell stamps.
  let strokeStartMs = 0;
  // Airbrush dwell state. `airbrushDwell` freezes the ACTIVE definition's
  // dynamics flag at pointerdown (mid-stroke definition swaps must not split a
  // stroke); `dwellRaf` is the pending frame callback handle (null = stopped);
  // `lastInk` mirrors the newest landed point (position + pressure + alpha)
  // for the stationary anchor; `lastInkAtMs` timestamps the newest landed or
  // dwell point so the loop can judge "held still long enough".
  let airbrushDwell = false;
  let dwellRaf: number | null = null;
  let lastInk: { x: number; y: number; pressure: number; alpha: number } | null = null;
  let lastInkAtMs = 0;
  // Latest event snapshot — the rAF tick runs between pointer events and needs
  // an event handle to re-stream the preview layer.
  let lastEvent: InteractionEvent | null = null;
  // Rope-model stabilizer state (canvas px) + sampling anchor, shared with the
  // vector engine (same skeleton, no velocity dynamics on this side).
  const rope = createRopeSampler();
  // Selection confinement, captured at GESTURE START (frozen semantics, same
  // contract as the vector engine): the live selection object is held by
  // reference — it is never mutated in place (the reducer replaces it), so
  // this reference IS the gesture-start state and the selection cannot change
  // mid-drag anyway. The in-drag preview layer is canvas-sized with box origin
  // (0,0), so the canvas-space snapshot attaches verbatim to the preview
  // payload; at commit it is re-based by the bake box's (x, y) shift.
  // `undefined` = unconstrained stroke.
  let confinement: DabStrokeData['confinement'] = undefined;

  /** Stop the airbrush dwell loop (idempotent; every teardown path calls it). */
  const stopDwellLoop = (): void => {
    if (dwellRaf !== null) {
      cancelAnimationFrame(dwellRaf);
      dwellRaf = null;
    }
  };

  const reset = (e: InteractionEvent) => {
    stopDwellLoop();
    tx = null;
    previewLayerId = null;
    lastPreviewLayer = null;
    insertAfterLayerId = undefined;
    params = null;
    points = [];
    drawing = false;
    confinement = undefined;
    airbrushDwell = false;
    lastInk = null;
    lastInkAtMs = 0;
    lastEvent = null;
    samplePressure = makeSamplePressure();
    e.actions.setStateSignal(DRAWING_STROKE_KEY, false);
  };

  /** One landed sample: pressure + pressure-opacity alpha (velocity dynamics join in Batch 3b). */
  const sampleAt = (e: InteractionEvent, x: number, y: number, isStart: boolean): StrokePoint => {
    if (!params) return { x, y, pressure: 1 };
    const pressure = samplePressure(e.pointer.pressure, e.pointer.pointerType, isStart);
    // Every point carries its stroke-relative timestamp; only airbrush dwell
    // ticks add the `dwell` marker, so non-airbrush streams stay behaviorally
    // identical (timestamps without the marker derive zero dwell stamps).
    return {
      x,
      y,
      pressure,
      alpha: params.pressureOpacity ? pressure : 1,
      t: performance.now() - strokeStartMs,
    };
  };

  /**
   * One airbrush dwell tick: the pointer held still for the dwell interval,
   * so re-anchor the last landed position with a timestamped `dwell` point.
   * The sampler derives the stacked stamps from the timestamp delta; here one
   * tick appends exactly one point (late frames catch up sampler-side via
   * floor(dt / interval)). The stream freezes once the point cap is hit.
   */
  const dwellTick = (): void => {
    dwellRaf = null;
    if (!drawing || !params) return;
    const e = lastEvent;
    if (!e || !lastInk || points.length >= P.MAX_STROKE_POINTS) {
      dwellRaf = requestAnimationFrame(dwellTick);
      return;
    }
    const now = performance.now();
    if (now - lastInkAtMs >= AIRBRUSH_DWELL_INTERVAL_MS) {
      points.push({
        x: lastInk.x,
        y: lastInk.y,
        pressure: lastInk.pressure,
        alpha: lastInk.alpha,
        t: now - strokeStartMs,
        dwell: true,
      });
      lastInkAtMs = now;
      streamPreview(e);
    }
    dwellRaf = requestAnimationFrame(dwellTick);
  };

  /** Start the airbrush dwell loop (airbrush brushes only; one loop per gesture). */
  const startDwellLoop = (): void => {
    if (!airbrushDwell || dwellRaf !== null) return;
    dwellRaf = requestAnimationFrame(dwellTick);
  };

  /** Stream the ephemeral preview layer (a vector layer carrying `dabData`). */
  const streamPreview = (e: InteractionEvent) => {
    if (!params || !previewLayerId) return;
    const { w, h } = e.activeFrame.canvas;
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
          dabData: {
            points,
            box: { x: 0, y: 0, w, h },
            color: params.color,
            size: params.size,
            spacing: params.spacing,
            // Tip-mode payload convention: an absent `tipAssetId` IS the
            // analytic soft-round mode (carrying `tipHardness`/`tipAntiAliased`
            // instead); bitmap strokes carry the asset id and omit the
            // analytic lanes. Both modes carry `flow`.
            ...(params.tipAssetId
              ? { tipAssetId: params.tipAssetId }
              : {
                  tipHardness: params.tipHardness,
                  tipAntiAliased: params.tipAntiAliased,
                }),
            flow: params.flow,
            // Wet edges rides the absent-means-off payload convention (same
            // shape as the jitter fields): off strokes omit the field so
            // payloads stay minimal and legacy readers see no change.
            ...(params.wetEdges ? { wetEdges: true } : {}),
            // Texture combine rides the same absent-means-off convention:
            // depth 0 omits the whole field (the off baseline output is
            // byte-identical); depth > 0 carries the three lanes together.
            ...(params.textureDepth > 0
              ? { texture: { assetId: builtinTextureAssetId(params.texturePattern), depth: params.textureDepth, scale: params.textureScale } }
              : {}),
            // Noise dissolve rides the same convention: amount 0 omits the
            // whole field (purely programmatic — no asset, no prewarm).
            ...(params.noise > 0 ? { noise: { amount: params.noise } } : {}),
            // Pressure transfer rides the same convention: both dials at 0
            // omit their fields (the sampler's byte-identity baseline — the
            // transfer factors multiply by exactly 1 when unarmed).
            ...(params.transferFlow > 0 ? { transferFlow: params.transferFlow } : {}),
            ...(params.transferOpacity > 0 ? { transferOpacity: params.transferOpacity } : {}),
            // Color dynamics rides the same convention: all three dials at 0
            // omit their fields (the shader's byte-identity baseline — the
            // gate skips the whole re-tint block when unarmed). Purely
            // programmatic shader lanes, like noise — no asset, no prewarm.
            ...(params.colorJitterHue > 0 ? { colorJitterHue: params.colorJitterHue } : {}),
            ...(params.colorJitterSat > 0 ? { colorJitterSat: params.colorJitterSat } : {}),
            ...(params.colorJitterBri > 0 ? { colorJitterBri: params.colorJitterBri } : {}),
            roundness: params.roundness,
            angleDeg: params.angleDeg,
            followDirection: params.followDirection,
            seed: params.seed,
            sizeJitter: params.sizeJitter > 0 ? params.sizeJitter : undefined,
            angleJitterDeg: params.angleJitterDeg > 0 ? params.angleJitterDeg : undefined,
            scatter: params.scatter > 0 ? params.scatter : undefined,
            // Preview/commit parity: the drag-time preview MUST carry the same
            // frozen selection snapshot the bake will multiply by — otherwise a
            // confined stroke paints unclipped while dragging and snaps clipped
            // on pointerup. The preview box origin is (0,0), so the canvas-space
            // snapshot attaches verbatim.
            confinement,
          },
        },
      }),
      id: previewLayerId,
    };
    lastPreviewLayer = previewLayer;
    e.actions.fast.setTransient(VECTOR_TRANSIENT_KEY, {
      frameId: e.activeFrame.id,
      layer: previewLayer,
      insertAfterLayerId,
    });
  };

  const clearPreview = (e: InteractionEvent) => {
    e.actions.fast.setTransient(VECTOR_TRANSIENT_KEY, null);
    tx?.abort();
  };

  /** Tight canvas-space box around the trajectory, padded by max stamp radius + scatter. */
  const dabBox = (): { x: number; y: number; w: number; h: number } => {
    if (!params) return { x: 0, y: 0, w: 1, h: 1 };
    const pad = (params.size * (1 + params.sizeJitter)) / 2 + params.scatter * params.size + 2;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const p of points) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
    const x = Math.floor(minX - pad);
    const y = Math.floor(minY - pad);
    return {
      x,
      y,
      w: Math.ceil(maxX + pad) - x,
      h: Math.ceil(maxY + pad) - y,
    };
  };

  return {
    id: 'brush-dab-stroke',
    priority: 145,

    test: (e) => {
      if (e.state.interaction.interactionMode !== 'craft') return false;
      const craft = e.state.interaction.signals[ACTIVE_CRAFT_KEY];
      if (craft !== 'brush') return false;
      if (e.brushes.resolveActiveBrushForTool('brush')?.engineMode !== 'dab') return false;

      const target = e.nativeEvent.target as HTMLElement;
      if (target.closest('button, a, input, [data-role="ui"], [data-handle], [data-gizmo-handle]')) return false;

      const frame = e.activeFrame;
      return e.geometry.space.isPointInRect(e.point.canvas, {
        x: 0, y: 0, w: frame.canvas.w, h: frame.canvas.h,
      });
    },

    onStart: (e) => {
      const def = e.brushes.resolveActiveBrushForTool('brush');
      if (!def || def.engineMode !== 'dab') return;
      void ensureTipBitmapReady(e.assets);
      void ensurePatternBitmapReady(e.assets);

      params = readDabPaintParams(e, def);
      confinement = e.activeFrame.confinement ?? undefined;
      // The preview layer pre-allocates its FINAL id (implicit handover — the
      // same id lands on the baked layer at pointer-up, so the RenderController
      // guard `byId[preview.layer.id]` needs no explicit handover field).
      previewLayerId = e.layers.factory.newLayerId();
      insertAfterLayerId = e.activeFrame.activeLayerId ?? undefined;
      samplePressure = makeSamplePressure();
      points = [];
      // Freeze the gesture clock + the airbrush capability: the dwell loop is
      // a property of the definition at pointerdown, not a live re-read.
      strokeStartMs = performance.now();
      airbrushDwell = def.defaults.dynamics.airbrush === true;
      lastInk = null;
      lastInkAtMs = strokeStartMs;
      lastEvent = e;

      const p = e.point.canvas;
      const first = sampleAt(e, p.x, p.y, true);
      points.push(first);
      lastInk = { x: first.x, y: first.y, pressure: first.pressure, alpha: first.alpha ?? 1 };
      rope.reset(p.x, p.y);
      drawing = true;

      // Silent transaction: the gesture takes NO undo checkpoint here — the
      // pointerup paint commit is the single undoable step (see header).
      // The bare transaction is a flag-lifecycle shell only (begin/abort own
      // interacting): the dab preview rides the transient vector channel and
      // its below-cache engagement comes from the assembled preview node's
      // own useIncreComp stamp, never from a writer declaration.
      tx = new InteractionTransaction(e);
      tx.begin(true);
      streamPreview(e);
      startDwellLoop();
      e.actions.setStateSignal(DRAWING_STROKE_KEY, true);
    },

    onMove: (e) => {
      if (!drawing || !params) return;
      lastEvent = e;
      const stepSample = (canvasX: number, canvasY: number, pressureOverride?: number) => {
        if (!params) return;
        if (points.length >= P.MAX_STROKE_POINTS) return;
        const slack = params.stabilizer > 0 ? params.stabilizer / (e.activeFrame.camera.k || 1) : 0;
        const s = rope.advance({ x: canvasX, y: canvasY }, slack, P.MIN_SAMPLE_DISTANCE_PX);
        if (!s.landed) return;
        const pressure = samplePressure(pressureOverride ?? e.pointer.pressure, e.pointer.pointerType, false);
        const alpha = params.pressureOpacity ? pressure : 1;
        const landedAt = performance.now();
        points.push({ x: s.x, y: s.y, pressure, alpha, t: landedAt - strokeStartMs });
        // A newly landed point IS the airbrush's stationary anchor candidate:
        // the dwell loop sprays from the newest landed geometry.
        lastInk = { x: s.x, y: s.y, pressure, alpha };
        lastInkAtMs = landedAt;
      };

      // High-frequency input: a 240Hz+ digitizer batches several historical
      // events into one pointermove. Feeding them all keeps the rope sampling
      // at true input rate instead of the batch rate (each sub-event's
      // pressure is fed through individually).
      for (const sample of collectPointerSamples(e)) {
        stepSample(sample.x, sample.y, sample.pressure);
      }
      streamPreview(e);
    },

    onEnd: (e) => {
      if (!drawing || !params) {
        clearPreview(e);
        reset(e);
        return;
      }
      // Snap the end to the rope (stabilizer semantics match the vector flow:
      // ending at the last painted point avoids a hard straight-line snap).
      const last = points[points.length - 1];
      const rp = rope.rope;
      if (last && Math.hypot(rp.x - last.x, rp.y - last.y) > 0.5) {
        const pressure = samplePressure(e.pointer.pressure, e.pointer.pointerType, false);
        points.push({
          x: rp.x,
          y: rp.y,
          pressure,
          alpha: params.pressureOpacity ? pressure : 1,
          t: performance.now() - strokeStartMs,
        });
      }

      const frame = e.activeFrame;
      // Confined stroke: clip the bake box to the selection's feather-expanded
      // outer rect. The trajectory stays INTACT (never trimmed — the same
      // frozen stream the preview consumed); stamps outside the clipped box
      // rasterize outside the bake target, exactly where the coverage multiply
      // would have zeroed them. An empty intersection means the stroke paints
      // nothing visible — bail before any GPU work.
      const rawBox = clipBoxToRect(dabBox(), selectionClipRect(confinement));
      if (!rawBox) {
        clearPreview(e);
        reset(e);
        return;
      }
      // Finalize the bake box ONCE up front: integerize (floor/ceil), expand
      // by AA_MARGIN, and clamp to the canvas. Both the 8-bit display bitmap
      // and the 16-bit f16 master are rasterized directly at this final product
      // rect so the Worker only encodes the bitmap (no full-canvas redraw and
      // no round-trip master crop).
      const boxX0 = Math.max(0, Math.floor(rawBox.x) - AA_MARGIN);
      const boxY0 = Math.max(0, Math.floor(rawBox.y) - AA_MARGIN);
      const boxX1 = Math.min(frame.canvas.w, Math.ceil(rawBox.x + rawBox.w) + AA_MARGIN);
      const boxY1 = Math.min(frame.canvas.h, Math.ceil(rawBox.y + rawBox.h) + AA_MARGIN);
      const box = { x: boxX0, y: boxY0, w: boxX1 - boxX0, h: boxY1 - boxY0 };
      if (box.w < 1 || box.h < 1) {
        clearPreview(e);
        reset(e);
        return;
      }
      const strokePoints = points.slice();
      const p = params;
      // The bake target is box-local: re-base the frozen snapshot by the same
      // (x, y) shift the trajectory re-basing below uses, so the coverage
      // texture samples in the one coordinate frame the bake pass lives in.
      const bakeConfinement: ConfinementCoverage | undefined = confinement
        ? rebaseConfinement(confinement, -box.x, -box.y)
        : undefined;
      const localTx = tx;
      const localPreviewLayer = lastPreviewLayer;
      const localInsertAfter = insertAfterLayerId;
      // reset() nulls previewLayerId — capture it FIRST so the implicit
      // handover id survives into finalize: the baked layer MUST land with
      // the preview's own id or RenderController's byId guard never fires,
      // and the baked layer double-draws over the live preview (the
      // brighten-then-restore flicker on release) until the deferred rAF
      // cleanup clears the transient.
      const localPreviewId = previewLayerId;
      // Release gesture state immediately so a quick follow-up stroke does not
      // collide with this async bake, while keeping VECTOR_TRANSIENT_KEY alive
      // until the baked bitmap layer lands.
      reset(e);

      const finalize = async () => {
        try {
          // Bitmap tips: the decode kicked off at pointerdown; await it (a
          // no-op when warm) and bail if it never landed. Analytic tips have
          // no texture dependency — they bake immediately. The pattern tile
          // prewarm is awaited the same way (best-effort, idempotent), but a
          // miss only degrades the bake to the white identity texture — it
          // never blocks the stroke.
          if (p.tipAssetId) {
            await ensureTipBitmapReady(e.assets);
            if (!tipBitmapPeek(p.tipAssetId)) return;
          }
          if (p.textureDepth > 0) {
            await ensurePatternBitmapReady(e.assets);
          }
          if (strokePoints.length === 0) return;
          // Re-base the trajectory into the bake box's local space, then sample —
          // the SAME sampler call the GPU preview consumed (same seed, same flow,
          // same frozen points including any airbrush dwell ticks), so the bake
          // lands the identical stamps (translation-covariant: same seed, same
          // stream). The stamp RASTERIZATION is the GPU offscreen bake
          // (bakeDabToBitmap): the committed stroke comes out of the same fs_dab
          // pipeline the drag preview used, so preview and bake cannot drift.
          const localPoints = strokePoints.map((pt) => ({ ...pt, x: pt.x - box.x, y: pt.y - box.y }));
          const stamps = sampleDabStamps(localPoints, {
            spacing: p.spacing,
            size: p.size,
            baseAngleDeg: p.angleDeg,
            followDirection: p.followDirection,
            seed: p.seed,
            sizeJitter: p.sizeJitter,
            angleJitterDeg: p.angleJitterDeg,
            scatter: p.scatter,
            flow: p.flow,
            // Paired with the scene translator's sampling options (same key
            // set, both fed from the same frozen params): the bake must land
            // the identical transferFlow-modulated stamps the preview
            // painted. The ceiling dial is not a sampler option — it left
            // the rate lane and travels through the parallel cap instance
            // stream the bake wires up with the GPU cap path.
            transferFlow: p.transferFlow,
          });
          const instances = packDabInstances(stamps, p.size);
          // The bake returns BOTH tracks: the 8-bit display bitmap (historical)
          // and the f16 working-gamut master — the same precision the drag
          // preview's transient texture is. The master rides the commit so the
          // registered asset renders from full precision, not from the 8-bit
          // canvas encode floor.
          const { bitmap: strokeBitmap, highDepthSource } = await bakeDabToBitmap({
            instances,
            instanceCount: stamps.length,
            // Transfer-Opacity ceiling payload (armed strokes only — the same
            // absent-means-off convention as the preview payload at the top
            // of this file): the ceiling dial left the rate lane, so it
            // travels to the bake as the PARALLEL cap instance stream the
            // GPU cap path consumes. The stamps were already re-based into
            // the bake box's local space (above), and `packDabCapInstances`
            // consumes them directly — so the cap instances come out
            // box-local TOO and need NO further re-base: the bake box IS the
            // target domain (unlike the live path's canvas-sized cap map +
            // canvas coordinates).
            ...(p.transferOpacity > 0
              ? { transferCeiling: p.transferOpacity, capInstances: packDabCapInstances(stamps, p.size, p.transferOpacity) }
              : {}),
            // The dab pipeline consumes working-gamut LINEAR straight-alpha; the
            // frozen ColorValue converts exactly like the scene translator does.
            color: toWorkingLinearRgba(p.color, WORKING_GAMUT) as [number, number, number, number],
            // Same tip-mode payload convention as the preview payload: absent
            // tipAssetId = analytic mode (hardness / AA lanes ride along).
            ...(p.tipAssetId
              ? { tipAssetId: p.tipAssetId }
              : { tipHardness: p.tipHardness, tipAntiAliased: p.tipAntiAliased }),
            flow: p.flow,
            // Wet edges rides the same absent-means-off convention as the
            // preview payload, with the blur band derived from the SAME
            // frozen brush size the scene translator derives it from — the
            // bake and the preview carry the identical post-pass inputs.
            ...(p.wetEdges ? { wet: { bandPx: dabWetBandPx(p.size) } } : {}),
            // Texture carve: identical absent-means-off convention as the
            // preview payload, off the same frozen params — plus the
            // bake-box origin so the box-local bake coordinates carve the
            // SAME canvas pixels the canvas-sized preview carved (the
            // committed weave lands exactly where the preview showed it).
            ...(p.textureDepth > 0
              ? { texture: { assetId: builtinTextureAssetId(p.texturePattern), depth: p.textureDepth, scale: p.textureScale, origin: [box.x, box.y] as const } }
              : {}),
            // Noise dissolve: identical absent-means-off convention as the
            // preview payload, off the same frozen params — plus the
            // stroke-level salt from the SAME frozen trajectory seed the
            // scene translator derives it from, and the bake-box origin so
            // the box-local bake coordinates hash the SAME canvas pixels the
            // canvas-sized preview hashed (the committed stroke keeps
            // exactly the grain its preview rolled).
            ...(p.noise > 0 ? { noise: { amount: p.noise, salt: p.seed, origin: [box.x, box.y] as const } } : {}),
            // Color dynamics: identical absent-means-off convention as the
            // preview payload, off the same frozen params — the committed
            // stroke re-tints with the same shader gate the preview painted
            // (the triplet hashes are per-stamp, instance-index-derived, so
            // no origin/salt lanes are needed).
            ...(p.colorJitterHue > 0 || p.colorJitterSat > 0 || p.colorJitterBri > 0
              ? { colorDynamics: { hue: p.colorJitterHue, sat: p.colorJitterSat, bri: p.colorJitterBri } }
              : {}),
            tipRoundness: p.roundness,
            width: Math.max(1, Math.ceil(box.w)),
            height: Math.max(1, Math.ceil(box.h)),
            // The frozen selection travels with the bake (rings box-local, same
            // shift as the instances): the fs_dab multiply clips the committed
            // bitmap to the selection it was drawn in — and because the clip
            // happens in the SAME shader the preview used, the bake product
            // cannot drift from the on-screen preview.
            confinement: bakeConfinement,
          });

          const targetLayer = LayerFactory.createLayer('blank', {
            // Same id the preview layer carried all gesture long (implicit
            // handover — the RenderController guard watches this id).
            id: localPreviewId ?? undefined,
            name: e.layers.factory.getNewLayerNameFor(frame, 'Brush'),
            cx: 0,
            cy: 0,
            bounding: { w: frame.canvas.w, h: frame.canvas.h },
            visible: true,
            opacity: p.opacity,
            metadata: { sourceTool: 'brush' },
          });

          // Keep the transient slot armed until the paint commit lands so
          // RenderController drops the preview in the exact same frame the
          // baked layer enters `frame.layers.byId` (zero blank frame, zero
          // double-draw). The handover is IMPLICIT: the preview layer carries
          // its final id from pointerdown (see `newStrokeLayerId`), and the
          // guard keys off that id's existence — no explicit field needed.
          //
          // Craft auto grouping: the dab path commits through the shared
          // paint-bake facility instead of the craft place command, so the
          // placement must be resolved HERE from the frame snapshot (before
          // any addLayer lands) and carried on the bake request — the bake
          // command applies the container creation / first-member migration /
          // insertion inside its single undoable step, keeping the "one Undo
          // removes the stroke and its group" contract identical to the
          // vector path. The layer is already stamped `sourceTool: 'brush'`.
          const autoGroupPlacement = resolveAutoGroupPlacement(frame);
          if (localPreviewLayer && !previewLayerId) {
            e.actions.fast.setTransient(VECTOR_TRANSIENT_KEY, {
              frameId: frame.id,
              layer: localPreviewLayer,
              insertAfterLayerId: localInsertAfter,
            });
          }

          // Baseline anchor: seed a fresh frame's null checkpoint before raw paint writes
          // so the post-commit diff captures the first dab stroke as an undoable step.
          e.actions.history.commitCheckpoint(e.activeFrame.id);
          await e.layers.paint.commit(e.activeFrame, {
            type: 'image',
            strokeBitmap,
            strokeOffset: { x: box.x, y: box.y },
            targetLayer,
            isNewLayer: true,
            canvasSize: { w: frame.canvas.w, h: frame.canvas.h },
            strokeDirtyRect: box,
            placement: autoGroupPlacement,
            highDepthSource,
          });
          // Diff step: close one undoable checkpoint over the whole commit (stroke + auto group).
          e.actions.history.commitCheckpoint(e.activeFrame.id);
        } catch (err) {
          console.warn('[BrushOverlay] Dab stroke bake failed:', err);
        } finally {
          // Defer transient cleanup by one rAF so React/store commits the paint bake
          // to the engine before the ephemeral preview disappears (anti-flash).
          requestAnimationFrame(() => {
            if (!previewLayerId) {
              e.actions.fast.setTransient(VECTOR_TRANSIENT_KEY, null);
            }
            localTx?.abort();
          });
        }
      };
      // Return the async bake to the dispatcher: `useViewportEvents` skips its
      // `fast.reset()` for promise-returning commits. Without this, pointerup
      // wipes the ENTIRE volatile — `transient` included — tearing the
      // ephemeral preview off the canvas while the bake is still in flight
      // (the reported charcoal "appear → vanish → reappear" flash). The bake's
      // own rAF cleanup remains the teardown owner (it runs after the paint bake
      // landed, when the preview is genuinely no longer needed).
      return finalize();
    },

    onCancel: (e) => {
      clearPreview(e);
      reset(e);
    },
  };
};
