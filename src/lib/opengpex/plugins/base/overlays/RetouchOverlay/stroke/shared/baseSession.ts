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
 *
 * PIXEL DOMAIN LEDGER (one buffer domain, explicit encodes at every seam):
 * - The tile buffer is STRAIGHT LINEAR-LIGHT pixels in the ENGINE WORKING
 *   gamut. Every producer lands patches here through its exit decode:
 *   perceptual-encoded kernel output goes through
 *   `decodePerceptualPatch` (clamp01 → source-proxy TRC decode →
 *   proxy→working matrix); linear-passthrough kernels (clone) copy already
 *   working-linear values and blend with no decode at all.
 * - The preview canvas is an sRGB-tagged 8-bit raster and the stroke bitmap
 *   committed from it must stay in that SAME encoding, because the overwrite
 *   composite drawImages the bitmap into a document-proxy-tagged context
 *   (letting the browser perform exactly that one conversion) and the paint
 *   bake encodes it verbatim into the layer's 8-bit product. `flushPreview`
 *   therefore performs the single explicit encode: working-linear →
 *   matrix(WORKING→sRGB) → sRGB transfer curve → 0..255 bytes.
 * - The f16 master for new-layer commits is WORKING-gamut linear naked
 *   pixels, so it is the buffer read back verbatim and half-float packed —
 *   no matrix hop in either direction.
 */

import type { Frame, InteractionEvent, GamutId, Layer, LocalPolygon } from '@opengpex/editor/core/types';
import type { LayerService } from '@opengpex/editor/core/layer/types';
import type { HighDepthSource } from '@opengpex/editor/core/engine/sources/HighDepthCache';
import { getConversionMatrix } from '@opengpex/editor/core/color';
import { WORKING_GAMUT, deriveMatrix64 } from '@opengpex/editor/core/color/gamut';
import { linearFloatToFloat16 } from '@opengpex/editor/core/color/float16';
import { decodeTrcForGamut, encodeTrcForGamut } from '@opengpex/editor/core/color/trc';
import type { ArcLengthFollower } from './follow';
import { TiledFloatBuffer, TILE_SIZE, type FloatPatch } from './tiledBuffer';
import type { BakeRequest, PaintBakeRequest, Point2D, PreviewEncoding, PreviewFlush, PreviewFlushRect, RetouchMode, StrokeSession } from '../types';
import { findOrCreateRetouchPaintLayer } from './paintLayer';

export interface BaseTiledSessionConfig {
  readonly mode: RetouchMode;
  readonly canvasSize: { w: number; h: number };
  readonly layers: LayerService;
  sampleScale: number;
}

/**
 * The captured source window a stroke session samples from — the kernel
 * entry contract: straight alpha, transfer-encoded (perceptual) pixels in
 * `sourceGamut`, scaled 0..255.
 * - u8 storage: an 8-bit document's already-encoded bytes (`sampleImageData`
 *   product, proxy-folded gamut) — they feed the kernel VERBATIM; applying
 *   another entry encode would double-apply the curve.
 * - f32 storage: a high-depth document's full-precision producer encode
 *   (native document gamut, no byte floor). Same numeric scale and gate
 *   semantics, so kernels are storage-type agnostic.
 */
export interface RetouchSourceWindow {
  data: Uint8ClampedArray | Uint8Array | Float32Array;
  width: number;
  height: number;
  /** Gamut the window's TRC encoding targets ('srgb' | 'display-p3' for u8
   * proxy-folded windows; the native document gamut for f32 windows). */
  sourceGamut: GamutId;
}

/** Normalizes a legacy ImageData-like capture product into a source window
 * (its colorSpace tag is the proxy-folded encoding gamut). */
function normalizeSourceWindow(source: RetouchSourceWindow | ImageData): RetouchSourceWindow {
  if ('sourceGamut' in source) return source;
  return {
    data: source.data,
    width: source.width,
    height: source.height,
    sourceGamut: source.colorSpace === 'display-p3' ? 'display-p3' : 'srgb',
  };
}

/**
 * The preview canvas (and thus every committed stroke bitmap) keeps the
 * default sRGB canvas tag, so the preview encode must target exactly this
 * gamut: the bitmap's bytes must genuinely match their tag, because the
 * overwrite composite drawImages the sRGB-tagged bitmap into the document
 * proxy gamut's context — that browser conversion is the intended single
 * hop — and decode there inverts it. Encoding document-proxy bytes under an
 * sRGB tag (the historical behaviour) is what made wide-gamut overlays shift.
 */
const PREVIEW_GAMUT: GamutId = 'srgb';

/**
 * The preview canvas' color identity — the session's SINGLE encoding
 * authority, exposed verbatim through `previewEncoding`. Both consumers of
 * the same canvas bytes derive from this one declaration:
 *   • the GPU volatile preview seam tags its node from it (the resident
 *     texture is `rgba8unorm-srgb`, so the hardware sampler performs this
 *     TRC decode and the node's shader-side trc is 'linear' — that mapping
 *     lives at the assembly site, documented there);
 *   • the commit path's decode of the stroke bitmap inverts exactly this
 *     encode (sRGB transfer curve, `PREVIEW_GAMUT` chromaticities).
 * Nothing else may hard-code a second assumption about these bytes.
 */
const PREVIEW_ENCODING: PreviewEncoding = { trc: 'srgb-trc', gamut: PREVIEW_GAMUT };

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

  protected sourceWindow: RetouchSourceWindow | null = null;
  /**
   * Gamut the captured source window is TRC-encoded in. Exit decodes convert
   * FROM this gamut into the working space; set once the source lands,
   * defaults to 'srgb' before that.
   */
  protected sourceGamut: GamutId = 'srgb';
  protected sourceReady: Promise<void>;

  protected dirtyMinX = Infinity;
  protected dirtyMinY = Infinity;
  protected dirtyMaxX = -Infinity;
  protected dirtyMaxY = -Infinity;

  private readonly baseConfig: BaseTiledSessionConfig;
  private bufferedPoints: Array<{ x: number; y: number }> = [];
  private confinementMask: Uint8Array | null = null;
  private _version = 0;
  /**
   * Union dirty rect of the preview flushes that have not been consumed by
   * the GPU preview seam yet (canvas pixels). Accumulated by `flushPreview`,
   * consumed (and cleared) by `consumePreviewFlush` — so a clone's deferred
   * draw landing outside the begin/move call stack still reaches the next
   * published payload instead of silently lagging behind.
   */
  private pendingFlushRect: PreviewFlushRect | null = null;

  get previewCanvas(): OffscreenCanvas { return this.canvas; }
  get version(): number { return this._version; }
  get previewEncoding(): PreviewEncoding { return PREVIEW_ENCODING; }

  /**
   * Consume the preview-flush dirty window: the union rect of every flush
   * since the last call plus the current version. The gesture loop publishes
   * a volatile preview payload from this after every move/end, so the engine
   * uploads exactly the fresh pixels per frame (the FIRST publish of a
   * gesture carries no rect and uploads the full canvas).
   */
  consumePreviewFlush(): PreviewFlush {
    const rect = this.pendingFlushRect;
    this.pendingFlushRect = null;
    return { version: this._version, rect };
  }

  /**
   * Bumps the dirty-version counter and repaints the preview from the tile
   * buffer's dirty set — the deferred-draw seam for subclasses whose stamps
   * land OUTSIDE the begin/move call stack (clone's ordered queue drains
   * asynchronously when ROI captures land; without this the deferred pixels
   * would sit in the buffer until the next pointer move).
   */
  protected refreshAfterDeferredDraw(): void {
    this.flushPreview();
    this._version++;
  }

  constructor(
    baseConfig: BaseTiledSessionConfig,
    compositePromise: Promise<RetouchSourceWindow | ImageData | null>,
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
    ]).then(([captured]) => {
      // A null capture means the session owns its source readiness some other
      // way (clone's per-rect ROI surface) — no global window, no replay.
      if (captured) {
        this.sourceWindow = normalizeSourceWindow(captured);
        this.sourceGamut = this.sourceWindow.sourceGamut;
        if (this.baseConfig.canvasSize.w > 0) {
          this.baseConfig.sampleScale = this.sourceWindow.width / this.baseConfig.canvasSize.w;
        }
      }

      if (this.sourceWindow && this.bufferedPoints.length > 0) {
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

  /**
   * Whether stamps can run NOW. The default is the global source-window gate
   * (buffer early stamps, replay them in order once the capture lands).
   * Sessions that manage source readiness per stamp (clone's ROI surface)
   * override this to `true` and keep their own ordered queue.
   */
  protected isSourceReady(): boolean {
    return this.sourceWindow !== null;
  }

  /**
   * One stamp landing. `arc` is the stamp's cumulative path arc length when
   * the follower placed it (undefined for the gesture's origin stamp and for
   * follower-less sessions) — consumers that need arc-position stroke
   * properties (the heal chapters' effective radius) read it.
   */
  protected abstract stampAt(cx: number, cy: number, arc?: number): void;

  begin(point: Point2D, _pressure: number): void {
    this.onBeforeBegin(point);
    this.follower?.reset(point);
    if (this.isSourceReady()) {
      this.stampAt(point.x, point.y);
      this.flushPreview();
    } else {
      this.bufferedPoints.push({ x: point.x, y: point.y });
    }
    this._version++;
  }

  move(point: Point2D, _pressure: number, _e: InteractionEvent): void {
    if (this.isSourceReady()) {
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
        this.stampAt(p.x, p.y, p.arc);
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
    // Single explicit encode: the buffer is working-gamut linear, the preview
    // canvas (and every stroke bitmap produced from it) is an sRGB-tagged
    // 8-bit raster, so the exit must land exactly that encoding — one
    // working→sRGB matrix plus the sRGB transfer curve. Reusing the matrix
    // object across tiles keeps a drag-sized flush allocation-free.
    const matrix = getConversionMatrix(WORKING_GAMUT, PREVIEW_GAMUT);
    if (!matrix) {
      throw new Error(`[RetouchStrokeSession] No conversion matrix ${WORKING_GAMUT}→${PREVIEW_GAMUT}`);
    }
    const encode = encodeTrcForGamut(PREVIEW_GAMUT);
    const m0 = matrix[0], m1 = matrix[1], m2 = matrix[2];
    const m3 = matrix[3], m4 = matrix[4], m5 = matrix[5];
    const m6 = matrix[6], m7 = matrix[7], m8 = matrix[8];
    this.buffer.consumeDirtyTiles(({ tile, tileX, tileY, rect }) => {
      const rw = rect.x1 - rect.x0;
      const rh = rect.y1 - rect.y0;
      if (rw <= 0 || rh <= 0) return;
      // Union this tile's painted rect into the pending flush window (the
      // GPU preview seam consumes it per published payload).
      const wx = tileX + rect.x0;
      const wy = tileY + rect.y0;
      if (this.pendingFlushRect) {
        const p = this.pendingFlushRect;
        const x0 = Math.min(p.x, wx);
        const y0 = Math.min(p.y, wy);
        const x1 = Math.max(p.x + p.w, wx + rw);
        const y1 = Math.max(p.y + p.h, wy + rh);
        this.pendingFlushRect = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
      } else {
        this.pendingFlushRect = { x: wx, y: wy, w: rw, h: rh };
      }
      const img = new ImageData(new Uint8ClampedArray(rw * rh * 4), rw, rh);
      const out = img.data;
      for (let y = 0; y < rh; y++) {
        for (let x = 0; x < rw; x++) {
          const si = ((rect.y0 + y) * TILE_SIZE + (rect.x0 + x)) * 4;
          const di = (y * rw + x) * 4;
          const lr = tile[si], lg = tile[si + 1], lb = tile[si + 2];
          out[di] = encode(clamp01(m0 * lr + m1 * lg + m2 * lb)) * 255;
          out[di + 1] = encode(clamp01(m3 * lr + m4 * lg + m5 * lb)) * 255;
          out[di + 2] = encode(clamp01(m6 * lr + m7 * lg + m8 * lb)) * 255;
          // Alpha is coverage, not light — clamp only, no matrix, no TRC.
          out[di + 3] = clamp01(tile[si + 3]) * 255;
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

  /**
   * The exit decode for PERCEPTUAL-domain kernel output (the heal sandwich's
   * exit leg): straight transfer-encoded 0..255-scale pixels in
   * `sourceGamut` become straight linear-light pixels in the working gamut:
   *
   *     clamp01(v/255) → source TRC decode → source→working matrix
   *
   * `clamp01` owns the value clamp the kernel's old u8 container used to
   * provide (its round was the 8-bit floor this contract removed — values
   * stay float end to end). Alpha is coverage: clamp only, no TRC, no matrix.
   */
  protected static decodePerceptualPatch(data: Float32Array, size: number, sourceGamut: GamutId): FloatPatch {
    // The kernel patch alpha is already straight coverage in 0..1.
    return {
      data: decodePerceptualRgba(data, sourceGamut, 1),
      size,
    };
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
   * The tiled buffer already holds straight LINEAR pixels in the engine
   * working gamut — every producer's exit decode lands them there — so the
   * master is the rect read back verbatim and half-float packed. No gamut
   * matrix hop in either direction: the historical proxy-linear buffer
   * (which needed a proxy→working lift here, and whose preview/master pair
   * could disagree for wide-gamut documents) no longer exists.
   */
  private encodeHighDepthMaster(sx: number, sy: number, sw: number, sh: number): HighDepthSource {
    const linear = this.buffer.readRect(sx, sy, sw, sh);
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

/**
 * Shared per-pixel exit ledger for transfer-encoded RGBA buffers (any length
 * that is a multiple of 4): `clamp01(v/255) → proxy TRC decode →
 * proxy→working matrix`. RGB always arrives in the perceptual 0..255 scale;
 * `alphaScale` converts the incoming alpha to coverage (1 for kernel patches,
 * which emit 0..1 directly; 1/255 for captured u8 source windows). Pure and
 * allocation-light; both the per-patch heal exit and the whole-window clone
 * producer run this so there is exactly ONE definition of the
 * perceptual→working conversion.
 */
function decodePerceptualRgba(data: Float32Array, sourceGamut: GamutId, alphaScale: number): Float32Array {
  const decode = decodeTrcForGamut(sourceGamut);
  // rec2020 pairs have no f32 registry key (see the MATRIX_REGISTRY note);
  // derive at f64 precision for that one gamut, everything else hits the registry.
  const matrix = getConversionMatrix(sourceGamut, WORKING_GAMUT)
    ?? new Float32Array(deriveMatrix64(sourceGamut, WORKING_GAMUT));
  if (!matrix) {
    throw new Error(`[RetouchStrokeSession] No conversion matrix ${sourceGamut}→${WORKING_GAMUT}`);
  }
  const out = new Float32Array(data.length);
  for (let i = 0; i < out.length; i += 4) {
    const lr = decode(clamp01(data[i] / 255));
    const lg = decode(clamp01(data[i + 1] / 255));
    const lb = decode(clamp01(data[i + 2] / 255));
    out[i] = matrix[0] * lr + matrix[1] * lg + matrix[2] * lb;
    out[i + 1] = matrix[3] * lr + matrix[4] * lg + matrix[5] * lb;
    out[i + 2] = matrix[6] * lr + matrix[7] * lg + matrix[8] * lb;
    out[i + 3] = clamp01(data[i + 3] * alphaScale);
  }
  return out;
}
