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
 * chapterAtlas.ts — heal's PER-CHAPTER isolated coverage supply.
 *
 * WHY NOT THE WHOLE-STROKE COVERAGE: `healStamp` is a per-chapter solver.
 * Each invocation treats `cov > 0` as its unknowns and the uncovered ring
 * around that shape as the Dirichlet boundary, then re-injects the
 * surrounding band's texture as a sigma-scaled grain field measured from
 * that band. Feeding it the whole stroke's accumulated coverage merges
 * every neighbor stamp into the solve — earlier chapters' trails truncate
 * the boundary ring mid-window and corrupt the band statistics one
 * chapter's grain is measured from, which reads on the device as smeared,
 * wrongly-scaled texture along the drag. The solve math is not the
 * problem; the SHAPE it is fed is.
 *
 * THE SUPPLY SHAPE: every heal stamp (a chapter) gets its OWN isolated
 * impression — one single-stamp payload of the retouch slot's brush,
 * rendered into a dedicated ATLAS SLOT of the gesture's `'coverage-source'`
 * session texture. The slot is zero-filled before its draw and its
 * neighbors sit behind a gutter, so a slot's readback patch contains
 * exactly one stamp's coverage: no earlier chapters' trails, no siblings
 * from the same flight. The session then consumes the patch exactly like
 * the historical parametric disk (solve -> blend), keeping the chained
 * composite semantics byte-for-byte.
 *
 * FLIGHT DISCIPLINE (the readback budget, mirrored from CoverageFeed): at
 * most ONE readback in flight; while one is outstanding further queued
 * chapters coalesce and the next flight covers them. A flight packs up to
 * `maxSlotsPerFlight` slots and never reads more than `maxReadPixels`
 * atlas px — the read rect is the packed slots' union, never the whole
 * canvas. `settle()` keeps flying until the queue drains, so the pen-up
 * state is complete. A null read degrades the feed once and hands every
 * unsolved chapter back to the session (the historical parametric disk).
 *
 * FIDELITY NOTE (deliberate, shape-only): chapter payloads carry the tip
 * shape fields only — wet edges, the texture carve and the noise dissolve
 * stay off. Those lanes are stroke-level and canvas-anchored (the carve
 * anchors to the payload box origin), which is meaningless for a slot-
 * re-based single impression and would bleed across the atlas gutter.
 * Coverage consumers read the tip shape; the deposition modulations
 * remain the whole-stroke supply's business (blur/sharpen masks, clone).
 *
 * PURE SEAM: GPU-object-free end to end (the overlay layering guard) —
 * opaque string ids and plain payloads through the injected
 * {@link CoverageGpuSeam} only.
 *
 * @module plugins/base/overlays/RetouchOverlay/stroke/heal/chapterAtlas
 */

import type { StrokePoint } from '@opengpex/editor/core/types';
import type { CloneCoverageParams } from '../clone/cloneSession';
import { coverageStrokePad, type CoverageStrokePayload } from '../shared/coveragePayload';
import {
  type CoverageGpuSeam,
  type CoverageIntRect,
  type CoverageSlotPayload,
} from '../shared/coverageFeed';

/** One chapter waiting for its isolated coverage: a heal stamp's canvas
 * position, the pointer pressure captured when the stamp was placed (the
 * impression's pressure-response lane rides it), and the stamp's EFFECTIVE
 * radius at its arc position (the stroke's own width there — taper envelope
 * and velocity dynamics included — never the nominal full radius; see
 * `strokeRadius.ts`). */
export interface PendingChapter {
  readonly x: number;
  readonly y: number;
  readonly pressure: number;
  readonly radius: number;
}

/** One solved chapter: the stamp's identity plus its kernel-grid coverage
 * patch, ready to feed `healStamp` unchanged. */
export interface ChapterCoverage {
  /** Canvas-space stamp center the patch is anchored around. */
  readonly center: { readonly x: number; readonly y: number };
  /** The chapter's effective radius in canvas px (the kernel window's half
   * extent and the composite stamp size both derive from it). */
  readonly radius: number;
  /** `size × size` weights 0..1, row-major, on the KERNEL's grid: patch
   * pixel (x,y) ↔ source pixel (cxS − half + x, cyS − half + y) with
   * cxS = center·sampleScale and half = ceil(radius·sampleScale) — the
   * exact alignment `healSession.extractCoveragePatch` used to produce. */
  readonly patch: Float32Array;
}

/**
 * The single-stamp impression payload for one chapter, rendered into one
 * atlas slot. The impression always rides the DAB engine (one point emits
 * exactly one stamp — the engine's own per-stamp shape machine: bitmap
 * tips, analytic hardness falloff, roundness/angle): a dab-route brush
 * carries its frozen stamp fields verbatim, a vector-route brush maps its
 * hardness/tip-shape onto the same dab lanes so its chapter impression
 * matches the tip it paints with.
 *
 * STAMP SIZE: `diameter` is the CHAPTER's effective stroke diameter (twice
 * the chapter's arc-position radius) — both routes' stamp lanes take it, so
 * a tapered stroke's chapters shrink toward its tip radius instead of every
 * chapter stamping the nominal full disk.
 *
 * PLACEMENT: the point sits at the SLOT CENTER (the atlas is a shape
 * store, not a canvas map — the patch extraction walks the slot the same
 * way, so the delivered grid is aligned with the stamp wherever the packer
 * put the slot). Pressure rides the point for the impression's pressure
 * response.
 */
export function buildChapterImpulse(
  params: CloneCoverageParams,
  pressure: number,
  diameter: number,
  slot: CoverageIntRect,
  atlas: { readonly w: number; readonly h: number },
): CoverageStrokePayload {
  const point: StrokePoint = {
    x: slot.w / 2,
    y: slot.h / 2,
    pressure,
  };
  // Pressure-opacity brushes scale the per-point alpha lane; the dab
  // sampler would otherwise read the point at full opacity. Both routes'
  // frozen params carry the flag, so the union access is exact.
  const alpha = params.params.pressureOpacity ? pressure : 1;
  const pointWithAlpha = alpha === 1 ? point : { ...point, alpha };

  if (params.kind === 'dab') {
    const p = params.params;
    const data = {
      points: [pointWithAlpha],
      box: { x: slot.x, y: slot.y, w: slot.w, h: slot.h },
      color: p.color,
      size: diameter,
      // One point emits exactly one stamp; spacing is inert.
      spacing: 1,
      // Tip-mode payload convention: an absent `tipAssetId` IS the analytic
      // soft-round mode (the same convention the whole-stroke builder uses).
      ...(p.tipAssetId ? { tipAssetId: p.tipAssetId } : {
        tipHardness: p.tipHardness,
        tipAntiAliased: p.tipAntiAliased,
      }),
      flow: p.flow,
      roundness: p.roundness,
      angleDeg: p.angleDeg,
      followDirection: p.followDirection,
      seed: p.seed,
      ...(p.sizeJitter > 0 ? { sizeJitter: p.sizeJitter } : {}),
      ...(p.angleJitterDeg > 0 ? { angleJitterDeg: p.angleJitterDeg } : {}),
      ...(p.scatter > 0 ? { scatter: p.scatter } : {}),
      // Deliberately omitted: wetEdges / texture / noise — see the module
      // doc's fidelity note (stroke-level, canvas-anchored lanes).
    };
    return { kind: 'dab', data, width: atlas.w, height: atlas.h };
  }

  const p = params.params;
  const data = {
    points: [pointWithAlpha],
    box: { x: slot.x, y: slot.y, w: slot.w, h: slot.h },
    color: p.color,
    size: diameter,
    spacing: 1,
    // Vector brushes synthesize onto the analytic dab lanes: the ribbon
    // engine cannot draw a standalone impression, and the tip's hardness /
    // AA / flat-tip geometry carry over one-to-one.
    tipHardness: p.hardness,
    tipAntiAliased: p.antiAliased,
    flow: 1,
    roundness: p.tip?.roundness ?? 1,
    angleDeg: p.tip?.angleDeg ?? 0,
    followDirection: p.tip?.followDirection ?? false,
    seed: 1,
  };
  return { kind: 'dab', data, width: atlas.w, height: atlas.h };
}

/** The chapter impression's reach beyond the stamp center, in canvas px:
 * the same pad formula the whole-stroke route uses (max stamp radius with
 * jitter + scatter reach + AA), so a slot always contains its impression
 * whole. */
export function chapterImpulsePad(params: CloneCoverageParams): number {
  return coverageStrokePad(params);
}

/** Slot gutter: the impression cannot exceed its slot's pad ring, but its
 * AA fringe may graze the rect edge — two px of spacing keep neighbor
 * slots' fringes out of each other's pad rings. */
const SLOT_GUTTER = 2;

/** Slots per flight cap: keeps a flight's submit + read bounded even for
 * very fast drags (overflow waits for the next flight; order is kept). */
const DEFAULT_MAX_SLOTS_PER_FLIGHT = 32;

/** Read-rect budget in atlas px (~8 MB of rgba16float): the packed slots'
 * union must stay under it so a wrapped slot layout can never degrade into
 * a whole-canvas readback. */
const DEFAULT_MAX_READ_PIXELS = 1_000_000;

/**
 * One heal gesture's chapter atlas feed: queues stamps, packs them into
 * non-overlapping atlas slots of the gesture's coverage texture, and flies
 * them one readback at a time (coalescing like CoverageFeed). Chapters are
 * emitted strictly in queue order — the chained solve semantics depend on
 * it.
 */
export class HealChapterAtlasFeed {
  private readonly previewId: string;
  private readonly seam: CoverageGpuSeam;
  private readonly params: CloneCoverageParams;
  private readonly canvas: { readonly w: number; readonly h: number };
  private readonly sampleScale: number;
  private readonly pad: number;
  private readonly maxSlotsPerFlight: number;
  private readonly maxReadPixels: number;
  private readonly onChapters: (chapters: readonly ChapterCoverage[]) => void;
  private readonly onDegraded: (chapters: readonly PendingChapter[]) => void;

  private pending: PendingChapter[] = [];
  private flight: Promise<void> | null = null;
  private flightOwed = false;
  private degraded = false;
  private settled = false;
  /** Row-major atlas packing cursor (atlas px). */
  private cursor = { x: 0, y: 0, rowH: 0 };

  constructor(config: {
    readonly previewId: string;
    readonly seam: CoverageGpuSeam;
    readonly params: CloneCoverageParams;
    /** The gesture's canvas extent — also the atlas texture's dims. */
    readonly canvas: { readonly w: number; readonly h: number };
    readonly sampleScale: number;
    readonly onChapters: (chapters: readonly ChapterCoverage[]) => void;
    /** Fired once when the engine cannot serve coverage (no GPU): every
     * unsolved chapter (the landed flight's plus the queue's) comes back
     * for the session's parametric-disk fallback. */
    readonly onDegraded: (chapters: readonly PendingChapter[]) => void;
    readonly maxSlotsPerFlight?: number;
    readonly maxReadPixels?: number;
  }) {
    this.previewId = config.previewId;
    this.seam = config.seam;
    this.params = config.params;
    this.canvas = config.canvas;
    this.sampleScale = config.sampleScale;
    this.pad = chapterImpulsePad(config.params);
    this.maxSlotsPerFlight = config.maxSlotsPerFlight ?? DEFAULT_MAX_SLOTS_PER_FLIGHT;
    this.maxReadPixels = config.maxReadPixels ?? DEFAULT_MAX_READ_PIXELS;
    this.onChapters = config.onChapters;
    this.onDegraded = config.onDegraded;
    this.seam.begin(config.previewId, {
      kind: 'coverage-source',
      width: config.canvas.w,
      height: config.canvas.h,
    });
  }

  /** Enqueues one stamp chapter and requests a flight for it. */
  queue(chapter: PendingChapter): void {
    if (this.degraded || this.settled) return;
    this.pending.push(chapter);
    this.requestFlight();
  }

  /**
   * Pen-up: keeps flying until the queue drains (each flight bounded as
   * always), so the pen-up state is complete. Resolves when every chapter
   * solved or the feed degraded.
   */
  async settle(): Promise<void> {
    if (this.degraded) return;
    this.settled = true;
    if (this.flight) {
      await this.flight.catch(() => undefined);
    }
    while (this.pending.length > 0 && !this.degraded) {
      await this.runFlight();
    }
  }

  /** Tears the GPU coverage host down. Idempotent. */
  dispose(): void {
    this.seam.end(this.previewId);
  }

  /** Mirrors CoverageFeed's discipline: one flight at a time; requests
   * during a flight park and the landing re-requests. */
  private requestFlight(): void {
    if (this.degraded || this.settled) return;
    if (this.flight) {
      this.flightOwed = true;
      return;
    }
    this.flight = this.runFlight()
      .catch(() => undefined)
      .then(() => {
        this.flight = null;
        if (this.flightOwed && !this.degraded) {
          this.flightOwed = false;
          this.requestFlight();
        }
      });
  }

  /** Packs the queue's head into slots, submits one batch, reads the
   * slots' union once, and emits the solved chapters in order. */
  private async runFlight(): Promise<void> {
    if (this.degraded || this.pending.length === 0) return;
    const slots: CoverageSlotPayload[] = [];
    const planned: Array<{ chapter: PendingChapter; rect: CoverageIntRect }> = [];
    let ux0 = Infinity;
    let uy0 = Infinity;
    let ux1 = -Infinity;
    let uy1 = -Infinity;
    while (this.pending.length > 0 && planned.length < this.maxSlotsPerFlight) {
      const chapter = this.pending[0];
      const rect = this.place(chapter);
      const nx0 = Math.min(ux0, rect.x);
      const ny0 = Math.min(uy0, rect.y);
      const nx1 = Math.max(ux1, rect.x + rect.w);
      const ny1 = Math.max(uy1, rect.y + rect.h);
      if (planned.length > 0 && (nx1 - nx0) * (ny1 - ny0) > this.maxReadPixels) break;
      this.pending.shift();
      ux0 = nx0;
      uy0 = ny0;
      ux1 = nx1;
      uy1 = ny1;
      slots.push({
        rect,
        coverage: buildChapterImpulse(this.params, chapter.pressure, chapter.radius * 2, rect, this.canvas),
      });
      planned.push({ chapter, rect });
    }
    if (slots.length === 0) return;
    const readRect: CoverageIntRect = { x: ux0, y: uy0, w: ux1 - ux0, h: uy1 - uy0 };
    this.seam.submit(this.previewId, { slots });
    const read = await this.seam.read(this.previewId, readRect);
    if (!read) {
      this.degraded = true;
      const rest = [...planned.map((p) => p.chapter), ...this.pending];
      this.pending = [];
      this.onDegraded(rest);
      return;
    }
    const solved: ChapterCoverage[] = planned.map(({ chapter, rect }) => ({
      center: { x: chapter.x, y: chapter.y },
      radius: chapter.radius,
      patch: this.extractPatch(rect, chapter.radius, readRect, read.data, read.width),
    }));
    this.onChapters(solved);
  }

  /**
   * Assigns the chapter's slot at the packing cursor (row-major, wrapping;
   * a wrapped slot is zero-filled by the engine before its draw, so reuse
   * is clean). The natural slot = the chapter's OWN kernel window (its
   * effective radius, sample-scaled) grown by the impulse pad, clamped into
   * the atlas — a canvas-edge stamp loses only the part that was never
   * inside the canvas, exactly like the historical accumulator's clamped
   * reads.
   */
  private place(chapter: PendingChapter): CoverageIntRect {
    const scale = this.sampleScale;
    const half = Math.ceil(chapter.radius * scale);
    const cxS = chapter.x * scale;
    const cyS = chapter.y * scale;
    const w = Math.max(1, Math.ceil((cxS + half) / scale) - Math.floor((cxS - half) / scale) + this.pad * 2);
    const h = Math.max(1, Math.ceil((cyS + half) / scale) - Math.floor((cyS - half) / scale) + this.pad * 2);
    if (this.cursor.x + w > this.canvas.w) {
      this.cursor.x = 0;
      this.cursor.y += this.cursor.rowH + SLOT_GUTTER;
      this.cursor.rowH = 0;
    }
    if (this.cursor.y + h > this.canvas.h) {
      this.cursor.y = 0;
      this.cursor.rowH = 0;
    }
    const x = Math.max(0, Math.min(this.cursor.x, this.canvas.w - 1));
    const y = Math.max(0, Math.min(this.cursor.y, this.canvas.h - 1));
    const rect: CoverageIntRect = {
      x,
      y,
      w: Math.max(1, Math.min(w, this.canvas.w - x)),
      h: Math.max(1, Math.min(h, this.canvas.h - y)),
    };
    this.cursor.x = rect.x + rect.w + SLOT_GUTTER;
    this.cursor.rowH = Math.max(this.cursor.rowH, rect.h);
    return rect;
  }

  /**
   * Extracts one slot's coverage patch on the KERNEL's grid from the
   * flight's readback (the slots' union rect). The walk is SLOT-anchored —
   * the impression sits at the slot center, so patch pixel (x,y) reads the
   * atlas at (round((slotCxS − half + x)/scale), round((slotCyS − half +
   * y)/scale)) with the slot center in sample-scale coordinates and `half`
   * the CHAPTER's own kernel half-window (its effective radius, sample-
   * scaled). The delivered grid is exactly `healStamp`'s patch grid, so the
   * shape lands on the stamp wherever the packer put the slot. Texels
   * outside the read rect (canvas-edge clamping) read 0 — the uncovered
   * boundary ring the solver wants there.
   */
  private extractPatch(
    slot: CoverageIntRect,
    radiusCanvas: number,
    readRect: CoverageIntRect,
    data: Float32Array,
    readWidth: number,
  ): Float32Array {
    const scale = this.sampleScale;
    const half = Math.ceil(radiusCanvas * scale);
    const size = half * 2;
    const out = new Float32Array(size * size);
    if (size <= 0) return out;
    const slotCxS = (slot.x + slot.w / 2) * scale;
    const slotCyS = (slot.y + slot.h / 2) * scale;
    for (let y = 0; y < size; y++) {
      const atlasY = Math.round((slotCyS - half + y) / scale);
      for (let x = 0; x < size; x++) {
        const atlasX = Math.round((slotCxS - half + x) / scale);
        const rx = atlasX - readRect.x;
        const ry = atlasY - readRect.y;
        if (rx < 0 || ry < 0 || rx >= readRect.w || ry >= readRect.h) continue;
        const a = data[(ry * readWidth + rx) * 4 + 3];
        out[y * size + x] = a <= 0 ? 0 : a >= 1 ? 1 : a;
      }
    }
    return out;
  }
}
