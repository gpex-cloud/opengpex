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
 * offscreenCoverage.ts — the offscreen COVERAGE production session: renders a
 * stroke payload (vector ribbon or dab stamp stream) into a session-held
 * straight-alpha texture whose ALPHA CHANNEL is the stroke's exact coverage.
 *
 * WHY THIS EXISTS: the retouch tools consume stroke coverage (the clone stamp
 * multiplies it against the frozen source; blur/sharpen/heal consume it as a
 * mask). Rather than re-implementing any brush math in Retouch, this session
 * drives the SAME engine render strategies the Brush tool paints with —
 * `strokeRenderer` (fs_paint capsule ribbon) and `dabBrushRenderer` (fs_dab
 * instanced stamps) — through their EXPORT-mode contract (no live-cache
 * interaction, full deterministic re-render of the whole stream per update),
 * so a coverage stroke is pixel-identical to what the same payload would
 * paint on a canvas-sized layer transient. This is the same "one engine, one
 * rasterizer" discipline `offscreenDabBake` established for the commit bake;
 * the coverage session is its live, session-held sibling.
 *
 * OUTPUT CONTRACT: straight-alpha, working-gamut linear `rgba16float`, exactly
 * the vector transients' domain. The ink colour is opaque white — consumers
 * read the ALPHA channel only (a stroke with colour dynamics would still be
 * read as `.a`; the producer simply never arms per-stamp tint lanes, so the
 * premultiplied-restore stage is never needed).
 *
 * MODULATION ARMING (the "19 stroke shapes match the Brush tool" contract):
 * the three DEPOSITION modulations — wet edges, the stroke-level texture
 * carve and the in-stamp noise dissolve — arm exactly as the payload says
 * (the definition's own defaults, or the retouch dial's value when the
 * posture dialed one; the scene translator derives the
 * engine lanes; the dab renderer's built-in machines execute them), so a
 * watercolor clone keeps its wet rim and a canvas-texture clone keeps its
 * weave. Of the input-RESPONSE lanes, the pressure-transfer PAIR arms the
 * same way (the retouch dial's value, else the definition's own dynamic):
 * Transfer Flow rides the sampler's per-stamp ink lane, and the Transfer
 * Opacity CEILING rides the dab post chain's two cap stages over a
 * SESSION-OWNED cap map (see `ensureCapMap`) — the live spine's per-layer cap
 * map does not fit here, because every update re-stamps the whole stream and
 * the constant layer id would let one stroke's ceilings leak into the next.
 * Colour dynamics is never armed: coverage consumers read the alpha channel
 * only, so per-stamp RGB re-tints are dead values here. Because the whole
 * stream is re-rendered into a cleared texture on every update (export
 * mode), the modulation is recomputed from the unmodulated accumulation each
 * time — it can never compound, and the live-path incremental textures are
 * untouched entirely.
 * The wet/carve post passes take their ping-pong scratches from a SESSION-
 * PRIVATE pooled provider (the `acquireFilterTransient` contract shape) —
 * the passes never read and write one texture in the same pass, and every
 * scratch lives until `dispose` (WebGPU defers reclamation past in-flight
 * submissions, and queue ordering keeps successive updates' uses ordered).
 *
 * SELECTION CONFINEMENT: deliberately NOT baked into the coverage — the
 * consuming composite pass multiplies the pre-rasterized selection mask
 * itself, so the coverage texture stays a pure stroke product (the same
 * decomposition the retired stamp runner used).
 *
 * HAZARD DISCIPLINE: every `update` records its passes onto the CALLER's
 * command encoder (coverage compute extrude -> coverage paint draw), and the
 * consuming composite pass records AFTER it on the same encoder — one
 * submission, cross-pass ordering guaranteed. No texture is ever read and
 * written inside the same pass.
 *
 * @module core/engine/pipeline/graph/build/vectorRenderers/offscreenCoverage
 */

import { GPUBufferUsage, GPUTextureUsage } from '@opengpex/editor/core/engine/gpu/constants';
import { BufferRing } from '@opengpex/editor/core/engine/gpu/resources/BufferRing';
import { PipelineCache } from '@opengpex/editor/core/engine/gpu/resources/PipelineCache';
import { LayerTexture } from '@opengpex/editor/core/engine/gpu/resources/LayerTexture';
import type { DabStrokeData, StrokeData } from '@opengpex/editor/core/types';
import { dabDataToDabParams } from '../../../scene/translators/vector/dab';
import { strokeDataToStrokeParams } from '../../../scene/translators/vector/stroke';
import { WORKING_GAMUT } from '@opengpex/editor/core/color/gamut';
import type { VectorPostPassArgs, VectorRenderContext } from './VectorRenderer';
import { strokeRenderer } from './StrokeRenderer';
import { dabBrushRenderer } from './dabRenderers/DabBrushRenderer';
import type { CloneCoverageUpdate } from '@opengpex/editor/core/engine/gpu/passes/cloneCompositeTypes';

/**
 * One atlas slot's isolated render input (heal chapter supply): each slot's
 * readback patch then contains exactly one stamp's coverage, with no
 * neighbors' trails inside the solve window. Defined here — the producer
 * owns its input contract; the sessioned pass layer only consumes it.
 */
export interface CoverageSourceSlotInput {
  /** Atlas-space rect the slot occupies (clamped to the session extent). */
  readonly rect: {
    readonly x: number;
    readonly y: number;
    readonly w: number;
    readonly h: number;
  };
  /** The isolated payload, its geometry already in atlas coordinates. */
  readonly coverage: CloneCoverageUpdate;
}


/** Uniform ring size for the strategies' per-draw uniform blocks (64 KiB). */
const COVERAGE_UNIFORM_RING_BYTES = 64 * 1024;

/**
 * Usage set for the session's pooled post-pass scratches — the exact shape
 * the render frame's filter-transient pool hands out (`FILTER_TRANSIENT_
 * USAGE`): the wet chain copies ROI rects in, runs storage-image compute
 * rounds, and copies the modulated output back; the carve writes its storage
 * output for the copy-back. The passes clamp against the content rect, so a
 * slot kept from a larger previous ROI is safe to hand out again.
 */
const COVERAGE_SCRATCH_USAGE =
  GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING |
  GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST;

/**
 * One coverage update: the stroke payload in its business form (the exact
 * shape the live preview carries) plus the logical extent it was collected
 * against (the canvas for a retouch gesture). The payload is mapped through
 * the scene translator's data-level functions, so the engine params are
 * byte-identical to what the same payload would produce on the layer path.
 */
export type CoverageSource =
  | { readonly kind: 'stroke'; readonly data: StrokeData; readonly width: number; readonly height: number }
  | { readonly kind: 'dab'; readonly data: DabStrokeData; readonly width: number; readonly height: number };

/**
 * One session's offscreen coverage machine. Owns the coverage texture, a
 * PRIVATE pipeline cache and uniform ring (the `offscreenDabBake` precedent:
 * a session runs off the render frame and must never write into the live
 * frame's ring cursors), and drives the engine's built-in render strategies
 * in export mode.
 */
export class OffscreenCoverageSession {
  private readonly device: GPUDevice;
  private readonly pipelineCache: PipelineCache;
  private readonly uniformRing: BufferRing;
  private readonly texture: GPUTexture;
  /** The coverage texture's extent (the session's canvas — every source renders at it). */
  private readonly width: number;
  private readonly height: number;
  private readonly ctx: VectorRenderContext;
  /**
   * The session-private post-pass scratch pool, keyed by the strategies' slot
   * tags. A slot grows monotonically (a smaller request reuses a larger
   * texture — the passes clamp against their ROI); everything dies in
   * `dispose`. Slots persist across updates because queue ordering keeps
   * successive submissions' uses of one texture strictly ordered.
   */
  private readonly scratch = new Map<string, LayerTexture>();
  /**
   * The session-owned Transfer-Opacity ceiling cap map (rg8unorm, R ceiling
   * / G recorded flag) at the coverage texture's extent — `null` until the
   * first update whose dab params arm the ceiling lane, so an unarmed
   * session allocates nothing. Created through `ensureCapMap` only; it dies
   * in `dispose`.
   */
  private capMap: GPUTexture | null = null;
  /** The render strategies' per-call args scratch (kind-agnostic). */
  private seq = 0;
  /** Zero-byte scratch for atlas slot clears (256-byte row pitch applied at
   * use; grows monotonically and never mutates — zeros stay zeros). */
  private zeroScratch: Uint8Array | null = null;

  constructor(device: GPUDevice, workingFormat: GPUTextureFormat, width: number, height: number) {
    this.device = device;
    this.width = width;
    this.height = height;
    this.pipelineCache = new PipelineCache(device);
    this.uniformRing = new BufferRing(
      device,
      COVERAGE_UNIFORM_RING_BYTES,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      'Coverage Uniform Ring',
    );
    this.texture = device.createTexture({
      size: [width, height, 1],
      format: workingFormat,
      usage:
        GPUTextureUsage.RENDER_ATTACHMENT |
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_SRC |
        // The armed wet/carve post passes copy their modulated ROI back over
        // the texture — the same COPY_DST the bake target carries.
        GPUTextureUsage.COPY_DST,
      label: 'Coverage Texture',
    });
    this.ctx = {
      device,
      pipelineCache: this.pipelineCache,
      bufferRing: this.uniformRing,
      targetFormat: workingFormat,
      // No GPU timer: no strategy records timed passes for a coverage session.
      // The post-pass scratch provider below IS supplied — the armed wet/carve
      // chain draws from this session's private pool instead of the render
      // frame's (a session runs off the frame and must never touch its ring
      // cursors or pool registers).
      acquireFilterTransient: (_layerId, slot, content) => this.acquireScratch(slot, content),
    };
  }

  /**
   * The private scratch provider (the spine's `acquireFilterTransient`
   * contract shape): returns the slot's pooled texture, recreating it only
   * when the requested content outgrows the current one. The wrapper carries
   * the exact content dims (no POT rounding — the pool's bucketing exists for
   * the render frame's churn; a coverage session allocates a handful of
   * slots once per gesture and reuses them every update).
   */
  private acquireScratch(
    slot: string,
    content: { readonly width: number; readonly height: number },
  ): LayerTexture {
    const existing = this.scratch.get(slot);
    if (
      existing &&
      existing.texture.width >= content.width &&
      existing.texture.height >= content.height
    ) {
      return existing;
    }
    existing?.destroy();
    const texture = this.device.createTexture({
      size: [content.width, content.height, 1],
      format: this.ctx.targetFormat,
      usage: COVERAGE_SCRATCH_USAGE,
      label: `Coverage Scratch (${slot})`,
    });
    const wrapped = new LayerTexture({
      texture,
      width: content.width,
      height: content.height,
      format: this.ctx.targetFormat,
    });
    this.scratch.set(slot, wrapped);
    return wrapped;
  }

  /**
   * The session-owned ceiling cap map, created on the first update that arms
   * the Transfer-Opacity lane: rg8unorm at the coverage texture's extent
   * (the dab post chain asserts that extent against its target — the cap
   * stamp writes the map under the transient's viewport and the clamp reads
   * it on the transient's texel grid). RENDER_ATTACHMENT for the renderer's
   * cap stamp pass, TEXTURE_BINDING for the shared clamp's reads. The session
   * never clears the map itself: the renderer's EXPORT cap stamp re-records
   * it in full under a fresh clear on every armed call (whole-stream
   * re-render semantics), so a previous stroke's ceilings cannot survive
   * into the next one and nothing compounds across updates.
   */
  private ensureCapMap(): GPUTexture {
    if (!this.capMap) {
      this.capMap = this.device.createTexture({
        size: [this.width, this.height, 1],
        format: 'rg8unorm',
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
        label: 'Coverage Session Cap Map',
      });
    }
    return this.capMap;
  }

  /** The session-held straight-alpha coverage texture (consumers read `.a`). */
  get coverageTexture(): GPUTexture {
    return this.texture;
  }

  /**
   * Re-render the WHOLE stroke into the coverage texture (clear + full
   * deterministic re-render — the sampler is deterministic, so the pixels are
   * a pure function of the frozen payload). Records onto `encoder`; the
   * caller's consuming pass must be recorded AFTER this call on the same
   * encoder.
   */
  update(encoder: GPUCommandEncoder, source: CoverageSource): void {
    this.encodeSource(encoder, source, true);
  }

  /**
   * Render a batch of ISOLATED atlas slots into the session texture: every
   * slot rect is zero-filled first (queue-level writes — they land before the
   * submitted encoder's commands by queue ordering), then each slot's payload
   * draws with a LOAD pass so the sibling slots' content survives. The slot
   * payloads arrive with their geometry already in atlas coordinates, so the
   * encoding is byte-identical to the whole-stroke path — only the clear
   * discipline differs. All slots share the CALLER's one command encoder, so
   * a whole flight of chapters costs one submission and one readback.
   */
  updateSlots(encoder: GPUCommandEncoder, slots: readonly CoverageSourceSlotInput[]): void {
    for (const slot of slots) {
      this.zeroFillRect(slot.rect);
    }
    for (const slot of slots) {
      this.encodeSource(encoder, slot.coverage, false);
    }
  }

  /**
   * Zero-fills one texture rect through `queue.writeTexture`. The write is a
   * queue operation ordered BEFORE the later-submitted command encoder, so
   * the slot's render pass (loadOp 'load') always draws over cleared memory.
   * `bytesPerRow` must be a 256-multiple, so the zero scratch rows are
   * padded — the scratch itself is cached and grows monotonically; zeroed
   * bytes stay zero forever.
   */
  private zeroFillRect(rect: { readonly x: number; readonly y: number; readonly w: number; readonly h: number }): void {
    const w = Math.max(1, Math.floor(rect.w));
    const h = Math.max(1, Math.floor(rect.h));
    const bytesPerTexel = this.ctx.targetFormat === 'rgba32float' ? 16 : 8;
    const rowBytes = w * bytesPerTexel;
    const pitch = Math.ceil(rowBytes / 256) * 256;
    if (!this.zeroScratch || this.zeroScratch.length < pitch * h) {
      this.zeroScratch = new Uint8Array(pitch * h);
    }
    this.device.queue.writeTexture(
      { texture: this.texture, origin: [Math.max(0, Math.floor(rect.x)), Math.max(0, Math.floor(rect.y)), 0] },
      this.zeroScratch,
      { bytesPerRow: pitch, rowsPerImage: h },
      [w, h, 1],
    );
  }

  /** The shared payload encoder: one export-mode strategy pass (prepass ->
   * paint draw -> dab post chain) over the whole texture extent. `clear`
   * selects the whole-stroke re-render's clear; slot draws load so sibling
   * slots survive. */
  private encodeSource(encoder: GPUCommandEncoder, source: CoverageSource, clear: boolean): void {
    // Unique per-call key: the strategies key nothing session-owned on it in
    // export mode, but a stable unique label keeps GPU debugging readable.
    const label = `coverage-${++this.seq}`;
    if (source.kind === 'stroke') {
      const params = strokeDataToStrokeParams(
        source.data,
        source.width,
        source.height,
        WORKING_GAMUT,
      );
      const args = {
        params: { renderer: 'stroke' as const, strokes: [params] },
        density: 1,
        frameToken: {},
        targetExtent: [source.width, source.height] as const,
        isExport: true,
      };
      // Export mode: full compute extrude of the whole trajectory, then the
      // paint draw below — no live-cache state is touched or left behind.
      strokeRenderer.encodePrepass(encoder, this.ctx, args);
      const pass = encoder.beginRenderPass({
        label: `Coverage Stroke Pass (${label})`,
        colorAttachments: [{
          view: this.texture.createView(),
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: clear ? 'clear' : 'load',
          storeOp: 'store',
        }],
      });
      pass.setViewport(0, 0, source.width, source.height, 0, 1);
      strokeRenderer.render(pass, this.ctx, args);
      pass.end();
      return;
    }

    const dab = dabDataToDabParams(source.data, source.width, source.height, WORKING_GAMUT);
    // ARMED GATE for the Transfer-Opacity ceiling lane — the same expression
    // the dab renderer's prepass / post chain gate on. An armed update hands
    // the session-owned cap map to the post chain as its EXPORT cap map; an
    // unarmed update passes nothing, allocates nothing, and the post chain's
    // cap stages encode nothing.
    const capArmed = dab.transferCeiling !== undefined && dab.capInstances !== undefined;
    const capMap = capArmed ? this.ensureCapMap() : undefined;
    const args = {
      params: { renderer: 'dab' as const, dab },
      density: 1,
      frameToken: {},
      targetExtent: [source.width, source.height] as const,
      isExport: true,
      // The post-pass hook's pool-key lane: a stable session-local constant —
      // every session owns its PRIVATE scratch provider, so no cross-session
      // keying exists. The dab post chain never keys anything on it either:
      // its scratch slots are session-private, and an armed ceiling lane
      // reads the EXPORT cap map below instead of the renderer's live cache
      // (no entry is ever acquired under this id).
      layerId: 'coverage-session',
    };
    // Upload the packed instance stream (the deterministic sampler's product;
    // the mapping is the scene translator's, so the instances are the exact
    // stream the layer path would draw).
    dabBrushRenderer.encodePrepass(encoder, this.ctx, args);
    const pass = encoder.beginRenderPass({
      label: `Coverage Dab Pass (${label})`,
      colorAttachments: [{
        view: this.texture.createView(),
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
        loadOp: clear ? 'clear' : 'load',
        storeOp: 'store',
      }],
    });
    pass.setViewport(0, 0, source.width, source.height, 0, 1);
    dabBrushRenderer.render(pass, this.ctx, args);
    pass.end();
    // STROKE-LEVEL MODULATION CHAIN (the definition defaults' wet edges and
    // texture carve; the noise dissolve already rode the stamp pass's
    // uniforms): the SAME encoder hook the live spine calls after the whole
    // stamp stream has accumulated, so the coverage pixels are the exact
    // product the layer path paints. Colour dynamics is never armed on a
    // coverage payload, so the chain's un-premultiply stage skips on its own
    // gate. An armed Transfer-Opacity ceiling rides the chain's two cap
    // stages over the SESSION-OWNED export cap map: every update re-records
    // it in full (whole stream, fresh clear) before the clamp reads it, so
    // it can never leak across strokes or compound across updates. Every
    // armed stage recomputes from the freshly re-stamped (unmodulated)
    // texture on each update. Same-encoder ordering makes the modulation
    // visible to the consuming composite pass recorded next.
    const postArgs: VectorPostPassArgs = {
      ...args,
      targetTexture: this.texture,
      targetView: this.texture.createView(),
      workingFormat: this.ctx.targetFormat as 'rgba16float' | 'rgba32float',
      // Present only when the ceiling lane is armed this call.
      ...(capMap ? { exportCapMap: capMap } : {}),
    };
    dabBrushRenderer.encodePostPass(encoder, this.ctx, postArgs);
  }

  /** Destroys the session's private GPU resources (idempotent per instance). */
  dispose(): void {
    this.texture.destroy();
    this.capMap?.destroy();
    this.capMap = null;
    for (const slot of this.scratch.values()) slot.destroy();
    this.scratch.clear();
    this.uniformRing.destroy();
    this.pipelineCache.destroy();
    this.zeroScratch = null;
  }
}
