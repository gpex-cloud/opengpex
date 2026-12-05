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
 * prepareEffectSources.ts — Layer-effect prepass (A8): turn every layer that
 * carries effect stages into ONE composed "effects beneath content" transient,
 * so the composite passes consume it as an ordinary straight-alpha source with
 * ZERO effect awareness.
 *
 * WHY A THIRD PREPASS (the filter/vector spines' sibling): the stroke needs
 * compute dispatches (dilation sweeps + pointwise compose), and WebGPU forbids
 * compute inside an open render pass — identical rationale to
 * prepareRasterSources. It runs LAST in the build phase, AFTER
 * prepareRasterSources / prepareVectorSources, because it consumes their
 * output: effects decorate the outermost content (adjustments and filters have
 * already landed in the pixels by the time the ring is derived — the §5.4
 * ordering contract).
 *
 * CONTENT MATERIALIZATION (per source kind):
 *   • raster  — the prepared source IS the content (raw asset, adjust bake, or
 *     filtered transient). An UNFILTERED layer with adjustStages arrives still
 *     un-baked (the composite applies the grade inline); because a stroke ring
 *     must NOT be graded, this prepass bakes the grade first (the same
 *     AdjustPrePass route prepareRasterSources uses), so the output can
 *     declare `suppressAdjust: true`.
 *   • solid   — no pixels exist. Materialize the fill rect into the window via
 *     the AdjustPrePass solid route (uniform colour, identity normalize) with a
 *     scissor limited to the fill rect — the stroke must ring the FILL RECT,
 *     not the whole window.
 *   • vector  — the strategy transient IS the content (already working-LINEAR).
 *
 * COORDINATE CONTRACT: all effect maths runs in the content texture's TEXEL
 * space. The ring's anchor rect is the source-prep stage's declared
 * `contentRectInTexture` (texture texels) — never re-derived from `layer.crop`
 * semantics here. The output `contentWindow` converts back WITH an explicit
 * `basis`:
 *   raster   — asset texels (`basis: 'asset'`); the compositor divides by
 *              `layer.dprScale`.
 *   vector   — transient texels; converted to logical px for the window
 *              (`basis: 'content-local'` — vector dpr is 1 and the transient
 *              is density × logical).
 *   solid    — logical px (`basis: 'content-local'`, density 1).
 * SceneAssembler guarantees effect nodes carry an explicit full-extent crop,
 * which is what lets the composite's `expandQuadToWindow` geometry branch run
 * for every source kind (see the node assembly site).
 *
 * RENDER-INTENT: the compose output inherits `sourceIntentApplied` from its
 * input — a RAW source's filmic knee therefore applies to the whole composed
 * foreground (stroke included) at the compositor, a documented RAW-only corner
 * of the P2 scope.
 *
 * @module core/gpu/graph/build/prepareEffectSources
 */

import type { CompiledScene } from '../SceneCompiler';
import { splitExternalEffectLayer } from '../SceneCompiler';
import type { EffectStageDesc } from '@opengpex/editor/core/engine/pipeline/scene/Scene';
import { snapToPowerOfTwo } from '@opengpex/editor/core/engine/gpu/resources/TexturePool';
import { LayerTexture } from '@opengpex/editor/core/engine/gpu/resources/LayerTexture';
import { GPUTextureUsage } from '@opengpex/editor/core/engine/gpu/constants';
import { AdjustPrePass } from '../composite/AdjustPrePass';
import { EffectStrokePass, sweepEdtCache } from '../composite/EffectStrokePass';
import { EffectShadowPass } from '../composite/EffectShadowPass';
import { EffectOverlayPass } from '../composite/EffectOverlayPass';
import { EffectGradientPass } from '../composite/EffectGradientPass';
import { EffectInnerEdgePass } from '../composite/EffectInnerEdgePass';
import { resolveSourceGamutId } from '../support/sourceGamut';
import { expandWindowForStroke, expandWindowForPads, effectWindowPadsPx, effectReachPx, strokeContentBase } from './support/effectRoi';
import {
  EFFECT_MASK_BAKE_UNIFORM_BUFFER_SIZE,
  EFFECT_MASK_BAKE_WORKGROUP,
  packEffectMaskBakeUniform,
} from '@opengpex/editor/core/engine/gpu/shaders/effectMaskBake';
import type { AdjustCoverageBinding } from '../support/adjustBindGroup';
import type { VmaskBake } from './prepareVmaskSources';
import type { BuildContext, PreparedSource } from './types';

const CLEAR_COLOR: GPUColor = { r: 0, g: 0, b: 0, a: 0 };


interface TexelRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The stroke / shadow / color-overlay stages carried by a layer's translated effect chain. */
function strokeStages(layer: CompiledScene['scene']['layers'][number]) {
  return (layer.effects ?? []).filter((s) => s.kind === 'stroke');
}

function shadowStages(layer: CompiledScene['scene']['layers'][number]) {
  return (layer.effects ?? []).filter((s) => s.kind === 'shadow');
}

function overlayStages(layer: CompiledScene['scene']['layers'][number]) {
  return (layer.effects ?? []).filter((s) => s.kind === 'color-overlay');
}

function glowStages(layer: CompiledScene['scene']['layers'][number]) {
  return (layer.effects ?? []).filter((s) => s.kind === 'outer-glow');
}

function gradientStages(layer: CompiledScene['scene']['layers'][number]) {
  return (layer.effects ?? []).filter((s) => s.kind === 'gradient-overlay');
}

function innerGlowStages(layer: CompiledScene['scene']['layers'][number]) {
  return (layer.effects ?? []).filter((s) => s.kind === 'inner-glow');
}

function innerShadowStages(layer: CompiledScene['scene']['layers'][number]) {
  return (layer.effects ?? []).filter((s) => s.kind === 'inner-shadow');
}

export function prepareEffectSources(
  encoder: GPUCommandEncoder,
  compiled: CompiledScene,
  ctx: BuildContext,
  sources: Map<string, PreparedSource>,
  /** Reserved for the coverage-aware effect scoping (the shape/feather seam);
   *  unused while effects are whole-layer. Kept in the signature so the
   *  RenderGraph call site does not churn when scoping lands. */
  _adjustCoverageSources: Map<string, AdjustCoverageBinding>,
  vmaskSources?: ReadonlyMap<string, VmaskBake>,
  bmaskSources?: ReadonlyMap<string, LayerTexture>,
): void {
  const { workingFormat, scratch } = ctx;
  const activeEdtKeys = new Set<string>();
  for (const layer of compiled.scene.layers) {
    const stages = strokeStages(layer);
    const shadows = shadowStages(layer);
    const overlays = overlayStages(layer);
    const glows = glowStages(layer);
    const gradients = gradientStages(layer);
    const innerGlows = innerGlowStages(layer);
    const innerShadows = innerShadowStages(layer);
    // ANY enabled effect category claims the prepass — the gate must not be
    // pinned to a specific category subset, or an inner-only layer would
    // skip the prepass entirely and render without its inner band.
    if (stages.length === 0 && shadows.length === 0 && overlays.length === 0 && glows.length === 0 && gradients.length === 0 && innerGlows.length === 0 && innerShadows.length === 0) continue;
    const prepared = sources.get(layer.id);
    if (!prepared) continue; // asset not resident yet — the layer skips this frame anyway

    // CLASS-B SPLIT: any external effect (shadow / outer glow) carrying a
    // non-Normal backdrop blend promotes EVERY external effect of this layer
    // to its own standalone composite step (see splitExternalEffectLayer).
    // The standalone transients register under `${layer.id}::eff:<index>`;
    // the body keeps its own registration under `layer.id`.
    const splitNodes = splitExternalEffectLayer(layer);
    // Global stage index of every shadow / outer-glow / stroke instance
    // within `layer.effects` (the translator's render order) — the
    // effect-draw-key namespace. Array order matches the filtered family
    // lists below.
    const shadowStageIndices: number[] = [];
    const glowStageIndices: number[] = [];
    const strokeStageIndices: number[] = [];
    (layer.effects ?? []).forEach((stage, index) => {
      if (stage.kind === 'shadow') shadowStageIndices.push(index);
      else if (stage.kind === 'outer-glow') glowStageIndices.push(index);
      else if (stage.kind === 'stroke') strokeStageIndices.push(index);
    });

    const solidColor = layer.source.kind === 'solid' ? layer.source.color : undefined;
    const asset = prepared.texture;

    // ── 1. Content materialization ──────────────────────────────────────
    // Everything downstream reads one `content` texture + a texel-space base
    // rect (the visible content this stroke rings) + a density (texels per
    // logical px, which scales the stroke radius into texels).
    let content: LayerTexture;
    let base: TexelRect;
    let density: number;
    let contentIsLinear: boolean;
    let gamutId: number;
    // True when the BODY content left the raw prepared texture (adjust bake,
    // mask bake, or visibility crop). Drives the split-mode body registration:
    // a body that never ran any window-aligning chain and was never baked
    // keeps its ORIGINAL prepared declaration (its geometry is already
    // correct); a baked body re-registers with its own geometry.
    let bodyBaked = false;
    /** Offset of the content texture's origin in the OUTPUT-window space (asset/window coords). */
    let contentToWindow: { x: number; y: number };

    if (solidColor) {
      // DECLARATIVE SOLID: materialize the fill rect into a fresh window-sized
      // texture (the 1x1 white formality has no ring-able pixels). Density 1 —
      // the window reports in logical px and the fill has no texels to lose.
      // The window is pre-expanded HERE (this is the one arm that owns its own
      // allocation), so the stroke chain below skips the expansion.
      const logical: TexelRect = layer.crop
        ? { x: layer.crop.x, y: layer.crop.y, w: layer.crop.w, h: layer.crop.h }
        : { x: 0, y: 0, w: layer.width ?? 1, h: layer.height ?? 1 };
      density = 1;
      contentToWindow = { x: 0, y: 0 };
      // The solid arm pre-expands its own window, so its reach must count
      // EVERY outward-reaching category (stroke, shadow, outer glow) — not
      // just the stroke stages.
      const reach = effectReachPx([...stages, ...shadows, ...glows, ...gradients, ...innerGlows, ...innerShadows]);
      const windowRect = expandWindowForStroke(logical, reach);
      base = { x: logical.x - windowRect.x, y: logical.y - windowRect.y, w: logical.w, h: logical.h };
      const raw = ctx.texturePool.acquire({
        width: windowRect.w,
        height: windowRect.h,
        format: workingFormat,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
        label: `Stroke Solid Content (${layer.id})`,
      });
      scratch.push(raw);
      content = new LayerTexture({
        texture: raw,
        width: windowRect.w,
        height: windowRect.h,
        allocatedWidth: snapToPowerOfTwo(windowRect.w),
        allocatedHeight: snapToPowerOfTwo(windowRect.h),
        format: workingFormat,
      });
      // The AdjustPrePass solid route writes the uniform colour with identity
      // normalize flags (working-LINEAR in, working-LINEAR out) and applies the
      // layer's adjust stages when present — the solid's one bake does both.
      const bakePass = encoder.beginRenderPass({
        label: `Stroke Solid Content Pass (${layer.id})`,
        colorAttachments: [{ view: content.texture.createView(), clearValue: CLEAR_COLOR, loadOp: 'clear', storeOp: 'store' }],
      });
      bakePass.setViewport(0, 0, windowRect.w, windowRect.h, 0, 1);
      // Scissor the quad write to the FILL RECT: the stroke rings the fill's
      // own extent, so everything outside it must stay transparent (a full
      // window fill would have no outside to ring).
      bakePass.setScissorRect(
        Math.max(0, Math.round(base.x)),
        Math.max(0, Math.round(base.y)),
        Math.max(1, Math.round(base.w)),
        Math.max(1, Math.round(base.h)),
      );
      AdjustPrePass.draw(bakePass, {
        device: ctx.device,
        pipelineCache: ctx.pipelineCache,
        bufferRing: ctx.bufferRing,
        targetFormat: workingFormat,
        resolveLutView: ctx.resolveLutView,
        resolveLut3dView: ctx.resolveLut3dView,
      }, { layer, source: asset, solidColor });
      bakePass.end();
      contentIsLinear = true;
      gamutId = 0;
    } else {
      // RASTER / VECTOR: the prepared texture is the content.
      content = asset;
      const dpr = layer.dprScale && layer.dprScale > 0 ? layer.dprScale : 1;
      // SINGLE SOURCE OF TRUTH: the ring anchors on the content rect the
      // source-prep stage declared (`contentRectInTexture`, texture texels).
      // This module does NOT re-derive it from `layer.crop` semantics — that
      // derivation is exactly what mis-registered a physical fragment's stroke
      // when real layer data violated the fragment model (a content-aligned
      // trimmed asset carrying an unrebased crop origin pointed the ring at a
      // region with no content, shifting ring AND quad by ≈ `crop.xy · d − pad`).
      base = strokeContentBase(prepared.contentRectInTexture, asset.width, asset.height);
      if (prepared.contentWindow) {
        // FILTERED raster: the texture holds exactly the filter window (window
        // origin at texture (0,0)). Density 1 — filter chains run at
        // asset-texel scale; the stroke radius scales by dpr at the compositor.
        // A PREVIEW-reduced source (batch 7c) re-expresses that contract at its
        // own grid: the window arrived already scaled into the reduced texels,
        // and the density is texture-derived (the resolveLayerDprScale preview
        // contract), or the stroke radius would draw `previewScale`× too thick.
        contentToWindow = { x: prepared.contentWindow.x, y: prepared.contentWindow.y };
        density = prepared.previewScale !== undefined ? 1 / prepared.previewScale : 1;
      } else if (layer.source.kind === 'vector') {
        // VECTOR: the transient covers the layer's full logical extent at the
        // composite density; texels per logical px derives from the texture
        // itself (the resolveLayerDprScale vector contract — same formula
        // prepareVectorSources used to declare the content rect).
        const logicalW = Math.max(1, layer.width ?? asset.width);
        density = asset.width / logicalW;
        contentToWindow = { x: 0, y: 0 };
      } else if (prepared.previewScale !== undefined) {
        // PREVIEW raster: divide the asset's dprScale by previewScale so
        // cropped fragments sharing a larger source asset keep exact density.
        const baseDpr = layer.dprScale && layer.dprScale > 0 ? layer.dprScale : 1;
        density = baseDpr / prepared.previewScale;
        contentToWindow = { x: 0, y: 0 };
      } else {
        // RAW raster (full image or a cropped fragment): density is the
        // asset's own texels-per-logical factor.
        density = dpr;
        contentToWindow = { x: 0, y: 0 };
      }

      // An un-baked grade (unfiltered layer with adjustStages, or a vector
      // layer with adjustStages): bake it FIRST so the ring derives from the
      // graded content and the output can declare suppressAdjust — otherwise
      // the compositor's inline grade would hit the stroke pixels too.
      if (!prepared.suppressAdjust && layer.adjustStages && layer.adjustStages.length > 0) {
        bodyBaked = true;
        const raw = ctx.texturePool.acquire({
          width: asset.width,
          height: asset.height,
          format: workingFormat,
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
          label: `Stroke Adjust Bake (${layer.id})`,
        });
        scratch.push(raw);
        const bake = new LayerTexture({
          texture: raw,
          width: asset.width,
          height: asset.height,
          allocatedWidth: snapToPowerOfTwo(asset.width),
          allocatedHeight: snapToPowerOfTwo(asset.height),
          format: workingFormat,
        });
        const bakePass = encoder.beginRenderPass({
          label: `Stroke Adjust Bake Pass (${layer.id})`,
          colorAttachments: [{ view: bake.texture.createView(), clearValue: CLEAR_COLOR, loadOp: 'clear', storeOp: 'store' }],
        });
        bakePass.setViewport(0, 0, asset.width, asset.height, 0, 1);
        AdjustPrePass.draw(bakePass, {
          device: ctx.device,
          pipelineCache: ctx.pipelineCache,
          bufferRing: ctx.bufferRing,
          targetFormat: workingFormat,
          resolveLutView: ctx.resolveLutView,
          resolveLut3dView: ctx.resolveLut3dView,
        }, { layer, source: asset, sourceIsLinear: prepared.sourceIsLinear });
        bakePass.end();
        content = bake;
        contentIsLinear = true;
        // The bake aligned the gamut too.
        gamutId = 0;
      } else {
        contentIsLinear = prepared.sourceIsLinear;
        gamutId = resolveSourceGamutId(layer);
      }
    }

    // ── 1b. Mask bake (G3 stage 1) ─────────────────────────────────────
    // Bake combined bmask + polygon-baked vmask into the content alpha BEFORE
    // dilation so the stroke ring follows the true silhouette (holes, cutouts,
    // feathered edges) and the output declares `maskFree: true`.
    const bmaskTex = bmaskSources?.get(layer.id);
    const vmaskBake = vmaskSources?.get(layer.id);
    // A cropped logical fragment sharing a larger source asset (G2): the blur
    // taps of a shadow legitimately reach outside the visible crop, where the
    // shared asset's neighbor pixels are OPAQUE and would smear into the
    // shadow. The mask-bake pass doubles as a visibility crop (both mask flags
    // off = guarded copy of the base rect), so the shadow blur reads a
    // base-sized silhouette whose out-of-bounds is truthful transparency.
    const baseIsSubRect = !solidColor
      && (base.x > 0 || base.y > 0 || base.x + base.w < content.width || base.y + base.h < content.height);
    // Not shadow-only: an overlay reads the content colour and a glow blurs
    // the silhouette, so a cropped shared-source fragment must give both the
    // same truthful-transparency crop (opaque neighbor pixels would be dyed
    // INTO the visible content or smeared into the halo).
    // Inner kinds are included: their invert pass guards the visible rect, and
    // the crop also gives the compose's silhouette clip truthful transparency
    // in the window's slack ring (opaque neighbor pixels would otherwise get
    // a painted band).
    const needsVisibilityCrop = (shadows.length > 0 || overlays.length > 0 || glows.length > 0 || gradients.length > 0 || innerGlows.length > 0 || innerShadows.length > 0) && baseIsSubRect;
    if (bmaskTex || vmaskBake || needsVisibilityCrop) {
      bodyBaked = true;
      const bx0 = solidColor ? 0 : Math.floor(base.x);
      const by0 = solidColor ? 0 : Math.floor(base.y);
      const dstW = solidColor ? content.width : Math.max(1, Math.ceil(base.x + base.w) - bx0);
      const dstH = solidColor ? content.height : Math.max(1, Math.ceil(base.y + base.h) - by0);
      const raw = ctx.texturePool.acquire({
        width: dstW,
        height: dstH,
        format: workingFormat,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
        label: `Effect Mask Bake (${layer.id})`,
      });
      scratch.push(raw);
      const baked = new LayerTexture({
        texture: raw,
        width: dstW,
        height: dstH,
        allocatedWidth: snapToPowerOfTwo(dstW),
        allocatedHeight: snapToPowerOfTwo(dstH),
        format: workingFormat,
      });
      const uniform = packEffectMaskBakeUniform(dstW, dstH, {
        hasBmask: !!bmaskTex,
        hasVmask: !!vmaskBake,
        contentWidth: content.width,
        contentHeight: content.height,
        contentOffsetX: bx0,
        contentOffsetY: by0,
        baseOriginInDstX: base.x - bx0,
        baseOriginInDstY: base.y - by0,
        baseWidth: base.w,
        baseHeight: base.h,
        contentLogicalWidth: base.w / density,
        contentLogicalHeight: base.h / density,
        vmaskWindow: vmaskBake?.window,
      });
      const slot = ctx.bufferRing.writeSlot(uniform);
      const bindGroup = ctx.device.createBindGroup({
        layout: ctx.pipelineCache.getEffectMaskBakeBindGroupLayout(workingFormat),
        label: `Effect Mask Bake BindGroup (${layer.id})`,
        entries: [
          {
            binding: 0,
            resource: { buffer: ctx.bufferRing.getBuffer(), offset: 0, size: EFFECT_MASK_BAKE_UNIFORM_BUFFER_SIZE },
          },
          { binding: 1, resource: content.view },
          { binding: 2, resource: bmaskTex ? bmaskTex.view : ctx.pipelineCache.getDefaultMaskView() },
          { binding: 3, resource: vmaskBake ? vmaskBake.texture.view : ctx.pipelineCache.getDefaultMaskView() },
          { binding: 4, resource: ctx.pipelineCache.getLinearSampler() },
          { binding: 5, resource: baked.view },
        ],
      });
      const pass = encoder.beginComputePass({ label: `Effect Mask Bake (${layer.id})` });
      pass.setPipeline(ctx.pipelineCache.getEffectMaskBakePipeline(workingFormat));
      pass.setBindGroup(0, bindGroup, [slot.offset]);
      pass.dispatchWorkgroups(
        Math.ceil(dstW / EFFECT_MASK_BAKE_WORKGROUP),
        Math.ceil(dstH / EFFECT_MASK_BAKE_WORKGROUP),
        1,
      );
      pass.end();
      content = baked;
      if (!solidColor) {
        base = { x: base.x - bx0, y: base.y - by0, w: base.w, h: base.h };
        contentToWindow = { x: contentToWindow.x + bx0, y: contentToWindow.y + by0 };
      }
    }

    // ── 2. Stroke chain ─────────────────────────────────────────────────
    // The window expands ONCE for the LARGEST radius (every instance's
    // dilation stays inside one allocation), around the content-texture rect
    // the stroke rings. Coordinates:
    //   windowTexel — CONTENT-texture texel space (the EffectStrokePass's
    //     first dispatch samples the content with this window offset, so a
    //     cropped shared asset only dilates around its visible crop).
    //   contentWindow (below) — the same window in the OUTPUT reporting
    //     space: asset texels for raster (the compositor recovers logical px
    //     through layer.dprScale, the same contract filter windows run
    //     under); logical px for vector (window/density) and solid (the
    //     materialized texture is already the expanded window).
    // ⚠️ The window IS the EDT's grid: a missing category's reach means the
    // spread band (sd ∈ [spread−½, spread+½]) is not representable inside it
    // — coverage then saturates to 1 across the whole window and the blurred
    // output is a straight-edged RECTANGLE slab (the max-spread glow
    // incident: the pads call used to hand-pick per-family arrays and glow
    // was forgotten). It now consumes the layer's FULL translated stage
    // list — effectWindowPadsPx dispatches per kind and zero-pads any kind
    // without an ROI branch (surface overlays), so a future effect's reach
    // is counted by construction the moment it grows a branch, with no
    // call-site list to forget.
    const pads = effectWindowPadsPx(layer.effects);
    const windowTexel: TexelRect = solidColor
      ? { x: 0, y: 0, w: content.width, h: content.height }
      : expandWindowForPads(
          base,
          {
            left: pads.left * density,
            top: pads.top * density,
            right: pads.right * density,
            bottom: pads.bottom * density,
          },
        );

    // The shadow silhouette derives from the ORIGINAL content (never from the
    // stroke output — a stroke ring must not fatten the shadow), so capture
    // the post-mask-bake texture + geometry before the stroke chain reassigns
    // `current`. The visibility crop above already shrank this texture to the
    // base rect when the layer is a cropped shared-asset fragment.
    const silhouette = content;

    let current = content;
    let currentIsLinear = contentIsLinear;
    let currentGamutId = gamutId;
    const baseAlphaKey = `${content.width}x${content.height}|b:${bmaskTex ? 1 : 0}|v:${vmaskBake ? 1 : 0}|a:${layer.adjustStages?.length ?? 0}|f:${prepared.contentWindow ? 1 : 0}`;

    // ── 2a. Standalone external-effect registration (Class-B split) ──────
    // When the layer is in split mode, every backdrop-blending external
    // effect (shadow / outer glow / outside-or-center stroke) runs
    // STANDALONE (its own transient, no body folding) and registers under
    // its effect-draw key; the compositor blends each transient against the
    // canvas backdrop with the stage's blend mode. The window and reporting
    // basis are the SAME as the body's flat declaration (one shared window —
    // the unified-window contract keeps the body wide-windowed).
    // ⚠️ Defined right after the window exists and BEFORE every consuming
    // chain (the stroke chain runs first, ahead of glow and shadow).
    const isLogicalReport = solidColor || layer.source.kind === 'vector';
    const div = isLogicalReport ? density : 1;
    const windowBasis: 'content-local' | 'asset' = isLogicalReport ? 'content-local' : 'asset';
    const registerStandaloneEffectSource = (stageIndex: number, tex: LayerTexture) => {
      sources.set(`${layer.id}::eff:${stageIndex}`, {
        texture: tex,
        suppressAdjust: true,
        vectorTransient: false,
        sourceIsLinear: true,
        sourceIsWorkingGamut: true,
        sourceIntentApplied: prepared.sourceIntentApplied,
        contentWindow: {
          x: (contentToWindow.x + windowTexel.x) / div,
          y: (contentToWindow.y + windowTexel.y) / div,
          w: windowTexel.w / div,
          h: windowTexel.h / div,
          basis: windowBasis,
        },
        expandQuadToWindow: true,
        maskFree: true,
      });
    };

    // ── 1c. Overlay chain (surface effects, BEFORE the stroke) ─────────
    // EXECUTION ORDER vs VISUAL ORDER: this deliberately runs BEFORE the
    // stroke chain even though the overlay stacks ABOVE the stroke visually.
    // The stroke compose flattens its ring INTO the content colour
    // (mix(c_rgb, stroke_color, ...) written straight into dst), so an
    // overlay that ran on `current` after a stroke would dye the flattened
    // ring pixels along with the content. Applied first, the overlay
    // re-colours only the mask-baked content pixels (weight = opacity ·
    // coverage, ALPHA untouched), and the stroke then rings the
    // overlay-coloured content with a clean, undyed ring.
    // GEOMETRY: the overlay output is WINDOW-ALIGNED at the same windowTexel
    // the declaration reports (a content-sized output under a window-sized
    // declaration would stretch the composite quad — the overlay-only
    // "slightly enlarged content" incident). The first stage samples the
    // content at the window offset; later stages consume the window-aligned
    // previous output.
    // SURFACE BAND (intra-band order = the reference product's Layer Style
    // dialog order): color overlays FIRST, gradient overlays SECOND — each
    // surface pass re-colours the accumulated content pixels, so the later
    // pass reads the earlier one's result (color overlay beneath gradient
    // overlay). Both share one window-alignment flag: the first surface
    // stage faces the raw content at the window offset, every later stage
    // consumes a window-aligned output at zero offset.
    let surfaceWindowAligned = false;
    for (let i = 0; i < overlays.length; i++) {
      const stage = overlays[i];
      if (stage.kind !== 'color-overlay') continue;
      current = EffectOverlayPass.run(encoder, ctx, {
        layerId: layer.id,
        current,
        currentIsLinear,
        gamutId: currentGamutId,
        windowTexel: surfaceWindowAligned
          ? { x: 0, y: 0, w: windowTexel.w, h: windowTexel.h }
          : windowTexel,
        overlayColor: stage.color,
        blendMode: stage.blendMode,
        opacity: stage.opacity,
      });
      // The compose output is working-LINEAR in the working gamut,
      // window-aligned.
      surfaceWindowAligned = true;
      currentIsLinear = true;
      currentGamutId = 0;
    }
    // The gradient chain sits INSIDE the surface band: after the color
    // overlays, before the stroke. The ramp's UV basis is the VISIBLE
    // content rect (contentRectInTexture contract) — re-based into window
    // coordinates when the input is already a window-aligned surface
    // output, so the ramp anchors on the visible pixels either way.
    for (let i = 0; i < gradients.length; i++) {
      const stage = gradients[i];
      if (stage.kind !== 'gradient-overlay') continue;
      const visibleInCurrent: TexelRect = surfaceWindowAligned
        ? { x: base.x - windowTexel.x, y: base.y - windowTexel.y, w: base.w, h: base.h }
        : base;
      current = EffectGradientPass.run(encoder, ctx, {
        layerId: layer.id,
        current,
        currentIsLinear,
        gamutId: currentGamutId,
        windowTexel: surfaceWindowAligned
          ? { x: 0, y: 0, w: windowTexel.w, h: windowTexel.h }
          : windowTexel,
        contentVisible: visibleInCurrent,
        startColor: stage.colorStart,
        endColor: stage.colorEnd,
        blendMode: stage.blendMode,
        style: stage.style,
        angleRad: (stage.angleDeg * Math.PI) / 180,
        scale: stage.scale,
        opacity: stage.opacity,
      });
      // The compose output is working-LINEAR in the working gamut,
      // window-aligned.
      surfaceWindowAligned = true;
      currentIsLinear = true;
      currentGamutId = 0;
    }
    // ── 2b. Stroke chain (with the Class-B backdrop-blend split) ────────
    // Which stroke instances FOLD into the body vs split out as standalone
    // backdrop steps — mirrors splitExternalEffectLayer's stroke trigger: a
    // non-Normal blend on an `outside` / `center` ring splits (the ring
    // blends against the canvas BACKDROP); an `inside` stroke is a
    // layer-internal surface mix (its blend mode is deliberately NOT applied
    // here — that extension stays out of scope), and a Normal ring stays
    // flattened either way.
    const strokeFolds = (stage: Extract<EffectStageDesc, { kind: 'stroke' }>): boolean =>
      stage.position === 'inside' || (stage.blendMode ?? 'source-over') === 'source-over';

    // FACE TRACKING: `strokeFaceAligned` is true while `current` is a
    // WINDOW-ALIGNED chain output (a surface overlay/gradient ran, or a
    // stroke already folded into the body); raw content is not aligned.
    // Split-out standalone strokes do NOT touch `current`, so they leave the
    // flag untouched — a later folding stroke then still faces the raw
    // content at the window offset. `strokeChainConsumed` marks that a
    // folding stroke has consumed the surface-aligned output at least once,
    // after which the chain faces stroke OUTPUTS whose rings legitimately
    // extend past the visible base (the visible-rect guard lifts).
    const surfaceRan = overlays.length > 0 || gradients.length > 0;
    let strokeFaceAligned = surfaceRan;
    let strokeChainConsumed = false;
    // True once a split `center` stroke ran its BODY pass (bodyInnerOnly):
    // that pass composed the inner half-ring into `current`, so `current` is a
    // window-aligned stroke output that MUST be registered (the raw prepared
    // source would drop the inner band entirely). Consumed by the
    // `currentAligned` computation below — a split-center layer with no other
    // aligning chain must NOT fall through to the "nothing baked, nothing
    // aligned" branch.
    let bodyStrokeInnerRan = false;
    for (let i = 0; i < stages.length; i++) {
      const stage = stages[i];
      if (stage.kind !== 'stroke') continue;
      const cacheId = `${layer.id}#${i}`;
      activeEdtKeys.add(cacheId);
      const stageIndex = strokeStageIndices[i];
      // Face geometry: the first folding instance faces the original content
      // (window offset inside it); once the chain is aligned, every consumer
      // reads at zero offset. The visible sub-rect confines reads to the
      // visible base on the first raw-content face, re-bases it into window
      // coordinates on the first face of a surface-aligned output, and lifts
      // entirely once the chain consumes stroke outputs.
      const windowInContent: TexelRect = strokeFaceAligned
        ? { x: 0, y: 0, w: windowTexel.w, h: windowTexel.h }
        : windowTexel;
      const contentVisibleTexel: TexelRect | undefined = !strokeFaceAligned
        ? base
        : (surfaceRan && !strokeChainConsumed
          ? { x: base.x - windowTexel.x, y: base.y - windowTexel.y, w: base.w, h: base.h }
          : undefined);
      const strokeInputs = {
        layerId: layer.id,
        instanceIndex: i,
        content: current,
        windowTexel: windowInContent,
        contentIsLinear: currentIsLinear,
        gamutId: currentGamutId,
        strokeColor: stage.color,
        widthTexels: stage.widthPx * density,
        position: stage.position,
        contentVisibleTexel,
        edtAlphaKey: i === 0 ? baseAlphaKey : undefined,
      } as const;

      if (splitNodes && !strokeFolds(stage)) {
        // STANDALONE (backdrop blend): the ring (the whole band for
        // `outside`, the outer half for `center`) emits straight alpha into
        // its OWN transient under the effect-draw key. `current` is
        // untouched. The `center` body pass below re-runs the SAME inputs
        // with the outer ring suppressed — the EDT cache slot
        // (`layerId#instanceIndex`) is already warm from this pass, so the
        // two half-rings share ONE dual-field EDT with zero duplicate JFA.
        const ringTex = EffectStrokePass.run(encoder, ctx, {
          ...strokeInputs,
          standalone: true,
          outputSlotKey: `eff:${stageIndex}`,
        });
        registerStandaloneEffectSource(stageIndex, ringTex);
        if (stage.position === 'center') {
          // The inner half-ring folds into the body with the historical
          // source-over content mix (the layer-internal blend-mode extension
          // is deliberately out of scope for this phase).
          current = EffectStrokePass.run(encoder, ctx, {
            ...strokeInputs,
            bodyInnerOnly: true,
          });
          bodyStrokeInnerRan = true;
          // The body pass output is working-LINEAR in the working gamut,
          // window-aligned — the chain now faces a stroke output.
          currentIsLinear = true;
          currentGamutId = 0;
          strokeFaceAligned = true;
          strokeChainConsumed = true;
        }
        continue;
      }

      current = EffectStrokePass.run(encoder, ctx, strokeInputs);
      // Subsequent instances compose over the previous output: already
      // working-LINEAR in the working gamut.
      currentIsLinear = true;
      currentGamutId = 0;
      strokeFaceAligned = true;
      strokeChainConsumed = true;
    }

    // The shadow and glow spread EDTs live in their own cache slots per
    // instance — register them in the sweep guard or the sweep destroys the
    // entries every frame (the cache would never survive past one frame).
    shadows.forEach((_, i) => activeEdtKeys.add(`${layer.id}:shadow-spread#${i}`));
    glows.forEach((_, i) => activeEdtKeys.add(`${layer.id}:outer-glow#${i}`));

    // Window-alignment tracking for the FOREGROUND side of the beneath-
    // compose passes (glow and shadow): a FOLDING stroke or overlay output
    // is window-aligned, raw content is not (a fully split-out stroke leaves
    // the body unaligned). Updated by each chain below.
    let currentAligned = surfaceRan
      || stages.some((s) => s.kind === 'stroke' && strokeFolds(s))
      || bodyStrokeInnerRan;

    // ── 2c. Outer-glow chain (halo beneath the stroked content) ─────────
    // EXECUTION ORDER: AFTER the stroke chain, BEFORE the shadow chain. The
    // shadow pass composes its result BENEATH the accumulated foreground, so
    // running the glows first stacks them: drop shadow (bottom) < outer glow
    // < stroked content — the cross-category visual order. The glow
    // silhouette is the ORIGINAL content (captured before the stroke chain),
    // never the stroke output: a stroke ring must not fatten the glow.
    // Screen APPROXIMATION (documented): the reference product's Outer Glow
    // brightens through a Screen backdrop blend; approximating that exactly
    // needs the backdrop-blend prepass split (out of scope), so the glow
    // lands as a bright colour at partial strength composed beneath the
    // content — visually equivalent in the halo band, and the UI exposes no
    // blend-mode parameter by ruling. The glow runs through the shadow pass
    // with offset (0, 0): same EDT spread + separable Gaussian +
    // beneath-compose machinery, its OWN spread EDT cache slot and output
    // transient slot (a shared slot would alias the shadow's per-frame
    // state), and its own ROI pads (blur reach + spread).
    for (let i = 0; i < glows.length; i++) {
      const stage = glows[i];
      if (stage.kind !== 'outer-glow') continue;
      if (splitNodes) {
        // STANDALONE (backdrop blend): emit the pure glow pixels into their
        // own transient and register it under the effect-draw key. `current`
        // is untouched — the glow no longer folds into the body.
        const effTex = EffectShadowPass.run(encoder, ctx, {
          layerId: layer.id,
          current,
          silhouette,
          windowTexel,
          currentIsLinear,
          gamutId: currentGamutId,
          currentOriginTexel: { x: 0, y: 0, w: current.width, h: current.height },
          offsetX: 0,
          offsetY: 0,
          blurRadius: stage.blurRadius * density,
          spreadTexels: (stage.spreadPx ?? 0) * density,
          instanceIndex: i,
          spreadCacheKey: `outer-glow#${i}`,
          outputSlotKey: `eff:${glowStageIndices[i]}`,
          edtAlphaKey: baseAlphaKey,
          shadowColor: stage.color,
          opacity: stage.strength,
          standalone: true,
        });
        registerStandaloneEffectSource(glowStageIndices[i], effTex);
        continue;
      }
      const currentOrigin: TexelRect = currentAligned
        ? { x: 0, y: 0, w: current.width, h: current.height }
        : { x: -windowTexel.x, y: -windowTexel.y, w: current.width, h: current.height };
      current = EffectShadowPass.run(encoder, ctx, {
        layerId: layer.id,
        current,
        silhouette,
        windowTexel,
        currentIsLinear,
        gamutId: currentGamutId,
        currentOriginTexel: currentOrigin,
        offsetX: 0,
        offsetY: 0,
        blurRadius: stage.blurRadius * density,
        spreadTexels: (stage.spreadPx ?? 0) * density,
        instanceIndex: i,
        spreadCacheKey: `outer-glow#${i}`,
        outputSlotKey: 'outer-glow',
        edtAlphaKey: baseAlphaKey,
        shadowColor: stage.color,
        opacity: stage.strength,
      });
      // The compose output is working-LINEAR in the working gamut,
      // window-aligned — later stages and the output declaration agree.
      currentIsLinear = true;
      currentGamutId = 0;
      currentAligned = true;
    }

    // ── 2b. Shadow chain ────────────────────────────────────────────────
    // Runs AFTER the strokes: each shadow composites BENEATH the accumulated
    // foreground, giving the fixed cross-category z-order shadow beneath
    // stroke beneath content. The blur taps read the SILHOUETTE captured
    // above; SRC_ZERO_OOB makes taps beyond a cropped silhouette truthful
    // transparency (a full-content silhouette's own bounds already are).
    // The blur ALWAYS samples the captured silhouette at the window offset
    // (the silhouette never becomes window-aligned — strokes do, shadows do
    // not). Only the FOREGROUND side of the compose switches coordinates: the
    // raw content's top-left sits at -windowTexel inside the window, while a
    // stroke-composed foreground is already window-aligned.
    for (let i = 0; i < shadows.length; i++) {
      const stage = shadows[i];
      if (stage.kind !== 'shadow') continue;
      if (splitNodes) {
        // STANDALONE (backdrop blend): pure shadow pixels into their own
        // transient, registered under the effect-draw key. `current` is
        // untouched — the shadow no longer folds into the body.
        const effTex = EffectShadowPass.run(encoder, ctx, {
          layerId: layer.id,
          current,
          silhouette,
          windowTexel,
          currentIsLinear,
          gamutId: currentGamutId,
          currentOriginTexel: { x: 0, y: 0, w: current.width, h: current.height },
          offsetX: stage.offsetX * density,
          offsetY: stage.offsetY * density,
          blurRadius: stage.blurRadius * density,
          spreadTexels: (stage.spreadPx ?? 0) * density,
          instanceIndex: i,
          spreadCacheKey: `shadow-spread#${i}`,
          outputSlotKey: `eff:${shadowStageIndices[i]}`,
          edtAlphaKey: baseAlphaKey,
          shadowColor: stage.color,
          opacity: stage.opacity,
          standalone: true,
        });
        registerStandaloneEffectSource(shadowStageIndices[i], effTex);
        continue;
      }
      const currentOrigin: TexelRect = currentAligned
        ? { x: 0, y: 0, w: current.width, h: current.height }
        : { x: -windowTexel.x, y: -windowTexel.y, w: current.width, h: current.height };
      current = EffectShadowPass.run(encoder, ctx, {
        layerId: layer.id,
        current,
        silhouette,
        windowTexel,
        currentIsLinear,
        gamutId: currentGamutId,
        currentOriginTexel: currentOrigin,
        offsetX: stage.offsetX * density,
        offsetY: stage.offsetY * density,
        blurRadius: stage.blurRadius * density,
        spreadTexels: (stage.spreadPx ?? 0) * density,
        instanceIndex: i,
        edtAlphaKey: baseAlphaKey,
        shadowColor: stage.color,
        opacity: stage.opacity,
      });
      // The compose output is working-LINEAR in the working gamut,
      // window-aligned — later stages and the output declaration agree.
      currentIsLinear = true;
      currentGamutId = 0;
      currentAligned = true;
    }

    // ── 2d. Inner-edge chain (Inner Glow / Inner Shadow) ────────────────
    // EXECUTION POSITION: runs on the FINAL foreground, after the stroke and
    // shadow chains — the inner band composites ON the accumulated result
    // and never feeds another family's EDT, so composing last keeps every
    // silhouette-derived effect unpolluted. Visual stacking (§3): the inner
    // band sits ABOVE the surface overlays (which live in the content
    // colour) and BELOW a future bevel — same window geometry, so the next
    // family consumes the output unchanged. GEOMETRY: the inner effects'
    // OUTPUT window stays windowTexel-extent (pad contribution 0 — they
    // clip inside the content; effectWindowPadsPx documents the zero), and
    // the output is WINDOW-ALIGNED (the batch-1 contract). The band's
    // internal blur/dilate temps carry their own ≥ (blurReach + spread +
    // slack) truthful-1.0 headroom inside EffectInnerEdgePass (the
    // full-bleed border incident's fix). Each effect owns its EDT cache
    // slot per instance, registered in the sweep guard.
    innerGlows.forEach((_, i) => activeEdtKeys.add(`${layer.id}:inner-glow#${i}`));
    innerShadows.forEach((_, i) => activeEdtKeys.add(`${layer.id}:inner-shadow#${i}`));
    for (let i = 0; i < innerGlows.length; i++) {
      const stage = innerGlows[i];
      if (stage.kind !== 'inner-glow') continue;
      const currentOrigin: TexelRect = currentAligned
        ? { x: 0, y: 0, w: current.width, h: current.height }
        : { x: -windowTexel.x, y: -windowTexel.y, w: current.width, h: current.height };
      current = EffectInnerEdgePass.run(encoder, ctx, {
        layerId: layer.id,
        effectKey: 'inner-glow',
        instanceIndex: i,
        edtAlphaKey: baseAlphaKey,
        current,
        currentOriginTexel: currentOrigin,
        silhouette,
        silOriginTexel: { x: -windowTexel.x, y: -windowTexel.y, w: silhouette.width, h: silhouette.height },
        windowTexel,
        visibleRect: {
          x: base.x + windowTexel.x,
          y: base.y + windowTexel.y,
          w: base.w,
          h: base.h,
        },
        currentIsLinear,
        gamutId: currentGamutId,
        effectColor: stage.color,
        blendMode: stage.blendMode,
        opacity: stage.strength,
        blurRadius: stage.blurRadius * density,
        spreadTexels: (stage.spreadPx ?? 0) * density,
        offsetX: 0,
        offsetY: 0,
      });
      currentIsLinear = true;
      currentGamutId = 0;
      currentAligned = true;
    }
    for (let i = 0; i < innerShadows.length; i++) {
      const stage = innerShadows[i];
      if (stage.kind !== 'inner-shadow') continue;
      const currentOrigin: TexelRect = currentAligned
        ? { x: 0, y: 0, w: current.width, h: current.height }
        : { x: -windowTexel.x, y: -windowTexel.y, w: current.width, h: current.height };
      current = EffectInnerEdgePass.run(encoder, ctx, {
        layerId: layer.id,
        effectKey: 'inner-shadow',
        instanceIndex: i,
        edtAlphaKey: baseAlphaKey,
        current,
        currentOriginTexel: currentOrigin,
        silhouette,
        silOriginTexel: { x: -windowTexel.x, y: -windowTexel.y, w: silhouette.width, h: silhouette.height },
        windowTexel,
        visibleRect: {
          x: base.x + windowTexel.x,
          y: base.y + windowTexel.y,
          w: base.w,
          h: base.h,
        },
        currentIsLinear,
        gamutId: currentGamutId,
        effectColor: stage.color,
        blendMode: stage.blendMode,
        opacity: stage.strength,
        blurRadius: stage.blurRadius * density,
        spreadTexels: (stage.spreadPx ?? 0) * density,
        offsetX: stage.offsetX * density,
        offsetY: stage.offsetY * density,
      });
      currentIsLinear = true;
      currentGamutId = 0;
      currentAligned = true;
    }

    // ── 3. Output declaration ───────────────────────────────────────────
    // Vector/solid windows report in LOGICAL px (their compositor-side dpr is
    // 1); raster windows report in ASSET texels (the compositor recovers
    // logical px through layer.dprScale — the same contract the filter
    // windows already run under).
    const contentWindow = {
      x: (contentToWindow.x + windowTexel.x) / div,
      y: (contentToWindow.y + windowTexel.y) / div,
      w: windowTexel.w / div,
      h: windowTexel.h / div,
      basis: windowBasis,
    };

    if (splitNodes) {
      // SPLIT MODE body declaration (three cases, the window contract):
      if (currentAligned) {
        // A window-aligning chain ran on the body (stroke / surface
        // overlays / inner edge): the body shares the SAME window as the
        // standalone effect transients — the Phase-1 unified-window
        // contract (no body narrow-windowing yet).
        sources.set(layer.id, {
          texture: current,
          suppressAdjust: true,
          vectorTransient: false,
          sourceIsLinear: true,
          sourceIsWorkingGamut: true,
          sourceIntentApplied: prepared.sourceIntentApplied,
          contentWindow,
          expandQuadToWindow: true,
          maskFree: true,
        });
      } else if (bodyBaked) {
        // No aligning chain ran, but the content left the raw prepared
        // texture (adjust bake / mask bake / visibility crop): register the
        // BAKED content under its OWN geometry — NEVER a windowTexel-sized
        // declaration over an unaligned texture (the size mismatch would
        // stretch the quad). No expandQuadToWindow: the quad follows the
        // crop geometry as usual, the contentWindow re-maps the UVs.
        sources.set(layer.id, {
          texture: current,
          suppressAdjust: true,
          vectorTransient: false,
          sourceIsLinear: currentIsLinear,
          sourceIsWorkingGamut: currentGamutId === 0,
          sourceIntentApplied: prepared.sourceIntentApplied,
          contentWindow: {
            x: contentToWindow.x / div,
            y: contentToWindow.y / div,
            w: current.width / div,
            h: current.height / div,
            basis: windowBasis,
          },
          expandQuadToWindow: false,
          maskFree: true,
        });
      }
      // else: nothing baked, nothing aligned — the raw prepared source under
      // `layer.id` is already exactly right; leave it untouched.
      return;
    }

    sources.set(layer.id, {
      texture: current,
      // The grade (if any) is baked into the composed pixels; the composite
      // must not re-apply it — and must not grade the stroke either.
      suppressAdjust: true,
      vectorTransient: false,
      sourceIsLinear: true,
      sourceIsWorkingGamut: true,
      sourceIntentApplied: prepared.sourceIntentApplied,
      contentWindow,
      expandQuadToWindow: true,
      maskFree: true,
    });
  }
  sweepEdtCache(activeEdtKeys);
}
