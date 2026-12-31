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
 * CompositeDispatcher — orchestrates internal composite requests from the main
 * thread onto the SINGLE WebGPU RenderGraph.
 *
 * ═══ v2 STATUS: GPU Readback (Worker compositor retired) ═══
 *
 * The previous path (`CompositeDispatcher → WorkerBridge → CompositorHandler →
 * Canvas2dBackend`) is gone: vips/Canvas2D compositing is retired
 * and there is no separate Worker compositor. Internal composites now share the
 * EXACT same GPU pipeline as on-screen preview and unified export — only the
 * final sink differs (readback buffer vs. swapchain).
 *
 * WHAT "INTERNAL COMPOSITE" MEANS HERE (distinct from document export):
 *   This is a *layer-subset → composite bitmap* operation, NOT a full-document
 *   export. It composites ONLY the layers passed in, cropped to their world-space
 *   ROI (usually the layers' bounding union), and returns a **bitmap asset**
 *   (`CompositedImage`) that downstream commands (merge / peel / fragment / clip)
 *   consume via `AssetService.storeBundle()`. No file container, no ICC injection —
 *   that belongs to the export command layer.
 *
 * ONE-PIPELINE EQUIVALENCE (why the subset composite == preview pixels):
 *   We assemble a SYNTHETIC frame whose canvas IS the ROI box, and RIGIDLY SHIFT
 *   the subset layers so the ROI's top-left lands on the canvas origin. A rigid
 *   translation of `cx/cy` changes only WHERE a layer lands, never its pixels.
   *   The synthetic frame reuses the SAME `layer.assetId`s, the SAME
   *   `HighDepthCache`, and the SAME working format the preview warmed, so
   *   `SceneAssembler.syncAssets` dedups by residency and
   *   `engine.renderForExport`
   *   runs the identical compile + `RenderGraph.composite` path as the
   *   onscreen render.
   *   Hence composite pixels ≡ preview pixels for the same layers.
 *
 * Architecture: facade → CompositeDispatcher → getGpuEngine().renderForExport() (readback)
 */

import { getGpuEngine } from '@opengpex/editor/core/engine/pipeline/WebGpuEngine';

import { SceneAssembler } from '@opengpex/editor/core/engine/pipeline/scene/SceneAssembler';
import { highDepthCache } from '@opengpex/editor/core/engine/sources/HighDepthCache';
import { imageBitmapCache } from '@opengpex/editor/core/engine/sources/ImageBitmapCache';
import type { HighDepthSource, HighDepthFetcher } from '@opengpex/editor/core/engine/sources/HighDepthCache';
import { unpremultiplyEncodeGamut, unpremultiplyEncodeLinearF16, blendStraightSrgb8IntoPremulLinear } from '@opengpex/editor/core/engine/utils/readback-utils';
import { resampleBilinear } from '@opengpex/editor/core/color/resampleHighDepth';
import { WORKING_GAMUT } from '@opengpex/editor/core/color/gamut';
import { getSharedGpuDevice } from '@opengpex/editor/core/engine/gpu/device/GpuDevice';
import { canvasToBlob } from '../utils/pixel-utils';
import { tellDisplayProxyGamut, tellIsHighDepth, hasHighDepthTruth } from '@opengpex/editor/core/color/policy';
import type {
  CompositeRequest,
  CompositedImage,
  PaintingCompositeRequest,
  PaintingCompositeResult,
  SampledPixels,
} from '../types';
import { geometry } from '@opengpex/editor/core/geometry';
import type { FileService } from '@opengpex/editor/core/files';
import type {
  Layer,
  Frame,
  Rect,
  ColorIdentity,
  GamutId,
  WorldShape,
  AssetService,
  LayerPoseOverride,
} from '@opengpex/editor/core/types';
import { asWorldShape } from '@opengpex/editor/core/types';


/**
 * The gamut of the GPU working buffer the readback comes out of.
 *
 * HARD INVARIANT, not a default (see `core/color/gamut.ts::WORKING_GAMUT`):
 * `GpuDevice.configureSurface` configures the swapchain as `display-p3`
 * unconditionally and `resolveSourceGamutId` treats display-p3 as the passthrough
 * id, so every composite readback — whatever the document's gamut — is Linear
 * Display-P3. The terminal encodes below convert FROM here. Reading it from a
 * shared constant (rather than deriving it from the frame) is what makes the
 * sRGB-document case correct: it needs a real P3→sRGB matrix, and the old code's
 * implicit "readback is already in the frame's space" assumption is exactly what
 * shipped P3 numbers under an sRGB tag.
 */

/**
 * The 8-bit display-proxy canvas fold — `tellDisplayProxyGamut` in the
 * dependency-free colour policy layer (`core/color/policy.ts`), shared with
 * the Worker resample handler and the sampler (same 8-bit OffscreenCanvas
 * display-proxy constraint): only exact 'srgb' stays 'srgb'; every wider
 * gamut maps to 'display-p3', the closest canvas-representable superset —
 * unlike the egest mapping `tellCanvas2dGamut`, which clamps to 'srgb'
 * because the egest wide-gamut containers bypass canvas tagging entirely.
 * The full contract (the DNG proxy-cast lesson, the transfer/render SYNC
 * warning) lives on the function itself; both bake call sites below go
 * through it.
 */

// ─── CompositeDispatcher ───

export class CompositeDispatcher {
  /**
   * Monotonic token for the filter preview window's latest-wins guard: each
   * `renderSidePreview` call captures the incremented value BEFORE its
   * async build, and renders only if it is still the newest request — a
   * pointermove burst never lets a slow older frame overpaint a newer one.
   */
  private sidePreviewCounter = 0;

  /**
   * `files` is the whole `FileService`; `warmHighDepth` reads `files.recover`
   * as the cold-recovery fetcher for `HighDepthCache.ensure`. Injected at
   * construction by `createPixelFacade`. `undefined` (a test double that omits
   * it) degrades to the pre-existing zero-recovery behaviour, not a throw.
   */
  constructor(
    private assets: AssetService,
    private files?: FileService,
  ) {}

  /**
   * Best-effort pre-warm: for every non-group layer whose asset claims a
   * `dataFormat`, block until `HighDepthCache` actually holds it (or the
   * recovery attempt failed/found nothing). Without this, the `getHighDepthSource`
   * callback below is a synchronous `.get()` with no chance to fetch, so a cold
   * cache miss would otherwise silently bake the 8-bit fallback into an
   * irreversible merge/peel/fragment product.
   */
  private async warmHighDepth(layers: Layer[]): Promise<void> {
    if (!this.files) return; // never wired (e.g. a test double) — unchanged legacy behaviour
    const recover: HighDepthFetcher = (id) => this.files!.recover(id);
    await Promise.all(
      layers
        .filter((l) => l.type !== 'group' && this.assets.getPooled(l.assetId)?.dataFormat)
        .map((l) => highDepthCache.ensure(l.assetId, recover)),
    );
  }

  /**
   * The READBACK terminal of the subset pipeline: renders an ALREADY-BUILT
   * subset scene ({@link buildScene}) and reads the pixels back, plus the
   * arbitrated document identity. The production twins ({@link capture},
   * {@link composite}, {@link compositePainting}) each run
   * {@link buildScene} → this terminal; the retained-texture twin
   * ({@link renderOffscreen}) SKIPS this stage by design — that is its
   * entire point.
   *
   * `engine.renderForExport({ bitDepth: 32 })` → premultiplied LINEAR RGBA
   * readback, then arbitrate the document's OWN baseline gamut/bit-depth (via
   * `frame.assetId` → `StoredAsset`), never inflated by a participating layer.
   */
  /**
   * Stage 2 of the subset pipeline — drive the engine's renderForExport
   * terminal: render the built scene and read the RAW product back (f32
   * premultiplied linear + dimensions). The document-identity arbitration
   * lives in {@link readback}.
   */
  private async renderForExport(
    scene: ReturnType<typeof SceneAssembler.buildScene>['scene'],
    /**
     * Snapshot texels per world pixel. Omitted = `1`, i.e. 1:1
     * document pixels. Below 1 the readback is DOWNSAMPLED by the same composite
     * pass that draws the viewport, so a texel is a filtered display texel, not a
     * document pixel — the caller must record the factor and scale its indexing.
     */
    scale = 1,
  ): Promise<{ pixels: Float32Array; width: number; height: number }> {
    const exported = await getGpuEngine().renderForExport(scene, {
      bitDepth: 32,
      ...(scale !== 1 ? { scale } : {}),
    });
    return { pixels: exported.pixels as Float32Array, width: exported.width, height: exported.height };
  }

  /**
   * Stage 3 of the subset pipeline — read the raw rendered product back into
   * caller-usable shape: the pixels themselves (already premultiplied LINEAR
   * RGBA, ALWAYS f32 — a superset) plus the arbitrated document identity
   * (via `frame.assetId` → `StoredAsset`), never inflated by a participating
   * layer.
   */
  private async readback(
    raw: { pixels: Float32Array; width: number; height: number },
    frame: Frame,
  ): Promise<{
    fpixels: Float32Array;
    width: number;
    height: number;
    docGamut: GamutId;
    docBitDepth: ColorIdentity['bitDepth'];
  }> {
    const docAsset = frame.assetId ? this.assets.getPooled(frame.assetId) : undefined;
    return {
      fpixels: raw.pixels,
      width: raw.width,
      height: raw.height,
      docGamut: docAsset?.gamut ?? 'srgb',
      docBitDepth: docAsset?.bitDepth ?? 8,
    };
  }

  /**
   * The synthetic subset scene builder — stage 1 of the subset pipeline,
   * shared verbatim with the readback ({@link readback}) and retained-texture
   * ({@link renderOffscreen}) terminals so they can never drift:
   *
   * 1. A synthetic ROI-sized frame with the subset layers rigidly shifted
   *    onto the document pixel lattice (see the ONE-PIPELINE EQUIVALENCE
   *    note on the class).
   * 2. `SceneAssembler.buildScene` + `syncAssets` on the SAME engine the
   *    preview uses (resident textures reuse).
   *
   * Also owns the high-depth warm-up: the assembly's `getHighDepthSource` is
   * a synchronous `.get`, so the cache must be warm BEFORE it runs.
   */
  private async buildScene(
    layers: Layer[],
    roi: WorldShape,
    frame: Frame,
    poseOverrides?: Record<string, LayerPoseOverride>,
  ): Promise<{ scene: ReturnType<typeof SceneAssembler.buildScene>['scene']; roiRect: Rect }> {
    await this.warmHighDepth(layers);

    // The ROI must sit ON the document pixel lattice (see
    // snapWorldRectToLatticeExpanded): a bitmap baked off-lattice displays
    // half-a-texel shifted on odd-dimension canvases.
    const roiRect = geometry.snapping.snapWorldRectToLatticeExpanded(roi.rect, frame.canvas);
    // roiRect.w/h are INTEGERS by the Expanded contract (edges floored/ceiled
    // onto the document lattice) — the synthetic frame consumes them directly.

    // ── Synthetic subset frame (ROI box as canvas, layers shifted to origin) ──
    // Rigid shift: worldPoint (X,Y) → canvas (X - roiRect.x, Y - roiRect.y).
    // getLayerLocalMatrix adds `+canvas.w/2` (= roiRect.w/2); subtracting it
    // here makes the two terms cancel exactly (synth canvas dims and this
    // shift read the SAME roiRect.w/h).
    const Dx = -roiRect.x - roiRect.w / 2;
    const Dy = -roiRect.y - roiRect.h / 2;

    const byId: Record<string, Layer> = {};
    const order: string[] = [];
    for (const layer of layers) {
      // Groups carry no pixels; SceneAssembler skips them anyway.
      if (layer.type === 'group') continue;
      const shifted: Layer = {
        ...layer,
        cx: layer.cx + Dx,
        cy: layer.cy + Dy,
        // The caller hand-picked this subset — force it composited regardless of
        // the layer's own visibility / hidden-group membership.
        visible: true,
        groupId: undefined,
      };
      byId[shifted.id] = shifted;
      order.push(shifted.id);
    }

    // The synthetic frame carries NO colour fields. Per-asset colour
    // truth lives on `StoredAsset` (`SceneAssembler` resolves each layer's source
    // gamut from `assets.getPooled(layer.assetId).gamut`), and the working buffer is
    // always Linear Display-P3 — so there is nothing left for a frame-level
    // `colorSpace`/`bitDepth` to say. The bake target gamut applies at the terminal
    // ENCODE (in the caller), not during assembly.
    const synthFrame = {
      id: '__composite_subset__',
      name: 'composite-subset',
      canvas: { w: roiRect.w, h: roiRect.h },
      dpi: frame.dpi ?? 72, // inherit the real source frame's DPI
      camera: { x: 0, y: 0, k: 1 },
      layers: { byId, order },
      activeLayerId: null,
    } as unknown as Frame;

    // ── Assemble + upload on the SAME engine the preview uses ──
    const engine = getGpuEngine();
    const { scene, uploads, lutUploads } = SceneAssembler.buildScene({
      frame: synthFrame,
      camera: synthFrame.camera,
      viewportDim: { w: roiRect.w, h: roiRect.h },
      // Fixed 1:1 — document-space bake, not a screen-DPR-scaled preview.
      dpr: 1,
      assets: this.assets,
      getHighDepthSource: (assetId: string) => highDepthCache.get(assetId),
      getBitmapSource: (src: string) => imageBitmapCache.getOrFetch(src),
      ...(poseOverrides ? { getLayerPoseOverride: (layerId: string) => poseOverrides[layerId] } : {}),
    });
    SceneAssembler.syncAssets(uploads, engine, lutUploads);

    return { scene, roiRect };
  }

  /**
   * Composite a layer subset into a RETAINED GPU texture HOSTED INSIDE THE
   * ENGINE under an opaque string id — the readback pipeline's
   * non-readback twin. Shares the {@link buildScene} front half with the
   * (synthetic ROI frame + assemble + resident-asset sync, so the retained
   * pixels ≡ preview pixels for the same subset), but the terminal keeps the
   * composite texture ON the GPU and the ENGINE hosts it: the caller receives
   * only `{ sourceId, region }` — never a `GPUTexture`. Returns null when
   * the engine has no device (the caller's degraded path, matching `capture`'s
   * GPU-only contract).
   *
   * Hosted-lifetime contract: minting and resolution both hit the engine
   * singleton's own map (see `IEngine.renderOffscreen`), so the pair can never
   * split across instances. A hosted id ends either ADOPTED (ownership transfers
   * to the consumer — today the GPU clone-stroke session's frozen source
   * window attach) or released via `PixelFacade.render.releaseOffscreen`
   * (idempotent no-op once adopted). Consumer: the GPU clone-stroke session
   * (the FROZEN-SOURCE contract makes one full render per gesture exactly
   * equivalent to — and cheaper than — per-ROI lazy captures).
   */
  async compositeOffscreen(
    frame: Frame,
    opts: { layers: Layer[]; roi?: WorldShape },
  ): Promise<{ sourceId: string; region: Rect } | null> {
    if (!getSharedGpuDevice().getDevice()) return null;
    const engine = getGpuEngine();
    const roi: WorldShape = opts.roi
      ?? asWorldShape({ x: -frame.canvas.w / 2, y: -frame.canvas.h / 2, w: frame.canvas.w, h: frame.canvas.h });
    const { scene, roiRect } = await this.buildScene(opts.layers, roi, frame);
    const hosted = engine.renderOffscreen(scene);
    if (!hosted) return null;
    // Canvas-space coverage: the world ROI shifted back onto the canvas grid
    // (canvas (0,0) = world (-w/2, -h/2)). The synthetic canvas is integral,
    // so the rounding only normalizes float literals.
    const region: Rect = {
      x: Math.round(roiRect.x + frame.canvas.w / 2),
      y: Math.round(roiRect.y + frame.canvas.h / 2),
      w: hosted.width,
      h: hosted.height,
    };
    return { sourceId: hosted.sourceId, region };
  }

  /**
   * Release a STILL-HOSTED offscreen source by the id minted above (idempotent
   * no-op once adopted — ownership had transferred to the consumer, whose own
   * teardown owns the texture from that point). The dispatcher owns this lane
   * as the MINTER of the ids: `renderOffscreen` and this release are the pair,
   * so the facade never needs engine access for the hosted-source lifecycle.
   */
  releaseOffscreen(sourceId: string): void {
    getGpuEngine().getRegistry().offscreen.release(sourceId);
  }

  /**
   * The side preview window's per-tick render: composite the layer subset over
   * the locked crop window through the SAME synthetic-scene pipeline `capture` /
   * `compositeOffscreen` use (so the window's pixels are the canvas release
   * render at 1:1, only cropped), then present it GPU-DIRECT onto the
   * caller's aux canvas — the `RenderGraph.present` swapchain terminal, with
   * zero readback (a `mapAsync`/`getImageData` stall per tick would be slower
   * than painting the main canvas).
   *
   * SURFACE CONTRACT: the aux canvas's WebGPU context is configured through
   * `GpuDevice.configureAuxCanvas` — the ENGINE's own device and the engine's
   * current surface-mode pair (format / color space / HDR variant are a
   * matched pair with the view pipeline). Never a second GPUDevice: textures
   * and pipelines cannot cross a device boundary, and a second residency
   * would double both init cost and VRAM.
   *
   * LATEST-WINS: a drag emits one call per pointermove; each call captures a
   * monotonic token before its async build and only the newest renders, so a
   * slow older frame can never overpaint a newer one.
   *
   * Returns the rendered texel dims (the snapped ROI), or null when the GPU
   * is unavailable or a newer request superseded this one (the caller keeps
   * the previous frame on its canvas in both cases).
   */
  async renderSidePreview(
    frame: Frame,
    opts: { layers: Layer[]; roi: WorldShape; canvas: HTMLCanvasElement | OffscreenCanvas },
  ): Promise<{ width: number; height: number } | null> {
    const gpu = getSharedGpuDevice();
    if (!gpu.getDevice()) return null;
    const context = opts.canvas.getContext('webgpu');
    if (!context) return null;
    if (!gpu.configureAuxCanvas(opts.canvas)) return null;

    const token = ++this.sidePreviewCounter;
    const { scene, roiRect } = await this.buildScene(opts.layers, opts.roi, frame);
    if (token !== this.sidePreviewCounter) return null;

    // Opt into target-cropped transient rendering for the side preview window
    // (see RenderHints.sidePreviewMode).
    getGpuEngine().renderSideScreen(scene, context, { sidePreviewMode: 'filter-preview' });
    return {
      width: Math.round(roiRect.w),
      height: Math.round(roiRect.h),
    };
  }

  /**
   * Composite a layer subset on the GPU and read it back as a bitmap asset.
   *
   * Runs {@link buildScene} → {@link readback} like {@link capture}; owns the BAKE
   * terminal: dual-track encode (8-bit display blob + optional high-depth naked
   * pixels) wrapped as a persistable `CompositedImage`. Bake semantics/product
   * are unchanged by the extraction.
   */
  async composite(request: CompositeRequest): Promise<CompositedImage> {
    const { scene, roiRect } = await this.buildScene(request.layers, request.roi, request.frame, request.poseOverrides);
    const raw = await this.renderForExport(scene);
    const { fpixels, width, height, docGamut, docBitDepth } = await this.readback(raw, request.frame);

    // High-depth truth arbitration: does the document's OWN identity carry a
    // high-depth track (depth > 8 or a naked-pixel container)? The same
    // question the identity axes answer — pinned by `hasHighDepthTruth`.
    const docAsset = request.frame.assetId ? this.assets.getPooled(request.frame.assetId) : undefined;
    const hasHighDepth = hasHighDepthTruth(docAsset);
    // `colorSpaceToGamut` never yields 'rec2020' today (no ingest path produces
    // it), so every reachable `docGamut` already has a matrix-backed entry in
    // the conversion registry.
    // 8-bit display track: clamp to what an OffscreenCanvas can actually tag.
    const canvasColorSpace = tellDisplayProxyGamut(docGamut);

    // ── Terminal un-premultiply encode (single encode point) ──
    // 8-bit display bitmap: clamped canvas-representable gamut (Display track).
    const encoded = unpremultiplyEncodeGamut(fpixels, width, height, {
      sourceGamut: WORKING_GAMUT,
      targetGamut: canvasColorSpace,
      bitDepth: 8,
    }) as Uint8ClampedArray;

    // 16-bit high-depth naked pixels (High-Depth track): the document's own
    // UNCLAMPED physical gamut, zero truncation — only when the document's
    // own baseline identity is high-depth.
    let highDepthSource: HighDepthSource | undefined;
    if (hasHighDepth) {
      const nativeHalf = unpremultiplyEncodeLinearF16(fpixels, width, height, {
        sourceGamut: WORKING_GAMUT,
        targetGamut: docGamut,
      });
      if (request.outputSize) {
        const outW = Math.max(1, Math.round(request.outputSize.w));
        const outH = Math.max(1, Math.round(request.outputSize.h));
        highDepthSource = {
          data: resampleBilinear(nativeHalf, width, height, outW, outH),
          width: outW,
          height: outH,
          dataFormat: 'rgba16float',
        };
      } else {
        highDepthSource = {
          data: nativeHalf,
          width,
          height,
          dataFormat: 'rgba16float',
        };
      }
    }

    // Land the straight target-gamut pixels on a canvas tagged with the SAME gamut
    // (no implicit browser conversion) for the asset bitmap.
    const composed = new OffscreenCanvas(width, height);
    const cctx = composed.getContext('2d', { colorSpace: canvasColorSpace })!;
    const imgData = cctx.createImageData(width, height, { colorSpace: canvasColorSpace });
    imgData.data.set(encoded);
    cctx.putImageData(imgData, 0, 0);

    // Optional scale (post-encode canvas scale — `export()` is native-size only).
    let outCanvas = composed;
    let outW = width;
    let outH = height;
    if (request.outputSize) {
      outW = Math.max(1, Math.round(request.outputSize.w));
      outH = Math.max(1, Math.round(request.outputSize.h));
      outCanvas = new OffscreenCanvas(outW, outH);
      const octx = outCanvas.getContext('2d', { colorSpace: canvasColorSpace })!;
      octx.drawImage(composed, 0, 0, width, height, 0, 0, outW, outH);
    }

    // ── Wrap as a plain-data CompositedImage ──
    const displayBlob = await canvasToBlob(outCanvas);

    const colorIdentity: ColorIdentity = {
      gamut: docGamut,
      trc: hasHighDepth ? 'linear' : 'srgb-trc',
      bitDepth: docBitDepth,
      dataFormat: hasHighDepth ? 'rgba16float' : undefined,
    };

    return {
      displayBlob,
      width: outW,
      height: outH,
      colorIdentity,
      highDepthData: highDepthSource?.data,
      bounds: { x: roiRect.x, y: roiRect.y, w: outW, h: outH } as Rect,
    };
  }

  /**
   * Lightweight PURE-MEMORY pixel capture — the sampler/mosaic
   * hot path. Runs {@link buildScene} like {@link composite} but SKIPS
   * `canvasToBlob`/`blobToImageData` AND the terminal encode entirely: it returns
   * the raw premultiplied-linear working-gamut readback. No persistence, no ICC,
   * no bake semantics.
   *
   * THE TERMINAL ENCODE IS THE CALLER'S, VIA `sampleGpuRawData()`. Encoding
   * both tracks here over the whole ROI measured 1.3s of main-thread `Math.pow`
   * on a 4096×4096 snapshot — 85% of the capture — to serve an eyedropper that
   * reads a 5×5 window (25 texels) per mouse move. See
   * `engine/utils/sample-utils.ts`.
   *
   * @param frame The document frame (supplies `assetId` for gamut arbitration).
   * @param opts.layers Pre-filtered layer list to composite in draw order.
   * @param opts.roi    World-space coverage region. Defaults to the full artboard.
   * @param opts.scale  Snapshot texels per world pixel (default 1 = document
   *                    pixels). Pass `min(1, camera.k)` to snapshot at DISPLAY
   *                    resolution: coverage then equals the viewport at any zoom
   *                    for a viewport-sized cost, at the price of sampling
   *                    filtered display texels. Recorded on the result as
   *                    `scale` — index with it.
   */
  async capture(
    frame: Frame,
    opts: { layers: Layer[]; roi?: WorldShape; scale?: number },
  ): Promise<SampledPixels> {
    const layers = opts.layers;

    const roi: WorldShape = opts?.roi
      ?? asWorldShape({ x: -frame.canvas.w / 2, y: -frame.canvas.h / 2, w: frame.canvas.w, h: frame.canvas.h });

    const scale = opts?.scale && opts.scale > 0 ? Math.min(1, opts.scale) : 1;

    const { scene, roiRect } = await this.buildScene(layers, roi, frame);
    const raw = await this.renderForExport(scene, scale);
    const { fpixels, width, height, docGamut } = await this.readback(raw, frame);

    return {
      linearPixels: fpixels,
      width,
      height,
      // WORLD-space coverage: the build-stage roiRect, verbatim (already
      // lattice-snapped and integral). `width`/`height` are TEXELS
      // (`≈ covered × scale`), so the two only coincide at scale 1 — index
      // through `sampleGpuRawData`, never by subtraction alone.
      bounds: { x: roiRect.x, y: roiRect.y, w: roiRect.w, h: roiRect.h } as Rect,
      scale,
      gamut: docGamut,
    };
  }

  /**
   * Internal composite fully in the PREMULTIPLIED LINEAR domain, exiting
   * UN-premultiplied dual-track ({ bitmap, highDepthSource }) — the same
   * commit shape the offscreen dab bake returns. The 16-bit master passes
   * the DOCUMENT depth gate only (`tellIsHighDepth` on the document's declared
   * bit depth); documents at 8-bit or below get the 8-bit bitmap alone.
   * Returns null when WebGPU is unavailable — the caller is expected to fall
   * back to the Worker 2D compositor silently.
   */
  async compositePainting(request: PaintingCompositeRequest): Promise<PaintingCompositeResult | null> {
    if (!getSharedGpuDevice().getDevice()) return null;
    const { scene, roiRect } = await this.buildScene(request.layers, request.roi, request.frame);
    const raw = await this.renderForExport(scene);
    const { fpixels, width, height, docGamut, docBitDepth } = await this.readback(raw, request.frame);

    const allowHighDepth = tellIsHighDepth(docBitDepth);
    const canvasColorSpace = tellDisplayProxyGamut(docGamut);

    // Stroke overlay blend — INSIDE the premultiplied linear domain, BEFORE
    // the terminal encode. The stroke arrives as the session exit's 8-bit
    // sRGB-TRC raster; `blendStraightSrgb8IntoPremulLinear` inverts exactly
    // that encode, so the composite (and both output tracks) stay in one
    // linear premultiplied domain with the single encode point at the exit.
    if (request.stroke) {
      const { bitmap, offset } = request.stroke;
      const sCanvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const sCtx = sCanvas.getContext('2d', { colorSpace: canvasColorSpace, willReadFrequently: true });
      if (!sCtx) throw new Error('compositePainting: stroke decode 2d context unavailable');
      // Same-gamut draw + read: values come back as stored (no implicit
      // browser conversion), matching the raster the session exit encoded.
      sCtx.drawImage(bitmap, 0, 0);
      const strokePx = sCtx.getImageData(0, 0, bitmap.width, bitmap.height, { colorSpace: canvasColorSpace }).data;
      // Canvas texels → ROI-local texels: the ROI sits on the document pixel
      // lattice, so the integer subtraction is exact.
      blendStraightSrgb8IntoPremulLinear(
        fpixels,
        width,
        height,
        strokePx,
        bitmap.width,
        bitmap.height,
        offset.x - (roiRect.x + request.frame.canvas.w / 2),
        offset.y - (roiRect.y + request.frame.canvas.h / 2),
        { canvasGamut: canvasColorSpace },
      );
    }

    // 8-bit display track — the shared single encode point (un-premultiply
    // BEFORE the TRC encode), landing on a canvas tagged with the same gamut.
    const encoded = unpremultiplyEncodeGamut(fpixels, width, height, {
      sourceGamut: WORKING_GAMUT,
      targetGamut: canvasColorSpace,
      bitDepth: 8,
    }) as Uint8ClampedArray;
    const composed = new OffscreenCanvas(width, height);
    const cctx = composed.getContext('2d', { colorSpace: canvasColorSpace });
    if (!cctx) throw new Error('compositePainting: OffscreenCanvas 2d context unavailable');
    const imgData = cctx.createImageData(width, height, { colorSpace: canvasColorSpace });
    imgData.data.set(encoded);
    cctx.putImageData(imgData, 0, 0);
    const bitmap = composed.transferToImageBitmap();

    let highDepthSource: HighDepthSource | undefined;
    if (allowHighDepth) {
      // The master STAYS in the working gamut — no document-gamut hop. The
      // registration identity (painting.ts HIGH_DEPTH_WORKING_IDENTITY) and
      // the new-layer session master are both working-gamut linear, so a
      // docGamut encode here was registered under the WRONG identity and
      // re-converted on every subsequent overwrite stroke: each commit
      // shifted the ENTIRE layer's color once more (accumulating drift).
      // The 8-bit display track above keeps its own doc-proxy encode —
      // that contract is separate and correct.
      highDepthSource = {
        data: unpremultiplyEncodeLinearF16(fpixels, width, height),
        width,
        height,
        dataFormat: 'rgba16float',
      };
    }

    return {
      bitmap,
      ...(highDepthSource ? { highDepthSource } : {}),
      width,
      height,
      bounds: roiRect,
    };
  }
}
