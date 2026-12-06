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
 * MaskTintPass.ts — the mask-coverage-tint overlay pass: ONE render pass over
 * the final composited texture that draws a textured quad per active mask
 * desc (`LayerNode.tintOverlays`), washing the mask's painted coverage in its
 * family colour with opacity proportional to the painted weight.
 *
 * CACHE SAFETY CONTRACT (the reason this pass exists as a SEPARATE post-pass):
 * it runs strictly AFTER the composite chain has produced its result and
 * never reads or writes anything the filter/compose caches key on. Folding
 * the tint into the masked-filter compose would flip the chain's output key
 * on every gate flip (re-running the whole Gaussian chain); folding it into
 * the layer composite would pollute the composite cache signatures. As an
 * independent pass with `loadOp: 'load'`, a gate flip costs exactly one quad
 * draw per desc and ZERO invalidations.
 *
 * TEXTURE ACQUISITION: the descs' `textureKey` is resolved straight through
 * the engine's resident asset registry (the same registry the masked-filter
 * builder reads) — both batch-1 families already keep their textures resident
 * (committed masks by asset id, live stroke scratches under their
 * `fltmask-live:` keys, bitmap records under their own record ids), so the
 * overlay performs ZERO uploads. An unresolved key skips that desc for the
 * frame (correct-but-clear — the same posture as an unresolved mask record).
 *
 * PURE DRAW: no caching, no scene mutation, no state beyond the shared
 * uniform scratch below. Called at most once per frame per composite target.
 *
 * @module core/gpu/graph/composite/MaskTintPass
 */

import type { Scene, LayerNode, MaskCoverageTintDesc } from '../../scene/Scene';
import type { PipelineCache } from '@opengpex/editor/core/engine/gpu/resources/PipelineCache';
import type { BufferRing } from '@opengpex/editor/core/engine/gpu/resources/BufferRing';
import type { LayerTexture } from '@opengpex/editor/core/engine/gpu/resources/LayerTexture';
import {
  packMaskTintUniform,
  packMaskTintFlags,
  MASK_TINT_UNIFORM_BUFFER_SIZE,
  type MaskTintViewport,
} from '@opengpex/editor/core/engine/gpu/shaders/maskTint';
import type { ExportViewport } from '../RenderGraph';

/**
 * The render-facilities context this pass reads. Same shape family as the
 * sibling composite passes' contexts: the pass draws into the caller's
 * already-recorded command encoder using the shared pipeline cache, uniform
 * ring, and resident-asset registry.
 */
export interface MaskTintPassContext {
  readonly device: GPUDevice;
  readonly pipelineCache: PipelineCache;
  readonly bufferRing: BufferRing;
  /** The engine's resident asset registry (assetId/recordId → LayerTexture). */
  readonly assets: Map<string, LayerTexture>;
  /** Target pixel dims (the density- or export-scaled composite extent). */
  readonly frameWidth: number;
  readonly frameHeight: number;
  /** The composite working format this target was rendered in. */
  readonly targetFormat: GPUTextureFormat;
  /**
   * The world-space mapping the composite used (export ROI or interactive
   * density). Absent = the target covers the full document frame 1:1. The
   * tint quads must share this mapping or they would land offset/scaled
   * relative to the composited pixels beneath them.
   */
  readonly exportViewport?: ExportViewport;
}

/**
 * Reusable scratch for uniform packing. MODULE-LEVEL mutable, shared by every
 * call — safe under the strictly single-threaded synchronous render path (each
 * call packs + copies into the BufferRing before the next runs; the same
 * discipline as CompositePass's scratch).
 */
const uniformData = new Float32Array(MASK_TINT_UNIFORM_BUFFER_SIZE / 4);
const uniformUintView = new Uint32Array(uniformData.buffer);

/**
 * Whether ANY node in the scene carries tint overlays this frame. The render
 * graph gates the pass mount on this so a closed gate records no extra render
 * pass at all (absent field ⇒ false ⇒ zero cost).
 */
export function hasAnyTintDesc(scene: Scene): boolean {
  for (const layer of scene.layers) {
    if (layer.tintOverlays && layer.tintOverlays.length > 0) return true;
  }
  return false;
}

/** Total desc count across the scene (diagnostics only). */
function countTintDescs(scene: Scene): number {
  let n = 0;
  for (const layer of scene.layers) {
    if (layer.tintOverlays) n += layer.tintOverlays.length;
  }
  return n;
}

export class MaskTintPass {
  /**
   * Draw every tint desc of the scene onto `target` in one render pass.
   * Records draws into the caller's command encoder (the caller submits).
   * Skips descs whose resident texture is unresolved or whose bounds rect is
   * empty; a scene with zero drawable descs opens no pass at all.
   */
  static drawScene(
    commandEncoder: GPUCommandEncoder,
    target: LayerTexture,
    scene: Scene,
    ctx: MaskTintPassContext,
  ): void {
    // Collect the drawable (node, desc) pairs first so a fully-empty pass
    // (gate off downstream, every texture unresolved) never opens a render
    // pass on the encoder.
    const draws: Array<{ node: LayerNode; desc: MaskCoverageTintDesc }> = [];
    for (const node of scene.layers) {
      for (const desc of node.tintOverlays ?? []) {
        if (!(desc.boundsLocal.w > 0) || !(desc.boundsLocal.h > 0)) continue;
        if (!ctx.assets.get(desc.textureKey)) continue;
        draws.push({ node, desc });
      }
    }
    if (draws.length === 0) return;

    // The world rect the target covers — the SAME mapping the composite used,
    // folded into each draw's packed matrix (export/ROI and interactive
    // density aware; absent = full document frame 1:1).
    const ev = ctx.exportViewport;
    const viewport: MaskTintViewport = {
      x: ev?.sourceRect ? ev.sourceRect[0] : 0,
      y: ev?.sourceRect ? ev.sourceRect[1] : 0,
      w: ev?.sourceRect ? ev.sourceRect[2] : ctx.frameWidth,
      h: ev?.sourceRect ? ev.sourceRect[3] : ctx.frameHeight,
    };

    const renderPass = commandEncoder.beginRenderPass({
      label: `Mask Tint Pass (${draws.length}/${countTintDescs(scene)} descs)`,
      colorAttachments: [
        {
          view: target.texture.createView(),
          // Load + store: the composite result beneath is meaningful content;
          // this pass only accumulates the wash on top of it.
          loadOp: 'load',
          storeOp: 'store',
        },
      ],
    });
    renderPass.setViewport(0, 0, ctx.frameWidth, ctx.frameHeight, 0, 1);

    const pipeline = ctx.pipelineCache.getMaskTintPipeline(ctx.targetFormat);
    const sampler = ctx.pipelineCache.getLinearSampler();
    const layout = ctx.pipelineCache.getMaskTintBindGroupLayout();

    renderPass.setPipeline(pipeline);
    renderPass.setVertexBuffer(0, ctx.pipelineCache.getQuadVertexBuffer());

    for (const { node, desc } of draws) {
      packMaskTintUniform(
        uniformData,
        uniformUintView,
        scene.view.transform,
        node.transform,
        desc.boundsLocal,
        desc.color,
        desc.opacity,
        packMaskTintFlags({
          useAlphaChannel: desc.weightChannel === '.a',
          invertWeight: desc.invertWeight === true,
          hard: desc.hard === true,
        }),
        viewport,
      );
      const slot = ctx.bufferRing.writeSlot(uniformData);
      const bindGroup = ctx.device.createBindGroup({
        layout,
        entries: [
          {
            binding: 0,
            resource: {
              buffer: ctx.bufferRing.getBuffer(),
              offset: 0,
              size: MASK_TINT_UNIFORM_BUFFER_SIZE,
            },
          },
          { binding: 1, resource: sampler },
          { binding: 2, resource: ctx.assets.get(desc.textureKey)!.view },
        ],
        label: `Mask Tint BindGroup (${node.id}/${desc.maskId})`,
      });
      // One quad per desc, uniforms addressed through the ring slot's dynamic
      // offset (the same per-draw discipline as the layer compositor).
      renderPass.setBindGroup(0, bindGroup, [slot.offset]);
      renderPass.draw(6);
    }

    renderPass.end();
  }
}
