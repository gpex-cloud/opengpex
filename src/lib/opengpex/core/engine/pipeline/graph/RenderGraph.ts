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
 * RenderGraph.ts — Executes the compiled scene DAG.
 *
 * COMPOSE-ONCE, VIEW-MANY:
 * The graph has two INDEPENDENTLY-CALLABLE halves so the engine can cache the
 * composite and replay only the cheap view pass on pan/zoom:
 *   • `composite(compiled, target, ctx)` — composite all layers into the given
 *     document-space texture (camera-INDEPENDENT). One submit.
 *   • `present(compositeTex, ctx)` — map that texture onto the swapchain applying
 *     the camera (`scene.view.transform`). One submit. Pan/zoom only runs this.
 *   • `execute(compiled, ctx)` — convenience orchestrator (acquire target →
 *     composite → present → release) for callers that do NOT cache (tests /
 *     export). The engine's render path calls the two halves directly.
 *
 * @module core/gpu/graph/RenderGraph
 */

import type { PipelineCache } from '@opengpex/editor/core/engine/gpu/resources/PipelineCache';
import type { BufferRing } from '@opengpex/editor/core/engine/gpu/resources/BufferRing';
import type { TexturePool } from '@opengpex/editor/core/engine/gpu/resources/TexturePool';
import type { GpuTimer } from '@opengpex/editor/core/engine/gpu/resources/GpuTimer';
import { snapToPowerOfTwo } from '@opengpex/editor/core/engine/gpu/resources/TexturePool';
import { isOversizedTransient } from '@opengpex/editor/core/engine/gpu/resources/oversizedTransient';
import { LayerTexture } from '@opengpex/editor/core/engine/gpu/resources/LayerTexture';
import { GPUTextureUsage } from '@opengpex/editor/core/engine/gpu/constants';
import type { ResidentTransientDesc } from '@opengpex/editor/core/engine/gpu/resources/ResidentTransientCache';
import type { Scene, LayerNode } from '../scene/Scene';
import type { CompiledScene } from './SceneCompiler';
import { CompositePass, type CompositePassContext } from './composite/CompositePass';
import { BlendPass, type BlendPassContext } from './composite/BlendPass';
import { MaskTintPass, hasAnyTintDesc } from './composite/MaskTintPass';
import { ViewPass, type ViewPassContext, composeViewMatrix } from './present/ViewPass';
import type { PresentGainMap } from '../runtime/gainPresenter';
import { vectorExportScale } from './support/vectorTransient';
import { densityCompositeDims } from '../runtime/densityComposite';
import { effectiveScale } from './support/layerGeometry';
import { prepareRasterSources } from './build/prepareRasterSources';
import { prepareVectorSources } from './build/prepareVectorSources';
import { prepareEffectSources } from './build/prepareEffectSources';
import { prepareVmaskSources, type VmaskBake } from './build/prepareVmaskSources';
import { prepareAdjustCoverage } from './build/prepareAdjustCoverage';
import {
  prepareMaskedFilterCoverage,
  type MaskedFilterCoverageBinding,
} from './build/prepareMaskedFilterCoverage';
import type { AdjustCoverageBinding } from './support/adjustBindGroup';
import { prepareBmaskCombineSources } from './build/prepareBmaskCombine';
import { prepareMaskedFilterSources } from './build/prepareMaskedFilterSources';
import {
  prepareClipBaseCoverage,
  type ClipBaseCoverage,
} from './build/prepareClipBaseCoverage';
import type { BuildContext, PreparedSource } from './build/types';
import type { RenderHints } from '../IEngine';
import { resolveDrawSourceParams, resolveLayerDrawGeometry } from './build/support/resolveDrawSource';
import {
  computeClipBaseSampling,
  resolveClipBaseLayer,
  type ClipBaseSampling,
  type DocToFrameMapping,
} from './support/clipMasking';

/**
 * Per-draw clip-base resolution result (Photoshop-style clipping mask).
 *  • `skip` — the clipped node has NO drawable base (no base at all, or the
 *    base has no resident source this frame): a clip member without its base
 *    draws nothing (Photoshop semantics), so the caller must not draw it.
 *  • `unclipped` — the node does not clip (the common case): draw as usual.
 *  • `clipped` — draw with the sampling params bound; the shader multiplies
 *    the foreground alpha by the base's coverage.
 */
type ClipDrawResolution =
  | { readonly action: 'skip' }
  | { readonly action: 'unclipped' }
  | {
    readonly action: 'clipped';
    readonly clipBase: ClipBaseSampling;
    readonly clipBaseTexture: LayerTexture;
  };

/**
 * Resolve ONE node's clip base into per-draw sampling params. The base's
 * geometry comes from the SAME `resolveLayerDrawGeometry` call the base's own
 * draw makes, and the doc→frame mapping from the SAME viewport fields the
 * draw passes fold into their foreground inverse — the gate and the base's
 * own rasterization cannot disagree about where "frame pixel" is.
 *
 * COVERAGE TAKEOVER: when the frame build baked a base-coverage texture for
 * the resolved base (the base carried masks the compositor cannot bake into
 * its own pixels — bitmap mask, polygon vmask, parsed analytic vmask), the
 * gate samples the BAKED texture instead of the raw one: the baked alpha IS
 * the base's actual masked coverage, and the UV rect comes from the coverage
 * record (the coverage texture's own POT-bucket-scaled rect, resolved through
 * the SAME geometry inputs the base's draw uses — never a hardcoded
 * [0,0,1,1]). Without a record the historical raw-texture path runs
 * unchanged.
 */
export function resolveClipDraw(
  scene: Scene,
  node: LayerNode,
  sources: ReadonlyMap<string, PreparedSource>,
  bmaskSources: ReadonlyMap<string, LayerTexture>,
  vmaskSources: ReadonlyMap<string, VmaskBake>,
  adjustCoverageSources: ReadonlyMap<string, AdjustCoverageBinding>,
  clipCoverageSources: ReadonlyMap<string, ClipBaseCoverage>,
  docToFrame: DocToFrameMapping,
): ClipDrawResolution {
  if (!node.clipMasked) return { action: 'unclipped' };
  const base = resolveClipBaseLayer(scene.layers, node);
  if (!base) return { action: 'skip' };
  const baseDraw = resolveDrawSourceParams(
    sources.get(base.id),
    base,
    { bmaskSources, vmaskSources },
    adjustCoverageSources.get(base.id),
  );
  if (!baseDraw) return { action: 'skip' };
  const coverage = clipCoverageSources.get(base.id);
  if (coverage) {
    // The coverage texture replaces the base's raw texture; the frame→base
    // affine resolves against the coverage geometry (identical content rect
    // to the base's own draw — only the allocation bucket differs), and the
    // record's UV rect is the authority for sampling the baked alpha.
    const baseGeometry = resolveLayerDrawGeometry(base, coverage.texture, coverage.geometryInputs);
    const sampling = computeClipBaseSampling(baseGeometry, base.transform, docToFrame);
    return {
      action: 'clipped',
      clipBase: { frameToLocal: sampling.frameToLocal, uvRect: coverage.uvRect },
      clipBaseTexture: coverage.texture,
    };
  }
  const baseGeometry = resolveLayerDrawGeometry(base, baseDraw.texture, baseDraw);
  return {
    action: 'clipped',
    clipBase: computeClipBaseSampling(baseGeometry, base.transform, docToFrame),
    clipBaseTexture: baseDraw.texture,
  };
}

/** Doc→frame mapping induced by an export/interaction viewport (or identity). */
function docToFrameFromViewport(
  viewport: ExportViewport | undefined,
  frameWidth: number,
  frameHeight: number,
): DocToFrameMapping {
  if (!viewport) return { srcX: 0, srcY: 0, sx: 1, sy: 1 };
  const srcX = viewport.sourceRect ? viewport.sourceRect[0] : 0;
  const srcY = viewport.sourceRect ? viewport.sourceRect[1] : 0;
  const srcW = viewport.sourceRect ? viewport.sourceRect[2] : frameWidth;
  const srcH = viewport.sourceRect ? viewport.sourceRect[3] : frameHeight;
  const targetW = viewport.targetWidth ?? frameWidth;
  const targetH = viewport.targetHeight ?? frameHeight;
  return {
    srcX,
    srcY,
    sx: srcW / Math.max(1, targetW),
    sy: srcH / Math.max(1, targetH),
  };
}

/** Context for the compositing half (camera-independent, document space). */
export interface CompositeContext {
  readonly device: GPUDevice;
  readonly pipelineCache: PipelineCache;
  readonly bufferRing: BufferRing;
  readonly texturePool: TexturePool;
  readonly assets: Map<string, LayerTexture>;
  readonly workingFormat?: GPUTextureFormat;
  /** Resolve a resident curves/levels 1D LUT view by lutId. */
  readonly resolveLutView?: (lutId: string) => GPUTextureView | undefined;
  /** Resolve a resident 3D `.cube` LUT view by lutId. */
  readonly resolveLut3dView?: (lutId: string) => GPUTextureView | undefined;
  /**
   * Monotonically-increasing epoch per resident asset id, bumped on every
   * GENUINE re-transfer. Keys the bmask combine cache: a record re-upload
   * (e.g. a live fast-override stroke) must re-combine that layer's mask.
   */
  readonly getAssetEpoch?: (assetId: string) => number;
  /** Optional export viewport & destination size */
  readonly exportViewport?: ExportViewport;
  /**
   * The engine-owned, EXACT-size composite target, reused in
   * place across frames. When present, the composite renders INTO it instead of
   * acquiring a POT-bucketed pool target — this is what avoids per-frame
   * large buffer allocation/destruction churn. Its dims MUST equal the composite frame
   * dims (docW×docH). Export/tests do NOT pass it (they still pool a one-shot
   * target and, in export's case, may drive a different `exportViewport` size).
   */
  readonly target?: LayerTexture;
  /**
   * Fixed interactive composite density — the per-axis scale the composite
   * renders at (`Scene.view.density`: a zoom-free constant, `uniformDensity`).
   * Present on the render path only; the composite target, ping-pong buffers
   * and vector/vmask transients then render at this density, so magnified
   * text / vector content reveals the document's own pixels. Absent on
   * export/tests: `exportViewport` drives the scale there (`vectorExportScale`).
   */
  readonly interactiveScale?: readonly [number, number];
  /**
   * Engine-owned exact-size reuse for FULL-CANVAS /
   * oversized transients that must bypass the POT pool (`isOversizedTransient`).
   * When present (render path), the vector-stroke transient + ping-pong buffers
   * are `acquire`d from the engine's `ResidentTransientCache` — resident, reused
   * in place, swept when idle — instead of thrashing large blocks through the
   * pool every frame. Absent on export/tests, which fall back to a
   * one-shot exact-size texture destroyed after the frame (via `scratch`).
   */
  readonly acquireResidentTransient?: (key: string, desc: ResidentTransientDesc) => GPUTexture;
  /**
   * Start the composite from the target's EXISTING content instead of clearing
   * it (first render pass uses `loadOp: 'load'`). The below-cache fast path
   * copies the pre-composited below-layer texture into the target and then
   * composites ONLY the live layer on top of it — the backdrop is meaningful
   * content, and both the pure-separable pass and the ping-pong accumulator
   * must preserve it. Unset → today's clear-first behaviour (export, tests,
   * ordinary composites).
   */
  readonly initialLoad?: boolean;
  /** [PERF_MON] When set, each composite render pass writes GPU begin/end timestamps. */
  readonly gpuTimer?: GpuTimer;
}

/**
 * Viewport mapping specification for offscreen render / export.
 * Maps an optional sub-region of world space [srcX, srcY, srcW, srcH] to a target destination framebuffer (targetWidth × targetHeight).
 */
export interface ExportViewport {
  /** Target physical output width (Framebuffer width in pixels) */
  readonly targetWidth: number;
  /** Target physical output height (Framebuffer height in pixels) */
  readonly targetHeight: number;
  /** Optional source region [srcX, srcY, srcW, srcH] in scene world space. Defaults to full frame [0, 0, frameWidth, frameHeight]. */
  readonly sourceRect?: readonly [number, number, number, number];
}

/**
 * Where the composited texture sits inside the DOCUMENT (ROI channel). `origin` = the document coordinate of the texture's texel (0,0)
 * (document PIXELS, not texels — the two differ by the composite density;
 * unrelated to the ants' `gridOffset` phase); `docW/docH` = the covered
 * document extent in document pixels. OMIT for the full channel — the texture
 * then spans the whole document (origin 0,0, dims = `compositeDims(scene)`),
 * byte-identical to the pre-ROI present. `origin` and the covered dims are
 * ALWAYS passed together: present must not derive them independently (the ROI
 * texture covers a sub-rect, which `compositeDims(scene)` cannot express).
 */
export interface TexPlacement {
  readonly origin: { readonly x: number; readonly y: number };
  readonly docW: number;
  readonly docH: number;
}

/** Context for the view/present half (camera-dependent, swapchain). */
export interface PresentContext {
  readonly device: GPUDevice;
  readonly pipelineCache: PipelineCache;
  readonly bufferRing: BufferRing;
  readonly currentView: GPUTextureView;
  readonly targetFormat: GPUTextureFormat;
  /**
   * HDR presentation variant — selects the view pipeline's shader variant
   * (unclamped-tail vs SDR-clamped; both encode in-shader, see `view.ts`). Must come from the same
   * surface state that configured `targetFormat`
   * (`GpuDevice.isHdrPresentation()`); omitting it is the SDR contract.
   */
  readonly hdr?: boolean;
  /** The Scene whose `view` + `frame` + `display` drive the present. */
  readonly scene: Scene;
  /**
   * The interactive composite's ACHIEVED density scale — the
   * `min(scaleX, scaleY)` the composite was rendered at. One composited texel
   * is then `1/scale` document px, so the magnify/minify sampler sees
   * `effectiveScale / scale`: at 100% with the adaptive density the composite
   * is exactly 1:1 against device pixels; zooming past 100% switches to
   * nearest (crisp document pixels), zooming below to linear minification.
   */
  readonly densityScale?: number;
  /**
   * Document placement of `compositeTex` (ROI channel). Omit for
   * the full-document texture (see {@link TexPlacement}).
   */
  readonly texPlacement?: TexPlacement;
  /**
   * The decoded single-source gain map for THIS present (HDR pipeline only) —
   * texture + ISO 21496-1 parameters. The uv placement is derived HERE from
   * `texPlacement` + the document dims (the ROI fold is a present-time fact);
   * omitted presents the SDR base verbatim. Resolved per frame by the engine
   * from the eligibility decision + the gain-map source cache — never cached
   * across frames.
   */
  readonly gainMap?: PresentGainMap;
  /**
   * Narrow per-key resolver over the engine's resident asset registry
   * (assetId/recordId → LayerTexture) — the same capability shape as
   * `getAssetEpoch`. The mask-coverage-tint overlay resolves its descs'
   * `textureKey` through it at present time; omitted simply disables the
   * overlay (tests, callers that never carry tint descs). Present must not
   * hold the registry's whole map: it can never need enumeration, only
   * keyed reads.
   */
  readonly getAsset?: (assetId: string) => LayerTexture | undefined;
  /** [PERF_MON] When set, the view pass writes GPU begin/end timestamps. */
  readonly gpuTimer?: GpuTimer;
}

/** Combined context for the non-caching `execute` orchestrator. */
export interface RenderGraphContext {
  readonly device: GPUDevice;
  readonly pipelineCache: PipelineCache;
  readonly bufferRing: BufferRing;
  readonly texturePool: TexturePool;
  readonly assets: Map<string, LayerTexture>;
  readonly currentView: GPUTextureView;
  readonly targetFormat: GPUTextureFormat;
  readonly workingFormat?: GPUTextureFormat;
  /** Resolve a resident curves/levels 1D LUT view by lutId. */
  readonly resolveLutView?: (lutId: string) => GPUTextureView | undefined;
  /** Resolve a resident 3D `.cube` LUT view by lutId. */
  readonly resolveLut3dView?: (lutId: string) => GPUTextureView | undefined;
  /** Per-asset epoch (bmask combine cache keying) — see {@link CompositeContext}. */
  readonly getAssetEpoch?: (assetId: string) => number;
  /** Optional export viewport & destination size */
  readonly exportView?: {
    readonly targetWidth: number;
    readonly targetHeight: number;
    readonly srcX: number;
    readonly srcY: number;
    readonly srcW: number;
    readonly srcH: number;
  };
}

const CLEAR_COLOR: GPUColor = { r: 0, g: 0, b: 0, a: 0 };

/** Document composite dimensions derived from a Scene's frame. */
export function compositeDims(scene: Scene): {
  frameWidth: number;
  frameHeight: number;
  allocatedWidth: number;
  allocatedHeight: number;
} {
  const frameWidth = Math.max(1, scene.frame.width);
  const frameHeight = Math.max(1, scene.frame.height);
  return {
    frameWidth,
    frameHeight,
    // Pool snaps up to POT buckets; carry both sizes so maxU/maxV scale
    // the view-pass UV to the content rect (not the whole allocation).
    allocatedWidth: snapToPowerOfTwo(frameWidth),
    allocatedHeight: snapToPowerOfTwo(frameHeight),
  };
}

/** Result of a compositing pass. */
export interface CompositeResult {
  /**
   * The composited document texture. Checked out from the pool and OWNED BY THE
   * CALLER across frames (the composite cache) — release its `.texture` back to
   * the pool when re-compositing or tearing down.
   */
  readonly result: LayerTexture;
  /** Transient scratch textures to release immediately after this call. */
  readonly scratch: GPUTexture[];
}

export class RenderGraph {
  /**
   * Composite all layers into a fresh document-space texture (camera-
   * INDEPENDENT). Submits one command buffer. Returns the composite (caller
   * keeps as cache) + scratch textures to release now. The engine calls
   * this ONLY when the content signature changes.
   *
   * The optional `hints` carries the volatile side channels (filter-preview
   * drag flag, live stroke dirty-rect mailbox) that the controller read out
   * of the tick's volatile at the frame boundary; they reach the build phase
   * as plain BuildContext fields. Omitted (export path, tests) = the exact
   * 1:1 composite; hints never enter any cache key or signature.
   */
  static composite(compiled: CompiledScene, ctx: CompositeContext, hints?: RenderHints): CompositeResult {
    // (ctx.assets is no longer destructured: since the chain map became the
    // draw-source authority, resident-asset lookup happens in
    // prepareRasterSources, not in the composite loops.)
    const { device, pipelineCache, bufferRing, texturePool } = ctx;
    const workingFormat: GPUTextureFormat = ctx.workingFormat ?? 'rgba16float';
    const scene = compiled.scene;

    const ev = ctx.exportViewport;
    const baseDims = compositeDims(scene);
    const density = ctx.interactiveScale;
    // Interactive composite: scale the extent by the fixed density (and round
    // via the SHARED `densityCompositeDims` so the engine-owned `ctx.target`
    // matches); export keeps its own viewport-driven extent; plain tests stay
    // 1:1.
    const [scaledW, scaledH] = density
      ? densityCompositeDims(baseDims.frameWidth, baseDims.frameHeight, density)
      : [baseDims.frameWidth, baseDims.frameHeight];
    const frameWidth = ev ? Math.max(1, Math.round(ev.targetWidth)) : scaledW;
    const frameHeight = ev ? Math.max(1, Math.round(ev.targetHeight)) : scaledH;
    const allocatedWidth = snapToPowerOfTwo(frameWidth);
    const allocatedHeight = snapToPowerOfTwo(frameHeight);

    const commandEncoder = device.createCommandEncoder({ label: 'RenderGraph Composite Encoder' });

    // Record ALL filter compute work up-front — a compute pass cannot
    // begin while a render pass is open. `filterScratch` transients are released by
    // the caller after submit, alongside the ping-pong scratch.
    const filterScratch: GPUTexture[] = [];
    const buildCtx: BuildContext = {
      ...ctx,
      workingFormat: workingFormat as 'rgba16float' | 'rgba32float',
      scratch: filterScratch,
      hints,
    };
    // Vector spine: render every vector layer to its own transient up-front
    // and merge into the SAME map, so the four composite guards below treat them as
    // ordinary straight-alpha raster sources. Also recorded before any composite
    // render pass opens (its per-source render passes cannot nest inside one).
    // Supersample the transient to the target density so 2×/4× exports AND
    // the fixed-density interactive composite render at full target
    // resolution. Export derives it from the viewport; the interactive path
    // receives the fixed density directly (`vectorExportScale` is [1,1] only
    // when no density is given).
    const vectorScale = ev
      ? vectorExportScale(ev, baseDims.frameWidth, baseDims.frameHeight)
      : (density ?? [1, 1]);

    // Bake every layer's grade-chain COVERAGE array (one array layer per
    // confined stage) BEFORE prepareRasterSources — the AdjustPrePass bake
    // samples it, so it must exist first. Compute phase, recorded before any
    // composite render pass opens. Keyed by layer id; absent ⇒ the layer
    // binds the default white array (every stage grades the whole layer).
    const adjustCoverageSources = new Map<string, AdjustCoverageBinding>();
    prepareAdjustCoverage(commandEncoder, compiled, buildCtx, adjustCoverageSources, vectorScale);
    // The masked-filter chain's BLUR coverage bakes (coverage-bearing
    // `maskedFilters` blur stages) — a parallel pre-spine call beside the
    // grade coverage, over the independent `masked-filter:` namespace. Passed
    // to prepareMaskedFilterSources, which converts each binding's
    // content-fraction window into the layer-local physical texel bounds the
    // masked-filter compose fetch expects.
    const maskedFilterCoverageSources = new Map<string, MaskedFilterCoverageBinding>();
    prepareMaskedFilterCoverage(commandEncoder, compiled, buildCtx, maskedFilterCoverageSources, vectorScale);

    const sources = prepareRasterSources(commandEncoder, compiled, buildCtx, adjustCoverageSources);


    // The density-scaled interactive target expressed as a VIEWPORT: same world space (the
    // DOCUMENT rect — the NDC basis in packLayerUniforms must stay document
    // dims, world does not grow with the target) mapped onto the larger pixel
    // extent. Reuses the exact src→target machinery the export path exercises,
    // so CompositePass/BlendPass scale every layer quad (and the blend
    // fg_frame_to_local inverse) by the density with zero new branches.
    const densityViewport: ExportViewport | undefined = density
      ? {
          targetWidth: frameWidth,
          targetHeight: frameHeight,
          sourceRect: [0, 0, baseDims.frameWidth, baseDims.frameHeight],
        }
      : undefined;
    const passViewport = ev ?? densityViewport;
    prepareVectorSources(commandEncoder, compiled, buildCtx, sources, vectorScale);

    // Bake every POLYGON vmask (and any analytic vmask on an effect-bearing
    // layer) into an owned coverage texture, keyed by layer id. Recorded
    // BEFORE prepareEffectSources so the effect prepass can bake vmask+bmask
    // into content alpha before dilation (G3 stage 1).
    const vmaskSources = new Map<string, VmaskBake>();
    prepareVmaskSources(commandEncoder, compiled, buildCtx, vmaskSources, vectorScale);

    // Combine every layer's enabled bmask records into ONE owned coverage
    // texture, keyed by layer id. Also recorded before prepareEffectSources so
    // the effect prepass consumes the combined mask directly.
    const bmaskSources = new Map<string, LayerTexture>();
    prepareBmaskCombineSources(commandEncoder, compiled, buildCtx, bmaskSources);

    // Masked pixel-filter chain (layer.filters): filter the content pixels
    // through each stage's painted mask AFTER the whole-layer filter chain and
    // BEFORE the effect prepass — the per-layer evaluation order is
    // adjustments → whole-layer filters → masked filters → fx styles. It
    // re-registers the SAME `sources` entries, so the effect prepass below
    // decorates the MASKED-FILTERED result. Deliberately NO bmask/vmask baking
    // here: prepareEffectSources multiplies those masks downstream, and baking
    // them here would double-mask.
    prepareMaskedFilterSources(commandEncoder, compiled, buildCtx, sources, adjustCoverageSources, maskedFilterCoverageSources);

    // Effect prepass (A8): compose every effect-bearing layer into ONE
    // "effects beneath content" transient, LAST in the build phase because it
    // consumes filter/vector/vmask/bmask outputs (effects decorate the
    // outermost visible silhouette).
    prepareEffectSources(commandEncoder, compiled, buildCtx, sources, adjustCoverageSources, vmaskSources, bmaskSources);

    // Base-coverage prepass (clipping masks): bake the un-baked masks of
    // every clip base with visible members into ONE coverage texture per
    // base, so a member's clip gate samples the base's ACTUAL masked
    // coverage instead of its raw silhouette. Runs after the effect prepass
    // (its maskFree outputs are the trigger's exclusion half) and before the
    // composite render passes open (compute cannot nest inside a render
    // pass). The baked textures flow out through the build scratch —
    // released after submit alongside the filter transients.
    const clipCoverageSources = prepareClipBaseCoverage(
      commandEncoder,
      compiled,
      buildCtx,
      sources,
      bmaskSources,
      vmaskSources,
      adjustCoverageSources,
      vectorScale,
    );

    if (compiled.isPureDirect) {
      // ── Pure separable: composite all layers into ONE target. ──
      // Reuse the engine-owned exact-size target when provided; otherwise
      // (export/tests) acquire a one-shot POT pool target as before.
      const target =
        ctx.target ??
        new LayerTexture({
          texture: texturePool.acquire({
            width: frameWidth,
            height: frameHeight,
            format: workingFormat,
            label: 'RenderGraph Composite Target (pure separable)',
          }),
          width: frameWidth,
          height: frameHeight,
          allocatedWidth,
          allocatedHeight,
          format: workingFormat,
        });

      const renderPass = commandEncoder.beginRenderPass({
        label: 'Composite Pass (pure separable)',
        colorAttachments: [
          {
            view: target.texture.createView(),
            clearValue: CLEAR_COLOR,
            // Below-cache fast path: the target already holds the composited
            // backdrop — preserve it, the live layer draws on top.
            loadOp: ctx.initialLoad ? 'load' : 'clear',
            storeOp: 'store',
          },
        ],
        timestampWrites: ctx.gpuTimer?.pass('composite(pure)'),
      });
      renderPass.setViewport(0, 0, frameWidth, frameHeight, 0, 1);

      const passCtx: CompositePassContext = {
        device,
        pipelineCache,
        bufferRing,
        frameWidth,
        frameHeight,
        targetFormat: workingFormat,
        resolveLutView: ctx.resolveLutView,
        resolveLut3dView: ctx.resolveLut3dView,
        exportViewport: passViewport,
      };

      const clipDocToFrame = docToFrameFromViewport(passViewport, baseDims.frameWidth, baseDims.frameHeight);
      for (let s = 0; s < compiled.steps.length; s++) {
        const step = compiled.steps[s];
        if (step.kind !== 'separable') continue;
        for (let l = 0; l < step.layers.length; l++) {
          const layer = step.layers[l];
          // else a raster layer draws its resident asset; else skip (stroke).
          // The chain map IS the draw-source authority (filtered transients,
          // vector transients, resident assets, the solid white formality);
          // absent = nothing to draw this frame.
          const src = sources.get(layer.id);
          const draw = resolveDrawSourceParams(src, layer, { bmaskSources, vmaskSources }, adjustCoverageSources.get(layer.id));
          if (!draw) continue;
          // A clipped member without a drawable base draws nothing.
          const clipRes = resolveClipDraw(compiled.scene, layer, sources, bmaskSources, vmaskSources, adjustCoverageSources, clipCoverageSources, clipDocToFrame);
          if (clipRes.action === 'skip') continue;
          CompositePass.drawLayer(renderPass, passCtx, {
            layer,
            ...draw,
            isBottomOpaque: false,
            ...(clipRes.action === 'clipped'
              ? { clipBase: clipRes.clipBase, clipBaseTexture: clipRes.clipBaseTexture }
              : {}),
          });
        }
      }

      renderPass.end();
      // NOTE: the mask-coverage-tint overlay deliberately does NOT mount here.
      // The composite textures are persistent caches keyed on the composite
      // signature, which excludes `tintOverlays` — a gate flip would never run
      // this path, and a wash drawn here would BAKE into the cached texture.
      // The overlay draws at PRESENT time instead (see `present` below).
      ctx.gpuTimer?.resolve(commandEncoder);
      device.queue.submit([commandEncoder.finish()]);
      return { result: target, scratch: filterScratch };
    }

    return RenderGraph.compositePingPong(
      compiled,
      ctx,
      commandEncoder,
      workingFormat,
      frameWidth,
      frameHeight,
      allocatedWidth,
      allocatedHeight,
      sources,
      adjustCoverageSources,
      vmaskSources,
      bmaskSources,
      clipCoverageSources,
      filterScratch,
      passViewport,
    );
  }


  /**
   * Ping-pong compositing for scenes with non-separable blend modes. The result
   * ends in one of the two acquired buffers; that buffer is returned as the
   * cache `result` and the OTHER is returned as scratch to release. No final
   * copy (avoiding full-canvas copyTextureToTexture).
   */
  private static compositePingPong(
    compiled: CompiledScene,
    ctx: CompositeContext,
    commandEncoder: GPUCommandEncoder,
    workingFormat: GPUTextureFormat,
    frameWidth: number,
    frameHeight: number,
    allocatedWidth: number,
    allocatedHeight: number,
    sources: Map<string, PreparedSource>,
    adjustCoverageSources: Map<string, AdjustCoverageBinding>,
    vmaskSources: Map<string, VmaskBake>,
    bmaskSources: Map<string, LayerTexture>,
    clipCoverageSources: ReadonlyMap<string, ClipBaseCoverage>,
    filterScratch: GPUTexture[],
    exportViewport?: ExportViewport,
  ): CompositeResult {
    // (ctx.assets is no longer destructured: since the chain map became the
    // draw-source authority, resident-asset lookup happens in
    // prepareRasterSources, not in the composite loops.)
    const { device, pipelineCache, bufferRing, texturePool } = ctx;

    const mkTex = (texture: GPUTexture) =>
      new LayerTexture({ texture, width: frameWidth, height: frameHeight, allocatedWidth, allocatedHeight, format: workingFormat });

    // A full-canvas ping-pong buffer is oversized for the POT pool
    // (`isOversizedTransient`) — bypassing the pool prevents allocation churn.
    // Render path (resident provider present): acquire it engine-owned & reused in
    // place, EXACT-size. Export path (no provider): create it exact-size and let it
    // flow out through result/scratch to be destroyed after the frame. Below the
    // threshold it stays pooled (unchanged small-canvas behaviour).
    const oversized = isOversizedTransient(frameWidth, frameHeight);
    const resident = oversized ? ctx.acquireResidentTransient : undefined;
    const BUF_USAGE =
      GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT |
      GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST;
    const mkBuf = (key: string, label: string): LayerTexture => {
      if (!oversized) {
        return mkTex(texturePool.acquire({ width: frameWidth, height: frameHeight, format: workingFormat, label }));
      }
      const texture = resident
        ? resident(key, { width: frameWidth, height: frameHeight, format: workingFormat, usage: BUF_USAGE, label })
        : device.createTexture({ size: [frameWidth, frameHeight, 1], format: workingFormat, usage: BUF_USAGE, label });
      // Exact-size ⇒ allocated == content ⇒ maxU=maxV=1.
      return new LayerTexture({ texture, width: frameWidth, height: frameHeight, allocatedWidth: frameWidth, allocatedHeight: frameHeight, format: workingFormat });
    };
    // The engine-owned resident buffer must NOT be released back to the pool at
    // the end (the cache keeps it across frames); a pooled or one-shot one must.
    const scratchIsResident = oversized && !!resident;

    // When the engine hands us its exact-size target, make it ONE
    // of the two ping-pong buffers so the final accumulator lands IN it with no
    // full-canvas copyTextureToTexture. The accumulator starts on buffer A and
    // swaps once per non-separable step, so it ends on A iff the swap count is
    // even — assign `target` to whichever slot ends up final. The OTHER buffer is
    // engine-owned resident when oversized, else a pooled scratch.
    let currentAccumulator: LayerTexture;
    let currentScratch: LayerTexture;
    if (ctx.target) {
      const nonSepCount = compiled.steps.reduce(
        (n, s) => n + (s.kind === 'non-separable' ? 1 : 0),
        0,
      );
      const finalIsA = nonSepCount % 2 === 0;
      const other = mkBuf('pingpong:scratch', 'RenderGraph Ping Scratch');
      if (finalIsA) {
        currentAccumulator = ctx.target;
        currentScratch = other;
      } else {
        currentAccumulator = other;
        currentScratch = ctx.target;
      }
    } else {
      currentAccumulator = mkBuf('pingpong:A', 'RenderGraph Ping Target A');
      currentScratch = mkBuf('pingpong:B', 'RenderGraph Pong Target B');
    }

    let isFirstStep = true;
    const clipDocToFrame = docToFrameFromViewport(exportViewport, frameWidth, frameHeight);

    for (let s = 0; s < compiled.steps.length; s++) {
      const step = compiled.steps[s];

      if (step.kind === 'separable') {
        const renderPass = commandEncoder.beginRenderPass({
          label: `Separable Batch Pass #${s}`,
          colorAttachments: [
            {
              view: currentAccumulator.texture.createView(),
              clearValue: CLEAR_COLOR,
              loadOp: isFirstStep ? (ctx.initialLoad ? 'load' : 'clear') : 'load',
              storeOp: 'store',
            },
          ],
          timestampWrites: ctx.gpuTimer?.pass(`sep#${s}`),
        });
        renderPass.setViewport(0, 0, frameWidth, frameHeight, 0, 1);

        const passCtx: CompositePassContext = {
          device, pipelineCache, bufferRing, frameWidth, frameHeight,
          targetFormat: workingFormat,
          resolveLutView: ctx.resolveLutView,
          resolveLut3dView: ctx.resolveLut3dView,
          exportViewport,
        };

        for (let l = 0; l < step.layers.length; l++) {
          const layer = step.layers[l];
          // The chain map IS the draw-source authority (filtered transients,
          // vector transients, resident assets and the solid white formality);
          // absent = nothing to draw this frame.
          const src = sources.get(layer.id);
          const draw = resolveDrawSourceParams(src, layer, { bmaskSources, vmaskSources }, adjustCoverageSources.get(layer.id));
          if (!draw) continue;
          // A clipped member without a drawable base draws nothing.
          const clipRes = resolveClipDraw(compiled.scene, layer, sources, bmaskSources, vmaskSources, adjustCoverageSources, clipCoverageSources, clipDocToFrame);
          if (clipRes.action === 'skip') continue;
          CompositePass.drawLayer(renderPass, passCtx, {
            layer,
            ...draw,
            isBottomOpaque: false,
            ...(clipRes.action === 'clipped'
              ? { clipBase: clipRes.clipBase, clipBaseTexture: clipRes.clipBaseTexture }
              : {}),
          });
        }

        renderPass.end();
        isFirstStep = false;
      } else if (step.kind === 'non-separable') {
        const layer = step.layer;
        // Same chain-map authority as the separable branch (chain map holds
        // filtered transients, vector transients, resident assets and the
        // solid white formality); absent = nothing to draw this frame.
        const src = sources.get(layer.id);
        const fgDraw = resolveDrawSourceParams(src, layer, { bmaskSources, vmaskSources }, adjustCoverageSources.get(layer.id));
        if (!fgDraw) continue;
        // A clipped node (body OR split effect step — both carry `clip`)
        // without a drawable base draws nothing.
        const clipRes = resolveClipDraw(compiled.scene, layer, sources, bmaskSources, vmaskSources, adjustCoverageSources, clipCoverageSources, clipDocToFrame);
        if (clipRes.action === 'skip') continue;
        const fgTexture = fgDraw.texture;

        if (isFirstStep) {
          // First step is non-separable: seed the accumulator. Normally an
          // empty clear (BlendPass rewrites every pixel of the scratch); on the
          // below-cache fast path the accumulator ALREADY holds the backdrop —
          // preserve it with a load (no draws, just carry the content over).
          const initPass = commandEncoder.beginRenderPass({
            label: 'Initial Background Clear Pass',
            colorAttachments: [
              {
                view: currentAccumulator.texture.createView(),
                clearValue: CLEAR_COLOR,
                loadOp: ctx.initialLoad ? 'load' : 'clear',
                storeOp: 'store',
              },
            ],
          });
          initPass.end();
          isFirstStep = false;
        }

        // Ping-pong: BlendPass reads the accumulator via bound bg_tex and
        // draws a full-frame quad into the scratch with loadOp:'clear' (every
        // pixel rewritten → no copyTextureToTexture needed).
        const blendPass = commandEncoder.beginRenderPass({
          label: `NonSeparable Blend Pass (${layer.id} / ${layer.blendMode})`,
          colorAttachments: [
            { view: currentScratch.texture.createView(), clearValue: CLEAR_COLOR, loadOp: 'clear', storeOp: 'store' },
          ],
          timestampWrites: ctx.gpuTimer?.pass(`blend(${layer.blendMode})`),
        });
        blendPass.setViewport(0, 0, frameWidth, frameHeight, 0, 1);

        const blendCtx: BlendPassContext = {
          device, pipelineCache, bufferRing, frameWidth, frameHeight,
          targetFormat: workingFormat,
          resolveLutView: ctx.resolveLutView,
          resolveLut3dView: ctx.resolveLut3dView,
          exportViewport,
        };

        // Foreground = the chain-resolved source, resolved once above.
        BlendPass.drawLayer(blendPass, blendCtx, {
          layer,
          fgTexture,
          bgTexture: currentAccumulator,
          ...fgDraw,
          ...(clipRes.action === 'clipped'
            ? { clipBase: clipRes.clipBase, clipBaseTexture: clipRes.clipBaseTexture }
            : {}),
        });
        blendPass.end();

        const tmp = currentAccumulator;
        currentAccumulator = currentScratch;
        currentScratch = tmp;
      }
    }

    // NOTE: no mask-coverage-tint mount here either — same reasoning as the
    // direct-draw path above. The overlay draws at PRESENT time only, so the
    // ping-pong accumulators stay pure cache products (a wash drawn into them
    // would bake stale into the swap-across-frames buffers).
    ctx.gpuTimer?.resolve(commandEncoder);
    device.queue.submit([commandEncoder.finish()]);
    // The final accumulator is the composite result — the engine-owned `target`
    // when one was passed (parity above guarantees it), else a pooled/one-shot
    // buffer the caller keeps as cache. `currentScratch` is the OTHER full-canvas
    // buffer; return it for release UNLESS it is the engine-owned resident buffer
    // (the cache keeps it across frames, releasing it would destroy it).
    // Filter transients always go back to the pool (submit has consumed them).
    const releasable = scratchIsResident
      ? [...filterScratch]
      : [currentScratch.texture, ...filterScratch];
    return { result: currentAccumulator, scratch: releasable };
  }

  /**
   * Present a composited document texture onto the swapchain, applying the
   * camera. Submits one command buffer. The engine runs THIS
   * every frame; on pan/zoom it is the ONLY work (composite is cached).
   */
  static present(compositeTex: LayerTexture, ctx: PresentContext): void {
    const { device, pipelineCache, bufferRing, currentView, targetFormat, scene } = ctx;
    // Full document dims — the gain-map uv space is DOCUMENT-normalized, which
    // is NOT the same denominator as `frameWidth` below (the ROI channel
    // presents a SUB-RECT whose dims would misplace the map — real-device
    // ghosting, 2026-10-15).
    const fullDims = compositeDims(scene);
    // texPlacement (ROI) carries the covered document extent explicitly — the
    // full channel omits it and derives the whole-document dims as before.
    const frameWidth = ctx.texPlacement ? Math.max(1, ctx.texPlacement.docW) : fullDims.frameWidth;
    const frameHeight = ctx.texPlacement ? Math.max(1, ctx.texPlacement.docH) : fullDims.frameHeight;

    const commandEncoder = device.createCommandEncoder({ label: 'RenderGraph Present Encoder' });

    const viewPass = commandEncoder.beginRenderPass({
      label: 'View Pass (composited document -> swapchain)',
      colorAttachments: [
        { view: currentView, clearValue: CLEAR_COLOR, loadOp: 'clear', storeOp: 'store' },
      ],
      timestampWrites: ctx.gpuTimer?.pass('present'),
    });

    const viewMatrix = composeViewMatrix(
      scene.view.transform,
      frameWidth,
      frameHeight,
      scene.view.target.width,
      scene.view.target.height,
      // ROI: fold the texture's document origin in front of the camera
      // (N ∘ (camera ∘ T(origin)) ∘ S). Omitted (0,0) on the full channel →
      // the pre-ROI mapping, byte-identical.
      ctx.texPlacement?.origin,
    );

    const viewCtx: ViewPassContext = {
      device,
      pipelineCache,
      bufferRing,
      targetFormat,
      hdr: ctx.hdr ?? false,
      channelMask: scene.display.channelMask,
      viewMatrix,
      // Screen physical px per composited texel = the camera's
      // effective scale (canvas→physical) divided by the density the composite
      // was rendered at (1 composited texel = 1/scale document px). Drives
      // nearest(magnify)/linear(minify); inside the band this is ≤ 1.
      sourceScale:
        effectiveScale(scene.view.transform) / Math.max(1e-6, ctx.densityScale ?? 1),
      // Gain map: fold the composite's document extent into the map's
      // DOCUMENT-normalized uv space (full channel = identity [0,0]-[1,1];
      // the ROI channel offsets by its origin and shrinks by its coverage,
      // normalized by the FULL document dims — not the ROI's).
      gainMap: ctx.gainMap
        ? {
            ...ctx.gainMap,
            uvOriginX: (ctx.texPlacement?.origin.x ?? 0) / fullDims.frameWidth,
            uvOriginY: (ctx.texPlacement?.origin.y ?? 0) / fullDims.frameHeight,
            uvScaleX: (ctx.texPlacement?.docW ?? fullDims.frameWidth) / fullDims.frameWidth,
            uvScaleY: (ctx.texPlacement?.docH ?? fullDims.frameHeight) / fullDims.frameHeight,
          }
        : undefined,
    };

    ViewPass.draw(viewPass, viewCtx, compositeTex);

    // Mask-coverage-tint overlay — PRESENT-TIME dispatch. The composite
    // textures are persistent signature-keyed caches and `tintOverlays` is
    // deliberately excluded from that signature, so this is the ONLY stage a
    // gate flip reliably reaches: every frame re-presents the cached
    // composite, the overlay draws fresh on top of the just-blitted pixels
    // (same pass, over the camera-mapped result), and a closed gate records
    // nothing. Exports/CPU readback never run `present`, so the editor-only
    // tint cannot leak into rendered files. The overlay shares the swapchain
    // target's encoding contract (both variants hold display-encoded pixels —
    // see view.ts) and resolves mask textures through the resident registry.
    if (ctx.getAsset && hasAnyTintDesc(scene)) {
      MaskTintPass.drawScene(viewPass, scene, {
        device,
        pipelineCache,
        bufferRing,
        getAsset: ctx.getAsset,
        targetWidth: scene.view.target.width,
        targetHeight: scene.view.target.height,
        targetFormat,
        encodedTarget: true,
      });
    }
    viewPass.end();
    ctx.gpuTimer?.resolve(commandEncoder);
    device.queue.submit([commandEncoder.finish()]);
  }

  /**
   * Convenience orchestrator for callers that do NOT cache the composite
   * (tests / export): composite → present → release EVERYTHING (both the
   * scratch and the composite target). The engine's render path calls
   * `composite` + `present` directly and keeps the composite across frames.
   */
  static execute(compiled: CompiledScene, ctx: RenderGraphContext): void {
    const { result, scratch } = RenderGraph.composite(compiled, {
      device: ctx.device,
      pipelineCache: ctx.pipelineCache,
      bufferRing: ctx.bufferRing,
      texturePool: ctx.texturePool,
      assets: ctx.assets,
      workingFormat: ctx.workingFormat,
      resolveLutView: ctx.resolveLutView,
      resolveLut3dView: ctx.resolveLut3dView,
      getAssetEpoch: ctx.getAssetEpoch,
    });

    RenderGraph.present(result, {
      device: ctx.device,
      pipelineCache: ctx.pipelineCache,
      bufferRing: ctx.bufferRing,
      currentView: ctx.currentView,
      targetFormat: ctx.targetFormat,
      scene: compiled.scene,
      getAsset: (assetId) => ctx.assets.get(assetId),
    });

    // Non-caching path: return the composite target AND scratch to the pool.
    ctx.texturePool.release(result.texture);
    for (const tex of scratch) ctx.texturePool.release(tex);
  }
}
