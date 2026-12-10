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
 * RenderController — the framework-free owner of the editor's render
 * presentation loop (engine debt ⑨).
 *
 * WHY THIS EXISTS: `CanvasStage` (a React component) used to flatten FOUR
 * engine responsibilities inline — dirty-flag management, cache
 * subscriptions, the HDR presentation dim orchestration, and swapchain
 * buffer sizing — so the render loop's correctness contract lived inside a
 * component whose re-render cycle could recreate closures around it. This
 * class owns that orchestration framework-free; the React stage only binds
 * the canvas element and forwards intents (mark dirty, request HDR, frame
 * input), keeping the loop's state in one place with one lifecycle
 * (`dispose`).
 *
 * OWNERSHIP MAP:
 *   - Dirty state       — `markDirty()` is the ONLY external write; the tick
 *                         clears it after a rendered frame.
 *   - Cache subscribe   — the three render-source caches (8-bit bitmap /
 *                         high-depth channel / gain map) notify → dirty, so a
 *                         late decode upgrades the very next frame.
 *   - HDR presentation  — `setHdrRequested` sequences the OFF transition: the
 *                         gain first eases back to the SDR base on the
 *                         still-HDR surface (the dim mirrors the reveal),
 *                         THEN the surface reconfigures — switching the
 *                         surface first would clip the highlights in one
 *                         frame. A frame change or a re-enable mid-dim
 *                         applies immediately. The class owns the SURFACE
 *                         end-to-end: it remembers the canvas handed to
 *                         `attachCanvas`/`initCanvas` and reconfigures the
 *                         swapchain directly at the settled moment — no
 *                         round-trip through React state (an earlier design
 *                         bounced the settled mode through a stage callback
 *                         + re-render only to land back in this same engine;
 *                         removed 2026-11-15).
 *   - Buffer sizing     — `syncCanvasBuffer` keeps the CSS size and the
 *                         physical (dpr-scaled) swapchain size in lockstep and
 *                         reports a resize (a resize clears the canvas — the
 *                         tick must repaint).
 *   - The tick          — `renderTick` is the per-frame body: assemble
 *                         (memoized compose-once/view-many) → flush uploads →
 *                         view fold → gain-map warm → engine render.
 *
 * The class deliberately does NOT own: the canvas element (React ref),
 * document/session state (injected per tick), or the ticker itself
 * (`useFastSync` stays the scheduler; the controller is its callback body).
 *
 * @module core/engine/RenderController
 */

import type { Frame, CameraState, Dimensions, GeometryService, AssetService, BitmapMaskOverrideMap, FilterMaskOverrideMap, VolatileState } from '@opengpex/editor/core/types';
import {
  straightenTickOf,
  fragmentTickOf,
  filterTickOf,
  vectorPreviewOf,
  maskTintTickOf,
  isMaskTintTargetActive,
} from '@opengpex/editor/core/state/volatile';
import { CHANNEL_MASK_RGB } from '@opengpex/editor/core/engine';
import type { SceneChannelMask } from '@opengpex/editor/core/engine/pipeline/scene/Scene';
import { PERF_MON } from '@opengpex/editor/core/helpers/config';
import {
  imageBitmapCache,
  getGpuEngine,
  highDepthCache,
  gainMapCache,
  SceneAssembler,
  SceneContentCache,
} from '@opengpex/editor/core/engine';
import { WORKING_GAMUT } from '@opengpex/editor/core/color/gamut';
import { renderTickInputsChanged } from './renderTickInputs';
import type { FileService } from '@opengpex/editor/core/files';

/** The fast-sync volatile the ticker hands to each tick (buffered drafts,
 * gesture transients, interaction flags). Structural — avoids importing the
 * volatile store into the engine. */
export interface RenderTickVolatile {
  readonly activeState: { readonly interacting: boolean };
  readonly buffered: {
    readonly layers: Record<
      string,
      { bmask?: BitmapMaskOverrideMap; fmask?: FilterMaskOverrideMap; useIncreComp?: boolean } | undefined
    >;
  };
  readonly transient: Record<string, unknown>;
}

/** Per-tick session inputs — everything the engine must not reach into on
 * its own, forwarded by the stage from React-owned state. */
export interface RenderTickInput {
  readonly canvas: HTMLCanvasElement;
  readonly frame: Frame;
  readonly camera: CameraState;
  readonly viewportDim: Dimensions;
  readonly dpr: number;
  /** RAW channel-visibility mask (a number, or absent → RGB). The controller
   * owns the normalization: the mask vocabulary is an engine constant
   * (`DISPLAY_CHANNEL_SIGNAL_KEY`), so the derivation lives here, not in the
   * stage. */
  readonly channelMask?: unknown;
  readonly adaptiveDensity: boolean;
  readonly volatile: RenderTickVolatile;
  readonly geometry: GeometryService;
  readonly assets: AssetService;
  readonly files: Pick<FileService, 'recover' | 'decodeGainMap'>;
}

interface PerfWindow {
  n: number;
  assembleSum: number;
  assembleMax: number;
  renderSum: number;
  renderMax: number;
  gapSum: number;
  gapMax: number;
  over83: number;
  lastFlush: number;
}

export class RenderController {
  private readonly gpuEngine = getGpuEngine();
  /** The canvas this controller drives (remembered from `attachCanvas` /
   * `initCanvas`) — the surface reconfiguration in `setHdrRequested` needs it
   * without asking the stage for it back. */
  private canvas: HTMLCanvasElement | null = null;
  /** The SETTLED presentation mode currently configured on the surface. */
  private hdrPresentation = false;
  /** A mode flip waiting to be APPLIED. The physical reconfigure must run
   * INSIDE a tick body (configure → draw → present in one rAF): configuring
   * between rAF frames exposes the cleared canvas to the compositor for a
   * full frame — the 2026-11-15 checkerboard flash on HDR-off. */
  private surfaceReconfigurePending = false;

  // ── Dirty state (the tick clears it; intent methods set it) ──
  private needsRender = true;

  // ── HDR presentation sequencing ──
  private hdrRequested = false;
  private lastHdrFrameId: string | undefined = undefined;
  private disposed = false;

  // ── Cache subscriptions (bound in `bindCaches`, torn down in `dispose`) ──
  private unsubscribers: Array<() => void> = [];

  // ── CPU compose-once/view-many memo (camera-independent content half) ──
  private readonly contentCache = new SceneContentCache();
  private lastFrame: Frame | null = null;
  private lastCam: CameraState | null = null;
  // Per-tick INPUT snapshots: any change between ticks dirties the frame by
  // itself — inputs never need out-of-band markDirty signaling (2026-11-15:
  // channelMask used to knock via a stage effect; adaptiveDensity had NO
  // notification at all and could render stale until some other dirty).
  private lastChannelMask: number | null = null;
  private lastAdaptiveDensity: boolean | null = null;
  /** Per-tick snapshot of the live pose-override stamp (see the volatile
   * family's pose-override protocol): a transient-only gesture changes
   * neither the frame nor the camera reference, so the stamp diff is what
   * makes the preview repaint per pointermove. */
  private lastPoseStamp = '';
  /** Opaque last-rendered token for the vector preview: the field only ever
   * holds the payload REFERENCE of the last rendered tick, and reference
   * identity IS the change signal (the writer replaces the object on every
   * move; the payload carries live pixel data, so value fingerprints are
   * impractical). Typed `unknown` on purpose — the bridge treats it as an
   * identity token; the payload's shape belongs to the vector station and
   * the scene-assembly seam. */
  private lastVectorPreview: unknown;
  /** Per-tick snapshot of the filter-chain preview layer id (the volatile
   * station's drag flag). A grade-panel gesture changes neither the frame nor
   * the camera reference, so this diff is what makes the reduced-resolution
   * preview frames render mid-drag — and, on release, what forces the exact
   * 1:1 frame when the ONLY change is the flag clearing (without it the
   * canvas would stay parked on the last low-resolution preview frame). */
  private lastFilterPreviewLayerId: string | undefined = undefined;
  /** Per-tick snapshots of the mask-tint gate state (the volatile station's
   * pinned record and transient preview target, both held BY REFERENCE).
   * A pin toggle or a transient preview flip changes no frame/camera
   * reference, so this reference diff is what makes the tint overlay appear
   * or disappear on its own frame — and, critically, what lets the RELEASE
   * (clear) frame render even when nothing else changed. The station's
   * writers replace the stored objects on every write, so identity IS the
   * change signal. */
  private lastMaskTintPinned: unknown;
  private lastMaskTintTransientTarget: unknown;

  // ── [PERF_MON] rolling-window diagnostics (assemble vs render split) ──
  private lastTickTs = 0;
  private renderCount = 0;
  private readonly perfWindow: PerfWindow = {
    n: 0, assembleSum: 0, assembleMax: 0, renderSum: 0, renderMax: 0,
    gapSum: 0, gapMax: 0, over83: 0, lastFlush: 0,
  };

  constructor() {
    this.bindCaches();
  }

  /** Late-decode redraw triggers: any render-source cache landing marks the
   * next frame dirty (bitmap decode / high-depth upgrade / gain-map bright). */
  private bindCaches(): void {
    this.unsubscribers.push(
      imageBitmapCache.subscribe(() => { this.needsRender = true; }),
      // Ingest axis: a late high-depth decode (cold reload) upgrades the base
      // layer from its 8-bit display fallback to the rgba16float raw texture.
      highDepthCache.subscribe(() => { this.needsRender = true; }),
      // Gain-map axis: when the map lands the next frame flips bright.
      gainMapCache.subscribe(() => { this.needsRender = true; }),
    );
  }

  /** External intent: something outside the tick's inputs changed the
   * picture (tool overlay, surface reconfigure). Per-tick input changes
   * (frame / camera / channelMask / adaptiveDensity) do NOT go through here —
   * `renderTick` diffs them itself. Idempotent. */
  markDirty(): void {
    this.needsRender = true;
  }

  /** Per-document HDR presentation switch (render filter). `frameId`
   * identifies the frame the request belongs to — a CHANGE of frame applies
   * immediately instead of dimming (see the sequencing note on the class). */
  setHdrRequested(requested: boolean, frameId: string | undefined): void {
    // A new request always supersedes an in-flight dim settle.
    if (this.dimCancel) this.dimCancel();
    this.hdrRequested = requested;
    const sameFrame = this.lastHdrFrameId === frameId;
    this.lastHdrFrameId = frameId;
    if (requested || !sameFrame || !this.gpuEngine.isReady()) {
      this.gpuEngine.gainPresenter.cancelDim();
      this.applySurfaceMode(requested);
      return;
    }
    let live = true;
    void this.gpuEngine.gainPresenter.beginDim().then(() => {
      if (live && !this.disposed) this.applySurfaceMode(false);
    });
    // Late-cancellation handle: a re-enable before the dim settles must not
    // flip the presentation back afterwards.
    this.dimCancel = () => { live = false; };
  }

  /** Reconfigure the remembered canvas' surface to the settled mode (format +
   * toneMapping) and mark dirty — a surface reconfigure clears the canvas, so
   * the tick must repaint. No-op when the engine/boot or canvas is absent. */
  private applySurfaceMode(hdr: boolean): void {
    this.hdrPresentation = hdr;
    // Never reconfigure HERE (dim settle / frame change land between rAF
    // frames) — schedule it for the next tick body instead.
    this.surfaceReconfigurePending = true;
    this.needsRender = true;
  }

  private dimCancel: (() => void) | null = null;

  /** Bind (or re-bind after a remount) the canvas to the engine surface,
   * configured at the controller's settled presentation mode. Called from the
   * stage's layout effect so a remount lands before the next ticker frame.
   * The canvas is REMEMBERED — `setHdrRequested` reconfigures this surface
   * directly at the settled moment without going back through the stage. */
  attachCanvas(canvas: HTMLCanvasElement): boolean {
    this.canvas = canvas;
    if (!this.gpuEngine.isReady()) return false;
    this.gpuEngine.attachCanvas(canvas, { hdr: this.hdrPresentation });
    // The configure above already landed the settled mode.
    this.surfaceReconfigurePending = false;
    this.needsRender = true;
    return true;
  }

  /** Boot the engine onto the canvas (idempotency owned by GpuEngine.init;
   * a ready engine just re-binds the surface). Resolves with the engine caps
   * (consumed by PERF_MON logging in the stage). */
  async initCanvas(canvas: HTMLCanvasElement): Promise<unknown> {
    this.canvas = canvas;
    const caps = await this.gpuEngine.init(canvas, { hdr: this.hdrPresentation });
    // Cold boot configured the settled mode — nothing pending anymore.
    this.surfaceReconfigurePending = false;
    this.needsRender = true;
    return caps;
  }

  /**
   * Keep the CSS display size and the physical (dpr-scaled) swapchain buffer
   * in lockstep. Returns whether the BUFFER was resized — a resize clears the
   * canvas, so the caller must treat the frame as dirty.
   */
  syncCanvasBuffer(canvas: HTMLCanvasElement, viewportDim: Dimensions, dpr: number): boolean {
    const { w, h } = viewportDim;
    let bufferResized = false;
    if (w > 0 && h > 0) {
      if (canvas.style.width !== `${w}px`) canvas.style.width = `${w}px`;
      if (canvas.style.height !== `${h}px`) canvas.style.height = `${h}px`;
      const targetW = Math.floor(w * dpr);
      const targetH = Math.floor(h * dpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
        bufferResized = true; // Buffer resize clears canvas — must repaint
      }
    }
    return bufferResized;
  }

  /** Whether the engine can currently present (used by the stage to skip
   * ticks before boot completes). */
  isReady(): boolean {
    return this.gpuEngine.isReady();
  }

  /**
   * The per-tick body. Reads the dirty state + frame/camera reference
   * equality to skip static frames entirely, then: assemble (memoized) →
   * flush uploads → view fold → gain-map warm → render.
   */
  renderTick(input: RenderTickInput): void {
    // Normalize the RAW signal here (absent → RGB): the diff below compares
    // the RESOLVED mask, so a signal write that maps to the same mask never
    // dirties a frame.
    const channelMask: SceneChannelMask =
      typeof input.channelMask === 'number' ? input.channelMask : CHANNEL_MASK_RGB;

    // Live pose-override arms: ONE per-tick bundle per station — the two
    // stamps concatenate into the aggregate stamp (dirty gate + content-cache
    // key below); the payload-bound resolvers feed the pose-override seam,
    // which consults them per layer. Priority order lives at the seam.
    const straighten = straightenTickOf(input.volatile.transient);
    const fragment = fragmentTickOf(input.volatile.transient);
    const poseStamp = `${straighten.stamp}|${fragment.stamp}`;
    // Controlled cast: the tick contract narrows the transient bag
    // structurally (`Record<string, unknown>`), while the station readers
    // keep the full bag shape; at runtime the ticker hands the same live
    // store through. The payload comes back BY REFERENCE — the dirty check
    // below relies on that identity.
    const vectorPreview = vectorPreviewOf(
      input.volatile.transient as Record<string, Record<string, unknown>>,
    );
    // Volatile side channels travel OUT of the scene as render hints, assembled
    // by the volatile family's own reader (single barrel seam — the engine
    // bridge never imports individual station modules). ONE `filterTickOf`
    // read per tick, hoisted ABOVE the dirty gate: its filter-preview layer id
    // is part of the volatile snapshot diff, so a gesture that only sets or
    // clears the flag still dirties (and on release re-renders 1:1); the same
    // hints object feeds the engine render below.
    const hints = filterTickOf(input.volatile as VolatileState);
    // Mask-tint gate state: ONE station read per tick, hoisted above the
    // dirty gate like the filter hints — both members ride the volatile
    // snapshot diff below, so a pin toggle or a transient preview flip
    // dirties the frame by itself.
    const maskTint = maskTintTickOf(input.volatile.transient);
    const inputChanged = renderTickInputsChanged(
      {
        channelMask: this.lastChannelMask,
        adaptiveDensity: this.lastAdaptiveDensity,
        poseStamp: this.lastPoseStamp,
        vectorPreview: this.lastVectorPreview,
        filterPreviewLayerId: this.lastFilterPreviewLayerId,
        maskTintPinned: this.lastMaskTintPinned,
        maskTintTransientTarget: this.lastMaskTintTransientTarget,
      },
      {
        channelMask,
        adaptiveDensity: input.adaptiveDensity,
        poseStamp,
        vectorPreview,
        filterPreviewLayerId: hints.filterPreviewLayerId,
        maskTintPinned: maskTint.pinned,
        maskTintTransientTarget: maskTint.transientTarget,
      },
    );
    const isDirty =
      this.needsRender || inputChanged || this.syncCanvasBuffer(input.canvas, input.viewportDim, input.dpr);

    // Skip render if scene is completely static
    if (!isDirty && input.frame === this.lastFrame && input.camera === this.lastCam) return;
    if (!this.gpuEngine.isReady()) return;

    const isInteracting = input.volatile.activeState.interacting;
    let frameT0 = 0;
    let assembleT0 = 0;
    if (PERF_MON) frameT0 = performance.now();

    // Update snapshot
    this.lastFrame = input.frame;
    this.lastCam = input.camera;
    this.lastChannelMask = channelMask;
    this.lastAdaptiveDensity = input.adaptiveDensity;
    this.lastPoseStamp = poseStamp;
    this.lastVectorPreview = vectorPreview;
    this.lastFilterPreviewLayerId = hints.filterPreviewLayerId;
    this.lastMaskTintPinned = maskTint.pinned;
    this.lastMaskTintTransientTarget = maskTint.transientTarget;
    this.needsRender = false;

    if (PERF_MON) assembleT0 = performance.now();

    // CPU compose-once/view-many: the camera-INDEPENDENT content half is
    // memoized on a reference-identity key; only the cheap view fold runs
    // every frame. `dirty` (needsRender/bufferResize) forces a rebuild, and
    // any genuine edit yields a new `input.frame.layers` reference. Canvas ±90°
    // rotation animates via a DOM-transform compensation, NOT a rebuild.
    const { content, uploads, lutUploads } = this.contentCache.get(
      {
        layersRef: input.frame.layers,
        canvasW: input.frame.canvas.w,
        canvasH: input.frame.canvas.h,
        // Mirrors `SceneContent.colorSpace` (the WORKING_GAMUT invariant) —
        // constant today, kept so the key stays a faithful 1:1 image of
        // SceneContent's inputs.
        colorSpace: WORKING_GAMUT,
        dirty: isDirty,
        animating: false,
        // Live pose-override arms change packed poses per pointermove WITHOUT
        // a new layers reference.
        poseKey: poseStamp,
      },
      () =>
        SceneAssembler.buildContent({
          frame: input.frame,
          geometry: input.geometry,
          assets: input.assets,
          // Per-frame bmask override read seam — the live scratch draft
          // replaces/extends the baked records mid-stroke; each entry carries
          // its placement rect, which the build stamps onto the enumerated
          // record (the bounds drive the tint overlay, never the combine).
          getBitmapMaskOverride: (layerId: string) => {
            const compositeKey = `${input.frame.id}:${layerId}`;
            const draft = input.volatile.buffered.layers[compositeKey];
            return draft?.bmask || undefined;
          },
          getFilterMaskOverride: (layerId: string) => {
            const compositeKey = `${input.frame.id}:${layerId}`;
            const draft = input.volatile.buffered.layers[compositeKey];
            return draft?.fmask || undefined;
          },
          // Live-pose override seam (LIVE-EDIT stamp discipline): a priority
          // chain of gesture arms — straighten rotates EVERY layer (content
          // transform), the peel fragment scale touches exactly one layer;
          // both absent resolves to `undefined` = committed transform.
          getLayerPoseOverride: (layerId: string) =>
            straighten.poseOverride(layerId, input.frame) ??
            fragment.poseOverride(layerId, input.frame),
          // High-depth read seam — mirrors `getBitmapSource`'s `getOrFetch`
          // below and `CompositeDispatcher.warmHighDepth`'s `dataFormat` gate:
          // hits return synchronously; cold misses for high-depth assets kick
          // off a one-shot async `files.recover` so `notify()` upgrades the
          // next frame from the 8-bit proxy to the float master.
          getHighDepthSource: (assetId: string) => {
            // Sync contract: return the resident truth, or undefined to render
            // the 8-bit proxy this frame. Never return null — the negative
            // cache stores null and the consumer treats `!== undefined` as
            // master-track.
            const cached = highDepthCache.get(assetId);
            if (cached) return cached;
            // Miss: kick off cold recovery fire-and-forget (deduped by
            // HighDepthCache's pending map); `.catch(() => null)` converts
            // recovery errors into a negative-cache entry to prevent retry
            // storms. Pure 8-bit assets and not-yet-hydrated records never fetch.
            if (input.assets.getPooled(assetId)?.dataFormat && input.files?.recover) {
              void highDepthCache.getOrFetch(
                assetId,
                (id) => input.files.recover(id).catch(() => null),
              );
            }
            return undefined;
          },
          // 8-bit read seam — the ImageBitmapCache's own door (kept out of
          // the high-depth seam factory: separate caches, separate seams).
          getBitmapSource: (src: string) => imageBitmapCache.getOrFetch(src),
        }),
    );

    // Flush the (possibly empty on a cache hit) upload plan into the engine.
    SceneAssembler.syncAssets(uploads, this.gpuEngine, lutUploads);

    // Fold the camera-dependent view onto the content to get the final Scene.
    const scene = SceneAssembler.composeView(content, {
      frame: input.frame,
      camera: input.camera,
      viewportDim: input.viewportDim,
      dpr: input.dpr,
      // Fixed composite density (zoom-free), read per tick from the
      // preference by the stage.
      adaptiveDensity: input.adaptiveDensity,
      geometry: input.geometry,
      channelMask,
      // LIVE-EDIT probe (session → engine seam): only a WRITER-DECLARED draft
      // (tool gesture in flight) stamps `useIncreComp`; committed layers and
      // passive previews never declare it.
      needIncreComp: (layerId) => {
        if (!input.volatile.activeState.interacting) return false;
        return !!input.volatile.buffered.layers[`${input.frame.id}:${layerId}`]?.useIncreComp;
      },
      // Mask-coverage-tint gate (volatile station → engine seam, same shape
      // as the LIVE-EDIT probe above): the OR of the pinned record and the
      // transient preview target, both read once per tick above the dirty
      // gate. The assembler stamps overlay descs only for gated masks, so a
      // closed gate costs nothing.
      tintGate: (layerId, maskId) =>
        isMaskTintTargetActive(maskTint.pinned, maskTint.transientTarget, layerId, maskId),
      vectorPreview:
        vectorPreview &&
        vectorPreview.frameId === input.frame.id &&
        // Implicit handover guard: the preview layer pre-allocates its FINAL
        // id, so its presence in `byId` means the baked layer renders this
        // exact frame — drop the preview (zero blank/double flash).
        !(input.frame.layers.byId[vectorPreview.layer.id])
          ? vectorPreview
          : undefined,
    });

    // Gain-map presentation warm: probe the source cache once for a
    // gain-eligible frame — a miss decodes the metadata-carried map and this
    // frame presents SDR; the subscription above flips the next frame bright.
    const activeFrame = input.frame;
    if (scene.display.gainMapAssetId && activeFrame.metadata) {
      gainMapCache.getOrFetch(scene.display.gainMapAssetId, () =>
        input.files.decodeGainMap(activeFrame.metadata!));
    }

    let renderT0 = 0;
    if (PERF_MON) renderT0 = performance.now();

    // Apply a pending HDR surface reconfigure HERE — inside the same rAF as
    // the draw and the present. Reconfiguring between frames would expose the
    // cleared input.canvas to the compositor for a full frame (checkerboard flash).
    if (this.surfaceReconfigurePending) {
      this.surfaceReconfigurePending = false;
      this.gpuEngine.attachCanvas(input.canvas, { hdr: this.hdrPresentation });
    }

    // Render hints were assembled above the dirty gate (single `filterTickOf`
    // read per tick — see the volatile snapshot there).
    this.gpuEngine.render(scene, hints);

    if (PERF_MON) {
      this.recordPerf(frameT0, assembleT0, renderT0, scene.layers.length, isInteracting);
    }
  }

  /** Rolling-window PERF_MON flush (~1×/sec): average/max assemble vs render
   * split + inter-frame cadence jitter, so a real-machine capture can tell a
   * CPU assemble dip from a GPU present dip. */
  private recordPerf(frameT0: number, assembleT0: number, renderT0: number, layerCount: number, interacting: boolean): void {
    const now = performance.now();
    const assembleDuration = renderT0 - assembleT0;
    const renderDuration = now - renderT0;
    const frameDuration = now - frameT0;
    const gap = this.lastTickTs > 0 ? frameT0 - this.lastTickTs : 0;
    this.lastTickTs = now;
    this.renderCount++;

    // 120Hz budget is ~8.3ms end-to-end; count frames over it.
    const win = this.perfWindow;
    if (win.lastFlush === 0) win.lastFlush = now;
    if (this.renderCount > 3) {
      win.n++;
      win.assembleSum += assembleDuration;
      win.renderSum += renderDuration;
      win.gapSum += gap;
      if (assembleDuration > win.assembleMax) win.assembleMax = assembleDuration;
      if (renderDuration > win.renderMax) win.renderMax = renderDuration;
      if (gap > win.gapMax) win.gapMax = gap;
      if (frameDuration > 8.3) win.over83++;
    }

    if (win.n > 0 && now - win.lastFlush >= 1000) {
      console.warn(
        `[RenderController] window(${win.n}f) ` +
          `assemble avg=${(win.assembleSum / win.n).toFixed(2)}ms max=${win.assembleMax.toFixed(2)}ms | ` +
          `render avg=${(win.renderSum / win.n).toFixed(2)}ms max=${win.renderMax.toFixed(2)}ms | ` +
          `gap avg=${(win.gapSum / win.n).toFixed(2)}ms max=${win.gapMax.toFixed(2)}ms | ` +
          `over8.3ms=${win.over83}/${win.n} layers=${layerCount} interacting=${interacting}`,
      );
      win.n = 0; win.assembleSum = 0; win.assembleMax = 0;
      win.renderSum = 0; win.renderMax = 0;
      win.gapSum = 0; win.gapMax = 0;
      win.over83 = 0; win.lastFlush = now;
    }
  }

  /** Tear down cache subscriptions and cancel in-flight HDR sequencing. */
  dispose(): void {
    this.disposed = true;
    if (this.dimCancel) this.dimCancel();
    for (const unsub of this.unsubscribers) unsub();
    this.unsubscribers = [];
  }
}
