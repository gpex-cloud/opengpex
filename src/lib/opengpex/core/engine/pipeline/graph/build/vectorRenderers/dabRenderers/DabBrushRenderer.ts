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
 * DabBrushRenderer.ts — Texture-stamp render strategy: GPU instanced tip quads
 * (Layer B, the `dab` renderer). The CPU sampler packs the stamp stream into
 * an instance buffer; this renderer draws one textured quad per instance into
 * the same offscreen transient the vector spine owns, with straight
 * source-over blending (overlapping grayscale stamps accumulate ink).
 *
 * LIVE PREVIEW MODEL: same incremental-solidify shape as `StrokeRenderer` — a
 * persistent per-layer live texture that accumulates COMPLETED stamps and is
 * copied to the transient target every frame; the main pass draws only the
 * dynamic tail. A stamp stream's tail cannot be committed as soon as it lands:
 * the arc-windowed tangent may still flip the direction of the newest stamps,
 * so the stream keeps a tail guard of instances that are re-stamped live every
 * frame. Everything at or before `instanceCount - DAB_TAIL_GUARD_INSTANCES` is
 * byte-stable (the sampler is deterministic and appends — an earlier stamp
 * cannot move without its count or the frozen params changing), so it is
 * solidified into the live texture exactly once with a `loadOp: 'load'`
 * incremental pass, and the guard band rides the main pass each frame.
 *
 * The preview payload this consumes is canvas-sized with box origin (0,0) for
 * the whole gesture (see the dab interaction's `streamPreview`), so the live
 * texture extent and the instance re-basing are stable while drawing; any
 * extent/device change rebuilds the live texture and resets the commit cursor.
 *
 * TIP TEXTURES: bitmap tips resolve per `tipAssetId` through an injected
 * bitmap source (the overlay prewarms the decoded CPU bitmap from the asset
 * registry before the first stamp). A tip whose bitmap is not yet decoded
 * draws nothing for that frame — the next frame picks it up. ANALYTIC tips
 * (no `tipAssetId` on the source) skip the texture entirely: the fragment
 * computes the soft-round coverage, and the pipeline binds the shared 1x1
 * white dummy tip as a layout formality — no decode wait, the analytic stroke
 * paints on its very first frame.
 *
 * PATTERN TEXTURE (Canvas Texture): sources carrying `texture` carve the
 * ACCUMULATED stroke once in `encodePostPass` — a STROKE-LEVEL compute pass
 * (`shaders/dabTexture.ts`) rescales the ROI alpha by the canvas-anchored
 * weave tile, so overlapping stamps reinforce one shared pattern instead of
 * averaging their per-stamp phases away and the saturated fill keeps its
 * texture. A pattern bitmap that is not decoded yet degrades to the cache's
 * 1x1 white dummy — the multiply identity — so the stroke still lands that
 * frame (graceful degradation, deliberately unlike the tip path's
 * skip-frame: a missing pattern loses one modulation, never the stroke).
 *
 * NOISE DISSOLVE: sources carrying `noise` flip the shader's uniform noise
 * lanes (pure programmatic modulation — no asset, no bind group) so fs_dab
 * dissolves the stamp coverage per pixel through two hash lanes (see
 * `shaders/dab.ts`). Off strokes write the disabled lanes and stay
 * byte-identical to the plain pipeline.
 *
 * COLOR DYNAMICS: sources carrying `colorDynamics` flip the shader's uniform
 * color-dynamics vec4 so fs_dab re-tints every stamp's colour by one
 * deterministic hash-derived triplet (hue circularly, saturation additively,
 * brightness multiplicatively — all over the working-gamut linear basis; see
 * `shaders/dab.ts`). Pure programmatic modulation, no asset, no bind group;
 * off strokes write the disabled lanes and stay byte-identical.
 *
 * OUTPUT CONTRACT: straight-alpha, working-gamut linear pixels — identical to
 * the other strategies; `drawLayer` applies opacity/blend downstream.
 *
 * @module core/gpu/graph/build/vectorRenderers/dabRenderers/DabBrushRenderer
 */

import { GPUBufferUsage, GPUTextureUsage } from '@opengpex/editor/core/engine/gpu/constants';
import { BufferRing, type BufferSlot } from '@opengpex/editor/core/engine/gpu/resources/BufferRing';
import { DAB_INSTANCE_FLOATS, DAB_UNIFORM_BUFFER_SIZE } from '@opengpex/editor/core/engine/gpu/shaders/dab';
import {
  DAB_WET_MAX_RADIUS,
  encodeDabWetPasses,
  type DabWetRoi,
} from '@opengpex/editor/core/engine/gpu/shaders/dabWet';
import { encodeDabTextureCarve } from '@opengpex/editor/core/engine/gpu/shaders/dabTexture';
import { FACE_UNPREMULTIPLY_WORKGROUP } from '@opengpex/editor/core/engine/gpu/shaders/face';

/** Un-premultiply ROI margin in transient px: the ink bbox grown by this
 *  margin covers every texel that can carry alpha (the restore only matters
 *  there); 2 px is enough — the face pass needs no blur support. */
const DAB_UNPREM_MARGIN = 2;
import { expandTexelRectClamped } from '@opengpex/editor/core/engine/pipeline/graph/build/support/maskedFilterRoi';
import { tipBitmapPeek } from '@opengpex/editor/core/brush/tip-assets';
import type { PipelineCache } from '@opengpex/editor/core/engine/gpu/resources/PipelineCache';
import type { DabParams } from '../../../../scene/Scene';
import type { VectorRenderer, VectorRenderContext, VectorRenderArgs, VectorPostPassArgs } from '../VectorRenderer';

/** Default capacity of the instance upload ring (2 MiB — ~87k stamps at 24 B). */
const DAB_RING_CAPACITY = 2 * 1024 * 1024;

const LIVE_CLEAR_COLOR: GPUColor = { r: 0, g: 0, b: 0, a: 0 };

/**
 * Instances kept out of the committed prefix because the arc-length tangent
 * window can still re-sample their direction. Stamps at or before
 * `instanceCount - DAB_TAIL_GUARD_INSTANCES` are direction-final.
 */
const DAB_TAIL_GUARD_INSTANCES = 16;

/**
 * Headless-probe escape hatch: when truthy (set via `Runtime.evaluate` by the
 * parity probe in gpex-assets/tests/opengpex_v2), the live path falls back to
 * the pre-incremental behavior — clear + full re-stamp every frame. The
 * incremental-vs-full parity probe draws one stroke with the flag off and an
 * identical stroke (same seed, fresh page) with the flag on, then byte-compares
 * the two committed documents.
 */
function fullRestampRequested(): boolean {
  return process.env.NODE_ENV !== 'production' && (globalThis as Record<string, unknown>).__GPEX_DAB_FULL_RESTAMP__ === true;
}

/** MODULE-LEVEL uniform scratch — safe under the synchronous render path. */
const uniformData = new Float32Array(DAB_UNIFORM_BUFFER_SIZE / 4);

interface LiveDabEntry {
  device: GPUDevice;
  texture: GPUTexture;
  width: number;
  height: number;
  format: GPUTextureFormat;
  paramSig: string;
  /** Instances already solidified into `texture` (the direction-final prefix). */
  committedInstanceCount: number;
}

interface PendingInstances {
  instances: BufferSlot;
  instanceCount: number;
  dab: DabParams;
}

/** Tip bitmaps are read straight from the brush domain's decoded cache
 * (`tipBitmapPeek` — undefined while a decode is still in flight; the editor
 * bootstrap prewarms builtin tips at startup, and per-gesture calls re-assert
 * it as a fallback), the same engine→brush direction the scene translators
 * already use for the dab sampler. */

/**
 * The stroke's wet-edges ROI: the bounding box of the packed stamp stream
 * grown by the blur band, clamped to the transient extent — the sub-rect the
 * three wet passes actually matter on (see `shaders/dabWet.ts`'s module
 * header for why the ROI-domain clamping is semantics-preserving: the band
 * reaches farther than the bbox, so every ROI-edge tap reads/clamps a texel
 * whose accumulated alpha is 0 either way).
 *
 * PURE function (no GPU state), exported for the shader oracle tests.
 *
 * GEOMETRY: the instance stream packs `[x, y, cos, sin, halfSize, alpha]` in
 * layer-local LOGICAL px, with `halfSize` already the per-stamp jittered
 * radius — so each stamp's ink lives within `halfSize` of its center and the
 * per-instance min/max is an exact logical bbox. `density` (transient texels
 * per logical px) scales it into texel space; `expandTexelRectClamped` then
 * rounds the rect OUTWARD per edge (floor min / ceil max, so a fractional
 * density never clips a boundary texel), grows it by `bandPx` (already in
 * transient px) on every side and clamps into `[0, 0, extentW, extentH]`.
 *
 * Returns `undefined` when there is nothing to post-process: no instances,
 * a non-finite bbox (defence against a corrupt stream), or a rect whose
 * clamp collapses to zero area (a stroke entirely outside the transient —
 * the passes would be a whole-ROI no-op).
 */
export function computeDabWetStrokeRoi(
  instances: Float32Array,
  instanceCount: number,
  density: number,
  bandPx: number,
  extentWidth: number,
  extentHeight: number,
): DabWetRoi | undefined {
  if (instanceCount <= 0) return undefined;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < instanceCount; i++) {
    const base = i * 6;
    const x = instances[base];
    const y = instances[base + 1];
    const half = instances[base + 4];
    if (x - half < minX) minX = x - half;
    if (y - half < minY) minY = y - half;
    if (x + half > maxX) maxX = x + half;
    if (y + half > maxY) maxY = y + half;
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY) || !Number.isFinite(maxX) || !Number.isFinite(maxY)) {
    return undefined;
  }
  // Logical bbox -> transient texels, then band expansion + extent clamp in
  // one step (the expansion uses the SAME clamped band the encoder will run,
  // so the ROI always covers the full blur support of every stroke texel).
  const rect = expandTexelRectClamped(
    {
      x: minX * density,
      y: minY * density,
      w: (maxX - minX) * density,
      h: (maxY - minY) * density,
    },
    bandPx,
    extentWidth,
    extentHeight,
  );
  if (rect.w < 1 || rect.h < 1) return undefined;
  return { x: rect.x, y: rect.y, width: rect.w, height: rect.h };
}

export class DabBrushRenderer implements VectorRenderer {
  readonly needsBackdrop = false;

  private instancesRing: BufferRing | null = null;
  private ringDevice: GPUDevice | null = null;
  private ringCapacity = DAB_RING_CAPACITY;

  /** Per-layer persistent live textures holding the current stamp result. */
  private liveCache = new Map<string, LiveDabEntry>();
  private seenLiveIds = new Set<string>();

  /** Tip GPU textures, per device (a WeakMap so device loss releases them). */
  private tipTextures = new WeakMap<GPUDevice, Map<string, { texture: GPUTexture; sampler: GPUSampler }>>();

  private pending: PendingInstances | null = null;

  /**
   * First instance index the main `render` pass must draw this frame — the
   * committed prefix is already in the target via the live-copy. 0 = draw the
   * full stream (export / nothing committed yet).
   */
  private pendingTailStart = 0;

  /** Lazily create (or rebuild on device change / capacity growth) the ring. */
  private ensureRing(device: GPUDevice): BufferRing {
    if (this.instancesRing && this.ringDevice === device && this.instancesRing.capacity === this.ringCapacity) {
      return this.instancesRing;
    }
    this.instancesRing?.destroy();
    this.instancesRing = new BufferRing(
      device,
      this.ringCapacity,
      GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      'Dab Instances Ring',
    );
    this.ringDevice = device;
    return this.instancesRing;
  }

  private growRingIfNeeded(device: GPUDevice, frameNeed: number): void {
    if (frameNeed <= this.ringCapacity) return;
    const maxBuffer = device.limits.maxBufferSize;
    this.ringCapacity = Math.min(
      maxBuffer,
      Math.max(Math.ceil((frameNeed * 2) / (1024 * 1024)) * (1024 * 1024), DAB_RING_CAPACITY),
    );
    console.warn(`Dab instances ring grown to ${this.ringCapacity} bytes for a ${frameNeed}-byte frame`);
  }

  /** Destroy live textures not referenced this frame (mirrors StrokeRenderer). */
  sweepLiveCache(): void {
    for (const [id, entry] of this.liveCache) {
      if (!this.seenLiveIds.has(id)) {
        entry.texture.destroy();
        this.liveCache.delete(id);
      }
    }
    this.seenLiveIds.clear();
  }

  /** Destroy everything (device loss / engine teardown). */
  clearLiveCache(): void {
    for (const entry of this.liveCache.values()) entry.texture.destroy();
    this.liveCache.clear();
    this.seenLiveIds.clear();
    this.pending = null;
    this.pendingTailStart = 0;
  }

  private acquireLiveEntry(
    layerId: string,
    device: GPUDevice,
    width: number,
    height: number,
    format: GPUTextureFormat,
    paramSig: string,
  ): LiveDabEntry {
    const existing = this.liveCache.get(layerId);
    if (
      existing &&
      existing.device === device &&
      existing.width === width &&
      existing.height === height &&
      existing.format === format
    ) {
      existing.paramSig = paramSig;
      return existing;
    }
    existing?.texture.destroy();
    const texture = device.createTexture({
      size: [width, height, 1],
      format,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
      label: `Dab Live Cache (${layerId})`,
    });
    // A rebuilt texture has no accumulated ink — the commit cursor restarts.
    const entry: LiveDabEntry = { device, texture, width, height, format, paramSig, committedInstanceCount: 0 };
    this.liveCache.set(layerId, entry);
    return entry;
  }

  /** Resolve (and cache) the GPU texture + sampler for a tip asset id. */
  private resolveTipTexture(
    device: GPUDevice,
    pipelineCache: PipelineCache,
    tipAssetId: string,
  ): { bindGroup: GPUBindGroup } | null {
    const bitmap = tipBitmapPeek(tipAssetId);
    if (!bitmap) return null;
    let perDevice = this.tipTextures.get(device);
    if (!perDevice) {
      perDevice = new Map();
      this.tipTextures.set(device, perDevice);
    }
    const cached = perDevice.get(tipAssetId);
    if (cached) return { bindGroup: pipelineCache.getDabTipBindGroup(cached.texture.createView(), cached.sampler) };
    const texture = device.createTexture({
      size: [bitmap.width, bitmap.height, 1],
      format: 'rgba8unorm',
      // RENDER_ATTACHMENT is REQUIRED on a copyExternalImageToTexture destination
      // (the browser implements the upload through an internal render pass) —
      // TEXTURE_BINDING | COPY_DST alone fails device validation.
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
      label: `Dab Tip (${tipAssetId})`,
    });
    device.queue.copyExternalImageToTexture({ source: bitmap }, { texture }, [bitmap.width, bitmap.height]);
    const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    perDevice.set(tipAssetId, { texture, sampler });
    return { bindGroup: pipelineCache.getDabTipBindGroup(texture.createView(), sampler) };
  }

  /**
   * The tip bind group for an arbitrary pipeline cache — the offscreen bake
   * path's entry to the tip texture cache. It shares this renderer's
   * per-device tip textures and injected bitmap source so the bake consumes
   * byte-identical stamps as the live preview. Returns null when the tip
   * bitmap is not yet decoded. (Analytic strokes bypass this method: they
   * bind the pipeline cache's 1x1 white dummy tip directly — the fragment
   * never samples it.)
   */
  resolveTipBindGroup(device: GPUDevice, pipelineCache: PipelineCache, tipAssetId: string): GPUBindGroup | null {
    return this.resolveTipTexture(device, pipelineCache, tipAssetId)?.bindGroup ?? null;
  }

  /**
   * Tip bind group for a dab source: bitmap sources resolve the registered
   * tip texture (null while a decode is still in flight); analytic sources
   * (no `tipAssetId`) bind the shared 1x1 all-white dummy — a pure binding
   * formality, the fragment's analytic branch never samples the texture.
   */
  private resolveTipBindGroupForDab(
    device: GPUDevice,
    pipelineCache: PipelineCache,
    dab: DabParams,
  ): GPUBindGroup | null {
    if (!dab.tipAssetId) return pipelineCache.getDabAnalyticTipBindGroup();
    return this.resolveTipTexture(device, pipelineCache, dab.tipAssetId)?.bindGroup ?? null;
  }

  /** Instance live-cache signature: everything the stamp result depends on. */
  private dabParamSig(dab: DabParams): string {
    const c = dab.color;
    // An absent tipAssetId is the analytic marker; hardness / AA are the
    // analytic tip's only live channels (the bitmap path carries them as
    // inert constants). The wet band, the texture-carve lanes, the
    // noise-dissolve lanes and the color-dynamics lanes are post-pass /
    // shader input channels — they change pixel output without touching the
    // packed instance stream, so each must flip the signature or a toggled
    // stroke would reuse the stale live texture. Absent wet rides the stable
    // 'wet0' literal (the off baseline); present carries the band radius (a
    // different band modulates different pixels, so it must invalidate).
    // Absent texture rides the stable 'tex0' literal (the carve dials change
    // which pixels carve, so a present lane rides assetId/depth/scale);
    // absent noise rides the stable 'noise0' literal (the amount fraction
    // changes which pixels dissolve, so it must invalidate too); absent
    // color dynamics rides the stable 'cd0' literal (the amounts change
    // which tint each stamp lands, so they must invalidate too). The noise
    // salt and both origins are per-stroke constants — every stroke payload
    // is its own layer — so they need no signature lanes of their own.
    const wetLane = dab.wet ? `wet${dab.wet.bandPx}` : 'wet0';
    const noiseLane = dab.noise ? `noise:${dab.noise.amount}` : 'noise0';
    const cdLane = dab.colorDynamics ? `cd:${dab.colorDynamics.hue}:${dab.colorDynamics.sat}:${dab.colorDynamics.bri}` : 'cd0';
    return `${dab.tipAssetId ?? 'analytic'}|r${dab.tipRoundness}|h${dab.tipHardness ?? -1}|${dab.tipAntiAliased === false ? 'noaa' : 'aa'}|${wetLane}|${noiseLane}|${cdLane}|${dab.texture ? `tex:${dab.texture.assetId}:${dab.texture.depth}:${dab.texture.scale}` : 'tex0'}|${c[0]},${c[1]},${c[2]},${c[3]}|${dab.width}x${dab.height}|n${dab.instanceCount}`;
  }

  encodePrepass(encoder: GPUCommandEncoder, ctx: VectorRenderContext, args: VectorRenderArgs): void {
    if (args.params.renderer !== 'dab') {
      throw new Error(`DabBrushRenderer received non-dab params: ${args.params.renderer}`);
    }
    const dab = args.params.dab;
    this.pending = null;
    this.pendingTailStart = 0;
    if (dab.instanceCount <= 0) return;

    const bytes = dab.instanceCount * DAB_INSTANCE_FLOATS * 4;
    this.growRingIfNeeded(ctx.device, bytes);
    const ring = this.ensureRing(ctx.device);
    const slot = ring.writeSlot(dab.instances);
    this.pending = { instances: slot, instanceCount: dab.instanceCount, dab };
    void encoder;
  }

  /**
   * Live path: incrementally solidify the direction-final stamp prefix into
   * the persistent live texture (`loadOp: 'load'` — only the newly finalized
   * band `[committedInstanceCount .. safeCommit)` is stamped), copy the
   * accumulated result into the target, and leave the guarded dynamic tail
   * `[safeCommit .. instanceCount)` for the main `render` pass (whose target
   * the caller loads instead of clearing). Returns false when there is no
   * committed ink yet — the full stream then draws in `render` over a cleared
   * target (also the export path).
   */
  prepareTransient(
    encoder: GPUCommandEncoder,
    ctx: VectorRenderContext,
    args: VectorRenderArgs & { readonly targetTexture: GPUTexture },
  ): boolean {
    const pending = this.pending;
    if (args.isExport || !args.layerId || !args.targetExtent || !pending || pending.instanceCount === 0) {
      return false;
    }
    const dab = pending.dab;
    const sig = this.dabParamSig(dab);
    const [reqW, reqH] = args.targetExtent;
    const entry = this.acquireLiveEntry(args.layerId, ctx.device, reqW, reqH, ctx.targetFormat, sig);
    this.seenLiveIds.add(args.layerId);

    const tip = this.resolveTipBindGroupForDab(ctx.device, ctx.pipelineCache, dab);
    if (!tip) return false;

    // Probe escape hatch: emulate the pre-incremental path — clear + full
    // re-stamp, nothing left for the main pass, so the parity probe can compare
    // both schedulers' committed output byte-for-byte.
    if (fullRestampRequested()) {
      const fullPass = encoder.beginRenderPass({
        label: `Dab Live Stamp Full (${args.layerId})`,
        colorAttachments: [
          { view: entry.texture.createView(), clearValue: LIVE_CLEAR_COLOR, loadOp: 'clear', storeOp: 'store' },
        ],
      });
      fullPass.setPipeline(ctx.pipelineCache.getDabPipeline(entry.format, dab.colorDynamics !== undefined));
      fullPass.setViewport(0, 0, entry.width, entry.height, 0, 1);
      this.drawInstances(
        fullPass, ctx, dab, pending.instances, pending.instanceCount, tip,
        args.confinementCoverages?.[0],
      );
      fullPass.end();
      entry.committedInstanceCount = pending.instanceCount;
      encoder.copyTextureToTexture(
        { texture: entry.texture },
        { texture: args.targetTexture },
        [entry.width, entry.height, 1],
      );
      // `pending` stays alive for the main pass: `render` consumes it and its
      // tail-count guard skips the fully-stamped stream.
      this.pendingTailStart = pending.instanceCount;
      return true;
    }

    // Direction-final prefix: everything outside the tangent tail guard.
    const safeCommit = Math.max(0, pending.instanceCount - DAB_TAIL_GUARD_INSTANCES);
    if (safeCommit > entry.committedInstanceCount) {
      const firstInstance = entry.committedInstanceCount;
      const commitCount = safeCommit - firstInstance;
      const livePass = encoder.beginRenderPass({
        label: `Dab Live Solidify (${args.layerId})`,
        colorAttachments: [
          {
            view: entry.texture.createView(),
            clearValue: LIVE_CLEAR_COLOR,
            // First solidify of a fresh texture owns the clear; later bands
            // accumulate onto the already-stamped prefix.
            loadOp: firstInstance === 0 ? 'clear' : 'load',
            storeOp: 'store',
          },
        ],
      });
      livePass.setPipeline(ctx.pipelineCache.getDabPipeline(entry.format, dab.colorDynamics !== undefined));
      livePass.setViewport(0, 0, entry.width, entry.height, 0, 1);
      this.drawInstances(
        livePass, ctx, dab, pending.instances, commitCount, tip,
        args.confinementCoverages?.[0], firstInstance,
      );
      livePass.end();
      entry.committedInstanceCount = safeCommit;
    }
    if (entry.committedInstanceCount === 0) return false;

    encoder.copyTextureToTexture(
      { texture: entry.texture },
      { texture: args.targetTexture },
      [entry.width, entry.height, 1],
    );
    // The live copy is the frame's base; `render` draws only the dynamic tail.
    // `pending` MUST survive until `render` — it carries this frame's tail
    // instances, and the ring slot it references is only valid for this
    // frame's synchronous encodePrepass -> prepareTransient -> render window.
    // Nulling it here would starve the main pass and permanently hide the
    // guard band behind the committed prefix.
    this.pendingTailStart = entry.committedInstanceCount;
    return true;
  }

  render(pass: GPURenderPassEncoder, ctx: VectorRenderContext, args: VectorRenderArgs): void {
    const pending = this.pending;
    const tailStart = this.pendingTailStart;
    this.pending = null;
    this.pendingTailStart = 0;
    if (!pending || pending.instanceCount === 0) return;
    if (args.params.renderer !== 'dab') {
      throw new Error(`DabBrushRenderer received non-dab params: ${args.params.renderer}`);
    }
    const dab = pending.dab;
    const tip = this.resolveTipBindGroupForDab(ctx.device, ctx.pipelineCache, dab);
    if (!tip) return;
    // Live frame: the committed prefix is already in the target via the live
    // copy — draw only the guarded tail. Export / first frames: full stream.
    // A frame that stamped its WHOLE stream in prepareTransient (full-restamp
    // escape hatch, or a tail guard larger than the stream) leaves zero tail
    // instances — that must skip the draw entirely, not issue a zero-count one.
    const firstInstance = tailStart > 0 ? Math.min(tailStart, pending.instanceCount) : 0;
    const tailCount = pending.instanceCount - firstInstance;
    if (tailCount <= 0) return;
    pass.setPipeline(ctx.pipelineCache.getDabPipeline(ctx.targetFormat, dab.colorDynamics !== undefined));
    this.drawInstances(
      pass, ctx, dab, pending.instances, tailCount, tip,
      args.confinementCoverages?.[0], firstInstance,
    );
  }

  /**
   * STROKE-LEVEL POST CHAIN, in one fixed order after the whole stamp stream
   * has accumulated into the transient (every scheduler — export full
   * re-stamp, live incremental prefix+tail, full-restamp probe — completes
   * its accumulation BEFORE the spine calls this):
   *
   *   1. PREMULTIPLIED RESTORE (colour-dynamics strokes only),
   *   2. WET EDGES (shaders/dabWet.ts) — the rim weight is estimated on the
   *      uncarved alpha, a stroke-SHAPE property,
   *   3. TEXTURE CARVE (shaders/dabTexture.ts) — the weave rescales the
   *      finished stroke's alpha, a MATERIAL property applied last, the
   *      natural ink-into-paper order (pigment settles into the paper grain).
   *
   * Each stage is optional and skips to a byte-identical transient when its
   * lane is absent; a stroke with none encodes nothing. Every stage runs on
   * a stroke ROI through pooled filter scratches, then copies its sub-rect
   * back over the transient. The live texture is NEVER touched — the
   * modulation is recomputed from the unmodulated accumulation every frame,
   * so it cannot compound across frames.
   */
  encodePostPass(encoder: GPUCommandEncoder, ctx: VectorRenderContext, args: VectorPostPassArgs): void {
    if (args.params.renderer !== 'dab') {
      throw new Error(`DabBrushRenderer received non-dab params: ${args.params.renderer}`);
    }
    const dab = args.params.dab;
    if (!args.layerId || !ctx.acquireFilterTransient) return;
    const [reqW, reqH] = args.targetExtent;
    const acquire = ctx.acquireFilterTransient;

    // PREMULTIPLIED ACCUMULATOR RESTORE: colour-dynamics strokes accumulate
    // premultiplied (per-stamp tints need coverage-weighted RGB mixing), so
    // the finished transient is un-premultiplied back to the straight-alpha
    // contract BEFORE anything reads it (the wet chain and the carve below,
    // and the downstream drawLayer). Runs on the stroke ROI (ink bbox + a
    // small margin — un-premultiply only matters where alpha can be
    // non-zero), as two ROI-sized ping-pong scratches: the target's ROI
    // sub-rect is copied into the first, the face un-premultiply compute
    // runs ROI-local (its src/dst share the ROI-local coordinate frame, so
    // shaders/face.ts is untouched), and the result copies back over the
    // same sub-rect. Outside the ROI every texel is alpha 0, whose
    // premultiplied form already IS its straight form — nothing there can
    // drift. Single-colour strokes never enter this branch (straight
    // pipeline, byte-identical, zero post cost).
    if (dab.colorDynamics) {
      const roi = computeDabWetStrokeRoi(dab.instances, dab.instanceCount, args.density ?? 1, DAB_UNPREM_MARGIN, reqW, reqH);
      if (roi) {
        const copyIn = acquire(args.layerId, 'dab-unprem-in', { width: roi.width, height: roi.height });
        const copyOut = acquire(args.layerId, 'dab-unprem-out', { width: roi.width, height: roi.height });
        // ROI copy-in: the transient's premultiplied sub-rect lands at the
        // scratch origin, giving the compute pass an ROI-local coordinate
        // frame identical on both sides.
        encoder.copyTextureToTexture(
          { texture: args.targetTexture, origin: [roi.x, roi.y, 0] },
          { texture: copyIn.texture },
          [roi.width, roi.height, 1],
        );
        const bindGroup = ctx.device.createBindGroup({
          layout: ctx.pipelineCache.getFaceUnpremultiplyBindGroupLayout(args.workingFormat),
          label: `Dab Unpremultiply BindGroup (${args.layerId})`,
          entries: [
            { binding: 0, resource: copyIn.view },
            { binding: 1, resource: copyOut.view },
          ],
        });
        const unpremPass = encoder.beginComputePass({ label: `Dab Unpremultiply (${args.layerId})` });
        unpremPass.setPipeline(ctx.pipelineCache.getFaceUnpremultiplyPipeline(args.workingFormat));
        unpremPass.setBindGroup(0, bindGroup);
        unpremPass.dispatchWorkgroups(
          Math.ceil(roi.width / FACE_UNPREMULTIPLY_WORKGROUP),
          Math.ceil(roi.height / FACE_UNPREMULTIPLY_WORKGROUP),
          1,
        );
        unpremPass.end();
        encoder.copyTextureToTexture(
          { texture: copyOut.texture },
          { texture: args.targetTexture, origin: [roi.x, roi.y, 0] },
          [roi.width, roi.height, 1],
        );
      }
    }

    const wet = dab.wet;
    if (wet) {
      // The band is clamped ONCE and rides both the ROI expansion and the
      // encoder input, so the ROI always covers the blur support it will run.
      const bandPx = Math.min(DAB_WET_MAX_RADIUS, Math.max(1, wet.bandPx));
      const roi = computeDabWetStrokeRoi(dab.instances, dab.instanceCount, args.density ?? 1, bandPx, reqW, reqH);
      if (roi) {
        // Same scratch semantics as the spine's inline face un-premultiply:
        // three ROI-sized, tag-pooled filter transients released after
        // submit (the pool may hand back a POT-larger texture; the passes
        // clamp against the ROI).
        const blurH = acquire(args.layerId, 'dab-wet-h', { width: roi.width, height: roi.height });
        const blurV = acquire(args.layerId, 'dab-wet-v', { width: roi.width, height: roi.height });
        const out = acquire(args.layerId, 'dab-wet-out', { width: roi.width, height: roi.height });
        encodeDabWetPasses(encoder, ctx.device, ctx.pipelineCache, ctx.bufferRing, {
          format: args.workingFormat,
          sourceView: args.targetView,
          blurHView: blurH.view,
          blurVView: blurV.view,
          outView: out.view,
          outTexture: out.texture,
          targetTexture: args.targetTexture,
          roi,
          bandPx,
        });
      }
    }

    // STROKE-LEVEL TEXTURE CARVE (shaders/dabTexture.ts), the LAST stage: the
    // accumulated (and wet-modulated) alpha rescales by the CANVAS-anchored
    // weave once per stroke — overlapping stamps reinforce the same pattern
    // (no per-stamp phases to average away) and the saturated fill keeps its
    // texture. The ROI is the ink tight box (band 0): the carve has no blur
    // support, so it needs no margin band — every texel it could change
    // carries alpha strictly inside the stamp bboxes the ROI covers.
    const texture = dab.texture;
    if (!texture || texture.depth <= 0) return;
    const carveRoi = computeDabWetStrokeRoi(dab.instances, dab.instanceCount, args.density ?? 1, 0, reqW, reqH);
    if (!carveRoi) return;
    const carveOut = acquire(args.layerId, 'dab-carve-out', { width: carveRoi.width, height: carveRoi.height });
    const patternView = ctx.pipelineCache.getDabPatternView(texture.assetId) ?? ctx.pipelineCache.getDabPatternDummyView();
    encodeDabTextureCarve(encoder, ctx.device, ctx.pipelineCache, ctx.bufferRing, {
      format: args.workingFormat,
      sourceView: args.targetView,
      patternView,
      outView: carveOut.view,
      outTexture: carveOut.texture,
      targetTexture: args.targetTexture,
      roi: carveRoi,
      depth: texture.depth,
      scale: texture.scale,
      // The transient is canvas-sized with box origin (0,0) on the live
      // path, so the payload origin rides through verbatim.
      origin: texture.origin,
    });
  }

  private drawInstances(
    pass: GPURenderPassEncoder,
    ctx: VectorRenderContext,
    dab: DabParams,
    instances: BufferSlot,
    instanceCount: number,
    tipBindGroup: GPUBindGroup,
    confinementCoverage?: GPUTextureView,
    /** Instance index to start from (incremental tail draws skip the committed prefix). */
    firstInstance = 0,
  ): void {
    const { device, pipelineCache, bufferRing } = ctx;
    uniformData[0] = dab.color[0];
    uniformData[1] = dab.color[1];
    uniformData[2] = dab.color[2];
    uniformData[3] = dab.color[3];
    uniformData[4] = dab.width;
    uniformData[5] = dab.height;
    uniformData[6] = dab.tipRoundness;
    // Analytic tip lanes (see DabUniforms in the shader module): an absent
    // tipAssetId is the analytic marker; hardness defaults to fully soft and
    // AA defaults to on when the source omits them. Bitmap strokes write the
    // inert constants (flag 0) — the fragment ignores the other two lanes.
    uniformData[7] = dab.tipAssetId ? 0 : 1;
    uniformData[8] = dab.tipHardness ?? 0;
    uniformData[9] = dab.tipAntiAliased === false ? 0 : 1;
    // Noise-dissolve lanes (offsets 40/44 — the former wet-era pads): enabled
    // flag + amount fraction, the stroke-level salt (offset 48) and the canvas
    // origin (offset 56 — vec2) the fragment hashes the canvas pixel against.
    // Offset 52 is the struct's alignment pad and stays zero. The shader gate
    // wraps only the dissolve multiply, so off strokes stay byte-identical to
    // the plain pipeline.
    uniformData[10] = dab.noise ? 1 : 0;
    uniformData[11] = dab.noise?.amount ?? 0;
    uniformData[12] = dab.noise?.salt ?? 0;
    uniformData[14] = dab.noise?.origin[0] ?? 0;
    uniformData[15] = dab.noise?.origin[1] ?? 0;
    // Texture-carve lanes retired from this uniform block with the fragment
    // carve — the Canvas-Texture dials ride the stroke-level carve pass's own
    // uniform in encodePostPass (shaders/dabTexture.ts).
    // Color-dynamics lanes (uniform offset 64 — vec4): enabled flag + the
    // hue / saturation / brightness jitter amounts. Identical fill to the
    // offscreen bake's uniform block so the per-stamp re-tint cannot drift
    // between paths.
    uniformData[16] = dab.colorDynamics ? 1 : 0;
    uniformData[17] = dab.colorDynamics?.hue ?? 0;
    uniformData[18] = dab.colorDynamics?.sat ?? 0;
    uniformData[19] = dab.colorDynamics?.bri ?? 0;

    const slot = bufferRing.writeSlot(uniformData);
    const bindGroup = device.createBindGroup({
      layout: pipelineCache.getDabRenderBindGroupLayout(),
      label: 'Dab Render BindGroup',
      entries: [
        {
          binding: 0,
          resource: { buffer: bufferRing.getBuffer(), offset: 0, size: DAB_UNIFORM_BUFFER_SIZE },
        },
      ],
    });

    pass.setVertexBuffer(0, instances.buffer, instances.offset, instances.size);
    pass.setBindGroup(0, bindGroup, [slot.offset]);
    pass.setBindGroup(1, tipBindGroup);
    // Group 2 — frozen selection coverage. Absent/undefined coverage binds the
    // stroke pipeline's shared 1x1 all-white dummy: the fs_dab multiply is a
    // no-op for unconstrained strokes (same dummy, never a second mechanism).
    // The former group 3 (the fragment-stage pattern tile) retired with the
    // fragment carve — the weave binds inside the stroke-level carve pass.
    pass.setBindGroup(2, pipelineCache.getStrokeConfinementBindGroup(confinementCoverage));
    pass.draw(6, instanceCount, 0, firstInstance);
  }
}

/** Engine built-in singleton — the texture-brush slot. */
export const dabBrushRenderer = new DabBrushRenderer();
