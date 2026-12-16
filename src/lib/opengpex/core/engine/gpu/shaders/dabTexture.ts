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
 * dabTexture.ts — The dab brush's STROKE-LEVEL texture-carve post pass
 * (embedded WGSL + the whole Canvas-Texture feature contract).
 *
 * WHY A POST PASS (and not a fragment-stage modulation): the weave pattern is
 * a property of the FINISHED stroke applied to the CANVAS, not of the
 * individual stamps. The earlier per-stamp carve (multiplying each stamp's
 * coverage inside `fs_dab` at a per-stamp hashed phase) failed under dense
 * overlap for two reasons: (1) overlapping stamps sampled the pattern at
 * decorrelated phases, so their carve contributions averaged away — a
 * charcoal-style spacing stacks five-plus stamps per pixel and the visible
 * weave contrast collapsed toward zero; (2) per-stamp flow accumulates alpha
 * toward the 1.0 saturation ceiling, and coverage sitting at the ceiling has
 * no headroom left for a multiplicative carve — the fill went flat exactly
 * where the texture was most expected. Reference semantics carve the
 * ACCUMULATED mask once per stroke, with the pattern anchored to the shared
 * space, so overlapping stamps REINFORCE the same weave instead of washing it
 * out and the saturated interior keeps its texture.
 *
 * THE ALGORITHM: after the whole stamp stream has accumulated (and after any
 * premultiplied-accumulator restore and the wet-edges modulation — the wet
 * rim weight is estimated on the uncarved alpha, and the carve then applies
 * to the complete stroke including its rim, the natural ink-into-paper
 * order), every texel of the stroke ROI gets
 *
 *   A' = A * mix(1 - depth, 1, tex(world)),
 *
 * rgb verbatim. The straight-alpha contract means the multiply is a pure
 * alpha rescale: drawLayer premultiplies downstream, and zero-alpha texels
 * stay zero (the multiply is exact). depth 0 (and an absent texture lane)
 * skips the pass entirely — the byte-identity baseline.
 *
 * WORLD ANCHORING (preview/commit parity): the pattern sample coordinate is
 * the texel's CANVAS pixel, `world = source texel + origin`, where `origin`
 * is the transient's box offset in canvas px — (0, 0) on the canvas-sized
 * drag preview, the bake-box offset on the box-tight commit target. Both
 * coordinate frames therefore address the SAME canvas pixels and the
 * committed weave lands exactly where the preview showed it (the identical
 * parity mechanism the noise dissolve's `noise_origin` uses). The weave tile
 * repeats in canvas space at `100 / scale` tiles per tile width
 * (`uv = world * (100/scale) / tileSize`, tileSize read from the bound
 * pattern via textureDimensions — the builtin tile is 64 px), with the
 * repeat wrapping carried by the bind group's REPEAT-addressed sampler.
 *
 * ONE COMPUTE PASS over a STROKE ROI, one shared encode
 * (`encodeDabTextureCarve`): reads the accumulated transient (bind 0), the
 * pattern tile + repeat sampler (binds 1/2), writes an ROI-sized storage
 * scratch (bind 3) whose sub-rect the caller copies back over the transient
 * at the ROI origin — the transient is only ever READ by the pass and
 * rewritten by the copy, so no same-texture read+write ever exists (the same
 * view->view hop discipline as the wet pass). The live drag path sizes the
 * ROI with `computeDabWetStrokeRoi` at band 0 (the ink tight box — the carve
 * has no blur support, so it needs no margin band), and the bake target is
 * already stroke-tight, so its ROI is the full box at a zero origin.
 *
 * DETERMINISM: the pass is a pure function of (source texels, pattern texels,
 * uniforms) — no randomness, no per-stamp salt — so preview, bake and export
 * produce byte-identical carving for identical accumulation.
 *
 * @module core/gpu/shaders/dabTexture
 */

import type { PipelineCache } from '@opengpex/editor/core/engine/gpu/resources/PipelineCache';
import type { BufferRing } from '@opengpex/editor/core/engine/gpu/resources/BufferRing';
import type { DabWetRoi } from '@opengpex/editor/core/engine/gpu/shaders/dabWet';

/** Compute workgroup extent — mirrors the face un-premultiply precedent (8x8). */
export const DAB_TEXTURE_CARVE_WORKGROUP = 8;

/** sizeof the carve uniform block (depth, scale, origin xy, ROI origin xy + 2 pads). */
export const DAB_TEXTURE_CARVE_UNIFORM_SIZE = 32;

/**
 * Carve uniform block — depth / scale / the transient's canvas origin / the
 * ROI origin in the source transient, all f32 lanes. The shader clamps the
 * dial inputs (depth 0..1, scale against a 10 percent floor) so a malformed
 * payload can never push the multiply out of range.
 */
export function packDabTextureCarveUniform(
  depth: number,
  scale: number,
  originX: number,
  originY: number,
  roiX = 0,
  roiY = 0,
): Float32Array {
  const data = new Float32Array(DAB_TEXTURE_CARVE_UNIFORM_SIZE / 4);
  data[0] = depth;
  data[1] = scale;
  data[2] = originX;
  data[3] = originY;
  data[4] = roiX;
  data[5] = roiY;
  return data;
}

/**
 * The whole-stroke texture carve: the accumulated transient (bind 0) is
 * alpha-rescaled by the canvas-anchored weave sample (binds 1/2) and written
 * to the ROI-sized storage scratch (bind 3). The source read translates the
 * ROI-local pixel by the ROI origin (zero when the source is already
 * ROI-local, as on the box-tight bake target); the pattern uv derives from
 * the CANVAS pixel (source texel + the transient's box origin), so both
 * coordinate frames carve the same canvas lattice.
 */
export function buildDabTextureCarveWgsl(format: 'rgba16float' | 'rgba32float'): string {
  return /* wgsl */ `
struct DabTextureCarveUniforms {
  // offset 0 — carve depth 0..1: the pattern's darkest texel multiplies the
  // accumulated alpha by 1 - depth; its brightest leaves the alpha verbatim.
  // depth 0 is the exact multiply identity.
  depth   : f32,
  // offset 4 — pattern repeat scale in percent (10..400): canvas pixels are
  // multiplied by 100/scale before normalizing by the tile extent, so 100 =
  // one full tile per 64 canvas px, 200 = a 2x denser lattice, 50 = one tile
  // per 128 canvas px. Clamped in the shader against a 10 floor.
  scale   : f32,
  // offset 8 — the transient's box origin x in canvas px (0,0 on the
  // canvas-sized preview; the bake-box offset at commit). This is the
  // parity lane: world = source texel + origin keeps both coordinate frames
  // on the same canvas pixels.
  origin_x : f32,
  // offset 12 — the transient's box origin y in canvas px.
  origin_y : f32,
  // offset 16 — ROI origin x in the SOURCE transient texel grid (zero when
  // the source is already ROI-local, as the box-tight bake target is).
  roi_x   : f32,
  // offset 20 — ROI origin y in the source transient texel grid.
  roi_y   : f32,
  // offsets 24..28 — tail padding to the 16-byte uniform alignment.
  pad0 : f32,
  pad1 : f32,
}

@group(0) @binding(0) var src_tex : texture_2d<f32>;
@group(0) @binding(1) var pattern_tex : texture_2d<f32>;
@group(0) @binding(2) var pattern_smp : sampler;
@group(0) @binding(3) var dst_tex : texture_storage_2d<${format}, write>;
@group(0) @binding(4) var<uniform> u : DabTextureCarveUniforms;

@compute @workgroup_size(${DAB_TEXTURE_CARVE_WORKGROUP}, ${DAB_TEXTURE_CARVE_WORKGROUP}, 1)
fn cs_dab_texture_carve(@builtin(global_invocation_id) gid : vec3<u32>) {
  let dims = textureDimensions(dst_tex);
  if (gid.x >= dims.x || gid.y >= dims.y) {
    return;
  }
  let xy = vec2<i32>(gid.xy);
  // The accumulated transient is full-size on the live path: translate the
  // ROI-local pixel into source coordinates (zero-based on the bake target).
  let src_xy = xy + vec2<i32>(i32(u.roi_x), i32(u.roi_y));
  let p = textureLoad(src_tex, src_xy, 0);
  // Canvas pixel of this texel: source texel + the transient's box origin.
  // Preview (origin 0,0, ROI = the tight box inside the canvas-sized
  // transient) and bake (origin = the box offset, ROI = the whole box) land
  // the same world pixel for the same canvas position — the committed weave
  // cannot drift from the previewed one.
  let world = vec2<f32>(src_xy) + vec2<f32>(u.origin_x, u.origin_y);
  // Repeat uv: canvas pixels × (100/scale) normalized by the tile extent.
  // The tile size is read from the bound pattern (textureDimensions), so the
  // formula carries no baked-in constant; the REPEAT-addressed sampler wraps
  // the lattice beyond one tile.
  let tile = vec2<f32>(textureDimensions(pattern_tex, 0));
  let uv = world * (100.0 / max(u.scale, 10.0)) / tile;
  let tex = textureSampleLevel(pattern_tex, pattern_smp, uv, 0.0).a;
  // The carve multiplies the FINISHED alpha once (overlap-independent: it
  // cannot saturate away); rgb passes through untouched (the straight-alpha
  // contract — drawLayer premultiplies downstream).
  let alpha = p.a * mix(1.0 - clamp(u.depth, 0.0, 1.0), 1.0, tex);
  textureStore(dst_tex, xy, vec4<f32>(p.rgb, alpha));
}
`;
}

/** Everything one texture carve needs: the accumulated transient plus an
 * ROI-sized output scratch, the resolved pattern view, and the carve dials. */
export interface DabTextureCarveSpec {
  /** Storage/sample format of the transient and the output scratch. */
  readonly format: 'rgba16float' | 'rgba32float';
  /** View of the accumulated transient — read by the carve. */
  readonly sourceView: GPUTextureView;
  /**
   * View of the pattern tile (brightness in alpha, seamlessly repeatable) —
   * resolved from the payload's asset id through the pipeline cache's GPU
   * pattern cache; callers fall back to the cache's 1x1 white dummy when the
   * bitmap is not decoded yet (tex 1 is the multiply identity, so the stroke
   * still lands, just uncarved — the same graceful degradation the retired
   * fragment binding had).
   */
  readonly patternView: GPUTextureView;
  readonly outView: GPUTextureView;
  /** Output scratch texture — copied back over the target after the carve. */
  readonly outTexture: GPUTexture;
  /** The transient texture the carve is copied back onto. */
  readonly targetTexture: GPUTexture;
  /**
   * The stroke sub-rect the carve runs on: the ink tight box (no blur
   * support, so no margin band), clamped to the transient. The scratch is
   * ROI-sized, the dispatch and read/write are ROI-local, and the copy-back
   * lands at the ROI origin.
   */
  readonly roi: DabWetRoi;
  /** Carve depth 0..1 (payload fraction; the shader clamps again). */
  readonly depth: number;
  /** Pattern repeat scale in percent (10..400). */
  readonly scale: number;
  /** The transient's box origin in canvas px (parity lane, see the header). */
  readonly origin: readonly [number, number];
}

/**
 * The single texture-carve encoder shared by the live spine's post pass and
 * the offscreen bake: carve -> copy back. ONE source of dispatch truth means
 * preview and commit cannot drift — both callers hand in their own
 * scratch/views/ring and get byte-identical encoding over `spec.roi`.
 */
export function encodeDabTextureCarve(
  encoder: GPUCommandEncoder,
  device: GPUDevice,
  pipelineCache: PipelineCache,
  uniformRing: BufferRing,
  spec: DabTextureCarveSpec,
): void {
  const roi = spec.roi;
  const workgroupsX = Math.ceil(roi.width / DAB_TEXTURE_CARVE_WORKGROUP);
  const workgroupsY = Math.ceil(roi.height / DAB_TEXTURE_CARVE_WORKGROUP);
  const layout = pipelineCache.getDabCarveBindGroupLayout(spec.format);
  const slot = uniformRing.writeSlot(
    packDabTextureCarveUniform(spec.depth, spec.scale, spec.origin[0], spec.origin[1], roi.x, roi.y),
  );
  const bindGroup = device.createBindGroup({
    layout,
    label: 'Dab Texture Carve BindGroup',
    entries: [
      { binding: 0, resource: spec.sourceView },
      { binding: 1, resource: spec.patternView },
      { binding: 2, resource: pipelineCache.getDabPatternSampler() },
      { binding: 3, resource: spec.outView },
      { binding: 4, resource: { buffer: uniformRing.getBuffer(), offset: 0, size: DAB_TEXTURE_CARVE_UNIFORM_SIZE } },
    ],
  });
  const carvePass = encoder.beginComputePass({ label: 'Dab Texture Carve' });
  carvePass.setPipeline(pipelineCache.getDabCarvePipeline(spec.format));
  carvePass.setBindGroup(0, bindGroup, [slot.offset]);
  carvePass.dispatchWorkgroups(workgroupsX, workgroupsY, 1);
  carvePass.end();

  // Copy the carved ROI sub-rect back over the transient at the ROI origin:
  // the out scratch is ROI-local (written from 0,0), the transient was only
  // ever READ by the pass above, and this copy is its single write — no
  // same-texture read+write anywhere.
  encoder.copyTextureToTexture(
    { texture: spec.outTexture },
    { texture: spec.targetTexture, origin: [roi.x, roi.y, 0] },
    [roi.width, roi.height, 1],
  );
}
