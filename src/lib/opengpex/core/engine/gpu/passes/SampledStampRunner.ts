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
 * SampledStampRunner.ts — the 'sampled-stamp' GPU PASS RUNNER: the stateless
 * hardware half of a GPU stamp-accumulation session, plugged into the
 * {@link SessionedDispatcher} through `registerPassRunner('sampled-stamp', …)`.
 *
 * RESPONSIBILITY SPLIT (the dispatcher/runner contract):
 *   • the caller-side session state machine decides WHAT stamps to emit and
 *     WHEN (strict stroke order);
 *   • the SessionedDispatcher owns the session LIFECYCLE and all registry
 *     wiring (adopt/observer/bump/release/take);
 *   • THIS runner is the only piece here that touches
 *     GPUDevice/GPURenderPipeline: it builds one session's resources, adopts
 *     the frozen input window, encodes the two passes per batch, services
 *     the pen-up readback, and destroys the private resources.
 *
 * It is a deliberately DUMB executor: no session map (the dispatcher owns
 * it), no registry type dependency (the hosted-source resolution and the
 * pool release arrive as injected closures), no module-level state except
 * the per-device pipeline cache. Every method takes the session it operates
 * on, so instances are freely owned by whoever registers them (no singleton,
 * no split-brain).
 *
 * TEXTURE OWNERSHIP: the runner creates the STRAIGHT accumulation texture
 * and hands it to the dispatcher as the adoptable resident (the registry
 * entry owns that texture's lifetime and destroys it when the entry is
 * released). {@link disposeSession} tears down everything else (the
 * premultiplied mirror, the 1×1 pad, buffers, tip/coverage-mask textures)
 * and returns the adopted input window to the pool.
 *
 * INPUT WINDOW OWNERSHIP: `attach` resolves the hosted-source id
 * through the injected `takeSource` closure (transfer-on-take out of the
 * registry's hosted map — the dispatcher only patches the vanished-session
 * path), keeps ONE current window on the session, and returns the replaced
 * window to the pool through `releaseSourceTexture`. Batches are submitted
 * against the CURRENT window; a batch arriving before any window (or a
 * fully off-canvas scissor) encodes nothing and reports false, so the
 * dispatcher leaves the epoch untouched.
 *
 * ORDERING (hazard discipline, unchanged): `submitBatch` encodes the stamp
 * render pass and the straighten pass onto the GPU queue; the composite that
 * reads `straight` is a LATER pass on the same queue, so WebGPU's cross-pass
 * ordering guarantees it sees this tick's pixels; same-pass read+write never
 * happens (stamps write `premul`, straighten reads `premul` and writes
 * `straight`, composite reads `straight`).
 *
 * @module core/engine/gpu/passes/SampledStampRunner
 */

import type {
  GpuIntRect,
  GpuPassRunner,
  GpuSessionCreation,
  GpuSessionReadback,
} from '@opengpex/editor/core/engine/dispatch/SessionedDispatcher';
import type { SampledStampBatch, SampledStampSetup } from './sampledStampTypes';

import { LayerTexture } from '@opengpex/editor/core/engine/gpu/resources/LayerTexture';
import { getSharedGpuDevice } from '@opengpex/editor/core/engine/gpu/device/GpuDevice';
import { getGpuEngine } from '@opengpex/editor/core/engine/pipeline/WebGpuEngine';
import {
  GPUTextureUsage,
  GPUBufferUsage,
} from '@opengpex/editor/core/engine/gpu/constants';
import { readbackToPixels } from '@opengpex/editor/core/engine/gpu/readback';
import {
  buildSampledStampWgsl,
  buildStampStraightenWgsl,
  packSampledStampInstances,
  packSampledStampUniform,
  packStampStraightenUniform,
  STAMP_COPY_UNIFORM_SIZE,
  STAMP_STRAIGHTEN_UNIFORM_SIZE,
  STAMP_COPY_INSTANCE_BYTES,
  STAMP_COPY_MAX_PER_APPEND,
} from '@opengpex/editor/core/engine/gpu/shaders/sampledStamp';

/** The working formats the accumulator supports (engine working set). */
export type SampledStampWorkingFormat = 'rgba16float' | 'rgba32float';

/**
 * One session's GPU resources, exactly as the pass encoder consumes them.
 * `straight` is the registry-adopted accumulator (the RenderGraph's preview
 * source); everything else is session-private and destroyed by
 * {@link disposeSession}. `source` is the currently adopted input window
 * (null until the first `attach` lands).
 */
export interface SampledStampSession {
  readonly previewId: string;
  /** Canvas dims (the accumulator's exact size). */
  readonly width: number;
  readonly height: number;
  readonly format: SampledStampWorkingFormat;
  /** Private premultiplied mirror the stamp pass blends into. */
  readonly premul: GPUTexture;
  /** The registry-adopted straight accumulation texture (NOT destroyed here). */
  readonly straight: GPUTexture;
  /** Neutral 1×1 pad for optional stamp bindings — never an attachment. */
  readonly dummyTex: GPUTexture;
  readonly stampsBuf: GPUBuffer;
  readonly stampUniform: GPUBuffer;
  readonly straightenUniform: GPUBuffer;
  readonly stamp: GPURenderPipeline;
  readonly straighten: GPURenderPipeline;
  readonly tipTex: GPUTexture | null;
  readonly tipSide: number;
  readonly maskTex: GPUTexture | null;
  /** The current input window (adopted hosted source + its canvas coverage). */
  source: { texture: GPUTexture; region: GpuIntRect } | null;
}

/** Construction-time dependencies. Optional: omitted members default to the
 * engine-singleton self-resolution, so the composition root constructs the
 * runner with ZERO engine plumbing. Tests inject the closure set explicitly. */
export interface SampledStampRunnerDeps {
  /** The shared GPU device (null before negotiation — createSession declines). */
  getDevice: () => GPUDevice | null;
  /** The engine working format (the accumulator's storage format). */
  getWorkingFormat: () => SampledStampWorkingFormat;
  /** Resolve a hosted offscreen source id and TRANSFER its texture out of
   * the registry's hosted map (null when unknown/already taken). */
  takeSource: (sourceId: string) => GPUTexture | null;
  /** Pool release for an adopted input window the session lets go of
   * (replaced window, teardown). */
  releaseSourceTexture: (texture: GPUTexture) => void;
}

function defaultSampledStampRunnerDeps(): SampledStampRunnerDeps {
  return {
    getDevice: () => getSharedGpuDevice().getDevice(),
    getWorkingFormat: () =>
      (getGpuEngine().getCapabilities()?.workingFormat ?? 'rgba16float') as SampledStampWorkingFormat,
    takeSource: (sourceId) =>
      getGpuEngine().getRegistry().offscreen.take(sourceId)?.texture ?? null,
    releaseSourceTexture: (texture) => getGpuEngine().releaseScratchTexture(texture),
  };
}

/**
 * The union rect of one batch's stamp footprints (the kernel lattice each
 * stamp covers), clamped to the canvas — the scissor domain of both passes
 * for that batch. Null when the batch paints nothing (fully off-canvas).
 * Pure; exported for the unit test.
 */
export function sampledStampTickRect(
  stamps: readonly { cx: number; cy: number; radius: number }[],
  width: number,
  height: number,
): GpuIntRect | null {
  if (stamps.length === 0) return null;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const s of stamps) {
    const half = Math.ceil(s.radius);
    x0 = Math.min(x0, s.cx - half);
    y0 = Math.min(y0, s.cy - half);
    x1 = Math.max(x1, s.cx + half);
    y1 = Math.max(y1, s.cy + half);
  }
  const rx = Math.max(0, Math.floor(x0));
  const ry = Math.max(0, Math.floor(y0));
  const rw = Math.max(0, Math.min(width, Math.ceil(x1)) - rx);
  const rh = Math.max(0, Math.min(height, Math.ceil(y1)) - ry);
  if (rw <= 0 || rh <= 0) return null;
  return { x: rx, y: ry, w: rw, h: rh };
}

export class SampledStampRunner
  implements GpuPassRunner<SampledStampSession, SampledStampSetup, SampledStampBatch>
{
  /** Per-device pipeline cache (layout `auto`; bind groups per submission). */
  private pipelines = new Map<GPUDevice, {
    format: GPUTextureFormat;
    stamp: GPURenderPipeline;
    straighten: GPURenderPipeline;
  }>();

  constructor(private readonly deps: SampledStampRunnerDeps = defaultSampledStampRunnerDeps()) {}

  /**
   * Build every GPU resource one sampled-stamp session needs. The coverage mask
   * arrives PRE-RASTERIZED (the caller computes the even-odd coverage bytes;
   * this is a plain texture upload). Returns null to DECLINE (no device) —
   * the dispatcher then parks nothing. Throws on device failures — the
   * caller decides the degraded posture (the gesture factory's catch).
   */
  createSession(setup: SampledStampSetup): GpuSessionCreation<SampledStampSession> | null {
    const device = this.deps.getDevice();
    if (!device) return null;
    const format = this.deps.getWorkingFormat();
    const usage =
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.RENDER_ATTACHMENT |
      GPUTextureUsage.COPY_SRC;
    const premul = device.createTexture({
      size: [setup.width, setup.height, 1],
      format,
      usage,
      label: `SampledStampPremul (${setup.previewId})`,
    });
    const straight = device.createTexture({
      size: [setup.width, setup.height, 1],
      format,
      usage,
      label: `SampledStampAccum (${setup.previewId})`,
    });
    // Neutral 1×1 pad for the OPTIONAL stamp bindings (tip weights /
    // coverage mask) when the real texture is absent. The bind group layout
    // requires every binding to be bound even though the shader gates the
    // reads behind the uniform flags — and the pad must be a texture that is
    // NEVER a color attachment anywhere: binding the premul/straight
    // accumulators here would put a sampler use and a writable attachment use
    // of the same texture inside one render pass (a WebGPU validation error).
    // Opaque white keeps an accidental read at the identity value (r=a=1).
    const dummyTex = device.createTexture({
      size: [1, 1, 1],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      label: `SampledStampDummy (${setup.previewId})`,
    });
    device.queue.writeTexture(
      { texture: dummyTex },
      new Uint8Array([255, 255, 255, 255]),
      { bytesPerRow: 4, rowsPerImage: 1 },
      [1, 1, 1],
    );
    const stampsBuf = device.createBuffer({
      size: STAMP_COPY_MAX_PER_APPEND * STAMP_COPY_INSTANCE_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      label: `SampledStampStamps (${setup.previewId})`,
    });
    const stampUniform = device.createBuffer({
      size: STAMP_COPY_UNIFORM_SIZE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      label: `SampledStampStampU (${setup.previewId})`,
    });
    const straightenUniform = device.createBuffer({
      size: STAMP_STRAIGHTEN_UNIFORM_SIZE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      label: `SampledStampStraightenU (${setup.previewId})`,
    });

    // Tip footprint: side×side weights in R, uploaded once per session. The
    // array is SINGLE-CHANNEL packed (1 float = 1 texel), so the side length
    // is sqrt(length) — NOT sqrt(length/4) (that RGBA-texel assumption would
    // halve the edge and sample the wrong footprint texels).
    let tipTex: GPUTexture | null = null;
    let tipSide = 0;
    if (setup.tipFootprint && setup.tipFootprint.length >= 4) {
      tipSide = Math.max(1, Math.round(Math.sqrt(setup.tipFootprint.length)));
      tipTex = device.createTexture({
        size: [tipSide, tipSide, 1],
        format: 'r32float',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        label: `SampledStampTip (${setup.previewId})`,
      });
      device.queue.writeTexture(
        { texture: tipTex },
        setup.tipFootprint,
        { bytesPerRow: tipSide * 4, rowsPerImage: tipSide },
        [tipSide, tipSide, 1],
      );
    }

    // Coverage mask: the pre-rasterized alpha coverage bytes become a canvas-
    // space texture (uploaded once per session; the shader multiplies each
    // stamp's emitted coverage by the sampled texel).
    let maskTex: GPUTexture | null = null;
    const mask = setup.confinementMask;
    if (mask && mask.width > 0 && mask.height > 0) {
      maskTex = device.createTexture({
        size: [mask.width, mask.height, 1],
        format: 'rgba8unorm',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        label: `SampledStampMask (${setup.previewId})`,
      });
      device.queue.writeTexture(
        { texture: maskTex },
        mask.data,
        { bytesPerRow: mask.width * 4, rowsPerImage: mask.height },
        [mask.width, mask.height, 1],
      );
    }

    // Uniforms carry the PRESENCE flags derived from the actual textures, so
    // an absent optional input never arms its shader branch.
    device.queue.writeBuffer(stampUniform, 0, packSampledStampUniform(
      setup.width,
      setup.height,
      0,
      0,
      !!tipTex,
      !!maskTex,
      Math.max(1, tipSide),
    ));
    device.queue.writeBuffer(straightenUniform, 0, packStampStraightenUniform(setup.width, setup.height));

    const { stamp, straighten } = this.getPipelines(device, format);
    const session: SampledStampSession = {
      previewId: setup.previewId,
      width: setup.width,
      height: setup.height,
      format,
      premul,
      straight,
      dummyTex,
      stampsBuf,
      stampUniform,
      straightenUniform,
      stamp,
      straighten,
      tipTex,
      tipSide,
      maskTex,
      source: null,
    };
    // The resident the dispatcher adopts: the STRAIGHT accumulator is the
    // RenderGraph's live preview source for this session.
    return {
      session,
      resident: new LayerTexture({ texture: straight, width: setup.width, height: setup.height, format }),
    };
  }

  /**
   * Adopt a hosted offscreen render as the session's current input window.
   * Ownership of the retained texture moves out of the registry's hosted map
   * into this session; the previous window (if any) returns to the pool. An
   * unknown/already-taken sourceId is a no-op.
   */
  attach(session: SampledStampSession, sourceId: string, region: GpuIntRect): void {
    const texture = this.deps.takeSource(sourceId);
    if (!texture) return;
    if (session.source) {
      // Replace the previous window: the old retained texture goes back.
      this.deps.releaseSourceTexture(session.source.texture);
    }
    session.source = { texture, region };
  }

  /**
   * Encode one batch: the stamp pass (premultiplied source-over into the
   * mirror) + the straighten pass (mirror → straight accumulator over the
   * same rect), submitted as one command buffer. Returns false when the
   * batch paints nothing (no input window, empty/over-cap-clamped-to-zero,
   * fully off-canvas scissor, no device) — the dispatcher then skips the
   * epoch bump.
   */
  submitBatch(session: SampledStampSession, batch: SampledStampBatch): boolean {
    if (!session.source || batch.length === 0) return false;
    const device = this.deps.getDevice();
    if (!device) return false;
    const count = Math.min(batch.length, STAMP_COPY_MAX_PER_APPEND);
    if (batch.length > count) {
      console.warn(`[SampledStampRunner] batch clamped ${batch.length} stamps to ${count}`);
    }
    if (count === 0) return false;
    device.queue.writeBuffer(session.stampsBuf, 0, packSampledStampInstances(batch.slice(0, count)));

    // Tick rect: union of the stamp quads (the kernel lattice), clamped to
    // the canvas — the scissor domain of both passes this tick.
    const tick = sampledStampTickRect(batch.slice(0, count), session.width, session.height);
    if (!tick) return false;

    // Fresh region origin per submission (the input window may have moved).
    device.queue.writeBuffer(
      session.stampUniform,
      0,
      packSampledStampUniform(
        session.width,
        session.height,
        session.source.region.x,
        session.source.region.y,
        !!session.tipTex,
        !!session.maskTex,
        Math.max(1, session.tipSide),
      ),
    );

    const stampGroup = device.createBindGroup({
      layout: session.stamp.getBindGroupLayout(0),
      label: `SampledStampStampGroup (${session.previewId})`,
      entries: [
        { binding: 0, resource: { buffer: session.stampUniform } },
        { binding: 1, resource: { buffer: session.stampsBuf } },
        { binding: 2, resource: session.source.texture.createView() },
        { binding: 3, resource: (session.tipTex ?? session.dummyTex).createView() },
        { binding: 4, resource: (session.maskTex ?? session.dummyTex).createView() },
      ],
    });
    const straightenGroup = device.createBindGroup({
      layout: session.straighten.getBindGroupLayout(0),
      label: `SampledStampStraightenGroup (${session.previewId})`,
      entries: [
        { binding: 0, resource: { buffer: session.straightenUniform } },
        { binding: 1, resource: session.premul.createView() },
      ],
    });

    const encoder = device.createCommandEncoder({ label: 'SampledStamp Encoder' });
    // Pass 1 — stamps: blend premultiplied source-over into the mirror
    // (loadOp load: the mirror accumulates across ticks).
    const stampPass = encoder.beginRenderPass({
      label: 'SampledStamp Stamp Pass',
      colorAttachments: [{
        view: session.premul.createView(),
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
        loadOp: 'load',
        storeOp: 'store',
      }],
    });
    stampPass.setScissorRect(tick.x, tick.y, tick.w, tick.h);
    stampPass.setPipeline(session.stamp);
    stampPass.setBindGroup(0, stampGroup);
    stampPass.draw(6, count, 0, 0);
    stampPass.end();

    // Pass 2 — straighten: mirror → straight accumulator over the same rect
    // (loadOp load + scissor: untouched texels keep their content).
    const straightenPass = encoder.beginRenderPass({
      label: 'SampledStamp Straighten Pass',
      colorAttachments: [{
        view: session.straight.createView(),
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
        loadOp: 'load',
        storeOp: 'store',
      }],
    });
    straightenPass.setScissorRect(tick.x, tick.y, tick.w, tick.h);
    straightenPass.setPipeline(session.straighten);
    straightenPass.setBindGroup(0, straightenGroup);
    straightenPass.draw(6, 1, 0, 0);
    straightenPass.end();

    device.queue.submit([encoder.finish()]);
    return true;
  }

  /**
   * Pen-up readback of the accumulated straight-linear pixels over `rect`
   * (clamped to the session's canvas). Copies the region into a scratch
   * texture, submits the copy, and stages it back to the CPU. Null when the
   * session has no device.
   */
  async readPixels(session: SampledStampSession, rect: GpuIntRect): Promise<GpuSessionReadback | null> {
    const device = this.deps.getDevice();
    if (!device) return null;
    const x = Math.max(0, Math.min(session.width - 1, Math.floor(rect.x)));
    const y = Math.max(0, Math.min(session.height - 1, Math.floor(rect.y)));
    const w = Math.max(1, Math.min(session.width - x, Math.ceil(rect.w)));
    const h = Math.max(1, Math.min(session.height - y, Math.ceil(rect.h)));
    const scratch = device.createTexture({
      size: [w, h, 1],
      format: session.format,
      usage: GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST,
      label: 'SampledStampReadbackScratch',
    });
    try {
      const encoder = device.createCommandEncoder({ label: 'SampledStampReadback Encoder' });
      encoder.copyTextureToTexture(
        { texture: session.straight, origin: [x, y, 0] },
        { texture: scratch },
        [w, h, 1],
      );
      device.queue.submit([encoder.finish()]);
      const pixels = await readbackToPixels(device, scratch, {
        width: w,
        height: h,
        workingFormat: session.format,
        bitDepth: 32,
      });
      return { data: pixels as Float32Array, width: w, height: h };
    } finally {
      scratch.destroy();
    }
  }

  /**
   * Destroy one session's PRIVATE resources (the premultiplied mirror, the
   * 1×1 pad, the buffers, the optional tip/mask textures) and return the
   * adopted input window to the pool. The STRAIGHT accumulator is
   * deliberately NOT destroyed here: the registry entry adopted it, so the
   * entry's release owns that texture's lifetime.
   */
  disposeSession(session: SampledStampSession): void {
    session.premul.destroy();
    session.dummyTex.destroy();
    session.stampsBuf.destroy();
    session.stampUniform.destroy();
    session.straightenUniform.destroy();
    session.tipTex?.destroy();
    session.maskTex?.destroy();
    if (session.source) {
      this.deps.releaseSourceTexture(session.source.texture);
      session.source = null;
    }
  }

  /**
   * Drop the per-device pipeline cache (device loss / engine destroy). A lost
   * device reclaims its pipelines regardless; the cache only prevents stale
   * entries from accumulating across device re-adoption.
   */
  releaseCaches(): void {
    this.pipelines.clear();
  }

  /** Lazily builds (and per-device caches) BOTH pipelines. Layout `auto`:
   * bind groups are created per submission against `getBindGroupLayout(0)`. */
  private getPipelines(device: GPUDevice, format: GPUTextureFormat): {
    stamp: GPURenderPipeline;
    straighten: GPURenderPipeline;
  } {
    const cached = this.pipelines.get(device);
    if (cached && cached.format === format) return cached;
    const stampModule = device.createShaderModule({ code: buildSampledStampWgsl(), label: 'SampledStamp WGSL' });
    const stamp = device.createRenderPipeline({
      label: 'SampledStamp Stamp Pipeline',
      layout: 'auto',
      vertex: { module: stampModule, entryPoint: 'vs_stamp_copy' },
      fragment: {
        module: stampModule,
        entryPoint: 'fs_stamp_copy',
        targets: [{
          format,
          // Premultiplied-over accumulation: color src-alpha/one-minus-src-alpha,
          // alpha one/one-minus-src-alpha (see the shader module header).
          blend: {
            color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
            alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
          },
        }],
      },
      primitive: { topology: 'triangle-list' },
    });
    const straightenModule = device.createShaderModule({ code: buildStampStraightenWgsl(), label: 'StampStraighten WGSL' });
    const straighten = device.createRenderPipeline({
      label: 'SampledStamp Straighten Pipeline',
      layout: 'auto',
      vertex: { module: straightenModule, entryPoint: 'vs_stamp_straighten' },
      fragment: { module: straightenModule, entryPoint: 'fs_stamp_straighten', targets: [{ format }] },
      primitive: { topology: 'triangle-list' },
    });
    const entry = { format, stamp, straighten };
    this.pipelines.set(device, entry);
    return entry;
  }
}
