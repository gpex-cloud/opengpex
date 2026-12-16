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
 * dabWet.ts — The dab brush's STROKE-LEVEL wet-edges post pass (embedded WGSL
 * + the whole wet feature contract).
 *
 * WHY A POST PASS (and not a fragment-stage modulation): the watercolor look
 * is a property of the FINISHED stroke — the rim deposits more ink than the
 * flat body — and the earlier per-stamp attempt (modulating each stamp's
 * coverage by its own per-fragment screen-space derivative inside `fs_dab`)
 * failed on real hardware for three reasons: (1) with high flow + dense
 * overlap the interior saturates toward alpha 1 no matter what the per-stamp
 * interior scale is, so a rim boost clamps to 1 and the contrast vanishes;
 * (2) the derivative is polluted by grain/textile high frequencies INSIDE
 * the tip (charcoal bodies, texture-combine edges light up as fake "edges");
 * (3) fully soft tips (hardness 0) have a near-flat coverage ramp, so the
 * derivative is ~0 and the effect disappears exactly where a watercolor rim
 * is most wanted.
 *
 * THE ALGORITHM: let A(p) be the accumulated straight alpha of the whole
 * stamp stream and B(p) its box-blur average over a band around p. The
 * relative local excess
 *
 *   rel = (A - B) / max(A, 1e-4)
 *
 * is ~0 in the flat interior, rises toward 1 on the outer rim of the stroke
 * (where the band average B drops below A because much of the band lies
 * outside the ink), and stays 0 where A is 0 (nothing outside the stroke is
 * ever touched). A rim weight `w = saturate((rel - floor) / span)` gates the
 * modulation `A' = A * mix(interiorScale, 1, w)`: the interior attenuates to
 * `interiorScale`, the outer band keeps its deposited alpha, and the
 * contrast comes from the interior darkening alone (there is NO rim boost —
 * nothing above 1, so dense-overlap saturation cannot cancel the look).
 * Because A' is a pure multiplicative rescale of A, rgb passes through
 * untouched (the straight-alpha contract: drawLayer premultiplies downstream)
 * and pixels outside the stroke (A = 0) stay 0. Isolated stamps grow their
 * own rim ring (the per-dab look), grain inside the body scales uniformly
 * with A (no noise amplification), and a soft tip's rim is simply the
 * accumulated-alpha contour (works at any hardness).
 *
 * THREE COMPUTE PASSES over a STROKE ROI, one shared encode
 * (`encodeDabWetPasses`):
 *   1. box blur H — A's alpha, horizontal taps -> scratch H (alpha only;
 *      rgb of the intermediates is meaningless, written 0),
 *   2. box blur V — scratch H -> scratch V (the separable 2D box average B),
 *   3. modulate  — reads A (bind 0) and B (bind 1), writes A' (bind 2).
 * The caller then `copyTextureToTexture`s the output back over the transient.
 * SAME-TEXTURE read+write is forbidden by WebGPU validation, so every pass
 * is a pure view->view hop through pooled scratches; the transient itself is
 * only ever READ by the passes and rewritten once by the final copy.
 *
 * WHY A ROI (and not the whole transient): the modulation is a pure function
 * of the accumulated alpha A, and A is identically 0 outside the stroke
 * stamp's bounding box (a stamp's coverage lives inside its own quad, and
 * every quad sits inside the bbox). Pixels farther than `bandPx` from the
 * bbox have a box average B over an all-zero neighbourhood, so rel = 0 and
 * the modulation writes A back verbatim — a no-op. The whole three-pass
 * pipeline therefore only MATTERS inside the bbox grown by the band, and the
 * live drag path runs it on exactly that sub-rect: scratch trio, dispatches
 * and copy-back all sized to the ROI instead of the canvas-sized transient
 * (the drag-frame cost drops from O(canvas) to O(stroke)).
 *
 * ROI-DOMAIN CLAMPING IS SEMANTICS-PRESERVING: every pass treats the ROI as
 * its complete domain — taps clamp against the ROI edges (edge-extend) and
 * reads of the full-size source translate ROI-local coords by the ROI
 * origin. Where the two domains could disagree — a tap beyond the ROI edge
 * — the whole-domain read lands more than `bandPx` outside the bbox, where
 * A is 0, and the ROI-edge texel it clamps to is also 0 (the ROI edge is
 * `bandPx` outside the bbox). Equal values in, equal average out: the ROI
 * result is byte-identical to the whole-transient result over the ROI.
 * Callers pass the bbox+band rect (`DabBrushRenderer.computeDabWetStrokeRoi`
 * derives it; the bake's target is already stroke-tight and rides the
 * full-box ROI).
 *
 * DETERMINISM: every pass is a pure function of (source texels, uniforms) —
 * clamp-addressed taps, integer radii, no randomness — so preview, bake and
 * export produce byte-identical modulation for identical accumulation. The
 * feel constants (floor / span / interiorScale) live in the modulate UNIFORM
 * (not WGSL consts) so tuning and golden comparisons pin them in one place.
 *
 * @module core/gpu/shaders/dabWet
 */

import type { PipelineCache } from '@opengpex/editor/core/engine/gpu/resources/PipelineCache';
import type { BufferRing } from '@opengpex/editor/core/engine/gpu/resources/BufferRing';

/** Compute workgroup extent — mirrors the face un-premultiply precedent (8x8). */
export const DAB_WET_WORKGROUP = 8;

/** Upper bound of the blur band radius: taps loop over this constant span. */
export const DAB_WET_MAX_RADIUS = 32;

/** Modulate uniform: rel value below which a pixel is unconditionally interior. */
export const DAB_WET_REL_FLOOR = 0.06;

/** Modulate uniform: rel range mapped onto the 0..1 rim weight ramp. */
export const DAB_WET_REL_SPAN = 0.3;

/** Modulate uniform: interior attenuation applied at rim weight 0. Real-machine
 * tuned: 0.35 read as a hollow pie (repeated passes saturate the interior to
 * alpha 1.0, so the flat 35% floor went fully gray against the bright rim);
 * 0.55 keeps the fill's saturation while staying clearly lighter than the
 * rim deposit. */
export const DAB_WET_INTERIOR_SCALE = 0.55;

/** sizeof the blur uniform block (radius, direction, tex_w, tex_h, roi_x, roi_y + 2 pads). */
export const DAB_WET_BLUR_UNIFORM_SIZE = 32;

/** sizeof the modulate uniform block (floor, span, interiorScale, tex_w, tex_h, roi_x, roi_y + 1 pad). */
export const DAB_WET_MODULATE_UNIFORM_SIZE = 32;

/**
 * The wet-edge band radius for a brush, derived from its diameter (`size`,
 * logical px): 15% of the diameter, clamped to a 2..32 px working range and
 * rounded to whole px (the blur radius is an integer tap count, and the
 * integer form keeps the cache signatures stable literals). Real-machine
 * tuned from 30%: on a filled blob the old wide band read as a ragged fringe
 * around a hollow pie — 15% keeps the watercolor sink tight. Translation-time
 * policy: the scene translator derives `DabParams.wet.bandPx` with this, and
 * the gesture's bake request derives the identical value from the frozen
 * brush size so preview and commit cannot drift.
 */
export function dabWetBandPx(size: number): number {
  return Math.round(Math.min(DAB_WET_MAX_RADIUS, Math.max(2, size * 0.15)));
}

/**
 * Blur uniform block — radius / direction / ROI domain + source read origin,
 * all f32 lanes. `width`/`height` are the ROI dims (the tap-clamp and
 * dispatch domain); `offsetX`/`offsetY` translate ROI-local pixel coords into
 * the SOURCE texture (zero when the source is already ROI-local, as the
 * vertical blur's scratch is).
 */
export function packDabWetBlurUniform(
  radius: number,
  direction: 0 | 1,
  width: number,
  height: number,
  offsetX = 0,
  offsetY = 0,
): Float32Array {
  const data = new Float32Array(DAB_WET_BLUR_UNIFORM_SIZE / 4);
  data[0] = radius;
  data[1] = direction;
  data[2] = width;
  data[3] = height;
  data[4] = offsetX;
  data[5] = offsetY;
  return data;
}

/**
 * Modulate uniform block — the three feel constants + ROI domain + the
 * origin that translates ROI-local pixels into the A (transient) source.
 */
export function packDabWetModulateUniform(width: number, height: number, offsetX = 0, offsetY = 0): Float32Array {
  const data = new Float32Array(DAB_WET_MODULATE_UNIFORM_SIZE / 4);
  data[0] = DAB_WET_REL_FLOOR;
  data[1] = DAB_WET_REL_SPAN;
  data[2] = DAB_WET_INTERIOR_SCALE;
  data[3] = width;
  data[4] = height;
  data[5] = offsetX;
  data[6] = offsetY;
  return data;
}

/**
 * Separable box-blur pass (one pipeline, direction selected by the uniform):
 * averages the SOURCE's alpha over `2*radius+1` taps along one axis and
 * writes the result into the storage target's alpha (rgb 0 — intermediates
 * carry no colour). Taps clamp against the CONTENT rect (`tex_w`/`tex_h`,
 * not the allocated POT extent of a pooled scratch): outside the stroke
 * alpha is 0 and inside the clamp is edge-extend, both harmless to the rim
 * estimate. The tap loop runs over the CONSTANT max-radius span and gates
 * each tap against the uniform radius — a statically bounded loop over a
 * runtime band, so no driver-facing dynamic loop bounds.
 */
export function buildDabWetBlurWgsl(format: 'rgba16float' | 'rgba32float'): string {
  return /* wgsl */ `
struct DabWetBlurUniforms {
  // offset 0 — blur half-extent in px (integer-valued; clamped against the
  // constant max below so a malformed uniform can never over-run the loop).
  radius    : f32,
  // offset 4 — tap axis: 0 = horizontal (x neighbours), 1 = vertical.
  direction : f32,
  // offset 8 — ROI width in px: the dispatch/tap-clamp domain. A pooled
  // scratch may be POT-larger than its content, and stale texels beyond the
  // ROI rect must never feed the average.
  tex_w     : f32,
  // offset 12 — ROI height in px.
  tex_h     : f32,
  // offset 16 — ROI origin in the SOURCE texture (texels): ROI-local pixels
  // translate by this when reading. Zero when the source is already
  // ROI-local (the vertical blur reads its ROI-sized scratch from 0,0).
  roi_x     : f32,
  // offset 20 — ROI origin y in the source texture.
  roi_y     : f32,
  // offsets 24..28 — tail padding to the 16-byte uniform alignment.
  pad0 : f32,
  pad1 : f32,
}

@group(0) @binding(0) var src_tex : texture_2d<f32>;
@group(0) @binding(1) var dst_tex : texture_storage_2d<${format}, write>;
@group(0) @binding(2) var<uniform> u : DabWetBlurUniforms;

@compute @workgroup_size(${DAB_WET_WORKGROUP}, ${DAB_WET_WORKGROUP}, 1)
fn cs_dab_wet_blur(@builtin(global_invocation_id) gid : vec3<u32>) {
  let dims = vec2<u32>(u32(u.tex_w), u32(u.tex_h));
  if (gid.x >= dims.x || gid.y >= dims.y) {
    return;
  }
  let xy = vec2<i32>(gid.xy);
  let radius = clamp(i32(u.radius), 1, ${DAB_WET_MAX_RADIUS});
  let step = select(vec2<i32>(1, 0), vec2<i32>(0, 1), u.direction > 0.5);
  let hi = vec2<i32>(dims) - vec2<i32>(1, 1);
  // ROI read origin in the source texture (0,0 for ROI-local sources).
  let roi_origin = vec2<i32>(i32(u.roi_x), i32(u.roi_y));
  var sum = 0.0;
  // Statically bounded tap loop (the constant max radius) with a per-tap
  // gate against the uniform band — WGSL-safe loop bounds, exact box window.
  for (var i = -${DAB_WET_MAX_RADIUS}; i <= ${DAB_WET_MAX_RADIUS}; i = i + 1) {
    if (i < -radius || i > radius) {
      continue;
    }
    // Taps clamp against the ROI rect (ROI-local edge-extend). The ROI is
    // the stroke bbox grown by the band, so a tap pushed past the ROI edge
    // reads source texels that are 0 there anyway — clamping to the ROI
    // edge (also 0) leaves the average identical to the whole-texture blur.
    let tap = clamp(xy + step * i, vec2<i32>(0, 0), hi);
    sum = sum + textureLoad(src_tex, tap + roi_origin, 0).a;
  }
  let count = f32(2 * radius + 1);
  // Alpha-only output: the intermediates' rgb is meaningless (the modulate
  // pass reads only .a), so 0 keeps the scratch well-defined.
  textureStore(dst_tex, xy, vec4<f32>(0.0, 0.0, 0.0, sum / count));
}
`;
}

/**
 * The rim modulation pass: A = the accumulated transient (bind 0), B = the
 * box-blur band average (bind 1), output A' (bind 2) — rgb verbatim from A,
 * alpha rescaled by `mix(interiorScale, 1, w)` with
 * `w = saturate((rel - floor) / span)` and `rel = (A.a - B.a) / max(A.a, 1e-4)`.
 * Outside the stroke (A.a = 0) the output alpha is 0 — the multiply is exact.
 */
export function buildDabWetModulateWgsl(format: 'rgba16float' | 'rgba32float'): string {
  return /* wgsl */ `
struct DabWetModulateUniforms {
  // offset 0 — relative-drop floor: rel at or below this is pure interior.
  rel_floor      : f32,
  // offset 4 — rel span mapped onto the 0..1 rim weight ramp.
  rel_span       : f32,
  // offset 8 — interior attenuation applied at rim weight 0.
  interior_scale : f32,
  // offset 12 — ROI width in px (dispatch/write guard).
  tex_w          : f32,
  // offset 16 — ROI height in px.
  tex_h          : f32,
  // offset 20 — ROI origin x in the A (transient) source texture: A stays
  // full-size, so ROI-local pixels translate by it when sampled.
  roi_x          : f32,
  // offset 24 — ROI origin y in the A source texture.
  roi_y          : f32,
  // offset 28 — tail padding to the 16-byte uniform alignment.
  pad0 : f32,
}

@group(0) @binding(0) var src_tex : texture_2d<f32>;
@group(0) @binding(1) var blur_tex : texture_2d<f32>;
@group(0) @binding(2) var dst_tex : texture_storage_2d<${format}, write>;
@group(0) @binding(3) var<uniform> u : DabWetModulateUniforms;

@compute @workgroup_size(${DAB_WET_WORKGROUP}, ${DAB_WET_WORKGROUP}, 1)
fn cs_dab_wet_modulate(@builtin(global_invocation_id) gid : vec3<u32>) {
  let dims = vec2<u32>(u32(u.tex_w), u32(u.tex_h));
  if (gid.x >= dims.x || gid.y >= dims.y) {
    return;
  }
  let xy = vec2<i32>(gid.xy);
  // A (the accumulated transient) is full-size: translate the ROI-local
  // pixel into source coordinates. B (the vertical blur scratch) is
  // ROI-local already — read it zero-based.
  let a = textureLoad(src_tex, xy + vec2<i32>(i32(u.roi_x), i32(u.roi_y)), 0);
  let b = textureLoad(blur_tex, xy, 0);
  let rel = (a.a - b.a) / max(a.a, 1e-4);
  let w = clamp((rel - u.rel_floor) / u.rel_span, 0.0, 1.0);
  let alpha = a.a * mix(u.interior_scale, 1.0, w);
  // STRAIGHT-alpha contract: rgb passes through untouched (drawLayer
  // premultiplies downstream), only the alpha lane is rescaled.
  textureStore(dst_tex, xy, vec4<f32>(a.rgb, alpha));
}
`;
}

/** The stroke sub-rect one wet modulation runs on (integral texels). */
export interface DabWetRoi {
  /** ROI origin in the transient's texel grid (>= 0). */
  readonly x: number;
  readonly y: number;
  /** ROI extent in px (>= 1) — scratch size, dispatch domain, copy extent. */
  readonly width: number;
  readonly height: number;
}

/** Everything one wet modulation needs: the source transient plus the three
 * scratches (H blur, V blur, output) sized to the ROI rect. */
export interface DabWetPassSpec {
  /** Storage/sample format of the transient and all scratches. */
  readonly format: 'rgba16float' | 'rgba32float';
  /** View of the accumulated transient (A) — read by blur H and modulate. */
  readonly sourceView: GPUTextureView;
  readonly blurHView: GPUTextureView;
  readonly blurVView: GPUTextureView;
  readonly outView: GPUTextureView;
  /** Output scratch texture — copied back over the target after modulate. */
  readonly outTexture: GPUTexture;
  /** The transient texture the modulation is copied back onto. */
  readonly targetTexture: GPUTexture;
  /**
   * The stroke sub-rect the passes run on: the stroke bbox grown by the blur
   * band, clamped to the transient (see the module header for why that is
   * semantics-preserving). The scratches are ROI-sized, every dispatch and
   * read/write is ROI-local, and the copy-back lands at the ROI origin.
   */
  readonly roi: DabWetRoi;
  /** Blur band radius in px (already derived from the brush diameter). */
  readonly bandPx: number;
}

/**
 * The single wet-modulation encoder shared by the live spine's post pass and
 * the offscreen bake: blur H -> blur V -> modulate -> copy back. ONE source
 * of dispatch truth means preview and commit cannot drift — both callers
 * hand in their own scratch/views/ring and get byte-identical encoding over
 * `spec.roi`.
 */
export function encodeDabWetPasses(
  encoder: GPUCommandEncoder,
  device: GPUDevice,
  pipelineCache: PipelineCache,
  uniformRing: BufferRing,
  spec: DabWetPassSpec,
): void {
  const roi = spec.roi;
  const radius = Math.round(Math.min(DAB_WET_MAX_RADIUS, Math.max(1, spec.bandPx)));
  const workgroupsX = Math.ceil(roi.width / DAB_WET_WORKGROUP);
  const workgroupsY = Math.ceil(roi.height / DAB_WET_WORKGROUP);
  const blurLayout = pipelineCache.getDabWetBlurBindGroupLayout(spec.format);
  const blurPipeline = pipelineCache.getDabWetBlurPipeline(spec.format);

  // Pass 1 — horizontal box blur over the ROI window of the transient A:
  // ROI-local pixels read A at (pixel + roi origin), taps clamp to the ROI.
  const blurHSlot = uniformRing.writeSlot(packDabWetBlurUniform(radius, 0, roi.width, roi.height, roi.x, roi.y));
  const blurHGroup = device.createBindGroup({
    layout: blurLayout,
    label: 'Dab Wet Blur H BindGroup',
    entries: [
      { binding: 0, resource: spec.sourceView },
      { binding: 1, resource: spec.blurHView },
      { binding: 2, resource: { buffer: uniformRing.getBuffer(), offset: 0, size: DAB_WET_BLUR_UNIFORM_SIZE } },
    ],
  });
  const blurHPass = encoder.beginComputePass({ label: 'Dab Wet Blur H' });
  blurHPass.setPipeline(blurPipeline);
  blurHPass.setBindGroup(0, blurHGroup, [blurHSlot.offset]);
  blurHPass.dispatchWorkgroups(workgroupsX, workgroupsY, 1);
  blurHPass.end();

  // Pass 2 — vertical box blur: scratch H -> scratch V (the separable halves
  // compose into the exact 2D box average B). The scratch is ROI-local, so
  // the read origin is (0, 0).
  const blurVSlot = uniformRing.writeSlot(packDabWetBlurUniform(radius, 1, roi.width, roi.height, 0, 0));
  const blurVGroup = device.createBindGroup({
    layout: blurLayout,
    label: 'Dab Wet Blur V BindGroup',
    entries: [
      { binding: 0, resource: spec.blurHView },
      { binding: 1, resource: spec.blurVView },
      { binding: 2, resource: { buffer: uniformRing.getBuffer(), offset: 0, size: DAB_WET_BLUR_UNIFORM_SIZE } },
    ],
  });
  const blurVPass = encoder.beginComputePass({ label: 'Dab Wet Blur V' });
  blurVPass.setPipeline(blurPipeline);
  blurVPass.setBindGroup(0, blurVGroup, [blurVSlot.offset]);
  blurVPass.dispatchWorkgroups(workgroupsX, workgroupsY, 1);
  blurVPass.end();

  // Pass 3 — rim modulation: A (transient, at the ROI origin) + B (scratch V)
  // -> scratch out.
  const modulateSlot = uniformRing.writeSlot(packDabWetModulateUniform(roi.width, roi.height, roi.x, roi.y));
  const modulateGroup = device.createBindGroup({
    layout: pipelineCache.getDabWetModulateBindGroupLayout(spec.format),
    label: 'Dab Wet Modulate BindGroup',
    entries: [
      { binding: 0, resource: spec.sourceView },
      { binding: 1, resource: spec.blurVView },
      { binding: 2, resource: spec.outView },
      { binding: 3, resource: { buffer: uniformRing.getBuffer(), offset: 0, size: DAB_WET_MODULATE_UNIFORM_SIZE } },
    ],
  });
  const modulatePass = encoder.beginComputePass({ label: 'Dab Wet Modulate' });
  modulatePass.setPipeline(pipelineCache.getDabWetModulatePipeline(spec.format));
  modulatePass.setBindGroup(0, modulateGroup, [modulateSlot.offset]);
  modulatePass.dispatchWorkgroups(workgroupsX, workgroupsY, 1);
  modulatePass.end();

  // Copy the modulated ROI sub-rect back over the transient at the ROI
  // origin: the out scratch is ROI-local (written from 0,0), the transient
  // was only ever READ by the passes above, and this copy is its single
  // write — it happens after every pass has ended, so there is no
  // same-texture read+write anywhere.
  encoder.copyTextureToTexture(
    { texture: spec.outTexture },
    { texture: spec.targetTexture, origin: [spec.roi.x, spec.roi.y, 0] },
    [spec.roi.width, spec.roi.height, 1],
  );
}
