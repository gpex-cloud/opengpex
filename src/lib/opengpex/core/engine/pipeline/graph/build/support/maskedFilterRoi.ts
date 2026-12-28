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
 * maskedFilterRoi.ts — Write/read ROI maths for one MASKED pixel-filter stage
 * (`layer.filters` blur / sharpen / mosaic) as PURE functions (no GPU state).
 *
 * A masked filter stage composes through a painted coverage mask, so its work
 * decomposes into TWO disjoint rects that the dispatcher must NOT conflate:
 *
 *   • WRITE ROI — where the compose dispatch runs: the painted mask bounds
 *     intersected with the content window. Everywhere else the mask weight is
 *     zero and the compose would be an exact passthrough, so writing there is
 *     pure waste (and on the incremental path would needlessly dirty cached
 *     pixels).
 *   • READ ROI — the filtered stage's input window: the WRITE ROI expanded by
 *     the stage's convolution reach, clamped to the stage texture. The
 *     Gaussian windowed-convolution contract (identical to the whole-layer
 *     filter chain) requires every WRITE texel to see a FULL kernel support
 *     of real source texels, so the filtered pass renders exactly the read
 *     rect and the compose samples it windowed. Keeping the two rects
 *     separate is what lets the incremental path compose only the write rect
 *     while the Gaussian still reaches its full halo.
 *
 * REACH CONVENTIONS (reused, never reinvented):
 *   • blur    → `gaussianKernelRadius(sigma)` = ceil(3σ) clamped to the
 *     kernel's GAUSS_MAX_RADIUS — the SAME function the Gaussian pipeline and
 *     the whole-layer window resolver use, so the halo maths cannot drift.
 *   • sharpen → the FIXED sigma window (`FILTER_SHARPEN_SIGMA`): the unsharp's
 *     blurred input always runs at that band, so its reach is that band's
 *     radius and never depends on the strength slider.
 *   • clarity / texture → their OWN fixed sigma windows
 *     (`FILTER_CLARITY_SIGMA` / `FILTER_TEXTURE_SIGMA`), the same convention
 *     as sharpen: the blurred input always runs at the category's fixed band,
 *     so the reach is that band's radius and never depends on the strength
 *     slider.
 *   • mosaic  → ZERO convolution reach. The block value derives
 *     deterministically from the LAYER-LOCAL coordinate (grid anchored at
 *     layer-local origin, stage origin compensated in the shader), so a write
 *     ROI that covers part of a block still produces the exact full-block
 *     result — the legacy pixelate path relied on the same per-cell
 *     determinism and carried no convolution window either.
 *   • noise / vignette / dehaze → ZERO reach (the same per-texel determinism
 *     class as mosaic): the noise value hashes the layer-local coordinate,
 *     the vignette weight reads the stage texel's radial position, and the
 *     dehaze veil is a pure per-texel tonal map, so none samples a
 *     neighbourhood.
 *   • motionBlur → PER-EDGE pads (the one anisotropic stage): the box kernel
 *     reaches `ceil(r·|cosθ|)` texels along x and `ceil(r·|sinθ|)` texels
 *     along y, where r = `motionBlur.distance / 2` is the kernel's inner
 *     radius (PS semantics: the user-facing distance is the TOTAL trail
 *     length, kernel length = distance + 1), so the left/right edges pad by
 *     the horizontal projection and the top/bottom edges by the vertical one.
 *     The kernel itself runs inside the compose shader over the stage texture
 *     with clamp-to-edge addressing (the `gauss_load` boundary semantics); the
 *     declared reach keeps the read-window contract truthful for the ROI's
 *     consumers, exactly like the mosaic zero-reach row keeps the write-rect
 *     contract.
 *
 * COORDINATES: everything is integral TEXEL rects. Mask bounds arrive in
 * LAYER-LOCAL texels (the painted canvas frame); the stage texture occupies
 * `texOrigin`..`texOrigin + dims` inside that same grid, so the mapping is a
 * pure translation. An empty intersection (mask entirely outside the content
 * window / texture) yields `undefined` — the stage has nothing to paint.
 *
 * @module core/engine/gpu/graph/build/support/maskedFilterRoi
 */

import type { MaskedFilterStageDesc } from '../../../scene/Scene';
import { gaussianKernelRadius } from '@opengpex/editor/core/engine/gpu/shaders/gaussian';
import {
  FILTER_CLARITY_SIGMA,
  FILTER_SHARPEN_SIGMA,
  FILTER_TEXTURE_SIGMA,
} from '@opengpex/editor/core/engine/gpu/shaders/maskedFilterCompose';

/** An integral texel rectangle (origin + size; x/y/w/h all integers >= 0 size). */
export interface TexelRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** The disjoint rects one masked filter stage needs. */
export interface MaskedFilterRoi {
  /** Where the compose dispatch runs (mask bounds ∩ content window). */
  readonly writeRoi: TexelRect;
  /** The filtered stage's input window (write ROI + stage reach, clamped). */
  readonly readRoi: TexelRect;
}

/**
 * Union of two texel rects (the smallest rect covering both). An absent side
 * yields the other; two absent sides yield `undefined`. Use it to accumulate
 * stage rects and to grow the incremental compose rect
 * `union(lastWriteRoi, writeRoi)`.
 */
export function unionTexelRect(
  a: TexelRect | undefined,
  b: TexelRect | undefined,
): TexelRect | undefined {
  if (!a) return b;
  if (!b) return a;
  const x0 = Math.min(a.x, b.x);
  const y0 = Math.min(a.y, b.y);
  const x1 = Math.max(a.x + a.w, b.x + b.w);
  const y1 = Math.max(a.y + a.h, b.y + b.h);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/**
 * Expand `rect` outward by `reach` texels on every side and clamp into the
 * [0,0,maxW,maxH] bounds. Rounded outward per edge so a fractional reach
 * never under-pads the kernel halo (floor on the min side, ceil on the max
 * side). An empty `rect` yields an empty result (no halo around nothing).
 *
 * Exported (additive) for the dispatcher's incremental path: the union compose
 * rect `union(lastWriteRoi, writeRoi)` needs its OWN read window
 * (`expandTexelRectClamped(union, reach, …)`), which is not expressible as a
 * union of the two stages' individual read rects when the rects are adjacent
 * (the expansion must bridge them so the Gaussian sees one continuous window).
 */
export function expandTexelRectClamped(
  rect: TexelRect,
  reach: number,
  maxW: number,
  maxH: number,
): TexelRect {
  return expandTexelRectEdgesClamped(rect, reach, reach, maxW, maxH);
}

/**
 * Per-edge variant of {@link expandTexelRectClamped}: the horizontal edges
 * (left/right) pad by `padX` texels and the vertical edges (top/bottom) by
 * `padY` texels — the anisotropic read window an arbitrary-angle motion blur
 * kernel needs (its reach along x is `r·|cosθ|`, along y `r·|sinθ|`). Same
 * outward floor/ceil rounding and clamping contract as the isotropic form.
 */
export function expandTexelRectEdgesClamped(
  rect: TexelRect,
  padX: number,
  padY: number,
  maxW: number,
  maxH: number,
): TexelRect {
  if (rect.w <= 0 || rect.h <= 0) return { x: rect.x, y: rect.y, w: 0, h: 0 };
  const x0 = Math.max(0, Math.floor(rect.x - padX));
  const y0 = Math.max(0, Math.floor(rect.y - padY));
  const x1 = Math.min(maxW, Math.ceil(rect.x + rect.w + padX));
  const y1 = Math.min(maxH, Math.ceil(rect.y + rect.h + padY));
  return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
}

/** Per-axis reach pads of one stage (horizontal / vertical edge padding, texels). */
export interface FilterStageReachEdges {
  /** Left/right edge pad in texels. */
  readonly x: number;
  /** Top/bottom edge pad in texels. */
  readonly y: number;
}

/**
 * The convolution reach of one stage in STAGE TEXTURES, per EDGE: blur uses
 * the engine's sigma-to-radius convention on both axes, sharpen / clarity /
 * texture their fixed band's radius, mosaic / noise / vignette / dehaze have
 * none, and motionBlur pads each axis by its angular projection
 * (`ceil(r·|cosθ|)` horizontal, `ceil(r·|sinθ|)` vertical — the one
 * anisotropic kernel). The returned pads grow the READ ROI only — they must
 * never grow the WRITE ROI (the compose itself is pointwise per write texel).
 */
export function filterStageReachEdgesTexels(
  stage: Pick<MaskedFilterStageDesc, 'category' | 'params'>,
): FilterStageReachEdges {
  switch (stage.category) {
    case 'blur': {
      const raw = (stage.params as { readonly sigma?: number }).sigma;
      const sigma = typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 0;
      const r = gaussianKernelRadius(sigma);
      return { x: r, y: r };
    }
    case 'sharpen':
      // The unsharp's blurred input is ALWAYS the fixed-sigma Gaussian — its
      // reach does not depend on the strength slider.
      return { x: gaussianKernelRadius(FILTER_SHARPEN_SIGMA), y: gaussianKernelRadius(FILTER_SHARPEN_SIGMA) };
    case 'clarity':
    case 'texture':
      // Same fixed-band convention as sharpen: the blurred input always runs
      // at the category's own fixed sigma, so the reach is that band's radius.
      {
        const sigma = stage.category === 'clarity' ? FILTER_CLARITY_SIGMA : FILTER_TEXTURE_SIGMA;
        const r = gaussianKernelRadius(sigma);
        return { x: r, y: r };
      }
    case 'motionBlur': {
      const raw = (stage.params as { readonly angle?: number; readonly distance?: number }).distance;
      // PS alignment: the user-facing distance is the TOTAL trail length, so
      // the kernel's inner radius — the quantity the reach pads project — is
      // HALF of it (kernel length = distance + 1). The halving happens EXACTLY
      // once, here in the radius derivation; the ceil formulas below stay in
      // plain r terms and the compose uniform's aux2 carries the same halved
      // radius (see MaskedFilterPass stageAuxPayload).
      const r = typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw / 2 : 0;
      const rawAngle = (stage.params as { readonly angle?: number }).angle;
      const angleDeg =
        typeof rawAngle === 'number' && Number.isFinite(rawAngle) ? rawAngle : 0;
      const rad = (angleDeg * Math.PI) / 180;
      // Screen coordinates (y down): 0 degrees points horizontally right, so
      // the kernel's x-extent is ceil(r·|cos|) and its y-extent ceil(r·|sin|).
      // The projection uses |sin|/|cos| only, so the PS counterclockwise
      // direction flip (-sin) does not change the pads. The tiny subtraction
      // absorbs float representation noise in the exact axis cases
      // (sin(pi) ~ 1e-16, cos(pi/2) ~ 6e-17 must pad 0, and cos(60 deg)
      // rounding just above 0.5 must stay at the true ceil) while any
      // genuinely larger projection still rounds up; the `|| 0` turns the
      // ceil-of-negative's -0 into +0.
      return {
        x: Math.ceil(r * Math.abs(Math.cos(rad)) - 1e-9) || 0,
        y: Math.ceil(r * Math.abs(Math.sin(rad)) - 1e-9) || 0,
      };
    }
    case 'mosaic':
    case 'noise':
    case 'filmGrain':
    case 'vignette':
    case 'dehaze':
    case 'dodge':
    case 'burn':
    case 'sponge':
    case 'redEye':
      // No convolution window: mosaic block values, the noise / film grain /
      // vignette contributions, the dehaze veil map, dodge / burn, sponge,
      // and red eye derive deterministically from the stage texel (and its
      // layer-local coordinate) alone (see the module header).
      return { x: 0, y: 0 };
  }
}

/**
 * The isotropic (worst-axis) reach of one stage in texels — `max` of the
 * per-edge pads from {@link filterStageReachEdgesTexels}. Kept for consumers
 * that express the window as a single scalar.
 */
export function filterStageReachTexels(stage: Pick<MaskedFilterStageDesc, 'category' | 'params'>): number {
  const edges = filterStageReachEdgesTexels(stage);
  return Math.max(edges.x, edges.y);
}

/**
 * Intersect two texel rects (integral). Returns `undefined` when the
 * intersection is empty (zero area).
 */
function intersectTexelRect(a: TexelRect, b: TexelRect): TexelRect | undefined {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.w, b.x + b.w);
  const y1 = Math.min(a.y + a.h, b.y + b.h);
  const w = x1 - x0;
  const h = y1 - y0;
  if (w <= 0 || h <= 0) return undefined;
  return { x: x0, y: y0, w, h };
}

export interface MaskedFilterRoiInput {
  /** The stage whose reach governs the read window. */
  readonly stage: Pick<MaskedFilterStageDesc, 'category' | 'params'>;
  /**
   * Painted mask bounds in LAYER-LOCAL texels. Absent = whole-layer stage:
   * the write ROI is the whole content window.
   */
  readonly maskBounds?: TexelRect;
  /**
   * The prepared content window in STAGE-texture texels — the rect the
   * upstream pipeline guarantees holds the layer's visible content. Absent =
   * the full texture.
   */
  readonly contentWindow?: TexelRect;
  /** Stage texture top-left inside the layer pixel grid (integral). */
  readonly texOriginX: number;
  readonly texOriginY: number;
  /** Stage texture size in texels. */
  readonly texWidth: number;
  readonly texHeight: number;
}

/**
 * Compute the disjoint write/read rects for one masked filter stage, or
 * `undefined` when the stage paints nothing inside the texture (mask outside
 * the content window, or an empty mask/content rect).
 *
 * WRITE ROI = maskBounds ∩ contentWindow, translated into stage texels
 * (integral). READ ROI = WRITE ROI expanded by the stage reach and clamped
 * to the stage texture — the Gaussian windowed-convolution rect the filtered
 * pass renders, so every write texel sees its full kernel support of real
 * source texels.
 */
export function computeMaskedFilterRoi(input: MaskedFilterRoiInput): MaskedFilterRoi | undefined {
  const { texOriginX, texOriginY, texWidth, texHeight } = input;
  if (texWidth <= 0 || texHeight <= 0) return undefined;

  // The stage texture's extent in LAYER-LOCAL texels (integral frame).
  const textureLocal: TexelRect = {
    x: texOriginX,
    y: texOriginY,
    w: texWidth,
    h: texHeight,
  };

  // WRITE rect candidates in layer-local texels: the mask bounds, clipped by
  // the texture (nothing outside the texture exists to write), then by the
  // content window (the stage must not dirty pixels beyond the content).
  let writeLocal: TexelRect | undefined = maskBoundsLocalRect(input.maskBounds, textureLocal);
  writeLocal = writeLocal ? intersectTexelRect(writeLocal, textureLocal) : undefined;
  if (writeLocal) {
    const content = input.contentWindow;
    if (content) {
      writeLocal = intersectTexelRect(writeLocal, {
        x: texOriginX + content.x,
        y: texOriginY + content.y,
        w: content.w,
        h: content.h,
      });
    }
  }
  if (!writeLocal) return undefined;

  // Translate into stage texels (pure integer translation) and floor/ceil the
  // edges outward so a fractional bound never clips a boundary texel.
  const writeX0 = Math.max(0, Math.floor(writeLocal.x - texOriginX));
  const writeY0 = Math.max(0, Math.floor(writeLocal.y - texOriginY));
  const writeX1 = Math.min(texWidth, Math.ceil(writeLocal.x + writeLocal.w - texOriginX));
  const writeY1 = Math.min(texHeight, Math.ceil(writeLocal.y + writeLocal.h - texOriginY));
  const writeRoi: TexelRect = {
    x: writeX0,
    y: writeY0,
    w: Math.max(0, writeX1 - writeX0),
    h: Math.max(0, writeY1 - writeY0),
  };
  if (writeRoi.w <= 0 || writeRoi.h <= 0) return undefined;

  // READ rect: write + the stage's per-edge reach, clamped to the texture.
  // Kept SEPARATE from the write rect on purpose — the dispatcher composes
  // only the write rect while the filtered pass renders this larger window.
  const reach = filterStageReachEdgesTexels(input.stage);
  const readRoi = expandTexelRectEdgesClamped(writeRoi, reach.x, reach.y, texWidth, texHeight);
  return { writeRoi, readRoi };
}

/**
 * Normalize the mask bounds into a LAYER-LOCAL integral rect. A mask whose
 * bounds are empty or non-finite paints nothing (`undefined`); fractional
 * bounds round OUTWARD (floor min / ceil max) so the painted weight is never
 * clipped by the rect maths.
 */
function maskBoundsLocalRect(
  maskBounds: TexelRect | undefined,
  textureLocal: TexelRect,
): TexelRect | undefined {
  if (!maskBounds) return textureLocal;
  if (
    !Number.isFinite(maskBounds.x) ||
    !Number.isFinite(maskBounds.y) ||
    !Number.isFinite(maskBounds.w) ||
    !Number.isFinite(maskBounds.h)
  ) {
    return undefined;
  }
  const x = Math.floor(maskBounds.x);
  const y = Math.floor(maskBounds.y);
  const w = Math.ceil(maskBounds.x + maskBounds.w) - x;
  const h = Math.ceil(maskBounds.y + maskBounds.h) - y;
  if (w <= 0 || h <= 0) return undefined;
  return { x, y, w, h };
}
