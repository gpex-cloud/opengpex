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
 * filterDispatch.ts — NEUTRAL dispatch primitives shared by the filter-family
 * Pass classes (`FilterPass`, `MaskedFilterPass`).
 *
 * WHY THIS MODULE EXISTS: the whole-layer filter executor and the masked
 * pixel-filter executor are deliberately ORTHOGONAL — neither imports the
 * other, so the legacy executor can be deleted at unification without touching
 * the masked one. What they genuinely share lives here as ownerless primitives
 * both Pass files import (the transient usage bits, the windowed-transient
 * acquisition and the windowed separable-Gaussian dispatch). Each function
 * declares its OWN minimal structural parameter shape — the exact render
 * facilities its body reads — instead of a shared context interface, so every
 * caller (each Pass owns its own context type) satisfies it by plain
 * structural typing. This module must never import from a Pass file: a shared
 * primitive that grows a Pass dependency has outgrown this module.
 *
 * CONVENTIONS PRESERVED VERBATIM from the legacy executor (they are load-bearing,
 * not cosmetic):
 *   • `FILTER_TRANSIENT_USAGE` — TexturePool buckets on usage, so every
 *     transient here lands in its own STORAGE_BINDING bucket;
 *   • the resident-slot key prefix `filter:` — engine-owned resident transients
 *     are keyed by it across frames (pinned by the legacy executor's tests);
 *   • the dispatch labels `Gaussian ${label} (${layerId})` — the orchestration
 *     tests assert pass order through them.
 *
 * @module core/engine/pipeline/graph/composite/filterDispatch
 */

import type { LayerNode } from '../../scene/Scene';
import type { PipelineCache } from '@opengpex/editor/core/engine/gpu/resources/PipelineCache';
import type { BufferRing } from '@opengpex/editor/core/engine/gpu/resources/BufferRing';
import type { TexturePool } from '@opengpex/editor/core/engine/gpu/resources/TexturePool';
import { LayerTexture } from '@opengpex/editor/core/engine/gpu/resources/LayerTexture';
import { snapToPowerOfTwo } from '@opengpex/editor/core/engine/gpu/resources/TexturePool';
import { isOversizedTransient } from '@opengpex/editor/core/engine/gpu/resources/oversizedTransient';
import type { ResidentTransientDesc } from '@opengpex/editor/core/engine/gpu/resources/ResidentTransientCache';
import { GPUTextureUsage } from '@opengpex/editor/core/engine/gpu/constants';
import {
  packGaussianUniform,
  GAUSS_UNIFORM_BUFFER_SIZE,
  GAUSS_WORKGROUP_SIZE,
  GAUSS_AXIS_HORIZONTAL,
} from '@opengpex/editor/core/engine/gpu/shaders/gaussian';

/** Usage every filter-family transient needs: sampled, compute-written, copyable. */
export const FILTER_TRANSIENT_USAGE =
  GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC;

/**
 * A convolution window rect in SOURCE-texture texels. Structurally the legacy
 * `FilterWindow` minus the policy fields the raw dispatch never reads (the
 * optional `beyondSource` marker only steers the CALLER's flag choices), so
 * both Pass files can share this primitive without importing each other's
 * types — a `FilterWindow` is assignable here by plain structural typing.
 */
export interface GaussianWindowRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/**
 * Acquire a window-sized filter transient, registering it in `scratch` for
 * post-submit release. The pooled texture may be LARGER (power-of-two bucket),
 * so the wrapper carries both the content and allocated dimensions.
 *
 * OVERSIZED BYPASS: a transient whose POT-snapped extent exceeds the pool ladder
 * ceiling (4096) must not enter the pool — a single rgba16float block at that size
 * is ≥128 MiB, so a blur's ping+pong release pair trips `evictOldest` EVERY frame
 * and the next frame re-runs `createTexture` (the exact churn the pool exists to
 * prevent; see oversizedTransient.ts). Mirrors RenderGraph's ping-pong routing:
 *   • render path (resident provider present) → engine-owned exact-size slot,
 *     reused in place across frames; NOT pushed to `scratch` (releasing it would
 *     destroy the resident slot).
 *   • export path (no provider) → one-shot EXACT-size texture, pushed to
 *     `scratch` (post-submit `release` destroys the untracked texture; exact
 *     size also avoids the POT ladder's up-to-4× area waste).
 */
export function acquireFilterTransient(
  ctx: {
    readonly device: GPUDevice;
    readonly texturePool: TexturePool;
    readonly workingFormat: 'rgba16float' | 'rgba32float';
    /** Transients are appended here; the caller releases them after submit. */
    readonly scratch: GPUTexture[];
    /**
     * Engine-owned resident-transient provider (render path only; undefined on
     * export). Oversized transients that bypass the POT pool reuse resident
     * slots through it instead of churning `createTexture` every frame.
     */
    readonly acquireResidentTransient?: (
      key: string,
      desc: ResidentTransientDesc,
    ) => GPUTexture;
  },
  layerId: string,
  slot: string,
  content: { readonly width: number; readonly height: number },
): LayerTexture {
  if (isOversizedTransient(content.width, content.height)) {
    const desc: ResidentTransientDesc = {
      width: content.width,
      height: content.height,
      format: ctx.workingFormat,
      usage: FILTER_TRANSIENT_USAGE,
      label: `FilterPass Oversized Transient (${layerId} ${slot})`,
    };
    const texture = ctx.acquireResidentTransient
      ? ctx.acquireResidentTransient(`filter:${layerId}:${slot}`, desc)
      : ctx.device.createTexture({ size: [content.width, content.height, 1], format: ctx.workingFormat, usage: FILTER_TRANSIENT_USAGE, label: desc.label });
    if (!ctx.acquireResidentTransient) ctx.scratch.push(texture);
    // Exact-size ⇒ allocated == content.
    return new LayerTexture({
      texture,
      width: content.width,
      height: content.height,
      allocatedWidth: content.width,
      allocatedHeight: content.height,
      format: ctx.workingFormat,
    });
  }
  const texture = ctx.texturePool.acquire({
    width: content.width,
    height: content.height,
    format: ctx.workingFormat,
    // MUST be explicit: the pool default lacks STORAGE_BINDING (and would land in
    // the render-attachment bucket) — see the module header.
    usage: FILTER_TRANSIENT_USAGE,
    // Historical pool label, kept stable for diagnostics continuity.
    label: 'FilterPass Transient',
  });
  ctx.scratch.push(texture);
  return new LayerTexture({
    texture,
    width: content.width,
    height: content.height,
    allocatedWidth: snapToPowerOfTwo(content.width),
    allocatedHeight: snapToPowerOfTwo(content.height),
    format: ctx.workingFormat,
  });
}

/**
 * Record ONE 1D Gaussian pass (windowed H or V) — the separable-Gaussian
 * primitive the whole-layer chain and the masked-filter stages both record.
 *
 * ALPHA / COLOUR contract (enforced by the caller's flag packing): the H pass
 * decodes + premultiplies on load, the V pass un-premultiplies on store, so
 * the convolution runs in premultiplied LINEAR space while inputs and outputs
 * stay straight.
 */
export function dispatchGaussian(
  encoder: GPUCommandEncoder,
  ctx: {
    readonly device: GPUDevice;
    readonly pipelineCache: PipelineCache;
    readonly bufferRing: BufferRing;
    readonly workingFormat: 'rgba16float' | 'rgba32float';
  },
  layer: Pick<LayerNode, 'id'>,
  p: {
    src: LayerTexture;
    dst: LayerTexture;
    sigma: number;
    axis: number;
    flags: number;
    label: string;
    /** WINDOWED convolution: output rect (src texel space). Undefined → full. */
    win?: GaussianWindowRect;
    /** The source is the FULL texture with the window at this offset inside it. */
    srcOrigin?: { readonly x: number; readonly y: number };
  },
): void {
  const { device, pipelineCache, bufferRing } = ctx;
  // Output (window) dims; `dims` un-windowed == src dims (historical behaviour).
  const width = p.win?.w ?? p.src.width;
  const height = p.win?.h ?? p.src.height;

  // Windowed: the source may be the FULL texture with the window at srcOrigin.
  const uniform = packGaussianUniform(
    p.sigma,
    width,
    height,
    p.axis,
    p.flags,
    p.win
      ? {
          width: p.src.width,
          height: p.src.height,
          originX: p.srcOrigin?.x ?? 0,
          originY: p.srcOrigin?.y ?? 0,
        }
      : undefined,
  );
  const slot = bufferRing.writeSlot(uniform);

  const bindGroup = device.createBindGroup({
    layout: pipelineCache.getFilterBindGroupLayout(ctx.workingFormat),
    label: `Gaussian ${p.label} BindGroup (${layer.id})`,
    entries: [
      {
        binding: 0,
        resource: {
          buffer: bufferRing.getBuffer(),
          offset: 0,
          size: GAUSS_UNIFORM_BUFFER_SIZE,
        },
      },
      { binding: 1, resource: p.src.view },
      { binding: 2, resource: p.dst.view },
    ],
  });

  const pass = encoder.beginComputePass({ label: `Gaussian ${p.label} (${layer.id})` });
  pass.setPipeline(pipelineCache.getGaussianPipeline(ctx.workingFormat));
  pass.setBindGroup(0, bindGroup, [slot.offset]);
  // One workgroup covers GAUSS_WORKGROUP_SIZE pixels along the FILTERED axis; the
  // y dimension enumerates the lines perpendicular to it (workgroup tiling).
  const axisLen = p.axis === GAUSS_AXIS_HORIZONTAL ? width : height;
  const lineCount = p.axis === GAUSS_AXIS_HORIZONTAL ? height : width;
  pass.dispatchWorkgroups(Math.ceil(axisLen / GAUSS_WORKGROUP_SIZE), lineCount, 1);
  pass.end();
}
