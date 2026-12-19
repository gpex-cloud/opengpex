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
 * dabCap.ts — The dab brush's Transfer-Opacity CEILING CLAMP post pass
 * (embedded WGSL + uniform pack + the single shared encoder).
 *
 * THE FEATURE: the Transfer Opacity dial arms a per-pixel accumulation
 * ceiling on the finished stroke (`DabParams.transferCeiling`). While a
 * stroke accumulates through fixed hardware blending, no pass may read AND
 * write the same texture, so the ceiling is recorded in a parallel
 * rg8unorm CAP MAP (R = ceiling value, G = recorded flag — written by the
 * `fs_cap` fragment entry in shaders/dab.ts under a MAX blend that ratchets
 * R to the highest ceiling and G to 1). This module holds the other half:
 * after the whole stamp stream has accumulated (and after the premultiplied
 * restore — clamping the premultiplied domain would distort ink colour),
 * one compute pass lowers the accumulated alpha:
 *
 *   A' = flag > 0 ? min(A, cap) : A
 *
 * rgb passes through VERBATIM (the straight-alpha contract — drawLayer
 * premultiplies downstream), so the clamp is a pure alpha rescale: it caps
 * the stroke's opacity without touching its colour, and pixels with zero
 * accumulated alpha stay exactly zero.
 *
 * WHY THE FLAG GUARD (the two zero cases): the cap map starts at zero and
 * the MAX blend can only raise values, so a texel the cap pass never
 * touched holds G = 0, R = 0. A bare `min(A, cap)` would then ERASE the ink
 * of any texel that carries ink without a ceiling record — the stamp
 * stream's tail-guard instances are re-stamped live every frame while their
 * arc-windowed tangent may still flip, so a stamp's rasterized contour can
 * drift sub-texels between frames and leave a few fringe texels inked this
 * frame yet unrecorded in the per-stamp-once cap map. The G flag separates
 * the two zeros: G = 0 (never recorded) passes the accumulated alpha
 * through untouched; G = 1 with R = 0 (recorded a zero ceiling — the
 * amount = 1 + pressure = 0 stamp) clamps to zero, which is exactly the
 * shipped behaviour for a zero-pressure stamp (it deposits no ink at all).
 *
 * ROI DISCIPLINE: the clamp only matters where the accumulated alpha can be
 * non-zero — the ink tight box (band 0, the same `computeDabWetStrokeRoi`
 * rect the carve rides). Outside the box A = 0 and the pass is a no-op, so
 * the live drag path runs it on exactly that sub-rect: one ROI-sized
 * storage scratch (bind 2), dispatch and read/write ROI-local, then one
 * `copyTextureToTexture` back over the transient at the ROI origin (the
 * bake target is already stroke-tight, so its ROI is the full box at a zero
 * origin). The transient is only ever READ by the pass and rewritten by the
 * copy — the same view->view hop discipline as the wet and carve passes; no
 * same-texture read+write ever exists.
 *
 * COORDINATE PARITY: the source read translates the ROI-local pixel by the
 * ROI origin (zero when the source is already ROI-local), and the cap map
 * shares the source transient's texel grid on BOTH paths — the live cap map
 * is canvas-sized like the canvas-sized preview transient (origin 0,0), the
 * bake cap map is box-sized like the box-tight bake target — so the same
 * roi translation addresses both textures and every recorded ceiling lands
 * on the exact texel its stamp inked. Both paths allocate the cap map in
 * rg8unorm, so the ceiling quantization is byte-identical live vs bake.
 *
 * ONE SHARED ENCODER (`encodeDabCapClampPass`): the live spine's post pass
 * and the offscreen bake both encode through it — ONE source of dispatch
 * truth means preview and commit cannot drift; each caller hands in its own
 * views/scratch/ring and gets byte-identical encoding over `spec.roi`.
 *
 * DETERMINISM: a pure function of (source texels, cap texels) — point
 * loads, no sampler, no randomness — so preview, bake and export produce
 * byte-identical clamping for identical accumulation.
 *
 * @module core/gpu/shaders/dabCap
 */

import type { PipelineCache } from '@opengpex/editor/core/engine/gpu/resources/PipelineCache';
import type { BufferRing } from '@opengpex/editor/core/engine/gpu/resources/BufferRing';
import type { DabWetRoi } from '@opengpex/editor/core/engine/gpu/shaders/dabWet';

/** Compute workgroup extent — mirrors the face un-premultiply precedent (8x8). */
export const DAB_CAP_CLAMP_WORKGROUP = 8;

/** sizeof the clamp uniform block (tex_w, tex_h, roi_x, roi_y + 4 pads). */
export const DAB_CAP_CLAMP_UNIFORM_SIZE = 32;

/**
 * Clamp uniform block — the ROI domain + the source read origin, all f32
 * lanes. `tex_w`/`tex_h` are the ROI dims (the dispatch domain);
 * `roi_x`/`roi_y` translate ROI-local pixels into BOTH source textures (the
 * transient and the cap map share one texel grid — see the module header).
 */
export function packDabCapClampUniform(
  width: number,
  height: number,
  roiX = 0,
  roiY = 0,
): Float32Array {
  const data = new Float32Array(DAB_CAP_CLAMP_UNIFORM_SIZE / 4);
  data[0] = width;
  data[1] = height;
  data[2] = roiX;
  data[3] = roiY;
  return data;
}

/**
 * The whole-stroke ceiling clamp: the accumulated transient (bind 0) and the
 * rg8unorm cap map (bind 1) are read pointwise at the ROI-translated pixel;
 * the output scratch (bind 2) carries the transient's rgb verbatim with the
 * alpha lowered to the recorded ceiling wherever the cap map's flag lane
 * says a ceiling was recorded (bind 3 uniform: ROI domain + read origin).
 */
export function buildDabCapClampWgsl(format: 'rgba16float' | 'rgba32float'): string {
  return /* wgsl */ `
struct DabCapClampUniforms {
  // offset 0 — ROI width in px (dispatch/write guard; a pooled scratch may
  // be POT-larger than its content and stale texels beyond the ROI rect
  // must never be copied back).
  tex_w     : f32,
  // offset 4 — ROI height in px.
  tex_h     : f32,
  // offset 8 — ROI origin x in the SOURCE texel grid: both the transient
  // (bind 0) and the cap map (bind 1) share that grid (canvas-sized on the
  // live preview, box-sized on the bake), so ONE translation locates the
  // pixel in both. Zero when the source is already ROI-local (the bake).
  roi_x     : f32,
  // offset 12 — ROI origin y in the source texel grid.
  roi_y     : f32,
  // offsets 16..28 — tail padding to the 16-byte uniform alignment.
  pad0 : f32,
  pad1 : f32,
  pad2 : f32,
  pad3 : f32,
}

@group(0) @binding(0) var src_tex : texture_2d<f32>;
@group(0) @binding(1) var cap_tex : texture_2d<f32>;
@group(0) @binding(2) var dst_tex : texture_storage_2d<${format}, write>;
@group(0) @binding(3) var<uniform> u : DabCapClampUniforms;

@compute @workgroup_size(${DAB_CAP_CLAMP_WORKGROUP}, ${DAB_CAP_CLAMP_WORKGROUP}, 1)
fn cs_dab_cap_clamp(@builtin(global_invocation_id) gid : vec3<u32>) {
  let dims = vec2<u32>(u32(u.tex_w), u32(u.tex_h));
  if (gid.x >= dims.x || gid.y >= dims.y) {
    return;
  }
  let xy = vec2<i32>(gid.xy);
  let roi_origin = vec2<i32>(i32(u.roi_x), i32(u.roi_y));
  // Point loads (no sampler, no filtering): the transient pixel and its cap
  // map counterpart sit on the same texel grid, so one origin serves both.
  let p = textureLoad(src_tex, xy + roi_origin, 0);
  let c = textureLoad(cap_tex, xy + roi_origin, 0);
  // FLAG GUARD — the two zeros must never collapse: c.g = 0 means no
  // ceiling was ever recorded at this texel (the tail-drift fringe carries
  // ink but no record), so the accumulated alpha passes through untouched —
  // a bare min(A, 0) here would erase that ink. c.g = 1 with c.r = 0 means
  // a ZERO ceiling was recorded (amount 1 + pressure 0) and the texel
  // clamps to zero, matching the shipped zero-pressure behaviour. rgb is
  // the transient's verbatim (straight-alpha contract: drawLayer
  // premultiplies downstream) — only the alpha lane is lowered.
  let out_a = select(p.a, min(p.a, c.r), c.g > 0.0);
  textureStore(dst_tex, xy, vec4<f32>(p.rgb, out_a));
}
`;
}

/** Everything one ceiling clamp needs: the accumulated transient plus an
 * ROI-sized output scratch, the stroke's rg8unorm cap map, and the ROI. */
export interface DabCapClampSpec {
  /** Storage/sample format of the transient and the output scratch. */
  readonly format: 'rgba16float' | 'rgba32float';
  /** View of the accumulated transient — read and lowered by the clamp. */
  readonly sourceView: GPUTextureView;
  /** View of the stroke's rg8unorm cap map (R ceiling / G recorded flag). */
  readonly capView: GPUTextureView;
  readonly outView: GPUTextureView;
  /** Output scratch texture — copied back over the target after the clamp. */
  readonly outTexture: GPUTexture;
  /** The transient texture the clamp is copied back onto. */
  readonly targetTexture: GPUTexture;
  /**
   * The stroke sub-rect the clamp runs on: the ink tight box (band 0 —
   * outside it the accumulated alpha is 0 and the pass is a no-op), clamped
   * to the transient. The scratch is ROI-sized, the dispatch and read/write
   * are ROI-local, and the copy-back lands at the ROI origin.
   */
  readonly roi: DabWetRoi;
}

/**
 * The single ceiling-clamp encoder shared by the live spine's post pass and
 * the offscreen bake: clamp -> copy back. ONE source of dispatch truth means
 * preview and commit cannot drift — both callers hand in their own
 * scratch/views/ring and get byte-identical encoding over `spec.roi`.
 */
export function encodeDabCapClampPass(
  encoder: GPUCommandEncoder,
  device: GPUDevice,
  pipelineCache: PipelineCache,
  uniformRing: BufferRing,
  spec: DabCapClampSpec,
): void {
  const roi = spec.roi;
  const workgroupsX = Math.ceil(roi.width / DAB_CAP_CLAMP_WORKGROUP);
  const workgroupsY = Math.ceil(roi.height / DAB_CAP_CLAMP_WORKGROUP);
  const layout = pipelineCache.getDabCapClampBindGroupLayout(spec.format);
  const slot = uniformRing.writeSlot(packDabCapClampUniform(roi.width, roi.height, roi.x, roi.y));
  const bindGroup = device.createBindGroup({
    layout,
    label: 'Dab Cap Clamp BindGroup',
    entries: [
      { binding: 0, resource: spec.sourceView },
      { binding: 1, resource: spec.capView },
      { binding: 2, resource: spec.outView },
      { binding: 3, resource: { buffer: uniformRing.getBuffer(), offset: 0, size: DAB_CAP_CLAMP_UNIFORM_SIZE } },
    ],
  });
  const clampPass = encoder.beginComputePass({ label: 'Dab Cap Clamp' });
  clampPass.setPipeline(pipelineCache.getDabCapClampPipeline(spec.format));
  clampPass.setBindGroup(0, bindGroup, [slot.offset]);
  clampPass.dispatchWorkgroups(workgroupsX, workgroupsY, 1);
  clampPass.end();

  // Copy the clamped ROI sub-rect back over the transient at the ROI origin:
  // the out scratch is ROI-local (written from 0,0), the transient was only
  // ever READ by the pass above, and this copy is its single write — no
  // same-texture read+write anywhere.
  encoder.copyTextureToTexture(
    { texture: spec.outTexture },
    { texture: spec.targetTexture, origin: [roi.x, roi.y, 0] },
    [roi.width, roi.height, 1],
  );
}
