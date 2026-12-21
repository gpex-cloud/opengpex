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
 * Clone session factory — wires the pure gesture state machine to the engine
 * seams, EXCLUSIVELY through the pixel facade (`e.pixels`). The GPU clone
 * path needs exactly two facade capabilities: a retained offscreen render
 * for the frozen source window (`pixels.render.compositeOffscreen` over the
 * SAME `captureLayers` subset the retired per-ROI capture used — the "same
 * composite semantics" parity anchor) and the generic GPU-session gate
 * (`pixels.session` with the 'clone-composite' kind — all clone business
 * vocabulary lives HERE, the engine side stays tool-agnostic). No CPU
 * readback anywhere: the source window stays on the GPU and the composite
 * samples it in the shader, and the session only ever transits opaque string
 * ids and plain stroke payloads — never a raw GPUTexture, never the engine
 * singleton.
 *
 * COVERAGE PARAMS: the stroke shape is the RETOUCH tool slot's own brush
 * (definition + retouch panel overrides + retouch tuned dials), resolved by
 * the stroke factory and mapped here through the shared session builders —
 * the same builders the Brush gesture's engine routes through, so the clone
 * stroke's silhouette is the brush engine's stroke, never a Retouch-side
 * re-implementation.
 */

import { asWorldShape } from '@opengpex/editor/core/types';
import type { WorldShape } from '@opengpex/editor/core/types';
import { createRasterPreviewId } from '@opengpex/editor/core/state/volatile';
import {
  dabStrokeParamsFromDefinition,
  nextCoverageStrokeSeed,
  vectorStrokeParamsFromDefinition,
  type RetouchTipDials,
} from '@opengpex/editor/core/brush/strokeSampling';
import { ensureBuiltinTipsReady } from '@opengpex/editor/core/brush/tip-assets';
import type { BrushDefinition } from '@opengpex/editor/core/types/brush';
import type { RetouchToolContext } from '../shared/context';
import type { StrokeSession } from '../types';
import { getCloneSourceFor } from './cloneSource';
import {
  resolveCloneSourcePlan,
  rasterizeCloneConfinement,
  type CloneSourcePlanFacts,
} from './sourcePlan';
import {
  CloneStrokeSession,
  type CloneCoverageParams as SessionCoverageParams,
  type CloneGpuSeam,
  type CloneIntRect,
  type CloneSourceBinding,
} from './cloneSession';

/**
 * Maps the retouch slot's definition + panel overrides + retouch-tuned dials
 * to the coverage session's frozen sampling params, following the
 * definition's engine route. The Retouch panel owns exactly two overrides —
 * the Diameter (size) and the Hardness (analytic tips only); everything else
 * rides the definition unless a tip dial overrides it: the dab route consumes
 * the flow + jitter trio, stamp spacing, the tip shape, the deposition
 * modulations and tangent-follow; the vector route consumes the two taper
 * ends and the tip shape. Both routes receive the same resolved dial set —
 * each builder reads only the fields its route has a lane for, so a dial the
 * resolver left absent (hidden or greyed for this definition) rides the
 * definition (an undialed spacing is the tip's own authored value).
 */
export function buildCloneCoverageParams(
  def: BrushDefinition,
  overrides: { readonly size: number; readonly hardness: number },
  dials: RetouchTipDials,
  seed = nextCoverageStrokeSeed(),
): SessionCoverageParams {
  const params: SessionCoverageParams = def.engineMode === 'dab'
    ? {
      kind: 'dab',
      params: dabStrokeParamsFromDefinition(
        def,
        { size: overrides.size, hardness: overrides.hardness },
        dials,
        seed,
      ),
    }
    : {
      kind: 'vector',
      // The full dial set is assignable to the vector subset (the taper /
      // geometry fields); the builder ignores the dab-only dials.
      params: vectorStrokeParamsFromDefinition(def, {
        size: overrides.size,
        hardness: overrides.hardness,
      }, dials),
    };
  return params;
}

/**
 * Builds the facade seam behind the session's narrow {@link CloneGpuSeam}
 * contract: frozen-source renders go through `pixels.render.compositeOffscreen`
 * (the same ONE-PIPELINE composite path every other subset consumer uses),
 * and the accumulation side goes through `pixels.session` (the engine's
 * generic session dispatcher behind the facade, 'clone-composite' kind). The
 * session itself stays GPU-object-free (it only transits opaque string ids
 * and plain payloads back into the seam).
 */
function buildCloneGpuSeam(ctx: RetouchToolContext): CloneGpuSeam {
  const { e, frame, captureLayers } = ctx;
  const pixels = e.pixels;

  // Canvas-space rect → world-space ROI with the canvas-origin convention
  // (canvas (0,0) = world (-w/2, -h/2)); the facade's region comes back
  // canvas-space, spanning exactly the retained texture.
  const freeze = async (rect: CloneIntRect): Promise<CloneSourceBinding | null> => {
    const roi: WorldShape = asWorldShape({
      x: rect.x - frame.canvas.w / 2,
      y: rect.y - frame.canvas.h / 2,
      w: rect.w,
      h: rect.h,
    });
    const rendered = await pixels.render.compositeOffscreen(frame, {
      layers: captureLayers,
      roi,
    });
    if (!rendered) return null;
    return {
      sourceId: rendered.sourceId,
      region: {
        x: rendered.region.x,
        y: rendered.region.y,
        w: rendered.region.w,
        h: rendered.region.h,
      },
      width: rendered.region.w,
      height: rendered.region.h,
    };
  };

  return {
    freeze,
    begin: (previewId, setup) =>
      pixels.session.begin(previewId, {
        kind: 'clone-composite',
        width: setup.width,
        height: setup.height,
        ...(setup.confinementMask ? { confinementMask: setup.confinementMask } : {}),
      }),
    attach: (previewId, binding) =>
      pixels.session.attach(previewId, binding.sourceId, binding.region),
    append: (previewId, dispatch) => pixels.session.submit(previewId, dispatch),
    read: async (previewId, rect) => {
      const read = await pixels.session.read(previewId, rect);
      return read ? { data: read.data, width: read.width, height: read.height } : null;
    },
    end: (previewId) => pixels.session.end(previewId),
    releaseSource: (sourceId) => pixels.render.releaseOffscreen(sourceId),
  };
}

export function createCloneSession(ctx: RetouchToolContext): StrokeSession | null {
  const { e, frame, brushDiameter, hardness, confinement, retouchBrush } = ctx;
  const cloneSource = getCloneSourceFor(frame.id)?.anchor ?? null;
  if (!cloneSource) {
    e.actions.notifyHUD('Clone needs a source: Alt+Click to pick one', 'error');
    return null;
  }
  if (!retouchBrush) {
    // Unreachable through the factory (it always resolves the retouch slot);
    // a missing plan means no coverage producer — refuse the gesture rather
    // than silently falling back to a foreign stroke shape.
    e.actions.notifyHUD('Clone needs a brush tip: pick one in the Retouch panel', 'error');
    return null;
  }

  try {
    // Pure device-tier plan for the frozen source (full canvas vs bounded
    // region): resolved from the same diagnostics seam the engine exposes.
    const plan = resolveCloneSourcePlan(
      frame.canvas.w,
      frame.canvas.h,
      e.pixels.system?.gpuInfo?.() as unknown as CloneSourcePlanFacts | undefined,
    );
    // The confinement coverage is rasterized HERE, once at gesture
    // construction (plain 2D-canvas even-odd fill, the CPU clamp's exact
    // rasterization), and rides the seam as ready-to-upload bytes — the
    // engine only executes the result, never rasterizes. A null mask (no
    // selection / empty selection / zero dims) degrades to the bbox reject
    // alone.
    const confinementMask = confinement
      ? rasterizeCloneConfinement(confinement, frame.canvas.w, frame.canvas.h)
      : null;
    const previewId = createRasterPreviewId();
    // Bitmap-tip dab strokes: kick off the best-effort tip decode now (the
    // same idempotent prewarm the Brush gesture runs); the session awaits it
    // at pen-up so the committed coverage can never miss its tip.
    const coverage = buildCloneCoverageParams(retouchBrush.def, {
      size: brushDiameter,
      hardness: hardness / 100,
    }, retouchBrush.dials, retouchBrush.seed);
    const tipsReady = coverage.kind === 'dab' && coverage.params.tipAssetId
      ? ensureBuiltinTipsReady(e.assets)
      : undefined;
    return new CloneStrokeSession({
      coverage,
      cloneSource,
      cloneFrameId: frame.id,
      canvasSize: { w: frame.canvas.w, h: frame.canvas.h },
      layers: e.layers,
      previewId,
      seam: buildCloneGpuSeam(ctx),
      sourcePlan: plan,
      confinement,
      gesture: { pointerType: e.pointer.pointerType },
      ...(confinementMask ? { confinementMask } : {}),
      ...(tipsReady ? { tipsReady } : {}),
    });
  } catch (err) {
    console.warn('[RetouchOverlay] CloneStrokeSession creation failed:', err);
    return null;
  }
}
