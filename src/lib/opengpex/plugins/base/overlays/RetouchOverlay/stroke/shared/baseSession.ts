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
 * BaseTiledStrokeSession — shared tiled linear-float accumulation, preview
 * projection, selection confinement, and bake commit shell for CPU retouch tools.
 *
 * Contains zero tool-specific branching; each sub-tool subclasses this base and
 * owns its own kernel invocation, spacing follower, and source requirements.
 */

import type { Frame, InteractionEvent, Layer, LocalPolygon } from '@opengpex/editor/core/types';
import type { LayerService } from '@opengpex/editor/core/layer/types';
import type { HighDepthSource } from '@opengpex/editor/core/engine/sources/HighDepthCache';
import { getConversionMatrix } from '@opengpex/editor/core/color';
import { WORKING_GAMUT } from '@opengpex/editor/core/color/gamut';
import { linearFloatToFloat16 } from '@opengpex/editor/core/color/float16';
import { linearToSrgb, srgbToLinear } from '@opengpex/editor/core/color/trc';
import type { ArcLengthFollower } from './follow';
import { TiledFloatBuffer, TILE_SIZE, type FloatPatch } from './tiledBuffer';
import type { BakeRequest, PaintBakeRequest, Point2D, RetouchMode, StrokeSession } from '../types';
import { findOrCreateRetouchPaintLayer } from './paintLayer';

export interface BaseTiledSessionConfig {
  readonly mode: RetouchMode;
  readonly canvasSize: { w: number; h: number };
  readonly layers: LayerService;
  sampleScale: number;
}

/**
 * Shared CPU retouch stroke session base backed by a lazy 256x256 straight
 * linear-light `TiledFloatBuffer` and an sRGB `OffscreenCanvas` preview.
 */
export abstract class BaseTiledStrokeSession implements StrokeSession {
  protected readonly canvas: OffscreenCanvas;
  protected readonly ctx: OffscreenCanvasRenderingContext2D;
  protected readonly buffer: TiledFloatBuffer;
  protected readonly follower: ArcLengthFollower | null = null;
  protected readonly confinement: LocalPolygon | null;

  protected sourceImageData: ImageData | null = null;
  protected sourceReady: Promise<void>;

  protected dirtyMinX = Infinity;
  protected dirtyMinY = Infinity;
  protected dirtyMaxX = -Infinity;
  protected dirtyMaxY = -Infinity;

  private readonly baseConfig: BaseTiledSessionConfig;
  private bufferedPoints: Array<{ x: number; y: number }> = [];
  private confinementMask: Uint8Array | null = null;
  private _version = 0;

  get previewCanvas(): OffscreenCanvas { return this.canvas; }
  get version(): number { return this._version; }

  constructor(
    baseConfig: BaseTiledSessionConfig,
    compositePromise: Promise<ImageData>,
    confinement: LocalPolygon | null = null,
    follower: ArcLengthFollower | null = null,
    extraSourceReady?: Promise<void>,
  ) {
    this.baseConfig = baseConfig;
    this.confinement = confinement;
    this.follower = follower;

    const { w, h } = baseConfig.canvasSize;
    this.buffer = new TiledFloatBuffer(w, h);
    this.canvas = new OffscreenCanvas(w, h);
    const ctx = this.canvas.getContext('2d');
    if (!ctx) throw new Error('[RetouchStrokeSession] Failed to get 2D context');
    this.ctx = ctx;

    this.sourceReady = Promise.all([
      compositePromise,
      extraSourceReady ?? Promise.resolve(),
    ]).then(([imageData]) => {
      this.sourceImageData = imageData;
      if (this.baseConfig.canvasSize.w > 0) {
        this.baseConfig.sampleScale = imageData.width / this.baseConfig.canvasSize.w;
      }

      if (this.bufferedPoints.length > 0) {
        const [origin, ...rest] = this.bufferedPoints;
        this.stampAt(origin.x, origin.y);
        for (const pt of rest) {
          this.feedStamp(pt);
        }
        this.flushPreview();
        this._version++;
        this.bufferedPoints = [];
      }
    }).catch(err => {
      console.warn('[RetouchStrokeSession] Failed to load composite source:', err);
    });
  }

  protected get sampleScale(): number {
    return this.baseConfig.sampleScale;
  }

  protected get canvasSize(): { w: number; h: number } {
    return this.baseConfig.canvasSize;
  }

  protected onBeforeBegin(_point: Point2D): void {
    // Optional hook for tool-specific gesture-start state (e.g. clone anchor).
  }

  protected abstract stampAt(cx: number, cy: number): void;

  begin(point: Point2D, _pressure: number): void {
    this.onBeforeBegin(point);
    this.follower?.reset(point);
    if (this.sourceImageData) {
      this.stampAt(point.x, point.y);
      this.flushPreview();
    } else {
      this.bufferedPoints.push({ x: point.x, y: point.y });
    }
    this._version++;
  }

  move(point: Point2D, _pressure: number, _e: InteractionEvent): void {
    if (this.sourceImageData) {
      this.feedStamp(point);
      this.flushPreview();
    } else {
      this.bufferedPoints.push({ x: point.x, y: point.y });
    }
    this._version++;
  }

  private feedStamp(point: Point2D): void {
    if (this.follower) {
      for (const p of this.follower.feed(point)) {
        this.stampAt(p.x, p.y);
      }
    } else {
      this.stampAt(point.x, point.y);
    }
  }

  protected ensureConfinementMask(): Uint8Array | null {
    if (!this.confinement) return null;
    if (this.confinementMask) return this.confinementMask;
    const { w, h } = this.baseConfig.canvasSize;
    const maskCanvas = new OffscreenCanvas(w, h);
    const mctx = maskCanvas.getContext('2d');
    if (!mctx) return null;
    mctx.beginPath();
    for (const ring of this.confinement.rings) {
      for (let i = 0; i < ring.length; i++) {
        if (i === 0) mctx.moveTo(ring[i].x, ring[i].y);
        else mctx.lineTo(ring[i].x, ring[i].y);
      }
      mctx.closePath();
    }
    mctx.fill('evenodd');
    const data = mctx.getImageData(0, 0, w, h).data;
    const mask = new Uint8Array(w * h);
    for (let i = 0, j = 3; i < mask.length; i++, j += 4) mask[i] = data[j];
    this.confinementMask = mask;
    return mask;
  }

  protected flushPreview(): void {
    const px = new Float32Array(4);
    this.buffer.consumeDirtyTiles(({ tile, tileX, tileY, rect }) => {
      const rw = rect.x1 - rect.x0;
      const rh = rect.y1 - rect.y0;
      if (rw <= 0 || rh <= 0) return;
      const img = new ImageData(new Uint8ClampedArray(rw * rh * 4), rw, rh);
      const out = img.data;
      for (let y = 0; y < rh; y++) {
        for (let x = 0; x < rw; x++) {
          const si = ((rect.y0 + y) * TILE_SIZE + (rect.x0 + x)) * 4;
          const di = (y * rw + x) * 4;
          px[0] = tile[si]; px[1] = tile[si + 1]; px[2] = tile[si + 2]; px[3] = tile[si + 3];
          out[di] = linearToSrgb(clamp01(px[0])) * 255;
          out[di + 1] = linearToSrgb(clamp01(px[1])) * 255;
          out[di + 2] = linearToSrgb(clamp01(px[2])) * 255;
          out[di + 3] = clamp01(px[3]) * 255;
        }
      }
      this.ctx.putImageData(img, tileX + rect.x0, tileY + rect.y0);
    });
  }

  protected blendPatch(dx: number, dy: number, patch: FloatPatch): void {
    this.buffer.blendPatchSourceOver(Math.floor(dx), Math.floor(dy), patch, this.ensureConfinementMask());
    const r = patch.size;
    this.dirtyMinX = Math.min(this.dirtyMinX, Math.max(0, dx));
    this.dirtyMinY = Math.min(this.dirtyMinY, Math.max(0, dy));
    this.dirtyMaxX = Math.max(this.dirtyMaxX, Math.min(this.baseConfig.canvasSize.w, dx + r));
    this.dirtyMaxY = Math.max(this.dirtyMaxY, Math.min(this.baseConfig.canvasSize.h, dy + r));
  }

  /**
   * Bilinearly upscales a sample-space square patch back to canvas-space
   * `targetSize` when `sampleScale < 1`, keeping the stamp centered on `(cx, cy)`
   * at its full brush diameter.
   */
  protected static upscalePatchBilinear(patch: FloatPatch, targetSize: number): FloatPatch {
    const srcSize = patch.size;
    if (srcSize === targetSize || srcSize <= 0 || targetSize <= 0) return patch;
    const src = patch.data;
    const out = new Float32Array(targetSize * targetSize * 4);
    const scale = srcSize / targetSize;
    const maxCoord = srcSize - 1;
    for (let y = 0; y < targetSize; y++) {
      const sy = Math.min(maxCoord, Math.max(0, (y + 0.5) * scale - 0.5));
      const y0 = Math.floor(sy);
      const y1 = Math.min(maxCoord, y0 + 1);
      const fy = sy - y0;
      for (let x = 0; x < targetSize; x++) {
        const sx = Math.min(maxCoord, Math.max(0, (x + 0.5) * scale - 0.5));
        const x0 = Math.floor(sx);
        const x1 = Math.min(maxCoord, x0 + 1);
        const fx = sx - x0;
        const w00 = (1 - fx) * (1 - fy);
        const w10 = fx * (1 - fy);
        const w01 = (1 - fx) * fy;
        const w11 = fx * fy;
        const i00 = (y0 * srcSize + x0) * 4;
        const i10 = (y0 * srcSize + x1) * 4;
        const i01 = (y1 * srcSize + x0) * 4;
        const i11 = (y1 * srcSize + x1) * 4;
        const di = (y * targetSize + x) * 4;
        out[di] = src[i00] * w00 + src[i10] * w10 + src[i01] * w01 + src[i11] * w11;
        out[di + 1] = src[i00 + 1] * w00 + src[i10 + 1] * w10 + src[i01 + 1] * w01 + src[i11 + 1] * w11;
        out[di + 2] = src[i00 + 2] * w00 + src[i10 + 2] * w10 + src[i01 + 2] * w01 + src[i11 + 2] * w11;
        out[di + 3] = src[i00 + 3] * w00 + src[i10 + 3] * w10 + src[i01 + 3] * w01 + src[i11 + 3] * w11;
      }
    }
    return { data: out, size: targetSize };
  }

  protected static decodeSrgbPatch(data: Uint8ClampedArray, size: number): FloatPatch {
    const out = new Float32Array(size * size * 4);
    for (let i = 0; i < out.length; i += 4) {
      out[i] = srgbToLinear(data[i] / 255);
      out[i + 1] = srgbToLinear(data[i + 1] / 255);
      out[i + 2] = srgbToLinear(data[i + 2] / 255);
      out[i + 3] = data[i + 3] / 255;
    }
    return { data: out, size };
  }

  protected outsideConfinement(cx: number, cy: number, radius: number): boolean {
    if (!this.confinement) return false;
    const r = this.confinement.rect;
    if (cx + radius <= r.x || cx - radius >= r.x + r.w) return true;
    if (cy + radius <= r.y || cy - radius >= r.y + r.h) return true;
    return false;
  }

  async end(frame: Frame): Promise<BakeRequest | null> {
    await this.sourceReady;
    this.flushPreview();

    if (this.dirtyMinX > this.dirtyMaxX) return null;

    const sx = Math.max(0, Math.floor(this.dirtyMinX));
    const sy = Math.max(0, Math.floor(this.dirtyMinY));
    const sw = Math.min(this.baseConfig.canvasSize.w, Math.ceil(this.dirtyMaxX)) - sx;
    const sh = Math.min(this.baseConfig.canvasSize.h, Math.ceil(this.dirtyMaxY)) - sy;
    if (sw <= 0 || sh <= 0) return null;
    if (!this.buffer.hasAlphaInRect(sx, sy, sw, sh)) return null;

    const targetInfo = this.findOrCreatePaintLayer(frame);
    if (targetInfo.isNew) {
      // Pre-cropped new-layer commit: tight bitmap plus matching strokeOffset
      // hits PaintBakeHandler's verbatim pre-cropped passthrough so the
      // product rect equals the dirty rect and matches the f16 master 1:1.
      const highDepthSource = this.encodeHighDepthMaster(sx, sy, sw, sh);
      const strokeBitmap = await createImageBitmap(this.canvas, sx, sy, sw, sh);
      return {
        type: 'image',
        strokeBitmap,
        strokeOffset: { x: sx, y: sy },
        targetLayer: targetInfo.layer,
        isNewLayer: true,
        canvasSize: this.baseConfig.canvasSize,
        strokeDirtyRect: { x: sx, y: sy, w: sw, h: sh },
        highDepthSource,
      };
    }

    const strokeBitmap = await createImageBitmap(this.canvas);

    const request: PaintBakeRequest = {
      type: 'image',
      strokeBitmap,
      targetLayer: targetInfo.layer,
      isNewLayer: targetInfo.isNew,
      canvasSize: this.baseConfig.canvasSize,
      strokeDirtyRect: {
        x: Math.floor(this.dirtyMinX),
        y: Math.floor(this.dirtyMinY),
        w: Math.ceil(this.dirtyMaxX) - Math.floor(this.dirtyMinX),
        h: Math.ceil(this.dirtyMaxY) - Math.floor(this.dirtyMinY),
      },
    };

    return request;
  }

  /**
   * Encodes the accumulated straight-alpha linear buffer rect into a
   * working-gamut `rgba16float` master for new-layer commits.
   *
   * The tiled buffer holds straight linear-light values decoded by
   * `srgbToLinear` without a gamut matrix, so its primaries match the captured
   * source ImageData's proxy space (`'display-p3'` or `'srgb'`, defaulting to
   * `'srgb'`). Multiplying by the linear proxy-to-working matrix lifts RGB into
   * the engine's working gamut without clamping (preserving linear headroom),
   * while straight alpha passes through verbatim before f16 packing.
   */
  private encodeHighDepthMaster(sx: number, sy: number, sw: number, sh: number): HighDepthSource {
    const linear = this.buffer.readRect(sx, sy, sw, sh);
    const proxyGamut = this.sourceImageData?.colorSpace === 'display-p3' ? 'display-p3' : 'srgb';
    const matrix = getConversionMatrix(proxyGamut, WORKING_GAMUT);
    if (!matrix) {
      throw new Error(`[RetouchStrokeSession] No conversion matrix ${proxyGamut}→${WORKING_GAMUT}`);
    }
    const m0 = matrix[0], m1 = matrix[1], m2 = matrix[2];
    const m3 = matrix[3], m4 = matrix[4], m5 = matrix[5];
    const m6 = matrix[6], m7 = matrix[7], m8 = matrix[8];
    for (let i = 0; i < linear.length; i += 4) {
      const r = linear[i];
      const g = linear[i + 1];
      const b = linear[i + 2];
      linear[i] = m0 * r + m1 * g + m2 * b;
      linear[i + 1] = m3 * r + m4 * g + m5 * b;
      linear[i + 2] = m6 * r + m7 * g + m8 * b;
    }
    return {
      data: linearFloatToFloat16(linear),
      width: sw,
      height: sh,
      dataFormat: 'rgba16float',
    };
  }

  private findOrCreatePaintLayer(frame: Frame): { layer: Layer; isNew: boolean } {
    return findOrCreateRetouchPaintLayer(this.baseConfig.layers, frame, this.baseConfig.mode);
  }
}

function clamp01(x: number): number {
  if (!(x > 0)) return 0;
  return x > 1 ? 1 : x;
}
