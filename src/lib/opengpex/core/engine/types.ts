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
 * engine/types — Type-only exports for cross-module type references.
 *
 * Consumers: core/types/services.ts (PixelService interface definition)
 *
 * This barrel exists to resolve the reverse dependency where core/types/
 * needs engine result/request types for the PixelService interface definition.
 * All exports are `type`-only — zero runtime cost.
 */

import type { ImageAssetPayload } from '../storage/asset/AssetStore';
import type { HighDepthSource } from './sources/HighDepthCache';
import type { Rect, GamutId, WorldShape } from '../types/primitives';
import type { Frame, Layer } from '../types/models';
import type { LayerPoseOverride } from '../types/geometry';

export type { PixelResultData } from './protocol/results';
export type { GpuInfo } from './gpu/GpuInfo';

/**
 * SampledPixels — the plain-data product of `CompositeDispatcher.capture()`,
 * the pure-memory hot path for the WebGPU colour sampler and mosaic.
 * Unlike `CompositedImage` it carries NO `displayBlob`: capture skips
 * `canvasToBlob`/`blobToImageData` entirely.
 *
 * DELIBERATELY UN-ENCODED (the terminal encode is LAZY). This used to carry both
 * finished tracks — an `unpremultiplyEncodeGamutF32` f32 buffer and an 8-bit
 * `ImageData` — encoded eagerly over the WHOLE ROI. Measured on a 4096×4096
 * snapshot that was 663ms + 636ms of main-thread `Math.pow`, 85% of a 1.5s
 * capture, to serve an eyedropper that reads a 5×5 window (25 texels) per mouse
 * move. Both passes now run per-sample through `sampleGpuRawData()` on that
 * 5×5 block instead. The encode math is untouched (same single encode
 * point, same `exportEncode` helpers, same golden contract
 * `round(float*255) === rgb8`) — only WHEN and over HOW MANY pixels it runs
 * changed.
 */
export interface SampledPixels {
  /**
   * RAW readback: PREMULTIPLIED LINEAR-light RGBA in `WORKING_GAMUT`
   * (`width*height*4` floats), exactly as `engine.export({bitDepth: 32})`
   * produced it. NOT display-ready and NOT the document's gamut — read it only
   * through `sampleGpuRawData()` (engine/utils/sample-utils.ts), which owns the
   * un-premultiply → gamut matrix → TRC encode this buffer still needs.
   */
  readonly linearPixels: Float32Array;
  /** Snapshot buffer width/height in TEXELS (= `bounds` × {@link scale}). */
  readonly width: number;
  readonly height: number;
  /** Coverage origin + size in document WORLD space (for pointer inverse-projection index). */
  readonly bounds: Rect;
  /**
   * Snapshot texels per world (document) pixel. `1` means the classic 1:1
   * snapshot, where a texel IS a document pixel.
   *
   * Below 1 the snapshot was composited at DISPLAY resolution: it covers the
   * whole visible region for the cost of the viewport rather than the cost of
   * the document, which is what stops the cursor from ever walking off the
   * coverage and triggering a re-capture. The trade is that a texel is then a
   * GPU-filtered display texel — the colour you SEE — not a document pixel.
   * Callers that need the document's own pixel re-capture that one spot at 1:1
   * (see `ColorSampler`'s commit path).
   *
   * Index accordingly: `floor((worldX - bounds.x) * scale)`.
   */
  readonly scale: number;
  /** Authoritative document gamut (arbitrated via `frame.assetId`). */
  readonly gamut: GamutId;
}

// ─── Composite payload contracts ─────────────────────────────────────────────

export interface CompositeRequest {
  layers: Layer[];
  /** ROI must be in world-space (branded WorldShape). Use geometry.shape.localToWorldShape() to convert. */
  roi: WorldShape;
  /**
   * Full source frame context. Supplies the document's DPI (inherited by the
   * synthetic ROI sub-frame) and its base asset id (resolves the
   * document-anchored bake gamut) — the caller no longer pre-computes
   * either and passes them in separately.
   */
  frame: Frame;
  /** When specified, the composite is scaled (post-encode canvas scale) to exactly this size. */
  outputSize?: { w: number; h: number };
  /**
   * Explicit GESTURE-TIME pose overrides keyed by layer id — today only the
   * scale slots (`LayerPoseOverride.scale/scaleY`), consumed by
   * `computeWorldMatrix` about the layer's bounding center. This is how the
   * fragment-transform bake renders a magnification that is NOT a persistent
   * layer field (`Layer.scale` stays deprecated and constantly 1.0): the
   * caller passes the final gesture scale here, the composite samples the
   * full-resolution shared source texture through it, and the caller swaps
   * the baked result in as a new asset with the pose reset. Deliberately
   * per-request (never stored on the layer) so the same seam that drives the
   * live preview drives the bake — bake pixels ≡ preview pixels.
   */
  poseOverrides?: Record<string, LayerPoseOverride>;
}

/**
 * CompositedImage — the plain-data product of `CompositeDispatcher.composite()`.
 * Replaces the OOP `CompositeResult` wrapper: callers pass this straight
 * into `AssetService.storeBundle()`, which computes its own content hash — no
 * `hash`/`toAsset()`/`toBlob()` methods needed on the value itself.
 */
export interface CompositedImage extends ImageAssetPayload {
  readonly bounds: Rect;
}

/**
 * PaintingCompositeRequest — internal premultiplied-linear composite for the
 * retouch commit chain (composite payload contract family alongside
 * `CompositeRequest` / `CompositedImage`). Same shape vocabulary as
 * `CompositeRequest`, but the product is UN-premultiplied dual-track output
 * (display bitmap + optional 16-bit master), not a persisted `CompositedImage`.
 */
export interface PaintingCompositeRequest {
  /** Layer subset to composite. */
  readonly layers: Layer[];
  /** World-space ROI (branded `WorldShape`). */
  readonly roi: WorldShape;
  /** Source frame (supplies DPI + the document-anchored gamut/depth arbitration). */
  readonly frame: Frame;
  /**
   * Stroke overlay composited ON TOP of the layer subset, in the premultiplied
   * linear domain (the stroke's 8-bit sRGB-TRC raster is decoded back to
   * linear working-gamut before the blend — the exact inverse of the session
   * readback's encode). `offset` is the stroke bitmap's top-left in CANVAS
   * texels. Omitted = pure layer composite (capture parity).
   */
  readonly stroke?: {
    /** 8-bit sRGB-TRC straight-alpha stroke raster. Consumed by the composite; NOT closed. */
    readonly bitmap: ImageBitmap;
    /** Canvas-space top-left of `bitmap`. */
    readonly offset: { readonly x: number; readonly y: number };
  };
}

/**
 * PaintingCompositeResult — un-premultiplied dual-track product of
 * `compositePainting` (composite payload contract family), mirroring the dab
 * bake's commit shape.
 *
 * Deliberately NOT an `ImageAssetPayload`: this is a dual-track hand-off
 * carrying a transferable primary `ImageBitmap` and an optional 16-bit linear
 * master (an identity-less display product plus a differently-identified
 * high-depth product) whose `ColorIdentity` is adjudicated by the caller's
 * registration step rather than carried on the payload itself.
 *
 * Contract: if a display `Blob` is ever reintroduced onto this result, it MUST
 * be encoded from the `OffscreenCanvas` BEFORE calling `transferToImageBitmap()`,
 * which detaches and clears the canvas backing store.
 */
export interface PaintingCompositeResult {
  /** 8-bit sRGB (display-track gamut) straight-alpha bitmap. */
  readonly bitmap: ImageBitmap;
  /**
   * Straight linear rgba16float master — present ONLY when the document's
   * own depth baseline is > 8 (the depth gate; 8-bit docs fall 8-bit only).
   */
  readonly highDepthSource?: HighDepthSource;
  readonly width: number;
  readonly height: number;
  /** World-space coverage actually rendered (integral pixel lattice). */
  readonly bounds: Rect;
}

// ─── Resample payload contracts ──────────────────────────────────────────────

/**
 * ResampledImage — the plain-data product of `ImageDispatcher.resample()`.
 * Replaces the OOP `ResampleResult` wrapper: callers pass this straight into
 * `AssetService.storeBundle()`, or read displayBlob / dimensions directly.
 */
export interface ResampledImage extends ImageAssetPayload {
  readonly bounds: Rect;
  readonly dimensions: { readonly w: number; readonly h: number };
}
