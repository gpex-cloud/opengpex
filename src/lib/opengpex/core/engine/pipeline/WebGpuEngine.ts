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
 * WebGpuEngine.ts — The single public entry point of the v2 render engine.
 * Implements the declarative `IEngine` contract.
 *
 * @module core/engine/pipeline/WebGpuEngine
 */

import type { Capabilities } from '@opengpex/editor/core/engine/gpu/device/Capabilities';
import { UNKNOWN_CAPABILITIES } from '@opengpex/editor/core/engine/gpu/device/Capabilities';
import type { GpuInfo } from '@opengpex/editor/core/engine/gpu/GpuInfo';
import { GpuDevice, getSharedGpuDevice, type SurfaceConfig } from '@opengpex/editor/core/engine/gpu/device/GpuDevice';
import type { Scene } from '@opengpex/editor/core/engine/pipeline/scene/Scene';
import { TexturePool } from '@opengpex/editor/core/engine/gpu/resources/TexturePool';
import { TransientCache } from '@opengpex/editor/core/engine/gpu/resources/TransientCache';
import { strokeRenderer } from '@opengpex/editor/core/engine/pipeline/graph/build/vectorRenderers/StrokeRenderer';
import { ResidentRegistry, type RegistryCapabilities } from '@opengpex/editor/core/engine/gpu/registry';
import { derivePoolBudget } from '@opengpex/editor/core/engine/gpu/resources/poolBudget';
import { WorkingSet } from '@opengpex/editor/core/engine/gpu/resources/WorkingSet';
import { BufferRing } from '@opengpex/editor/core/engine/gpu/resources/BufferRing';
import { PipelineCache } from '@opengpex/editor/core/engine/gpu/resources/PipelineCache';
import { SceneCompiler } from '@opengpex/editor/core/engine/pipeline/graph/SceneCompiler';
import { RenderGraph, compositeDims, type ExportViewport, type CompositeResult } from '@opengpex/editor/core/engine/pipeline/graph/RenderGraph';
import { GainPresenter } from '@opengpex/editor/core/engine/pipeline/runtime/gainPresenter';
import { engineContentCache } from '@opengpex/editor/core/engine/gpu/resources/EngineContentCache';
import { releaseExportGlyphAtlas } from '@opengpex/editor/core/engine/pipeline/graph/build/vectorRenderers/TextRenderer';
import { readbackToPixels } from '@opengpex/editor/core/engine/gpu/readback';
import type { IEngine, ExportOptions, ExportResult, RenderHints, HostedOffscreenSource } from '@opengpex/editor/core/engine/pipeline/IEngine';
import { PERF_MON } from '@opengpex/editor/core/helpers/config';
import { RenderPerfMonitor } from './runtime/RenderPerfMonitor';
import { CompositeChannelCache } from './runtime/CompositeChannelCache';

export type { IEngine, ExportOptions, ExportResult, UploadSource, LutUpload } from '@opengpex/editor/core/engine/pipeline/IEngine';

/**
 * Idle-shrink threshold for the render-entry sweep: when the previous render
 * is more than this far in the past, stale pooled free textures are evicted
 * before the frame proceeds.
 */
const IDLE_RENDER_SHRINK_MS = 30_000;

export class WebGpuEngine implements IEngine {
  private readonly gpu = getSharedGpuDevice();

  private texturePool: TexturePool | null = null;
  private residentTransients: TransientCache | null = null;
  private pipelineCache: PipelineCache | null = null;
  private bufferRing: BufferRing | null = null;
  private initPromise: Promise<Capabilities> | null = null;
  private lastScene: Scene | null = null;
  private lastRenderAt = 0;
  private firstPaintWaiters: Array<() => void> = [];
  #visibilityListenerAttached = false;

  private readonly perf = new RenderPerfMonitor();
  /**
   * The resident registry (three families over one shared resolution table +
   * one shared epoch ledger — see gpu/registry). Hosted offscreen sources and
   * the hosted-map singleton invariants live INSIDE the registry's volatile
   * family; the engine delegates minting/resolution to it, so the singleton
   * discipline (minting and resolution hit the same map no matter how many
   * facade instances exist) is preserved structurally.
   */
  private readonly registry = new ResidentRegistry({
    isReady: () => this.gpu.isReady(),
    getDevice: () => this.gpu.getDevice(),
    releaseScratchTexture: (texture) => this.texturePool?.release(texture),
  });
  private readonly channelCache = new CompositeChannelCache(this.registry, this.perf);
  /** Engine-side host of live GPU clone-stroke gestures (volatile gpu-texture
   * preview variant). Recreated with the device — its textures die with it. */
  readonly gainPresenter = new GainPresenter({
    getDevice: () => this.gpu.getDevice(),
    isHdrActive: () => this.gpu.isHdrPresentation(),
    replayFrame: () => {
      if (this.lastScene) this.renderOnscreen(this.lastScene);
    },
  });

  private readonly workingSet = new WorkingSet({
    compositeTargetBytes: () => this.channelCache.getCompositeTargetBytes(),
    roiTargetBytes: () => this.channelCache.getRoiTargetBytes(),
    belowCacheBytes: () => this.channelCache.getBelowCacheBytes(),
    residentTransientBytes: () => this.residentTransients?.totalBytes() ?? 0,
    poolBytes: () => this.texturePool?.getStats().totalBytes ?? 0,
  });

  readonly #onVisibilityChange = (): void => {
    if (typeof document === 'undefined' || !document.hidden) return;
    this.channelCache.releaseBelowCache();
    this.texturePool?.evictUnused(0);
    this.residentTransients?.reclaimIdle(0);
  };

  /** Cheap synchronous probe used by the shell to decide v2-vs-v1 routing. */
  static isSupported(): boolean {
    return GpuDevice.isSupported();
  }

  async init(canvas: HTMLCanvasElement, surface?: SurfaceConfig): Promise<Capabilities> {
    if (this.gpu.isReady() && this.pipelineCache && this.texturePool && this.bufferRing) {
      this.attachCanvas(canvas, surface);
      return this.gpu.getCapabilities()!;
    }
    if (this.initPromise) {
      const caps = await this.initPromise;
      this.attachCanvas(canvas, surface);
      return caps;
    }

    this.initPromise = (async () => {
      try {
        const caps = await this.gpu.init(canvas, surface);
        const device = this.gpu.getDevice()!;

        if (!this.texturePool || this.texturePool.device !== device) {
          this.texturePool?.destroy();
          this.texturePool = this.#makeTexturePool(device, caps);
          this.residentTransients?.clear();
          this.residentTransients = new TransientCache(device);
        }
        if (!this.pipelineCache || this.pipelineCache.device !== device) {
          this.pipelineCache?.destroy();
          this.pipelineCache = new PipelineCache(device);
          this.#warmUpCommonPipelines();
        }
        if (!this.bufferRing || this.bufferRing.device !== device) {
          this.bufferRing?.destroy();
          this.bufferRing = new BufferRing(device);
        }

        if (!this.#visibilityListenerAttached && typeof document !== 'undefined') {
          document.addEventListener('visibilitychange', this.#onVisibilityChange);
          this.#visibilityListenerAttached = true;
        }

        this.gpu.setLostHandler(() => {
          this.initPromise = null;
          const scene = this.lastScene;
          const currentCanvas = this.gpu.getCanvas() ?? canvas;
          void this.gpu.init(currentCanvas, surface).then(() => {
            const reloadedDevice = this.gpu.getDevice();
            if (reloadedDevice) {
              this.#adoptDevice(reloadedDevice, this.gpu.getCapabilities());
            }
            if (scene) this.renderOnscreen(scene);
          });
        });

        return caps;
      } catch (err) {
        this.initPromise = null;
        throw err;
      }
    })();

    return await this.initPromise;
  }

  attachCanvas(canvas: HTMLCanvasElement, surface?: SurfaceConfig): boolean {
    return this.gpu.attachCanvas(canvas, surface);
  }

  onFirstPaint(cb: () => void): () => void {
    this.firstPaintWaiters.push(cb);
    return () => {
      this.firstPaintWaiters = this.firstPaintWaiters.filter((w) => w !== cb);
    };
  }

  // ────────────────────────────────────────────────────────────
  // The three render exits (one composite core, three terminal sinks):
  //   renderOnscreen  → swapchain present
  //   renderForExport → readback + pixel encode
  //   renderOffscreen → retained GPU texture (no readback)
  // ────────────────────────────────────────────────────────────

  /**
   * The shared composite core behind every render exit. Owns the frame's
   * buffer-ring reset + `SceneCompiler.compile` and binds the RenderGraph
   * dependency block (assets map, working format, LUT resolvers, epoch
   * reader) exactly once:
   *   • `renderForExport` / `renderOffscreen` run the returned
   *     `runComposite` directly — the two direct-composite exits cannot
   *     drift from each other;
   *   • `renderOnscreen` feeds the SAME compiled scene into the
   *     signature-memoized channel cache (which invokes
   *     `RenderGraph.composite` internally with the same dependency block),
   *     so the preview's composite stays cache-keyed while sharing this
   *     compile step.
   * Returns null when the engine has no usable device/pools.
   */
  #compositeScene(
    scene: Scene,
    opts: { hints?: RenderHints; exportViewport?: ExportViewport } = {},
  ): {
    device: GPUDevice;
    caps: Capabilities;
    workingFormat: GPUTextureFormat;
    compiled: ReturnType<typeof SceneCompiler.compile>;
    /** Run the raw (non-memoized) RenderGraph composite for this scene. */
    runComposite(): CompositeResult;
  } | null {
    if (!this.gpu.isReady() || !this.pipelineCache || !this.bufferRing || !this.texturePool) {
      return null;
    }
    const device = this.gpu.getDevice();
    const caps = this.gpu.getCapabilities();
    if (!device || !caps) return null;
    const workingFormat: GPUTextureFormat = caps.workingFormat ?? 'rgba16float';
    this.bufferRing.reset();
    const compiled = SceneCompiler.compile(scene);
    const pipelineCache = this.pipelineCache;
    const bufferRing = this.bufferRing;
    const texturePool = this.texturePool;
    return {
      device,
      caps,
      workingFormat,
      compiled,
      runComposite: () =>
        RenderGraph.composite(
          compiled,
          {
            device,
            pipelineCache,
            bufferRing,
            texturePool,
            assets: this.registry.getAssetsMap(),
            workingFormat,
            resolveLutView: (lutId) => this.registry.getLutView(lutId),
            resolveLut3dView: (lutId) => this.registry.getLut3dView(lutId),
            getAssetEpoch: (assetId) => this.registry.getAssetEpoch(assetId),
            ...(opts.exportViewport ? { exportViewport: opts.exportViewport } : {}),
          },
          // Optional side-channel hints — never in any cache key or signature.
          opts.hints,
        ),
    };
  }

  renderOnscreen(scene: Scene, hints?: RenderHints): void {
    this.lastScene = scene;
    if (!this.gpu.isReady() || !this.pipelineCache || !this.bufferRing || !this.texturePool) {
      return;
    }

    const context = this.gpu.getContext();
    const device = this.gpu.getDevice();
    const caps = this.gpu.getCapabilities();
    if (!context || !device || !caps) return;

    if (
      this.pipelineCache.device !== device ||
      this.texturePool.device !== device ||
      this.bufferRing.device !== device
    ) {
      this.#adoptDevice(device, caps);
    }

    const canvas = context.canvas as HTMLCanvasElement;
    if (!canvas || canvas.width === 0 || canvas.height === 0) return;
    if (typeof canvas.isConnected === 'boolean' && !canvas.isConnected) return;

    const nowMs = performance.now();
    if (this.lastRenderAt !== 0 && nowMs - this.lastRenderAt > IDLE_RENDER_SHRINK_MS) {
      this.texturePool.evictUnused(10_000);
    }
    this.lastRenderAt = nowMs;

    let currentTexture: GPUTexture;
    try {
      currentTexture = context.getCurrentTexture();
    } catch {
      return;
    }
    const currentView = currentTexture.createView();

    const compileT0 = PERF_MON ? performance.now() : 0;
    const prepared = this.#compositeScene(scene);
    const compileMs = PERF_MON ? performance.now() - compileT0 : 0;
    if (!prepared) return; // device/pool vanished mid-tick — nothing to draw

    const frame = this.channelCache.renderFrame({
      device: prepared.device,
      caps: prepared.caps,
      scene,
      compiled: prepared.compiled,
      workingFormat: prepared.workingFormat,
      pipelineCache: this.pipelineCache,
      bufferRing: this.bufferRing,
      texturePool: this.texturePool,
      residentTransients: this.residentTransients,
      // Volatile side channels ride OUT of the scene, per-frame: omitted
      // hints (replay after device loss, tests) are exactly a "no live
      // gesture" frame — staleness-safe by the protocol's own design.
      hints,
    });

    if (frame.activeTexture) {
      const presEncT0 = PERF_MON ? performance.now() : 0;
      const presTimer = this.perf.armPresent(device);

      RenderGraph.present(frame.activeTexture, {
        device,
        pipelineCache: this.pipelineCache,
        bufferRing: this.bufferRing,
        currentView,
        targetFormat: this.gpu.getSwapchainFormat(),
        hdr: this.gpu.isHdrPresentation(),
        scene,
        densityScale: frame.activeDensityScale,
        texPlacement: frame.activePlacement,
        gainMap: this.gainPresenter.resolve(scene.display.gainMapAssetId),
        // Present-time mask-coverage-tint overlay resolves its textures here
        // (narrow per-key resolver — present never enumerates the registry).
        getAsset: (assetId) => this.registry.getAsset(assetId),
        gpuTimer: presTimer,
      });

      const presEncMs = this.perf.recordPresent(device, presEncT0, presTimer);
      this.perf.flushFrame({
        compileMs,
        sigMs: frame.sigMs,
        sigMiss: frame.sigMiss,
        recomposite: frame.recomposited,
        recompositeRoi: frame.recompositedRoi,
        compEncMs: frame.compEncMs,
        presEncMs,
        docW: frame.docW,
        docH: frame.docH,
        layers: scene.layers.length,
        mode: frame.mode,
        roiTargetW: frame.roiTargetW,
        roiTargetH: frame.roiTargetH,
        roiDensity: frame.roiDensity,
        workingSet: this.workingSet,
      });
    }

    if (this.firstPaintWaiters.length > 0) {
      const waiters = this.firstPaintWaiters;
      this.firstPaintWaiters = [];
      for (const cb of waiters) {
        try {
          cb();
        } catch (err) {
          console.warn('[WebGpuEngine] onFirstPaint callback threw', err);
        }
      }
    }
  }

  async renderForExport(scene: Scene, opts: ExportOptions): Promise<ExportResult> {
    const { frameWidth: docW, frameHeight: docH } = compositeDims(scene);

    const srcX = opts.region?.x ?? 0;
    const srcY = opts.region?.y ?? 0;
    const srcW = opts.region?.w ?? docW;
    const srcH = opts.region?.h ?? docH;

    const scale = opts.scale ?? 1;
    const targetW = opts.targetWidth ?? Math.max(1, Math.round(srcW * scale));
    const targetH = opts.targetHeight ?? Math.max(1, Math.round(srcH * scale));

    const exportViewport: ExportViewport = {
      targetWidth: targetW,
      targetHeight: targetH,
      sourceRect: [srcX, srcY, srcW, srcH],
    };

    const prepared = this.#compositeScene(scene, { exportViewport });
    if (!prepared) {
      throw new Error('[WebGpuEngine] renderForExport() called before init() or without a device.');
    }

    const { result: composite, scratch } = prepared.runComposite();

    let pixels: Uint8ClampedArray | Uint16Array | Float32Array;
    try {
      pixels = await readbackToPixels(prepared.device, composite.texture, {
        width: targetW,
        height: targetH,
        workingFormat: prepared.workingFormat as 'rgba16float' | 'rgba32float',
        bitDepth: opts.bitDepth,
      });
    } finally {
      this.texturePool?.release(composite.texture);
      for (const tex of scratch) this.texturePool?.release(tex);
      releaseExportGlyphAtlas(Math.max(targetW / Math.max(1, srcW), targetH / Math.max(1, srcH)));
    }

    return { width: targetW, height: targetH, bitDepth: opts.bitDepth, pixels };
  }

  // ── The registry hand-out (the only registry access path on the contract) ──

  /**
   * The NARROW registry capability view (see {@link RegistryCapabilities}).
   * Every registry-domain operation — asset upload/release, LUT upload, the
   * volatile preview/adopt/bump family, hosted offscreen sources — crosses
   * through this one accessor; the engine contract carries NO per-key
   * forwarding methods for them (the ≈14-key set collapsed here, 2026-12-18).
   * The narrow shape exposes the three families' legal operations and nothing
   * else — no concrete registry, no raw resolution map.
   */
  getRegistry(): RegistryCapabilities {
    return this.registry.getRegistry();
  }

  // ── Retained offscreen render (the composite's non-readback twin) ──

  renderOffscreen(scene: Scene): HostedOffscreenSource | null {
    // The same composite the export path runs; the result texture is HOSTED
    // in the registry's volatile family under an opaque id instead of
    // released — minting and resolution share that family singleton, so the
    // pair can never split across instances.
    const prepared = this.#compositeScene(scene);
    if (!prepared) return null;
    const { result, scratch } = prepared.runComposite();
    for (const tex of scratch) this.texturePool?.release(tex);
    const sourceId = this.registry.offscreenResidents.hostTexture({
      texture: result.texture,
      width: result.width,
      height: result.height,
      format: prepared.workingFormat,
    });
    return {
      sourceId,
      width: result.width,
      height: result.height,
      format: prepared.workingFormat,
    };
  }

  /**
   * The FOURTH render terminal (see IEngine): composite the scene through the
   * shared core, then run the swapchain's own `RenderGraph.present` into the
   * CALLER-OWNED canvas context — the identical encode/gamut/variant contract
   * as the main surface, zero readback. The caller configured the context via
   * `GpuDevice.configureAuxCanvas` (same device + same surface-mode pair this
   * method reads through `getSwapchainFormat` / `isHdrPresentation`); a
   * misconfigured context fails at `getCurrentTexture` and the frame is
   * dropped (the caller's canvas keeps its previous content — the same
   * degradation the swapchain path takes).
   */
  renderSideScreen(scene: Scene, context: GPUCanvasContext, hints?: RenderHints): void {
    if (!this.gpu.isReady() || !this.pipelineCache || !this.bufferRing || !this.texturePool) {
      return;
    }
    const device = this.gpu.getDevice();
    if (!device) return;
    if (
      this.pipelineCache.device !== device ||
      this.texturePool.device !== device ||
      this.bufferRing.device !== device
    ) {
      this.#adoptDevice(device, this.gpu.getCapabilities()!);
    }

    let currentView: GPUTextureView;
    try {
      currentView = context.getCurrentTexture().createView();
    } catch {
      return; // unconfigured / detached canvas — drop this frame silently
    }

    const prepared = this.#compositeScene(scene, { hints });
    if (!prepared) return;
    const { result: composite, scratch } = prepared.runComposite();
    try {
      RenderGraph.present(composite, {
        device,
        pipelineCache: this.pipelineCache,
        bufferRing: this.bufferRing,
        currentView,
        targetFormat: this.gpu.getSwapchainFormat(),
        hdr: this.gpu.isHdrPresentation(),
        scene,
        // The aux window presents the SDR base verbatim — the main canvas
        // keeps the gain-map ramp (the preview window renders during an
        // interactive drag, where the ramp is not the story).
        getAsset: (assetId) => this.registry.getAsset(assetId),
      });
    } finally {
      this.texturePool.release(composite.texture);
      for (const tex of scratch) this.texturePool.release(tex);
    }
  }

  /** Return one pooled scratch texture the caller holds (see IEngine). This
   * is POOL domain, not registry domain — pool textures never enter the
   * resolution table. */
  releaseScratchTexture(texture: GPUTexture): void {
    this.texturePool?.release(texture);
  }

  destroy(): void {
    if (this.#visibilityListenerAttached && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.#onVisibilityChange);
      this.#visibilityListenerAttached = false;
    }
    this.#releaseCaches();
    this.residentTransients?.clear();
    this.residentTransients = null;
    this.lastScene = null;
    this.initPromise = null;

    this.texturePool?.destroy();
    this.pipelineCache?.destroy();
    this.bufferRing?.destroy();

    this.texturePool = null;
    this.pipelineCache = null;
    this.bufferRing = null;

    this.gpu.destroy();
  }

  getCapabilities(): Capabilities | null {
    return this.gpu.getCapabilities();
  }

  getGpuInfo(): GpuInfo {
    const caps = this.gpu.getCapabilities();
    const ready = this.isReady() && caps !== null;
    const source = ready ? caps! : UNKNOWN_CAPABILITIES;

    const stats = this.texturePool?.getStats();
    const ws = this.workingSet.snapshot();

    return {
      ready,
      adapterInfo: { ...source.adapterInfo },
      limits: {
        maxTextureDimension2D: source.limits.maxTextureDimension2D,
        maxBufferSize: source.limits.maxBufferSize,
      },
      workingFormat: source.workingFormat,
      needsTiling: source.needsTiling,
      memory: {
        inUseBytes: stats?.inUseBytes ?? 0,
        freeBytes: stats?.freeBytes ?? 0,
        peakBytes: stats?.peakBytes ?? 0,
        compositeTargetBytes: ws.compositeTargetBytes,
        roiTargetBytes: ws.roiTargetBytes,
        belowCacheBytes: ws.belowCacheBytes,
        residentTransientBytes: ws.residentTransientBytes,
        workingSetBytes: ws.totalBytes,
      },
    };
  }

  getTexturePool(): TexturePool | null {
    return this.texturePool;
  }

  isReady(): boolean {
    return this.gpu.isReady();
  }

  #makeTexturePool(device: GPUDevice, caps: Capabilities | null): TexturePool {
    return new TexturePool(device, { maxFreeBytes: derivePoolBudget(caps ?? UNKNOWN_CAPABILITIES) });
  }

  #releaseCaches(): void {
    // The registry sweep runs the volatile family FIRST: adopted entries
    // release through the standard path, firing their per-adopt observers —
    // which is how the clone dispatcher's live sessions (owned by the pixel
    // facade) tear down without this engine importing any clone module. The
    // sweep also releases hosted offscreen sources back to the pool
    // (still-hosted textures are pool allocations — device loss reclaims
    // them regardless) and stamps the epoch version so every composite
    // signature memo drops.
    this.registry.clear();
    this.gainPresenter.release();
    this.channelCache.clear();
    this.perf.destroy();
    engineContentCache.clear();
    strokeRenderer.clearLiveCache();
  }

  #adoptDevice(device: GPUDevice, caps: Capabilities | null): void {
    this.#releaseCaches();
    this.texturePool?.destroy();
    this.texturePool = this.#makeTexturePool(device, caps);
    this.residentTransients?.clear();
    this.residentTransients = new TransientCache(device);
    this.pipelineCache?.destroy();
    this.pipelineCache = new PipelineCache(device);
    this.#warmUpCommonPipelines();
    this.bufferRing?.destroy();
    this.bufferRing = new BufferRing(device);
  }

  /**
   * Pre-compile frequently shared GPU pipelines in a microtask after device
   * creation so the first interactive gesture does not pay shader compilation.
   */
  #warmUpCommonPipelines(): void {
    const cache = this.pipelineCache;
    if (!cache) return;
    const format: GPUTextureFormat = this.gpu.getCapabilities()?.workingFormat ?? 'rgba16float';
    queueMicrotask(() => {
      if (this.pipelineCache !== cache || !this.gpu.isReady()) return;
      // Warm-up is best-effort: a device that cannot create pipelines (test
      // doubles, feature-limited adapters) must not let the compile error
      // escape as an unhandled async exception — the first real stroke still
      // compiles the pipelines synchronously on its own path.
      try {
        cache.getStrokeExtrudePipeline();
        cache.getStrokePipeline(format);
      } catch {
        /* ignore — compilation happens on demand at first use */
      }
    });
  }
}

declare global {
  var __opengpex_v2_webgpu_engine__: IEngine | undefined;
}

let _gpuEngine: IEngine | null = null;

export function getGpuEngine(): IEngine {
  if (typeof globalThis !== 'undefined') {
    if (!globalThis.__opengpex_v2_webgpu_engine__) {
      globalThis.__opengpex_v2_webgpu_engine__ = new WebGpuEngine();
    }
    return globalThis.__opengpex_v2_webgpu_engine__;
  }
  if (!_gpuEngine) {
    _gpuEngine = new WebGpuEngine();
  }
  return _gpuEngine;
}

export const getEngine = getGpuEngine;

export { imageBitmapCache } from '@opengpex/editor/core/engine/sources/ImageBitmapCache';
