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
 * blurSharpenComposeBatch.ts — GPU blur/sharpen stamp batch: texture
 * lifecycle, per-stamp pass orchestration, same-frame coalescing, and the
 * premultiplied-domain readback exit for `createRetouchStampSession`.
 *
 * WHY A DEDICATED BATCH MODULE (not the CompositeDispatcher): the session is
 * a STATE MACHINE — canvas-sized ping-pong textures alive across pointer
 * moves, per-stamp ROI bookkeeping, a pending-stamp queue — while the
 * dispatcher must stay a thin request/response facade. Baking session state
 * into the dispatcher was the prior refactor's documented failure mode, so
 * the dispatcher forwards here and owns nothing beyond the forwarding.
 *
 * TEXTURE LIFECYCLE (all rgba16float PREMULTIPLIED LINEAR, working gamut):
 *   work[2]  — canvas-sized; slot 0 seeded from the capture base, slot 1 the
 *              compose pass's write target. The pair swaps after every stamp
 *              so the next stamp convolves the updated base ("same spot,
 *              repeatedly applied" compounds physically).
 *   accum[2] — canvas-sized; slot 0 zero-seeded (transparent = no stroke
 *              yet), slot 1 the write target; swapped in lockstep with work.
 *   blur[2]  — ROI-sized scratch per stamp: horizontal then vertical
 *              Gaussian intermediate. Created and destroyed per flush.
 * The ping-pong exists because WebGPU cannot bind one rgba16float texture as
 * both a sampled input and a storage output in the same pass (and read-write
 * storage textures are spec-limited to the r32* formats). The compose pass
 * therefore reads work/accum pointwise and writes the OTHER slots — identical
 * pointwise semantics, zero same-dispatch read/write hazard. Every texture is
 * destroyed immediately on dispose(); a cancelled or ended stroke never leaks
 * canvas-sized GPU memory.
 *
 * PASSES PER STAMP (all three on ONE command encoder per flush):
 *   1. cs_gaussian (horizontal) — work_cur ROI window -> blur scratch 0.
 *   2. cs_gaussian (vertical)   — blur scratch 0 -> blur scratch 1.
 *      Both passes run with `GAUSS_FLAG_SRC_LINEAR` only: the source is
 *      ALREADY premultiplied linear, and premultiplied values convolve
 *      linearly, so no premultiply-on-load / unpremultiply-on-store dance.
 *   3. cs_retouch_stamp_compose — pointwise work/accum reads + blur ->
 *      work_next / accum_next.
 *
 * COALESCING: `stamp()` only queues descriptors; `flush()` encodes every
 * pending stamp's three passes on one encoder and issues a single
 * `queue.submit` — N stamps in one frame cost one submission, one fence.
 *
 * EXIT (the ONLY domain conversion point): the accumulated stroke texture is
 * copied box-wise to a staging texture, read back as premultiplied linear
 * floats, un-premultiplied and encoded into { strokeBitmap (8-bit sRGB
 * ImageBitmap), highDepthSource (straight linear rgba16float) } — the same
 * dual-track product shape the dab bake commits.
 *
 * @module core/engine/pipeline/custom/blurSharpenComposeBatch
 */

import { GPUTextureUsage } from '@opengpex/editor/core/engine/gpu/constants';
import { getSharedGpuDevice } from '@opengpex/editor/core/engine/gpu/device/GpuDevice';
import { readbackToPixels } from '@opengpex/editor/core/engine/gpu/readback';
import {
  GAUSSIAN_WGSL,
  GAUSS_AXIS_HORIZONTAL,
  GAUSS_AXIS_VERTICAL,
  GAUSS_FLAG_SRC_LINEAR,
  GAUSS_WORKGROUP_SIZE,
  GAUSS_UNIFORM_BUFFER_SIZE,
  gaussianKernelRadius,
  packGaussianUniform,
} from '@opengpex/editor/core/engine/gpu/shaders/gaussian';
import {
  RETOUCH_STAMP_COMPOSE_WGSL,
  RETOUCH_STAMP_COMPOSE_UNIFORM_BUFFER_SIZE,
  RETOUCH_COMPOSE_MODE_SHARPEN,
  RETOUCH_SHARPEN_SIGMA,
  packRetouchStampComposeUniform,
  resolveStampRoi,
} from '@opengpex/editor/core/engine/gpu/shaders/retouchStampCompose';
import {
  unpremultiplyEncodeGamut,
  unpremultiplyEncodeLinearF16,
} from '@opengpex/editor/core/engine/utils/readback-utils';
import { linearFloatToFloat16 } from '@opengpex/editor/core/engine/color/float16';
import { WORKING_GAMUT } from '@opengpex/editor/core/engine/color/gamut';
import { toDisplayTrackCanvasColorSpace } from '@opengpex/editor/core/engine/utils/pixel-utils';
import type { HighDepthSource } from '@opengpex/editor/core/engine/sources/HighDepthCache';
import type { GamutId, Rect } from '@opengpex/editor/core/types';
import type {
  RetouchStampDesc,
  RetouchStampSessionHandle,
} from '@opengpex/editor/core/types/services';
import { resolveStampFootprintGrid } from '@opengpex/editor/core/types/services';

/** rgba16float texture usages shared by every session texture. */
const TEXTURE_USAGES =
  GPUTextureUsage.TEXTURE_BINDING |
  GPUTextureUsage.STORAGE_BINDING |
  GPUTextureUsage.COPY_DST |
  GPUTextureUsage.COPY_SRC;

/** Per-device lazily created pipelines (a WeakMap so device loss releases them). */
interface BatchResources {
  readonly gaussianPipeline: GPUComputePipeline;
  readonly composePipeline: GPUComputePipeline;
}
const batchResources = new WeakMap<GPUDevice, BatchResources>();

function ensureBatchResources(device: GPUDevice): BatchResources {
  const existing = batchResources.get(device);
  if (existing) return existing;
  const gaussianModule = device.createShaderModule({ code: GAUSSIAN_WGSL, label: 'Gaussian Module' });
  const composeModule = device.createShaderModule({ code: RETOUCH_STAMP_COMPOSE_WGSL, label: 'Retouch Stamp Compose Module' });
  const created: BatchResources = {
    gaussianPipeline: device.createComputePipeline({
      layout: 'auto',
      compute: { module: gaussianModule, entryPoint: 'cs_gaussian' },
    }),
    composePipeline: device.createComputePipeline({
      layout: 'auto',
      compute: { module: composeModule, entryPoint: 'cs_retouch_stamp_compose' },
    }),
  };
  batchResources.set(device, created);
  return created;
}

/** Session options handed in by the dispatcher facade. */
export interface BlurSharpenSessionStart {
  /** Canvas size in texels (the session textures are exactly canvas-sized). */
  readonly canvas: { readonly w: number; readonly h: number };
  /**
   * Premultiplied LINEAR working-gamut base the stamps sample from — the
   * capture scope output, uploaded verbatim (zero conversion on the GPU
   * track). Full canvas, row-major RGBA.
   */
  readonly base: { readonly data: Float32Array; readonly width: number; readonly height: number };
  /**
   * Depth-baseline gate outcome: when false the readback exit emits ONLY the
   * 8-bit strokeBitmap and skips the 16-bit master (8-bit documents never
   * register an inflated rgba16float master).
   */
  readonly highDepth: boolean;
  /**
   * Document baseline gamut (arbitrated by the dispatcher from
   * `frame.assetId`, the same authority as export). The 8-bit stroke bitmap
   * encodes into the display-track canvas gamut; the 16-bit master stays in
   * the working gamut regardless.
   */
  readonly docGamut: GamutId;
}

/**
 * Create the GPU blur/sharpen stamp session, or NULL when WebGPU is
 * unavailable (the caller silently falls back to the CPU kernel track).
 * Exported for tests only: the instrumented fake-device dispose test drives
 * the class directly because the shared-device lookup cannot be stubbed.
 */
export function createBlurSharpenStampSession(opts: BlurSharpenSessionStart): RetouchStampSessionHandle | null {
  const device = getSharedGpuDevice().getDevice();
  if (!device) return null;
  if (opts.canvas.w < 1 || opts.canvas.h < 1) return null;
  if (opts.base.data.length < opts.base.width * opts.base.height * 4) return null;
  return new BlurSharpenStampSession(device, opts);
}

/**
 * Exported for the instrumented dispose test only (the fake-device harness
 * constructs the class directly; production goes through
 * {@link createBlurSharpenStampSession}).
 */
export class BlurSharpenStampSession implements RetouchStampSessionHandle {
  private readonly canvas: { readonly w: number; readonly h: number };
  private readonly highDepth: boolean;
  private readonly docGamut: GamutId;
  private readonly work: GPUTexture[] = [];
  private readonly accum: GPUTexture[] = [];
  /** 1x1 white fallback bound when a stamp carries no valid footprint grid. */
  private readonly whiteTex: GPUTexture;
  private workCur = 0;
  private accumCur = 0;
  private pending: RetouchStampDesc[] = [];
  private disposed = false;

  constructor(
    private readonly device: GPUDevice,
    opts: BlurSharpenSessionStart,
  ) {
    this.canvas = opts.canvas;
    this.highDepth = opts.highDepth;
    this.docGamut = opts.docGamut;
    for (let i = 0; i < 2; i++) {
      this.work.push(device.createTexture({
        size: [opts.canvas.w, opts.canvas.h, 1],
        format: 'rgba16float',
        usage: TEXTURE_USAGES,
        label: `Retouch Work ${i}`,
      }));
      this.accum.push(device.createTexture({
        size: [opts.canvas.w, opts.canvas.h, 1],
        format: 'rgba16float',
        usage: TEXTURE_USAGES,
        label: `Retouch Accum ${i}`,
      }));
    }
    // Slot 0 of work receives the capture base verbatim (already premultiplied
    // linear — zero conversion) and is mirrored to slot 1 on-GPU so both
    // ping-pong textures hold the full base outside each stamp's ROI.
    // WebGPU guarantees newly created accum textures start zero-initialized.
    device.queue.writeTexture(
      { texture: this.work[0] },
      linearFloatToFloat16(opts.base.data),
      { bytesPerRow: opts.canvas.w * 8, rowsPerImage: opts.canvas.h },
      [opts.canvas.w, opts.canvas.h, 1],
    );
    const initEncoder = device.createCommandEncoder({ label: 'Retouch Work Init Copy' });
    initEncoder.copyTextureToTexture(
      { texture: this.work[0], origin: [0, 0, 0] },
      { texture: this.work[1], origin: [0, 0, 0] },
      [opts.canvas.w, opts.canvas.h, 1],
    );
    device.queue.submit([initEncoder.finish()]);
    this.accumCur = 0;
    this.workCur = 0;
    this.whiteTex = device.createTexture({
      size: [1, 1, 1],
      format: 'rgba32float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      label: 'Retouch Footprint White',
    });
    device.queue.writeTexture(
      { texture: this.whiteTex },
      new Float32Array([1, 1, 1, 1]),
      { bytesPerRow: 16, rowsPerImage: 1 },
      [1, 1, 1],
    );
  }

  stamp(desc: RetouchStampDesc): void {
    if (this.disposed) return;
    if (!(desc.radius > 0)) return;
    this.pending.push(desc);
  }

  /**
   * Encode every pending stamp's three passes and submit ONCE. Scratch
   * textures are created per stamp and destroyed in a finally block, so an
   * exception mid-encode can never leak ROI-sized memory.
   */
  private flush(): void {
    if (this.disposed || this.pending.length === 0) return;
    const descs = this.pending;
    this.pending = [];
    const { gaussianPipeline, composePipeline } = ensureBatchResources(this.device);
    const encoder = this.device.createCommandEncoder({ label: 'Retouch Stamp Batch' });
    const scratch: GPUTexture[] = [];
    let fpTex: GPUTexture = this.whiteTex;

    try {
      for (const desc of descs) {
        const modeIsSharpen = desc.mode === 'sharpen';
        const sigma = modeIsSharpen ? RETOUCH_SHARPEN_SIGMA : Math.max(0, desc.sigma);
        const pad = gaussianKernelRadius(sigma);
        const roi = resolveStampRoi(desc.box, pad, this.canvas);
        if (roi.w < 1 || roi.h < 1) continue;

        // ROI-sized Gaussian scratch (intermediate H, output V).
        const blurH = this.device.createTexture({
          size: [roi.w, roi.h, 1],
          format: 'rgba16float',
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
          label: 'Retouch Blur H',
        });
        const blurV = this.device.createTexture({
          size: [roi.w, roi.h, 1],
          format: 'rgba16float',
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
          label: 'Retouch Blur V',
        });
        scratch.push(blurH, blurV);

        const workCur = this.work[this.workCur];
        const workNext = this.work[1 - this.workCur];
        const accumCur = this.accum[this.accumCur];
        const accumNext = this.accum[1 - this.accumCur];

        // Pass 1 — horizontal Gaussian over the ROI window of the working base.
        // flags = SRC_LINEAR only: the source is already premultiplied linear
        // and premultiplied values convolve linearly (no domain dance).
        {
          const data = packGaussianUniform(
            sigma, roi.w, roi.h, GAUSS_AXIS_HORIZONTAL, GAUSS_FLAG_SRC_LINEAR,
            { width: this.canvas.w, height: this.canvas.h, originX: roi.x, originY: roi.y },
          );
          const ubo = this.writeUniform(data, GAUSS_UNIFORM_BUFFER_SIZE, 'Retouch Gauss H Uniform');
          const bg = this.device.createBindGroup({
            layout: gaussianPipeline.getBindGroupLayout(0),
            label: 'Retouch Gauss H BindGroup',
            entries: [
              { binding: 0, resource: { buffer: ubo, offset: 0, size: GAUSS_UNIFORM_BUFFER_SIZE } },
              { binding: 1, resource: workCur.createView() },
              { binding: 2, resource: blurH.createView() },
            ],
          });
          const pass = encoder.beginComputePass({ label: 'Retouch Gauss H' });
          pass.setPipeline(gaussianPipeline);
          pass.setBindGroup(0, bg);
          pass.dispatchWorkgroups(Math.ceil(roi.w / GAUSS_WORKGROUP_SIZE), roi.h, 1);
          pass.end();
        }

        // Pass 2 — vertical Gaussian, blur scratch -> blur output.
        {
          const data = packGaussianUniform(sigma, roi.w, roi.h, GAUSS_AXIS_VERTICAL, GAUSS_FLAG_SRC_LINEAR);
          const ubo = this.writeUniform(data, GAUSS_UNIFORM_BUFFER_SIZE, 'Retouch Gauss V Uniform');
          const bg = this.device.createBindGroup({
            layout: gaussianPipeline.getBindGroupLayout(0),
            label: 'Retouch Gauss V BindGroup',
            entries: [
              { binding: 0, resource: { buffer: ubo, offset: 0, size: GAUSS_UNIFORM_BUFFER_SIZE } },
              { binding: 1, resource: blurH.createView() },
              { binding: 2, resource: blurV.createView() },
            ],
          });
          const pass = encoder.beginComputePass({ label: 'Retouch Gauss V' });
          pass.setPipeline(gaussianPipeline);
          pass.setBindGroup(0, bg);
          pass.dispatchWorkgroups(Math.ceil(roi.h / GAUSS_WORKGROUP_SIZE), roi.w, 1);
          pass.end();
        }

        // Pass 3 — pointwise compose into the OTHER ping-pong slots.
        {
          const centerX = Math.round(desc.cx);
          const centerY = Math.round(desc.cy);
          // Texture-tip footprint: the shared shape guard (same authority as
          // the CPU convKernel) accepts the grid only at the stamp patch
          // resolution; a valid grid REPLACES the scalar footprint, a
          // mismatch degrades to the legacy radial falloff on both tracks.
          const grid = resolveStampFootprintGrid(desc.footprintGrid, desc.radius);
          if (grid) {
            const gridTex = this.device.createTexture({
              size: [grid.side, grid.side, 1],
              format: 'rgba32float',
              usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
              label: 'Retouch Footprint Grid',
            });
            this.device.queue.writeTexture(
              { texture: gridTex },
              grid.data,
              { bytesPerRow: grid.side * 16, rowsPerImage: grid.side },
              [grid.side, grid.side, 1],
            );
            scratch.push(gridTex);
            fpTex = gridTex;
          } else {
            fpTex = this.whiteTex;
          }
          const data = packRetouchStampComposeUniform({
            roiX: roi.x,
            roiY: roi.y,
            roiW: roi.w,
            roiH: roi.h,
            centerX,
            centerY,
            radius: desc.radius,
            hardness: desc.hardness ?? 0.75,
            footprint: grid ? 1 : (desc.footprint ?? 1),
            mode: modeIsSharpen ? RETOUCH_COMPOSE_MODE_SHARPEN : 0,
            strength: desc.strength,
            footprintGrid: grid ? 1 : 0,
            patchSide: grid ? grid.side : 0,
          });
          const ubo = this.writeUniform(data, RETOUCH_STAMP_COMPOSE_UNIFORM_BUFFER_SIZE, 'Retouch Compose Uniform');
          const bg = this.device.createBindGroup({
            layout: composePipeline.getBindGroupLayout(0),
            label: 'Retouch Compose BindGroup',
            entries: [
              { binding: 0, resource: { buffer: ubo, offset: 0, size: RETOUCH_STAMP_COMPOSE_UNIFORM_BUFFER_SIZE } },
              { binding: 1, resource: workCur.createView() },
              { binding: 2, resource: blurV.createView() },
              { binding: 3, resource: accumCur.createView() },
              { binding: 4, resource: workNext.createView() },
              { binding: 5, resource: accumNext.createView() },
              { binding: 6, resource: fpTex.createView() },
            ],
          });
          const pass = encoder.beginComputePass({ label: 'Retouch Stamp Compose' });
          pass.setPipeline(composePipeline);
          pass.setBindGroup(0, bg);
          pass.dispatchWorkgroups(Math.ceil(roi.w / 8), Math.ceil(roi.h / 8), 1);
          pass.end();
        }

        // Sync the written ROI back into the previous ping-pong slot so both
        // textures stay identical across the full canvas for subsequent stamps
        // whose ROIs extend beyond this stamp's ROI.
        encoder.copyTextureToTexture(
          { texture: workNext, origin: [roi.x, roi.y, 0] },
          { texture: workCur, origin: [roi.x, roi.y, 0] },
          [roi.w, roi.h, 1],
        );
        encoder.copyTextureToTexture(
          { texture: accumNext, origin: [roi.x, roi.y, 0] },
          { texture: accumCur, origin: [roi.x, roi.y, 0] },
          [roi.w, roi.h, 1],
        );

        // Ping-pong: the written slots become the next stamp's sources, so
        // stamping the same spot repeatedly compounds physically.
        this.workCur = 1 - this.workCur;
        this.accumCur = 1 - this.accumCur;
      }
      this.device.queue.submit([encoder.finish()]);
    } finally {
      for (const tex of scratch) tex.destroy();
    }
  }

  /** Copy a uniform payload into a fresh upload buffer (one-shot, tiny). */
  private writeUniform(data: Float32Array, byteSize: number, label: string): GPUBuffer {
    const buffer = this.device.createBuffer({
      size: byteSize,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      label,
    });
    this.device.queue.writeBuffer(buffer, 0, data);
    return buffer;
  }

  async readbackBox(box: Rect): Promise<{ bitmap: ImageBitmap; highDepthSource?: HighDepthSource }> {
    this.flush();
    if (this.disposed) throw new Error('Retouch stamp session: readback after dispose');
    const x0 = Math.max(0, Math.floor(box.x));
    const y0 = Math.max(0, Math.floor(box.y));
    const w = Math.max(1, Math.min(this.canvas.w - x0, Math.ceil(box.w)));
    const h = Math.max(1, Math.min(this.canvas.h - y0, Math.ceil(box.h)));

    const staging = this.device.createTexture({
      size: [w, h, 1],
      format: 'rgba16float',
      usage: GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST,
      label: 'Retouch Accum Readback',
    });
    let pixels: Float32Array;
    try {
      const encoder = this.device.createCommandEncoder({ label: 'Retouch Accum Copy' });
      encoder.copyTextureToTexture(
        { texture: this.accum[this.accumCur], origin: [x0, y0, 0] },
        { texture: staging, origin: [0, 0, 0] },
        [w, h, 1],
      );
      this.device.queue.submit([encoder.finish()]);
      const raw = await readbackToPixels(this.device, staging, {
        width: w,
        height: h,
        workingFormat: 'rgba16float',
        bitDepth: 32,
      });
      pixels = raw as Float32Array;
    } finally {
      staging.destroy();
    }

    // The ONLY domain conversion point: premultiplied linear -> straight.
    // 8-bit display track via the shared single encode point; the 16-bit
    // master only passes the document depth gate (8-bit docs fall 8-bit only).
    const canvasGamut = toDisplayTrackCanvasColorSpace(this.docGamut);
    const encoded = unpremultiplyEncodeGamut(pixels, w, h, {
      sourceGamut: WORKING_GAMUT,
      targetGamut: canvasGamut,
      bitDepth: 8,
    }) as Uint8ClampedArray;
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d', { colorSpace: canvasGamut });
    if (!ctx) throw new Error('Retouch stamp session: OffscreenCanvas 2d context unavailable');
    // Fresh ArrayBuffer-backed copy (ImageData requires a non-SharedArrayBuffer view).
    ctx.putImageData(new ImageData(new Uint8ClampedArray(encoded), w, h, { colorSpace: canvasGamut }), 0, 0);
    const bitmap = canvas.transferToImageBitmap();

    let highDepthSource: HighDepthSource | undefined;
    if (this.highDepth) {
      highDepthSource = {
        data: unpremultiplyEncodeLinearF16(pixels, w, h, {
          sourceGamut: WORKING_GAMUT,
          targetGamut: WORKING_GAMUT,
        }),
        width: w,
        height: h,
        dataFormat: 'rgba16float',
      };
    }
    return { bitmap, ...(highDepthSource ? { highDepthSource } : {}) };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.pending = [];
    for (const tex of this.work) tex.destroy();
    for (const tex of this.accum) tex.destroy();
    this.whiteTex.destroy();
    this.work.length = 0;
    this.accum.length = 0;
  }
}
