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
 * CloneStrokeSession — the GPU clone-stroke gesture state machine (Phase 2).
 *
 * PURE: zero GPU device access. Every GPU effect goes through the injected
 * {@link CloneGpuSeam} (the engine's generic GPU-session gate, surfaced
 * through `pixels.session` with the 'sampled-stamp' kind). The session owns exactly the Photoshop-aligned gesture
 * semantics the retired CPU session owned — aligned source offset, arc-length
 * spacing, hardness, ordered stamps, selection confinement, off-canvas skip
 * — and the pen-up commit encode. The per-stamp SOURCE SAMPLING and the
 * source-over ACCUMULATION run on the GPU: each stamp's descriptor goes to
 * the runtime in stroke order, the GPU samples the frozen source window and
 * blends into the working-linear accumulator, and the volatile preview seam
 * carries that accumulator to the RenderGraph (the gpu-texture payload
 * variant — no readback, no per-stamp capture, no pending queue).
 *
 * FROZEN-SOURCE contract (unchanged from the retired CPU surface): the source
 * is a composite of the gesture-start layer subset and cannot contain the
 * in-flight stroke, so the window rendered once at gesture start (full
 * canvas when the device budget allows) is pixel-for-pixel what any lazy
 * capture would have returned. Over-budget devices work in a bounded
 * region window re-rendered on demand (still zero readback).
 *
 * PIXEL DOMAIN LEDGER: the accumulator holds STRAIGHT working-gamut linear
 * light (the commit master's domain, `encodeHighDepthMaster` parity). The
 * pen-up readback packs it verbatim into the f16 master and encodes the
 * sRGB stroke bitmap through the SAME single working→sRGB matrix+TRC encode
 * the CPU flush used — one encode point, unchanged `PaintBakeRequest` shape.
 */

import type { Frame, LocalPolygon } from '@opengpex/editor/core/types';
import type { LayerService } from '@opengpex/editor/core/layer/types';
import type { HighDepthSource } from '@opengpex/editor/core/engine/sources/HighDepthCache';
import type { GpuConfinementMask } from '@opengpex/editor/core/engine/dispatch/SessionedDispatcher';
import type { CloneSourcePlan, CloneIntRect } from './sourcePlan';
import { getConversionMatrix } from '@opengpex/editor/core/color';
import { WORKING_GAMUT, deriveMatrix64 } from '@opengpex/editor/core/color/gamut';
import { linearFloatToFloat16 } from '@opengpex/editor/core/color/float16';
import { encodeTrcForGamut } from '@opengpex/editor/core/color/trc';
import { ArcLengthFollower } from '../shared/follow';
import { findOrCreateRetouchPaintLayer } from '../shared/paintLayer';
import {
  RETOUCH_HARD_SPACING_RATIO,
  RETOUCH_SPACING_RATIO,
  type BakeRequest,
  type Point2D,
  type PreviewEncoding,
  type PreviewFlush,
  type PreviewFlushRect,
  type StrokeSession,
} from '../types';
import { beginCloneStroke, getCloneOriginFor } from './cloneSource';

// The integer canvas-space rectangle (the source window's coverage) moved to
// the planning module where its geometry helpers live; re-exported so the
// session's existing import surface stays unchanged.
export type { CloneIntRect } from './sourcePlan';

/**
 * One landed source window: the retained texture now lives on the engine
 * side (hosted under the opaque `sourceId` until the gesture adopts it),
 * and this binding only records WHERE it covers (canvas space) plus that
 * id transit for `attach`. The session never sees a GPUTexture —
 * re-render landing routes through the engine, which recycles the previous
 * window; an orphaned landing (gesture already gone) is released by the
 * engine too.
 */
export interface CloneSourceBinding {
  /** The opaque id minted by `pixels.render.renderOffscreen`. */
  readonly sourceId: string;
  readonly region: CloneIntRect;
  readonly width: number;
  readonly height: number;
}

/**
 * The engine seam this session drives (the volatile-discipline public exit —
 * the session is GPU-object-free end to end: it only transits opaque string
 * ids into the seam).
 */
export interface CloneGpuSeam {
  /**
   * Freeze: renders the frozen source window covering `rect` (canvas space) and
   * returns the retained-texture binding, or null when the GPU is
   * unavailable (the session degrades to a no-draw stroke, matching the
   * retired CPU capture's failure posture). Never throws on device loss.
   */
  freeze(rect: CloneIntRect): Promise<CloneSourceBinding | null>;
  /** Creates the GPU accumulation host under the gesture's preview id. The
   * setup mirrors the facade's 'sampled-stamp' member (kind included — the seam
   * forwards verbatim). The confinement arrives PRE-RASTERIZED (alpha
   * coverage bytes, canvas space) — the engine uploads them, it never
   * rasterizes. */
  begin(previewId: string, setup: {
    readonly kind: 'sampled-stamp';
    width: number;
    height: number;
    tipFootprint?: Float32Array;
    confinementMask?: GpuConfinementMask;
  }): void;
  /** Adopts a landed binding as the current source window. */
  attach(previewId: string, binding: CloneSourceBinding): void;
  /** Appends stamps in stroke order (engine encodes the GPU passes). */
  append(previewId: string, stamps: readonly CloneStampDesc[]): void;
  /** Pen-up readback of the accumulated straight-linear pixels. */
  read(previewId: string, rect: CloneIntRect): Promise<{ data: Float32Array; width: number; height: number } | null>;
  /**
   * Tears the gesture's GPU resources down (accumulators + adopted source
   * window + registry entry). Idempotent — the cancel/failure/zero-stroke
   * paths call it; the commit path leaves the teardown to the render
   * bridge's handover (which lands on the same idempotent engine end).
   */
  end(previewId: string): void;
  /**
   * Releases a landed binding's hosted texture WITHOUT adopting it — the
   * defensive path for a landing the session can no longer use (superseded).
   * Idempotent.
   */
  releaseSource(sourceId: string): void;
}

/** One ordered stamp the session emits (canvas coordinates). */
export interface CloneStampDesc {
  readonly cx: number;
  readonly cy: number;
  readonly srcX: number;
  readonly srcY: number;
  readonly radius: number;
  readonly hardness: number;
}

export interface CloneSessionConfig {
  readonly brushDiameter: number;
  readonly hardness?: number;
  readonly cloneSource: Point2D;
  readonly cloneFrameId?: string;
  readonly canvasSize: { w: number; h: number };
  readonly layers: LayerService;
  /** The gesture's namespaced preview id (the GPU accumulator's key). */
  readonly previewId: string;
  readonly seam: CloneGpuSeam;
  /** The pure frozen-source plan (mode + region cap) resolved from the GPU
   * diagnostics at construction. */
  readonly sourcePlan: CloneSourcePlan;
  /** Optional tip-footprint weights (reserved wiring; undefined today). */
  readonly tipFootprint?: Float32Array;
  readonly confinement: LocalPolygon | null;
  /**
   * The confinement polygon PRE-RASTERIZED to canvas-space alpha coverage
   * bytes (the factory's even-odd fill). Rides the seam into the engine's
   * setup so the GPU pass can clamp stamps per-pixel; omitted = bbox reject
   * only.
   */
  readonly confinementMask?: GpuConfinementMask;
}

/** Reuse margin grown around a region window so neighboring ticks hit it. */
const REGION_MARGIN = 64;

/** The GPU preview's color identity: the accumulator holds working-gamut
 * linear light directly, so the node's gamut→working conversion is identity. */
const GPU_PREVIEW_ENCODING: PreviewEncoding = { trc: 'linear', gamut: WORKING_GAMUT };

/**
 * Aligned clone-stamp stroke session over a GPU-frozen source. Stamps are
 * emitted per tick IN STROKE ORDER (the follower's arc-length spacing), each
   * one immediately submitted to the GPU accumulator — no source residency
 * queue, no throttle: the frozen window is resident before the first stamp
 * draws, and a re-render (over-budget region mode) briefly buffers points,
 * replaying them head-ordered when it lands.
 */
export class CloneStrokeSession implements StrokeSession {
  private readonly config: CloneSessionConfig;
  private readonly follower: ArcLengthFollower;
  private readonly hard: boolean;
  private readonly radius: number;
  private readonly hardnessFraction: number;
  private strokeStart: Point2D | null = null;
  /**
   * Stroke-fixed INTEGER source offset: `round(cloneSource − strokeStart)`,
   * frozen once at `begin`. Source centers are then `cx + srcOffset` — both
   * terms integers, so `sx − cx` is ONE constant for the whole stroke and the
   * nearest-neighbor source index can never step against the destination
   * lattice while dragging (plan §5.3, the PS-style integer stamp grid).
   */
  private srcOffset: Point2D = { x: 0, y: 0 };
  /**
   * Last EMITTED integer center. A follower emission that rounds onto the
   * same lattice point as its immediate predecessor is skipped: re-stamping
   * the identical patch would re-accumulate rim alpha over itself (source-over
   * builds, unlike the interior which is idempotent). Revisits after other
   * stamps are unaffected — only DIRECT consecutives dedupe.
   */
  private lastStampCenter: { x: number; y: number } | null = null;
  private _version = 0;

  /** The current source window's canvas-space coverage (null until landed). */
  private binding: CloneSourceBinding | null = null;
  /** The in-flight source render (one at a time; lands replay the buffers). */
  private sourceInFlight: Promise<void> | null = null;
  /** The stamp batch interrupted by the in-flight render (order head). */
  private bufferedStamps: CloneStampDesc[] = [];
  /** Points held back while a render is in flight (strict arrival order). */
  private pendingPoints: Point2D[] = [];
  /** A render already came back null (no GPU) — degraded no-draw posture. */
  private degraded = false;

  private dirtyMinX = Infinity;
  private dirtyMinY = Infinity;
  private dirtyMaxX = -Infinity;
  private dirtyMaxY = -Infinity;
  /** Union dirty rect of the flushes not yet consumed by the preview seam. */
  private pendingFlushRect: PreviewFlushRect | null = null;

  readonly previewId: string;
  readonly previewEncoding: PreviewEncoding = GPU_PREVIEW_ENCODING;

  constructor(config: CloneSessionConfig) {
    this.config = config;
    this.previewId = config.previewId;
    this.hard = (config.hardness ?? 75) / 100 >= 0.9;
    this.hardnessFraction = Math.min(1, Math.max(0, (config.hardness ?? 75) / 100));
    this.radius = config.brushDiameter / 2;
    // Incremental GPU source sampling is always 1:1 document pixels.
    const ratio = this.hard ? RETOUCH_HARD_SPACING_RATIO : RETOUCH_SPACING_RATIO;
    this.follower = new ArcLengthFollower(Math.max(1, config.brushDiameter * ratio));
    this.config.seam.begin(config.previewId, {
      kind: 'sampled-stamp',
      width: config.canvasSize.w,
      height: config.canvasSize.h,
      ...(config.tipFootprint ? { tipFootprint: config.tipFootprint } : {}),
      ...(config.confinementMask ? { confinementMask: config.confinementMask } : {}),
    });
  }

  /** Dirty-version counter (the GPU preview payload's dedup version). */
  get version(): number {
    return this._version;
  }

  /**
   * Consume the preview-flush dirty window (the union rect of every appended
   * batch since the last call). The GPU payload carries it for parity with
   * the canvas variant's wire shape; the engine host needs no upload.
   */
  consumePreviewFlush(): PreviewFlush {
    const rect = this.pendingFlushRect;
    this.pendingFlushRect = null;
    return { version: this._version, rect };
  }

  begin(point: Point2D, _pressure: number): void {
    const frameId = this.config.cloneFrameId ?? '';
    beginCloneStroke(frameId, point);
    this.strokeStart = getCloneOriginFor(frameId) ?? { x: point.x, y: point.y };
    // Freeze the integer source offset for the whole stroke (plan §5.3).
    this.srcOffset = {
      x: Math.round(this.config.cloneSource.x - this.strokeStart.x),
      y: Math.round(this.config.cloneSource.y - this.strokeStart.y),
    };
    this.lastStampCenter = null;
    this.follower.reset(point);
    // The origin stamps DIRECTLY (the base-session convention — the follower
    // treats it as the first path point and emits nothing for it).
    this.emitPoint(point);
  }

  move(point: Point2D, _pressure: number, _e: unknown): void {
    this.feed(point);
  }

  /**
   * Pen-up: settle any in-flight source render (replaying what it owed),
   * then ONE readback of the accumulator over the stroke's dirty rect and
   * the unchanged dual-track commit (sRGB stroke bitmap + f16 working-linear
   * master). Null when nothing painted or the GPU session is gone.
   */
  async end(frame: Frame): Promise<BakeRequest | null> {
    if (this.sourceInFlight) {
      await this.sourceInFlight;
    }
    if (this.dirtyMinX > this.dirtyMaxX) return null;

    const sx = Math.max(0, Math.floor(this.dirtyMinX));
    const sy = Math.max(0, Math.floor(this.dirtyMinY));
    const sw = Math.min(this.config.canvasSize.w, Math.ceil(this.dirtyMaxX)) - sx;
    const sh = Math.min(this.config.canvasSize.h, Math.ceil(this.dirtyMaxY)) - sy;
    if (sw <= 0 || sh <= 0) return null;

    const read = await this.config.seam.read(this.previewId, { x: sx, y: sy, w: sw, h: sh });
    if (!read) return null;

    const targetInfo = findOrCreateRetouchPaintLayer(this.config.layers, frame, 'clone');
    // ① sRGB stroke bitmap — the SAME single working→sRGB encode the CPU
    // flush used (one matrix + one TRC), ② f16 working-linear master — the
    // readback packed verbatim (encodeHighDepthMaster's exact domain).
    if (targetInfo.isNew) {
      // Pre-cropped new-layer commit: tight bitmap plus matching strokeOffset
      // hits PaintBakeHandler's verbatim pre-cropped passthrough (the canvas
      // is exactly the dirty rect, like the CPU path's dirty-rect bitmap).
      const tight = this.encodeSrgbCanvas(read.data, read.width, read.height, 0, 0, read.width, read.height);
      const strokeBitmap = await createImageBitmap(tight);
      return {
        type: 'image',
        strokeBitmap,
        strokeOffset: { x: sx, y: sy },
        targetLayer: targetInfo.layer,
        isNewLayer: true,
        canvasSize: this.config.canvasSize,
        strokeDirtyRect: { x: sx, y: sy, w: sw, h: sh },
        highDepthSource: this.encodeHighDepthMaster(read.data, read.width, read.height),
      };
    }

    // Overwrite commit: a FULL-canvas bitmap (the reused layer's composite
    // draw spans the document), pixels only in the dirty rect.
    const full = this.encodeSrgbCanvas(
      read.data, read.width, read.height,
      sx, sy,
      this.config.canvasSize.w, this.config.canvasSize.h,
    );
    const strokeBitmap = await createImageBitmap(full);
    return {
      type: 'image',
      strokeBitmap,
      targetLayer: targetInfo.layer,
      isNewLayer: targetInfo.isNew,
      canvasSize: this.config.canvasSize,
      strokeDirtyRect: {
        x: Math.floor(this.dirtyMinX),
        y: Math.floor(this.dirtyMinY),
        w: Math.ceil(this.dirtyMaxX) - Math.floor(this.dirtyMinX),
        h: Math.ceil(this.dirtyMaxY) - Math.floor(this.dirtyMinY),
      },
    };
  }

  // ── gesture state machine ──────────────────────────────────────────────────

  /** Feeds one path point: follower expansion → ordered stamp batch. */
  private feed(point: Point2D): void {
    // A render in flight (or a degraded/no-GPU session) holds the point
    // back; the landing replay preserves arrival order.
    if (this.sourceInFlight) {
      this.pendingPoints.push(point);
      return;
    }
    const descs: CloneStampDesc[] = [];
    const rects: CloneIntRect[] = [];
    for (const p of this.follower.feed(point)) {
      const desc = this.stampDescAt(p.x, p.y);
      if (!desc) continue;
      descs.push(desc);
      rects.push(this.sampleRectFor(desc.srcX, desc.srcY));
    }
    this.flushBatch(descs, rects);
  }

  /** Emits ONE stamp descriptor for a direct (non-follower) point. */
  private emitPoint(point: Point2D): void {
    if (this.sourceInFlight) {
      this.pendingPoints.push(point);
      return;
    }
    const desc = this.stampDescAt(point.x, point.y);
    if (!desc) return;
    this.flushBatch([desc], [this.sampleRectFor(desc.srcX, desc.srcY)]);
  }

  /**
   * Dispatches one ordered batch. When the source window covers every
   * sample rect the batch goes to the GPU immediately; otherwise the WHOLE
   * batch buffers (source-over order must not interleave with the replay)
   * and one demand render covers the batch's union.
   */
  private flushBatch(descs: CloneStampDesc[], rects: CloneIntRect[]): void {
    if (descs.length === 0) return;
    if (this.degraded) return;
    if (this.binding && rects.every((r) => this.covers(r))) {
      this.submitBatch(descs);
      return;
    }
    this.bufferedStamps.push(...descs);
    this.startSourceRender(rects);
  }

  /** Encodes one batch onto the GPU + advances the dirty/version state. */
  private submitBatch(descs: CloneStampDesc[]): void {
    this.config.seam.append(this.previewId, descs);
    for (const d of descs) {
      const half = Math.ceil(d.radius);
      this.dirtyMinX = Math.min(this.dirtyMinX, Math.max(0, d.cx - half));
      this.dirtyMinY = Math.min(this.dirtyMinY, Math.max(0, d.cy - half));
      this.dirtyMaxX = Math.max(this.dirtyMaxX, Math.min(this.config.canvasSize.w, d.cx + half));
      this.dirtyMaxY = Math.max(this.dirtyMaxY, Math.min(this.config.canvasSize.h, d.cy + half));
    }
    const rect: PreviewFlushRect = {
      x: Math.max(0, Math.floor(this.dirtyMinX)),
      y: Math.max(0, Math.floor(this.dirtyMinY)),
      w: Math.max(0, Math.min(this.config.canvasSize.w, Math.ceil(this.dirtyMaxX)) - Math.max(0, Math.floor(this.dirtyMinX))),
      h: Math.max(0, Math.min(this.config.canvasSize.h, Math.ceil(this.dirtyMaxY)) - Math.max(0, Math.floor(this.dirtyMinY))),
    };
    this.pendingFlushRect = this.pendingFlushRect
      ? unionRect(this.pendingFlushRect, rect)
      : rect;
    this._version++;
  }

  /**
   * One stamp's descriptor, or null when it must not draw: fully outside the
   * canvas' sample reach, or outside the confinement bbox (the GPU coverage
   * texture does the per-pixel clamp; the bbox test is the cheap reject the
   * CPU session also ran before touching any buffer).
   *
   * PS-style integer stamp grid (plan §5.3): the center rounds onto the
   * pixel lattice at EMISSION time for every hardness mode — the follower
   * still accumulates raw float arc length upstream, so sub-pixel slow drags
   * keep feeding it (rounding the input would swallow <0.5px frames). The
   * source center is the rounded destination plus the stroke-fixed integer
   * offset, keeping `sx − cx` one constant integer.
   */
  private stampDescAt(fx: number, fy: number): CloneStampDesc | null {
    if (this.outsideConfinement(fx, fy)) return null;
    const cx = Math.round(fx);
    const cy = Math.round(fy);
    if (
      this.lastStampCenter &&
      this.lastStampCenter.x === cx &&
      this.lastStampCenter.y === cy
    ) {
      return null; // consecutive lattice duplicate — see lastStampCenter
    }
    const sx = cx + this.srcOffset.x;
    const sy = cy + this.srcOffset.y;
    const rect = this.sampleRectFor(sx, sy);
    if (rect.w <= 0 || rect.h <= 0) return null; // sample window entirely off-canvas
    this.lastStampCenter = { x: cx, y: cy };
    return { cx, cy, srcX: sx, srcY: sy, radius: this.radius, hardness: this.hardnessFraction };
  }

  /**
   * The stamp's source window: ONLY the sample square (floored/ceiled onto
   * whole pixels, clamped to the canvas). The destination grid needs no
   * pixels — the kernel (CPU golden and GPU shader alike) clamps against the
   * document canvas, so the window stays a small constant-size ROI no matter
   * how far the landing site sits from the source.
   */
  private sampleRectFor(srcX: number, srcY: number): CloneIntRect {
    const half = Math.ceil(this.radius);
    const x0 = Math.floor(srcX - half);
    const y0 = Math.floor(srcY - half);
    const x1 = Math.ceil(srcX + half);
    const y1 = Math.ceil(srcY + half);
    const x = Math.max(0, x0);
    const y = Math.max(0, y0);
    return {
      x,
      y,
      w: Math.max(0, Math.min(this.config.canvasSize.w, x1) - x),
      h: Math.max(0, Math.min(this.config.canvasSize.h, y1) - y),
    };
  }

  private covers(rect: CloneIntRect): boolean {
    const b = this.binding;
    if (!b) return false;
    return rect.x >= b.region.x
      && rect.y >= b.region.y
      && rect.x + rect.w <= b.region.x + b.region.w
      && rect.y + rect.h <= b.region.y + b.region.h;
  }

  /**
   * Launches the frozen-source render for the batch's union. Fast plan
   * (whole canvas fits the device budget): exactly ONE full-canvas render
   * at gesture start, after which every stamp is always covered. Bounded
   * plan: a demand window grown around the union, capped to the plan's
   * region side. One render in flight at a time; while it runs the gesture
   * buffers points (see {@link feed}).
   */
  private startSourceRender(rects: CloneIntRect[]): void {
    if (this.sourceInFlight) return;
    const plan = this.config.sourcePlan;
    const target = plan.mode === 'full'
      ? { x: 0, y: 0, w: this.config.canvasSize.w, h: this.config.canvasSize.h }
      : growRegionRect(rects, this.config.canvasSize, REGION_MARGIN, plan.maxRegionSide);
    const flight = this.config.seam.freeze(target).then((binding) => {
      if (this.sourceInFlight !== flight) {
        // Session superseded: this landing can never be attached, so its
        // hosted texture must go back now (unreachable today — one flight at
        // a time per session — but the release keeps the invariant local).
        if (binding) this.config.seam.releaseSource(binding.sourceId);
        return;
      }
      this.sourceInFlight = null;
      if (!binding) {
        // No GPU: degrade once — the stroke draws nothing, matching the
        // retired CPU capture's failure posture (no new crash surface).
        this.degraded = true;
        this.bufferedStamps = [];
        this.pendingPoints = [];
        return;
      }
      this.binding = binding;
      this.config.seam.attach(this.previewId, binding);
      // Replay the interrupted batch, then everything held back — strict
      // arrival order (source-over semantics).
      const owed = this.bufferedStamps;
      this.bufferedStamps = [];
      if (owed.length > 0) this.submitBatch(owed);
      const points = this.pendingPoints;
      this.pendingPoints = [];
      for (const p of points) this.feed(p);
    }).catch((err) => {
      if (this.sourceInFlight !== flight) return;
      this.sourceInFlight = null;
      this.degraded = true;
      this.bufferedStamps = [];
      this.pendingPoints = [];
      console.warn('[CloneStrokeSession] source render failed:', err);
    });
    this.sourceInFlight = flight;
  }

  private outsideConfinement(cx: number, cy: number): boolean {
    const conf = this.config.confinement;
    if (!conf) return false;
    const r = conf.rect;
    const radius = this.radius;
    if (cx + radius <= r.x || cx - radius >= r.x + r.w) return true;
    if (cy + radius <= r.y || cy - radius >= r.y + r.h) return true;
    return false;
  }

  // ── commit encode (the single explicit exit) ──────────────────────────────

  /**
   * Encodes straight working-linear pixels into an sRGB-tagged canvas at the
   * requested offset — the flushPreview encode verbatim: one
   * working→sRGB matrix plus the sRGB transfer curve; alpha is coverage
   * (clamp only, no matrix, no TRC). `canvasW/canvasH` size the canvas
   * (tight dirty crop for a new layer, full document for an overwrite).
   */
  private encodeSrgbCanvas(
    linear: Float32Array,
    width: number,
    height: number,
    offsetX: number,
    offsetY: number,
    canvasW: number,
    canvasH: number,
  ): OffscreenCanvas {
    const matrix = getConversionMatrix(WORKING_GAMUT, 'srgb')
      ?? new Float32Array(deriveMatrix64(WORKING_GAMUT, 'srgb'));
    if (!matrix) {
      throw new Error(`[CloneStrokeSession] No conversion matrix ${WORKING_GAMUT}→srgb`);
    }
    const encode = encodeTrcForGamut('srgb');
    const canvas = new OffscreenCanvas(canvasW, canvasH);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('[CloneStrokeSession] Failed to get 2D context');
    const img = ctx.createImageData(width, height);
    const out = img.data;
    const m0 = matrix[0], m1 = matrix[1], m2 = matrix[2];
    const m3 = matrix[3], m4 = matrix[4], m5 = matrix[5];
    const m6 = matrix[6], m7 = matrix[7], m8 = matrix[8];
    for (let i = 0, j = 0; i < linear.length; i += 4, j += 4) {
      const lr = linear[i], lg = linear[i + 1], lb = linear[i + 2];
      out[j] = encode(clamp01(m0 * lr + m1 * lg + m2 * lb)) * 255;
      out[j + 1] = encode(clamp01(m3 * lr + m4 * lg + m5 * lb)) * 255;
      out[j + 2] = encode(clamp01(m6 * lr + m7 * lg + m8 * lb)) * 255;
      out[j + 3] = clamp01(linear[i + 3]) * 255;
    }
    ctx.putImageData(img, offsetX, offsetY);
    return canvas;
  }

  /**
   * Packs the readback verbatim into the working-gamut rgba16float master —
   * the accumulator IS working-gamut straight linear, so there is no matrix
   * hop in either direction (the CPU master's exact domain).
   */
  private encodeHighDepthMaster(linear: Float32Array, width: number, height: number): HighDepthSource {
    return {
      data: linearFloatToFloat16(linear),
      width,
      height,
      dataFormat: 'rgba16float',
    };
  }
}

function clamp01(x: number): number {
  if (!(x > 0)) return 0;
  return x > 1 ? 1 : x;
}

function unionRect(a: PreviewFlushRect, b: PreviewFlushRect): PreviewFlushRect {
  const x0 = Math.min(a.x, b.x);
  const y0 = Math.min(a.y, b.y);
  const x1 = Math.max(a.x + a.w, b.x + b.w);
  const y1 = Math.max(a.y + a.h, b.y + b.h);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** Grows a union of rects by `margin`, clamps to the canvas, and caps each
 * axis at `maxSide` (re-centered on the union) — the bounded source plan's
 * demand window. Pure. */
function growRegionRect(
  rects: readonly CloneIntRect[],
  canvas: { w: number; h: number },
  margin: number,
  maxSide: number,
): CloneIntRect {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const r of rects) {
    x0 = Math.min(x0, r.x);
    y0 = Math.min(y0, r.y);
    x1 = Math.max(x1, r.x + r.w);
    y1 = Math.max(y1, r.y + r.h);
  }
  if (x0 === Infinity) return { x: 0, y: 0, w: 0, h: 0 };
  const grow = (lo: number, hi: number, limit: number): [number, number] => {
    const l = Math.max(0, Math.floor(lo - margin));
    const hRaw = Math.min(limit, Math.ceil(hi + margin));
    let w = Math.max(0, hRaw - l);
    if (w > maxSide) {
      const center = l + w / 2;
      const nl = Math.max(0, Math.min(limit - maxSide, Math.round(center - maxSide / 2)));
      w = Math.min(maxSide, limit - nl);
      return [nl, w];
    }
    return [l, w];
  };
  const [x, w] = grow(x0, x1, canvas.w);
  const [y, h] = grow(y0, y1, canvas.h);
  return { x, y, w, h };
}
