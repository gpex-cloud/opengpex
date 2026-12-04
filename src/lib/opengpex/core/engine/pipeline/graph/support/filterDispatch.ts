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
 * Pass classes (`FilterPass`, `MaskedFilterPass`, `EdgeFeatherPass`).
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
 * @module core/engine/pipeline/graph/support/filterDispatch
 */

import type { FilterDesc, LayerNode } from '../../scene/Scene';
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
  gaussianKernelRadius,
  GAUSS_UNIFORM_BUFFER_SIZE,
  GAUSS_WORKGROUP_SIZE,
  GAUSS_AXIS_HORIZONTAL,
  GAUSS_AXIS_VERTICAL,
  GAUSS_FLAG_PREMULTIPLY_ON_LOAD,
  GAUSS_FLAG_UNPREMULTIPLY_ON_STORE,
  GAUSS_FLAG_SRC_LINEAR,
  FEATHER_COMBINE_WORKGROUP,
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

/** A convolution window in SOURCE-TEXTURE texels (physical asset space). */
export interface FilterWindow {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  /**
   * The window extends BEYOND the source texture bounds (negative origin
   * and/or past the far edge). Only the alphaFeather route produces this: its
   * feathered alpha ramp must land on real output texels OUTSIDE the baked
   * fragment's tight bbox, so the window may not be clamped to the source.
   * The first dispatch then samples the source with transparent-zero
   * out-of-bounds semantics (`GAUSS_FLAG_SRC_ZERO_OOB`) instead of
   * clamp-to-edge, and the compositor expands the drawn quad to the whole
   * window (`expandQuadToWindow`) so the soft ring is actually visible.
   */
  readonly beyondSource?: boolean;
}

/** Is a single descriptor a real (non-identity) operation? */
export function isEffectiveFilter(desc: FilterDesc): boolean {
  switch (desc.kind) {
    case 'gaussianBlur':
      return gaussianKernelRadius(desc.radius) > 0;
    case 'alphaFeather':
      // Same σ semantics as blur: radius ≤ 0 is an identity no-op.
      return gaussianKernelRadius(desc.radius) > 0;
    // convolve / pixelate have no state source yet (no UI writes them), so they
    // are inert. The dispatch below throws if one ever arrives, rather than
    // silently dropping it.
    default:
      return false;
  }
}

/**
 * Derive the WINDOWED-CONVOLUTION rectangle for a filtered layer, or
 * `undefined` when the filter must run over the whole source (no crop →
 * un-windowed, the historical behaviour).
 *
 * WHY A WINDOW AT ALL: fragments share their source ASSET with the origin layer
 * (`SceneAssembler` keys resident textures by assetId), and `layer.crop` is the
 * only thing that narrows what is VISIBLE. Without a window, a 100×100 fragment
 * of a 6000×4000 photo pays the full 24-megapixel convolution. The window is the
 * crop expanded by the kernel reach (`ceil(3σ)`, the largest radius across all
 * effective filters) and clamped to the source bounds — so every texel INSIDE
 * the crop still receives its full kernel support from real source texels and
 * the windowed result is BIT-IDENTICAL to the full-asset convolution there.
 *
 * Units: `layer.crop` is logical px while the source texture is physical
 * (`dprScale` baked bitmaps), so the crop is scaled by `dpr` and the kernel
 * reach is divided back out, keeping the halo measured in real texels.
 */
export function resolveFilterWindow(
  layer: LayerNode,
  srcWidth: number,
  srcHeight: number,
): FilterWindow | undefined {
  if (!layer.crop) return undefined;
  const filters = (layer.filters ?? []).filter(isEffectiveFilter);
  if (filters.length === 0) return undefined;

  // Largest kernel reach across the chain, in LOGICAL px (σ is a logical-slider
  // value; the dispatch applies it to physical texels, so the halo in logical
  // units is reach / dpr).
  const dpr = layer.dprScale && layer.dprScale > 0 ? layer.dprScale : 1;
  let reachLogical = 0;
  for (const f of filters) {
    if (f.kind === 'gaussianBlur' || f.kind === 'alphaFeather') {
      reachLogical = Math.max(reachLogical, gaussianKernelRadius(f.radius) / dpr);
    }
  }

  // alphaFeather on a cropped (fragment) layer: the feathered alpha ramp decays
  // OUTWARD past the fragment's baked alpha extent, so the window must keep the
  // kernel reach on every side WITHOUT clamping to the source bounds — a clamp
  // would leave the fade nowhere to land and hard-cut it at the fragment bbox
  // (the tight-trim case, where crop == the baked texture exactly). Out-of-range
  // source reads are handled downstream: the first dispatch samples with
  // transparent-zero OOB semantics (`GAUSS_FLAG_SRC_ZERO_OOB`), and the window
  // is marked `beyondSource` so the compositor expands the drawn quad to it.
  // Blur-only layers keep the clamped window: a blur never draws outside the
  // crop, so its halo needs no visible ring and clamping preserves the
  // historical bit-exact windowed contract.
  const hasFeather = filters.some((f) => f.kind === 'alphaFeather');
  if (hasFeather) {
    const d = dpr;
    const x0 = Math.floor(layer.crop.x * d - reachLogical);
    const y0 = Math.floor(layer.crop.y * d - reachLogical);
    const x1 = Math.ceil((layer.crop.x + layer.crop.w) * d + reachLogical);
    const y1 = Math.ceil((layer.crop.y + layer.crop.h) * d + reachLogical);
    const w = x1 - x0;
    const h = y1 - y0;
    if (w <= 0 || h <= 0) return undefined;
    return {
      x: x0,
      y: y0,
      w,
      h,
      beyondSource: x0 < 0 || y0 < 0 || x1 > srcWidth || y1 > srcHeight,
    };
  }

  // Expand + clamp, in source texels. Rounded OUTWARD so the window always
  // contains at least the full kernel support for every crop texel.
  const x0 = Math.max(0, Math.floor(layer.crop.x - reachLogical));
  const y0 = Math.max(0, Math.floor(layer.crop.y - reachLogical));
  const x1 = Math.min(srcWidth, Math.ceil(layer.crop.x + layer.crop.w + reachLogical));
  const y1 = Math.min(srcHeight, Math.ceil(layer.crop.y + layer.crop.h + reachLogical));
  const w = x1 - x0;
  const h = y1 - y0;
  if (w <= 0 || h <= 0) return undefined;
  return { x: x0, y: y0, w, h };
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
 * Acquire a window-sized effect-output transient (the EffectStrokePass /
 * EffectShadowPass shared tail): oversized extents bypass the POT pool into an
 * engine-owned resident slot, everything else comes from the pool with
 * power-of-two allocation metadata. The two effect passes used to carry
 * byte-identical copies of this — one drift and their outputs diverge.
 */
export function acquireEffectOutputTransient(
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
  slotKey: string,
  width: number,
  height: number,
): LayerTexture {
  if (isOversizedTransient(width, height)) {
    const desc: ResidentTransientDesc = {
      width,
      height,
      format: ctx.workingFormat,
      usage: FILTER_TRANSIENT_USAGE,
      label: `Effect Output Oversized Transient (${layerId} ${slotKey})`,
    };
    const raw = ctx.acquireResidentTransient
      ? ctx.acquireResidentTransient(`effect:${layerId}:${slotKey}`, desc)
      : ctx.device.createTexture({ size: [width, height, 1], format: ctx.workingFormat, usage: FILTER_TRANSIENT_USAGE, label: desc.label });
    if (!ctx.acquireResidentTransient) ctx.scratch.push(raw);
    return new LayerTexture({
      texture: raw,
      width,
      height,
      allocatedWidth: width,
      allocatedHeight: height,
      format: ctx.workingFormat,
    });
  }
  const raw = ctx.texturePool.acquire({
    width,
    height,
    format: ctx.workingFormat,
    usage: FILTER_TRANSIENT_USAGE,
    label: `Effect Output (${layerId} ${slotKey})`,
  });
  ctx.scratch.push(raw);
  return new LayerTexture({
    texture: raw,
    width,
    height,
    allocatedWidth: snapToPowerOfTwo(width),
    allocatedHeight: snapToPowerOfTwo(height),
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

/**
 * Separable Gaussian: two compute dispatches (H then V) through one transient.
 * Public (not `private`) because the SHADOW effect prepass (A8 P5) blurs the
 * content silhouette through this exact premultiply pipeline before its
 * compose dispatch — one blur implementation, two consumers.
 *
 * ALPHA: premultiply on the FIRST pass's load and un-premultiply on the LAST
 * pass's store, so the convolution runs entirely in premultiplied space (no dark
 * halo at alpha edges) while the input AND output stay STRAIGHT — matching the
 * resident-texture convention every other pass assumes.
 *
 * COLOUR SPACE: pass H decodes sRGB→linear unless `sourceIsLinear`, so the
 * convolution is physically correct. Pass V ALWAYS sets
 * `GAUSS_FLAG_SRC_LINEAR` because its input is pass H's linear output — decoding
 * twice would darken the result. The returned texture holds LINEAR light.
 */
export function gaussianBlur(
  encoder: GPUCommandEncoder,
  ctx: {
    readonly device: GPUDevice;
    readonly pipelineCache: PipelineCache;
    readonly bufferRing: BufferRing;
    readonly texturePool: TexturePool;
    readonly workingFormat: 'rgba16float' | 'rgba32float';
    /** Transients are appended here; the caller releases them after submit. */
    readonly scratch: GPUTexture[];
    /**
     * Engine-owned resident-transient provider (render path only; undefined on
     * export). Oversized transients that bypass the POT pool reuse resident slots
     * through it instead of churning `createTexture` every frame — the SAME
     * bypass the full-canvas ping-pong buffers already take in RenderGraph.
     */
    readonly acquireResidentTransient?: (
      key: string,
      desc: ResidentTransientDesc,
    ) => GPUTexture;
  },
  layer: Pick<LayerNode, 'id'>,
  source: LayerTexture,
  sigma: number,
  sourceIsLinear: boolean,
  win?: FilterWindow,
  srcOrigin?: { readonly x: number; readonly y: number },
  /** Extra first-dispatch flag bits (transparent-zero OOB when beyondSource). */
  srcFlagBits = 0,
): LayerTexture {
  const ping = acquireFilterTransient(ctx, layer.id, 'h', win ? { width: win.w, height: win.h } : source);
  const pong = acquireFilterTransient(ctx, layer.id, 'v', win ? { width: win.w, height: win.h } : source);


  // Pass H: source → ping (decode to linear if needed, then premultiply on load;
  // result stays linear + premultiplied). When windowed, the SOURCE is the full
  // texture with the window at srcOrigin — halo taps read real texels beyond
  // the window.
  dispatchGaussian(encoder, ctx, layer, {
    src: source,
    dst: ping,
    sigma,
    axis: GAUSS_AXIS_HORIZONTAL,
    flags:
      GAUSS_FLAG_PREMULTIPLY_ON_LOAD |
      (sourceIsLinear ? GAUSS_FLAG_SRC_LINEAR : 0) |
      srcFlagBits,
    label: 'H',
    win,
    srcOrigin,
  });

  // Pass V: ping → pong (input is already LINEAR and premultiplied — never decode
  // twice; restore straight alpha on store). ping is window-sized, origin (0,0).
  dispatchGaussian(encoder, ctx, layer, {
    src: ping,
    dst: pong,
    sigma,
    axis: GAUSS_AXIS_VERTICAL,
    flags: GAUSS_FLAG_UNPREMULTIPLY_ON_STORE | GAUSS_FLAG_SRC_LINEAR,
    label: 'V',
    win,
  });


  return pong;
}

/** Record the pointwise alphaFeather COMBINE pass (2D-tiled, 8×8 workgroups). */
export function dispatchFeatherCombine(
  encoder: GPUCommandEncoder,
  ctx: {
    readonly device: GPUDevice;
    readonly pipelineCache: PipelineCache;
    readonly bufferRing: BufferRing;
    readonly workingFormat: 'rgba16float' | 'rgba32float';
  },
  layer: LayerNode,
  p: {
    bleed: LayerTexture;
    orig: LayerTexture;
    dst: LayerTexture;
    sigma: number;
    sourceIsLinear: boolean;
    win?: FilterWindow;
    srcOrigin?: { readonly x: number; readonly y: number };
  },
): void {
  const { device, pipelineCache, bufferRing } = ctx;
  const width = p.bleed.width;
  const height = p.bleed.height;

  // Reuses the Gaussian uniform layout (dims + flags + the windowed source
  // offset are read; weights are packed but ignored by cs_feather_combine).
  // `orig` may be the FULL source with the window at srcOrigin inside it.
  const uniform = packGaussianUniform(
    p.sigma,
    width,
    height,
    GAUSS_AXIS_HORIZONTAL,
    p.sourceIsLinear ? GAUSS_FLAG_SRC_LINEAR : 0,
    p.srcOrigin
      ? {
          width: p.orig.width,
          height: p.orig.height,
          originX: p.srcOrigin.x,
          originY: p.srcOrigin.y,
        }
      : undefined,
  );
  const slot = bufferRing.writeSlot(uniform);

  const bindGroup = device.createBindGroup({
    layout: pipelineCache.getFeatherCombineBindGroupLayout(ctx.workingFormat),
    label: `Feather Combine BindGroup (${layer.id})`,
    entries: [
      {
        binding: 0,
        resource: {
          buffer: bufferRing.getBuffer(),
          offset: 0,
          size: GAUSS_UNIFORM_BUFFER_SIZE,
        },
      },
      { binding: 1, resource: p.bleed.view },
      { binding: 2, resource: p.orig.view },
      { binding: 3, resource: p.dst.view },
    ],
  });

  const pass = encoder.beginComputePass({ label: `Feather Combine (${layer.id})` });
  pass.setPipeline(pipelineCache.getFeatherCombinePipeline(ctx.workingFormat));
  pass.setBindGroup(0, bindGroup, [slot.offset]);
  pass.dispatchWorkgroups(
    Math.ceil(width / FEATHER_COMBINE_WORKGROUP),
    Math.ceil(height / FEATHER_COMBINE_WORKGROUP),
    1,
  );
  pass.end();
}
