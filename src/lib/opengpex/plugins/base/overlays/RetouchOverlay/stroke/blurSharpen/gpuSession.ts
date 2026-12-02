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
 * gpuSession.ts — GPU blur/sharpen STROKE SESSION wrapper.
 *
 * ROLE: adapts the engine's `RetouchStampSessionHandle` (a GPU stamp batch
 * state machine, created per stroke by `pixels.render.createRetouchStampSession`)
 * to the overlay's generic `StrokeSession` interface, so the interaction layer
 * and the preview/commit plumbing stay track-agnostic.
 *
 * SAME-FRAME COALESCING: pointer events arrive faster than frames. `stamp()`
 * only queues descriptors inside the handle; the flush (ONE GPU submission for
 * N queued stamps) happens at most once per animation frame, driven by the
 * preview throttle. A fast drag with a small brush therefore costs one
 * submission per frame no matter how many pointermove events landed.
 *
 * LIVE PREVIEW: the throttle performs at most one `readbackBox` per frame —
 * the accumulated dirty union box, projected into an 8-bit OffscreenCanvas
 * overlay (clear + draw, so alpha never double-composites). `end()` does the
 * precise final readback of the exact dirty box and returns the same
 * PaintBakeRequest shape as the CPU track.
 *
 * FALLBACK: the handle promise may resolve null (no WebGPU, or a misaligned
 * capture base). In that case this wrapper hands the stroke to a caller
 * supplied CPU session factory and replays every buffered point, so the
 * fallback is silent and behaviorally identical to a CPU-first session.
 *
 * TESTABILITY: every timing-dependent input is injected. The frame scheduler
 * is a `scheduleTick` callback (defaults to requestAnimationFrame); tests
 * drive ticks manually. The handle is an interface; tests supply fakes that
 * record stamp/readback/dispose calls. No real WebGPU is touched.
 */

import type { Frame, InteractionEvent, LocalPolygon } from '@opengpex/editor/core/types';
import type { LayerService } from '@opengpex/editor/core/layer/types';
import type {
  RetouchStampDesc,
  RetouchStampSessionHandle,
  StampFootprintGrid,
} from '@opengpex/editor/core/types/services';
import { ArcLengthFollower } from '../shared/follow';
import { findOrCreateRetouchPaintLayer } from '../shared/paintLayer';
import { RETOUCH_SPACING_RATIO, type Point2D, type StrokeSession } from '../types';
import type { BakeRequest } from '../types';

/** Gaussian reach for preview/dirty margins: ceil(3 sigma), capped like the GPU kernel. */
const MAX_GPU_GAUSS_RADIUS = 60;

function gaussianReach(sigma: number): number {
  if (!(sigma > 0) || !Number.isFinite(sigma)) return 0;
  return Math.min(MAX_GPU_GAUSS_RADIUS, Math.ceil(3 * sigma));
}

/**
 * Frame-budget preview throttle: coalesces any number of `request()` calls
 * between two frame ticks into AT MOST ONE executed unit of work per tick.
 * Re-entrant requests that arrive while the work is in flight stay pending
 * and run on the NEXT tick (never two readbacks in one frame).
 */
export class FramePreviewThrottle {
  private pending = false;
  private running = false;

  /** Arm one unit of work for the next frame tick (idempotent). */
  request(): void {
    this.pending = true;
  }

  /** True while a work unit is executing (a new request re-arms the next tick). */
  get busy(): boolean {
    return this.running;
  }

  get hasPending(): boolean {
    return this.pending;
  }

  /**
   * One animation-frame tick. Runs the injected work at most once; tests
   * call this directly instead of a real rAF loop.
   */
  async tick(work: () => Promise<void>): Promise<void> {
    if (!this.pending || this.running) return;
    this.pending = false;
    this.running = true;
    try {
      await work();
    } finally {
      this.running = false;
    }
  }
}

/** Schedules a repeating frame callback; returns the cancel function. */
export type FrameScheduler = (onTick: () => void) => () => void;

/** Default scheduler: a requestAnimationFrame loop. */
function rafScheduler(onTick: () => void): () => void {
  let stopped = false;
  const loop = () => {
    if (stopped) return;
    onTick();
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
  return () => {
    stopped = true;
  };
}

/** Construction parameters of {@link RetouchGpuStrokeSession}. */
export interface RetouchGpuStrokeSessionParams {
  /** Brush diameter in canvas px (the stamp radius is half of it). */
  readonly brushDiameter: number;
  /** Blur Gaussian sigma in canvas px (ignored by sharpen; passed through for dirty margins). */
  readonly sigma: number;
  /** Effect strength in [0,1]. */
  readonly strength: number;
  /** Feather plateau fraction in [0,1] (default 0.75). */
  readonly hardness?: number;
  /** Stamp mode. */
  readonly mode: 'blur' | 'sharpen';
  readonly canvasSize: { readonly w: number; readonly h: number };
  /** Layer service — shared paint-layer resolution for the end() bake. */
  readonly layers: LayerService;
  /** Texture-tip footprint grid (pre-validated at the factory; the handle re-guards). */
  readonly footprintGrid?: StampFootprintGrid;
  /**
   * Frozen selection confinement rect (canvas coords). When present the
   * factory never routes to this session (the GPU batch has no mask pass, so
   * confinement strokes stay on the CPU track); kept for dirty-rect clamping
   * completeness.
   */
  readonly confinementRect?: LocalPolygon | null;
  /**
   * The GPU handle (resolves after the capture base upload). Null resolution
   * triggers the silent CPU fallback via {@link cpuFallback}.
   */
  readonly handlePromise: Promise<RetouchStampSessionHandle | null>;
  /** Builds the replacement CPU session when the GPU handle is unavailable. */
  readonly cpuFallback: () => StrokeSession | null;
  /** Frame scheduler injection (defaults to requestAnimationFrame). */
  readonly scheduleTick?: FrameScheduler;
}

/**
 * GPU blur/sharpen stroke session. See the module doc for the coalescing,
 * preview and fallback contracts.
 */
export class RetouchGpuStrokeSession implements StrokeSession {
  private readonly params: RetouchGpuStrokeSessionParams;
  private readonly overlay: OffscreenCanvas;
  private readonly overlayCtx: OffscreenCanvasRenderingContext2D | null;
  private readonly follower: ArcLengthFollower;
  private readonly throttle = new FramePreviewThrottle();
  private readonly buffered: Array<{ point: Point2D; kind: 'begin' | 'move' }> = [];

  private cpu: StrokeSession | null = null;
  private handle: RetouchStampSessionHandle | null = null;
  private ready = false;
  private cancelTicks: (() => void) | null = null;
  private ended = false;
  private disposed = false;
  private _version = 0;

  /** Stroke dirty union (canvas coords, expanded per stamp by the kernel reach). */
  private dirtyMinX = Infinity;
  private dirtyMinY = Infinity;
  private dirtyMaxX = -Infinity;
  private dirtyMaxY = -Infinity;

  get previewCanvas(): OffscreenCanvas {
    return this.cpu ? this.cpu.previewCanvas : this.overlay;
  }

  get version(): number {
    return this.cpu ? this.cpu.version : this._version;
  }

  constructor(params: RetouchGpuStrokeSessionParams) {
    this.params = params;
    this.overlay = new OffscreenCanvas(params.canvasSize.w, params.canvasSize.h);
    this.overlayCtx = this.overlay.getContext('2d');
    const spacing = Math.max(1, params.brushDiameter * RETOUCH_SPACING_RATIO);
    this.follower = new ArcLengthFollower(spacing);
    // Kick the handle resolution; buffered points replay on either branch.
    // Even if end() has already been called while capture was in flight,
    // end() awaits handlePromise and needs handle + buffered points replayed.
    params.handlePromise.then(handle => {
      if (this.disposed) {
        handle?.dispose();
        return;
      }
      if (!handle) {
        this.switchToCpu();
        return;
      }
      this.handle = handle;
      this.ready = true;
      this.replayBuffered();
    }).catch(() => {
      if (!this.disposed) this.switchToCpu();
    });
  }

  // ─── StrokeSession ────────────────────────────────────────────────────────

  begin(point: Point2D, pressure: number): void {
    if (this.cpu) {
      this.cpu.begin(point, pressure);
      return;
    }
    this.follower.reset(point);
    if (this.ready) {
      this.queueStamp(point.x, point.y);
      this.requestPreview();
    } else {
      this.buffered.push({ point: { x: point.x, y: point.y }, kind: 'begin' });
    }
    this._version++;
  }

  move(point: Point2D, pressure: number, _e?: unknown): void {
    if (this.cpu) {
      this.cpu.move(point, pressure, _e as never);
      return;
    }
    if (this.ready) {
      for (const p of this.follower.feed(point)) {
        this.queueStamp(p.x, p.y);
      }
      this.requestPreview();
    } else {
      this.buffered.push({ point: { x: point.x, y: point.y }, kind: 'move' });
    }
    this._version++;
  }

  async end(frame: Frame): Promise<BakeRequest | null> {
    this.ended = true;
    if (this.cpu) {
      return this.cpu.end(frame);
    }
    this.stopTicks();
    // Drain one last frame of pending stamps, then the precise final readback.
    await this.params.handlePromise.catch(() => null);
    const fallbackCpu = this.cpu as StrokeSession | null;
    if (fallbackCpu) {
      return fallbackCpu.end(frame);
    }
    const handle = this.handle;
    if (!handle || this.dirtyMinX > this.dirtyMaxX) {
      handle?.dispose();
      return null;
    }
    const box = this.clampBox(this.dirtyMinX, this.dirtyMinY, this.dirtyMaxX, this.dirtyMaxY);
    let bitmap: ImageBitmap;
    try {
      const out = await handle.readbackBox(box);
      bitmap = out.bitmap;
      const targetInfo = findOrCreateRetouchPaintLayer(this.params.layers, frame, this.params.mode);
      const request: BakeRequest = {
        type: 'image',
        strokeBitmap: bitmap,
        // The bitmap IS the box-sized product: the offset must name the box
        // origin so the Worker's pre-cropped passthrough branch accepts it
        // verbatim (a stroke away from the top-left corner would otherwise be
        // drawn at (0,0) — misplaced — instead of passing through).
        strokeOffset: { x: box.x, y: box.y },
        targetLayer: targetInfo.layer,
        isNewLayer: targetInfo.isNew,
        canvasSize: { w: this.params.canvasSize.w, h: this.params.canvasSize.h },
        strokeDirtyRect: box,
        ...(out.highDepthSource ? { highDepthSource: out.highDepthSource } : {}),
      };
      return request;
    } finally {
      // Every session texture is destroyed the moment the stroke finishes —
      // success, empty stroke, or readback failure.
      handle.dispose();
    }
  }

  /** Cancels the stroke and destroys every GPU texture immediately. Idempotent. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.ended = true;
    this.stopTicks();
    this.handle?.dispose();
    this.handle = null;
    this.buffered.length = 0;
    // An already-fallen-back CPU session owns its own cleanup; nothing to do.
  }

  // ─── GPU stamp path ───────────────────────────────────────────────────────

  /**
   * Queues one stamp descriptor. Geometry is CANVAS texel space: the stamp box
   * is the brush disk's bounding square, and the dirty union expands by the
   * Gaussian reach so preview/final readbacks never clip a filtered rim.
   */
  private queueStamp(cx: number, cy: number): void {
    if (!this.handle) return;
    const radius = this.params.brushDiameter / 2;
    const reach = gaussianReach(this.params.mode === 'sharpen' ? 2.5 : this.params.sigma);
    const desc: RetouchStampDesc = {
      cx,
      cy,
      box: { x: cx - radius, y: cy - radius, w: radius * 2, h: radius * 2 },
      radius,
      sigma: this.params.sigma,
      mode: this.params.mode,
      strength: this.params.strength,
      ...(this.params.hardness !== undefined ? { hardness: this.params.hardness } : {}),
      ...(this.params.footprintGrid ? { footprintGrid: this.params.footprintGrid } : {}),
    };
    this.handle.stamp(desc);
    this.dirtyMinX = Math.min(this.dirtyMinX, cx - radius - reach);
    this.dirtyMinY = Math.min(this.dirtyMinY, cy - radius - reach);
    this.dirtyMaxX = Math.max(this.dirtyMaxX, cx + radius + reach);
    this.dirtyMaxY = Math.max(this.dirtyMaxY, cy + radius + reach);
  }

  private requestPreview(): void {
    this.throttle.request();
    if (!this.cancelTicks) {
      this.cancelTicks = (this.params.scheduleTick ?? rafScheduler)(() => {
        void this.previewTick();
      });
    }
  }

  private stopTicks(): void {
    this.cancelTicks?.();
    this.cancelTicks = null;
  }

  /**
   * One frame tick: AT MOST ONE readback. The box is the accumulated dirty
   * union (it covers every stamp so far), so the overlay can be fully cleared
   * and redrawn without double-compositing alpha.
   */
  private async previewTick(): Promise<void> {
    await this.throttle.tick(async () => {
      const handle = this.handle;
      if (!handle || this.disposed || this.ended) return;
      if (this.dirtyMinX > this.dirtyMaxX) return;
      const box = this.clampBox(this.dirtyMinX, this.dirtyMinY, this.dirtyMaxX, this.dirtyMaxY);
      const out = await handle.readbackBox(box);
      if (this.disposed || this.ended) return;
      const ctx = this.overlayCtx;
      if (!ctx) return;
      ctx.clearRect(0, 0, this.params.canvasSize.w, this.params.canvasSize.h);
      ctx.drawImage(out.bitmap, box.x, box.y);
      this._version++;
    });
  }

  private clampBox(
    minX: number, minY: number, maxX: number, maxY: number,
  ): { x: number; y: number; w: number; h: number } {
    const x0 = Math.max(0, Math.floor(minX));
    const y0 = Math.max(0, Math.floor(minY));
    const x1 = Math.min(this.params.canvasSize.w, Math.ceil(maxX));
    const y1 = Math.min(this.params.canvasSize.h, Math.ceil(maxY));
    return { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) };
  }

  // ─── CPU fallback ─────────────────────────────────────────────────────────

  /**
   * Silent fallback: build the CPU session and replay every buffered point
   * through it, so the stroke continues exactly as a CPU-first session would.
   */
  private switchToCpu(): void {
    if (this.disposed || this.cpu) return;
    this.stopTicks();
    const cpu = this.params.cpuFallback();
    if (!cpu) return;
    this.cpu = cpu;
    // The fallback replays the buffered points in order (begin first).
    let began = false;
    for (const { point, kind } of this.buffered) {
      if (kind === 'begin' && !began) {
        cpu.begin(point, 0.5);
        began = true;
      } else {
        if (!began) {
          cpu.begin(point, 0.5);
          began = true;
        } else {
          // The CPU session ignores the interaction event; the replay has none.
          cpu.move(point, 0.5, undefined as unknown as InteractionEvent);
        }
      }
    }
    this.buffered.length = 0;
  }

  private replayBuffered(): void {
    if (this.buffered.length === 0) return;
    for (const { point, kind } of this.buffered) {
      if (kind === 'begin') {
        this.follower.reset(point);
        this.queueStamp(point.x, point.y);
      } else {
        for (const p of this.follower.feed(point)) {
          this.queueStamp(p.x, p.y);
        }
      }
    }
    this.buffered.length = 0;
    if (!this.ended) {
      this.requestPreview();
    }
  }
}

/** Type guard for routing goldens: is this session the GPU wrapper? */
export function isRetouchGpuStrokeSession(s: StrokeSession | null): s is RetouchGpuStrokeSession {
  return s instanceof RetouchGpuStrokeSession;
}
