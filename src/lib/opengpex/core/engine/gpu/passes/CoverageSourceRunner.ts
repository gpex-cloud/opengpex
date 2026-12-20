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
 * CoverageSourceRunner.ts — the `'coverage-source'` GPU PASS RUNNER: the
 * stateless hardware half of a bare offscreen coverage producer, plugged into
 * the {@link SessionedDispatcher} through
 * `registerPassRunner('coverage-source', …)`.
 *
 * It is the coverage PRODUCTION half of the clone-composite runner without
 * the composite: every `submitBatch` either re-renders the WHOLE stroke
 * payload into the session's straight-alpha coverage texture (the sampler is
 * deterministic — the pixels are a pure function of the payload) or renders
 * a batch of isolated atlas slots (zero-filled rects, one load pass each,
 * all on one encoder — the heal chapter supply), and `readPixels` serves
 * ROI-bounded CPU readbacks of that texture's straight working-linear
 * texels. The consumers (the CPU weight-field retouch tools: the filter-mask
 * painting of blur/sharpen, and heal) convert the alpha channel into their
 * own weight domains; the RGB channels are opaque-white ink and are simply
 * ignored.
 *
 * REGISTRY POSTURE: the dispatcher's contract adopts a resident per session;
 * this kind never publishes a preview payload, so the resident is a neutral
 * 1x1 pad (never sampled by anything) and the real coverage texture stays
 * session-private until `disposeSession`. No pipelines are built at all —
 * the strategies the coverage machine drives own their own pipelines.
 *
 * HAZARD DISCIPLINE: one command encoder per submit (coverage compute extrude
 * -> paint draw -> post chain), submitted alone; readbacks copy the ROI into
 * a private scratch and stage through the shared readback helper. No texture
 * is read and written inside one pass.
 *
 * @module core/engine/gpu/passes/CoverageSourceRunner
 */

import type {
  GpuIntRect,
  GpuPassRunner,
  GpuSessionCreation,
  GpuSessionReadback,
} from '@opengpex/editor/core/engine/dispatch/SessionedDispatcher';
import type { CoverageSourceBatch, CoverageSourceSetup } from './coverageSourceTypes';

import { LayerTexture } from '@opengpex/editor/core/engine/gpu/resources/LayerTexture';
import { getSharedGpuDevice } from '@opengpex/editor/core/engine/gpu/device/GpuDevice';
import { getGpuEngine } from '@opengpex/editor/core/engine/pipeline/WebGpuEngine';
import {
  GPUTextureUsage,
} from '@opengpex/editor/core/engine/gpu/constants';
import { readbackToPixels } from '@opengpex/editor/core/engine/gpu/readback';
import { OffscreenCoverageSession } from '@opengpex/editor/core/engine/pipeline/graph/build/vectorRenderers/offscreenCoverage';

/** The working formats the coverage texture supports (engine working set). */
export type CoverageSourceWorkingFormat = 'rgba16float' | 'rgba32float';

/**
 * One session's GPU resources. `resident` (the dispatcher-adopted pad) and
 * everything else here is session-private and destroyed by
 * {@link disposeSession}.
 */
export interface CoverageSourceSession {
  readonly previewId: string;
  /** Canvas dims (the coverage texture's exact size). */
  readonly width: number;
  readonly height: number;
  readonly format: CoverageSourceWorkingFormat;
  /** The offscreen coverage machine (the whole-stroke coverage producer). */
  readonly coverage: OffscreenCoverageSession;
  /** Neutral 1x1 registry pad — the dispatcher's adopted resident. */
  readonly pad: GPUTexture;
}

/** Construction-time dependencies. Optional: omitted members default to the
 * engine-singleton self-resolution. Tests inject the closures explicitly. */
export interface CoverageSourceRunnerDeps {
  /** The shared GPU device (null before negotiation — createSession declines). */
  getDevice: () => GPUDevice | null;
  /** The engine working format (the coverage texture's storage format). */
  getWorkingFormat: () => CoverageSourceWorkingFormat;
}

function defaultCoverageSourceRunnerDeps(): CoverageSourceRunnerDeps {
  return {
    getDevice: () => getSharedGpuDevice().getDevice(),
    getWorkingFormat: () =>
      (getGpuEngine().getCapabilities()?.workingFormat ?? 'rgba16float') as CoverageSourceWorkingFormat,
  };
}

export class CoverageSourceRunner
  implements GpuPassRunner<CoverageSourceSession, CoverageSourceSetup, CoverageSourceBatch>
{
  constructor(private readonly deps: CoverageSourceRunnerDeps = defaultCoverageSourceRunnerDeps()) {}

  /**
   * Build one session's GPU resources: the coverage machine over the setup
   * extent plus the 1x1 registry pad. Returns null to DECLINE (no device).
   */
  createSession(setup: CoverageSourceSetup): GpuSessionCreation<CoverageSourceSession> | null {
    const device = this.deps.getDevice();
    if (!device) return null;
    const format = this.deps.getWorkingFormat();
    const coverage = new OffscreenCoverageSession(device, format, setup.width, setup.height);
    const pad = device.createTexture({
      size: [1, 1, 1],
      format,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
      label: `CoverageSourcePad (${setup.previewId})`,
    });
    const session: CoverageSourceSession = {
      previewId: setup.previewId,
      width: setup.width,
      height: setup.height,
      format,
      coverage,
      pad,
    };
    return {
      session,
      resident: new LayerTexture({ texture: pad, width: 1, height: 1, format }),
    };
  }

  /**
   * Contract formality: this kind has no input window (the coverage texture
   * is a pure stroke product). The dispatcher routes `attach` only when a
   * caller adopts a hosted source — the coverage consumers never do. A no-op
   * keeps the runner's method table total.
   */
  attach(_session: CoverageSourceSession, _sourceId: string, _region: GpuIntRect): void {
    // Intentionally empty — see the doc above.
  }

  /**
   * Encode one dispatch: either the whole-stroke coverage re-render or a
   * batch of isolated atlas slots (exactly one member renders), submitted as
   * one command buffer. Returns false when nothing renders (no update) — the
   * dispatcher then skips the epoch bump.
   */
  submitBatch(session: CoverageSourceSession, batch: CoverageSourceBatch): boolean {
    if (!batch.coverage && !batch.slots?.length) return false;
    const device = this.deps.getDevice();
    if (!device) return false;
    const encoder = device.createCommandEncoder({ label: 'CoverageSource Encoder' });
    if (batch.slots?.length) {
      session.coverage.updateSlots(encoder, batch.slots);
    } else {
      session.coverage.update(encoder, batch.coverage!);
    }
    device.queue.submit([encoder.finish()]);
    return true;
  }

  /**
   * ROI-bounded readback of the coverage texture's straight working-linear
   * texels over `rect` (clamped to the session's canvas). Null when the
   * session has no device. The consumer owns the alpha extraction — this
   * returns the raw RGBA floats so the readback contract stays uniform.
   */
  async readPixels(session: CoverageSourceSession, rect: GpuIntRect): Promise<GpuSessionReadback | null> {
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
      label: 'CoverageSourceReadbackScratch',
    });
    try {
      const encoder = device.createCommandEncoder({ label: 'CoverageSourceReadback Encoder' });
      encoder.copyTextureToTexture(
        { texture: session.coverage.coverageTexture, origin: [x, y, 0] },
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
   * Destroy one session's private resources (the coverage machine and the
   * registry pad). The adopted resident's texture IS the pad — the registry
   * entry's release destroys the same texture through the LayerTexture
   * wrapper, so destroying it here too would double-destroy. WebGPU destroy
   * is idempotent, but the pad's ownership already transferred to the
   * resident at creation; this teardown therefore releases only the coverage
   * machine and lets the registry's release own the pad.
   */
  disposeSession(session: CoverageSourceSession): void {
    session.coverage.dispose();
  }
}
