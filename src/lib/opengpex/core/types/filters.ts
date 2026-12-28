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
 * Pixel Filter Types: Declarative, serializable non-destructive pixel filter
 * chain definitions stored on `Layer.filters`.
 */

import type { LocalPolygon, LocalRect } from './primitives';
import type { GradientCoverage } from './models';

/**
 * Which surfaces a pixel filter category is exposed on:
 * - `'canvas'`  — a whole-image FiltersDrawer row only (applies to the whole
 *   canvas; no retouch brush mode);
 * - `'retouch'` — a brush-only retouch tool owned by the RetouchOverlay
 *   (paints filter-mask coverage through strokes; never a drawer row,
 *   birth dial, or adjusted-category badge);
 * - `'all'`     — the same category exists on BOTH surfaces (whole-image
 *   row and retouch brush mode).
 */
export type FilterSurface = 'canvas' | 'retouch' | 'all';

/**
 * Ordered list of supported pixel filter categories — THE single source of
 * truth for the category vocabulary AND its surface classification. The
 * `FilterCategory` union and every derived surface vocabulary (the drawer's
 * whole-image category set, the retouch brush category set) derive from this
 * array, so adding a category is a one-entry change here that forces the
 * surface decision at compile time and every exhaustive table, command
 * surface, and UI listing follows.
 */
export const FILTER_CATEGORIES = [
  { name: 'blur',       surface: 'all' },
  { name: 'sharpen',    surface: 'all' },
  { name: 'mosaic',     surface: 'all' },
  { name: 'noise',      surface: 'canvas' },
  { name: 'filmGrain',  surface: 'canvas' },
  { name: 'vignette',   surface: 'canvas' },
  { name: 'motionBlur', surface: 'canvas' },
  { name: 'clarity',    surface: 'canvas' },
  { name: 'texture',    surface: 'canvas' },
  { name: 'dehaze',     surface: 'canvas' },
  { name: 'dodge',      surface: 'retouch' },
  { name: 'burn',       surface: 'retouch' },
  { name: 'sponge',     surface: 'retouch' },
  { name: 'redEye',     surface: 'retouch' },
] as const;

/** Supported non-destructive pixel filter categories (derived). */
export type FilterCategory = (typeof FILTER_CATEGORIES)[number]['name'];

/** The surfaces each category is exposed on (derived from the descriptor array). */
export type FilterSurfaceOf<K extends FilterCategory> = Extract<
  (typeof FILTER_CATEGORIES)[number],
  { name: K }
>['surface'];

/** Categories with a whole-image FiltersDrawer surface (`'canvas'` or `'all'`). */
export type CanvasFilterCategory = {
  [K in FilterCategory]: FilterSurfaceOf<K> extends 'retouch' ? never : K;
}[FilterCategory];

/** Categories carried by a retouch brush surface (`'retouch'` or `'all'`). */
export type RetouchFilterCategory = {
  [K in FilterCategory]: FilterSurfaceOf<K> extends 'canvas' ? never : K;
}[FilterCategory];

/** Runtime name → surface lookup derived from the descriptor array (exhaustive
 * by construction: every category carries exactly one classification). */
const FILTER_SURFACE_BY_NAME = Object.fromEntries(
  FILTER_CATEGORIES.map((entry) => [entry.name, entry.surface]),
) as Record<FilterCategory, FilterSurface>;

/** Narrows a category to one that carries a whole-image FiltersDrawer surface. */
export function isCanvasFilterCategory(
  category: FilterCategory,
): category is CanvasFilterCategory {
  return FILTER_SURFACE_BY_NAME[category] !== 'retouch';
}

/** Gaussian blur filter parameters. */
export interface BlurFilterParams {
  /** Gaussian blur sigma in layer-logical pixels (range 1..20). */
  sigma: number;
}

/** Unsharp-mask sharpen filter parameters. */
export interface SharpenFilterParams {
  /** Sharpen strength multiplier (range 0..1). */
  strength: number;
}

/** Pixelation mosaic filter parameters. */
export interface MosaicFilterParams {
  /** Mosaic cell width/height in pixels (range 2..128). */
  blockSize: number;
}

/** Add Noise grain distribution. */
export type NoiseDistribution = 'uniform' | 'gaussian';

/** Add Noise filter parameters (film-grain style noise). */
export interface NoiseFilterParams {
  /** Noise amplitude in percent (range 0..100; 100 = full-scale deviation). */
  amount: number;
  /**
   * True = luminance noise (one gray value per texel, the film-grain look);
   * false = independent per-channel RGB noise (colour noise).
   */
  monochrome: boolean;
  /**
   * Grain distribution: 'uniform' = flat deviation across ±amount (the
   * classic film-grain); 'gaussian' = bell-shaped deviation centred on zero
   * (softer, photo-like grain — most mass near zero, rare spikes at the
   * extremes). Both ride the same amount scaling.
   */
  distribution: NoiseDistribution;
  /**
   * User grain seed (0 = AUTO: the seed derives from the filter instance id,
   * the legacy behaviour — the same instance regenerates the identical
   * pattern every frame). A non-zero value pins the grain pattern so two
   * differently-tuned noise instances can share identical grain, while
   * still staying deterministic per instance.
   */
  seed: number;
}

/**
 * Film Grain filter parameters — the silver-halide grain emulation. Unlike
 * {@link NoiseFilterParams} (the per-pixel digital noise, kept byte-stable
 * for anti-banding / sensor-noise uses), this category models the physical
 * film response: spatially CORRELATED clumps (multi-octave smooth value
 * noise — real grain is clumps of silver crystals, not independent
 * speckle), amplitude weighted toward the MIDTONES (dense film layers respond
 * less in deep shadows and saturated highlights), and a near-gaussian
 * deviation (the octave sum, never the flat uniform distribution whose full
 * amplitude spikes read as sandpaper).
 */
export interface FilmGrainFilterParams {
  /** Peak grain amplitude in percent (range 0..100). 0 = the exact identity. */
  amount: number;
  /**
   * Grain clump (cell) size in layer-logical px (range 1..3 — deliberately
   * tight: the coarse octave rides at size×2, and a wide coarse cell is
   * what renders as smooth luminance clouds instead of grain). 1 = fine
   * near-noise texture; 2 approximates the generic 35mm look. The octaves
   * ride at size×2 / size / size×0.5 around this base cell.
   */
  size: number;
  /**
   * Roughness — the fine-vs-coarse octave mix weight in percent (0..100).
   * 50 is the neutral film profile (octave weights 17/33/50 coarse to
   * fine, FINE-band dominant: film texture lives at the grain-particle
   * scale); 0 leans toward soft smooth clumps, 100 pushes a harsh,
   * digital-leaning fine speckle.
   */
  roughness: number;
  /**
   * User grain seed (0 = AUTO: the seed derives from the filter instance
   * id, the same convention and mixing as the noise filter's seed).
   */
  seed: number;
}

/** Vignette filter parameters (radial exposure falloff toward the corners). */
export interface VignetteFilterParams {
  /**
   * Peak strength in percent (range -100..100): negative darkens the rim,
   * positive brightens it.
   */
  amount: number;
  /** Normalized falloff start radius in percent (0..100; 100 = almost no effect). */
  midpoint: number;
  /** Edge transition softness in percent (0..100; 0 = hard rim, 100 = full spread). */
  feather: number;
  /**
   * Horizontal centre offset in percent (range -100..100; 0 = centred).
   * 100 shifts the falloff centre half a canvas width to the right.
   */
  offsetX: number;
  /** Vertical centre offset in percent (range -100..100; 0 = centred). */
  offsetY: number;
  /**
   * Falloff shape roundness in percent (0..100): 0 = the classic
   * frame-fitting ellipse (radii follow the canvas aspect), 100 = a perfect
   * circle inscribed in the longer canvas axis.
   */
  roundness: number;
}

/** Directional motion blur filter parameters (box average along an angle). */
export interface MotionBlurFilterParams {
  /** Blur direction in degrees (range 0..360; 0 = horizontal, screen coords). */
  angle: number;
  /** Blur radius in pixels (range 0..120; 0 = identity, kernel length = 2r+1). */
  distance: number;
}

/**
 * Clarity filter parameters — midtone local contrast (large-radius unsharp
 * masked into the midtones with highlight/shadow protection).
 */
export interface ClarityFilterParams {
  /** Clarity strength multiplier (range 0..1). */
  strength: number;
}

/**
 * Texture filter parameters — fine-scale local contrast (small-radius unsharp
 * over the whole tonal range).
 */
export interface TextureFilterParams {
  /** Texture strength multiplier (range 0..1). */
  strength: number;
}

/**
 * Dehaze filter parameters — uniform atmospheric-veil model. Positive amounts
 * remove an even gray veil (more contrast, more saturation, lower blacks);
 * negative amounts add one (haze/fog mood).
 */
export interface DehazeFilterParams {
  /**
   * Veil amount in percent (range -100..100; positive = dehaze, 0 = identity).
   */
  amount: number;
}

/** Target tonal band for Dodge & Burn weighting. */
export type DodgeBurnRange = 'shadows' | 'midtones' | 'highlights';

/** Dodge filter parameters (localized or masked perceptual brightening). */
export interface DodgeFilterParams {
  /** Effect strength in percent (range 0..100). Default: 25. */
  exposure: number;
  /** Target tonal band weighting. Default: 'midtones'. */
  range: DodgeBurnRange;
  /** Preserve hue and saturation via luma-scaled toning with gamut compression. Default: true. */
  protectTones: boolean;
}

/** Burn filter parameters (localized or masked perceptual darkening). */
export interface BurnFilterParams {
  /** Effect strength in percent (range 0..100). Default: 25. */
  exposure: number;
  /** Target tonal band weighting. Default: 'midtones'. */
  range: DodgeBurnRange;
  /** Preserve hue and saturation via luma-scaled toning with gamut compression. Default: true. */
  protectTones: boolean;
}

/** Sponge saturation mode: desaturate toward luma or boost chroma. */
export type SpongeMode = 'desaturate' | 'saturate';

/** Sponge filter parameters (localized perceptual saturation brush). */
export interface SpongeFilterParams {
  /** Effect strength (flow) in percent (range 0..100). Default: 30. */
  flow: number;
  /** Desaturate (reduce chroma) or saturate (boost chroma). Default: 'desaturate'. */
  mode: SpongeMode;
  /** Protect already-saturated pixels and neutral tones from clipping. Default: true. */
  vibrance: boolean;
}

/** Red-eye removal filter parameters (localized perceptual pupil darkening). */
export interface RedEyeFilterParams {
  /** Pupil darkening strength in percent (range 0..100). Default: 50. */
  darken: number;
  /** Red-dominance detection sensitivity in percent (range 0..100). Default: 50. */
  sensitivity: number;
}

/** Mapping from each pixel filter category to its strongly typed parameter shape. */
export interface FilterParamsByCategory {
  blur: BlurFilterParams;
  sharpen: SharpenFilterParams;
  mosaic: MosaicFilterParams;
  noise: NoiseFilterParams;
  filmGrain: FilmGrainFilterParams;
  vignette: VignetteFilterParams;
  motionBlur: MotionBlurFilterParams;
  clarity: ClarityFilterParams;
  texture: TextureFilterParams;
  dehaze: DehazeFilterParams;
  dodge: DodgeFilterParams;
  burn: BurnFilterParams;
  sponge: SpongeFilterParams;
  redEye: RedEyeFilterParams;
}

/** Union of all supported pixel filter parameter payloads. */
export type LayerFilterParams =
  | BlurFilterParams
  | SharpenFilterParams
  | MosaicFilterParams
  | NoiseFilterParams
  | FilmGrainFilterParams
  | VignetteFilterParams
  | MotionBlurFilterParams
  | ClarityFilterParams
  | TextureFilterParams
  | DehazeFilterParams
  | DodgeFilterParams
  | BurnFilterParams
  | SpongeFilterParams
  | RedEyeFilterParams;

/**
 * Spatial coverage mask for a single pixel filter instance.
 *
 * Two-state model: the instance having NO mask means the filter applies to
 * the whole layer; a PRESENT mask confines the filter to the mask bitmap's
 * painted coverage. Anchored in the owning layer's local coordinate space
 * via `bounds`; `assetId` references the persisted grayscale coverage
 * texture. A mask whose asset is still empty carries weight 0 everywhere,
 * so it naturally produces no filtered output — there is no separate
 * painted/unpainted flag.
 */
export interface FilterMask {
  /** Content-addressed persistent asset identifier for the mask bitmap. */
  assetId: string;
  /** Mask coverage rectangle in layer-local coordinates. */
  bounds: LocalRect;
}

/**
 * One non-destructive pixel filter instance in `Layer.filters`.
 *
 * Array order is the sequential evaluation order: each enabled filter reads the
 * output of the preceding filters and blends its filtered result through its
 * optional spatial `mask`.
 */
export interface LayerFilterInstance {
  /** Stable unique identifier for this filter instance. */
  id: string;
  /** Filter algorithm category determining how `params` are interpreted. */
  category: FilterCategory;
  /** Whether this filter participates in rendering while retaining its state. */
  enabled: boolean;
  /** Category-specific filter parameters. */
  params: LayerFilterParams;
  /** Optional coverage mask confining the filter to specific regions. */
  mask?: FilterMask;
  /**
   * Parametric gradient coverage term (layer-local px, `GradientCoverage`)
   * confining the filter along a linear/radial falloff — the same
   * coverage-semantic field the adjustment-mask entries carry (NOT a mask
   * family member; never clips alpha). MUTUALLY EXCLUSIVE with `mask` in the
   * translation: a gradient term wins over a painted mask on the same
   * instance (the translator emits one coverage/confinement per stage).
   */
  gradient?: GradientCoverage;
  /**
   * Frozen selection snapshot (layer-local ring set; the same field shape the
   * adjustment-mask entries carry). Attached when a whole-image filter is
   * BORN under an active selection: the polygon term confines the filter to
   * that selection for the instance's lifetime and wins over a painted mask
   * in the translation (a parametric term composes through the baked
   * coverage weight, not the painted bitmap), while a gradient term on the
   * same instance MULTIPLIES with it (selection ∩ gradient, the same
   * product the adjustment entries compose).
   */
  shape?: LocalPolygon;
  /**
   * Provenance of one chain instance (absent = user-written), the same
   * provenance contract the adjustment-mask entries carry
   * (`AdjustmentMask.origin`): a preset application owns exactly the
   * instances it wrote and look swaps / look resets remove them wholesale,
   * while untagged (manual) instances are user work that survives.
   */
  origin?: 'preset';
  /**
   * The applying preset's id — present only alongside `origin: 'preset'`
   * (drives the presets panel's selected-card highlight by identity).
   */
  fromPreset?: string;
}
