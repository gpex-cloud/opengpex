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
import { Matrix3x3 } from '@opengpex/editor/core/geometry/matrix';
import { AdjustPrePass } from '../composite/AdjustPrePass';
import { isSourceLinear } from '../support/sourceDomain';
import { copySubRect, downsampleForFilterPreview } from '../support/filterDispatch';
import { filterStageReachEdgesTexels, type TexelRect } from './support/maskedFilterRoi';
import { engineContentCache } from '@opengpex/editor/core/engine/gpu/resources/EngineContentCache';
import { murmurHash3_x86_128 } from '@opengpex/editor/core/helpers/hash';
import { scaleFilterParams } from '@opengpex/editor/core/layer/filters';
import type { FilterCategory, LayerFilterParams } from '@opengpex/editor/core/types';
import { vectorSourceSig } from '../../scene/compositeSignature';
import { isFilterMaskLiveKey } from '../../scene/translators/filters';
import {
  maskedFilterPass,
  type MaskedFilterChainParams,
} from '../composite/MaskedFilterPass';
import type { AdjustCoverageBinding } from '../support/adjustBindGroup';
import type { MaskedFilterCoverageBinding } from './prepareMaskedFilterCoverage';
import type { BuildContext, PreparedSource } from './types';

const CLEAR_COLOR: GPUColor = { r: 0, g: 0, b: 0, a: 0 };

/** Reused UTF-8 encoder for the grade-chain digest (allocation-free per frame). */
const KEY_TEXT_ENCODER = new TextEncoder();

/**
 * One cross-frame PREVIEW-WINDOW source crop: the layer's source texels
 * covered by the window render target (+ kernel reach), copied once and
 * reused for as long as the source identity and the rect hold. Owned
 * exact-size texture (the pool does not preserve content across frames);
 * swept with the once-per-frame rhythm like the coverage arrays — the
 * release frame's empty touched set clears the namespace.
 */
interface FilterPreviewCropSource {
  key: string;
  width: number;
  height: number;
  texture: GPUTexture;
  view: GPUTextureView;
}

const filterPreviewCropSources = engineContentCache.namespace<FilterPreviewCropSource>(
  'filter-preview-crop-sources',
  { dispose: (entry) => entry.texture.destroy() },
);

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
 * Scale a texel rect DOWN by `factor` (the preview reduction) with OUTWARD
 * rounding — floor the origin, ceil the extent — so no content texel is
 * clipped by the integer rect maths (the same outward treatment the painted
 * mask bounds get in the Pass). A `factor` of 1 must round-trip integer rects
 * bit-exactly (floor(x)/ceil(w) are identities on integers).
 */
function scaleRectDown(
  rect: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
  factor: number,
): { x: number; y: number; w: number; h: number } {
  return {
    x: Math.floor(rect.x / factor),
    y: Math.floor(rect.y / factor),
    w: Math.max(1, Math.ceil(rect.w / factor)),
    h: Math.max(1, Math.ceil(rect.h / factor)),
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
  // The preview-window crop keys used THIS frame (the once-per-frame sweep
  // keeps exactly these).
  const cropSeen = new Set<string>();

  for (const layer of compiled.scene.layers) {
    const stages = layer.maskedFilters;
    if (!stages || stages.length === 0) continue;
    if (layer.source.kind === 'solid') continue; // no pixels to filter (see module header)
    const prepared = sources.get(layer.id);
    if (!prepared) continue; // asset not resident yet — the layer skips this frame anyway

    // ── ⓪ Live-stroke dirty rect (the injected volatile side channel) ──
    // A live mid-stroke filter-mask stage may carry a published transient
    // dirty rect (the union of the stamps painted since the previous render
    // consumed one). Consume it EXACTLY ONCE here — the consumption point of
    // the per-frame record — and hand it to the Pass, which composes only
    // that region when its version continuity check holds (otherwise it falls
    // back to the union path on its own). The record never entered the Scene:
    // it arrives through the BuildContext hint injected by the controller at
    // the frame boundary (read out of the tick's volatile there) — the graph
    // build never reaches back into the state layer. A frame without a live
    // stage (or without a published record) consumes nothing and behaves
    // exactly as before.
    const liveStage = stages.find((s) => s.mask !== undefined && isFilterMaskLiveKey(s.mask.assetId));
    const strokeDirtyRect = liveStage
      ? ctx.hints?.filterStrokeDirtyRect?.(layer.id, liveStage.instanceId)
      : undefined;

    const srcIsLinear = isSourceLinear(layer, prepared.sourceIsLinear);
    const upstreamPreviewScale = prepared.previewScale ?? 1;
    // Provisional base identity: the crop block below may replace the base
    // with the window-sized crop BEFORE the preview reduction consumes it —
    // the DS input on a window render must never be the uncropped source.
    let base = prepared.texture;
    let previewScale = upstreamPreviewScale;
    let baseIsLinear = upstreamPreviewScale > 1 || srcIsLinear;

    // ── Preview-window source crop ──────────────────────────────────────
    // When rendering to an auxiliary preview window, `scene.frame` IS that
    // window. Running the filter chain over the full resident source would
    // cost O(document) per tick instead of O(window) (causing severe stalls
    // on large images). Map the render target back into source texels through
    // the inverse node transform, expand by the chain's total kernel reach
    // (so window edges never cut spatial filter support), clamp to the
    // texture, and copy once into a cross-frame cache reused across ticks.
    // The chain then runs transient-only so crop-sized results never touch
    // the shared full-resolution cache slots.
    const windowRender = ctx.hints?.sidePreviewMode === 'filter-preview';
    let cropShift: { x: number; y: number } | undefined;
    let cropRect: TexelRect | undefined;
    let baseContentRect: TexelRect | undefined;
    let layerInvisibleInWindow = false;
    if (windowRender && upstreamPreviewScale <= 1 && layer.source.kind === 'raster') {
      const texW = prepared.texture.width;
      const texH = prepared.texture.height;
      const visible = prepared.contentRectInTexture ?? { x: 0, y: 0, w: texW, h: texH };
      const frameW = compiled.scene.frame.width;
      const frameH = compiled.scene.frame.height;
      // The crop path's own density/origin at scale 1 (upstreamPreviewScale
      // is 1 here by the guard): the render-target corners map into source
      // texels through the node transform and this origin — the same
      // quantities the placement hoist recomputes below at the final scale.
      const dpr = layer.dprScale && layer.dprScale > 0 ? layer.dprScale : 1;
      const contentOffsetC = prepared.contentWindow
        ? { x: Math.round(prepared.contentWindow.x), y: Math.round(prepared.contentWindow.y) }
        : { x: 0, y: 0 };
      const cropOffsetC = layer.crop
        ? { x: layer.crop.x * dpr, y: layer.crop.y * dpr }
        : { x: 0, y: 0 };
      const texOriginC = { x: contentOffsetC.x - cropOffsetC.x, y: contentOffsetC.y - cropOffsetC.y };
      const t = layer.transform;
      const det = t.a * t.d - t.b * t.c;
      if (Number.isFinite(frameW) && Number.isFinite(frameH) && Math.abs(det) > 1e-9) {
        const inv = new Matrix3x3(t.a, t.b, t.c, t.d, t.tx, t.ty).inverse();
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const [cx, cy] of [[0, 0], [frameW, 0], [frameW, frameH], [0, frameH]] as const) {
          // layer.transform maps node-local logical px directly to frame canvas
          // px ([0..frameW, 0..frameH]), matching CompositePass's translate(-W/2, -H/2).
          const local = inv.apply({ x: cx, y: cy });
          const px = local.x * dpr - texOriginC.x;
          const py = local.y * dpr - texOriginC.y;
          minX = Math.min(minX, px);
          minY = Math.min(minY, py);
          maxX = Math.max(maxX, px);
          maxY = Math.max(maxY, py);
        }
        // ∩ the visible extent, expand by the chain's maximum kernel reach
        // (blur σ / motion-blur projection — a window edge must never cut a
        // kernel's support), clamp to the texture.
        let x0 = Math.max(minX, visible.x);
        let y0 = Math.max(minY, visible.y);
        let x1 = Math.min(maxX, visible.x + visible.w);
        let y1 = Math.min(maxY, visible.y + visible.h);
        let reachX = 0;
        let reachY = 0;
        for (const st of stages) {
          if (!st.enabled) continue;
          const r = filterStageReachEdgesTexels(st);
          reachX += r.x;
          reachY += r.y;
        }
        x0 = Math.max(0, Math.min(texW, x0 - reachX));
        y0 = Math.max(0, Math.min(texH, y0 - reachY));
        x1 = Math.max(0, Math.min(texW, x1 + reachX));
        y1 = Math.max(0, Math.min(texH, y1 + reachY));
        const cropW = Math.floor(x1) - Math.floor(x0);
        const cropH = Math.floor(y1) - Math.floor(y0);
        if (cropW <= 0 || cropH <= 0) {
          // The layer never shows in the window: its chain has no visible
          // work — skip it entirely (the compositor still draws the layer;
          // the upstream declaration stays verbatim).
          layerInvisibleInWindow = true;
        } else {
          const rect: TexelRect = { x: Math.floor(x0), y: Math.floor(y0), w: cropW, h: cropH };
          // Cross-frame cache: one owned texture per (source identity, rect).
          // The identity axis is the raster EPOCH — pixel content, not stage
          // params (a dial drag must not re-crop).
          const assetId = layer.source.kind === 'raster' ? layer.source.assetId : '';
          const key = `${layer.id}|${assetId}:${epochOf(assetId)}|${texW}x${texH}|${rect.x},${rect.y},${rect.w},${rect.h}`;
          cropSeen.add(key);
          let entry = filterPreviewCropSources.get(ctx.device, key);
          if (!entry || entry.width !== rect.w || entry.height !== rect.h) {
            const raw = ctx.device.createTexture({
              size: [rect.w, rect.h, 1],
              format: workingFormat,
              // Written once by the box-copy compute (storage) and read by
              // the whole chain (texture binding).
              usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
              label: `Filter Preview Crop Source (${layer.id})`,
            });
            const wrapped = new LayerTexture({
              texture: raw,
              width: rect.w,
              height: rect.h,
              allocatedWidth: rect.w,
              allocatedHeight: rect.h,
              format: workingFormat,
            });
            // The sanctioned sub-rect copy (resident textures carry no COPY_SRC).
            // `copySubRect` enforces explicit source-domain handling and always
            // produces linear light, so `baseIsLinear` becomes `true` below.
            copySubRect(encoder, ctx, layer, {
              src: prepared.texture,
              dst: wrapped,
              srcIsLinear,
              label: 'Filter Preview Crop',
              srcOrigin: { x: rect.x, y: rect.y },
            });
            entry = { key, width: rect.w, height: rect.h, texture: raw, view: raw.createView() };
            filterPreviewCropSources.set(ctx.device, key, entry);
          }
          cropRect = rect;
          cropShift = { x: rect.x, y: rect.y };
          base = new LayerTexture({
            texture: entry.texture,
            width: rect.w,
            height: rect.h,
            allocatedWidth: rect.w,
            allocatedHeight: rect.h,
            format: workingFormat,
          });
          previewScale = 1;
          baseIsLinear = true;
          // The visible extent re-expresses in crop texels (clamped — the
          // reach expansion may extend past it on every side).
          const vx = Math.max(0, visible.x - rect.x);
          const vy = Math.max(0, visible.y - rect.y);
          const right = Math.min(visible.x + visible.w, rect.x + rect.w) - rect.x;
          const bottom = Math.min(visible.y + visible.h, rect.y + rect.h) - rect.y;
          baseContentRect = { x: vx, y: vy, w: Math.max(0, right - vx), h: Math.max(0, bottom - vy) };
        }
      }
    }
    if (layerInvisibleInWindow) continue;

    // ── ⓪·b Interactive filter-chain preview (the injected volatile drag flag) ──
    // While a global-recalc slider drags (the volatile drag flag — injected
    // through the BuildContext hint — names this layer in-drag), the chain's
    // input is REDUCED by a power-of-two factor (pure area policy) and every
    // downstream stage runs at the reduced extent. The reduction rides the
    // shared `downsampleForFilterPreview` helper (one implementation for this
    // spine and the raster feather lane): the box-filter DS decodes +
    // premultiplies per source texel BEFORE the reduction and un-premultiplies
    // on store, so the low-res base is a truthful straight-LINEAR source
    // texture every later stage (bake, Gaussian H, compose) consumes under its
    // normal contract. The reduced result is delivered straight downstream
    // (re-registered below with the preview density) — never upsampled, never
    // written to a 1:1 cache slot; the release frame's new stage params key
    // misses and re-runs 1:1.
    //
    // DOUBLE-REDUCTION GUARD: a layer whose raster feather lane already ran
    // the preview upstream arrives preview-reduced (`prepared.previewScale >
    // 1`) — its texture IS the preview density, so re-deriving a factor from
    // its reduced dims and dispatching another DS would square the reduction
    // (Edge Feather + Blur on the same layer would run at previewScale²). The
    // upstream stamp passes through verbatim; the base holds straight linear
    // light either way, so the linearity fold below is unchanged.
    // ── Phase 1 stage-targeted preview ──
    // When the drag flag names a filter STAGE of this layer (the FiltersDrawer
    // dial write carries `liveInstanceId`), the base stays FULL RESOLUTION:
    // the Pass reuses the upstream 1:1 cache slots (zero dispatches) and owns
    // the tail-start reduction itself — cross-frame cached per upstream key,
    // so the whole-source box-filter DS below would be exactly the per-tick
    // waste Phase 1 removes. The whole-chain previews keep the legacy
    // behavior verbatim: a grade/gradient drag (no stage in the payload) or
    // an upstream preview stamp (the raster feather lane already reduced the
    // source) reduces the base here and every stage reruns from it — an
    // upstream grade change invalidates every downstream slot anyway.
    const liveStageInstanceId =
      upstreamPreviewScale <= 1 && ctx.hints?.filterPreviewLayerId === layer.id
        ? ctx.hints.filterLiveInstanceId
        : undefined;
    // The crop render (the block above) bypasses the DS entirely: its base
    // IS the window-sized native slice — a further reduction would be a
    // no-op at best and a whole-source reduction at worst (the DS input on a
    // window render must never be the uncropped source).
    const preview = upstreamPreviewScale > 1
      ? { texture: prepared.texture, previewScale: upstreamPreviewScale, isLinear: srcIsLinear }
      : cropShift !== undefined
        ? { texture: base, previewScale: 1, isLinear: baseIsLinear }
        : liveStageInstanceId !== undefined
          ? { texture: base, previewScale: 1, isLinear: srcIsLinear }
          : downsampleForFilterPreview(encoder, ctx, layer, {
            src: base,
            srcIsLinear,
            slotName: 'filter-preview',
            previewLayerId: ctx.hints?.filterPreviewLayerId,
            texelBudget: ctx.hints?.filterPreviewTexelBudget,
          });
    base = preview.texture;
    // For a stage-targeted frame this stays 1 through the chain call (the
    // base was never reduced here); the Pass reports the scale it applied at
    // the tail start and the re-registration below picks it up.
    previewScale = preview.previewScale;
    // SRC_LINEAR: after the DS the base holds straight LINEAR light EITHER
    // WAY — decoded here for sRGB sources, passed through for already-linear
    // masters — so the bake and the Gaussian H must not decode a second time.
    baseIsLinear = preview.isLinear;

    // The base's texels per LOGICAL px — the placement density every consumer
    // below shares (bake coverage mapping, crop offset, coverage-bake bounds).
    // A vector transient's texels-per-logical derives from the texture itself
    // (its extent IS the content — the same derivation prepareEffectSources
    // uses); a raster's is the asset dpr. The preview factor divides the
    // raster density directly, and a preview-reduced vector transient
    // reproduces the reduced density through its own width automatically.
    // When an upstream stage (e.g. vector EdgeFeatherPass) already expanded
    // `prepared.texture` into a `'content-local'` window, `base.width` spans
    // `prepared.contentWindow.w` logical px rather than `layer.width`. Using
    // `layer.width` here would inflate `texelsPerLogical` by `(W + 2R)/W` and
    // squeeze the downstream blur window back toward the top-left corner.
    const logicalW = Math.max(
      1,
      prepared.contentWindow?.basis === 'content-local'
        ? prepared.contentWindow.w
        : (layer.width ?? prepared.texture.width),
    );
    const rasterDensity = (layer.dprScale && layer.dprScale > 0 ? layer.dprScale : 1) / previewScale;
    const texelsPerLogical = prepared.vectorTransient ? base.width / logicalW : rasterDensity;

    // The base texel (0,0) in the layer-local PHYSICAL frame — the origin
    // every layer-local quantity re-bases through (hoisted above the bake so
    // the preview-window crop below can map the render target into source
    // texels; the placement block below consumes the same values).
    const contentOffset = prepared.contentWindow
      ? {
        x: Math.round(prepared.contentWindow.x / previewScale),
        y: Math.round(prepared.contentWindow.y / previewScale),
      }
      : { x: 0, y: 0 };
    const cropOffset = layer.crop
      ? { x: layer.crop.x * texelsPerLogical, y: layer.crop.y * texelsPerLogical }
      : { x: 0, y: 0 };
    const texOriginFull = { x: contentOffset.x - cropOffset.x, y: contentOffset.y - cropOffset.y };

    // ── ① Adjustment bake (grade BEFORE the filter) ────────────────────
    // Identical gate to prepareEffectSources: only a layer whose grade is
    // still UN-baked (the composite would apply it inline after the filter —
    // the wrong order) bakes here. The bake consumes the layer's grade
    // coverage array like prepareRasterSources' bake does. In preview frames
    // the bake runs at the REDUCED extent too (its cost is per-texel).
    let suppressAdjust = prepared.suppressAdjust;
    let sourceIsWorkingGamut = prepared.sourceIsWorkingGamut;
    let sourceIntentApplied = prepared.sourceIntentApplied;
    let baked = false;
    if (!prepared.suppressAdjust && layer.adjustStages && layer.adjustStages.length > 0) {
      // baseIsLinear already folds in the layer trc via isSourceLinear above
      // (and the preview DS output is linear by construction), so it IS the
      // effective input linearity for the bake.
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
      // fragment re-bases the rect through the base's own texels-per-logical
      // density (`texelsPerLogical` below — the asset dpr at 1:1, the preview
      // density during a drag; a vector transient's own density).
      const coverage = adjustCoverageSources.get(layer.id);
      let adjRect: { cropX: number; cropY: number; contentW: number; contentH: number } | undefined;
      if (coverage && layer.crop) {
        adjRect = {
          // Under the preview-window crop the base texel (0,0) sits at
          // `cropShift` in the full source: the shader's asset-uv mapping
          // (am_uv = (uv · assetSize − crop) / content) reads the CROP's uv
          // space, so the declared crop origin compensates by the shift
          // (am stays content-anchored — texels beyond the declared crop, the
          // reach expansion, map outside the content exactly as the full-base
          // path's beyond-crop texels always have).
          cropX: layer.crop.x * texelsPerLogical - (cropShift?.x ?? 0),
          cropY: layer.crop.y * texelsPerLogical - (cropShift?.y ?? 0),
          contentW: (layer.width ?? base.width) * texelsPerLogical,
          contentH: (layer.height ?? base.height) * texelsPerLogical,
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
    // The base's texel grid is the FULL grid divided by the preview factor, so
    // every placement quantity scales with it: the content-window origin
    // (texture texels → preview texels), the crop offset, and the
    // texels-per-logical density. (contentOffset/cropOffset/texOrigin are
    // hoisted above the bake — the preview-window crop maps through them.)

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

    // Scale resolution-dependent filter parameters (`scale: 'float' | 'round'`
    // in FILTER_DEFS: blur.sigma, mosaic.blockSize, motionBlur.distance) to
    // match the reduced preview grid. `filmGrain.size` is frame-relative and
    // scales automatically via `filmGrainCellPx` against the reduced texture.
    const chainStages = previewScale > 1
      ? stages.map((stage) => ({
        ...stage,
        params: scaleFilterParams(
          stage.category as FilterCategory,
          stage.params as LayerFilterParams,
          1 / previewScale,
        ) as unknown as typeof stage.params,
      }))
      : stages;

    const chainParams: MaskedFilterChainParams = {
      layerId: layer.id,
      stages: chainStages,
      base,
      baseIsLinear,
      // The visible-content rect in the CURRENT base's texels — full-res,
      // preview-reduced, or crop-shifted terms depending on the frame.
      contentRectInBase: baseContentRect ?? (prepared.contentRectInTexture
        ? scaleRectDown(prepared.contentRectInTexture, previewScale)
        : undefined),
      texOriginX: texOriginFull.x + (cropShift?.x ?? 0),
      texOriginY: texOriginFull.y + (cropShift?.y ?? 0),
      texelsPerLogical,
      // The upstream key stays keyed on the FULL-resolution prepared source:
      // the resident slots the release frame re-runs into live in full-res
      // terms, and preview frames never consult the cache anyway.
      upstreamSourceKey: upstreamSourceKey(layer, prepared, epochOf),
      assets: ctx.assets,
      getAssetEpoch: ctx.getAssetEpoch,
      touchedSlots,
      coverageMask,
      strokeDirtyRect,
      // Whole-chain preview (reduced base) OR the stage-targeted tail (1:1
      // base, the Pass owns the reduction): both set the flag; the Pass
      // distinguishes them by `liveStageInstanceId`.
      preview: previewScale > 1 || liveStageInstanceId !== undefined,
      // The preview window's crop render NEVER writes the cross-frame slots
      // (they are sized to the main canvas's full-res terms) — the whole
      // chain runs on frame transients.
      ...(cropShift ? { previewTransientOnly: true } : {}),
      ...(liveStageInstanceId !== undefined
        ? {
          liveStageInstanceId,
          previewTexelBudget: ctx.hints?.filterPreviewTexelBudget,
        }
        : {}),
      // For a 1:1 cropped preview window, resolve frame-relative film grain
      // against the full layer's base texel dimensions rather than the crop
      // extent so grain size matches the main-canvas render.
      ...(cropShift && layer.width !== undefined && layer.height !== undefined
        ? {
          grainReferenceDims: {
            w: Math.max(1, Math.ceil(layer.width * (layer.dprScale && layer.dprScale > 0 ? layer.dprScale : 1))),
            h: Math.max(1, Math.ceil(layer.height * (layer.dprScale && layer.dprScale > 0 ? layer.dprScale : 1))),
          },
        }
        : {}),
      // The builder-side iron gate for the maskless blur's beyondSource
      // expansion: a full-frame VECTOR source only — a cropped raster
      // fragment shares a larger source asset whose cut-away pixels must
      // never leak into a blur halo (transparent-zero OOB guards the base
      // TEXTURE bounds, not the crop).
      allowBeyondSource: layer.source.kind === 'vector' && !!layer.crop,
    };
    const result = maskedFilterPass.run(encoder, ctx, chainParams);
    // A stage-targeted frame follows the PASS's reduction: the tail may have
    // started (the Pass reduced the 1:1 upstream and reports its scale — the
    // re-registration below stamps it), or every stage may have served its
    // resident slot (scale 1 → a plain 1:1 re-registration). Whole-chain
    // frames keep the builder's own scale (the Pass reports 1 — it applied
    // none; the reduction rode the DS above).
    if (liveStageInstanceId !== undefined) previewScale = result.previewScale ?? 1;

    // ── ③ Re-register the SAME sources entry ───────────────────────────
    // WITHOUT an expansion (`result.window` absent) the declaration is
    // INHERITED: the chain output is full-base-extent (texel (0,0) aligned
    // with the input), so the upstream contentWindow / expandQuadToWindow
    // mapping stays exact. WITH the gated vector beyondSource expansion the
    // output extends past the base's edges, so the window declaration is
    // COMPOSED instead: the expansion converts to logical px through THIS
    // frame's texels-per-logical (preview-aware — the LOGICAL window stays
    // stable across a drag, while the texture dims are the reduced ones) and
    // re-anchors the crop/feather window; `expandQuadToWindow` then makes the
    // compositor draw the quad over the whole window so the blur halo outside
    // the content edges is visible. `maskFree` stays FALSE in both cases —
    // bmask/vmask are applied ONCE, downstream (module header).
    if (!baked && result.texture === base) {
      // Nothing materialized (unresolved masks everywhere): keep the upstream
      // declaration verbatim.
      continue;
    }
    if (result.window) {
      // Logical-unit conversion: `result.window` is in the chain base's
      // texels; dividing by this frame's texels-per-logical recovers logical
      // px. At 1:1 vector density this is a plain 1:1 shift; during a preview
      // drag (texelsPerLogical = 1/previewScale) multiplying through keeps
      // the LOGICAL window identical to the 1:1 frame — without this the
      // window would visibly shrink to 1/previewScale during the drag and
      // pop back on release, because the compositor's 'content-local' branch
      // reads the window as logical px at density 1.
      const logicalDx = result.window.x / texelsPerLogical;
      const logicalDy = result.window.y / texelsPerLogical;
      const logicalW = result.window.w / texelsPerLogical;
      const logicalH = result.window.h / texelsPerLogical;
      // Anchor window in logical px: the vector feather lane already stamps a
      // 'content-local' window (use it verbatim); the common blur-only vector
      // case has none — the assembler's crop completion guarantees
      // `layer.crop` whenever the chain could expand, and the crop IS the
      // full-extent content window in logical px.
      const baseWin =
        prepared.contentWindow && prepared.contentWindow.basis === 'content-local'
          ? prepared.contentWindow
          : layer.crop
            ? { x: layer.crop.x, y: layer.crop.y, w: layer.crop.w, h: layer.crop.h }
            : { x: 0, y: 0, w: layer.width ?? result.texture.width, h: layer.height ?? result.texture.height };
      sources.set(layer.id, {
        texture: result.texture,
        suppressAdjust,
        vectorTransient: prepared.vectorTransient,
        sourceIsLinear: result.outputIsLinear,
        sourceIsWorkingGamut,
        sourceIntentApplied,
        // The whole output texture is content (the expanded window's origin
        // is texel (0,0)).
        contentRectInTexture: { x: 0, y: 0, w: result.texture.width, h: result.texture.height },
        contentWindow: {
          x: baseWin.x + logicalDx,
          y: baseWin.y + logicalDy,
          w: logicalW,
          h: logicalH,
          basis: 'content-local' as const,
        },
        expandQuadToWindow: true,
        maskFree: false,
        ...(previewScale > 1 ? { previewScale } : {}),
      });
      continue;
    }
    // PREVIEW frames deliver the reduced result straight downstream: the
    // content rects re-express in the reduced texels and `previewScale` tells
    // the compositor the density is texture-derived (never upsampled back).
    sources.set(layer.id, {
      texture: result.texture,
      suppressAdjust,
      vectorTransient: prepared.vectorTransient,
      sourceIsLinear: result.outputIsLinear,
      sourceIsWorkingGamut,
      sourceIntentApplied,
      // The crop render's output texture IS the crop: the visible rect
      // re-expresses in crop texels and the content window re-anchors at the
      // crop origin ('asset' basis, source texels) — resolveLayerGeometry
      // re-expresses the draw uv through exactly this pair, so the compositor
      // samples the crop where the layer's document placement says.
      contentRectInTexture: cropShift
        ? baseContentRect
        : prepared.contentRectInTexture && previewScale > 1
          ? scaleRectDown(prepared.contentRectInTexture, previewScale)
          : prepared.contentRectInTexture,
      contentWindow: cropShift && cropRect
        ? { x: cropRect.x, y: cropRect.y, w: cropRect.w, h: cropRect.h, basis: 'asset' as const }
        : prepared.contentWindow && previewScale > 1
          ? (prepared.contentWindow.basis === 'asset'
            // Asset-basis windows are texture texels — re-express in the
            // reduced texels. (A 'content-local' window would already be
            // logical px and would pass through unscaled; no upstream of this
            // builder produces one today.)
            ? { ...scaleRectDown(prepared.contentWindow, previewScale), basis: prepared.contentWindow.basis }
            : prepared.contentWindow)
          : prepared.contentWindow,
      expandQuadToWindow: cropShift && cropRect ? true : prepared.expandQuadToWindow,
      maskFree: false,
      ...(previewScale > 1 ? { previewScale } : {}),
    });
  }

  // One sweep per FRAME (never per layer — a per-layer sweep would evict the
  // other layers' fresh slots this very frame).
  maskedFilterPass.sweep(touchedSlots);
  // The preview-window crop cache sweeps on the same rhythm: entries the
  // frame did not use die (a release frame's empty set clears the namespace).
  filterPreviewCropSources.sweep(cropSeen);
}
