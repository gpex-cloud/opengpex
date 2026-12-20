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
 * CloneCompositeRunner.ts — the 'clone-composite' GPU PASS RUNNER: the
 * stateless hardware half of a clone-stroke coverage session, plugged into
 * the {@link SessionedDispatcher} through
 * `registerPassRunner('clone-composite', …)`.
 *
 * RESPONSIBILITY SPLIT (the dispatcher/runner contract, inherited from the
 * retired sampled-stamp runner):
 *   • the caller-side session state machine decides WHAT stroke payload to
 *     publish and WHEN (it owns sampling, the frozen source offset, the
 *     demand-render buffering and the dirty rect);
 *   • the SessionedDispatcher owns the session LIFECYCLE and all registry
 *     wiring (adopt/observer/bump/release/take);
 *   • THIS runner is the only piece here that touches GPUDevice/pipelines:
 *     it builds one session's resources, drives the offscreen coverage
 *     production, encodes the offset-sampling composite, services the pen-up
 *     readback, and destroys the private resources.
 *
 * DISPATCH SHAPE: every dispatch re-renders the WHOLE stroke coverage (the
 * sampler is deterministic — the pixels are a pure function of the frozen
 * payload) and then re-composites the stroke's whole dirty rect from that
 * coverage, writing straight `(src.rgb, min(src.a, cov))` with a REPLACE
 * blend. The accumulator therefore always equals `composite(coverage_so_far)`
 * — idempotent under re-ticks, with no source-over build-up artifacts and no
 * premultiplied mirror. Ordering is hazard-free on ONE command encoder:
 * coverage compute extrude -> coverage paint draw -> composite draw, and the
 * frame's later composite of the adopted resident reads the same queue's
 * results. No texture is read and written inside one pass.
 *
 * INPUT WINDOW OWNERSHIP: `attach` resolves the hosted-source id through the
 * injected `takeSource` closure (transfer-on-take), keeps ONE current window,
 * and returns replaced windows to the pool. A batch before any window (or a
 * fully off-canvas rect) encodes nothing and reports false.
 *
 * @module core/engine/gpu/passes/CloneCompositeRunner
 */

import type {
  GpuIntRect,
  GpuPassRunner,
  GpuSessionCreation,
  GpuSessionReadback,
} from '@opengpex/editor/core/engine/dispatch/SessionedDispatcher';
import type { CloneCompositeBatch, CloneCompositeSetup } from './cloneCompositeTypes';

import { LayerTexture } from '@opengpex/editor/core/engine/gpu/resources/LayerTexture';
import { getSharedGpuDevice } from '@opengpex/editor/core/engine/gpu/device/GpuDevice';
import { getGpuEngine } from '@opengpex/editor/core/engine/pipeline/WebGpuEngine';
import {
  GPUTextureUsage,
  GPUBufferUsage,
} from '@opengpex/editor/core/engine/gpu/constants';
import { readbackToPixels } from '@opengpex/editor/core/engine/gpu/readback';
import {
  buildCloneCompositeWgsl,
  packCloneCompositeUniform,
  CLONE_COMPOSITE_UNIFORM_SIZE,
} from '@opengpex/editor/core/engine/gpu/shaders/cloneComposite';
import { OffscreenCoverageSession } from '@opengpex/editor/core/engine/pipeline/graph/build/vectorRenderers/offscreenCoverage';

/** The working formats the accumulator supports (engine working set). */
export type CloneCompositeWorkingFormat = 'rgba16float' | 'rgba32float';

/**
 * One session's GPU resources, exactly as the pass encoder consumes them.
 * `straight` is the registry-adopted accumulator (the RenderGraph's preview
 * source); everything else is session-private and destroyed by
 * {@link disposeSession}. `source` is the currently adopted input window
 * (null until the first `attach` lands).
 */
export interface CloneCompositeSession {
  readonly previewId: string;
  /** Canvas dims (the accumulator's and the coverage texture's exact size). */
  readonly width: number;
  readonly height: number;
  readonly format: CloneCompositeWorkingFormat;
  /** The offscreen coverage machine (the whole-stroke coverage producer). */
  readonly coverage: OffscreenCoverageSession;
  /** The registry-adopted straight accumulator (NOT destroyed here). */
  readonly straight: GPUTexture;
  /** Neutral 1x1 pad for the optional selection binding — never an attachment. */
  readonly dummyTex: GPUTexture;
  readonly uniform: GPUBuffer;
  readonly composite: GPURenderPipeline;
  readonly maskTex: GPUTexture | null;
  /** The current input window (adopted hosted source + its canvas coverage). */
  source: { texture: GPUTexture; region: GpuIntRect } | null;
}

/** Construction-time dependencies. Optional: omitted members default to the
 * engine-singleton self-resolution. Tests inject the closure set explicitly. */
export interface CloneCompositeRunnerDeps {
  /** The shared GPU device (null before negotiation — createSession declines). */
  getDevice: () => GPUDevice | null;
  /** The engine working format (the accumulator's storage format). */
  getWorkingFormat: () => CloneCompositeWorkingFormat;
  /** Resolve a hosted offscreen source id and TRANSFER its texture out of
   * the registry's hosted map (null when unknown/already taken). */
  takeSource: (sourceId: string) => GPUTexture | null;
  /** Pool release for an adopted input window the session lets go of. */
  releaseSourceTexture: (texture: GPUTexture) => void;
}

function defaultCloneCompositeRunnerDeps(): CloneCompositeRunnerDeps {
  return {
    getDevice: () => getSharedGpuDevice().getDevice(),
    getWorkingFormat: () =>
      (getGpuEngine().getCapabilities()?.workingFormat ?? 'rgba16float') as CloneCompositeWorkingFormat,
    takeSource: (sourceId) =>
      getGpuEngine().getRegistry().offscreen.take(sourceId)?.texture ?? null,
    releaseSourceTexture: (texture) => getGpuEngine().releaseScratchTexture(texture),
  };
}

/** Clamps a canvas-space rect into the session's extent (null when empty). */
function clampRect(
  rect: GpuIntRect,
  width: number,
  height: number,
): GpuIntRect | null {
  const x = Math.max(0, Math.floor(rect.x));
  const y = Math.max(0, Math.floor(rect.y));
  const w = Math.min(width, Math.ceil(rect.x + rect.w)) - x;
  const h = Math.min(height, Math.ceil(rect.y + rect.h)) - y;
  if (w <= 0 || h <= 0) return null;
  return { x, y, w, h };
}

export class CloneCompositeRunner
  implements GpuPassRunner<CloneCompositeSession, CloneCompositeSetup, CloneCompositeBatch>
{
  /** Per-device pipeline cache (layout `auto`; bind groups per submission). */
  private pipelines = new Map<GPUDevice, {
    format: GPUTextureFormat;
    composite: GPURenderPipeline;
  }>();

  constructor(private readonly deps: CloneCompositeRunnerDeps = defaultCloneCompositeRunnerDeps()) {}

  /**
   * Build every GPU resource one clone-composite session needs. The selection
   * mask arrives PRE-RASTERIZED (the caller computes the even-odd coverage
   * bytes; this is a plain texture upload). Returns null to DECLINE (no
   * device). Throws on device failures — the caller decides the degraded
   * posture (the gesture factory's catch).
   */
  createSession(setup: CloneCompositeSetup): GpuSessionCreation<CloneCompositeSession> | null {
    const device = this.deps.getDevice();
    if (!device) return null;
    const format = this.deps.getWorkingFormat();
    const coverage = new OffscreenCoverageSession(device, format, setup.width, setup.height);
    const straight = device.createTexture({
      size: [setup.width, setup.height, 1],
      format,
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.RENDER_ATTACHMENT |
        GPUTextureUsage.COPY_SRC,
      label: `CloneCompositeAccum (${setup.previewId})`,
    });
    // Neutral 1x1 pad for the OPTIONAL selection binding when the real mask
    // is absent (the bind group requires every binding; the pad must never be
    // an attachment anywhere — the same convention the retired stamp runner
    // used). Opaque white keeps an accidental read at the identity value.
    const dummyTex = device.createTexture({
      size: [1, 1, 1],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      label: `CloneCompositeDummy (${setup.previewId})`,
    });
    device.queue.writeTexture(
      { texture: dummyTex },
      new Uint8Array([255, 255, 255, 255]),
      { bytesPerRow: 4, rowsPerImage: 1 },
      [1, 1, 1],
    );
    const uniform = device.createBuffer({
      size: CLONE_COMPOSITE_UNIFORM_SIZE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      label: `CloneCompositeU (${setup.previewId})`,
    });

    // Selection mask: the pre-rasterized alpha coverage bytes become a
    // canvas-space texture (uploaded once per session; the shader multiplies
    // the coverage by the sampled texel).
    let maskTex: GPUTexture | null = null;
    const mask = setup.confinementMask;
    if (mask && mask.width > 0 && mask.height > 0) {
      maskTex = device.createTexture({
        size: [mask.width, mask.height, 1],
        format: 'rgba8unorm',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        label: `CloneCompositeMask (${setup.previewId})`,
      });
      device.queue.writeTexture(
        { texture: maskTex },
        mask.data,
        { bytesPerRow: mask.width * 4, rowsPerImage: mask.height },
        [mask.width, mask.height, 1],
      );
    }

    const composite = this.getPipeline(device, format);
    const session: CloneCompositeSession = {
      previewId: setup.previewId,
      width: setup.width,
      height: setup.height,
      format,
      coverage,
      straight,
      dummyTex,
      uniform,
      composite,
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
  attach(session: CloneCompositeSession, sourceId: string, region: GpuIntRect): void {
    const texture = this.deps.takeSource(sourceId);
    if (!texture) return;
    if (session.source) {
      this.deps.releaseSourceTexture(session.source.texture);
    }
    session.source = { texture, region };
  }

  /**
   * Encode one dispatch: the whole-stroke coverage re-render (when the batch
   * carries an update) followed by the offset-sampling composite over the
   * dirty rect, submitted as one command buffer. Returns false when nothing
   * paints (no input window, empty/off-canvas rect) — the dispatcher then
   * skips the epoch bump.
   */
  submitBatch(session: CloneCompositeSession, batch: CloneCompositeBatch): boolean {
    if (!session.source || !batch.dirtyRect) return false;
    const device = this.deps.getDevice();
    if (!device) return false;
    const tick = clampRect(batch.dirtyRect, session.width, session.height);
    if (!tick) return false;

    // Fresh region origin per submission (the input window may have moved).
    device.queue.writeBuffer(
      session.uniform,
      0,
      packCloneCompositeUniform(
        session.width,
        session.height,
        session.source.region.x,
        session.source.region.y,
        batch.srcOffset.x,
        batch.srcOffset.y,
        !!session.maskTex,
      ),
    );

    const encoder = device.createCommandEncoder({ label: 'CloneComposite Encoder' });
    // Coverage FIRST on the same encoder: the whole-stroke re-render (the
    // sampler is deterministic — same seed/params/points, byte-identical
    // pixels), so the composite below reads this dispatch's coverage.
    if (batch.coverage) {
      session.coverage.update(encoder, batch.coverage);
    }

    const group = device.createBindGroup({
      layout: session.composite.getBindGroupLayout(0),
      label: `CloneCompositeGroup (${session.previewId})`,
      entries: [
        { binding: 0, resource: { buffer: session.uniform } },
        { binding: 1, resource: session.coverage.coverageTexture.createView() },
        { binding: 2, resource: session.source.texture.createView() },
        { binding: 3, resource: (session.maskTex ?? session.dummyTex).createView() },
      ],
    });
    const pass = encoder.beginRenderPass({
      label: 'CloneComposite Pass',
      colorAttachments: [{
        view: session.straight.createView(),
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
        // LOAD: pixels outside the scissored rect keep their content (their
        // coverage is unchanged — the stroke only grows).
        loadOp: 'load',
        storeOp: 'store',
      }],
    });
    pass.setScissorRect(tick.x, tick.y, tick.w, tick.h);
    pass.setPipeline(session.composite);
    pass.setBindGroup(0, group);
    pass.draw(6, 1, 0, 0);
    pass.end();

    device.queue.submit([encoder.finish()]);
    return true;
  }

  /**
   * Pen-up readback of the accumulated straight-linear pixels over `rect`
   * (clamped to the session's canvas). Null when the session has no device.
   */
  async readPixels(session: CloneCompositeSession, rect: GpuIntRect): Promise<GpuSessionReadback | null> {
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
      label: 'CloneCompositeReadbackScratch',
    });
    try {
      const encoder = device.createCommandEncoder({ label: 'CloneCompositeReadback Encoder' });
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
   * Destroy one session's PRIVATE resources (the coverage machine, the 1x1
   * pad, the uniform, the optional mask texture) and return the adopted input
   * window to the pool. The STRAIGHT accumulator is deliberately NOT
   * destroyed here: the registry entry adopted it, so the entry's release
   * owns that texture's lifetime.
   */
  disposeSession(session: CloneCompositeSession): void {
    session.coverage.dispose();
    session.dummyTex.destroy();
    session.uniform.destroy();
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

  /** Lazily builds (and per-device caches) the composite pipeline. Layout
   * `auto`: bind groups are created per submission against
   * `getBindGroupLayout(0)`. REPLACE blend: the fragment computes the FULL
   * straight pixel value, so the write is verbatim (no accumulation). */
  private getPipeline(device: GPUDevice, format: GPUTextureFormat): GPURenderPipeline {
    const cached = this.pipelines.get(device);
    if (cached && cached.format === format) return cached.composite;
    const shaderModule = device.createShaderModule({ code: buildCloneCompositeWgsl(), label: 'CloneComposite WGSL' });
    const composite = device.createRenderPipeline({
      label: 'CloneComposite Pipeline',
      layout: 'auto',
      vertex: { module: shaderModule, entryPoint: 'vs_clone_composite' },
      fragment: {
        module: shaderModule,
        entryPoint: 'fs_clone_composite',
        targets: [{
          format,
          blend: {
            color: { srcFactor: 'one', dstFactor: 'zero', operation: 'add' },
            alpha: { srcFactor: 'one', dstFactor: 'zero', operation: 'add' },
          },
        }],
      },
      primitive: { topology: 'triangle-list' },
    });
    this.pipelines.set(device, { format, composite });
    return composite;
  }
}
