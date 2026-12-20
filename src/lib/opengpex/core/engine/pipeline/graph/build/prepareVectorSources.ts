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
 * prepareVectorSources.ts — Vector spine prepass (architecture B): render EVERY
 * vector layer to its own transient BEFORE any composite render pass opens,
 * so the four composite guards consume it as an ordinary straight-alpha raster
 * source.
 *
 * WHY A PREPASS (mirrors `prepareRasterSources`): each vector source needs its own
 * render pass, and WebGPU forbids beginning one while a composite render pass is
 * open. Recording all of them up-front lets the pure-separable / ping-pong /
 * non-separable branches all read the finished transients through one map.
 *
 * STRATEGY DISPATCH: the geometry→coverage step is delegated to the `VectorRenderer`
 * named by `source.renderer` (`sdf`, `stroke`, `text`, `dab`), resolved through the
 * exhaustive `resolveVectorRenderer` selector. Everything ELSE here —
 * transient sizing, the filter chain, the domain flags — is shape-agnostic spine
 * and identical for every strategy.
 *
 * SIZING (architecture B contract #3): the transient is sized at the COMPOSITE
 * density — `ceil(bounding × exportScale)` — where `exportScale` is the export
 * viewport's physical-px-per-world-px (1 on the interactive path). An SDF source is
 * resolution-independent, so `fwidth` then yields analytic AA at the OUTPUT density
 * and a 2×/4× export downsamples a supersampled edge instead of stretching a logical
 * bitmap. `contentWidth/Height` stay logical (the downstream `drawLayer` samples the
 * larger texture down), so the geometry is untouched — only the texel count grows.
 *
 * FILTER LANE: when the layer declares EDGE FEATHERS, the transient is fed
 * through `EdgeFeatherPass` — the same feather a raster layer uses, windowed
 * to crop ∪ kernel reach by `resolveFeatherWindow`. The input is flagged
 * linear + working-gamut + intent-applied (the strategy already resolved all
 * three), so NO `AdjustPrePass` bake runs and `suppressAdjust` stays false —
 * the compositor still applies `layer.adjustStages` inline. A FEATHERED source
 * is NOT supersampled (scale `[1,1]`): the gaussian σ is a logical-pixel
 * quantity, so filtering at logical density and upscaling on export matches
 * how a feathered raster layer behaves. Maskless adjustment BLUR and the
 * business `Layer.filters` stages do NOT run here — they ride the masked
 * spine (prepareMaskedFilterSources) downstream.
 *
 * OUTPUT ENTRY: `{ sourceIsLinear/sourceIsWorkingGamut/sourceIntentApplied: true }`
 * so the downstream `drawLayer` packs flags that SKIP sRGB-decode / gamut-convert /
 * tone-map — the colours were already resolved to working-gamut linear light by the
 * scene-assembly mapper (translators/vector).
 *
 * STATIC RASTER CACHE: a committed `stroke` OR `sdf` layer whose writer-contract
 * content fingerprint and placement axes all match the previous frame reuses that
 * frame's raster verbatim (see `vectorRasterCache`) — zero prepass, zero
 * render pass, zero pool traffic. This is what keeps a large committed brush
 * layer cheap while a gesture elsewhere rebuilds the graph every frame (a
 * retouch stroke below it declares no `useIncreComp`, so the below-cache never
 * engages): without the reuse, such a layer would re-extrude and
 * re-rasterize per frame AND churn the texture pool with its top-bucket
 * transient. The `sdf` renderer (markers / shapes) is admitted on the same
 * terms for the same reason: its payload is a flat immutable value struct
 * whose full-field fingerprint plus the placement lanes cover every mutation,
 * and a position-only move leaves the token untouched — so the expensive
 * analytic fragment solve (for a large marker a full-quad per-pixel
 * polygon-clip pass) stops re-running every frame during unrelated gestures.
 * The live-edited layer (`useIncreComp`) and export frames bypass the cache
 * entirely.
 *
 * @module core/gpu/graph/build/prepareVectorSources
 */

import type { CompiledScene } from '../SceneCompiler';
import { snapToPowerOfTwo } from '@opengpex/editor/core/engine/gpu/resources/TexturePool';
import { isOversizedTransient, isCanvasSpanningTransient } from '@opengpex/editor/core/engine/gpu/resources/oversizedTransient';
import { engineContentCache } from '@opengpex/editor/core/engine/gpu/resources/EngineContentCache';
import { LayerTexture } from '@opengpex/editor/core/engine/gpu/resources/LayerTexture';
import { GPUTextureUsage } from '@opengpex/editor/core/engine/gpu/constants';
import { FACE_UNPREMULTIPLY_WORKGROUP } from '@opengpex/editor/core/engine/gpu/shaders/face';
import { acquireFilterTransient } from '../support/filterDispatch';
import { strokeSourceFingerprint } from '@opengpex/editor/core/engine/pipeline/scene/translators/vector/stroke';
import { sdfSourceFingerprint } from '@opengpex/editor/core/engine/pipeline/scene/translators/vector/sdf';
import type { SdfShapeParams } from '@opengpex/editor/core/engine/pipeline/scene/Scene';
import { hasMaskedFilters } from '../composite/MaskedFilterPass';
import { EdgeFeatherPass, resolveFeatherWindow } from '../composite/EdgeFeatherPass';
import type { VectorRenderContext } from './vectorRenderers/VectorRenderer';
import { resolveVectorRenderer } from './vectorRenderers';
import { strokeRenderer } from './vectorRenderers/StrokeRenderer';
import { dabBrushRenderer } from './vectorRenderers/dabRenderers/DabBrushRenderer';
import { vectorTransientSize } from '../support/vectorTransient';
import {
  prepareConfinementCoverage,
  sweepFrozenSelectionNamespace,
  confinementContentToken,
  CONFINEMENT_SOURCE_STROKE,
} from './prepareConfinedSources';
import type { BuildContext, PreparedSource } from './types';

const CLEAR_COLOR: GPUColor = { r: 0, g: 0, b: 0, a: 0 };

// ─── Committed vector raster cache (engine-content lifecycle) ────────

const STATIC_VECTOR_MAX_ENTRIES = 6;
const STATIC_VECTOR_MAX_BYTES = 768 * 1024 * 1024;

function bytesPerPixel(format: GPUTextureFormat): number {
  if (format === 'rgba32float' || format === 'rgba32uint') return 16;
  if (format === 'rgba16float' || format === 'rgba16uint') return 8;
  return 4;
}

export interface StaticVectorRasterKeyInput {
  readonly layerId: string;
  /** Engine rasterization strategy — selects which payload lane below is read. */
  readonly renderer: string;
  /** Stroke payload — REQUIRED for `renderer: 'stroke'` (the fingerprint input). */
  readonly strokes?: readonly unknown[];
  /** SDF payload — REQUIRED for `renderer: 'sdf'` (the fingerprint input). */
  readonly sdf?: SdfShapeParams;
  readonly width: number;
  readonly height: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly format: string;
}

interface StaticVectorCacheEntry {
  readonly texture: LayerTexture;
  readonly bytes: number;
  frame: number;
}

/**
 * Cross-frame rasterization cache for committed `stroke`/`sdf` vector
 * layers. Textures are exact-size `device.createTexture` allocations owned by
 * this cache (never pooled or scratch-listed) and destroyed on LRU eviction or
 * `engineContentCache.clear()`. Admission is unconditional so the largest layer
 * never falls back to per-frame re-rasterization on low-memory tiers.
 */
class VectorRasterCache {
  private readonly entries = new Map<string, StaticVectorCacheEntry>();
  private frameSeq = 0;
  private device: GPUDevice | null = null;
  private bytes = 0;

  constructor() {
    engineContentCache.register('vector-raster', () => this.clear());
  }

  beginFrame(): void {
    this.frameSeq++;
  }

  lookup(device: GPUDevice, key: string): LayerTexture | undefined {
    if (this.device !== null && this.device !== device) this.clear();
    this.device = device;
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    entry.frame = this.frameSeq;
    this.entries.set(key, entry);
    return entry.texture;
  }

  store(device: GPUDevice, key: string, texture: LayerTexture, format: GPUTextureFormat): LayerTexture {
    if (this.device !== null && this.device !== device) this.clear();
    this.device = device;
    const existing = this.entries.get(key);
    if (existing) {
      existing.frame = this.frameSeq;
      return existing.texture;
    }
    const bytes = texture.allocatedWidth * texture.allocatedHeight * bytesPerPixel(format);
    this.entries.set(key, { texture, bytes, frame: this.frameSeq });
    this.bytes += bytes;
    this.evict();
    return texture;
  }

  clear(): void {
    for (const entry of this.entries.values()) {
      entry.texture.texture.destroy();
    }
    this.entries.clear();
    this.bytes = 0;
    this.device = null;
  }

  private evict(): void {
    for (const [key, entry] of this.entries) {
      if (this.entries.size <= STATIC_VECTOR_MAX_ENTRIES && this.bytes <= STATIC_VECTOR_MAX_BYTES) break;
      if (entry.frame === this.frameSeq) break;
      this.entries.delete(key);
      this.bytes -= entry.bytes;
      entry.texture.texture.destroy();
    }
  }
}

export function staticVectorRasterKey(input: StaticVectorRasterKeyInput): string {
  // The content lane dispatches by renderer: each admitted strategy contributes
  // its own writer-contract fingerprint (strokeSourceFingerprint for the stroke
  // collection, sdfSourceFingerprint for the single SDF shape payload). A
  // payload missing for its declared renderer degrades to a stable placeholder
  // instead of crashing — such a key can only come from a malformed call, and
  // the renderer lane still keeps it out of the other strategy's namespace.
  let contentFingerprint: string;
  if (input.renderer === 'sdf') {
    contentFingerprint = input.sdf
      ? sdfSourceFingerprint(input.sdf)
      : 'sdf:missing';
  } else {
    contentFingerprint = strokeSourceFingerprint(
      (input.strokes ?? []) as Parameters<typeof strokeSourceFingerprint>[0],
    );
  }
  return [
    'sv',
    input.layerId,
    input.renderer,
    contentFingerprint,
    `${input.width}x${input.height}`,
    `${input.scaleX}:${input.scaleY}`,
    input.format,
  ].join('|');
}

export const vectorRasterCache = new VectorRasterCache();

export function prepareVectorSources(
  encoder: GPUCommandEncoder,
  compiled: CompiledScene,
  ctx: BuildContext,
  out: Map<string, PreparedSource>,
  exportScale: readonly [number, number],
): void {
  const { device, pipelineCache, bufferRing, texturePool, workingFormat, scratch } = ctx;
  // One opaque token per composite invocation — strategies use it as a frame
  // boundary (the text atlas applies deferred flushes once per frame).
  const frameToken: object = {};
  // Frozen-selection coverage keys baked THIS frame, swept ONCE after the loop:
  // a per-layer sweep would evict OTHER layers' freshly baked entries (their
  // passes are already recorded on this frame's encoder), producing a destroyed
  // texture used in the frame's submit.
  const seenConfinementKeys = new Set<string>();
  // One graph build = one static-raster-cache frame: entries touched during
  // this sequence are current-frame and immune to LRU eviction.
  vectorRasterCache.beginFrame();
  const vectorCtx: VectorRenderContext = {
    device,
    pipelineCache,
    bufferRing,
    targetFormat: workingFormat,
    // [PERF_MON] Let a compute-based strategy timestamp its own prepass into the
    // composite timer (undefined when timing is off — the strategy omits it).
    timestamp: ctx.gpuTimer ? (label) => ctx.gpuTimer?.pass(label) : undefined,
    // Pooled filter-scratch facility for post-pass strategies: the SAME
    // acquireFilterTransient the inline face un-premultiply rides, closed
    // over this build's context (pool + scratch list + oversized routing),
    // so a strategy's ping-pong intermediates get identical pooling
    // semantics without the context type leaking into the strategy contract.
    acquireFilterTransient: (layerId, slot, content) =>
      acquireFilterTransient(ctx, layerId, slot, content),
  };
  for (const layer of compiled.scene.layers) {
    if (layer.source.kind !== 'vector') continue;
    const source = layer.source;

    // A filtered source convolves at COMPOSITE density (blur radius is a logical-pixel
    // quantity); a plain one supersamples to the export density. See the header.
    // The masked pixel-filter channel (`layer.maskedFilters` stages) counts the same
    // way: its Gaussian runs at logical density and upscales on export, so a
    // masked-filtered vector layer rasterizes 1:1 like a feathered
    // one (the masked spine re-registers the source downstream).
    const filtered = (layer.edgeFeathers?.length ?? 0) > 0 || hasMaskedFilters(layer);
    const scale: readonly [number, number] = filtered ? [1, 1] : exportScale;
    // maxTextureDimension2D clamp: a full-canvas vector layer at export
    // superscale (or the interactive composite density) can exceed the device
    // limit — uniform shrink beats a failed creation (same contract as the
    // vmask bake clamp).
    const [reqW, reqH] = vectorTransientSize(
      layer.width ?? 1, layer.height ?? 1, scale,
      ctx.device.limits.maxTextureDimension2D,
    );

    // A full-canvas / oversized transient must NOT enter the POT
    // pool — pushing a >4096 block through it destroys the block AND poisons the
    // small buckets every frame. Route it to the engine's resident cache
    // (render path: reused in place, dims-keyed) when the provider is present,
    // else a one-shot exact-size texture destroyed after the frame (export/tests).
    // A below-threshold transient stays pooled (the common small-layer case).
    //
    // LIVE-EDIT bypass: the layer being edited right now re-renders EVERY
    // frame; its box is held canvas-sized for the whole gesture (the mapper
    // keeps a stable full-canvas box mid-gesture), so in the pool it would
    // occupy the ladder's LARGEST block (on a 3000×4000 canvas exactly 4096² —
    // 256 MiB at rgba32float, equal to the pool's whole idle budget) and one
    // more large transient flowing in evicts it → per-frame churn. The
    // logical-size test alone is not a router (a committed layer's snug box
    // can still span the canvas, and N committed spanning layers would pin N
    // resident slots that never idle out) — the live-vector flag restricts the
    // bypass to the single actively live-edited layer (composeView stamps it,
    // gestures are exclusive).
    const isExport = !!ctx.exportViewport;
    // VECTOR RASTER CACHE gate (see vectorRasterCache): a COMMITTED stroke or
    // SDF layer whose writer-contract content fingerprint and placement axes
    // all match the previous frame reuses that frame's raster verbatim —
    // zero prepass, zero render pass, zero pool traffic. This is what keeps a
    // large committed brush layer cheap while a gesture elsewhere rebuilds the
    // graph every frame (a retouch stroke below it declares no useIncreComp,
    // so the below-cache never engages): without the reuse, such a layer would
    // re-extrude and re-rasterize per frame AND churn the texture pool with
    // its top-bucket transient. SDF markers are admitted for the same reason:
    // their payload is position-free (a move changes only the layer
    // transform/bounding the compositor applies downstream), so the same
    // raster is re-placed at the new position instead of re-solving — for a
    // large marker that solve is a full-quad per-pixel polygon-clip fragment
    // pass, measurable frame cost on every unrelated gesture. Parameter edits
    // flip the content fingerprint lanes; a resize grows the transient's texel
    // dims and misses on the width×height lanes. The live-edited layer
    // (useIncreComp — the in-drag gesture layer and the ephemeral preview)
    // keeps its own incremental machinery (belt-and-suspenders on the sdf
    // lane: it has no incremental machinery today, but the exclusion stays
    // uniform across admitted renderers). The gate keys on INTERACTIVITY, not
    // on `exportViewport`: an ROI-plan frame (every large document) carries a
    // viewport too — the interactive composite is EXPRESSED as a viewport
    // export — and those frames must cache like any other interactive frame
    // (their `vectorScale` is ROI-stable and rides the cache key). Only the
    // true single-shot export (no interactiveScale) bypasses: nothing to
    // reuse, and a store at export scale would pollute the interactive cache.
    const cacheable =
      !!ctx.interactiveScale &&
      !layer.useIncreComp &&
      (source.renderer === 'stroke' || source.renderer === 'sdf');
    // The cacheable gate admits ONLY the two fingerprinted renderers, but the
    // compiler cannot narrow the source union through the `cacheable` boolean —
    // pick the fingerprint payload with an explicit renderer test (text/dab
    // sources are never cacheable and leave the payload empty, which turns the
    // key computation off below).
    const cachePayload: { strokes?: readonly unknown[]; sdf?: SdfShapeParams } = {};
    if (source.renderer === 'sdf') {
      cachePayload.sdf = source.sdf;
    } else if (source.renderer === 'stroke') {
      cachePayload.strokes = source.strokes;
    }
    const cacheKey = cacheable
      ? staticVectorRasterKey({
          layerId: layer.id,
          renderer: source.renderer,
          ...cachePayload,
          width: reqW,
          height: reqH,
          scaleX: scale[0],
          scaleY: scale[1],
          format: workingFormat,
        })
      : undefined;
    const cachedTransient = cacheKey
      ? vectorRasterCache.lookup(device, cacheKey)
      : undefined;

    let transient: LayerTexture;
    if (cachedTransient) {
      // Cache hit: reuse the cache-owned texture (exact-size, engine
      // lifetime). The confinement coverage keys are still added to the
      // frame's seen-set — WITHOUT re-baking, the cached raster already
      // carries the coverage multiply — so the tail sweep keeps those
      // coverage textures alive for a future cache miss to rebind cheaply.
      transient = cachedTransient;
      if (source.renderer === 'stroke') {
        for (let i = 0; i < source.strokes.length; i++) {
          const conf = source.strokes[i].confinement;
          if (!conf) continue;
          const token = `${confinementContentToken(conf.rings)}:f${conf.feather ?? 0}`;
          seenConfinementKeys.add(`${CONFINEMENT_SOURCE_STROKE}${layer.id}:${i}:${token}`);
        }
      }
    } else {
      const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST;
      const oversized =
        isOversizedTransient(reqW, reqH) ||
        (layer.useIncreComp &&
          isCanvasSpanningTransient(
            layer.width ?? 1,
            layer.height ?? 1,
            compiled.scene.frame.width,
            compiled.scene.frame.height,
          ));

      // A cacheable miss allocates an EXACT-SIZE texture owned by the static
      // raster cache — never the pool (its top bucket exceeds low-memory idle
      // budgets: per-frame evict churn) and never the frame scratch list
      // (frame-end release would destroy a texture the next frame reuses).
      let raw: GPUTexture;
      let allocatedWidth: number;
      let allocatedHeight: number;
      if (cacheable) {
        allocatedWidth = reqW;
        allocatedHeight = reqH;
        raw = device.createTexture({
          size: [reqW, reqH, 1],
          format: workingFormat,
          usage,
          label: `Static Vector Cache (${layer.id})`,
        });
      } else if (oversized) {
        // Exact-size ⇒ allocated == content ⇒ maxU=maxV=1 (no POT sub-rect).
        allocatedWidth = reqW;
        allocatedHeight = reqH;
        if (ctx.acquireResidentTransient) {
          raw = ctx.acquireResidentTransient(`vector:${layer.id}`, {
            width: reqW,
            height: reqH,
            format: workingFormat,
            usage,
            label: `Vector Transient (${layer.id}, resident)`,
          });
        } else {
          raw = device.createTexture({
            size: [reqW, reqH, 1],
            format: workingFormat,
            usage,
            label: `Vector Transient (${layer.id}, one-shot)`,
          });
          scratch.push(raw);
        }
      } else {
        raw = texturePool.acquire({
          width: reqW,
          height: reqH,
          format: workingFormat,
          usage,
          label: `Vector Transient (${layer.id})`,
        });
        scratch.push(raw);
        allocatedWidth = snapToPowerOfTwo(reqW);
        allocatedHeight = snapToPowerOfTwo(reqH);
      }

      transient = new LayerTexture({
        texture: raw,
        width: reqW,
        height: reqH,
        allocatedWidth,
        allocatedHeight,
        format: workingFormat,
      });

      // Static strategy dispatch (no runtime registry): the exhaustive selector picks
      // the engine built-in that turns this source's geometry into coverage. Resolved
      // BEFORE the render pass opens so a compute-based strategy can encode its prepass —
      // WebGPU forbids beginning a compute pass while a render pass is active.
      const renderer = resolveVectorRenderer(source.renderer);
      const baseVectorArgs = {
        params: source,
        density: Math.max(scale[0], scale[1]),
        frameToken,
        layerId: layer.id,
        targetExtent: [reqW, reqH] as const,
        isExport,
      };
      renderer.encodePrepass?.(encoder, vectorCtx, baseVectorArgs);

      // Confinement multiply: bake each stroke's frozen selection snapshot into a
      // coverage texture BEFORE the render pass opens (compute), sized to the
      // transient's exact texel dims so the fragment samples it 1:1 via normalized
      // uv. The snapshot travels with the stroke (stroke-box-local, re-based into
      // layer space by the mapper, frozen at creation) — the pipeline never reads
      // the live frame selection, so undo/redo replay reproduces bit-identical
      // pixels regardless of later selection edits. The cache key carries the
      // stroke index AND a compact content token: appends shift a stroke's index
      // only when new strokes land, but undo/redo can put a DIFFERENT stroke at
      // the same index, and a position-free index-only key would then sample a
      // stale bake. Rings are small selection polygons, so the token walk is cheap.
      let confinementCoverages: (GPUTextureView | undefined)[] | undefined;
      if (source.renderer === 'stroke' && source.strokes.some((s) => s.confinement)) {
        confinementCoverages = source.strokes.map((s, i) => {
          const conf = s.confinement;
          if (!conf) return undefined;
          // The feather radius MUST ride the token: identical rings with a
          // different feather bake different coverage, and a feather-blind key
          // would serve the stale hard bake after a feather edit.
          const token = `${confinementContentToken(conf.rings)}:f${conf.feather ?? 0}`;
          const key = `${CONFINEMENT_SOURCE_STROKE}${layer.id}:${i}:${token}`;
          seenConfinementKeys.add(key);
          return prepareConfinementCoverage(
            encoder, ctx, key, conf.rings, conf.antiAliased, conf.feather ?? 0,
            layer.width ?? 1, layer.height ?? 1, scale,
          ).createView();
        });
      } else if (source.renderer === 'dab' && source.dab.confinement) {
        // The dab engine carries ONE snapshot per stroke payload (vs. the stroke
        // collection's per-stroke array) — same bake, same cache, a single entry
        // at stroke index 0. The ephemeral preview layer id is unique per gesture
        // and rides the token, so undo/redo replay can never alias a stale bake.
        const conf = source.dab.confinement;
        const token = `${confinementContentToken(conf.rings)}:f${conf.feather ?? 0}`;
        const key = `${CONFINEMENT_SOURCE_STROKE}${layer.id}:0:${token}`;
        seenConfinementKeys.add(key);
        confinementCoverages = [
          prepareConfinementCoverage(
            encoder, ctx, key, conf.rings, conf.antiAliased, conf.feather ?? 0,
            layer.width ?? 1, layer.height ?? 1, scale,
          ).createView(),
        ];
      }

      const prepopulated =
        renderer.prepareTransient?.(encoder, vectorCtx, {
          ...baseVectorArgs,
          confinementCoverages,
          targetTexture: transient.texture,
        }) ?? false;

      const vectorPass = encoder.beginRenderPass({
        label: `Vector Pass (${layer.id})`,
        colorAttachments: [
          {
            view: transient.texture.createView(),
            clearValue: CLEAR_COLOR,
            loadOp: prepopulated ? 'load' : 'clear',
            storeOp: 'store',
          },
        ],
        timestampWrites: ctx.gpuTimer?.pass(`vector(${source.renderer})`),
      });
      // Viewport = the VALID content rect; the pooled texture may be POT-larger, and
      // downstream sampling is bounded to [0, maxU]×[0, maxV].
      vectorPass.setViewport(0, 0, reqW, reqH, 0, 1);
      // Density = the transient's physical texels per logical px. Resolution-
      // DEPENDENT strategies read it: the text glyph atlas rasterization band,
      // and the SDF analytic rect solver (L1 — it integrates coverage over one
      // PHYSICAL texel cell, so it must know the cell's logical size). The
      // stroke ribbon and the remaining SDF shapes stay smoothstep/fwidth.
      renderer.render(vectorPass, vectorCtx, {
        ...baseVectorArgs,
        confinementCoverages,
      });
      vectorPass.end();

      // Stroked faces with distinct fill/edge colours use STRAIGHT_OVER_BLEND
      // in FaceRenderer, which leaves outer AA pixels over transparent backdrop
      // premultiplied (`rgb * a`). Un-premultiply back to straight alpha so
      // EdgeFeatherPass never restores darkened RGB along the outer stroke edge.
      if (source.renderer === 'face') {
        const { fillColor, edgeColor } = source.face;
        const isStrokedFace =
          edgeColor !== null &&
          fillColor[3] > 0 &&
          (edgeColor[0] !== fillColor[0] ||
            edgeColor[1] !== fillColor[1] ||
            edgeColor[2] !== fillColor[2] ||
            edgeColor[3] !== fillColor[3]);
        if (isStrokedFace) {
          const unprem = acquireFilterTransient(
            ctx,
            layer.id,
            'face-unprem',
            { width: reqW, height: reqH },
          );
          const bindGroup = device.createBindGroup({
            layout: pipelineCache.getFaceUnpremultiplyBindGroupLayout(workingFormat),
            label: `Face Unpremultiply BindGroup (${layer.id})`,
            entries: [
              { binding: 0, resource: transient.view },
              { binding: 1, resource: unprem.view },
            ],
          });
          const unpremPass = encoder.beginComputePass({
            label: `Face Unpremultiply (${layer.id})`,
          });
          unpremPass.setPipeline(pipelineCache.getFaceUnpremultiplyPipeline(workingFormat));
          unpremPass.setBindGroup(0, bindGroup);
          unpremPass.dispatchWorkgroups(
            Math.ceil(reqW / FACE_UNPREMULTIPLY_WORKGROUP),
            Math.ceil(reqH / FACE_UNPREMULTIPLY_WORKGROUP),
            1,
          );
          unpremPass.end();
          encoder.copyTextureToTexture(
            { texture: unprem.texture },
            { texture: transient.texture },
            [reqW, reqH, 1],
          );
        }
      }

      // Strategy post pass (optional): runs on the FINISHED transient — after
      // the render pass above has ended (and after the face un-premultiply,
      // which owns the same slot for `face`), before the raster is published
      // below. A compute-based modulation over the accumulated result (the
      // dab wet-edges rim pass is the current consumer) — the hook fires for
      // every dispatch of the source (export full re-stamp, live incremental,
      // full-restamp escape hatch), always AFTER the original accumulation,
      // so the modulation recomputes from the same unmodulated input each
      // time and never compounds. A cached transient skips this whole branch
      // (cache hits never re-rasterize), and the cache only admits stroke/sdf
      // — which never declare a post pass.
      renderer.encodePostPass?.(encoder, vectorCtx, {
        ...baseVectorArgs,
        confinementCoverages,
        targetTexture: transient.texture,
        targetView: transient.view,
        workingFormat,
      });

      // Publish the fresh raster for the next frame. Admission is
      // unconditional (see the cache module: eviction never refuses the
      // newest entry, it only ages out old ones).
      if (cacheKey) {
        vectorRasterCache.store(device, cacheKey, transient, workingFormat);
      }
    }

    // The strategy resolved colour AND domain: straight-alpha working-gamut linear light.
    // The transient covers the layer's FULL logical extent with its origin at
    // texel (0,0), so the visible content is the crop sub-rect scaled by the
    // transient's texels-per-logical density (full texture when there is no
    // crop). Declared HERE in transient texels — the effect prepass rings this
    // rect and never re-derives crop semantics itself. Same density formula the
    // effect prepass derives (`texture.width / logical width`), so the two
    // stages cannot drift.
    const vectorDensity = reqW / Math.max(1, layer.width ?? reqW);
    const vectorContentRect = layer.crop
      ? { x: layer.crop.x * vectorDensity, y: layer.crop.y * vectorDensity, w: layer.crop.w * vectorDensity, h: layer.crop.h * vectorDensity }
      : { x: 0, y: 0, w: transient.width, h: transient.height };
    const vectorSource: PreparedSource = {
      texture: transient,
      suppressAdjust: false,
      vectorTransient: true,
      sourceIsLinear: true,
      sourceIsWorkingGamut: true,
      sourceIntentApplied: true,
      contentRectInTexture: vectorContentRect,
    };

    if (!filtered) {
      out.set(layer.id, vectorSource);
      continue;
    }

    // Masked-filter-only layer (business stages or maskless adjustment blur):
    // the masked spine owns that work downstream — keep the vector source
    // verbatim (same pass-through shape an unfiltered raster takes).
    const radii = layer.edgeFeathers;
    if (!radii || radii.length === 0) {
      out.set(layer.id, vectorSource);
      continue;
    }

    // Feather the vector transient in place. The bake is deliberately skipped:
    // the pixels are already linear/working-gamut/intent-applied, so running it
    // would re-decode the grade, and `suppressAdjust` stays false — the
    // compositor applies `layer.adjustStages` inline like any raster.
    const window = resolveFeatherWindow(layer, radii, transient.width, transient.height) ?? undefined;
    const feathered = EdgeFeatherPass.run(
      encoder,
      ctx,
      {
        layer,
        source: transient,
        sourceIsLinear: true,
        radii,
        ...(window ? { window } : {}),
      },
    );
    out.set(layer.id, {
      texture: feathered,
      suppressAdjust: false,
      vectorTransient: true,
      sourceIsLinear: true,
      sourceIsWorkingGamut: true,
      sourceIntentApplied: true,
      // Filtered vector transients rasterize at 1:1 logical density, and a
      // beyondSource feather window expands `feathered` beyond `layer.width`.
      // Stamping `'content-local'` keeps `resolveLayerGeometry` at d=1 so
      // `resolveLayerDprScale` (`feathered.width / layer.width`) cannot
      // squeeze the expanded quad back into the unexpanded bounds.
      contentWindow: window
        ? { x: window.x, y: window.y, w: window.w, h: window.h, basis: 'content-local' as const }
        : undefined,
      // The whole output texture is content (the window origin is texel (0,0)).
      contentRectInTexture: { x: 0, y: 0, w: feathered.width, h: feathered.height },
      // A beyondSource window (the unclamped feather ring of a cropped
      // vector) is REAL visible content — expand the drawn quad to it.
      expandQuadToWindow: window?.beyondSource === true,
    });
  }
  sweepFrozenSelectionNamespace(seenConfinementKeys, 'stroke:');
  if (!ctx.exportViewport) {
    strokeRenderer.sweepLiveCache();
    dabBrushRenderer.sweepLiveCache();
  }
}
