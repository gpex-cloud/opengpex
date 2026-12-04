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
 * prepareMaskedFilterSources.ts — The MASKED pixel-filter spine
 * (`LayerNode.maskedFilters`, the non-destructive `layer.filters` chain).
 *
 * POSITION IN THE BUILD PHASE: it runs AFTER prepareRasterSources /
 * prepareVectorSources / prepareVmaskSources / prepareBmaskCombineSources and
 * BEFORE prepareEffectSources. It consumes `sources.get(layer.id)` — the
 * upstream source with its `contentWindow` (the edge-feather lane has already
 * landed there) — so the per-layer evaluation order is strictly: adjustments →
 * edge feather → MASKED filters (adjustment blur stages included) → fx
 * styles. Because it runs before the effect prepass, a stroke still rings the
 * masked-filtered silhouette, and because it re-registers the SAME
 * `sources` entry the effect prepass reads, fx decorates the filtered result.
 *
 * WHY A PREPASS (the filter/vector spines' sibling): the masked chain records
 * compute passes (Gaussian + pointwise compose), and WebGPU forbids compute
 * inside an open render pass.
 *
 * ADJUSTMENT BAKE GATE (identical to prepareEffectSources' raster arm): a
 * layer with `adjustStages` that did NOT get baked upstream (an unfiltered
 * layer — the composite would otherwise apply the grade inline AFTER the
 * filter, violating the adjustments-before-filters order) runs AdjustPrePass
 * FIRST, with the layer's grade-coverage binding, so the masked filters
 * sample graded pixels and the output declares `suppressAdjust: true`.
 *
 * COLOUR / GAMUT CONTRACT (matches prepareRasterSources + the feather lane): the
 * chain input is decoded to LINEAR light only (`isSourceLinear` decides; a
 * bake is always linear). NO gamut alignment and NO render-intent tone-map
 * happen here — those pass through untouched so the compositor/fx finish
 * them, exactly like the whole-layer filter chain's contract.
 *
 * MASK BAKING: deliberately NONE. The output's `maskFree` stays `false` —
 * prepareEffectSources multiplies `bmask`/`vmask` into the content alpha
 * UNCONDITIONALLY downstream, so baking them here would double-mask (the
 * plan-1 ruling: only content pixels are filtered here; bitmap/vector masks
 * are applied once, downstream).
 *
 * SOLID LAYERS: skipped. A declarative solid has no pixels to filter (its
 * colour rides the compositor's uniform tail); materializing the fill for a
 * masked filter is out of scope for this step and a solid keeps rendering
 * unfiltered rather than sampling a nonsense 1×1 chain.
 *
 * COORDINATES: the chain runs over the prepared texture's texels. Its origin
 * inside the LAYER-LOCAL PHYSICAL frame is the pure translation
 * `contentWindowOffset − cropOffset`, and texels-per-logical is the layer's
 * `dprScale` for raster/solid sources and the transient's own density for
 * vector sources — the same derivation prepareEffectSources uses. The blur
 * coverage binding's window is a fraction pair set of the layer's CONTENT
 * rect (logical px), so its `coverageMask.bounds` is that fraction scaled by
 * (logical dims × texelsPerLogical) — plain layer-local PHYSICAL texels, the
 * same frame the compose's mask fetch reads (`stage_xy + tex_origin −
 * mask_origin`), NO tex_origin term: the bake window never carries the
 * content/crop offset because both the bake and the fetch normalize against
 * this same layer-local grid. Edges round OUTWARD (floor min / ceil max) so
 * the integral bounds rect the uniform pack needs never clips the baked
 * window — the same outward treatment the painted mask bounds get in the
 * Pass.
 *
 * @module core/gpu/graph/build/prepareMaskedFilterSources
 */

import type { CompiledScene } from '../SceneCompiler';
import { snapToPowerOfTwo } from '@opengpex/editor/core/engine/gpu/resources/TexturePool';
import { LayerTexture } from '@opengpex/editor/core/engine/gpu/resources/LayerTexture';
import { GPUTextureUsage } from '@opengpex/editor/core/engine/gpu/constants';
import { AdjustPrePass } from '../composite/AdjustPrePass';
import { isSourceLinear } from '../support/sourceDomain';
import { murmurHash3_x86_128 } from '@opengpex/editor/core/helpers/hash';
import { vectorSourceSig } from '../../scene/compositeSignature';
import { isFilterMaskLiveKey } from '../../scene/translators/filters';
import {
  consumeFilterMaskStrokeDirtyRect,
} from '@opengpex/editor/core/state/volatile/filterMaskStrokeDirtyRects';
import {
  maskedFilterPass,
  type MaskedFilterChainParams,
} from '../composite/MaskedFilterPass';
import type { AdjustCoverageBinding } from '../support/adjustBindGroup';
import type { MaskedFilterCoverageBinding } from './prepareMaskedFilterCoverage';
import type { TexelRect } from './support/maskedFilterRoi';
import type { BuildContext, PreparedSource } from './types';

const CLEAR_COLOR: GPUColor = { r: 0, g: 0, b: 0, a: 0 };

/** Reused UTF-8 encoder for the grade-chain digest (allocation-free per frame). */
const KEY_TEXT_ENCODER = new TextEncoder();

/** A LayerNode as this builder consumes it (structural, for helper typing). */
type FilteredLayerNode = CompiledScene['scene']['layers'][number];

/**
 * The upstream identity half of every stage's cache `sourceKey`: raster
 * epoch, the vector source's pixel CONTENT signature, TRC/gamut domain
 * flags, the adjustStages CONTENT digest, the edge-feather σ list (the
 * feather lane has already modified the base this chain consumes), the base
 * dims and the declared content window. Any change
 * forces the chain's FULL path (cold re-seed), while mask-only changes take
 * the INCREMENTAL path — see MaskedFilterPass.ts. `lin` tracks the EFFECTIVE
 * linearity (`isSourceLinear(layer, override)`): the pipeline override alone
 * only asserts an upstream pass already produced linear temporaries, so
 * warming the resident master (e.g. a high-depth decode that flips
 * `layer.source.trc` to `'linear'`) must still invalidate in-flight cache
 * slots.
 *
 * The `vsig` bit is the VECTOR source's pixel content — the same per-renderer
 * serialization the composite signature uses (`vectorSourceSig`: stroke
 * fingerprint, SDF params, face digest, text layout, dab stream head/tail). A
 * vector layer has NO asset epoch (the declarative geometry/colour params ARE
 * the pixels), so without this axis an in-place vector edit that leaves the
 * base dims and the content window untouched — a fill-colour change, a
 * moved interior vertex, a stroke-width tweak — keeps every other bit
 * identical and the slot cache serves stale geometry/colour until some
 * unrelated edit happens to flip one. Raster/solid sources take the stable
 * `vsig:-` placeholder: raster content is covered by the `epoch:` axis and
 * solid layers never reach this builder (no pixels to filter).
 *
 * The `adj` bit is the grade chain's FULL content, not a count: the slot
 * cache seeds from the ADJUST-BAKED base, so an in-place grade edit (same
 * stage count — dragging a brightness slider under an adjustment blur, a
 * coverage-ring move, a LUT-bearing arm re-authored, a chain re-order) must
 * invalidate the slot or the chain keeps serving stale graded pixels until
 * some unrelated edit happens to flip the old count. The stages are small
 * declarative descriptors (plain numbers, strings, booleans, tuple arrays),
 * so `JSON.stringify` over them is deterministic — the same precedent the
 * composite signature uses — and curve/level arms carry their CONTENT-derived
 * `lutId` (`curve-<hash>`/`levels-<hash>`), so a table edit flips the JSON
 * without reading LUT bytes here. The digest is the repo's general-purpose
 * MurmurHash3-128 so key drift from a hash collision is not a realistic
 * staleness vector; `0` (the empty/absent chain) keeps the literal count
 * form so layers without a grade never change their key.
 */
function upstreamSourceKey(
  layer: FilteredLayerNode,
  prepared: PreparedSource,
  epochOf: (assetId: string) => number,
): string {
  const rasterAssetId = layer.source.kind === 'raster' ? layer.source.assetId : '';
  const rasterEpoch = rasterAssetId ? epochOf(rasterAssetId) : 0;
  const stages = layer.adjustStages;
  // Vector content axis: a vector layer has no asset epoch, so its
  // declarative geometry/colour must enter the key directly; raster (epoch
  // covered) and solid (skipped below) take a stable placeholder.
  const vectorSig = layer.source.kind === 'vector' ? vectorSourceSig(layer.source) : '-';
  return [
    `dim:${prepared.texture.width}x${prepared.texture.height}`,
    `epoch:${rasterAssetId}:${rasterEpoch}`,
    `vsig:${vectorSig}`,
    `lin:${isSourceLinear(layer, prepared.sourceIsLinear) ? 1 : 0}`,
    `gamut:${prepared.sourceIsWorkingGamut ? 1 : 0}`,
    `intent:${prepared.sourceIntentApplied ? 1 : 0}`,
    `adj:${stages && stages.length > 0
      ? murmurHash3_x86_128(KEY_TEXT_ENCODER.encode(JSON.stringify(stages)))
      : 0}`,
    `ef:${layer.edgeFeathers?.join(',') ?? ''}`,
    `win:${prepared.contentWindow
      ? `${prepared.contentWindow.x},${prepared.contentWindow.y},${prepared.contentWindow.w},${prepared.contentWindow.h}`
      : '-'}`,
  ].join('|');
}

/**
 * Convert a blur coverage binding's window — (x0, y0, w, h) fractions of the
 * layer's CONTENT rect — into the layer-local PHYSICAL texel bounds the
 * masked-filter compose's mask fetch reads:
 * `win[k] × logicalDim × texelsPerLogical` per component, edges rounded
 * OUTWARD (floor min / ceil max) so the integral rect never clips the baked
 * window. The Pass consumes these bounds verbatim (it packs the origin as
 * i32 and normalizes the fetch against the bounds rect), so the scaling and
 * rounding happen exactly once, here.
 *
 * Coordinate frame: layer-local physical texels — the same grid the stage
 * texture's `tex_origin = contentWindowOffset − cropOffset` is expressed in,
 * WITHOUT that offset term (the compose's fetch is `stage_xy + tex_origin −
 * mask_origin`, so `mask_origin` must live in the same layer-local grid, not
 * the stage-texture grid).
 */
function coverageMaskBounds(
  window: readonly [number, number, number, number],
  logicalW: number,
  logicalH: number,
  texelsPerLogical: number,
): TexelRect {
  const x0 = window[0] * logicalW * texelsPerLogical;
  const y0 = window[1] * logicalH * texelsPerLogical;
  const x1 = x0 + window[2] * logicalW * texelsPerLogical;
  const y1 = y0 + window[3] * logicalH * texelsPerLogical;
  return {
    x: Math.floor(x0),
    y: Math.floor(y0),
    w: Math.max(1, Math.ceil(x1) - Math.floor(x0)),
    h: Math.max(1, Math.ceil(y1) - Math.floor(y0)),
  };
}

/**
 * Run every masked-filter stage chain and re-register the result under the
 * SAME `sources` key, so the downstream effect prepass and the composite
 * passes consume the masked-filtered pixels. Layers without masked filters
 * pass through untouched; layers whose resident base or mask is missing this
 * frame skip (their composite draw skips or renders the un-filtered source).
 *
 * @param maskedFilterCoverageSources the baked BLUR coverage bindings from
 *   `prepareMaskedFilterCoverage` (one per layer with at least one
 *   coverage-bearing blur stage). A layer's binding becomes its chain's
 *   `coverageMask` (window converted to physical texel bounds); an absent
 *   binding leaves `coverageMask` unset, so every coverage-bearing blur of
 *   that layer skips its frame (correct-but-unfiltered) — never a whole-layer
 *   blur fallback.
 */
export function prepareMaskedFilterSources(
  encoder: GPUCommandEncoder,
  compiled: CompiledScene,
  ctx: BuildContext,
  sources: Map<string, PreparedSource>,
  adjustCoverageSources: Map<string, AdjustCoverageBinding>,
  maskedFilterCoverageSources: Map<string, MaskedFilterCoverageBinding>,
): void {
  const { workingFormat, scratch } = ctx;
  const epochOf = (assetId: string): number => ctx.getAssetEpoch?.(assetId) ?? 0;
  const touchedSlots = new Set<string>();

  for (const layer of compiled.scene.layers) {
    const stages = layer.maskedFilters;
    if (!stages || stages.length === 0) continue;
    if (layer.source.kind === 'solid') continue; // no pixels to filter (see module header)
    const prepared = sources.get(layer.id);
    if (!prepared) continue; // asset not resident yet — the layer skips this frame anyway

    // ── ⓪ Live-stroke dirty rect (batch 7a's volatile side channel) ────
    // A live mid-stroke filter-mask stage may carry a published transient
    // dirty rect (the union of the stamps painted since the previous render
    // consumed one). Consume it EXACTLY ONCE here — the consumption point of
    // the per-frame record — and hand it to the Pass, which composes only
    // that region when its version continuity check holds (otherwise it falls
    // back to the union path on its own). The record never entered the Scene:
    // this registry read is the only bridge between the volatile stroke
    // channel and the graph build. A frame without a live stage (or without a
    // published record) consumes nothing and behaves exactly as before.
    const liveStage = stages.find((s) => s.mask !== undefined && isFilterMaskLiveKey(s.mask.assetId));
    const strokeDirtyRect = liveStage
      ? consumeFilterMaskStrokeDirtyRect(layer.id, liveStage.instanceId)
      : undefined;

    // ── ① Adjustment bake (grade BEFORE the filter) ────────────────────
    // Identical gate to prepareEffectSources: only a layer whose grade is
    // still UN-baked (the composite would apply it inline after the filter —
    // the wrong order) bakes here. The bake consumes the layer's grade
    // coverage array like prepareRasterSources' bake does.
    let base = prepared.texture;
    // Domain authority: `isSourceLinear(layer, pipelineOverride)` — the two-arg
    // form every other consumer uses. The override only asserts "an upstream
    // pass already produced linear temporaries"; otherwise the LAYER's own
    // `source.trc` decides (a linear 16-bit master resident via the filtered
    // sources path declares override=false yet already holds linear light, so
    // reading the flag alone would sRGB-decode it a second time and darken).
    let baseIsLinear = isSourceLinear(layer, prepared.sourceIsLinear);
    let suppressAdjust = prepared.suppressAdjust;
    let sourceIsWorkingGamut = prepared.sourceIsWorkingGamut;
    let sourceIntentApplied = prepared.sourceIntentApplied;
    let baked = false;
    if (!prepared.suppressAdjust && layer.adjustStages && layer.adjustStages.length > 0) {
      // baseIsLinear already folds in the layer trc via isSourceLinear above,
      // so it IS the effective input linearity for the bake.
      const assetIsLinear = baseIsLinear;
      const raw = ctx.texturePool.acquire({
        width: base.width,
        height: base.height,
        format: workingFormat,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
        label: `Masked Filter Adjust Bake (${layer.id})`,
      });
      scratch.push(raw);
      const bake = new LayerTexture({
        texture: raw,
        width: base.width,
        height: base.height,
        allocatedWidth: snapToPowerOfTwo(base.width),
        allocatedHeight: snapToPowerOfTwo(base.height),
        format: workingFormat,
      });
      const bakePass = encoder.beginRenderPass({
        label: `Masked Filter Adjust Bake Pass (${layer.id})`,
        colorAttachments: [
          { view: bake.texture.createView(), clearValue: CLEAR_COLOR, loadOp: 'clear', storeOp: 'store' },
        ],
      });
      bakePass.setViewport(0, 0, base.width, base.height, 0, 1);
      // Coverage mapping: identical to prepareRasterSources' bake — the
      // coverage array is baked over the layer's content rect (logical px),
      // this pass samples the raw texture (physical px), so a cropped
      // fragment re-bases the rect through dprScale.
      const coverage = adjustCoverageSources.get(layer.id);
      let adjRect: { cropX: number; cropY: number; contentW: number; contentH: number } | undefined;
      if (coverage && layer.crop) {
        const dpr = layer.dprScale ?? 1;
        adjRect = {
          cropX: layer.crop.x * dpr,
          cropY: layer.crop.y * dpr,
          contentW: (layer.width ?? base.width) * dpr,
          contentH: (layer.height ?? base.height) * dpr,
        };
      }
      AdjustPrePass.draw(bakePass, {
        device: ctx.device,
        pipelineCache: ctx.pipelineCache,
        bufferRing: ctx.bufferRing,
        targetFormat: workingFormat,
        resolveLutView: ctx.resolveLutView,
        resolveLut3dView: ctx.resolveLut3dView,
      }, { layer, source: base, sourceIsLinear: assetIsLinear, adjustCoverage: coverage, adjRect });
      bakePass.end();

      base = bake;
      // The bake wrote linear light, aligned the gamut, applied the intent —
      // and the grade is now IN the pixels, so the compositor must not
      // re-apply it.
      baseIsLinear = true;
      sourceIsWorkingGamut = true;
      sourceIntentApplied = true;
      suppressAdjust = true;
      baked = true;
    }

    // ── ② Stage-chain placement (see the module header) ────────────────
    const contentOffset = prepared.contentWindow
      ? { x: prepared.contentWindow.x, y: prepared.contentWindow.y }
      : { x: 0, y: 0 };
    const dpr = layer.dprScale && layer.dprScale > 0 ? layer.dprScale : 1;
    // Vector transients render at the composite density (their dpr is 1 but
    // their texels-per-logical is the transient's own density — the same
    // derivation prepareEffectSources uses).
    const texelsPerLogical = prepared.vectorTransient
      ? base.width / Math.max(1, layer.width ?? base.width)
      : dpr;
    const cropOffset = layer.crop
      ? { x: layer.crop.x * texelsPerLogical, y: layer.crop.y * texelsPerLogical }
      : { x: 0, y: 0 };

    // ── Blur coverage weight source (the confinement lane's consumer end) ──
    // A layer whose coverage-bearing blur stages were baked upstream gets its
    // binding here: views/dims/bakeKey pass through verbatim, the window's
    // content fractions scale into layer-local PHYSICAL texel bounds (the
    // frame the compose's mask fetch normalizes against — see the module
    // header's COORDINATES). Absent → no coverageMask → every coverage-bearing
    // blur of the layer skips its frame (correct-but-unfiltered).
    const blurCoverage = maskedFilterCoverageSources.get(layer.id);
    const coverageMask = blurCoverage
      ? {
        views: blurCoverage.views,
        bounds: coverageMaskBounds(
          blurCoverage.window,
          Math.max(1, layer.width ?? base.width),
          Math.max(1, layer.height ?? base.height),
          texelsPerLogical,
        ),
        dims: blurCoverage.dims,
        bakeKey: blurCoverage.bakeKey,
      }
      : undefined;

    const chainParams: MaskedFilterChainParams = {
      layerId: layer.id,
      stages,
      base,
      baseIsLinear,
      contentRectInBase: prepared.contentRectInTexture,
      texOriginX: contentOffset.x - cropOffset.x,
      texOriginY: contentOffset.y - cropOffset.y,
      texelsPerLogical,
      upstreamSourceKey: upstreamSourceKey(layer, prepared, epochOf),
      assets: ctx.assets,
      getAssetEpoch: ctx.getAssetEpoch,
      touchedSlots,
      coverageMask,
      strokeDirtyRect,
    };
    const result = maskedFilterPass.run(encoder, ctx, chainParams);

    // ── ③ Re-register the SAME sources entry ───────────────────────────
    // The window/geometry declaration is INHERITED: the chain output is
    // full-base-extent (texel (0,0) aligned with the input), so the upstream
    // contentWindow / expandQuadToWindow mapping stays exact. `maskFree`
    // stays FALSE — bmask/vmask are applied ONCE, downstream (module header).
    if (!baked && result.texture === base) {
      // Nothing materialized (unresolved masks everywhere): keep the upstream
      // declaration verbatim.
      continue;
    }
    sources.set(layer.id, {
      texture: result.texture,
      suppressAdjust,
      vectorTransient: prepared.vectorTransient,
      sourceIsLinear: result.outputIsLinear,
      sourceIsWorkingGamut,
      sourceIntentApplied,
      contentRectInTexture: prepared.contentRectInTexture,
      contentWindow: prepared.contentWindow,
      expandQuadToWindow: prepared.expandQuadToWindow,
      maskFree: false,
    });
  }

  // One sweep per FRAME (never per layer — a per-layer sweep would evict the
  // other layers' fresh slots this very frame).
  maskedFilterPass.sweep(touchedSlots);
}
