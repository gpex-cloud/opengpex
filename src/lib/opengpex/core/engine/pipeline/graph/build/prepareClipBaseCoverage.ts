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
 * prepareClipBaseCoverage.ts — Base-coverage prepass for clipping masks:
 * bake a clip BASE's un-baked masks (combined bitmap mask,
 * polygon vector mask, parsed analytic vector mask) into ONE coverage texture
 * at the base's own geometry, so a clipped member multiplies its alpha by the
 * base's ACTUAL masked coverage instead of the base's raw silhouette.
 *
 * WHY: the composite passes bind exactly ONE clip-base texture whose alpha
 * forms the member's clip gate. A base that did not go through the effect
 * prepass still applies its masks at DRAW time (the compositor multiplies
 * bmask/vmask into the base's own pixels), so its raw texture alpha
 * over-states the coverage: a member clipped to such a base would show
 * wherever the base's unmasked silhouette reaches, even where the base
 * itself is masked away. This prepass composes
 * `base texture × bmask × vmask` into a transient BEFORE the composite
 * passes open; the clip resolution then binds the baked texture instead.
 *
 * TRIGGER (per base, at most one bake per frame): at least one visible scene
 * node resolves to the base through the clip pairing, the base did NOT go
 * through the effect prepass (`maskFree` — that output already carries every
 * mask in its alpha, a second bake would double-mask), and the base carries
 * an un-baked mask carrier: the combined bmask texture, the polygon vmask
 * bake, or a parsed analytic vmask hanging on the node (the analytic shape
 * solves per-fragment in the composite and never receives a texture of its
 * own). Bases without members or without un-baked masks take NO prepass at
 * all — the scan is a plain O(N) pass, zero GPU work.
 *
 * COMPOSITION: the same compute contract the effect prepass uses for its
 * mask bake (content RGB verbatim, alpha × bmask .r × vmask .a). A baked
 * polygon vmask comes straight from the vmask fill-pass map; a parsed
 * analytic vmask is converted to polygon rings (the SAME conversion the
 * effect prepass uses for analytic masks) and baked under a PRIVATE
 * namespace of the polygon fill cache, so the analytic shape enters the
 * identical coverage maths without touching the layer's own vmask binding
 * (polluting the shared per-layer map would change the base's own draw).
 * The analytic bake caches position-free (rings are content-local) and is
 * swept per frame like every other engine content cache.
 *
 * MASK-UV ALIGNMENT: the bake anchors `mask_uv` on the source-prep stage's
 * declared content rect (`contentRectInTexture`) — the exact region the
 * base's own draw quad spans — so the bmask samples 1:1 over the quad and
 * the vmask maps quad uv through the content dims exactly as the composite's
 * per-fragment evaluation does. Pixels outside the content rect are
 * unreachable through the member's clip gate (the gate maps the frame pixel
 * into the base's unit quad and zeroes outside), so the full-texture copy
 * around the content rect is inert.
 *
 * WEBGPU ORDERING: every bake is recorded BEFORE the composite render
 * passes open (compute passes cannot nest inside a render pass), and each
 * bake writes a FRESH pooled texture — no texture is read and written by
 * the same dispatch, and the bake completes before any member's clip
 * sampling consumes it (passes of one encoder are memory-ordered).
 *
 * @module core/engine/pipeline/graph/build/prepareClipBaseCoverage
 */

import type { CompiledScene } from '../SceneCompiler';
import { GPUTextureUsage } from '@opengpex/editor/core/engine/gpu/constants';
import { snapToPowerOfTwo } from '@opengpex/editor/core/engine/gpu/resources/TexturePool';
import { LayerTexture } from '@opengpex/editor/core/engine/gpu/resources/LayerTexture';
import {
  EFFECT_MASK_BAKE_UNIFORM_BUFFER_SIZE,
  EFFECT_MASK_BAKE_WORKGROUP,
  packEffectMaskBakeUniform,
} from '@opengpex/editor/core/engine/gpu/shaders/effectMaskBake';
import { AdjustPrePass } from '../composite/AdjustPrePass';
import { resolveClipBaseLayer } from '../support/clipMasking';
import { vectorTransientSize } from '../support/vectorTransient';
import {
  analyticVmaskToSubMasks,
  resolveVmaskWindow,
  VmaskCache,
  vmaskBakeTransform,
  type VmaskBake,
} from './prepareVmaskSources';
import {
  resolveDrawSourceParams,
  resolveLayerDrawGeometry,
  type LayerDrawGeometryInputs,
} from './support/resolveDrawSource';
import { strokeContentBase } from './support/effectRoi';
import type { AdjustCoverageBinding } from '../support/adjustBindGroup';
import type { BuildContext, PreparedSource } from './types';
import type { Scene, LayerNode } from '../../scene/Scene';

const CLEAR_COLOR: GPUColor = { r: 0, g: 0, b: 0, a: 0 };

/**
 * Private namespace prefix for the analytic-vmask bakes this prepass owns.
 * The shared polygon fill cache keys by layer id; a namespaced id keeps the
 * clip-base bakes invisible to the per-layer sweep so the layer's own mask
 * binding and cache lifecycle stay untouched.
 */
const CLIP_BASE_VMASK_PREFIX = 'clipbase:';

/**
 * Private polygon fill-cache namespace for the analytic-vmask bakes. Same
 * posture as the shared per-layer cache (position-free keys, per-frame sweep,
 * engine-content teardown registration) — a separate instance so the shared
 * cache's per-layer sweep can never destroy a clip-base bake mid-frame.
 */
const clipBaseVmaskCache = new VmaskCache('clip-base-vmask');

/** One base's baked coverage, shared by ALL members clipped to that base. */
export interface ClipBaseCoverage {
  /**
   * The baked coverage texture (base content alpha × bmask × vmask) at the
   * base's geometry. The clip resolution binds THIS instead of the base's
   * raw texture; released with the frame's scratch after submit.
   */
  readonly texture: LayerTexture;
  /**
   * The physical UV rect members sample the coverage through — the coverage
   * texture's own POT-bucket-scaled rect (never a hardcoded [0,0,1,1]).
   */
  readonly uvRect: readonly [number, number, number, number];
  /**
   * Geometry inputs resolving the coverage texture's quad/UV mapping for the
   * member draws: the base's own draw params, except for a materialized
   * solid base whose texture holds exactly the fill rect (declared through a
   * content-local window so the UV math lands on the full domain).
   */
  readonly geometryInputs: LayerDrawGeometryInputs;
}

/** One qualifying clip base and the scene nodes that clip to it. */
export interface ClipBaseCoverageTrigger {
  readonly baseId: string;
  /** Scene node ids (including synthetic effect steps) resolving to the base. */
  readonly memberIds: readonly string[];
}

/**
 * Scan the compiled scene for clip bases whose masks the compositor cannot
 * bake into the member's clip gate by itself: bases with at least one visible
 * member, not mask-free (the effect prepass already baked their masks), and
 * carrying an un-baked mask carrier (combined bmask texture, polygon vmask
 * bake, or a parsed analytic vmask on the node). Pure — no GPU state — so the
 * trigger matrix is unit-testable without a device.
 */
export function collectClipBaseCoverageTriggers(
  scene: Scene,
  sources: ReadonlyMap<string, PreparedSource>,
  bmaskSources: ReadonlyMap<string, LayerTexture>,
  vmaskSources: ReadonlyMap<string, VmaskBake>,
  adjustCoverageSources: ReadonlyMap<string, AdjustCoverageBinding>,
): readonly ClipBaseCoverageTrigger[] {
  // Group every clipped node (body steps AND their synthetic effect steps —
  // both carry clipMasked and resolve to the same base) under its base id.
  const memberIdsByBase = new Map<string, string[]>();
  for (const node of scene.layers) {
    if (!node.clipMasked) continue;
    const base = resolveClipBaseLayer(scene.layers, node);
    if (!base) continue;
    const list = memberIdsByBase.get(base.id);
    if (list) list.push(node.id);
    else memberIdsByBase.set(base.id, [node.id]);
  }

  const triggers: ClipBaseCoverageTrigger[] = [];
  for (const [baseId, memberIds] of memberIdsByBase) {
    const base = scene.layers.find((l) => l.id === baseId);
    if (!base) continue;
    const baseDraw = resolveDrawSourceParams(
      sources.get(baseId),
      base,
      { bmaskSources, vmaskSources },
      adjustCoverageSources.get(baseId),
    );
    // No resident draw this frame → the members skip anyway; no coverage.
    if (!baseDraw) continue;
    // Effect-prepass outputs carry every mask baked into their alpha; a
    // coverage pass would bake the SAME masks a second time (double-mask).
    if (baseDraw.maskFree) continue;
    // No un-baked mask carrier → the raw texture alpha already IS the
    // coverage; the historical clip path is exact, no prepass.
    if (!baseDraw.maskTexture && !baseDraw.vmaskTexture && !base.vmask) continue;
    triggers.push({ baseId, memberIds });
  }
  return triggers;
}

/**
 * Derive a coverage record's resolution facts from a baked coverage texture:
 * the geometry resolution runs against the COVERAGE texture (identical dims
 * and geometry inputs to the base's own draw, so the member's frame→base
 * affine stays the base's drawn extent) and the UV rect comes out scaled by
 * the coverage texture's own POT bucket — never a hardcoded [0,0,1,1]. Pure,
 * so the golden gates can drive it with CPU texture models.
 */
export function buildClipBaseCoverageRecord(
  base: LayerNode,
  geometryInputs: LayerDrawGeometryInputs,
  coverageTexture: LayerTexture,
): ClipBaseCoverage {
  const geometry = resolveLayerDrawGeometry(base, coverageTexture, geometryInputs);
  return {
    texture: coverageTexture,
    uvRect: geometry.physicalUvRect,
    geometryInputs,
  };
}

/**
 * Bake the un-baked masks of every qualifying clip base into one coverage
 * texture per base, recorded onto `encoder` BEFORE the composite render
 * passes open, and return the coverage map keyed by base id. Bases without a
 * trigger get no entry and no GPU work; the empty sweep keeps the private
 * analytic-bake namespace from leaking across frames.
 */
export function prepareClipBaseCoverage(
  encoder: GPUCommandEncoder,
  compiled: CompiledScene,
  ctx: BuildContext,
  sources: ReadonlyMap<string, PreparedSource>,
  bmaskSources: ReadonlyMap<string, LayerTexture>,
  vmaskSources: ReadonlyMap<string, VmaskBake>,
  adjustCoverageSources: ReadonlyMap<string, AdjustCoverageBinding>,
  exportScale: readonly [number, number],
): Map<string, ClipBaseCoverage> {
  const out = new Map<string, ClipBaseCoverage>();
  const triggers = collectClipBaseCoverageTriggers(
    compiled.scene,
    sources,
    bmaskSources,
    vmaskSources,
    adjustCoverageSources,
  );
  if (triggers.length === 0) {
    clipBaseVmaskCache.sweep(new Set<string>());
    return out;
  }

  const { workingFormat } = ctx;
  const seenAnalyticBakes = new Set<string>();
  for (const trigger of triggers) {
    const base = compiled.scene.layers.find((l) => l.id === trigger.baseId);
    if (!base) continue;
    const baseDraw = resolveDrawSourceParams(
      sources.get(trigger.baseId),
      base,
      { bmaskSources, vmaskSources },
      adjustCoverageSources.get(trigger.baseId),
    );
    if (!baseDraw) continue;

    // The base's logical content dims — the SAME resolution the base's own
    // draw uses, so the mask sampling contract (quad uv → content px) is
    // reproduced texel-for-texel inside the bake.
    const baseGeometry = resolveLayerDrawGeometry(base, baseDraw.texture, baseDraw);
    const contentLogicalWidth = baseGeometry.contentWidth;
    const contentLogicalHeight = baseGeometry.contentHeight;

    // ── 1. Content texture ──────────────────────────────────────────────
    // A declarative-solid base has no pixels (its texture is the 1×1 white
    // formality), so materialize the fill rect first — the same solid route
    // the effect prepass uses — so the mask bake has real coverage to gate.
    // Every other source kind already holds draw-ready pixels.
    const solidColor = baseDraw.solidUniform && base.source.kind === 'solid'
      ? base.source.color
      : undefined;
    let content = baseDraw.texture;
    let solidGeometryInputs: LayerDrawGeometryInputs | undefined;
    if (solidColor) {
      const fill = base.crop
        ? { x: base.crop.x, y: base.crop.y, w: base.crop.w, h: base.crop.h }
        : { x: 0, y: 0, w: base.width ?? 1, h: base.height ?? 1 };
      const fillW = Math.max(1, Math.ceil(fill.w));
      const fillH = Math.max(1, Math.ceil(fill.h));
      const raw = ctx.texturePool.acquire({
        width: fillW,
        height: fillH,
        format: workingFormat,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
        label: `Clip Base Solid Fill (${base.id})`,
      });
      ctx.scratch.push(raw);
      content = new LayerTexture({
        texture: raw,
        width: fillW,
        height: fillH,
        allocatedWidth: snapToPowerOfTwo(fillW),
        allocatedHeight: snapToPowerOfTwo(fillH),
        format: workingFormat,
      });
      const fillPass = encoder.beginRenderPass({
        label: `Clip Base Solid Fill Pass (${base.id})`,
        colorAttachments: [{ view: content.texture.createView(), clearValue: CLEAR_COLOR, loadOp: 'clear', storeOp: 'store' }],
      });
      fillPass.setViewport(0, 0, fillW, fillH, 0, 1);
      AdjustPrePass.draw(fillPass, {
        device: ctx.device,
        pipelineCache: ctx.pipelineCache,
        bufferRing: ctx.bufferRing,
        targetFormat: workingFormat,
        resolveLutView: ctx.resolveLutView,
        resolveLut3dView: ctx.resolveLut3dView,
      }, { layer: base, source: baseDraw.texture, solidColor });
      fillPass.end();
      // The materialized texture holds EXACTLY the fill rect: declare it
      // through a content-local window so the record's geometry maps the
      // full texture domain instead of re-applying the crop against the
      // fill-sized texture.
      solidGeometryInputs = {
        ...baseDraw,
        contentWindow: { x: fill.x, y: fill.y, w: fillW, h: fillH, basis: 'content-local' },
        expandQuadToWindow: false,
        vmaskTexture: undefined,
        vmaskWindow: undefined,
        maskFree: true,
      };
    }

    // ── 2. The vmask coverage input ─────────────────────────────────────
    // A polygon vmask already owns a baked coverage texture (the fill-pass
    // map). A parsed analytic vmask has NO texture of its own — convert it
    // to polygon rings over the content dims and bake through the PRIVATE
    // namespace of the polygon fill cache (the identical conversion + maths
    // the effect prepass applies to analytic masks).
    let vmaskTex = baseDraw.vmaskTexture;
    let vmaskWindow = baseDraw.vmaskWindow;
    if (!vmaskTex && base.vmask && base.vmask.kind === 'analytic') {
      const bakeId = `${CLIP_BASE_VMASK_PREFIX}${base.id}`;
      const subMasks = analyticVmaskToSubMasks(base.vmask, contentLogicalWidth, contentLogicalHeight);
      if (subMasks.length > 0) {
        const window = resolveVmaskWindow(subMasks, contentLogicalWidth, contentLogicalHeight);
        const bakeW = window?.w ?? contentLogicalWidth;
        const bakeH = window?.h ?? contentLogicalHeight;
        const [maskW, maskH] = vectorTransientSize(
          bakeW,
          bakeH,
          exportScale,
          ctx.device.limits.maxTextureDimension2D,
        );
        const t = vmaskBakeTransform(window, bakeW, bakeH, maskW, maskH);
        clipBaseVmaskCache.setPxScale(t.pxScaleX, t.pxScaleY);
        clipBaseVmaskCache.setOrigin(t.originX, t.originY);
        vmaskTex = clipBaseVmaskCache.prepare(encoder, ctx, bakeId, subMasks, maskW, maskH);
        vmaskWindow = window ?? undefined;
        seenAnalyticBakes.add(bakeId);
      }
    }

    // ── 3. Coverage bake ────────────────────────────────────────────────
    // Output dims = the content texture's own dims (a full 1:1 copy with the
    // masks folded into alpha), so the record's geometry resolution against
    // this texture keeps every quad/UV fact of the base's own draw and only
    // the POT bucket of the fresh allocation differs.
    const dstW = content.width;
    const dstH = content.height;
    // The mask anchor rect: the source-prep stage's declared content rect
    // (the region the base's own quad spans), full texture when undeclared.
    const maskAnchor = strokeContentBase(
      sources.get(trigger.baseId)?.contentRectInTexture,
      dstW,
      dstH,
    );
    const raw = ctx.texturePool.acquire({
      width: dstW,
      height: dstH,
      format: workingFormat,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
      label: `Clip Base Coverage (${base.id})`,
    });
    ctx.scratch.push(raw);
    const coverageTexture = new LayerTexture({
      texture: raw,
      width: dstW,
      height: dstH,
      allocatedWidth: snapToPowerOfTwo(dstW),
      allocatedHeight: snapToPowerOfTwo(dstH),
      format: workingFormat,
    });
    // A full-layer vmask bake carries no window; the pseudo-window below
    // reproduces the composite's per-fragment mapping exactly (quad uv ×
    // content dims — the windowed remap degenerates to identity), so both
    // bake shapes share one formula.
    const vmaskXformWindow = vmaskWindow ?? { x: 0, y: 0, w: contentLogicalWidth, h: contentLogicalHeight };
    const uniform = packEffectMaskBakeUniform(dstW, dstH, {
      hasBmask: !!baseDraw.maskTexture,
      hasVmask: !!vmaskTex,
      contentWidth: content.width,
      contentHeight: content.height,
      contentOffsetX: 0,
      contentOffsetY: 0,
      baseOriginInDstX: maskAnchor.x,
      baseOriginInDstY: maskAnchor.y,
      baseWidth: maskAnchor.w,
      baseHeight: maskAnchor.h,
      contentLogicalWidth,
      contentLogicalHeight,
      vmaskWindow: vmaskXformWindow,
    });
    const slot = ctx.bufferRing.writeSlot(uniform);
    const bindGroup = ctx.device.createBindGroup({
      layout: ctx.pipelineCache.getEffectMaskBakeBindGroupLayout(workingFormat),
      label: `Clip Base Coverage BindGroup (${base.id})`,
      entries: [
        {
          binding: 0,
          resource: { buffer: ctx.bufferRing.getBuffer(), offset: 0, size: EFFECT_MASK_BAKE_UNIFORM_BUFFER_SIZE },
        },
        { binding: 1, resource: content.view },
        { binding: 2, resource: baseDraw.maskTexture ? baseDraw.maskTexture.view : ctx.pipelineCache.getDefaultMaskView() },
        { binding: 3, resource: vmaskTex ? vmaskTex.view : ctx.pipelineCache.getDefaultMaskView() },
        { binding: 4, resource: ctx.pipelineCache.getLinearSampler() },
        { binding: 5, resource: coverageTexture.view },
      ],
    });
    const pass = encoder.beginComputePass({ label: `Clip Base Coverage Bake (${base.id})` });
    pass.setPipeline(ctx.pipelineCache.getEffectMaskBakePipeline(workingFormat));
    pass.setBindGroup(0, bindGroup, [slot.offset]);
    pass.dispatchWorkgroups(
      Math.ceil(dstW / EFFECT_MASK_BAKE_WORKGROUP),
      Math.ceil(dstH / EFFECT_MASK_BAKE_WORKGROUP),
      1,
    );
    pass.end();

    // ── 4. Record ───────────────────────────────────────────────────────
    // The geometry inputs decide how members map the coverage texture: the
    // base's own draw params verbatim, except a materialized solid whose
    // texture is exactly the fill rect (see the solid arm above).
    out.set(
      base.id,
      buildClipBaseCoverageRecord(base, solidGeometryInputs ?? baseDraw, coverageTexture),
    );
  }
  clipBaseVmaskCache.sweep(seenAnalyticBakes);
  return out;
}
