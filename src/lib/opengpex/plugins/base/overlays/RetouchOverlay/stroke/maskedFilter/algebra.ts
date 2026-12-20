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
 * Pure mask-pixel algebra for the filter-mask paint session.
 *
 * Every function here is a plain TypedArray in / TypedArray out computation
 * with no DOM or WebGPU dependency, so the mask semantics (weight profile,
 * hardness restoration, erase math, confinement clipping, bounds growth) are
 * unit-testable in Node without a canvas stub.
 *
 * PIXEL ENCODING CONTRACT (must match the engine's mask upload exactly):
 * the resident `maskAlphaToRed` upload draws the source onto solid #000000
 * and takes the RED channel into an `r8unorm` texture, so a painted weight w
 * is stored as straight-alpha white RGB (255, 255, 255) + alpha w. Drawing
 * that canvas over black yields red = 255 * w, which the sampler reads back
 * as exactly w. Nothing in this module may write a non-white RGB.
 */

/**
 * A square stamp of per-texel weights in 0..255, row-major. Circular support
 * for blur/sharpen (`buildStampWeights`), or a solid all-255 square for
 * mosaic (`buildMosaicStampWeights`).
 */
export interface StampWeights {
  /** Texels per side (the stamp is always square, side = ceil(radius) * 2). */
  readonly size: number;
  /** `size * size` alpha weights in 0..255. */
  readonly data: Uint8Array;
}

/**
 * An absolutely-positioned rectangular weight patch in mask-texel space —
 * the composite unit for the coverage-mask route: a flight's coverage delta
 * read back from the brush engine's stroke coverage texture. `data` is
 * row-major `width * height` weights in 0..255 anchored at texel `(x, y)`.
 */
export interface MaskPatch {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

/** An affine map as six coefficients: `srcX = a*mx + c*my + e`,
 * `srcY = b*mx + d*my + f`. */
export interface Affine2D {
  readonly a: number;
  readonly b: number;
  readonly c: number;
  readonly d: number;
  readonly e: number;
  readonly f: number;
}

/** True when the affine is the exact axis-aligned unit map (no rotation, no
 * scale, no translation) — the common case that lets a coverage delta composite
 * 1:1 without a resample pass. */
export function isIdentityAffine(m: Affine2D): boolean {
  return m.a === 1 && m.b === 0 && m.c === 0 && m.d === 1 && m.e === 0 && m.f === 0;
}

/**
 * Resamples a weight patch from its source grid into mask-texel space through
 * a DST→SRC affine (nearest texel), returning a patch whose rect is exactly
 * `dstX, dstY, dstW, dstH`. Texels mapping outside the source grid weigh 0
 * (the patch footprint simply does not reach them). Pure.
 */
export function resamplePatchAffine(
  src: { readonly width: number; readonly height: number; readonly data: Uint8Array },
  dstX: number,
  dstY: number,
  dstW: number,
  dstH: number,
  toSrc: Affine2D,
): MaskPatch {
  const data = new Uint8Array(dstW * dstH);
  for (let y = 0; y < dstH; y++) {
    const my = dstY + y;
    for (let x = 0; x < dstW; x++) {
      const mx = dstX + x;
      const sx = Math.floor(toSrc.a * mx + toSrc.c * my + toSrc.e);
      const sy = Math.floor(toSrc.b * mx + toSrc.d * my + toSrc.f);
      if (sx < 0 || sy < 0 || sx >= src.width || sy >= src.height) continue;
      data[y * dstW + x] = src.data[sy * src.width + sx];
    }
  }
  return { x: dstX, y: dstY, width: dstW, height: dstH, data };
}

/** A closed dirty-rect bookkeeping result in mask-texel coordinates. */
export interface DirtyRect {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * Builds the per-texel weight profile for one brush dab.
 *
 * The falloff mirrors the retired stamp kernels' vocabulary: alpha stays at
 * its plateau inside `hardness * radius`, then smoothsteps to exactly 0 at
 * the rim. `hardness` 1 degenerates the ramp to a flat plateau (every texel
 * inside the radius is full weight); `hardness` 0 is the softest profile (a
 * full smooth ramp from the center to the rim). This is what makes the
 * hardness dial visible on the FILTERED result: the mask weight, not the
 * pixels, carries the softness.
 */
export function buildStampWeights(radiusTexels: number, hardness: number): StampWeights {
  const clampedHardness = Math.min(1, Math.max(0, hardness));
  const radius = Math.max(0, radiusTexels);
  const half = Math.max(1, Math.ceil(radius));
  const size = half * 2;
  const data = new Uint8Array(size * size);
  if (!(radius > 0)) return { size, data };

  const c = size / 2;
  const inner = radius * clampedHardness;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x + 0.5 - c, y + 0.5 - c);
      if (d >= radius) continue;
      // hardness 1 pins inner === radius, where smoothstep is degenerate —
      // the plateau then covers the whole support (flat profile).
      const w = clampedHardness >= 1 ? 1 : 1 - smoothstep(inner, radius, d);
      data[y * size + x] = Math.round(w * 255);
    }
  }
  return { size, data };
}

/**
 * Builds the mosaic stamp's weight profile: a solid all-or-nothing square of
 * side `sideTexels` (`brushDiameter * texelsPerLogical`). Unlike blur/sharpen,
 * mosaic is block pixelation with no hardness falloff, and its footprint side
 * stays strictly equal to the brush diameter (independent of `blockSize`).
 */
export function buildMosaicStampWeights(sideTexels: number): StampWeights {
  const size = Math.max(1, Math.round(sideTexels));
  return { size, data: new Uint8Array(size * size).fill(255) };
}

/**
 * Resolves the effective per-texel source weight of a stamp at mask-texel
 * `(mx, my)`, or 0 when the texel falls outside the stamp. `coverage`, when
 * present, is a same-size selection coverage map (0..255) that multiplies the
 * stamp down so painted weight never leaks outside the selection polygon.
 */
function sampleStampWeight(
  stamp: StampWeights,
  stampOriginX: number,
  stampOriginY: number,
  mx: number,
  my: number,
  coverage: Uint8Array | null,
  coverageW: number,
): number {
  const sx = mx - stampOriginX;
  const sy = my - stampOriginY;
  if (sx < 0 || sy < 0 || sx >= stamp.size || sy >= stamp.size) return 0;
  const w = stamp.data[sy * stamp.size + sx];
  if (w <= 0) return 0;
  if (!coverage) return w;
  const cv = coverage[my * coverageW + mx] ?? 0;
  return Math.round((w * cv) / 255);
}

/**
 * Paint Mask compositing: LOCAL MAX into the alpha channel.
 *
 * `dstA = max(dstA, srcA)` per texel, with RGB pinned to white. Re-stamping
 * the same soft dab can never accumulate past the dab's own peak — stacking
 * source-over stamps repeatedly would ratchet a soft edge opaque (the
 * retired v2.2.9 sessions' hardness bug). Returns the dirty rect actually
 * touched, or null when the stamp landed nowhere (fully clipped or out of
 * bounds) so callers can skip redundant previews.
 */
export function compositeStampLocalMax(
  dst: Uint8ClampedArray,
  dstW: number,
  dstH: number,
  stamp: StampWeights,
  centerX: number,
  centerY: number,
  coverage: Uint8Array | null,
  coverageW: number,
): DirtyRect | null {
  const stampOriginX = Math.round(centerX - stamp.size / 2);
  const stampOriginY = Math.round(centerY - stamp.size / 2);
  if (stampOriginX >= dstW || stampOriginY >= dstH) return null;
  if (stampOriginX + stamp.size <= 0 || stampOriginY + stamp.size <= 0) return null;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const y0 = Math.max(0, stampOriginY);
  const y1 = Math.min(dstH, stampOriginY + stamp.size);
  const x0 = Math.max(0, stampOriginX);
  const x1 = Math.min(dstW, stampOriginX + stamp.size);

  for (let my = y0; my < y1; my++) {
    for (let mx = x0; mx < x1; mx++) {
      const w = sampleStampWeight(stamp, stampOriginX, stampOriginY, mx, my, coverage, coverageW);
      if (w <= 0) continue;
      const di = (my * dstW + mx) * 4;
      const dstA = dst[di + 3];
      if (dstA >= w) continue; // local max: the existing weight already wins
      dst[di] = 255;
      dst[di + 1] = 255;
      dst[di + 2] = 255;
      dst[di + 3] = w;
      if (mx < minX) minX = mx;
      if (my < minY) minY = my;
      if (mx > maxX) maxX = mx;
      if (my > maxY) maxY = my;
    }
  }

  if (minX > maxX) return null;
  return { minX, minY, maxX, maxY };
}

/**
 * Paint Mask compositing for an absolutely-positioned coverage patch:
 * LOCAL MAX into the alpha channel (the same ratchet-proof semantics as
 * {@link compositeStampLocalMax}, with the weight field arriving as a rect
 * patch in mask-texel coordinates instead of a square center-placed stamp).
 * `coverage`, when present, multiplies the patch down 1:1 so painted weight
 * never leaks outside the selection polygon. Returns the dirty rect actually
 * touched, or null when the patch landed nowhere.
 */
export function compositePatchLocalMax(
  dst: Uint8ClampedArray,
  dstW: number,
  dstH: number,
  patch: MaskPatch,
  coverage: Uint8Array | null,
  coverageW: number,
): DirtyRect | null {
  return compositePatch(dst, dstW, dstH, patch, coverage, coverageW, false);
}

/**
 * Erase Mask compositing for an absolutely-positioned coverage patch:
 * destination-out (the same multiplicative de-weighting as
 * {@link compositeStampErase}). Returns the dirty rect actually touched, or
 * null when nothing changed.
 */
export function compositePatchErase(
  dst: Uint8ClampedArray,
  dstW: number,
  dstH: number,
  patch: MaskPatch,
  coverage: Uint8Array | null,
  coverageW: number,
): DirtyRect | null {
  return compositePatch(dst, dstW, dstH, patch, coverage, coverageW, true);
}

/**
 * The pre-stroke mask snapshot every add flight's whole-stroke re-composite
 * floors to: the mask surface's straight-RGBA pixels as they stood when the
 * stroke session opened, in the texel space of that moment. `shiftX/shiftY`
 * are the accumulated texel offsets the surface's origin moved by through
 * bounds growth (surface texel (mx, my) samples the baseline at
 * `(mx − shiftX, my − shiftY)`; outside the captured grid the baseline reads
 * 0 — nothing had been painted there before this stroke).
 */
export interface MaskBaseline {
  readonly pixels: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
  readonly shiftX: number;
  readonly shiftY: number;
}

/**
 * Whole-stroke re-composite of one coverage flight over the stroke's own
 * region: every texel of the patch rect lands at
 * `max(baseline, patch weight)` — the stroke's CURRENT full-stroke coverage
 * REPLACES everything this stroke painted on earlier flights (under the
 * arc-fraction taper clamp a stretching zone re-shapes already-rendered
 * texels, so an early flight's weights can sit above the current ones and a
 * local-max accumulation would hold that overshoot forever), floored at the
 * pre-stroke snapshot so weights painted by EARLIER strokes (the committed
 * mask) survive untouched. Unlike the local-max composite this visits every
 * texel including zero-weight ones — the current coverage of a reshaped
 * ramp can sit below what an earlier flight of this same stroke left, and
 * exactly those texels must come DOWN. Running this on every flight (not
 * just at pen-up) is what makes the live preview identical to the pen-up
 * state: each flight applies the same formula over a longer arc.
 * `coverage`, when present, multiplies the patch down 1:1 (selection
 * clipping, same as the other compositors). Returns the dirty rect actually
 * touched, or null when nothing changed.
 */
export function compositePatchBaselineMax(
  dst: Uint8ClampedArray,
  dstW: number,
  dstH: number,
  baseline: MaskBaseline,
  patch: MaskPatch,
  coverage: Uint8Array | null,
  coverageW: number,
): DirtyRect | null {
  if (patch.x >= dstW || patch.y >= dstH) return null;
  if (patch.x + patch.width <= 0 || patch.y + patch.height <= 0) return null;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const y0 = Math.max(0, patch.y);
  const y1 = Math.min(dstH, patch.y + patch.height);
  const x0 = Math.max(0, patch.x);
  const x1 = Math.min(dstW, patch.x + patch.width);

  for (let my = y0; my < y1; my++) {
    for (let mx = x0; mx < x1; mx++) {
      let w = patch.data[(my - patch.y) * patch.width + (mx - patch.x)];
      if (coverage) {
        const cv = coverage[my * coverageW + mx] ?? 0;
        w = Math.round((w * cv) / 255);
      }
      // Baseline floor: the pre-stroke state wins wherever it already sat
      // higher (earlier strokes' painted weights are never lowered). Outside
      // the captured grid nothing was painted before this stroke — floor 0.
      const bx = mx - baseline.shiftX;
      const by = my - baseline.shiftY;
      const inBaseline =
        bx >= 0 && bx < baseline.width && by >= 0 && by < baseline.height;
      if (inBaseline) {
        const baseA = baseline.pixels[(by * baseline.width + bx) * 4 + 3];
        if (baseA > w) w = baseA;
      }
      const di = (my * dstW + mx) * 4;
      const next = w;
      if (dst[di + 3] === next) continue;
      dst[di] = 255;
      dst[di + 1] = 255;
      dst[di + 2] = 255;
      dst[di + 3] = next;
      if (mx < minX) minX = mx;
      if (my < minY) minY = my;
      if (mx > maxX) maxX = mx;
      if (my > maxY) maxY = my;
    }
  }

  if (minX > maxX) return null;
  return { minX, minY, maxX, maxY };
}

/** Shared body of the two patch compositor ops. */
function compositePatch(
  dst: Uint8ClampedArray,
  dstW: number,
  dstH: number,
  patch: MaskPatch,
  coverage: Uint8Array | null,
  coverageW: number,
  erase: boolean,
): DirtyRect | null {
  if (patch.x >= dstW || patch.y >= dstH) return null;
  if (patch.x + patch.width <= 0 || patch.y + patch.height <= 0) return null;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const y0 = Math.max(0, patch.y);
  const y1 = Math.min(dstH, patch.y + patch.height);
  const x0 = Math.max(0, patch.x);
  const x1 = Math.min(dstW, patch.x + patch.width);

  for (let my = y0; my < y1; my++) {
    for (let mx = x0; mx < x1; mx++) {
      let w = patch.data[(my - patch.y) * patch.width + (mx - patch.x)];
      if (w <= 0) continue;
      if (coverage) {
        const cv = coverage[my * coverageW + mx] ?? 0;
        w = Math.round((w * cv) / 255);
        if (w <= 0) continue;
      }
      const di = (my * dstW + mx) * 4;
      const dstA = dst[di + 3];
      if (!erase) {
        if (dstA >= w) continue; // local max: the existing weight already wins
        dst[di] = 255;
        dst[di + 1] = 255;
        dst[di + 2] = 255;
        dst[di + 3] = w;
      } else {
        if (dstA <= 0) continue; // nothing painted here — no change, no dirty
        const nextA = Math.min(dstA, Math.round(dstA * (1 - w / 255)));
        if (nextA === dstA) continue;
        dst[di + 3] = nextA;
      }
      if (mx < minX) minX = mx;
      if (my < minY) minY = my;
      if (mx > maxX) maxX = mx;
      if (my > maxY) maxY = my;
    }
  }

  if (minX > maxX) return null;
  return { minX, minY, maxX, maxY };
}

/**
 * Erase Mask compositing: destination-out.
 *
 * `dstA = dstA * (1 - srcA)` per texel — multiplicative de-weighting that
 * converges to 0 under repeated soft stamps without ever going negative.
 * RGB is left untouched (the encoding contract only cares about alpha; the
 * white RGB of emptied texels is inert because weight 0 reads as unpainted).
 * Returns the dirty rect actually touched, or null when nothing changed.
 */
export function compositeStampErase(
  dst: Uint8ClampedArray,
  dstW: number,
  dstH: number,
  stamp: StampWeights,
  centerX: number,
  centerY: number,
  coverage: Uint8Array | null,
  coverageW: number,
): DirtyRect | null {
  const stampOriginX = Math.round(centerX - stamp.size / 2);
  const stampOriginY = Math.round(centerY - stamp.size / 2);
  if (stampOriginX >= dstW || stampOriginY >= dstH) return null;
  if (stampOriginX + stamp.size <= 0 || stampOriginY + stamp.size <= 0) return null;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const y0 = Math.max(0, stampOriginY);
  const y1 = Math.min(dstH, stampOriginY + stamp.size);
  const x0 = Math.max(0, stampOriginX);
  const x1 = Math.min(dstW, stampOriginX + stamp.size);

  for (let my = y0; my < y1; my++) {
    for (let mx = x0; mx < x1; mx++) {
      const w = sampleStampWeight(stamp, stampOriginX, stampOriginY, mx, my, coverage, coverageW);
      if (w <= 0) continue;
      const di = (my * dstW + mx) * 4;
      const dstA = dst[di + 3];
      if (dstA <= 0) continue; // nothing painted here — no change, no dirty
      const nextA = Math.min(dstA, Math.round(dstA * (1 - w / 255)));
      if (nextA === dstA) continue;
      dst[di + 3] = nextA;
      if (mx < minX) minX = mx;
      if (my < minY) minY = my;
      if (mx > maxX) maxX = mx;
      if (my > maxY) maxY = my;
    }
  }

  if (minX > maxX) return null;
  return { minX, minY, maxX, maxY };
}

/**
 * Grows a mask pixel buffer to a larger canvas, preserving every existing
 * texel at its shifted position (`dx, dy` = old origin in the new canvas).
 * The new tail is zero-filled (transparent = unpainted), so growth itself
 * never paints weight — only subsequent stamps do.
 */
export function growMaskPixels(
  src: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
  dx: number,
  dy: number,
): Uint8ClampedArray {
  const dst = new Uint8ClampedArray(dstW * dstH * 4);
  const x0 = Math.max(0, dx);
  const y0 = Math.max(0, dy);
  const x1 = Math.min(dstW, dx + srcW);
  const y1 = Math.min(dstH, dy + srcH);
  for (let y = y0; y < y1; y++) {
    const srcRow = (y - dy) * srcW + x0 - dx;
    dst.set(
      src.subarray(srcRow * 4, (srcRow + (x1 - x0)) * 4),
      (y * dstW + x0) * 4,
    );
  }
  return dst;
}

/**
 * Transforms selection-polygon rings from CANVAS space into mask-texel
 * space: canvas → layer-local (inverse layer pose), → minus the mask bounds
 * origin, → times texels-per-logical. Output rings rasterize 1:1 onto the
 * mask canvas, so the coverage multiply never drifts against the stamps.
 */
export function transformRingsToMaskSpace(
  rings: ReadonlyArray<ReadonlyArray<{ x: number; y: number }>>,
  canvasToLocal: (p: { x: number; y: number }) => { x: number; y: number },
  bounds: { x: number; y: number },
  texelsPerLogical: number,
): number[][][] {
  return rings.map((ring) =>
    ring.map((p) => {
      const local = canvasToLocal(p);
      return [
        (local.x - bounds.x) * texelsPerLogical,
        (local.y - bounds.y) * texelsPerLogical,
      ];
    }),
  );
}

/**
 * Point-in-polygon test (even-odd rule) used to decide whether a stamp's
 * CENTER lands inside the selection before any pixel work is scheduled.
 * Per-texel clipping still happens through the coverage multiply; this gate
 * only skips stamps that cannot touch the selection at all.
 */
export function pointInRings(
  rings: ReadonlyArray<ReadonlyArray<{ x: number; y: number }>>,
  px: number,
  py: number,
): boolean {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const a = ring[i];
      const b = ring[j];
      const intersects =
        a.y > py !== b.y > py &&
        px < ((b.x - a.x) * (py - a.y)) / (b.y - a.y) + a.x;
      if (intersects) inside = !inside;
    }
  }
  return inside;
}

/**
 * Logical union of two layer-local rects, expanded outward to integer
 * logical px. Integer alignment keeps the physical mask canvas exactly
 * `ceil(w * texelsPerLogical)` wide, so bounds and bitmap stay in a stable
 * 1:1-at-density relationship across growth.
 */
export function unionLogicalRect(
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number },
): { x: number; y: number; w: number; h: number } {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  const x2 = Math.max(a.x + a.w, b.x + b.w);
  const y2 = Math.max(a.y + a.h, b.y + b.h);
  return {
    x: Math.floor(x),
    y: Math.floor(y),
    w: Math.ceil(x2) - Math.floor(x),
    h: Math.ceil(y2) - Math.floor(y),
  };
}
