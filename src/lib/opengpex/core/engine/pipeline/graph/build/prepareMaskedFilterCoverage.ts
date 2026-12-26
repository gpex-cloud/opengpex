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
 * prepareMaskedFilterCoverage.ts — the CANONICAL HOME for masked-filter
 * coverage baking: every coverage lane that serves the masked-filter chain
 * (`layer.maskedFilters`) bakes here, keyed under the independent
 * `masked-filter:` namespace of the shared frozen-selection cache
 * (`prepareConfinedSources.ts`). Future masked-filter coverage flavors join
 * this module rather than growing beside the grade arm.
 *
 * Today it bakes the COVERAGE lane: every coverage-bearing masked-filter
 * stage (adjustment blur stages with a coverage shape AND gradient-bearing
 * business filter instances of any category — the shared category-agnostic
 * predicate `isCoverageWeightStage` in `MaskedFilterPass.ts` enumerates the
 * set) of every scene layer is baked over the layer's UNION window into
 * the shared frozen-selection cache and gathered into ONE `texture_2d_array`
 * per layer, exposed as per-stage 2d views + the union window + a freshness
 * `bakeKey` (`MaskedFilterCoverageBinding` — the shape the masked-filter
 * chain consumes as `MaskedFilterChainParams.coverageMask`).
 *
 * The module mirrors the GRADE arm in `prepareAdjustCoverage.ts` step for
 * step — same window maths (`resolveCoverageBakeWindow`, shared from
 * `prepareConfinedSources.ts`), same bake primitive
 * (`prepareFrozenSelectionBake`), same gather-into-array pattern — but over
 * its OWN namespace and cache entry, so neither arm's per-frame sweep can
 * evict the other's bakes. The view contract is the index-safety crux:
 * `views[i]` is the bake of the chain's i-th ENABLED coverage-bearing blur
 * stage (declaration order — the same enumeration as the Pass's
 * `coverageStageOrdinal`, guaranteed by the shared `isCoverageWeightStage`
 * predicate), so the indices cannot drift.
 *
 * Rendered BEFORE the filtered-source preparation, alongside the grade
 * coverage (a parallel pre-spine call in `RenderGraph.ts`). Layers without a
 * coverage-bearing blur stage are absent from the output map — a
 * coverage-bearing blur of an uncovered layer has no weight source and skips
 * its frame (correct-but-unfiltered, the MaskedFilterPass contract).
 *
 * @module core/gpu/graph/build/prepareMaskedFilterCoverage
 */

import type { CompiledScene } from '../SceneCompiler';
import type { BuildContext } from './types';
import { vectorTransientSize } from '../support/vectorTransient';
import { resolveDownscaleFactor } from '../support/downsampleFactor';
import { vmaskBakeTransform } from './prepareVmaskSources';
import {
  CONFINEMENT_SOURCE_MASKED_FILTER,
  confinementContentToken,
  prepareCoverageStageBake,
  resolveCoverageBakeWindow,
  sweepFrozenSelectionNamespace,
} from './prepareConfinedSources';
import { sweepGradientCoverageCache } from './prepareGradientCoverage';
import { gradientContentToken } from '@opengpex/editor/core/geometry/operators/gradient';
import { isCoverageWeightStage } from '../composite/MaskedFilterPass';
import { GPUTextureUsage } from '@opengpex/editor/core/engine/gpu/constants';
import { engineContentCache } from '@opengpex/editor/core/engine/gpu/resources/EngineContentCache';

/**
 * One layer's gathered BLUR coverage: the array texture (one array layer per
 * coverage-bearing blur stage, chain order) + one 2d view per array layer
 * (the masked-filter compose binds `views[i]` directly) + the union window.
 */
interface MaskedFilterCoverageEntry {
  /** The gather freshness key — reused verbatim as the binding's `bakeKey`. */
  readonly key: string;
  readonly texture: GPUTexture;
  /** `views[i]` samples array layer i — the i-th coverage blur stage's bake. */
  readonly views: readonly GPUTextureView[];
  readonly window: readonly [number, number, number, number];
}

/**
 * The masked-filter chain's per-layer BLUR coverage binding — the
 * production shape behind `MaskedFilterChainParams.coverageMask` (batch 5
 * wires the map through `prepareMaskedFilterSources`; this batch only
 * produces it). `views[i]` is the bake of the chain's i-th ENABLED
 * coverage-bearing blur stage (declaration order — the same enumeration as
 * the Pass's `coverageStageOrdinal`, guaranteed by the shared
 * `isCoverageWeightStage` predicate), so the indices cannot drift.
 */
export interface MaskedFilterCoverageBinding {
  /** One 2d view per coverage-bearing blur stage (array layer i of the bake). */
  readonly views: readonly GPUTextureView[];
  /** (x0, y0, w, h) in content-unit fractions of the layer's content rect. */
  readonly window: readonly [number, number, number, number];
  /** The bake bitmap's texel size (the normalized mask fetch's density). */
  readonly dims: { readonly w: number; readonly h: number };
  /**
   * Freshness key over every baked stage's geometry (rings content token,
   * feather, AA flag), its ordinal position and the bake dims — any ring /
   * feather / AA / chain-order edit flips it (→ the consumer's
   * `cov:${bakeKey}` mask axis takes the INCREMENTAL re-compose), an
   * unchanged chain keeps it stable (→ warm cache, zero dispatches).
   */
  readonly bakeKey: string;
}

/**
 * Per-layer BLUR coverage ARRAYS — the masked-filter arm's twin of the grade
 * arm's gather cache, over the independent `masked-filter:` bake namespace so
 * neither arm's per-frame sweep can evict the other's bakes. An entry is
 * rebuilt (array re-allocated, bakes re-copied) only when its key — every
 * stage's geometry token, feather, AA flag, its ordinal position and the bake
 * dimensions — changes.
 */
const maskedFilterCoverageArrays = engineContentCache.namespace<MaskedFilterCoverageEntry>(
  'masked-filter-coverage-arrays',
  { dispose: (entry) => entry.texture.destroy() },
);

/**
 * Bake the masked-filter chain's coverage lane for every scene layer into
 * `out`: each layer's coverage-bearing stages (enumerated by the SHARED
 * `isCoverageWeightStage` predicate — the same set and order the Pass's
 * `coverageStageOrdinal` counts) bake over the layer's union window and
 * gather into one array texture with one 2d view per array layer.
 *
 * @param exportScale physical-texels-per-logical-px (same semantics as the vmask bake).
 * @param out receives one {@link MaskedFilterCoverageBinding} per layer with
 *   at least one coverage-bearing blur stage (absent ⇒ the masked-filter
 *   chain has no coverage weight source and every coverage-bearing blur
 *   skips its frame, correct-but-unfiltered).
 */
export function prepareMaskedFilterCoverage(
  encoder: GPUCommandEncoder,
  compiled: CompiledScene,
  ctx: BuildContext,
  out: Map<string, MaskedFilterCoverageBinding>,
  exportScale: readonly [number, number],
): void {
  const seen = new Set<string>();
  const seenLayers = new Set<string>();
  for (const layer of compiled.scene.layers) {
    const stages = layer.maskedFilters;
    if (!stages) continue;
    const covered = stages.filter(isCoverageWeightStage);
    if (covered.length === 0) continue;

    const logicalW = Math.max(1, layer.width ?? 1);
    const logicalH = Math.max(1, layer.height ?? 1);
    const window = resolveCoverageBakeWindow(covered, logicalW, logicalH);
    let [maskW, maskH] = vectorTransientSize(
      window.w, window.h, exportScale,
      ctx.device.limits.maxTextureDimension2D,
    );
    // ── Interactive drag preview: reduced-resolution bake ──
    // While this layer's filter chain is in a drag preview, the SDF fill runs
    // once per bake texel over every polygon edge, so shrinking the bake
    // bitmap shrinks that cost by the SQUARED factor. The reduced dims flow
    // through every downstream use consistently: `vmaskBakeTransform` derives
    // pxScale from them, so the feather ramp keeps its width in layer-local
    // px (only its sampling resolution coarsens); the gather key opens with
    // the bake dims, so a preview bake never collides with the 1:1 entry and
    // the release frame re-bakes exact; and the consumers sample the bake
    // through normalized UV against window fractions computed from the
    // unreduced window — texel density is free, so nothing downstream
    // changes.
    if (ctx.hints?.filterPreviewLayerId === layer.id) {
      const covScale = resolveDownscaleFactor(maskW, maskH);
      maskW = Math.max(1, Math.ceil(maskW / covScale));
      maskH = Math.max(1, Math.ceil(maskH / covScale));
    }
    const t = vmaskBakeTransform(window, window.w, window.h, maskW, maskH);

    const bakes: GPUTexture[] = [];
    // The gather key: bake dims + window origin, then every stage's coverage
    // content IN ORDINAL POSITION — the rings digest + edge scalars and the
    // gradient parameter digest (a `-` slot when a term is absent). Any
    // shape, feather, gradient or chain-order edit flips the key (and the
    // consumer's `cov:${bakeKey}` mask axis with it), an unchanged chain
    // keeps it.
    const keyParts: string[] = [`${maskW}x${maskH}@${window.x},${window.y}`];
    covered.forEach((st, i) => {
      const cov = st.coverage;
      const key = `${CONFINEMENT_SOURCE_MASKED_FILTER}${layer.id}:${i}`;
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
    let entry = maskedFilterCoverageArrays.get(ctx.device, layer.id);
    if (!entry || entry.key !== key) {
      const texture = ctx.device.createTexture({
        size: [maskW, maskH, bakes.length],
        format: 'rgba8unorm',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        label: `Masked Filter Coverage Array (${layer.id})`,
      });
      // One 2d view per array layer: the masked-filter compose binds
      // `views[ordinal]` as a plain 2d weight texture and fetches the
      // bake's alpha channel (vec4(1,1,1,coverage)).
      const views = bakes.map((_, i) =>
        texture.createView({
          dimension: '2d',
          baseArrayLayer: i,
          arrayLayerCount: 1,
          label: `Masked Filter Coverage Layer ${i} (${layer.id})`,
        }),
      );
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
        views,
        window: [window.x / logicalW, window.y / logicalH, window.w / logicalW, window.h / logicalH],
      };
      maskedFilterCoverageArrays.set(ctx.device, layer.id, entry);
    }
    out.set(layer.id, {
      views: entry.views,
      window: entry.window,
      dims: { w: maskW, h: maskH },
      bakeKey: entry.key,
    });
    seenLayers.add(layer.id);
  }
  sweepFrozenSelectionNamespace(seen, CONFINEMENT_SOURCE_MASKED_FILTER);
  sweepGradientCoverageCache(seen, CONFINEMENT_SOURCE_MASKED_FILTER);
  maskedFilterCoverageArrays.sweep(seenLayers);
}
