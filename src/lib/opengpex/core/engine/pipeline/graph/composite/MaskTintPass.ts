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
 * MaskTintPass.ts — the mask-coverage-tint overlay pass: ONE textured-quad
 * draw per active mask desc (`LayerNode.tintOverlays`), washing the mask's
 * painted coverage in its family colour with opacity proportional to the
 * painted weight.
 *
 * MOUNT POINT — PRESENT TIME (the load-bearing placement decision): the draws
 * land in the swapchain render pass right after the ViewPass quad
 * (`RenderGraph.present`). This is what makes the overlay a true present-time
 * dispatch:
 *
 *   • The composite textures are PERSISTENT CACHES keyed on the composite
 *     signature, and `tintOverlays` is deliberately excluded from that
 *     signature (a gate flip changes no composited pixel). A pass mounted
 *     inside the composite would therefore run only on the rare frames where
 *     an unrelated edit re-composites — a gate flip would repaint NOTHING —
 *     and its wash would BAKE into the cached texture, lingering stale after
 *     the gate closes. Drawing at present time gives the exact contract the
 *     volatile tint station is built around: every frame re-presents the
 *     cached composite, so a gate flip costs one quad draw per desc on the
 *     NEXT present and zero cache invalidations, and a closed gate is simply
 *     a frame where the draws never get recorded.
 *
 *   • The composite texture presented may be the full-document density bake,
 *     a below-cache seed copy, or a zoom ROI sub-rect — all of them reach the
 *     screen through the same ViewPass mapping (`camera ∘ placement`). The
 *     tint geometry is DOCUMENT space (`camera ∘ layer`), so it lands on the
 *     same screen positions under every one of those channels with no
 *     per-channel cases.
 *
 *   • Exports and CPU readback never call `present`, so the editor-only tint
 *     cannot leak into rendered files by construction.
 *
 * SCREEN-SPACE PARITY: the packed matrix is `scene.view.transform ∘
 * layer.transform` — the same camera fold `composeViewMatrix` applies — NDC'd
 * against the swapchain pixel extent (`view.target`). See
 * `shaders/maskTint.packMaskTintUniform` and the parity oracle test.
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
 * uniform scratch below. Called at most once per present.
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
} from '@opengpex/editor/core/engine/gpu/shaders/maskTint';

/**
 * The present-facilities context this pass reads. Same shape family as the
 * sibling present passes' contexts: the pass draws into the CALLER'S already
 * open render pass (the swapchain pass the ViewPass just blitted into) using
 * the shared pipeline cache, uniform ring, and resident-asset registry.
 */
export interface MaskTintPassContext {
  readonly device: GPUDevice;
  readonly pipelineCache: PipelineCache;
  readonly bufferRing: BufferRing;
  /** Narrow per-key resolver over the resident asset registry (assetId/
   * recordId → LayerTexture) — the same capability shape as the contexts'
   * `getAssetEpoch` field. The pass never enumerates assets, so it holds a
   * function instead of the registry's whole map. */
  readonly getAsset: (assetId: string) => LayerTexture | undefined;
  /** The draw target's pixel dims (the swapchain buffer size). */
  readonly targetWidth: number;
  readonly targetHeight: number;
  /** The swapchain format the pipeline was created for. */
  readonly targetFormat: GPUTextureFormat;
  /**
   * Whether the draw target holds DISPLAY-ENCODED colour. The swapchain does
   * in both variants (SDR `bgra8unorm` and HDR `rgba16float` — the view pass
   * owns the terminal encode, see `shaders/view.ts`), so the present-space
   * mount always packs the encode flag; a linear float composite target would
   * not. Selects the fragment's terminal-encode branch.
   */
  readonly encodedTarget: boolean;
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
 * Whether ANY node in the scene carries tint overlays this frame. The present
 * path gates the pass on this so a closed gate records no extra draw at all
 * (absent field ⇒ false ⇒ zero cost).
 */
export function hasAnyTintDesc(scene: Scene): boolean {
  for (const layer of scene.layers) {
    if (layer.tintOverlays && layer.tintOverlays.length > 0) return true;
  }
  return false;
}

export class MaskTintPass {
  /**
   * Record every tint desc of the scene into the caller's OPEN render pass
   * (the swapchain pass, after the ViewPass draw). Skips descs whose resident
   * texture is unresolved or whose bounds rect is empty; a scene with zero
   * drawable descs records nothing at all.
   */
  static drawScene(
    renderPass: GPURenderPassEncoder,
    scene: Scene,
    ctx: MaskTintPassContext,
  ): void {
    // Collect the drawable (node, desc) pairs first so a fully-empty gate
    // (no descs, or every texture unresolved) records zero pipeline/buffer
    // state changes on the pass.
    const draws: Array<{ node: LayerNode; desc: MaskCoverageTintDesc }> = [];
    for (const node of scene.layers) {
      for (const desc of node.tintOverlays ?? []) {
        if (!(desc.boundsLocal.w > 0) || !(desc.boundsLocal.h > 0)) continue;
        if (!ctx.getAsset(desc.textureKey)) continue;
        draws.push({ node, desc });
      }
    }
    if (draws.length === 0) return;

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
          // Swapchain targets hold display-encoded pixels — the fragment must
          // terminal-encode the wash by the view pass's own OETF (see the
          // shader contract). Only a linear composite target would clear this.
          encodeSrgb: ctx.encodedTarget,
        }),
        // The NDC basis is the swapchain pixel extent: world coords here are
        // SCREEN pixels (the packed camera∘layer matrix produces them), and
        // the target spans exactly [0..targetWidth] × [0..targetHeight].
        { x: 0, y: 0, w: ctx.targetWidth, h: ctx.targetHeight },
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
          { binding: 2, resource: ctx.getAsset(desc.textureKey)!.view },
        ],
        label: `Mask Tint BindGroup (${node.id}/${desc.maskId})`,
      });
      // One quad per desc, uniforms addressed through the ring slot's dynamic
      // offset (the same per-draw discipline as the layer compositor).
      renderPass.setBindGroup(0, bindGroup, [slot.offset]);
      renderPass.draw(6);
    }
  }
}
