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
 * IEngine.ts — the declarative v2 render-engine contract + its data types.
 *
 * Extracted from WebGpuEngine.ts so the
 * pipeline layer (SceneAssembler / adjustments / SceneContentCache) depends on
 * the CONTRACT via an intra-layer import rather than reaching upward. The class
 * now lives alongside this contract in `core/engine/pipeline/WebGpuEngine.ts`
 * and re-exports these types for backward compatibility.
 *
 * @module core/engine/pipeline/IEngine
 */

import type { Capabilities } from '@opengpex/editor/core/engine/gpu/device/Capabilities';
import type { SurfaceConfig } from '@opengpex/editor/core/engine/gpu/device/GpuDevice';
import type { GpuInfo } from '@opengpex/editor/core/engine/gpu/GpuInfo';
import type { RegistryCapabilities } from '@opengpex/editor/core/engine/gpu/registry';
import type { Scene } from './scene/Scene';
import type { FilterStrokeRect, GamutId } from '@opengpex/editor/core/types';

// ────────────────────────────────────────────────────────────
// Export contract
// ────────────────────────────────────────────────────────────

/**
 * Export request options.
 *
 * The v2 promise: export shares the SAME compiled RenderGraph as the on-screen
 * frame, so 16-bit output is no longer a separate vips composite path — only
 * the final sink differs. vips is retained for codec duties only.
 */
export interface ExportOptions {
  /** Output bit depth. 16/32 require a float working format. */
  readonly bitDepth: 8 | 16 | 32;
  /** Optional crop in world pixels; defaults to the artboard. */
  readonly region?: { readonly x: number; readonly y: number; readonly w: number; readonly h: number };
  /** Scale factor applied to the output resolution. */
  readonly scale?: number;
  /** Explicit target export width (takes precedence over scale) */
  readonly targetWidth?: number;
  /** Explicit target export height (takes precedence over scale) */
  readonly targetHeight?: number;
  /**
   * Desired output gamut. The readback itself is UNCHANGED —
   * it stays premultiplied LINEAR light in the ENGINE's working gamut
   * (`core/color/gamut.ts::WORKING_GAMUT` — Linear ProPhoto RGB, never
   * derived from the document); the source→target gamut
   * matrix + target TRC are applied CPU-side by `unpremultiplyEncodeGamut` after
   * this readback. This field documents export intent and reserves a future GPU
   * hook to fuse the conversion into the readback pass; `renderForExport()`
   * currently just threads it through without altering pixels.
   */
  readonly targetGamut?: GamutId;
}

/** Raw readback result, ready to hand to a codec. */
export interface ExportResult {
  readonly width: number;
  readonly height: number;
  readonly bitDepth: 8 | 16 | 32;
  /** Interleaved RGBA pixels at the requested depth. */
  readonly pixels: Uint8ClampedArray | Uint16Array | Float32Array;
}

// ────────────────────────────────────────────────────────────
// Upload source
// ────────────────────────────────────────────────────────────

/**
 * Discriminated union of ingested source pixels. The source bit depth
 * DETERMINISTICALLY selects the resident texture format —
 * callers never pick precision:
 *   • 8-bit sources → `bitmap` (zero-copy `copyExternalImageToTexture` →
 *     `rgba8unorm`); no VRAM waste, no needless f16 fattening. `gamut` tags the
 *     source's intrinsic gamut (= frame.colorSpace) so the copy is an identity
 *     (no P3→sRGB narrowing) and the shader aligns gamut_id→working.
 *   • 8-bit MASK sources → `bitmap` + `channel: 'r'` (`r8unorm`, 1 byte/pixel —
 *     a 4× VRAM saving over `rgba8unorm` per record). Bitmap masks keep their
 *     coverage in the ALPHA channel on the CPU (alpha compositing is how eraser
 *     strokes accumulate); the engine remaps α→R at upload time, so the
 *     SAMPLING side must read `.r` — the ONE bmask channel convention on the
 *     GPU (see `bmaskCombine.ts`).
 *   • 16/32-bit sources → `raw` (vips/wasm-decoded naked pixels via
 *     `writeTexture` → `rgba16float`/`rgba32float`).
 *
 * The composite working buffer stays `rgba16float` regardless.
 */
export type UploadSource =
  | {
    kind: 'bitmap';
    data: ImageBitmap | VideoFrame | OffscreenCanvas;
    gamut?: GamutId;
    /**
     * Single-channel upload: the source is a bitmap MASK whose coverage lives
     * in the alpha channel; the resident texture is `r8unorm` with the alpha
     * remapped into R. Omit for color rasters (`rgba8unorm`).
     */
    channel?: 'r';
  }
  | {
    kind: 'raw';
    data: Float32Array | Uint16Array;
    desc: { w: number; h: number; format: 'rgba16float' | 'rgba32float' };
  };

// ────────────────────────────────────────────────────────────
// 1D LUT upload (curves/levels)
// ────────────────────────────────────────────────────────────

/**
 * A resident tone-table ATLAS for the grade chain's levels/curves stages: a
 * `texture_2d` of `rows` rows × `width` entries, half-float (IEEE binary16)
 * RGBA. Row `2·i` holds stage i's levels table, row `2·i+1` its curves table
 * (R/G/B = the per-channel mapping — levels replicates one table across all
 * channels, curves bakes `perChannel(master(x))` — A unused). The engine
 * dedups by `lutId`: a deterministic content-hash id over the per-row table
 * ids means an identical chain resolves to ONE resident texture and
 * re-uploading is a no-op.
 */
export interface LutUpload {
  readonly lutId: string;
  /** RGBA half-float, 4 × `width` × `rows` u16s, row-major (see color/float16). */
  readonly data: Uint16Array;
  readonly width: number;
  readonly rows: number;
}

/**
 * The id-shaped `renderOffscreen` exit: what plugins see through
 * `PixelFacade.render.renderOffscreen`. `sourceId` resolves against the
 * registry's hosted map (adoption transfers ownership out of it; a later
 * release of the same id is a clean miss — double-release is
 * unrepresentable).
 */
export interface HostedOffscreenSource {
  readonly sourceId: string;
  readonly width: number;
  readonly height: number;
  readonly format: GPUTextureFormat;
}

// ────────────────────────────────────────────────────────────
// GPU session types (live tool-session accumulation)
// ────────────────────────────────────────────────────────────

// The GPU-session vocabulary (setup/readback/mask/rect + the pass-runner
// interface) lives in core/engine/dispatch/SessionedDispatcher — the generic
// session dispatcher behind the facade's `pixels.session` gate. This
// contract carries NO session business types: the dispatcher is a facade
// construction piece, not an IEngine capability, so the contract stays
// tool-agnostic and never grows session keys.

// ────────────────────────────────────────────────────────────
// Render hints (the volatile side-channel injection seam)
// ────────────────────────────────────────────────────────────

/**
 * RenderHints — the engine's per-frame volatile side-channel injection
 * contract: gesture-scoped facts that the live render needs without entering
 * the declarative `Scene` (so they never contaminate composite signatures,
 * serialization, or stage summaries).
 *
 * Every field is optional; absent means "no live gesture" (the exact 1:1 frame).
 */
export interface RenderHints {
  /** The layer whose filter chain renders as an interactive drag preview, if any. */
  readonly filterPreviewLayerId?: string;
  /**
   * The id of the filter instance CURRENTLY BEING EDITED (the dial the pointer
   * is on), when the volatile payload carries it (the FiltersDrawer's
   * stage-targeted drag). NOT a preview property — it names the live-edit
   * target itself. Absent for whole-chain previews (grade drags, gradient
   * handles, the legacy string payload form) — the masked-filter chain then
   * re-runs entirely from the reduced base. When present, the chain's Pass
   * reuses the upstream 1:1 resident cache slots and only re-runs the tail
   * from the first invalidated stage (the stage-targeted preview tail).
   */
  readonly filterLiveInstanceId?: string;
  /**
   * Texel budget for the interactive filter-preview downsample, derived per
   * read by the render bridge (`RenderController`) from visible canvas area.
   * Absent → no live preview, or fallback to DEFAULT_TEXEL_BUDGET.
   */
  readonly filterPreviewTexelBudget?: number;
  /** Consume-once handoff of a live filter-mask stroke's transient dirty rect. */
  readonly filterStrokeDirtyRect?: (layerId: string, instanceId: string) => FilterStrokeRect | undefined;
  /**
   * Used ONLY by the separate `renderSideScreen` path (never set by the
   * main-canvas `renderOnscreen` / `CompositeChannelCache` path). When set to
   * `'filter-preview'`, the graph build crops each raster layer's source to
   * the render target (window + kernel reach, cross-frame cached) so the chain
   * costs O(window) instead of O(document), and runs the chain transient-only
   * so crop-sized results never touch shared full-resolution cache slots.
   */
  readonly sidePreviewMode?: 'filter-preview';
}

// ────────────────────────────────────────────────────────────
// IEngine
// ────────────────────────────────────────────────────────────

/**
 * The declarative render engine contract.
 *
 * Design notes:
 *   • No implicit ordering — every method is independently callable.
 *   • The THREE render exits (`renderOnscreen` / `renderForExport` /
 *     `renderOffscreen`) share one compiled composite core and differ only in
 *     their terminal sink (swapchain present / readback encode / retained
 *     texture). Tool-specific GPU-session capabilities deliberately stay OFF
 *     this contract — they live behind the facade's generic session
 *     dispatcher (`PixelFacade.sessions` over the SessionedDispatcher).
 *   • `renderOnscreen` is synchronous and fire-and-forget; batching /
 *     dirty-region culling are internal concerns, not caller obligations.
 *   • ALL registry-domain operations (resident asset upload/release, LUTs,
 *     volatile previews/adoptions, hosted offscreen sources) cross through the
 *     SINGLE `getRegistry()` accessor and its narrow
 *     {@link RegistryCapabilities} view — the contract carries no per-key
 *     forwarding methods for them, so it never grows keys when a new session
 *     capability arrives (2026-12-18 collapse of the ≈14-key forwarding set).
 */
export interface IEngine {
  /** Initialize device/context/pools. Idempotent. Returns negotiated capabilities. */
  init(canvas: HTMLCanvasElement, surface?: SurfaceConfig): Promise<Capabilities>;

  /** Synchronously attach a new or remounted canvas to the existing device surface. */
  attachCanvas(canvas: HTMLCanvasElement, surface?: SurfaceConfig): boolean;

  /** HDR gain-map presenter: gradual reveal, and the dim ramp before the
   * surface leaves HDR. */
  readonly gainPresenter: {
    beginDim(): Promise<void>;
    cancelDim(): void;
  };

  // ── The three render exits (one composite core, three sinks) ──

  /**
   * Declaratively render one frame to the swapchain.
   *
   * The LIVE-EDIT scheduling hint travels IN the scene: a vector `LayerNode`
   * stamped `useIncreComp` by `composeView` (from the stage-injected draft
   * probe) marks the layer whose transient re-renders every frame, so the
   * engine gives it special care — exact-size resident routing instead of the
   * POT pool, and the below-cache fast path. No node stamped (export, tests,
   * no gesture) renders identically; the hint never affects composite
   * invalidation. Because it rides the scene, replayed frames
   * (`lastScene` self-pump) carry it too.
   *
   * The optional `hints` parameter is the SECOND channel: the volatile
   * side-state (filter-preview drag flag, live stroke dirty-rect mailbox) the
   * `RenderController` reads out of the tick's volatile at the frame boundary
   * and injects explicitly — the engine never imports state modules. Hints
   * never enter the `Scene`, never participate in any signature, and are
   * optional so every existing caller (tests, export, replay) keeps rendering
   * identically: omitted hints are exactly a "no live gesture" frame.
   */
  renderOnscreen(scene: Scene, hints?: RenderHints): void;

  /** Render the same Scene to an offscreen target and read it back (export). */
  renderForExport(scene: Scene, opts: ExportOptions): Promise<ExportResult>;

  /**
   * Composite a compiled scene into a RETAINED GPU texture — the readback
   * pipeline's non-readback twin. The composite runs through the exact same
   * compile + RenderGraph.composite path (so its pixels ≡ preview pixels for
   * the same scene), but the result texture is HOSTED INSIDE THE ENGINE's
   * registry under an opaque string id instead of read back or released.
   * Returns null when the engine has no device. The id resolves against
   * the registry's hosted map — adoption transfers ownership out of it
   * (today a GPU session's frozen source-window attach, via the session
   * dispatcher's `takeOffscreenSource` wiring), and
   * `getRegistry().volatile.releaseOffscreen` discards a still-hosted one.
   * Plugins consume this through `PixelFacade.render.renderOffscreen`, whose
   * result is the same opaque id — never a raw texture.
   */
  renderOffscreen(scene: Scene): HostedOffscreenSource | null;

  /**
   * FOURTH RENDER TERMINAL — present a compiled scene onto a CALLER-OWNED
   * canvas context (the filter preview window's in-dialog surface; any future
   * in-dialog presentation target). The composite runs through the SAME
   * `#compositeScene` core as every other exit, and the terminal is the SAME
   * `RenderGraph.present` the swapchain uses — so the presented pixels carry
   * the identical encode/gamut/density contract as the main canvas (the view
   * pass's single in-shader terminal encode, Display-P3 surface, HDR variant
   * when the main surface is HDR). ZERO readback: the composite texture goes
   * straight to the caller's surface on the GPU.
   *
   * CALLER CONTRACT (enforced by `GpuDevice.configureAuxCanvas`): the context
   * MUST be configured with the engine's own device and the engine's current
   * surface mode — format/colorSpace/tone-mapping are a matched pair with the
   * view pipeline variant, and textures can never cross a device boundary. A
   * second GPUDevice is unrepresentable here: configure through
   * `GpuDevice.configureAuxCanvas` (same `getSwapchainFormat()` /
   * `isHdrPresentation()` pair this method compiles against) and pass THIS
   * context. Idempotent per tick: the caller may reconfigure cheaply.
   *
   * Scene mapping: the caller owns the camera story — the scene's own view
   * transform drives `RenderGraph.present`'s placement (a synthetic subset
   * scene with an identity camera maps the composite 1:1 onto the surface).
   * The gain-map lane is deliberately NOT resolved here (the aux window
   * presents the SDR base verbatim; the main canvas keeps the ramp).
   *
   * `hints` rides the same volatile side-channel contract as `renderOnscreen`
   * (e.g. `sidePreviewMode: 'filter-preview'` crops layer sources to the
   * target and runs the filter chain transient-only). Never enters Scene data
   * or cache signatures.
   */
  renderSideScreen(scene: Scene, context: GPUCanvasContext, hints?: RenderHints): void;

  // ── The registry hand-out (the only registry access path on the contract) ──

  /**
   * The narrow {@link RegistryCapabilities} view over the engine's resident
   * registry: three families (assets / luts / volatile) over ONE shared
   * resolution table + ONE shared epoch ledger. This replaces the ≈14
   * per-key forwarding methods the contract used to carry (`has`,
   * `uploadSource`, `release`, the LUT set, `syncVolatilePreview`,
   * `takeOffscreenSource`, `adoptVolatileTexture`, `bumpAssetEpoch`,
   * `releaseResident`, `releaseOffscreenSource`, `releaseVolatilePreview`).
   * The view is an interface over legal operations — never the concrete
   * registry, never a raw map — so the map/eviction invariants stay
   * engine-owned while external consumers (session hosts in particular) get
   * a stable, type-enforced surface that does not grow with each new session
   * capability.
   */
  getRegistry(): RegistryCapabilities;

  /**
   * Return one pooled scratch texture the caller holds back to the pool
   * (e.g. a retained offscreen texture after its owning session is done with
   * it). Releasing a texture that is not a pool allocation is a caller error.
   * POOL domain, deliberately NOT registry domain: pool textures never enter
   * the resolution table.
   */
  releaseScratchTexture(texture: GPUTexture): void;

  /** The device capability profile (working format, limits, tier facts). */
  getCapabilities(): Capabilities | null;

  /**
   * Register a ONE-SHOT callback fired after the NEXT successful frame is
   * actually submitted to the swapchain (i.e. real pixels exist).
   *
   * WHY (see Viewport visibility gate): the stage container fades in on
   * `isReady`. Gating that on "bitmap decoded" (`imagesLoaded`) is wrong — a
   * decoded bitmap is NOT the same milestone as "the GPU has drawn this frame".
   * The checkerboard (synchronous SVG) would fade in the instant a bitmap
   * lands, while the WebGPU canvas still waits for the next ticker tick to
   * render, so the board flashes ahead of the image. This callback lets the
   * gate wait for the true first paint instead. Returns an unsubscribe fn.
   */
  onFirstPaint(cb: () => void): () => void;

  // (The per-key resident/LUT/volatile forwarding set — `has`, `uploadSource`,
  // `release`, `uploadLut`, `hasLut`, `releaseLut`, `uploadLut3d`, `hasLut3d`,
  // `releaseLut3d`, `getLutView`, `getLut3dView`, `syncVolatilePreview`,
  // `releaseVolatilePreview`, `takeOffscreenSource`, `adoptVolatileTexture`,
  // `bumpAssetEpoch`, `releaseResident`, `releaseOffscreenSource` — collapsed
  // into `getRegistry()` above, 2026-12-18. The full dedup/upload contracts
  // live on the registry families; see gpu/registry.)

  /** True once a device has been negotiated and is ready. */
  isReady(): boolean;

  /**
   * Synchronous GPU diagnostics snapshot: adapter identity +
   * allocation-ceiling limits + engine memory book-keeping (pool stats + the
   * engine-owned composite target's footprint). Returns `{ ready:false, … }`
   * with placeholder statics before the device is negotiated.
   *
   * ⚠️ See {@link GpuInfo}: `limits` are allocation ceilings and `memory` is the
   * engine's own accounting — NEITHER is a real hardware-VRAM figure (WebGPU
   * exposes no such API).
   */
  getGpuInfo(): GpuInfo;

  destroy(): void;
}
