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
 * prepareGradientCoverage.ts — the GRADIENT term of a confined stage's
 * coverage bake: the cache and dispatch orchestration for the parametric
 * gradient fill (`gpu/shaders/gradientCoverage.ts`). The multi-term
 * COMPOSITION (polygon bake x gradient multiply, the per-stage entry the
 * build consumers call) lives in `prepareConfinedSources.ts` alongside the
 * window contract — this module owns only the gradient engine itself,
 * mirroring the VmaskCache-in-prepareVmaskSources posture.
 *
 * Entries are keyed by the consumers' stage slot keys
 * (`${lanePrefix}${layerId}:${i}`) under a content key that digests the bake
 * dims and BOTH terms' content tokens: a gradient parameter edit re-bakes
 * the gradient fill, a rings-token flip re-MULTIPLIES it (the fill reads the
 * polygon bake), and an unchanged frame hits with zero GPU work. Per-lane
 * prefix sweeps keep the two coverage lanes from evicting each other.
 *
 * @module core/gpu/graph/build/prepareGradientCoverage
 */

import type { BuildContext } from './types';
import type { GradientCoverage } from '@opengpex/editor/core/types';
import { GPUBufferUsage } from '@opengpex/editor/core/engine/gpu/constants';
import { BufferRing } from '@opengpex/editor/core/engine/gpu/resources/BufferRing';
import { engineContentCache } from '@opengpex/editor/core/engine/gpu/resources/EngineContentCache';
import {
  GRADIENT_UNIFORM_SIZE,
  GRADIENT_WORKGROUP_SIZE,
} from '@opengpex/editor/core/engine/gpu/shaders/gradientCoverage';

// ─────────────────────────────────────────────────────────────────────────────
// Gradient coverage bake (the parametric term of a confined stage)
// ─────────────────────────────────────────────────────────────────────────────

/** Uniform ring capacity for the gradient fill (tiny — one 64B block per dispatch). */
const GRADIENT_RING_CAPACITY = 64 * 1024;

/** One cached gradient bake: the freshness key + its owned output texture. */
interface GradientBakeEntry {
  key: string;
  texture: GPUTexture;
  width: number;
  height: number;
}

/**
 * Cache of GRADIENT coverage bakes — one entry per confined-stage slot (the
 * same `${prefix}${layerId}:${i}` slot keys the polygon bakes use, in their
 * own map so the two caches never collide), holding the last baked texture
 * under a content key (`dims | rings token | gradient token`). A hit is zero
 * GPU work; a rings-token flip re-multiplies even when the gradient itself
 * is unchanged, because the fill READS the polygon bake. Mirrors the
 * VmaskCache posture: owned textures, per-frame prefix sweep, device-flip
 * teardown through the engine content cache.
 */
class GradientCoverageBakeCache {
  private device: GPUDevice | null = null;
  private readonly entries = new Map<string, GradientBakeEntry>();
  private uniformRing: BufferRing | null = null;

  constructor() {
    engineContentCache.register('gradient-coverage-bakes', () => this.clear());
  }

  private ensureRing(device: GPUDevice): void {
    if (this.device === device && this.uniformRing) return;
    if (this.device !== device) this.disposeTextures();
    this.uniformRing?.destroy();
    this.uniformRing = new BufferRing(
      device,
      GRADIENT_RING_CAPACITY,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      'Gradient Coverage Uniform Ring',
    );
    this.device = device;
  }

  private disposeTextures(): void {
    for (const e of this.entries.values()) e.texture.destroy();
    this.entries.clear();
  }

  /**
   * Bake (or reuse) one stage's gradient term, MULTIPLIED over the stage's
   * polygon bake. `polygonTexture` is the already-baked rings term (its .a
   * is read per texel); `undefined` means the stage has no rings term and
   * the neutral 1x1 white dummy view stands in for it (w_polygon ≡ 1).
   * `contentKey` must digest the bake dims + BOTH terms' content tokens (a
   * rings-token flip must re-multiply), so a hit reproduces the same texture
   * byte-for-byte.
   */
  prepare(
    encoder: GPUCommandEncoder,
    ctx: BuildContext,
    slotKey: string,
    contentKey: string,
    gradient: GradientCoverage,
    maskW: number,
    maskH: number,
    transform: { readonly pxScaleX: number; readonly pxScaleY: number; readonly originX: number; readonly originY: number },
    polygonTexture: GPUTexture | undefined,
  ): GPUTexture {
    const { device, pipelineCache } = ctx;
    this.ensureRing(device);

    const existing = this.entries.get(slotKey);
    if (existing && existing.key === contentKey && existing.width === maskW && existing.height === maskH) {
      return existing.texture;
    }

    // Reuse the existing texture in place when dimensions are unchanged so
    // interactive drags (e.g. sliding the midpoint) never destroy/reallocate
    // a multi-megabyte GPUTexture on every frame.
    let texture: GPUTexture;
    if (existing && existing.width === maskW && existing.height === maskH) {
      texture = existing.texture;
      existing.key = contentKey;
    } else {
      existing?.texture.destroy();
      texture = device.createTexture({
        size: [maskW, maskH, 1],
        format: 'rgba8unorm',
        // COPY_SRC: the per-stage bake is gathered into the consumer's array
        // texture by texture copy (prepareAdjustCoverage / prepareMaskedFilterCoverage).
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
        label: `Gradient Coverage (${slotKey})`,
      });
      this.entries.set(slotKey, { key: contentKey, texture, width: maskW, height: maskH });
    }

    // Uniform: dims, flags, bake transform and the term's raw parameters —
    // the shader clamps/derives exactly like the TS authority (min radii,
    // plateau clamp, hard-step branch).
    const radial = gradient.kind === 'radial';
    const uni = new ArrayBuffer(GRADIENT_UNIFORM_SIZE);
    const uniU32 = new Uint32Array(uni);
    const uniF32 = new Float32Array(uni);
    uniU32[0] = maskW; // dims.x                       @0
    uniU32[1] = maskH; // dims.y                       @4
    uniU32[2] = (radial ? 1 : 0) | (gradient.inverted ? 2 : 0); // flags @8
    uniU32[3] = 0; // _pad0                            @12
    uniF32[4] = transform.pxScaleX; // px_scale.x      @16
    uniF32[5] = transform.pxScaleY; // px_scale.y      @20
    uniF32[6] = transform.originX; // origin.x         @24
    uniF32[7] = transform.originY; // origin.y         @28
    if (radial) {
      uniF32[8] = gradient.cx;
      uniF32[9] = gradient.cy;
      uniF32[10] = gradient.rx;
      uniF32[11] = gradient.ry;
      const angleRad = (gradient.angleDeg * Math.PI) / 180;
      uniF32[12] = Math.cos(angleRad);
      uniF32[13] = Math.sin(angleRad);
      uniF32[14] = gradient.plateau ?? 0;
      uniF32[15] = 0.5;
    } else {
      uniF32[8] = gradient.x0;
      uniF32[9] = gradient.y0;
      uniF32[10] = gradient.x1;
      uniF32[11] = gradient.y1;
      uniF32[14] = 0;
      uniF32[15] = gradient.midpoint ?? 0.5;
    }
    const slot = this.uniformRing!.writeSlot(new Uint8Array(uni));

    const bindGroup = device.createBindGroup({
      label: `Gradient Coverage BindGroup (${slotKey})`,
      layout: pipelineCache.getGradientCoverageBindGroupLayout(),
      entries: [
        { binding: 0, resource: { buffer: slot.buffer, offset: slot.offset, size: GRADIENT_UNIFORM_SIZE } },
        // The polygon term's bake; the shared 1x1 opaque-white dummy view
        // (alpha = 1.0) stands in when the stage has no rings term — the
        // slot is ALWAYS bound (Dawn's module-scoped bind-group rule).
        { binding: 1, resource: polygonTexture ? polygonTexture.createView() : pipelineCache.getDefaultMaskView() },
        { binding: 2, resource: texture.createView() },
      ],
    });

    const pass = encoder.beginComputePass({
      label: `Gradient Coverage Pass (${slotKey})`,
    });
    pass.setPipeline(pipelineCache.getGradientCoveragePipeline());
    pass.setBindGroup(0, bindGroup);
    pass.dispatchWorkgroups(
      Math.ceil(maskW / GRADIENT_WORKGROUP_SIZE),
      Math.ceil(maskH / GRADIENT_WORKGROUP_SIZE),
    );
    pass.end();
    return texture;
  }

  /**
   * Destroy every entry whose slot key is not in `seen` this frame; with
   * `prefix` set, only entries under that prefix are eligible (lane
   * isolation, same contract as the polygon confinement cache).
   */
  sweep(seen: Set<string>, prefix?: string): void {
    for (const [id, entry] of this.entries) {
      if (prefix && !id.startsWith(prefix)) continue;
      if (!seen.has(id)) {
        entry.texture.destroy();
        this.entries.delete(id);
      }
    }
  }

  /** Teardown seam (device flip / engine destroy). */
  clear(): void {
    this.disposeTextures();
    this.uniformRing?.destroy();
    this.uniformRing = null;
    this.device = null;
  }
}

const gradientBakeCache = new GradientCoverageBakeCache();

/**
 * Bake (or reuse) one stage's gradient term, MULTIPLIED over the stage's
 * polygon bake — the single seam `prepareCoverageStageBake` (the multi-term
 * orchestrator in prepareConfinedSources.ts) drives. `polygonTexture` is the
 * stage's already-baked rings term; `undefined` stands in the neutral 1x1
 * white dummy (w_polygon = 1). See the class doc for the cache contract.
 */
export function prepareGradientCoverageBake(
  encoder: GPUCommandEncoder,
  ctx: BuildContext,
  slotKey: string,
  contentKey: string,
  gradient: GradientCoverage,
  maskW: number,
  maskH: number,
  transform: { readonly pxScaleX: number; readonly pxScaleY: number; readonly originX: number; readonly originY: number },
  polygonTexture: GPUTexture | undefined,
): GPUTexture {
  return gradientBakeCache.prepare(encoder, ctx, slotKey, contentKey, gradient, maskW, maskH, transform, polygonTexture);
}

/**
 * Sweep ONE lane's prefix of the gradient bake cache against the keys seen
 * this frame — the gradient-term sibling of sweepFrozenSelectionNamespace
 * (the two caches share the slot-key vocabulary but never each other's
 * maps).
 */
export function sweepGradientCoverageCache(seen: Set<string>, prefix?: string): void {
  gradientBakeCache.sweep(seen, prefix);
}
