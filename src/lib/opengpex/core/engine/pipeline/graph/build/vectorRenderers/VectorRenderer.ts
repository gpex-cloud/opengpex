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
 * VectorRenderer.ts — The vector spine's render-strategy contract (Layer B).
 *
 * A `VectorRenderer` turns an engine-neutral vector source (`VectorParams`, no
 * business model) into coverage/colour inside a pre-cleared offscreen transient.
 * The RenderGraph owns the whole SPINE around it — transient allocation (incl.
 * exportScale supersampling), the architecture-B tail (the transient is consumed
 * downstream as an ordinary straight-alpha raster by `drawLayer`), the edge
 * feather lane, and the STRAIGHT-alpha / working-gamut-linear contract — and
 * dispatches to the strategy named by `source.renderer`.
 *
 * Two strategies are engine built-ins (static union, no runtime registry):
 *   - `SdfRenderer`    — fragment-shader analytic SDF (rounded_rect/ellipse/arrow).
 *   - `StrokeRenderer` — compute-extruded ribbon mesh (logic brush; empty slot).
 *
 * OUTPUT CONTRACT (load-bearing): a strategy MUST write STRAIGHT (un-premultiplied)
 * alpha in WORKING-gamut (ProPhoto RGB) linear light, with REPLACE blend over the
 * caller-cleared transient, and apply NEITHER `layer.opacity` NOR mask — those are
 * the downstream `drawLayer`'s job, exactly as for any raster source.
 *
 * @module core/gpu/graph/build/vectorRenderers/VectorRenderer
 */

import type { PipelineCache } from '@opengpex/editor/core/engine/gpu/resources/PipelineCache';
import type { BufferRing } from '@opengpex/editor/core/engine/gpu/resources/BufferRing';
import type { LayerTexture } from '@opengpex/editor/core/engine/gpu/resources/LayerTexture';
import type { VectorParams } from '../../../scene/Scene';

/** GPU resources the spine hands every strategy. Shape-agnostic. */
export interface VectorRenderContext {
  readonly device: GPUDevice;
  readonly pipelineCache: PipelineCache;
  readonly bufferRing: BufferRing;
  readonly targetFormat: GPUTextureFormat;
  /**
   * [PERF_MON] Optional per-pass GPU timer hook. A strategy that records its OWN
   * pass (e.g. StrokeRenderer's compute prepass) spreads the result into that pass
   * descriptor's `timestampWrites` so its GPU exec time is attributed separately.
   * Undefined when timing is off / unsupported — the strategy then omits the field.
   */
  readonly timestamp?: (label: string) => GPUComputePassTimestampWrites | undefined;
  /**
   * Optional pooled filter-scratch facility (the spine's `acquireFilterTransient`
   * closure over its BuildContext): hands out a content-sized STORAGE_BINDING
   * scratch — POT-pool bucket on the interactive path, resident slot when
   * oversized — registered for post-submit release. A post-pass strategy uses
   * it for its ping-pong intermediates instead of owning textures (the dab
   * wet-edges post pass is the current consumer; the same pooling the spine's
   * inline face un-premultiply rides). Undefined when the spine cannot supply
   * scratch (degenerate contexts) — strategies then skip their post pass.
   */
  readonly acquireFilterTransient?: (
    layerId: string,
    slot: string,
    content: { readonly width: number; readonly height: number },
  ) => LayerTexture;
}

/** Per-draw inputs. `backdrop` is fed only when the strategy sets `needsBackdrop`. */
export interface VectorRenderArgs {
  readonly params: VectorParams;
  readonly backdrop?: GPUTextureView;
  /**
   * Target PHYSICAL density (texels per logical px) of the transient the
   * strategy draws into — `max(exportScale)` on the spine's sizing path
   * (1 on the interactive composite). Resolution-dependent strategies read
   * this: the text glyph atlas quantizes it into a rasterization band, and
   * the SDF analytic rect solver (L1) integrates coverage over one PHYSICAL
   * texel cell (logical size 1/density). The stroke ribbon and the remaining
   * SDF shapes stay smoothstep/fwidth — they resolve at whatever texel
   * density the transient happens to have.
   */
  readonly density?: number;
  /**
   * Opaque per-composite token: a fresh object minted by `prepareVectorSources`
   * for every composite invocation. Stateful strategies use it as a FRAME
   * boundary (the text atlas applies deferred Paging+Flush evictions exactly
   * once per frame, never mid-frame).
   */
  readonly frameToken?: object;
  /**
   * Frozen selection-confinement coverage per stroke: one rgba8unorm texture
   * per stroke in a stroke-layer collection (the dab engine carries a single
   * snapshot, so its array holds exactly one entry), covering the transient's
   * full logical extent, sampled 1:1 via normalized uv. An entry is undefined
   * for an unconstrained stroke (the renderer binds a 1×1 alpha=1 dummy there).
   */
  readonly confinementCoverages?: readonly (GPUTextureView | undefined)[];
  /** Source layer id for per-layer incremental live caching. */
  readonly layerId?: string;
  /** Physical transient extent `[width, height]` in texels. */
  readonly targetExtent?: readonly [number, number];
  /** True during offscreen export (bypasses persistent live preview caches). */
  readonly isExport?: boolean;
}

/**
 * Per-post-pass inputs: the args every strategy receives plus the transient
 * the render pass just wrote (texture + view), its exact texel extent and the
 * storage format the post pass's pipelines and scratches must carry.
 */
export interface VectorPostPassArgs extends VectorRenderArgs {
  /** The transient texture the render pass drew into. */
  readonly targetTexture: GPUTexture;
  /** A view over the whole transient texture (sampled by the post passes). */
  readonly targetView: GPUTextureView;
  /** Physical transient extent `[width, height]` in texels. */
  readonly targetExtent: readonly [number, number];
  /** Storage/sample format of the transient (the spine's workingFormat). */
  readonly workingFormat: 'rgba16float' | 'rgba32float';
  /**
   * EXPORT-only, caller-owned `rg8unorm` ceiling cap map (R ceiling / G
   * recorded flag) at the transient's extent. When present, the dab post
   * chain's Transfer-Opacity stages use it instead of the renderer's live
   * cache and re-record EVERY stamp on each call (whole-stream re-render
   * semantics). Live-path callers never pass it.
   */
  readonly exportCapMap?: GPUTexture;
}

export interface VectorRenderer {
  /**
   * OPTIONAL compute prepass, encoded onto the surrounding command encoder BEFORE the
   * source's render pass opens. WebGPU forbids beginning a compute pass while a render
   * pass is active, so a strategy that must run compute (e.g. StrokeRenderer extruding
   * a ribbon mesh from a trajectory) records it here; the spine calls this immediately
   * before `beginRenderPass`. Same-source, same-encoder ordering guarantees the compute
   * writes are visible to the subsequent `render` draw. A pure fragment strategy
   * (`SdfRenderer`) leaves this unset.
   */
  encodePrepass?(encoder: GPUCommandEncoder, ctx: VectorRenderContext, args: VectorRenderArgs): void;

  /**
   * OPTIONAL pre-render transient preparation (e.g. updating a persistent live
   * stroke texture and copying its solidified prefix into `targetTexture`).
   * Returns `true` when `targetTexture` is already populated and the caller
   * should open the vector render pass with `loadOp: 'load'` instead of `'clear'`.
   */
  prepareTransient?(
    encoder: GPUCommandEncoder,
    ctx: VectorRenderContext,
    args: VectorRenderArgs & { readonly targetTexture: GPUTexture },
  ): boolean;

  /**
   * Draw the vector source into the ACTIVE render pass whose colour attachment is
   * the source's transient (already cleared by the caller). The caller owns the
   * render pass lifetime so the draw can batch into the surrounding encoder.
   */
  render(pass: GPURenderPassEncoder, ctx: VectorRenderContext, args: VectorRenderArgs): void;

  /**
   * OPTIONAL post-pass transient modulation, encoded onto the surrounding
   * command encoder AFTER the source's render pass has ended and BEFORE the
   * spine publishes the raster (static cache store / downstream composite
   * consumption). The intended shape: compute passes that read the finished
   * transient and rewrite it in place through scratch intermediates (the dab
   * wet-edges rim modulation is the current consumer). Same-encoder ordering
   * makes the writes visible downstream; the hook runs for EVERY dispatch of
   * the source — export frames (full re-stamp), the live incremental path and
   * the full-restamp escape hatch all land here after the original
   * accumulation is complete, so the modulation is recomputed from the same
   * unmodulated input every frame and never compounds. A strategy without a
   * post pass leaves this unset (zero spine overhead); one that needs scratch
   * intermediates takes them from `ctx.acquireFilterTransient` (never the
   * transient itself — same-texture read+write fails WebGPU validation).
   */
  encodePostPass?(encoder: GPUCommandEncoder, ctx: VectorRenderContext, args: VectorPostPassArgs): void;

  /**
   * Whether the spine must feed an already-composited backdrop texture into
   * `render` (smudge / behind-blur brush profiles). `SdfRenderer` is always false;
   * a pure coverage/colour strategy leaves this unset.
   */
  readonly needsBackdrop?: boolean;
}
