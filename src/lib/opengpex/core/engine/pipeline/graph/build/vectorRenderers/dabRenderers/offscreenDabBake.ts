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
 * offscreenDabBake.ts — GPU offscreen bake for the texture-stamp brush.
 *
 * SINGLE IMPLEMENTATION PRINCIPLE: the committed dab stroke is produced by the
 * SAME GPU stamp path the drag preview uses (identical `fs_dab` pipeline, tip
 * textures, sampler and source-over semantics), just into a tight
 * `rgba16float` offscreen target instead of the transient. The former Canvas2D
 * re-implementation (`rasterizeDabStamps`) is gone — a second stamp rasterizer
 * could drift from the shader (blend parity, sampling, tint math) and doubled
 * the surface every dab feature has to touch.
 *
 * FLOW: allocate a box-sized `rgba16float` texture (`RENDER_ATTACHMENT |
 * TEXTURE_BINDING | COPY_SRC`) → one instanced render pass with the shared
 * `getDabPipeline` → (Transfer-Opacity armed strokes only) the ceiling cap
 * stamp pass recording every stamp's ceiling into a box-sized rg8unorm cap
 * map (`getDabCapPipeline`, fs_cap under the MAX blend — a bake renders
 * exactly once, so the WHOLE stream records in one shot under a fresh clear;
 * the live path's incremental cursor degenerates away) → (colour-dynamics
 * strokes only) the premultiplied accumulator restore → (Transfer-Opacity
 * armed strokes only) the ceiling clamp lowering the accumulated alpha to
 * the recorded ceiling, through `shaders/dabCap.ts`'s shared
 * `encodeDabCapClampPass` — the SAME encoder function the live spine's
 * `encodePostPass` calls, over the full box (the bake target IS the ROI) →
 * (wet strokes only) the same three-pass stroke-level
 * wet-edges modulation the live spine's `encodePostPass` encodes, through
 * `shaders/dabWet.ts`'s shared `encodeDabWetPasses` → (Canvas-Texture strokes
 * only) the same stroke-level texture carve the spine encodes, through
 * `shaders/dabTexture.ts`'s shared `encodeDabTextureCarve` — the bake box IS
 * the ROI (box-tight target, origin = the box offset), so the carve lands the
 * same canvas pixels the preview carved → `readbackToPixels` (linear
 * working-gamut floats) → linear ProPhoto → sRGB encode into an 8-bit
 * straight-alpha ImageBitmap → destroy the textures in `finally`. The
 * readback is straight alpha by the pipeline's RGB-passthrough blend
 * contract (and the clamp/wet/carve modulations only rescale alpha), so no
 * unpremultiply is needed before the encode. The cap stages arm on
 * `transferCeiling`/`capInstances` being present: an unarmed bake encodes
 * the EXACT same command sequence as before the feature (byte baseline).
 *
 * The bake owns a private `PipelineCache` + buffer rings per device — it runs
 * off the render frame (pointerup), so it must never write into the live
 * frame's ring cursors.
 *
 * @module core/engine/pipeline/graph/build/vectorRenderers/dabRenderers/offscreenDabBake
 */

import { GPUBufferUsage, GPUTextureUsage } from '@opengpex/editor/core/engine/gpu/constants';
import { BufferRing } from '@opengpex/editor/core/engine/gpu/resources/BufferRing';
import { PipelineCache } from '@opengpex/editor/core/engine/gpu/resources/PipelineCache';
import { DAB_UNIFORM_BUFFER_SIZE } from '@opengpex/editor/core/engine/gpu/shaders/dab';
import { encodeDabCapClampPass } from '@opengpex/editor/core/engine/gpu/shaders/dabCap';
import { DAB_WET_MAX_RADIUS, encodeDabWetPasses } from '@opengpex/editor/core/engine/gpu/shaders/dabWet';
import { encodeDabTextureCarve } from '@opengpex/editor/core/engine/gpu/shaders/dabTexture';
import { FACE_UNPREMULTIPLY_WORKGROUP } from '@opengpex/editor/core/engine/gpu/shaders/face';
import { getSharedGpuDevice } from '@opengpex/editor/core/engine/gpu/device/GpuDevice';
import { readbackToPixels } from '@opengpex/editor/core/engine/gpu/readback';
import { getConversionMatrix, linearToSrgb } from '@opengpex/editor/core/color';
import { WORKING_GAMUT } from '@opengpex/editor/core/color/gamut';
import { linearFloatToFloat16 } from '@opengpex/editor/core/color/float16';
import type { HighDepthSource } from '@opengpex/editor/core/engine/sources/HighDepthCache';
import type { DabParams } from '@opengpex/editor/core/engine/pipeline/scene/Scene';
import {
  bakeFrozenConfinementCoverage,
  sweepFrozenConfinementCache,
} from '../../prepareConfinedSources';
import { dabBrushRenderer } from './DabBrushRenderer';

/** GPU resources the bake needs, created lazily per device. */
interface DabBakeResources {
  pipelineCache: PipelineCache;
  /** Uniform ring (the per-pass dab uniforms). */
  uniformRing: BufferRing;
  /** Instance upload ring (`VERTEX | COPY_DST`, grown to the stroke on demand). */
  instanceRing: BufferRing;
  instanceCapacity: number;
}

/** Per-device bake resources (a WeakMap so device loss releases them). */
const bakeResources = new WeakMap<GPUDevice, DabBakeResources>();

function ensureBakeResources(device: GPUDevice): DabBakeResources {
  const existing = bakeResources.get(device);
  if (existing) return existing;
  const created: DabBakeResources = {
    pipelineCache: new PipelineCache(device),
    uniformRing: new BufferRing(device, 64 * 1024, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, 'Dab Bake Uniform Ring'),
    instanceRing: new BufferRing(device, 256 * 1024, GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST, 'Dab Bake Instance Ring'),
    instanceCapacity: 256 * 1024,
  };
  bakeResources.set(device, created);
  return created;
}

/**
 * Encode linear working-gamut straight-alpha floats into an sRGB 8-bit
 * ImageData buffer. Three chained steps per texel: ProPhoto→sRGB linear
 * matrix (the document compositing gamut is always `WORKING_GAMUT`), the
 * sRGB TRC encode, quantization. Alpha is straight — copied verbatim.
 * Exported for the parity golden test (independent oracle: the same matrix +
 * TRC definitions, computed from the raw constants).
 */
export function workingLinearToSrgbBytes(pixels: Float32Array): Uint8ClampedArray<ArrayBuffer> {
  const matrix = getConversionMatrix(WORKING_GAMUT, 'srgb');
  if (!matrix) throw new Error(`No conversion matrix ${WORKING_GAMUT}→srgb for dab bake`);
  const m0 = matrix[0], m1 = matrix[1], m2 = matrix[2];
  const m3 = matrix[3], m4 = matrix[4], m5 = matrix[5];
  const m6 = matrix[6], m7 = matrix[7], m8 = matrix[8];
  const data = new Uint8ClampedArray(pixels.length);
  for (let i = 0; i < pixels.length; i += 4) {
    const r = pixels[i];
    const g = pixels[i + 1];
    const b = pixels[i + 2];
    data[i] = Math.round(linearToSrgb(Math.min(1, Math.max(0, m0 * r + m1 * g + m2 * b))) * 255);
    data[i + 1] = Math.round(linearToSrgb(Math.min(1, Math.max(0, m3 * r + m4 * g + m5 * b))) * 255);
    data[i + 2] = Math.round(linearToSrgb(Math.min(1, Math.max(0, m6 * r + m7 * g + m8 * b))) * 255);
    data[i + 3] = Math.round(Math.min(1, Math.max(0, pixels[i + 3])) * 255);
  }
  return data;
}

/**
 * Bake a dab stamp stream offscreen and return BOTH tracks of the product,
 * sized exactly `dab.width × dab.height` (the caller's tight box, instance
 * positions in box-local px — the same packing the scene translator produces,
 * just NOT re-based into layer space):
 *
 *   • `bitmap` — the 8-bit sRGB straight-alpha display track (the historical
 *     return value, unchanged);
 *   • `highDepthSource` — the bake-precision master: the SAME straight-alpha
 *     LINEAR working-gamut readback quantized to f16 bit patterns
 *     (`rgba16float`), the format the live preview's transient texture
 *     already is. The paint-commit service registers it as the product
 *     asset's master, so the committed layer renders from the same precision
 *     the drag preview showed — the 8-bit canvas encode stops being the
 *     commit's precision floor (invariant A).
 *
 * Throws when the GPU device is unavailable or (bitmap tips only) the tip
 * bitmap is not decoded (the overlay awaits `ensureBuiltinTipsReady` first; a
 * miss here is a real error, not a transient preview gap). Analytic sources
 * (no `tipAssetId`) bind the shared 1x1 white dummy tip instead — the same
 * pipeline, zero decode dependency, so preview and bake parity holds for both
 * tip modes automatically.
 */
export async function bakeDabToBitmap(dab: DabParams): Promise<{ bitmap: ImageBitmap; highDepthSource: HighDepthSource }> {
  const device = getSharedGpuDevice().getDevice();
  if (!device) throw new Error('Dab bake: shared GPU device unavailable');
  const { width, height } = dab;
  if (width < 1 || height < 1 || dab.instanceCount <= 0) {
    throw new Error(`Dab bake: degenerate box ${width}x${height} / ${dab.instanceCount} instances`);
  }

  const res = ensureBakeResources(device);
  // ARMED GATE for both bake cap stages (the off baseline allocates nothing
  // and encodes nothing — byte-identity), the same gate expression the live
  // spine's encodePrepass/encodePostPass use.
  const capArmed = dab.transferCeiling !== undefined && dab.capInstances !== undefined;
  // The armed ceiling lane uploads a SECOND parallel instance stream (the
  // cap pass's ceiling carriers), so an armed bake needs 2x the stamp bytes
  // of ring capacity — the same sizing rule the live encodePrepass applies.
  // Unarmed strokes keep the exact 1x sizing.
  const instanceBytes = dab.instanceCount * 6 * 4 * (capArmed ? 2 : 1);
  if (instanceBytes > res.instanceCapacity) {
    // `writeSlot` wraps silently past capacity — grow the ring before use.
    res.instanceRing.destroy();
    const capacity = Math.max(instanceBytes * 2, 256 * 1024);
    res.instanceRing = new BufferRing(device, capacity, GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST, 'Dab Bake Instance Ring');
    res.instanceCapacity = capacity;
  }

  // Bitmap tips resolve the registered texture (null while a decode is in
  // flight); analytic tips bind the shared 1x1 white dummy — the fragment's
  // analytic branch never samples the tip, so the bake rides the IDENTICAL
  // fs_dab pipeline the drag preview used, both tip modes.
  const tipBindGroup = dab.tipAssetId
    ? dabBrushRenderer.resolveTipBindGroup(device, res.pipelineCache, dab.tipAssetId)
    : res.pipelineCache.getDabAnalyticTipBindGroup();
  if (!tipBindGroup) throw new Error(`Dab bake: tip bitmap not decoded for ${dab.tipAssetId}`);

  const target = device.createTexture({
    size: [width, height, 1],
    format: 'rgba16float',
    // TEXTURE_BINDING + COPY_DST are required by the wet-edges post pass
    // (samples the baked accumulation and copies the modulated output back).
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST,
    label: 'Dab Bake Target',
  });
  // Wet-edges scratch trio (blur H / blur V / modulate output) — box-sized,
  // baked per stroke and destroyed in the finally below (no pool here: the
  // bake runs off the render frame with its own private PipelineCache).
  const scratches: GPUTexture[] = [];
  const wet = dab.wet;
  // Premultiplied accumulator restore scratch (colour-dynamics strokes only):
  // the un-premultiply compute writes the straight-alpha form here before the
  // copy back to the target.
  const unpremScratch = dab.colorDynamics
    ? device.createTexture({
        size: [width, height, 1],
        format: 'rgba16float',
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
        label: 'Dab Bake Unpremultiply',
      })
    : undefined;
  if (unpremScratch) scratches.push(unpremScratch);
  // Transfer-Opacity ceiling cap map (armed strokes only): the box-sized
  // rg8unorm bypass the cap stamp pass ratchets each stamp's ceiling into
  // (R ceiling / G recorded flag) before the clamp reads it. Same lifecycle
  // as `unpremScratch` — allocated here so it enters `scratches` and dies in
  // the same `finally` — but a DIFFERENT format, so it is built standalone
  // instead of riding the shared rgba16float scratch loop below.
  const capMap = capArmed && dab.capInstances
    ? device.createTexture({
        size: [width, height, 1],
        format: 'rg8unorm',
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
        label: 'Dab Bake Cap Map',
      })
    : undefined;
  if (capMap) scratches.push(capMap);
  // Ceiling clamp output scratch (armed strokes only): the shared
  // encodeDabCapClampPass writes the clamped box here before copying it back
  // over the target — the usage shape mirrors `unpremScratch` (storage-write
  // + copy-out; the pass never samples it).
  const capClampScratch = capArmed
    ? device.createTexture({
        size: [width, height, 1],
        format: 'rgba16float',
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
        label: 'Dab Bake Cap Clamp',
      })
    : undefined;
  if (capClampScratch) scratches.push(capClampScratch);
  const wetBase = scratches.length;
  if (wet) {
    const scratchUsage =
      GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING |
      GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST;
    for (const slot of ['dab-wet-h', 'dab-wet-v', 'dab-wet-out']) {
      scratches.push(device.createTexture({
        size: [width, height, 1],
        format: 'rgba16float',
        usage: scratchUsage,
        label: `Dab Bake ${slot}`,
      }));
    }
  }
  // Texture-carve output scratch (Canvas-Texture strokes only): the carve
  // compute writes the rescaled alpha here before the copy back to the
  // target. Storage-write + copy-out only — the pass never samples it.
  const carveScratch = dab.texture
    ? device.createTexture({
        size: [width, height, 1],
        format: 'rgba16float',
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
        label: 'Dab Bake Texture Carve',
      })
    : undefined;
  if (carveScratch) scratches.push(carveScratch);

  let pixels: Float32Array;
  // ONE encoder for the whole bake: the confinement compute (if any) encodes
  // before the stamp render pass on the same submission, so ordering needs no
  // cross-submit guarantees.
  const encoder = device.createCommandEncoder({ label: 'Dab Bake Encoder' });
  try {
    // Frozen selection coverage, baked on the SAME encoder BEFORE the render
    // pass opens (WebGPU forbids compute during a render pass). Rings are
    // box-local (the caller re-based them by the bake box shift) and the bake
    // is exactly box-sized, so the fragment samples it 1:1 via normalized uv —
    // the identical multiply fs_dab applied on the live preview. Absent
    // coverage binds the shared all-white dummy instead (no-op multiply).
    let confinementView: GPUTextureView | undefined;
    if (dab.confinement) {
      confinementView = bakeFrozenConfinementCoverage(
        encoder,
        device,
        res.pipelineCache,
        dab.confinement.rings,
        dab.confinement.antiAliased,
        dab.confinement.feather ?? 0,
        width,
        height,
      ).createView();
    }
    const uniformData = new Float32Array(DAB_UNIFORM_BUFFER_SIZE / 4);
    uniformData[0] = dab.color[0];
    uniformData[1] = dab.color[1];
    uniformData[2] = dab.color[2];
    uniformData[3] = dab.color[3];
    uniformData[4] = width;
    uniformData[5] = height;
    uniformData[6] = dab.tipRoundness;
    // Analytic tip lanes — identical fill to the live preview's drawInstances
    // so both tip modes rasterize byte-identically on either path.
    uniformData[7] = dab.tipAssetId ? 0 : 1;
    uniformData[8] = dab.tipHardness ?? 0;
    uniformData[9] = dab.tipAntiAliased === false ? 0 : 1;
    // Noise-dissolve lanes (offsets 40/44 — the former wet-era pads) plus the
    // stroke salt (offset 48) and the canvas origin (offset 56 — vec2;
    // offset 52 is the struct's alignment pad and stays zero) — identical
    // fill to the live preview's drawInstances so the dissolve cannot drift
    // between paths.
    uniformData[10] = dab.noise ? 1 : 0;
    uniformData[11] = dab.noise?.amount ?? 0;
    uniformData[12] = dab.noise?.salt ?? 0;
    uniformData[14] = dab.noise?.origin[0] ?? 0;
    uniformData[15] = dab.noise?.origin[1] ?? 0;
    // Texture-carve lanes retired from this uniform block with the fragment
    // carve — the Canvas-Texture dials ride the stroke-level carve pass's own
    // uniform below (shaders/dabTexture.ts).
    // Color-dynamics lanes (uniform offset 64 — vec4) — identical fill to
    // the live preview's drawInstances so the per-stamp re-tint cannot
    // drift between paths.
    uniformData[16] = dab.colorDynamics ? 1 : 0;
    uniformData[17] = dab.colorDynamics?.hue ?? 0;
    uniformData[18] = dab.colorDynamics?.sat ?? 0;
    uniformData[19] = dab.colorDynamics?.bri ?? 0;

    const instanceSlot = res.instanceRing.writeSlot(dab.instances);
    // The armed ceiling lane uploads its PARALLEL instance stream next to the
    // ink stream — the cap instances were packed from the same box-local
    // stamps (see the bake request site in interactions/dab.ts), so they
    // target the box grid directly with no re-base.
    const capSlot = capMap && dab.capInstances ? res.instanceRing.writeSlot(dab.capInstances) : undefined;
    const uniformSlot = res.uniformRing.writeSlot(uniformData);
    const uniformBindGroup = device.createBindGroup({
      layout: res.pipelineCache.getDabRenderBindGroupLayout(),
      label: 'Dab Bake Uniform BindGroup',
      entries: [
        {
          binding: 0,
          resource: { buffer: res.uniformRing.getBuffer(), offset: 0, size: DAB_UNIFORM_BUFFER_SIZE },
        },
      ],
    });

    const pass = encoder.beginRenderPass({
      label: 'Dab Bake Pass',
      colorAttachments: [
        {
          view: target.createView(),
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    });
    pass.setPipeline(res.pipelineCache.getDabPipeline('rgba16float', dab.colorDynamics !== undefined));
    pass.setViewport(0, 0, width, height, 0, 1);
    pass.setVertexBuffer(0, instanceSlot.buffer, instanceSlot.offset, instanceSlot.size);
    pass.setBindGroup(0, uniformBindGroup, [uniformSlot.offset]);
    pass.setBindGroup(1, tipBindGroup);
    // Group 2 — the selection multiply from the live preview, so the committed
    // bitmap is clipped by the SAME shader the user watched paint. The former
    // group 3 (the fragment-stage pattern tile) retired with the fragment
    // carve — the weave binds inside the stroke-level carve pass below.
    pass.setBindGroup(2, res.pipelineCache.getStrokeConfinementBindGroup(confinementView));
    pass.draw(6, dab.instanceCount);
    pass.end();

    // CEILING CAP STAMP (Transfer Opacity armed strokes): record every
    // stamp's ceiling into the box-sized cap map — the same fs_cap pass the
    // live spine's encodePostPass encodes, but WITHOUT the cursor: a bake
    // renders exactly once, so the whole stream is "new" and draws in one
    // shot, and loadOp stays 'clear' for the same reason (a fresh map per
    // bake, nothing to ratchet onto). Binding shape mirrors the live cap
    // draw: the SAME group-0 uniform block + dynamic offset the ink pass
    // bound (fs_cap's contour guard reads the analytic/tip lanes from it)
    // and the group-1 tip; group 2 binds the shared all-white confinement
    // dummy — fs_cap never READS it (the ceiling's reach is the tip
    // footprint, never clipped to the selection), but Chrome/Dawn computes
    // static use at MODULE scope: fs_cap and fs_dab share the dab module and
    // fs_dab reads the confinement texture, so every pipeline built from
    // that module requires the group bound at draw time. The dummy is pure
    // layout formality — the same convention as the analytic tip's 1x1 white
    // dummy (shaders/dab.ts). Viewport is the full box (the cap map is
    // box-sized like the target, unlike the live canvas-sized map).
    if (capSlot && capMap) {
      const capPass = encoder.beginRenderPass({
        label: 'Dab Bake Cap',
        colorAttachments: [
          {
            view: capMap.createView(),
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
            loadOp: 'clear',
            storeOp: 'store',
          },
        ],
      });
      capPass.setPipeline(res.pipelineCache.getDabCapPipeline());
      capPass.setViewport(0, 0, width, height, 0, 1);
      capPass.setVertexBuffer(0, capSlot.buffer, capSlot.offset, capSlot.size);
      capPass.setBindGroup(0, uniformBindGroup, [uniformSlot.offset]);
      capPass.setBindGroup(1, tipBindGroup);
      // Group 2 MUST be bound even though fs_cap never reads it: Chrome/Dawn
      // computes static use at MODULE scope, and fs_dab (same module) reads
      // the confinement texture, so every pipeline built from the dab module
      // requires the group. Bind the shared all-white dummy — the same
      // layout-formality convention as the analytic tip's 1x1 white dummy
      // (shaders/dab.ts). NEVER pass the real confinement view here: the
      // ceiling is not clipped to the selection (that happens in fs_dab).
      capPass.setBindGroup(2, res.pipelineCache.getStrokeConfinementBindGroup());
      capPass.draw(6, dab.instanceCount);
      capPass.end();
    }

    // PREMULTIPLIED ACCUMULATOR RESTORE (colour-dynamics strokes): the stamp
    // pass accumulated premultiplied, so the bake target is un-premultiplied
    // back to the straight-alpha contract before the wet chain and the
    // readback — the identical restore the live spine's encodePostPass runs.
    // Single-colour strokes accumulate on the straight pipeline and skip this
    // entirely. The face un-premultiply compute reads the target and writes
    // the same-size scratch; the copy brings the straight form back.
    if (unpremScratch) {
      const bindGroup = device.createBindGroup({
        layout: res.pipelineCache.getFaceUnpremultiplyBindGroupLayout('rgba16float'),
        label: 'Dab Bake Unpremultiply BindGroup',
        entries: [
          { binding: 0, resource: target.createView() },
          { binding: 1, resource: unpremScratch.createView() },
        ],
      });
      const unpremPass = encoder.beginComputePass({ label: 'Dab Bake Unpremultiply' });
      unpremPass.setPipeline(res.pipelineCache.getFaceUnpremultiplyPipeline('rgba16float'));
      unpremPass.setBindGroup(0, bindGroup);
      unpremPass.dispatchWorkgroups(
        Math.ceil(width / FACE_UNPREMULTIPLY_WORKGROUP),
        Math.ceil(height / FACE_UNPREMULTIPLY_WORKGROUP),
        1,
      );
      unpremPass.end();
      encoder.copyTextureToTexture(
        { texture: unpremScratch },
        { texture: target },
        [width, height, 1],
      );
    }

    // CEILING CLAMP (Transfer Opacity armed strokes, shaders/dabCap.ts):
    // lower the accumulated alpha to the recorded cap-map ceiling — AFTER
    // the premultiplied restore (clamping the premultiplied domain would
    // distort ink colour) and BEFORE the wet chain, the identical link
    // order the live spine encodes. The bake target IS the ROI (box-tight,
    // instance positions box-local), so the ROI is the full box at a zero
    // origin — the same degenerate domain the wet and carve stages below
    // use. The shared `encodeDabCapClampPass` is THE single dispatch truth:
    // the live spine encodes through the same function, so preview and
    // commit cannot drift.
    if (capClampScratch && capMap) {
      encodeDabCapClampPass(encoder, device, res.pipelineCache, res.uniformRing, {
        format: 'rgba16float',
        sourceView: target.createView(),
        capView: capMap.createView(),
        outView: capClampScratch.createView(),
        outTexture: capClampScratch,
        targetTexture: target,
        roi: { x: 0, y: 0, width, height },
      });
    }

    // STROKE-LEVEL WET EDGES — the identical modulation the live spine's
    // `encodePostPass` encodes (the shared `encodeDabWetPasses`: blur H ->
    // blur V -> modulate -> copy back over the bake target), encoded after
    // the whole stamp stream has accumulated and before the readback. Wet
    // absent skips the passes entirely (byte-identical output). The bake
    // target was created with TEXTURE_BINDING so the passes can sample the
    // accumulated alpha; the scratches carry the same storage bits the pool's
    // filter transients use on the live path. The bake target is EXACTLY the
    // stroke box (instance positions are box-local), so the ROI is the full
    // box — same encoding shape as the live path, zero-offset domain.
    if (wet) {
      encodeDabWetPasses(encoder, device, res.pipelineCache, res.uniformRing, {
        format: 'rgba16float',
        sourceView: target.createView(),
        blurHView: scratches[wetBase].createView(),
        blurVView: scratches[wetBase + 1].createView(),
        outView: scratches[wetBase + 2].createView(),
        outTexture: scratches[wetBase + 2],
        targetTexture: target,
        roi: { x: 0, y: 0, width, height },
        bandPx: Math.min(DAB_WET_MAX_RADIUS, Math.max(1, wet.bandPx)),
      });
    }

    // STROKE-LEVEL TEXTURE CARVE — the identical modulation the live spine's
    // `encodePostPass` encodes last (shaders/dabTexture.ts): the accumulated,
    // wet-modulated alpha rescales once by the CANVAS-anchored weave, so
    // overlapping stamps reinforce the same pattern and the saturated fill
    // keeps its texture. The bake target is EXACTLY the stroke box (instance
    // positions are box-local), so the ROI is the full box at a zero origin
    // and the payload origin (the box offset) puts the weave on the same
    // canvas pixels the preview carved. A pattern bitmap that failed to
    // decode degrades to the 1x1 white dummy (the multiply identity) instead
    // of throwing: unlike the tip, a missing pattern is a graceful
    // one-modulation loss, and the gesture prewarms the decode before the
    // bake so the miss is a terminal failure, not a race.
    if (carveScratch && dab.texture) {
      const patternView =
        res.pipelineCache.getDabPatternView(dab.texture.assetId) ??
        res.pipelineCache.getDabPatternDummyView();
      encodeDabTextureCarve(encoder, device, res.pipelineCache, res.uniformRing, {
        format: 'rgba16float',
        sourceView: target.createView(),
        patternView,
        outView: carveScratch.createView(),
        outTexture: carveScratch,
        targetTexture: target,
        roi: { x: 0, y: 0, width, height },
        depth: dab.texture.depth,
        scale: dab.texture.scale,
        origin: dab.texture.origin,
      });
    }
    device.queue.submit([encoder.finish()]);

    // `mapAsync` in the readback fences on everything submitted before it, so
    // the pass result is guaranteed visible here.
    const raw = await readbackToPixels(device, target, {
      width,
      height,
      workingFormat: 'rgba16float',
      bitDepth: 32,
    });
    pixels = raw as Float32Array;
    // The readback has fenced on this submission, so the coverage bake's GPU
    // work is done — its cache entry is single-use dead weight now.
    sweepFrozenConfinementCache();
  } finally {
    for (const texture of scratches) texture.destroy();
    target.destroy();
  }

  // Straight-alpha linear floats → sRGB 8-bit → ImageBitmap (zero-copy via
  // `transferToImageBitmap`; the offscreen canvas is discarded right after).
  const imageData = new ImageData(workingLinearToSrgbBytes(pixels), width, height);
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Dab bake: OffscreenCanvas 2d context unavailable');
  ctx.putImageData(imageData, 0, 0);
  const bitmap = canvas.transferToImageBitmap();
  // The master is the SAME readback, requantized to the resident texture's
  // own container (f16 bit patterns) — one conversion pass, no second GPU
  // round trip. Straight alpha verbatim (f16 encodes it losslessly enough:
  // alpha precision at f16 far exceeds the 8-bit display track).
  const highDepthSource: HighDepthSource = {
    data: linearFloatToFloat16(pixels),
    width,
    height,
    dataFormat: 'rgba16float',
  };
  return { bitmap, highDepthSource };
}
