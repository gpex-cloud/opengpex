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
 * prepareRasterSources.ts — THE raster/solid content spine: per-layer
 * draw-source resolution for every pixel-carrying layer, and the host of the
 * feather lane. Every pixel-carrying layer (raster / solid) passes through this chain, and the
 * map it returns is the COMPLETE "what texture does this layer draw from"
 * authority for the frame (vector sources merge their own transients into the
 * same map from `prepareVectorSources`). The chain metaphor: material passes
 * through; a layer declaring EDGE FEATHERS gets baked (AdjustPrePass, only
 * when a grade needs it) and feathered (EdgeFeatherPass), a layer without
 * them passes through untouched (resident asset / the solid white binding
 * formality) — no separate fallback pass exists. Maskless adjustment BLUR
 * deliberately does NOT bake here: those stages ride `maskedFilters` and the
 * masked spine (prepareMaskedFilterSources) owns their execution downstream.
 *
 * ⚠️ WHY A PRE-PASS AND NOT INLINE: the feather records COMPUTE passes, and WebGPU
 * forbids beginning a compute pass while a render pass is still open. `RenderGraph`'s
 * composite branches hold one long-lived render pass across their whole layer loop, so
 * all filter-family work must be recorded first. This also means the feathered textures
 * are ready for BOTH the pure-separable and the ping-pong branch with one code path.
 *
 * @module core/gpu/graph/build/prepareRasterSources
 */

import type { LayerNode } from '../../scene/Scene';
import type { CompiledScene } from '../SceneCompiler';
import { snapToPowerOfTwo } from '@opengpex/editor/core/engine/gpu/resources/TexturePool';
import { LayerTexture } from '@opengpex/editor/core/engine/gpu/resources/LayerTexture';
import { GPUTextureUsage } from '@opengpex/editor/core/engine/gpu/constants';
import { AdjustPrePass } from '../composite/AdjustPrePass';
import { EdgeFeatherPass, resolveFeatherWindow } from '../composite/EdgeFeatherPass';
import { downsampleForFilterPreview } from '../support/filterDispatch';
import { isSourceLinear } from '../support/sourceDomain';
import type { AdjustCoverageBinding } from '../support/adjustBindGroup';
import type { BuildContext, PreparedSource } from './types';

const CLEAR_COLOR: GPUColor = { r: 0, g: 0, b: 0, a: 0 };

/**
 * Resolve the texture a layer should be COMPOSITED from, running the
 * edge-feather lane when the layer declares feathers.
 *
 * ORDER CONTRACT (`Scene.LayerNode`: adjustments apply BEFORE the
 * neighbourhood arms):
 *   • no `edgeFeathers` → return the resident asset unchanged; the masked
 *     spine applies any adjustment blur stages, and the compositing shader
 *     applies the grade INLINE (bit-exact, zero cost).
 *   • has `edgeFeathers` → ① bake adjustments into a transient (AdjustPrePass,
 *     only when a grade exists), so the grade lands BEFORE the convolution,
 *     ② run EdgeFeatherPass on that, ③ tell the caller to SUPPRESS the inline
 *     adjustment (`suppressAdjust`) so the grade is not applied a second time.
 *   • A pure-blur layer (masked blur stages, no feathers) passes through: the
 *     masked spine's own bake gate handles its grade ordering.
 *
 * Every transient goes into `ctx.scratch` and is released by the caller after submit
 * (transient lifetime — see filterDispatch's module header).
 */
function resolveLayerSourceTexture(
  encoder: GPUCommandEncoder,
  ctx: BuildContext,
  layer: LayerNode,
  asset: LayerTexture,
  adjustCoverageSources: Map<string, AdjustCoverageBinding>,
  /**
   * DECLARATIVE SOLID colour (working-LINEAR straight alpha) — present only
   * for `{kind:'solid'}` layers, which carry NO resident asset: the bound
   * texture is the shared 1×1 white formality and the AdjustPrePass bake
   * writes the uniform colour instead, producing the straight working-LINEAR
   * constant the following feather consumes (same 1×1 shape the retired
   * solid-bytes path fed the convolution).
   */
  solidColor?: readonly [number, number, number, number],
): PreparedSource {
  const { workingFormat, scratch } = ctx;
  // Feather lane gate: only a layer that declares feathers takes the baked
  // path. Blur-only layers pass through to the masked spine untouched.
  const radii = layer.edgeFeathers;
  if (!radii || radii.length === 0) {
    // No pipeline-produced transient: the domain is whatever the ASSET declares.
    // (A solid layer never reaches the inline path with a colour-bearing asset —
    // the compositor reads the uniform; the texture arg is the white formality.)
    // The content rect follows the fragment model, which THIS stage owns as the
    // single source of truth: a logical fragment shares the source asset and its
    // visible content is the crop sub-rect (`crop · dpr` in asset texels —
    // `clipToLogicalLayer` keeps `visibleShape.rect` in the source frame), while
    // every layer owning its own asset (full rasters, physical trimmed products)
    // is content-aligned with the full texture. The effect prepass consumes this
    // declared rect verbatim and never re-derives crop semantics itself.
    const dpr = layer.dprScale && layer.dprScale > 0 ? layer.dprScale : 1;
    const contentRectInTexture = solidColor
      ? undefined
      : layer.crop
        ? { x: layer.crop.x * dpr, y: layer.crop.y * dpr, w: layer.crop.w * dpr, h: layer.crop.h * dpr }
        : { x: 0, y: 0, w: asset.width, h: asset.height };
    return { texture: asset, suppressAdjust: false, sourceIsLinear: false, sourceIsWorkingGamut: false, sourceIntentApplied: false, contentRectInTexture };
  }

  const { device, pipelineCache, bufferRing, texturePool } = ctx;
  // Does the ORIGINAL asset already hold linear light? Threaded into the
  // bake/filter so neither decodes twice. A solid declaration is ALWAYS linear.
  const assetIsLinear = solidColor !== undefined || isSourceLinear(layer);

  // ⓪ Interactive filter-chain preview (the injected volatile drag flag):
  // while the Edge Feather slider drags on THIS layer, the whole lane (bake +
  // convolution) runs at the reduced preview density so a multi-megapixel
  // drag stays inside the frame budget. The shared helper (one implementation
  // for the masked spine and this lane) box-filters the source down,
  // premultiplying before the average and un-premultiplying on store, and
  // honors SRC_LINEAR: a high-depth LINEAR master (HEIC etc.) must NOT be
  // decoded a second time by the box filter or the preview frame renders
  // dramatically darker. The output is a truthful straight-LINEAR texture in
  // the source gamut every later stage consumes under its normal contract.
  // A layer outside the budget (or outside the drag) passes through at 1:1.
  const preview = downsampleForFilterPreview(encoder, ctx, layer, {
    src: asset,
    srcIsLinear: assetIsLinear,
    slotName: 'feather-preview',
    previewLayerId: ctx.hints?.filterPreviewLayerId,
  });
  const previewScale = preview.previewScale;

  // ① Bake adjustments first (skipped when the layer has none — then the bake
  // would be a pure copy, so we hand the source straight to the filter).
  let filterInput = preview.texture;
  // The bake ALWAYS outputs linear light (it decodes on sample), so once it
  // runs the filter must not decode again. Without a bake the filter faces
  // the (possibly preview-reduced) source and inherits ITS domain — after a
  // preview DS the input holds straight linear light either way (decoded for
  // sRGB sources, passed through for already-linear masters), so the flag is
  // the POST-downsample value and no later stage decodes twice.
  let filterInputIsLinear = preview.isLinear;
  // ONLY the AdjustPre bake performs the source→working gamut
  // alignment (it is the first sample of the raw asset). Without a bake, the feather
  // input is still in the SOURCE gamut — the composite/blend does the conversion —
  // so this stays false. (A per-pixel linear matrix commutes with the convolution,
  // so deferring it past the feather to the compositor is mathematically exact.)
  let filterInputIsWorkingGamut = false;
  // ONLY the AdjustPre bake applies the render-intent tone-map (it
  // is the raw asset's first sample). Without a bake the intent is still un-applied,
  // so the composite/blend must apply it — mirrors filterInputIsWorkingGamut. (The
  // tone-map is non-linear so it does NOT commute with the convolution; running it
  // in the bake, before the feather, matches how adjustments are baked pre-filter.)
  let filterInputIntentApplied = false;
  if (layer.adjustStages && layer.adjustStages.length > 0) {
    const rawBake = texturePool.acquire({
      width: filterInput.width,
      height: filterInput.height,
      format: workingFormat,
      // A render target that the compute pass then SAMPLES.
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      label: `AdjustPre Bake (${layer.id})`,
    });
    scratch.push(rawBake);
    const bake = new LayerTexture({
      texture: rawBake,
      width: filterInput.width,
      height: filterInput.height,
      allocatedWidth: snapToPowerOfTwo(filterInput.width),
      allocatedHeight: snapToPowerOfTwo(filterInput.height),
      format: workingFormat,
    });

    const bakePass = encoder.beginRenderPass({
      label: `Adjust Pre Pass (${layer.id})`,
      colorAttachments: [
        {
          view: bake.texture.createView(),
          clearValue: CLEAR_COLOR,
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    });
    // Viewport is the CONTENT rect: the pooled texture may be larger, and the
    // filter only ever reads [0,width)×[0,height).
    bakePass.setViewport(0, 0, filterInput.width, filterInput.height, 0, 1);
    // Coverage mapping: the coverage array is baked over the layer's CONTENT
    // rect (logical px), this pass samples the source texture (physical px —
    // preview-density texels while a drag preview is active), so scale the
    // content rect through the EFFECTIVE density (dprScale divided by the
    // preview factor — the same texels-per-logical the masked spine applies).
    // A cropped fragment shares its source asset, so without this the
    // coverage would misalign by the crop origin. Undefined crop → no
    // override (identity mapping in the shader).
    const coverage = adjustCoverageSources.get(layer.id);
    let adjRect: { cropX: number; cropY: number; contentW: number; contentH: number } | undefined;
    if (coverage && layer.crop) {
      const dpr = (layer.dprScale ?? 1) / previewScale;
      adjRect = {
        cropX: layer.crop.x * dpr,
        cropY: layer.crop.y * dpr,
        contentW: (layer.width ?? filterInput.width) * dpr,
        contentH: (layer.height ?? filterInput.height) * dpr,
      };
    }
    AdjustPrePass.draw(bakePass, {
      device,
      pipelineCache,
      bufferRing,
      targetFormat: workingFormat,
      resolveLutView: ctx.resolveLutView,
      resolveLut3dView: ctx.resolveLut3dView,
    }, { layer, source: filterInput, sourceIsLinear: filterInputIsLinear, adjustCoverage: coverage, adjRect, solidColor });
    bakePass.end();

    filterInput = bake;
    // The bake wrote linear light into an rgba16float target.
    filterInputIsLinear = true;
    // The bake also aligned the source gamut to the working space.
    filterInputIsWorkingGamut = true;
    // …and applied the render-intent tone-map.
    filterInputIntentApplied = true;
  }

  // ② Feather + describe the output domain. Window the feather to
  // crop ∪ kernel reach (unclamped — the feather ring may extend past a
  // cropped fragment's baked bbox) so a fragment never pays for its shared
  // source asset's full extent.
  //
  // PREVIEW GRID: while a drag preview is active the window and the radii
  // re-express on the reduced grid — the kernel reach derives from the layer's
  // effective density (dprScale divided by the preview factor) and each σ
  // scales down by the same factor, so the window is stated in
  // `filterInput`'s own preview texels (the grid EdgeFeatherPass's transients
  // live on) and the perceived softness relative to the layer's logical size
  // matches the 1:1 frame. At previewScale 1 the derivation is byte-identical
  // to the historical full-res call.
  //
  // GEOMETRY CANCELLATION: the compositor's `resolveLayerDprScale` divides
  // `layer.dprScale` by the stamped `previewScale`, and 'asset'-basis
  // `contentWindow` rects convert through that same effective density — so a
  // preview-texel window and preview-grid radii land the drawn quad at the
  // layer's true logical size: the reduced raster is simply drawn at the same
  // document rect (softness identical modulo sub-preview-texel rounding, and
  // the release frame re-runs 1:1).
  const previewDpr = (layer.dprScale && layer.dprScale > 0 ? layer.dprScale : 1) / previewScale;
  const effectiveRadii = previewScale > 1 ? radii.map((r) => r / previewScale) : radii;
  const window = resolveFeatherWindow({ ...layer, dprScale: previewDpr }, effectiveRadii, filterInput.width, filterInput.height) ?? undefined;
  const feathered = EdgeFeatherPass.run(
    encoder,
    ctx,
    {
      // The ORIGINAL node — the Pass only reads `layer.id`; the preview
      // density lived in the window/radii derivation above.
      layer,
      source: filterInput,
      sourceIsLinear: filterInputIsLinear,
      radii: effectiveRadii,
      ...(window ? { window } : {}),
    },
  );
  // The grade is already in the pixels when the bake ran — do not let the
  // composite re-apply it. Without a bake there is no grade to suppress, but
  // the compositor's inline path is a no-op either way, so mirror the bake
  // gate exactly.
  return {
    texture: feathered,
    suppressAdjust: layer.adjustStages !== undefined && layer.adjustStages.length > 0,
    // The raster/solid arm never produces a vector transient.
    vectorTransient: false,
    // The feather's rounds chain on linear output — the result holds LINEAR light.
    sourceIsLinear: true,
    // ⚠️ NOT unconditionally true: gamut alignment only happened if a bake ran.
    sourceIsWorkingGamut: filterInputIsWorkingGamut,
    // ⚠️ Same discipline: intent was applied only if a bake ran.
    sourceIntentApplied: filterInputIntentApplied,
    // The output holds ONLY the window's content — the compositor's UV map
    // must re-express layer.crop relative to it (see resolveLayerGeometry).
    // Window coordinates are the OUTPUT texture's own texels (the window
    // origin landed at texel (0,0)), i.e. asset basis — preview-texel basis
    // on a drag frame, which the compositor converts through the effective
    // density (dprScale / previewScale), cancelling the reduction exactly.
    contentWindow: window
      ? { x: window.x, y: window.y, w: window.w, h: window.h, basis: 'asset' as const }
      : undefined,
    // The whole output texture is content (the window origin is texel (0,0)),
    // so the effect prepass rings the full texture.
    contentRectInTexture: { x: 0, y: 0, w: feathered.width, h: feathered.height },
    // A beyondSource window (the unclamped feather ring) is REAL visible
    // content — the drawn quad must cover the whole window, not just the
    // crop, or the feathered ring lands on no screen pixels.
    expandQuadToWindow: window?.beyondSource === true,
    // Preview frames stamp the density so the compositor derives the
    // texels-per-logical FROM THE TEXTURE (dividing dprScale by this factor)
    // and converts the preview-texel contentWindow back to logical px —
    // absent ⇒ the historical 1:1 density.
    ...(previewScale > 1 ? { previewScale } : {}),
  };
}

export function prepareRasterSources(
  encoder: GPUCommandEncoder,
  compiled: CompiledScene,
  ctx: BuildContext,
  adjustCoverageSources: Map<string, AdjustCoverageBinding> = new Map(),
): Map<string, PreparedSource> {
  const out = new Map<string, PreparedSource>();
  for (const layer of compiled.scene.layers) {
    // The chain serves the two pixel-handle arms; vector sources materialize
    // in their own prepass (prepareVectorSources) and merge into the same map.
    const solidColor = layer.source.kind === 'solid' ? layer.source.color : undefined;
    if (layer.source.kind !== 'raster' && !solidColor) continue;
    const asset = solidColor
      ? ctx.pipelineCache.getSolidPixelTexture()
      : layer.source.kind === 'raster'
        ? ctx.assets.get(layer.source.assetId)
        : undefined;
    if (!asset) continue; // raster asset not resident yet — layer skips this frame
    const prepared = resolveLayerSourceTexture(encoder, ctx, layer, asset, adjustCoverageSources, solidColor);
    // An UNFILTERED solid passes through the chain untouched — its colour
    // rides the uniform tail vec4, so the compositor must take the uniform
    // path (the texture is just the binding formality). Stamped here, at the
    // point where "materialized vs uniform" is decided, instead of being
    // re-derived at every draw site.
    if (solidColor && !prepared.suppressAdjust) {
      prepared.solidUniform = true;
    }
    out.set(layer.id, prepared);
  }
  return out;
}
