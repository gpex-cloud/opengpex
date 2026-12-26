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
 * prepareAdjustCoverage.ts — GPU build step for the GRADE chain's
 * adjustment-mask coverage: every confined stage (`AdjustStageDesc.coverage`)
 * of every scene layer is baked over the layer's UNION window into the
 * shared frozen-selection cache (`prepareConfinedSources.ts`, `adjust:`
 * namespace) and gathered into ONE `texture_2d_array` per layer (array
 * layer i = the i-th confined stage in chain order — the same numbering
 * `packAdjustChain` assigns). `texture_2d_array` layers share one size,
 * which is why the whole layer bakes over a single union window rather
 * than per-stage boxes.
 *
 * The masked-filter chain's coverage lane does NOT live here — it has its
 * own module, `prepareMaskedFilterCoverage.ts`, which mirrors this arm's
 * window/bake/gather maths over the shared frozen-selection infrastructure.
 *
 * Rendered BEFORE the filtered-source preparation: the AdjustPrePass bake
 * samples the grade arrays. Layers without a confined stage are absent from
 * the output map — the grade chain group then binds the default white
 * array and every stage grades the whole layer.
 *
 * @module core/gpu/graph/build/prepareAdjustCoverage
 */

import type { CompiledScene } from '../SceneCompiler';
import type { BuildContext } from './types';
import { vectorTransientSize } from '../support/vectorTransient';
import { resolveDownscaleFactor } from '../support/downsampleFactor';
import { vmaskBakeTransform } from './prepareVmaskSources';
import {
  CONFINEMENT_SOURCE_ADJUST,
  confinementContentToken,
  prepareCoverageStageBake,
  resolveCoverageBakeWindow,
  sweepFrozenSelectionNamespace,
} from './prepareConfinedSources';
import { sweepGradientCoverageCache } from './prepareGradientCoverage';
import { gradientContentToken } from '@opengpex/editor/core/geometry/operators/gradient';
import { hasStageCoverage } from '../support/adjustUniform';
import type { AdjustCoverageBinding } from '../support/adjustBindGroup';
import { GPUTextureUsage } from '@opengpex/editor/core/engine/gpu/constants';
import { engineContentCache } from '@opengpex/editor/core/engine/gpu/resources/EngineContentCache';

/**
 * One layer's gathered adjust coverage: the array texture (one array layer
 * per confined stage, chain order) + the union window it was baked over.
 */
interface AdjustCoverageEntry {
  readonly key: string;
  readonly texture: GPUTexture;
  readonly view: GPUTextureView;
  readonly window: readonly [number, number, number, number];
}

/**
 * Per-layer GRADE coverage ARRAYS. The per-stage bakes live in the shared
 * frozen-selection cache (under the `adjust:` namespace, keyed by layer +
 * stage index); this cache holds the gathered array each compositing pass
 * binds. An entry is rebuilt (array re-allocated, bakes re-copied) only when
 * its key — every stage's geometry token, feather, AA flag and the bake
 * dimensions — changes.
 */
const adjustCoverageArrays = engineContentCache.namespace<AdjustCoverageEntry>(
  'adjust-coverage-arrays',
  { dispose: (entry) => entry.texture.destroy() },
);

/**
 * Bake every scene layer's GRADE coverage array (one array layer per
 * confined stage) into `out`: each layer's confined stages bake over the
 * layer's union window and gather into one array texture the compositing
 * passes bind as a single 2d-array view.
 *
 * @param exportScale physical-texels-per-logical-px (same semantics as the vmask bake).
 */
export function prepareAdjustCoverage(
  encoder: GPUCommandEncoder,
  compiled: CompiledScene,
  ctx: BuildContext,
  out: Map<string, AdjustCoverageBinding>,
  exportScale: readonly [number, number],
): void {
  const seen = new Set<string>();
  const seenLayers = new Set<string>();
  for (const layer of compiled.scene.layers) {
    const stages = layer.adjustStages;
    if (!stages) continue;
    // The covered enumeration MUST equal packAdjustChain's coverage_layer
    // assignment stage-for-stage (any divergence shifts every later stage's
    // array slice and cross-wires the masks) — both sides run the SAME
    // shared predicate, so they cannot drift.
    const covered = stages.filter(hasStageCoverage);
    if (covered.length === 0) continue;

    const logicalW = Math.max(1, layer.width ?? 1);
    const logicalH = Math.max(1, layer.height ?? 1);
    const window = resolveCoverageBakeWindow(covered, logicalW, logicalH);
    let [maskW, maskH] = vectorTransientSize(
      window.w, window.h, exportScale,
      ctx.device.limits.maxTextureDimension2D,
    );
    // ── Interactive drag preview: reduced-resolution bake ──
    // While this layer's grade chain is in a drag preview, the SDF fill runs
    // once per bake texel over every polygon edge, so a smaller bake bitmap
    // cuts that cost by the SQUARED factor. The reduced dims stay consistent
    // through every downstream use: `vmaskBakeTransform` derives pxScale from
    // them, so the feather ramp keeps its width in layer-local px (only its
    // sampling resolution coarsens); the gather key opens with the bake dims,
    // so a preview bake never collides with the 1:1 entry and the release
    // frame re-bakes exact; and the grade shaders sample the bake through
    // normalized UV against window fractions computed from the unreduced
    // window — texel density is free, so the masked coverage lands
    // identically.
    if (ctx.hints?.filterPreviewLayerId === layer.id) {
      const covScale = resolveDownscaleFactor(maskW, maskH);
      maskW = Math.max(1, Math.ceil(maskW / covScale));
      maskH = Math.max(1, Math.ceil(maskH / covScale));
    }
    const t = vmaskBakeTransform(window, window.w, window.h, maskW, maskH);

    const bakes: GPUTexture[] = [];
    const keyParts: string[] = [`${maskW}x${maskH}@${window.x},${window.y}`];
    covered.forEach((st, i) => {
      const cov = st.coverage!;
      const key = `${CONFINEMENT_SOURCE_ADJUST}${layer.id}:${i}`;
      // The stage's content token covers BOTH terms: the rings digest +
      // edge scalars, and the gradient parameter digest (a `-` slot when a
      // term is absent). Any term edit flips the gather key and re-gathers.
      keyParts.push(
        cov.rings
          ? `${confinementContentToken(cov.rings)}:${cov.featherPx}:${cov.antiAliased ? 1 : 0}`
          : '-',
        cov.gradient ? gradientContentToken(cov.gradient) : '-',
      );
      const contentKey = `${maskW}x${maskH}|${keyParts[keyParts.length - 2]}|${keyParts[keyParts.length - 1]}`;
      bakes.push(prepareCoverageStageBake(encoder, ctx, key, cov, contentKey, maskW, maskH, t, seen));
    });

    const key = keyParts.join('|');
    let entry = adjustCoverageArrays.get(ctx.device, layer.id);
    if (!entry || entry.key !== key) {
      const texture = ctx.device.createTexture({
        size: [maskW, maskH, bakes.length],
        format: 'rgba8unorm',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        label: `Adjust Coverage Array (${layer.id})`,
      });
      bakes.forEach((bake, i) => {
        encoder.copyTextureToTexture(
          { texture: bake },
          { texture, origin: [0, 0, i] },
          [maskW, maskH, 1],
        );
      });
      entry = {
        key,
        texture,
        view: texture.createView({ dimension: '2d-array', label: `Adjust Coverage Array View (${layer.id})` }),
        window: [window.x / logicalW, window.y / logicalH, window.w / logicalW, window.h / logicalH],
      };
      adjustCoverageArrays.set(ctx.device, layer.id, entry);
    }
    out.set(layer.id, { view: entry.view, window: entry.window });
    seenLayers.add(layer.id);
  }
  sweepFrozenSelectionNamespace(seen, CONFINEMENT_SOURCE_ADJUST);
  sweepGradientCoverageCache(seen, CONFINEMENT_SOURCE_ADJUST);
  adjustCoverageArrays.sweep(seenLayers);
}
