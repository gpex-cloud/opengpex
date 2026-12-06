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
 * AdjustPrePass.ts — Bake a layer's `adjustments` into a transient texture so
 * the filtered-source spine that draws it (prepareEffectSources /
 * prepareMaskedFilterSources, after the edge-feather lane) observes the
 * declared `adjustments → filters` order.
 *
 * ONLY used for layers that carry BOTH adjustments and filters. See
 * `shaders/adjustPre.ts` for the order-contract rationale and
 * `RenderGraph.resolveLayerSourceTexture` for the dispatch decision.
 *
 * OUTPUT CONTRACT — a drop-in replacement for the resident asset:
 *   • same content dimensions (`width`/`height`), so `resolveLayerGeometry` is
 *     unaffected;
 *   • bucket-aware `allocatedWidth/Height`, so `maxU/maxV` stay correct (a pooled
 *     texture is larger than its content — collapsing that ratio would sample unwritten padding);
 *   • STRAIGHT alpha, matching what the resident texture held.
 *
 * @module core/gpu/graph/composite/AdjustPrePass
 */

import type { LayerNode } from '../../scene/Scene';
import type { PipelineCache } from '@opengpex/editor/core/engine/gpu/resources/PipelineCache';
import type { BufferRing } from '@opengpex/editor/core/engine/gpu/resources/BufferRing';
import type { LayerTexture } from '@opengpex/editor/core/engine/gpu/resources/LayerTexture';
import { ADJUST_PRE_UNIFORM_BUFFER_SIZE, packAdjustPreUniform } from '@opengpex/editor/core/engine/gpu/shaders/adjustPre';
import { FILMIC_WHITE_DOMAIN } from '@opengpex/editor/core/engine/color/filmic';
import {
  resolveAdjustBindGroup,
  type ResolveAdjustDeps,
  type AdjustCoverageBinding,
} from '../support/adjustBindGroup';
import { resolveSourceGamutId } from '../support/sourceGamut';
import { resolveSourceRawIntentNibble, resolveSourceRawWhiteDomain } from '../support/sourceIntent';

export interface AdjustPrePassContext {
  readonly device: GPUDevice;
  readonly pipelineCache: PipelineCache;
  readonly bufferRing: BufferRing;
  readonly targetFormat: GPUTextureFormat;
  /** Resolve a resident curves/levels 1D LUT view by lutId. */
  readonly resolveLutView?: (lutId: string) => GPUTextureView | undefined;
  /** Resolve a resident 3D `.cube` LUT view by lutId. */
  readonly resolveLut3dView?: (lutId: string) => GPUTextureView | undefined;
}

export class AdjustPrePass {
  /**
   * Record the bake into `target`. The caller owns the render pass lifetime; this
   * only issues the draw so it can be batched into the surrounding encoder.
   */
  static draw(
    passEncoder: GPURenderPassEncoder,
    ctx: AdjustPrePassContext,
    params: {
      readonly layer: LayerNode;
      readonly source: LayerTexture;
      /**
       * Does `source` already hold linear light? The bake's OUTPUT is always
       * linear, so this only controls whether the sample is decoded first.
       */
      readonly sourceIsLinear?: boolean;
      /**
       * The layer's baked coverage ARRAY (one array layer per confined stage)
       * + its union window. Absent → the chain group binds the default white
       * array and every stage grades the whole layer.
       */
      readonly adjustCoverage?: AdjustCoverageBinding;
      /**
       * Coverage mapping in ASSET pixels: the coverage array
       * is baked over the layer's CONTENT rect while this pass samples the raw
       * (possibly shared, cropped-fragment) asset, so the shader re-maps
       * `am_uv = (uv * assetSize - crop) / content`. Undefined → identity
       * mapping (uncropped layer). Values are `crop × dprScale`-scaled.
       */
      readonly adjRect?: { cropX: number; cropY: number; contentW: number; contentH: number };
      /**
       * DECLARATIVE SOLID colour (working-LINEAR straight alpha): when present
       * the bake ignores the bound texture (the shared 1×1 white formality) and
       * writes the uniform colour instead, with identity normalize flags —
       * the bake output is then the correct straight working-LINEAR constant
       * the filtered-source spine's filter lanes (fx / masked chain) consume.
       */
      readonly solidColor?: readonly [number, number, number, number];
    },
  ): void {
    const { layer, source } = params;
    const { device, pipelineCache, bufferRing } = ctx;

    // Sample only the VALID region of a pooled source (see the maxU/maxV note).
    // ⚠️ SOURCE INVARIANT (current form): `source` may be ANY POT-allocated
    // texture whose `.width/.height` are its CONTENT dims and whose
    // `maxU/maxV` are the valid physical region — the raw resident asset, a
    // pooled bake-target transient, or a preview downsample transient. The
    // retired "always the raw resident asset (exact-size)" assumption no
    // longer holds: transient chains (interactive preview, filter spines) feed
    // power-of-two-allocated textures whose allocated size may exceed content.
    // The shader must therefore normalize its physical uv through `uv_rect`
    // before ANY content-space math (see the UV FRAMES note in
    // shaders/adjustPre.ts). Colour-wise there is still no pipeline override —
    // the bake performs the source→working gamut alignment AND owns the
    // render-intent tone-map itself, and RenderGraph then tells the downstream
    // composite it is already working-gamut with its intent applied.
    // A declarative solid bypasses all of this: its colour is ALREADY
    // working-LINEAR in the working gamut and no intent applies, so the bake runs
    // with identity normalize flags and the shader substitutes the uniform colour.
    const isSolid = params.solidColor !== undefined;
    const gamutId = isSolid ? 0 : resolveSourceGamutId(layer);
    // The bake OWNS the tone-map (always the raw asset's first sample, so no
    // pipeline override here) and must knee with the SAME per-file domain the
    // downstream composite would have used.
    const rawWhiteDomain = isSolid ? undefined : resolveSourceRawWhiteDomain(layer);
    const uniform = packAdjustPreUniform(
      source.maxU,
      source.maxV,
      isSolid ? true : params.sourceIsLinear ?? false,
      gamutId,
      isSolid ? 0 : resolveSourceRawIntentNibble(layer),
      rawWhiteDomain ?? FILMIC_WHITE_DOMAIN,
      params.adjRect,
      { width: source.width, height: source.height },
      params.solidColor,
    );
    const slot = bufferRing.writeSlot(uniform);

    const bindGroup = device.createBindGroup({
      layout: pipelineCache.getAdjustPreBindGroupLayout(),
      label: `Adjust Pre BindGroup (${layer.id})`,
      entries: [
        {
          binding: 0,
          resource: {
            buffer: bufferRing.getBuffer(),
            offset: 0,
            size: ADJUST_PRE_UNIFORM_BUFFER_SIZE,
          },
        },
        // 1:1 bake — nearest vs linear is irrelevant at an exact texel mapping, and
        // the layout demands a filtering sampler, so reuse the shared LUT sampler's
        // sibling: the plain linear sampler.
        { binding: 1, resource: pipelineCache.getLinearSampler() },
        { binding: 2, resource: source.view },
      ],
    });

    const deps: ResolveAdjustDeps = {
      device,
      pipelineCache,
      bufferRing,
      resolveLutView: ctx.resolveLutView,
      resolveLut3dView: ctx.resolveLut3dView,
    };
    const adjust = resolveAdjustBindGroup(deps, layer, false, params.adjustCoverage);

    passEncoder.setPipeline(pipelineCache.getAdjustPrePipeline(ctx.targetFormat));
    passEncoder.setVertexBuffer(0, pipelineCache.getQuadVertexBuffer());
    passEncoder.setBindGroup(0, bindGroup, [slot.offset]);
    passEncoder.setBindGroup(1, adjust.bindGroup, [adjust.offset]);
    passEncoder.draw(6);
  }
}
