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
 * prepareConfinedSources.ts — GPU compute fill-pass orchestration for
 * FROZEN-SELECTION coverage: selection snapshots frozen onto consumers as
 * plain even-odd coverage textures, baked by the same multiply fill pipeline
 * as polygon vmasks (`prepareVmaskSources.ts` owns that pipeline and the
 * VmaskCache class; this module owns the CONFINEMENT cache and its namespaced
 * keys).
 *
 * Two consumers share ONE operation and ONE cache:
 *   • vector-brush strokes (`StrokeData.confinement`, `stroke:` namespace,
 *     baked from prepareVectorSources) — coverage multiplies the stroke
 *     transient's alpha so a stroke paints only inside its snapshot;
 *   • adjustment masks (`AdjustStageDesc.coverage`, `adjust:` namespace,
 *     baked from `prepareAdjustCoverage.ts`, which owns its consumer-specific
 *     array gathering on top of the shared bake) — the grading shaders blend
 *     `mix(original, graded, coverage)` so the grade only applies inside the
 *     snapshot and alpha is never clipped.
 *
 * A THIRD consumer joins with the masked-filter coverage bake: the scene
 * `maskedFilters` stages that carry a coverage shape
 * (`masked-filter:` namespace, baked by `prepareMaskedFilterCoverage.ts` into
 * its own gathered array). Same coverage semantics, same array gathering —
 * isolated from the grade namespace by the key prefix alone, so neither
 * consumer's sweep can ever evict the other's bakes. Like `adjust:` owning
 * every grade stage, `masked-filter:` owns every masked-filter coverage lane
 * (today the BLUR lane; future filter coverage flavors join the same
 * namespace).
 *
 * The cache key is `${prefix}${layerId}` — position-free (rings are layer-local
 * crop-space px, so a pan/move never re-bakes) and collision-free between the
 * two consumers at the same layer id. Each consumer sweeps only its own prefix
 * through {@link sweepFrozenSelectionNamespace}.
 *
 * @module core/gpu/graph/build/prepareConfinedSources
 */

import type { BuildContext } from './types';
import { vectorTransientSize } from '../support/vectorTransient';
import { VmaskCache, vmaskBakeTransform } from './prepareVmaskSources';
import type { VectorSubMask } from '../../scene/Scene';
import type { MaskedFilterStageCoverage } from '../composite/MaskedFilterPass';
import type { PipelineCache } from '@opengpex/editor/core/engine/gpu/resources/PipelineCache';
import { gradientCoverageSupportRect } from '@opengpex/editor/core/geometry/operators/gradient';
import { prepareGradientCoverageBake } from './prepareGradientCoverage';

/**
 * SHARED cache for FROZEN-SELECTION coverage — the frozen selection snapshots
 * of BOTH consumers (vector-brush strokes and local adjustments). Deliberately
 * NOT the vmask cache: the selection-confinement semantics multiply through the
 * same fill compute but never share cached storage with hole masks. Isolation
 * BETWEEN the two consumers lives in the KEY NAMESPACE, not in separate cache
 * instances: the caller prefixes the layer id (`stroke:` / `adjust:`), so the
 * same layer can carry both snapshots without ever colliding or evicting each
 * other, and each consumer sweeps only its own prefix.
 */
const confinementCache = new VmaskCache();

/**
 * Namespace prefixes for the shared frozen-selection coverage cache. The key
 * of a cache entry is `${prefix}${layerId}` — a layer's stroke snapshot and
 * adjustment snapshot are distinct entries even at the same layer id.
 */
export const CONFINEMENT_SOURCE_STROKE = 'stroke:';
export const CONFINEMENT_SOURCE_ADJUST = 'adjust:';
/**
 * Masked-filter coverage namespace of the shared frozen-selection cache — the
 * baked coverage terms of a layer's coverage-bearing masked-filter stages
 * (every category: adjustment blur stages with a scene coverage shape AND
 * gradient-bearing business filter instances of any category; the shared
 * predicate `isCoverageWeightStage` in `MaskedFilterPass.ts` enumerates the
 * set). The consumer-view name mirrors `adjust:` owning the
 * whole grade arm: `masked-filter:` owns every masked-filter coverage lane,
 * so future filter coverage flavors join it without a new namespace. Distinct
 * from `adjust:` so the grade arm's per-frame sweep can never evict
 * masked-filter bakes and vice versa (prefix filtering in `VmaskCache.sweep`).
 */
export const CONFINEMENT_SOURCE_MASKED_FILTER = 'masked-filter:';

/**
 * Structural stage shape the union-window maths reads — any scene stage
 * carrying the (optional) coverage shape qualifies, so the grade arm
 * (`prepareAdjustCoverage.ts`, `AdjustStageDesc` stages) and the masked-filter
 * arm (`prepareMaskedFilterCoverage.ts`, stages carrying
 * `MaskedFilterStageCoverage`) share the SAME margin/expand maths with zero
 * duplication. Purely a type-level generalization: both scene shapes satisfy
 * it structurally, and the window computation itself is untouched.
 */
export interface CoverageBearingStage {
  readonly coverage?: MaskedFilterStageCoverage;
}

/**
 * Union bake window of all coverage-bearing stages (layer-local px, clamped
 * to the layer). THE WINDOW CONTRACT: a window is the union of the stages'
 * SUPPORT rects, and a stage's support is the INTERSECTION of its terms'
 * supports — the weight is the product of the terms, so it can only be
 * non-zero where every term is non-zero:
 *  • rings term — the rings' bounding box expanded by the feather ramp plus
 *    an AA margin;
 *  • gradient term — `gradientCoverageSupportRect`: the ellipse bounding box
 *    for a normal radial, UNBOUNDED (no constraint) for a linear gradient or
 *    an inverted radial;
 *  • a term-less stage (defensive: the translation never emits one) or a
 *    stage whose every term is unbounded pins the window to the FULL LAYER —
 *    clipping an unbounded support would cut off its full-weight region.
 * `texture_2d_array` layers share one size, hence ONE window per layer — both
 * coverage consumers (grade and masked-filter) bake over this window.
 */
export function resolveCoverageBakeWindow(
  stages: readonly CoverageBearingStage[],
  layerWidth: number,
  layerHeight: number,
): { readonly x: number; readonly y: number; readonly w: number; readonly h: number } {
  const full = { x: 0, y: 0, w: layerWidth, h: layerHeight };
  let margin = 2;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  let anySupport = false;
  for (const st of stages) {
    const cov = st.coverage;
    if (!cov) continue;
    // Per-stage support rect (exclusive x1/y1), starting from the full layer
    // and narrowed by every BOUNDED term.
    let sx0 = 0, sy0 = 0, sx1 = layerWidth, sy1 = layerHeight;
    let bounded = false;
    const rings = cov.rings;
    if (rings && rings.length > 0) {
      margin = Math.max(margin, Math.ceil(cov.featherPx * 3) + 2);
      let rx0 = Infinity, ry0 = Infinity, rx1 = -Infinity, ry1 = -Infinity;
      let anyRing = false;
      for (const ring of rings) {
        if (ring.length < 3) continue;
        for (const p of ring) {
          anyRing = true;
          rx0 = Math.min(rx0, p[0]);
          ry0 = Math.min(ry0, p[1]);
          rx1 = Math.max(rx1, p[0]);
          ry1 = Math.max(ry1, p[1]);
        }
      }
      if (anyRing) {
        sx0 = Math.max(sx0, Math.floor(rx0 - margin));
        sy0 = Math.max(sy0, Math.floor(ry0 - margin));
        sx1 = Math.min(sx1, Math.ceil(rx1 + margin));
        sy1 = Math.min(sy1, Math.ceil(ry1 + margin));
        bounded = true;
      }
    }
    if (cov.gradient) {
      const g = gradientCoverageSupportRect(cov.gradient);
      if (g) {
        sx0 = Math.max(sx0, g.x);
        sy0 = Math.max(sy0, g.y);
        sx1 = Math.min(sx1, g.x + g.w);
        sy1 = Math.min(sy1, g.y + g.h);
        bounded = true;
      }
    }
    if (!bounded) return full;
    if (sx1 <= sx0 || sy1 <= sy0) continue;
    anySupport = true;
    x0 = Math.min(x0, sx0);
    y0 = Math.min(y0, sy0);
    x1 = Math.max(x1, sx1);
    y1 = Math.max(y1, sy1);
  }
  if (!anySupport) return full;
  const x = Math.max(0, Math.floor(x0));
  const y = Math.max(0, Math.floor(y0));
  const w = Math.min(layerWidth, Math.ceil(x1)) - x;
  const h = Math.min(layerHeight, Math.ceil(y1)) - y;
  if (w <= 0 || h <= 0) return full;
  return { x, y, w, h };
}

/**
 * Bake (or reuse) the FROZEN-SELECTION coverage for one layer and record the
 * fill dispatch onto `encoder`. One operation shared by both consumers:
 * wrap a snapshot's rings as one plain even-odd sub-mask (no feather, never
 * inverted) and bake it into the shared cache over the layer's full logical
 * extent. The rings are LAYER-LOCAL crop-space pixels, so the cache key is
 * position-free and moving the layer never re-bakes; the sampling side reads
 * the texture 1:1 via normalized uv.
 *
 * @param key          cache entry key — the caller-namespaced layer id, built
 *                     from `CONFINEMENT_SOURCE_STROKE` / `CONFINEMENT_SOURCE_ADJUST`
 *                     + the layer id, so the two consumers never share entries.
 * @param antiAliased  the selection's own edge flag (stroke snapshots carry one;
 *                     adjustment snapshots have no edge flag and pass `true`).
 * @param exportScale  physical-texels-per-logical-px (same semantics as the vmask bake).
 */
export function prepareConfinementCoverage(
  encoder: GPUCommandEncoder,
  ctx: BuildContext,
  key: string,
  rings: readonly (readonly (readonly [number, number])[])[],
  antiAliased: boolean,
  featherPx: number,
  logicalW: number,
  logicalH: number,
  exportScale: readonly [number, number],
): GPUTexture {
  const subMasks: VectorSubMask[] = [
    // A frozen selection snapshot is a single even-odd region, never inverted;
    // AA per the snapshot's own edge flag, feather per the snapshot's radius
    // (0 = the historical hard selection).
    { rings, featherPx, inverted: false, antiAliased, distBiasPx: 0 },
  ];
  const [maskW, maskH] = vectorTransientSize(
    Math.max(1, logicalW), Math.max(1, logicalH), exportScale,
    ctx.device.limits.maxTextureDimension2D,
  );
  const t = vmaskBakeTransform(undefined, Math.max(1, logicalW), Math.max(1, logicalH), maskW, maskH);
  confinementCache.setPxScale(t.pxScaleX, t.pxScaleY);
  confinementCache.setOrigin(t.originX, t.originY);
  return confinementCache.prepare(encoder, ctx, key, subMasks, maskW, maskH).texture;
}

/**
 * Bake (or reuse) one namespaced entry of the shared cache with an explicit
 * bake transform. The general shape behind {@link prepareConfinementCoverage}:
 * consumers that need their own windowing / per-entry sub-mask composition
 * (e.g. `prepareAdjustCoverage.ts`) drive the cache directly through this seam
 * instead of the single-snapshot convenience wrapper.
 */
export function prepareFrozenSelectionBake(
  encoder: GPUCommandEncoder,
  ctx: BuildContext,
  key: string,
  subMasks: readonly VectorSubMask[],
  maskW: number,
  maskH: number,
  transform: { readonly pxScaleX: number; readonly pxScaleY: number; readonly originX: number; readonly originY: number },
): GPUTexture {
  confinementCache.setPxScale(transform.pxScaleX, transform.pxScaleY);
  confinementCache.setOrigin(transform.originX, transform.originY);
  return confinementCache.prepare(encoder, ctx, key, subMasks, maskW, maskH).texture;
}


/**
 * Bake (or reuse) ONE confined stage's coverage texture — the shared
 * per-stage bake of BOTH consumers (grade arm + masked-filter arm). Composes
 * the stage's terms into a single rgba8unorm texture whose alpha is the
 * effective weight `w_polygon × w_gradient`:
 *  • rings only — the plain polygon bake (the historical path, unchanged);
 *  • gradient only — the gradient fill over the neutral white polygon term;
 *  • both — the polygon bake, then the gradient fill multiplied over it.
 * `slotKey` names the stage slot (`${lanePrefix}${layerId}:${i}`) in BOTH
 * caches (separate maps, same key vocabulary); `seen` accumulates every slot
 * touched this frame so the caller's per-lane sweeps keep both caches LRU'd
 * against the same set.
 */
export function prepareCoverageStageBake(
  encoder: GPUCommandEncoder,
  ctx: BuildContext,
  slotKey: string,
  cov: MaskedFilterStageCoverage,
  contentKey: string,
  maskW: number,
  maskH: number,
  transform: { readonly pxScaleX: number; readonly pxScaleY: number; readonly originX: number; readonly originY: number },
  seen: Set<string>,
): GPUTexture {
  // The slot key joins the caller's seen set UNCONDITIONALLY: both sweeps
  // (polygon cache + gradient cache) run against the SAME set at end of
  // frame, and a gradient-only stage never produces a polygon bake — without
  // this the gradient bake would be swept (destroyed) the very frame its
  // dispatch was recorded, before the submit, and never survive to cache.
  seen.add(slotKey);
  const polygonTexture = cov.rings && cov.rings.length > 0
    ? prepareFrozenSelectionBake(
      encoder, ctx, slotKey,
      [{ rings: cov.rings, featherPx: cov.featherPx, inverted: false, antiAliased: cov.antiAliased, distBiasPx: 0 }],
      maskW, maskH, transform,
    )
    : undefined;
  if (!cov.gradient) {
    // No gradient term: the polygon bake IS the final texture. A term-less
    // coverage (defensive — the translation never emits one) must read as
    // whole-layer weight 1, which the degenerate linear fill (p0 = p1 ⇒
    // t = 0 ⇒ w = 1) produces through the same shader — never the polygon
    // path with empty rings (that fill would write 0).
    if (polygonTexture) return polygonTexture;
    return prepareGradientCoverageBake(
      encoder, ctx, slotKey, contentKey,
      { kind: 'linear', x0: 0, y0: 0, x1: 0, y1: 0 },
      maskW, maskH, transform, undefined,
    );
  }
  return prepareGradientCoverageBake(
    encoder, ctx, slotKey, contentKey, cov.gradient, maskW, maskH, transform, polygonTexture,
  );
}

/**
 * Sweep ONE namespace of the shared coverage cache against the keys seen this
 * frame. Stroke keys embed a per-stroke content token (index + rings digest),
 * so undo/redo churn would otherwise accumulate stale bakes forever — the
 * adjust namespace keys by layer + stage index and sweeps its own prefix in
 * `prepareAdjustCoverage.ts`.
 */
export function sweepFrozenSelectionNamespace(seen: Set<string>, prefix: string): void {
  confinementCache.sweep(seen, prefix);
}

/**
 * Private cache for OFF-FRAME frozen-selection bakes — currently the dab offscreen
 * bake's confinement coverage (`offscreenDabBake`). Deliberately NOT the shared
 * `confinementCache`: the shared cache's entries are swept by the render frame
 * that created them, and a bake's texture is consumed by a private command
 * encoder after the sweep could already have destroyed it. Isolating the two
 * lifecycles keeps the frame cache's sweep contract intact.
 */
const frozenConfBakeCache = new VmaskCache();
const FROZEN_CONF_BAKE_PREFIX = 'frozen-conf:';
let frozenConfBakeSeq = 0;

/**
 * Bake one off-frame FROZEN-SELECTION coverage texture and return its texture.
 * Same fill compute and same coverage semantics as
 * {@link prepareConfinementCoverage}, but driven through a private cache with
 * a monotonic key (the caller destroys/sweeps the entry after consuming the
 * texture — see {@link sweepFrozenConfinementCache}) and an exact
 * `width × height` bake with pxScale 1 / origin (0,0): the consumer's target
 * is exactly this size and samples the bake 1:1 via normalized uv.
 *
 * The `device`/`pipelineCache` pair comes from the caller because an off-frame
 * bake has no composite context (it runs outside any composite, on its own
 * encoder) — `VmaskCache.prepare` takes the narrow `VmaskFillDeps` these two
 * fields make up, so no BuildContext fabrication is involved.
 *
 * @param rings       EVEN-ODD rings in the consumer's box-local px.
 * @param antiAliased the snapshot's own edge flag.
 * @param featherPx   feather radius frozen with the snapshot (0 = hard).
 * @param width       bake width in texels (== the consumer's logical extent).
 * @param height      bake height in texels.
 */
export function bakeFrozenConfinementCoverage(
  encoder: GPUCommandEncoder,
  device: GPUDevice,
  pipelineCache: PipelineCache,
  rings: readonly (readonly (readonly [number, number])[])[],
  antiAliased: boolean,
  featherPx: number,
  width: number,
  height: number,
): GPUTexture {
  const maskW = Math.max(1, width);
  const maskH = Math.max(1, height);
  const key = `${FROZEN_CONF_BAKE_PREFIX}${++frozenConfBakeSeq}`;
  const subMasks: VectorSubMask[] = [
    { rings, featherPx, inverted: false, antiAliased, distBiasPx: 0 },
  ];
  // Exact-size bake: pxScale 1, origin (0,0) — the consumer's target is exactly
  // this size and samples 1:1 via normalized uv.
  const t = vmaskBakeTransform(undefined, maskW, maskH, maskW, maskH);
  frozenConfBakeCache.setPxScale(t.pxScaleX, t.pxScaleY);
  frozenConfBakeCache.setOrigin(t.originX, t.originY);
  return frozenConfBakeCache.prepare(encoder, { device, pipelineCache }, key, subMasks, maskW, maskH).texture;
}

/**
 * Destroy every frozen-bake cache entry. The caller invokes this AFTER the bake's
 * GPU work has been submitted AND read back — destroying a texture whose
 * commands are still pending would invalidate them. Sweeping everything is
 * safe: entries are single-use (monotonic keys), never reused.
 */
export function sweepFrozenConfinementCache(): void {
  frozenConfBakeCache.sweep(new Set<string>());
}

/**
 * Compact content token for one stroke's frozen selection rings — a stable
 * digest over the ring geometry (count, per-ring length, first/last point and
 * a stride-sampled FNV-1a over coordinates). Selection snapshots are frozen at
 * stroke creation and never mutate, so the token's only job is to distinguish
 * DIFFERENT snapshots that land at the same cache-key slot after undo/redo
 * re-arranged the stroke array; exact collision-freedom is not required (the
 * rings are re-baked on any token change, never on a token match with
 * different content — impossible under the immutability contract).
 */
export function confinementContentToken(
  rings: readonly (readonly (readonly [number, number])[])[],
): string {
  let hash = 0x811c9dc5;
  const step = (v: number) => {
    hash ^= v & 0xffff;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  };
  step(rings.length);
  for (const ring of rings) {
    step(ring.length);
    const stride = Math.max(1, Math.floor(ring.length / 8));
    for (let i = 0; i < ring.length; i += stride) {
      step(Math.round(ring[i][0] * 4));
      step(Math.round(ring[i][1] * 4));
    }
    if (ring.length > 0) {
      const last = ring[ring.length - 1];
      step(Math.round(last[0] * 4));
      step(Math.round(last[1] * 4));
    }
  }
  return hash.toString(36);
}
