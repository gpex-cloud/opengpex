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
 * Preset thumbnail rendering — one live capture, N graded miniatures.
 *
 * The base miniature comes from `pixels.render.capture` (the SAME WebGPU
 * composite the canvas shows), downscaled so its longest edge stays within
 * `THUMB_SOURCE_MAX` px. Each preset thumbnail is then produced by applying
 * the preset's grade arms on CPU to a copy of that base.
 *
 * FIDELITY CONTRACT (what matches the applied-layer grade exactly vs what is
 * an approximation). The engine's `apply_adjust_chain` (adjust.wgsl) runs the
 * whole grade TRC-WRAPPED in the ENCODED display domain, and so does this CPU
 * grader on the captured display-track pixels — same space, same stage order
 * (white balance -> highlight/shadow -> brightness/contrast -> levels ->
 * curves -> colorBalance -> HSL bands -> fused colour matrix). Per arm:
 *
 * - levels / curves — EXACT math source: the shared LUT builders
 *   (`generateLevelsLUT` / `buildCurvesChannelTablesF32`) produce the same
 *   tables the GPU atlas samples. Residual difference is lookup style
 *   (nearest index here vs hardware linear filtering) — sub-code-value.
 * - saturation / hueRotate / channelMix — EXACT math source: the fused
 *   colour matrix is composed with the SAME pure matrices
 *   (`core/color/adjustMatrices.ts`) the GPU packer fuses into
 *   `color_matrix`, in the same left-multiply order, with the same channelMix
 *   constant offset.
 * - HSL colour bands — EXACT math source of the SHARED-SOURCE kind: the
 *   per-pixel band maths live in `core/color/hslBands.ts`, the module the
 *   WGSL literal band table is pinned to by the batch-1 guard test, so this
 *   arm reuses `bandWeights` / `rgbToHsl` / `hslToRgb` instead of
 *   re-transcribing a formula. That is exact BY CONSTRUCTION — a table or
 *   conversion edit updates the shader, this mirror and the guard in one
 *   commit; the mirror cannot drift the way a transcription could. Pixels
 *   arriving here are ALREADY working-gamut encoded values (the capture did
 *   the gamut fold), so `applyHslBands` performs no gamut conversion — that
 *   step exists only in the TAT sampling path.
 * - white balance / highlightShadow / brightness / contrast / colorBalance —
 *   FORMULA MIRRORS, not shared code: the GPU evaluates these operators
 *   IN-SHADER, so their formulas exist only in WGSL. This module transcribes
 *   the documented formulas (white-balance per-channel gains through the
 *   shared sRGB TRC pair, Rec.709 soft-window highlight/shadow gain, quadratic
 *   midtone brightness, tanh S-curve contrast, HSL-lightness zone-weighted
 *   colorBalance) with "keep in sync with adjust.wgsl" markers.
 *   A future WGSL edit that is not mirrored here degrades thumbnails only —
 *   the applied layer always uses the real GPU pipeline.
 *
 * @module plugins/base/drawers/AdjustmentDrawer/presets/preview
 */

import type { Frame, Layer } from '@opengpex/editor/core/types';
import type { SampledPixels } from '@opengpex/editor/core/engine/types';
import { sampleGpuRawData } from '@opengpex/editor/core/engine/utils/sample-utils';
import { tellDisplayProxyGamut } from '@opengpex/editor/core/color/policy';
import { generateLevelsLUT, buildCurvesChannelTablesF32 } from '@opengpex/editor/core/color/luts';
import { srgbToLinear, linearToSrgb } from '@opengpex/editor/core/color/trc';
import {
  ADJUST_IDENTITY_M9,
  adjustHueMatrix,
  adjustSaturationMatrix,
  mulAdjustMat3,
  type Mat9,
} from '@opengpex/editor/core/color/adjustMatrices';
import {
  filterNoiseCentered,
  filterNoiseSeedFromInstanceId,
  filmGrainDeviation,
  filmGrainMidtoneWeight,
  MASKED_FILTER_FILM_GRAIN_CELL_MIN,
  vignetteRadialWeight,
} from '@opengpex/editor/core/engine/gpu/shaders/maskedFilterCompose';
import type {
  FilmGrainFilterParams,
  NoiseFilterParams,
  VignetteFilterParams,
} from '@opengpex/editor/core/types/filters';
import { isPresetOwnedFilter } from '@opengpex/editor/core/layer/filters';
import type { PresetFilterEntry, PresetGradeState } from './preset-chain';
import { PRESET_IDENTITY } from './preset-chain';
import type { HslBandsState } from '@opengpex/editor/core/types/models';
import {
  HSL_BAND_NAMES,
  bandWeights,
  hslToRgb,
  rgbToHsl,
} from '@opengpex/editor/core/color/hslBands';
import { isIdentityHslBands } from '@opengpex/editor/core/helpers/adjustments';

/** Longest-edge cap for the captured source miniature. */
export const THUMB_SOURCE_MAX = 256;

/**
 * A captured thumb base plus the canvas colour space its pixels are encoded in.
 *
 * The bytes come from `sampleGpuRawData`, which encodes the display track into
 * `tellDisplayProxyGamut(docGamut)` — `'srgb'` for an sRGB document,
 * `'display-p3'` for any wider document. Every canvas and ImageData the thumb
 * pipeline touches MUST carry that same tag: the `ImageData` constructor
 * defaults to `'srgb'`, so untagged construction would mislabel P3-encoded
 * bytes, and `putImageData` of a mislabeled buffer silently shifts colour
 * (measured ~40/255 on saturated colours in Chrome 158). `renderPresetThumb`
 * and `renderPresetChainThumb` take the tag as an argument to keep every
 * stage of the chain in one space.
 */
export interface ThumbSource {
  readonly canvas: HTMLCanvasElement;
  readonly colorSpace: PredefinedColorSpace;
}

/** Snapshot scale that keeps the longest edge within `THUMB_SOURCE_MAX`. */
export function thumbCaptureScale(frame: Frame): number {
  const maxEdge = Math.max(frame.canvas.w, frame.canvas.h);
  return maxEdge > 0 ? Math.min(1, THUMB_SOURCE_MAX / maxEdge) : 1;
}

/**
 * The capture layer subset that yields a BASELINE-LOCKED thumbnail source.
 *
 * The default all-layers composite runs every layer's grade chain, including
 * the active layer's `adjustMasks`. With a preset already applied, that would
 * bake the preset into the base miniature and the next capture would grade
 * preset-on-preset. So the subset mirrors the default selection (visible,
 * non-group, non-host) but shallow-clones the active layer with its grade
 * chain stripped — an identity grade through the same pipeline — and with
 * the look's OWN filter instances (`origin: 'preset'`) stripped from its
 * filter chain for the same reason (a look must never bake itself into the
 * base it previews). Hand-added filter instances SURVIVE the strip: they are
 * the user's layer content, part of "this photo" like any other layer's
 * contribution. Every other layer passes through untouched, and the original
 * layer objects are never mutated.
 */
export function baselineCaptureLayers(frame: Frame, activeLayerId: string | undefined): Layer[] {
  return frame.layers.order
    .map((id) => frame.layers.byId[id])
    .filter((l) => !l.hostId && l.visible !== false && l.type !== 'group')
    .map((l) => {
      if (l.id !== activeLayerId) return l;
      const stripped: Layer = { ...l, adjustMasks: undefined };
      if (l.filters?.some(isPresetOwnedFilter)) {
        const remaining = l.filters.filter((f) => !isPresetOwnedFilter(f));
        stripped.filters = remaining.length > 0 ? remaining : undefined;
      }
      return stripped;
    });
}

/**
 * Capture the current composite as a display-track canvas. One round trip;
 * call once when the panel opens (or the active layer/frame changes), never
 * per frame. Returns the canvas together with the colour space its pixels
 * are encoded in — see {@link ThumbSource} for why the tag must travel with
 * the bytes.
 */
export async function captureThumbSource(
  frame: Frame,
  capture: (frame: Frame, opts: { layers: Layer[]; scale?: number }) => Promise<SampledPixels>,
  layers: Layer[],
): Promise<ThumbSource | null> {
  const snap = await capture(frame, { scale: thumbCaptureScale(frame), layers });
  // sampleGpuRawData converts the raw premultiplied-linear readback into the
  // display track: sRGB 8-bit for an sRGB document, Display-P3 8-bit for any
  // wider document (the same fold the viewport shows). Sampling one oversized
  // block centered on the coverage returns the whole snapshot (clipped to its
  // own bounds).
  const cx = snap.bounds.x + snap.bounds.w / 2;
  const cy = snap.bounds.y + snap.bounds.h / 2;
  const radius = Math.ceil(Math.max(snap.bounds.w, snap.bounds.h) * snap.scale) + 1;
  const block = sampleGpuRawData(snap, cx, cy, radius);
  if (!block || block.w <= 0 || block.h <= 0) return null;

  const rgb8 = block.rgb8;
  if (!rgb8) return null;

  // Tag canvas AND ImageData with the bytes' own space. The ImageData
  // constructor defaults to 'srgb'; leaving it off would mislabel P3-encoded
  // bytes and putImageData would hand the browser a wrong label.
  const colorSpace = tellDisplayProxyGamut(snap.gamut);
  const canvas = document.createElement('canvas');
  canvas.width = block.w;
  canvas.height = block.h;
  const ctx = canvas.getContext('2d', { colorSpace });
  if (!ctx) return null;
  ctx.putImageData(
    new ImageData(
      new Uint8ClampedArray(rgb8.buffer as ArrayBuffer, rgb8.byteOffset, block.w * block.h * 4),
      block.w,
      block.h,
      { colorSpace },
    ),
    0,
    0,
  );
  return { canvas, colorSpace };
}

// ─── CPU grade application ─────────────────────────────────────────────────────

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

/**
 * White balance operator — temperature/tint as per-channel GAINS in LINEAR
 * light, applied through the same decode -> gain -> encode round-trip the
 * shader uses (the chain runs TRC-wrapped in the ENCODED domain, so the gain
 * must happen in linear light between the shared sRGB TRC pair):
 *   r *= 1 + 0.15t + 0.08m
 *   g *= 1 - 0.12m
 *   b *= 1 - 0.15t + 0.08m        (t = temperature/100, m = tint/100)
 * Gain composition is a linear-light operation: it keeps a neutral grey
 * exactly neutral (a grey has equal channels and the gains are per-channel
 * scalars) and is endpoint-symmetric. `t === 0 && m === 0` is the shader's
 * identity fast path — bit-exact pass-through, no TRC round-trip cost.
 * KEEP IN SYNC WITH adjust.wgsl `adj_white_balance`.
 */
export function applyWhiteBalanceGains(
  rgb: readonly [number, number, number],
  t: number,
  m: number,
): [number, number, number] {
  if (t === 0 && m === 0) return [rgb[0], rgb[1], rgb[2]];
  const gainR = 1 + 0.15 * t + 0.08 * m;
  const gainG = 1 - 0.12 * m;
  const gainB = 1 - 0.15 * t + 0.08 * m;
  return [
    linearToSrgb(srgbToLinear(rgb[0]) * gainR),
    linearToSrgb(srgbToLinear(rgb[1]) * gainG),
    linearToSrgb(srgbToLinear(rgb[2]) * gainB),
  ];
}

/** CSS-style smoothstep — the WGSL primitive the soft windows are written with. */
function smoothstep(edge0: number, edge1: number, x: number): number {
  const t01 = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t01 * t01 * (3 - 2 * t01);
}

/**
 * Highlights/shadows operator — Rec.709 luma soft-window gain applied DIRECTLY
 * in the ENCODED domain (the same representation as brightness; the zone split
 * at encoded 0.5 is a perceptual landmark — display mid-grey):
 *   l  = dot(rgb, (0.2126, 0.7152, 0.0722))
 *   wh = smoothstep(0.5, 1.0, l)     (highlights own luma above mid-grey)
 *   wl = 1 - smoothstep(0.0, 0.5, l) (shadows own luma below mid-grey)
 *   rgb *= (1 + hi·wh) · (1 + sh·wl)
 * No output clamp here — the gain stays in [0, 4] for |slider| ≤ 1, so the
 * result is finite and non-negative; an encoded value pushed above 1 is the
 * same HDR pass-through zone every other operator in the chain respects (the
 * thumbnail write-back clamps to the 8-bit range).
 * KEEP IN SYNC WITH adjust.wgsl `adj_highlight_shadow`.
 */
export function applyHighlightShadow(
  rgb: readonly [number, number, number],
  hi: number,
  sh: number,
): [number, number, number] {
  const l = 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
  const wh = smoothstep(0.5, 1.0, l);
  const wl = 1 - smoothstep(0.0, 0.5, l);
  const gain = (1 + hi * wh) * (1 + sh * wl);
  return [rgb[0] * gain, rgb[1] * gain, rgb[2] * gain];
}

/**
 * Brightness operator — quadratic midtone lift, `x + t * 4x(1-x)`.
 * KEEP IN SYNC WITH adjust.wgsl `adj_brightness` (the operator formula lives
 * only in the shader; this is the documented v1-contract mirror).
 */
function applyBrightness(x: number, t: number): number {
  return clamp01(x + t * 4 * x * (1 - x));
}

/**
 * Contrast operator — normalised tanh S-curve pivoted on 0.5 (c > 0 steepens
 * around mid grey, c < 0 compresses linearly toward it); |c| < 0.001 is the
 * shader's identity fast path.
 * KEEP IN SYNC WITH adjust.wgsl `adj_contrast`.
 */
function applyContrast(x: number, c: number): number {
  if (Math.abs(c) < 0.001) return x;
  if (c > 0) {
    const factor = 1 + c * 4;
    const normDenom = Math.tanh(factor * 0.5);
    return clamp01(0.5 + (0.5 * Math.tanh(factor * (x - 0.5))) / normDenom);
  }
  return clamp01(0.5 + (x - 0.5) * (1 + c));
}

/**
 * Color balance zone weights — HSL-lightness split (`L = (max+min)/2`),
 * `(1-L)^2 / 4L(1-L) / L^2` each scaled by 0.25, exactly as the shader.
 * KEEP IN SYNC WITH adjust.wgsl `adj_color_balance`.
 */
function balanceWeights(r: number, g: number, b: number): { ws: number; wm: number; wh: number } {
  const lRaw = (Math.max(r, g, b) + Math.min(r, g, b)) * 0.5;
  const l = clamp01(lRaw);
  const oneMinusL = 1 - l;
  return {
    ws: oneMinusL * oneMinusL * 0.25,
    wm: 4 * l * oneMinusL * 0.25,
    wh: l * l * 0.25,
  };
}

/**
 * HSL colour-band mixer — the CPU mirror of `adj_hsl_bands` (adjust.wgsl).
 * Unlike the formula-mirror operators above, this arm is a SHARED-SOURCE
 * mirror: the band table, per-hue weights and the standard CSS HSL
 * conversions are imported from `core/color/hslBands.ts`, the single module
 * the WGSL's literal band table is pinned to by a guard test — so this mirror
 * and the GPU cannot disagree by construction (see the module FIDELITY
 * CONTRACT). The per-texel algorithm, in the GPU's FIXED arm order
 * hue -> saturation -> lightness:
 *   1. absent / all-identity arm  -> input bit-exactly (zero fast path);
 *   2. any channel > 1            -> input bit-exactly (the chain's HDR
 *      pass-through zone — band classification is undefined there and the
 *      shader returns early too);
 *   3. rgb -> HSL (standard CSS construction);
 *   4. band weights w(h), a partition of unity over the 8 bands;
 *   5. hue shift:  H' = H + Σ ŵᵢ·(hueᵢ × 0.3°)  (slider ±100 -> ±30°);
 *   6. saturation: S' = clamp(S × (1 + Σ ŵᵢ·satᵢ/100), 0, 1);
 *   7. HSL -> rgb;
 *   8. lightness — chroma-gated bounded midtone curve, hue-preserving (the
 *      dusk-haze defect fix; full rationale in the WGSL `adj_hsl_bands`
 *      comment, mirrored contract):
 *        g = lightGain × chroma of the post-hue/sat pixel — chroma
 *          (max−min) modulates linearly with NO threshold, so it is
 *          continuous to zero on both pale bright haze AND dark noise
 *          (where relative saturation s_hsv would explode to 0.5 on 1/255
 *          noise) — a JPEG macroblock boundary can no longer flip between
 *          band gains;
 *        g    = lightGain · gate;
 *        luma'= luma + g·luma·(1−luma) — a Rec.709-luma-scalar curve
 *          bounded in [0,1] for |g| ≤ 1 (the old uniform ×(1+g) clipped
 *          every already-bright pixel straight to white);
 *        rgb ×= luma'/max(luma, 1e-6) — ratio scaling preserves hue and
 *          per-channel ratios exactly; near-black falls back to (1 + g).
 * Domain note: preview pixels are ALREADY working-gamut encoded values (the
 * capture performed the gamut fold), so no gamut conversion happens here —
 * that conversion exists only in the TAT sampling path.
 */
export function applyHslBands(
  rgb: readonly [number, number, number],
  bands: HslBandsState | undefined,
): [number, number, number] {
  if (!bands || isIdentityHslBands(bands)) return [rgb[0], rgb[1], rgb[2]];
  if (rgb[0] > 1 || rgb[1] > 1 || rgb[2] > 1) return [rgb[0], rgb[1], rgb[2]];
  const { h, s, l } = rgbToHsl(rgb);
  const w = bandWeights(h);
  let hueShiftDeg = 0;
  let satGain = 0;
  let lightGain = 0;
  for (let i = 0; i < HSL_BAND_NAMES.length; i++) {
    const trio = bands[HSL_BAND_NAMES[i] as keyof HslBandsState];
    hueShiftDeg += w[i] * ((trio?.hue ?? 0) * 0.3);
    satGain += w[i] * ((trio?.saturation ?? 0) / 100);
    lightGain += w[i] * ((trio?.lightness ?? 0) / 100);
  }
  const s2 = clamp01(s * (1 + satGain));
  const [r2, g2, b2] = hslToRgb(h + hueShiftDeg, s2, l);
  // Hue/sat luminance renormalization: rotating hue
  // moves encoded luma (Rec.709 weights 0.21/0.72/0.07), which in
  // low-chroma haze varies with the noise-driven hue — patchy brightness
  // mottling. Rescale so luma equals the PRE-rotation value: hue and
  // saturation become strictly luminance-neutral.
  const lumBefore = rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
  const lumAfter = r2 * 0.2126 + g2 * 0.7152 + b2 * 0.0722;
  const hueScale = lumAfter < 1e-6 ? 1 : lumBefore / Math.max(lumAfter, 1e-6);
  const rn: [number, number, number] = [r2 * hueScale, g2 * hueScale, b2 * hueScale];
  // Lightness — chroma-modulated bounded midtone curve, hue-preserving (the
  // exact contract of the WGSL `adj_hsl_bands` lightness step; see the
  // shader comment for the two defects this shape fixes: neutral-axis
  // macroblock seams and highlight blowout):
  //   g     = lightGain × chroma (max−min of the post-hue/sat pixel; linear,
  //           zero-threshold — continuous to zero on BOTH pale bright haze
  //           AND dark noise, where relative saturation would explode)
  //   luma' = luma + g·luma·(1−luma)          (bounded in [0,1] for |g| ≤ 1)
  //   rgb  ×= luma'/max(luma, 1e-6), falling back to (1 + g) near black.
  const chroma = Math.max(rn[0], rn[1], rn[2]) - Math.min(rn[0], rn[1], rn[2]);
  const g = lightGain * chroma;
  const lum = rn[0] * 0.2126 + rn[1] * 0.7152 + rn[2] * 0.0722;
  const lum2 = lum + g * lum * (1 - lum);
  const scale = lum < 1e-4 ? 1 + g : lum2 / Math.max(lum, 1e-6);
  return [rn[0] * scale, rn[1] * scale, rn[2] * scale];
}

/**
 * Apply a strength-resolved preset grade to `target`, sampling pixels from
 * `base`. Both canvases hold display-track pixels in the SAME colour space —
 * pass the `colorSpace` the base was captured with (`ThumbSource.colorSpace`):
 * `target`'s 2D context is created here (first `getContext` call wins), and an
 * untagged context would default to sRGB and mislabel P3-encoded bytes. A
 * neutral grade is a plain blit. Stage order mirrors the engine's
 * `apply_stage` exactly: white balance -> highlight/shadow ->
 * brightness/contrast (basic point-ops) -> levels -> curves -> colorBalance ->
 * HSL colour bands -> fused colour matrix (saturation·hue·channelMix +
 * constant).
 */
export function renderPresetThumb(
  base: HTMLCanvasElement,
  target: HTMLCanvasElement,
  state: PresetGradeState,
  colorSpace: PredefinedColorSpace,
): void {
  const w = base.width;
  const h = base.height;
  target.width = w;
  target.height = h;
  const tctx = target.getContext('2d', { colorSpace });
  if (!tctx) return;
  // `base`'s context already exists (created by the capture); the tag here
  // returns that same context and documents the space the bytes live in.
  const bctx = base.getContext('2d', { colorSpace });
  if (!bctx) return;
  const img = bctx.getImageData(0, 0, w, h, { colorSpace });
  const d = img.data;

  const adj = state.adjustments;
  // Scalar-arm trigger: ANY basic scalar present routes the stage through the
  // point-op path (absent scalars resolve to identity there — zero
  // temperature/tint skips the TRC round-trip, zero highlights/shadows and
  // absent brightness/contrast are exact identity multipliers).
  const hasBasicScalars = !!adj && (
    adj.brightness !== undefined || adj.contrast !== undefined ||
    adj.temperature !== undefined || adj.tint !== undefined ||
    adj.highlights !== undefined || adj.shadows !== undefined
  );
  const hasMatrixArm = !!adj && (
    (adj.saturation !== undefined && adj.saturation !== 100) ||
    (adj.hueRotate !== undefined && adj.hueRotate !== 0)
  ) || !!state.channelMix;
  const hasLevels = !!state.levels;
  const hasCurves = !!state.curves;
  const hasBalance = !!state.colorBalance;
  // HSL-band trigger: only a band arm that actually deviates from identity
  // pays the per-pixel classification cost (the helper is a bit-exact
  // identity at its zero value — the same per-operator trigger convention).
  const hasHslBands = !!state.hsl && !isIdentityHslBands(state.hsl);

  if (!hasBasicScalars && !hasMatrixArm && !hasLevels && !hasCurves && !hasBalance && !hasHslBands) {
    tctx.putImageData(img, 0, 0);
    return;
  }

  // Shared LUT math — the exact tables the GPU samples for levels/curves.
  const levelsLut = hasLevels
    ? (generateLevelsLUT(
        {
          inputBlack: state.levels!.inputBlack ?? PRESET_IDENTITY.levels.inputBlack,
          inputWhite: state.levels!.inputWhite ?? PRESET_IDENTITY.levels.inputWhite,
          gamma: state.levels!.gamma ?? PRESET_IDENTITY.levels.gamma,
          outputBlack: state.levels!.outputBlack ?? PRESET_IDENTITY.levels.outputBlack,
          outputWhite: state.levels!.outputWhite ?? PRESET_IDENTITY.levels.outputWhite,
        },
        256,
        'f32',
      ) as Float32Array)
    : null;
  const [curveR, curveG, curveB] = hasCurves
    ? buildCurvesChannelTablesF32(state.curves, 256)
    : [null, null, null];

  // Basic scalars, normalised exactly like the GPU packer (brightness/contrast
  // percent clamped to [0,200] then shifted to [-1,1]; white balance and
  // highlight/shadow sliders clamped to [-100,100] then scaled by 1/100).
  const brightnessT = hasBasicScalars
    ? (Math.min(200, Math.max(0, adj?.brightness ?? 100)) - 100) / 100
    : 0;
  const contrastC = hasBasicScalars
    ? (Math.min(200, Math.max(0, adj?.contrast ?? 100)) - 100) / 100
    : 0;
  // Per-operator triggers use field presence: each helper is an exact identity
  // at its zero value, so only fields the preset actually carries pay any cost.
  const hasWhiteBalance = !!adj &&
    (adj.temperature !== undefined || adj.tint !== undefined);
  const hasHighlightShadow = !!adj &&
    (adj.highlights !== undefined || adj.shadows !== undefined);
  const wbT = adj?.temperature !== undefined
    ? Math.min(100, Math.max(-100, adj.temperature)) / 100
    : 0;
  const wbM = adj?.tint !== undefined
    ? Math.min(100, Math.max(-100, adj.tint)) / 100
    : 0;
  const hsHi = adj?.highlights !== undefined
    ? Math.min(100, Math.max(-100, adj.highlights)) / 100
    : 0;
  const hsSh = adj?.shadows !== undefined
    ? Math.min(100, Math.max(-100, adj.shadows)) / 100
    : 0;

  // Fused colour matrix — composed with the SAME pure matrices the GPU packer
  // uses (left-multiplied, saturation -> hueRotate -> channelMix) plus the
  // channelMix constant offset. `out = M * v + constant`.
  let matrix: Mat9 = ADJUST_IDENTITY_M9;
  let constant: [number, number, number] = [0, 0, 0];
  if (adj && adj.saturation !== undefined && adj.saturation !== 100) {
    matrix = mulAdjustMat3(adjustSaturationMatrix(adj.saturation), matrix);
  }
  if (adj && adj.hueRotate !== undefined && adj.hueRotate !== 0) {
    matrix = mulAdjustMat3(adjustHueMatrix(adj.hueRotate), matrix);
  }
  const mix = state.channelMix;
  if (mix) {
    const id = ADJUST_IDENTITY_M9;
    const r = mix.red ?? [id[0], id[1], id[2]];
    const g = mix.green ?? [id[3], id[4], id[5]];
    const b = mix.blue ?? [id[6], id[7], id[8]];
    // Row-major channelMix matrix: red row 0, green row 1, blue row 2. The
    // FULL matrix is left-multiplied in one shot (never row-by-row — the
    // shader's fused matrix reads all three outputs from the same input
    // vector, so sequential row application would diverge on dense rows).
    matrix = mulAdjustMat3([r[0], r[1], r[2], g[0], g[1], g[2], b[0], b[1], b[2]] as Mat9, matrix);
    if (mix.constant) constant = [mix.constant[0], mix.constant[1], mix.constant[2]];
  }
  const matrixIsIdentity =
    matrix === ADJUST_IDENTITY_M9 ||
    (matrix[0] === 1 && matrix[1] === 0 && matrix[2] === 0 &&
      matrix[3] === 0 && matrix[4] === 1 && matrix[5] === 0 &&
      matrix[6] === 0 && matrix[7] === 0 && matrix[8] === 1 &&
      constant[0] === 0 && constant[1] === 0 && constant[2] === 0);

  const bal = state.colorBalance;
  // colorBalance offsets arrive as [-100,100] slider values; the shader's
  // CB_STRENGTH pre-scale is 1/100 — same normalisation here.
  const balS = [(bal?.shadows?.[0] ?? 0) / 100, (bal?.shadows?.[1] ?? 0) / 100, (bal?.shadows?.[2] ?? 0) / 100] as const;
  const balM = [(bal?.midtones?.[0] ?? 0) / 100, (bal?.midtones?.[1] ?? 0) / 100, (bal?.midtones?.[2] ?? 0) / 100] as const;
  const balH = [(bal?.highlights?.[0] ?? 0) / 100, (bal?.highlights?.[1] ?? 0) / 100, (bal?.highlights?.[2] ?? 0) / 100] as const;

  const sampleLut = (table: Float32Array, v: number): number =>
    table[Math.round(clamp01(v) * 255)];

  for (let i = 0; i < d.length; i += 4) {
    let r = d[i] / 255;
    let g = d[i + 1] / 255;
    let b = d[i + 2] / 255;

    // Stage 1 — basic point-ops, in the module's develop order: white balance
    // (linear-light gains through a local TRC round-trip) -> highlight/shadow
    // (plain encoded-domain soft-window gain) -> brightness -> contrast.
    if (hasBasicScalars) {
      if (hasWhiteBalance) {
        [r, g, b] = applyWhiteBalanceGains([r, g, b], wbT, wbM);
      }
      if (hasHighlightShadow) {
        [r, g, b] = applyHighlightShadow([r, g, b], hsHi, hsSh);
      }
      r = applyBrightness(r, brightnessT);
      g = applyBrightness(g, brightnessT);
      b = applyBrightness(b, brightnessT);
      r = applyContrast(r, contrastC);
      g = applyContrast(g, contrastC);
      b = applyContrast(b, contrastC);
    }
    // Stage 2 — levels.
    if (levelsLut) {
      r = sampleLut(levelsLut, r);
      g = sampleLut(levelsLut, g);
      b = sampleLut(levelsLut, b);
    }
    // Stage 3 — curves.
    if (curveR) {
      r = sampleLut(curveR, r);
      g = sampleLut(curveG, g);
      b = sampleLut(curveB, b);
    }
    // Stage 4 — color balance.
    if (hasBalance) {
      const { ws, wm, wh } = balanceWeights(r, g, b);
      r += balS[0] * ws + balM[0] * wm + balH[0] * wh;
      g += balS[1] * ws + balM[1] * wm + balH[1] * wh;
      b += balS[2] * ws + balM[2] * wm + balH[2] * wh;
    }
    // Stage 5 — HSL colour bands (after colorBalance, before the fused
    // matrix — the GPU's in-stage order; shared-source exact, see
    // `applyHslBands`).
    if (hasHslBands) {
      [r, g, b] = applyHslBands([r, g, b], state.hsl);
    }
    // Stage 6 — fused colour matrix + constant.
    if (!matrixIsIdentity) {
      const nr = matrix[0] * r + matrix[1] * g + matrix[2] * b + constant[0];
      const ng = matrix[3] * r + matrix[4] * g + matrix[5] * b + constant[1];
      const nb = matrix[6] * r + matrix[7] * g + matrix[8] * b + constant[2];
      r = nr;
      g = ng;
      b = nb;
    }

    d[i] = clamp01(r) * 255;
    d[i + 1] = clamp01(g) * 255;
    d[i + 2] = clamp01(b) * 255;
  }
  tctx.putImageData(img, 0, 0);
}

/**
 * Render a preset's full grade CHAIN onto one thumbnail: each stage is graded
 * sequentially (the output canvas of one stage feeds the next, mirroring the
 * renderer's stage order), then the final composite is blitted into `target`
 * at its size. Every canvas (intermediate stages included) is tagged with the
 * base's colour space — see {@link renderPresetThumb}. An empty or
 * all-disabled chain is a plain blit of `base`.
 */
export function renderPresetChainThumb(
  base: HTMLCanvasElement,
  target: HTMLCanvasElement,
  chain: ReadonlyArray<{ grade: PresetGradeState; enabled?: boolean }>,
  colorSpace: PredefinedColorSpace,
): void {
  let src = base;
  for (const entry of chain) {
    if (entry.enabled === false) continue;
    const stage = document.createElement('canvas');
    renderPresetThumb(src, stage, entry.grade, colorSpace);
    src = stage;
  }
  renderPresetThumb(src, target, {}, colorSpace);
}

// ─── Look filter-segment mirrors (noise + vignette) ────────────────────────────

/**
 * Preview-fixed grain instance seed source. Live layer instances derive
 * their grain seed from their own instance id; a thumbnail has no instance,
 * so every look card hashes this fixed id instead — stable across captures
 * and reloads, and mixed with the entry's user seed exactly the way
 * `MaskedFilterPass` mixes it for live instances (0 = AUTO keeps the
 * instance seed; non-zero is hashed in).
 */
const THUMB_NOISE_INSTANCE_ID = 'preset-thumb';

export function previewNoiseSeed(userSeed: number): number {
  const instanceSeed = filterNoiseSeedFromInstanceId(THUMB_NOISE_INSTANCE_ID);
  const s = Math.floor(userSeed);
  return s === 0 ? instanceSeed : (Math.imul(s, 0x9e3779b1) ^ instanceSeed) >>> 0;
}

/**
 * Add Noise on one thumbnail texel — the CPU mirror of the WGSL
 * `noise_target`. Preview bytes are ALREADY in the encoded display domain
 * (the capture folded the gamut), which is exactly the domain the WGSL
 * injects grain in (`enc + centered * amount * alpha`), so the move applies
 * directly with no TRC round trip. The grain PATTERN is the shared-source
 * hash (`filterNoiseCentered` — bit-identical integer arithmetic, so the
 * pattern cannot drift the way a transcription could); only the pixel
 * coordinates differ from a live instance (the thumbnail's own grid, with a
 * preview-fixed seed), which makes the pattern an approximation of the
 * applied layer's grain — same amplitude, same distribution, different
 * per-texel draw. KEEP IN SYNC WITH maskedFilterCompose `noise_target`.
 */
export function applyNoiseGrainRgb(
  rgb: readonly [number, number, number],
  pxX: number,
  pxY: number,
  params: NoiseFilterParams,
  seed: number,
  alpha = 1,
): [number, number, number] {
  const amount = Math.min(1, Math.max(0, params.amount / 100));
  if (amount <= 0) return [rgb[0], rgb[1], rgb[2]];
  const centered = filterNoiseCentered(
    seed,
    pxX,
    pxY,
    params.monochrome !== false,
    params.distribution === 'gaussian',
  );
  return [
    clamp01(rgb[0] + centered[0] * (amount * alpha)),
    clamp01(rgb[1] + centered[1] * (amount * alpha)),
    clamp01(rgb[2] + centered[2] * (amount * alpha)),
  ];
}

/**
 * Vignette on one thumbnail texel — the CPU mirror of the WGSL
 * `vignette_target`: multiplicative radial gain in the encoded domain. The
 * GEOMETRY is the shared-source `vignetteRadialWeight` (the exact falloff
 * the GPU evaluates — offset, roundness and the smoothstep window are
 * bit-identical by construction); only the texture dimensions differ (the
 * thumbnail's own). Percent params normalize exactly the way
 * `MaskedFilterPass` packs the uniforms (amount /100, geometry /100,
 * offset /200). KEEP IN SYNC WITH maskedFilterCompose `vignette_target`.
 */
export function applyVignetteRgb(
  rgb: readonly [number, number, number],
  pxX: number,
  pxY: number,
  texWidth: number,
  texHeight: number,
  params: VignetteFilterParams,
  alpha = 1,
): [number, number, number] {
  const amount = Math.min(1, Math.max(-1, params.amount / 100));
  if (amount === 0) return [rgb[0], rgb[1], rgb[2]];
  const w = vignetteRadialWeight(
    pxX,
    pxY,
    texWidth,
    texHeight,
    params.midpoint / 100,
    params.feather / 100,
    params.offsetX / 200,
    params.offsetY / 200,
    params.roundness / 100,
  );
  if (w <= 0) return [rgb[0], rgb[1], rgb[2]];
  const gain = 1 + amount * w * alpha;
  return [clamp01(rgb[0] * gain), clamp01(rgb[1] * gain), clamp01(rgb[2] * gain)];
}

/**
 * Film Grain on one thumbnail texel — the CPU mirror of the WGSL
 * `film_grain_target`. The deviation / midtone weighting are the
 * SHARED-SOURCE mirrors (`filmGrainDeviation` / `filmGrainMidtoneWeight` —
 * the exact functions the TS evaluator pins, so the pattern and the
 * luminance response cannot drift).
 *
 * `grainScale` maps the clump cell into the thumbnail's grid — via a
 * FLOOR-COMPRESSED linear mapping, not a raw multiply: the live filter runs
 * at layer resolution, while the thumb source is downscaled to
 * `THUMB_SOURCE_MAX` (a 4000px image captures at ~0.064, where a
 * proportional cell would collapse below one thumb texel and ALL octaves
 * would alias into per-pixel white noise). Instead the cell compresses
 * toward the 1px floor: `cell = 1 + (size - 1) * clamp(grainScale, 0.3, 1)`
 * — exact at full resolution (scale 1), monotone and per-look DISTINCT on
 * cards (a size 3.5 look keeps visibly coarser clumps than a size 1.5
 * look). KEEP IN SYNC WITH maskedFilterCompose `film_grain_target`.
 */
export function applyFilmGrainRgb(
  rgb: readonly [number, number, number],
  pxX: number,
  pxY: number,
  params: FilmGrainFilterParams,
  seed: number,
  grainScale: number,
  alpha = 1,
): [number, number, number] {
  const amount = Math.min(1, Math.max(0, params.amount / 100));
  if (amount <= 0) return [rgb[0], rgb[1], rgb[2]];
  // rgb arrives as the encoded display-domain value (same domain the WGSL
  // injects in).
  const luma = 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
  const weight = filmGrainMidtoneWeight(luma);
  const k = Math.min(1, Math.max(0.3, grainScale));
  const cell = Math.max(MASKED_FILTER_FILM_GRAIN_CELL_MIN, 1 + (params.size - 1) * k);
  const deviation = filmGrainDeviation(seed, pxX, pxY, cell, params.roughness / 100);
  const delta = deviation * weight * (amount * alpha);
  return [
    clamp01(rgb[0] + delta),
    clamp01(rgb[1] + delta),
    clamp01(rgb[2] + delta),
  ];
}

/**
 * Render one look's FULL payload onto a thumbnail — the grade chain first
 * (see {@link renderPresetChainThumb}), then the filter segment applied
 * per-texel in chain order. The filter mirrors cover the whole-image
 * categories the official looks use (noise + filmGrain + vignette); any
 * other category degrades to a passthrough stage in the preview only (the
 * applied layer always uses the real GPU pipeline — the same degradation
 * rule the formula-mirror grade operators follow). Entries marked localized
 * (painted mask / gradient / selection coverage) are skipped: a thumbnail
 * shows the whole-image look; localization is post-apply editing.
 *
 * `grainScale` is the thumb capture scale (`thumbCaptureScale(frame)`):
 * grain cell sizes are layer-logical px, and the thumb source is downscaled,
 * so the film grain's clump cells must shrink proportionally on the card
 * (see {@link applyFilmGrainRgb}).
 */
export function renderPresetLookThumb(
  base: HTMLCanvasElement,
  target: HTMLCanvasElement,
  chain: ReadonlyArray<{ grade: PresetGradeState; enabled?: boolean }>,
  filters: readonly PresetFilterEntry[] | undefined,
  colorSpace: PredefinedColorSpace,
  grainScale = 1,
): void {
  if (!filters || filters.length === 0) {
    renderPresetChainThumb(base, target, chain, colorSpace);
    return;
  }
  // Grade chain onto an intermediate, then the filter segment onto `target`.
  const graded = document.createElement('canvas');
  renderPresetChainThumb(base, graded, chain, colorSpace);
  target.width = graded.width;
  target.height = graded.height;
  const tctx = target.getContext('2d', { colorSpace });
  const gctx = graded.getContext('2d', { colorSpace });
  if (!tctx || !gctx) return;
  tctx.drawImage(graded, 0, 0);
  const active = filters.filter(
    (f) =>
      f.enabled !== false &&
      (f.category === 'noise' || f.category === 'filmGrain' || f.category === 'vignette'),
  );
  if (active.length === 0) return;
  const w = target.width;
  const h = target.height;
  const img = tctx.getImageData(0, 0, w, h, { colorSpace });
  const d = img.data;
  // Mirror the live application order: one filter stage at a time over the
  // whole image, entries in segment order.
  for (const entry of active) {
    const seed =
      entry.category === 'noise' || entry.category === 'filmGrain'
        ? previewNoiseSeed(
            (entry.params as NoiseFilterParams | FilmGrainFilterParams).seed ?? 0,
          )
        : 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const a = d[i + 3] / 255;
        let r = d[i] / 255;
        let g = d[i + 1] / 255;
        let b = d[i + 2] / 255;
        if (entry.category === 'noise') {
          [r, g, b] = applyNoiseGrainRgb([r, g, b], x, y, entry.params as NoiseFilterParams, seed, a);
        } else if (entry.category === 'filmGrain') {
          [r, g, b] = applyFilmGrainRgb(
            [r, g, b],
            x,
            y,
            entry.params as FilmGrainFilterParams,
            seed,
            grainScale,
            a,
          );
        } else {
          [r, g, b] = applyVignetteRgb([r, g, b], x, y, w, h, entry.params as VignetteFilterParams, a);
        }
        d[i] = r * 255;
        d[i + 1] = g * 255;
        d[i + 2] = b * 255;
      }
    }
  }
  tctx.putImageData(img, 0, 0);
}
