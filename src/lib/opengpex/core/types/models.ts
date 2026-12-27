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
 * Model Types: Editor core business model definitions
 */
import { Dimensions, LocalShape, LocalRect, LocalPolygon, Point2D } from './primitives';
import type { LayerFilterInstance } from './filters';
import type { ImageMetadata } from '../files/types';
import type { ColorValue } from '@opengpex/editor/core/color';
// LocalShape is used by VectorMask, canvasClipBox, etc.
// LocalPolygon is used by Frame.confinement (unified selection type after selection_layer_unification).

// ─────────────────────────────────────────────────────────────
// Color Management Types
// ─────────────────────────────────────────────────────────────

// The historical four-member working-space union was removed: the working
// gamut is the constant `WORKING_GAMUT` ('prophoto-rgb'), so gamut vocabulary
// is `GamutId` alone (see `./primitives`). For file-level metadata
// identification (including CMYK, grayscale, unknown), see `ColorSpaceId` in
// `core/files/types.ts`.

// `TRC` lives in `./primitives` (with `GamutId`/`ColorIdentity`, the leaf
// color vocabulary); this module never re-exports it — the primitives
// star-export in the types barrel already publishes it, and a re-export
// here would collide (TS2308).

export type RenderEngine = 'canvas' | 'webgpu';
export const LAYER_ROLES = ['host', 'frag', 'exchange'] as const;
export type LayerRole = typeof LAYER_ROLES[number];

/** Layer blend mode — maps directly to CanvasRenderingContext2D.globalCompositeOperation */
export type LayerBlendMode =
  | 'source-over'
  | 'multiply' | 'darken' | 'color-burn'
  | 'screen' | 'lighten' | 'color-dodge'
  | 'overlay' | 'soft-light' | 'hard-light'
  | 'difference' | 'exclusion'
  | 'hue' | 'saturation' | 'color' | 'luminosity';

export interface NormalizedState<T> {
  byId: Record<string, T>;
  order: string[];
}


export interface AdjustmentState {
  brightness: number; // 0-200, default 100
  contrast: number;   // 0-200, default 100
  saturation: number; // 0-200, default 100
  hueRotate: number;  // 0-360, default 0
  blur: number;       // 0-20, default 0
  /**
   * Edge feather σ in px (0-20, default 0) — softens the bitmap ALPHA edge via
   * the non-destructive `alphaFeather` filter without blurring interior detail.
   * Optional (absent = 0) so documents written before the field existed
   * deserialize unchanged.
   */
  edgeFeather?: number;
  /**
   * White balance temperature (−100..+100, default 0), ACR semantics: negative
   * cools toward blue, positive warms toward yellow. Evaluated as per-channel
   * gains in LINEAR light, first in the basic grade chain (develop semantics:
   * neutralize the light source before any tone work). Optional (absent = 0)
   * so documents written before the field existed deserialize unchanged.
   */
  temperature?: number;
  /**
   * White balance tint (−100..+100, default 0), ACR semantics: negative shifts
   * toward green, positive toward magenta. Companion axis of `temperature`;
   * both are zero-drift on a neutral grey. Optional (absent = 0) so documents
   * written before the field existed deserialize unchanged.
   */
  tint?: number;
  /**
   * Highlights recovery (−100..+100, default 0), ACR semantics: negative pulls
   * the brightest tones down to recover clipped detail, positive brightens
   * them. Weighted by a soft window that only covers luma ≥ 0.5. Optional
   * (absent = 0) so documents written before the field existed deserialize
   * unchanged.
   */
  highlights?: number;
  /**
   * Shadows recovery (−100..+100, default 0), ACR semantics: positive lifts
   * the darkest tones to recover buried detail, negative compresses them.
   * Weighted by a soft window that only covers luma ≤ 0.5, so midtones are
   * untouched by both this and `highlights`. Optional (absent = 0) so
   * documents written before the field existed deserialize unchanged.
   */
  shadows?: number;
}

// ─────────────────────────────────────────────────────────────
// Advanced adjustment state
// ─────────────────────────────────────────────────────────────
//
// These are declarative, serializable per-layer states written by
// `AdjustmentDrawer` and consumed by the IFilter runtime. They must
// remain plain-JSON (no functions, no DOM refs) so they can travel
// through `WorkerBridge.postMessage` unchanged.
//
// Applying these adjustments does NOT change `Layer.assetId`, which
// keeps the 16-bit fidelity export channel intact.

/** A single curve is a list of control points [input, output] in 0..1 range. */
export type CurvePoints = Array<[number, number]>;

export interface CurvesState {
  /** Master luminance curve. */
  rgb?: CurvePoints;
  red?: CurvePoints;
  green?: CurvePoints;
  blue?: CurvePoints;
}

export interface LevelsState {
  /** 0–255, default 0. */
  inputBlack: number;
  /** 0–255, default 255. */
  inputWhite: number;
  /** 0.1–10, 1.0 = linear. */
  gamma: number;
  /** 0–255, default 0. */
  outputBlack: number;
  /** 0–255, default 255. */
  outputWhite: number;
}

export interface ChannelMixState {
  /** [fromR, fromG, fromB] → outputR (default [1, 0, 0]). */
  red: [number, number, number];
  /** [fromR, fromG, fromB] → outputG (default [0, 1, 0]). */
  green: [number, number, number];
  /** [fromR, fromG, fromB] → outputB (default [0, 0, 1]). */
  blue: [number, number, number];
  /** Optional constant offset per output channel (default [0, 0, 0]). */
  constant?: [number, number, number];
}

/**
 * One HSL colour band's three mixer sliders (band-mixer semantics):
 * a hue rotation, a multiplicative saturation gain and a multiplicative
 * lightness gain. Range [-100, +100] each, 0 = no change (identity).
 * Every member is optional — an absent member means 0 — so documents saved
 * before a member existed deserialize unchanged and untouched bands stay
 * byte-identical in the serialized state.
 */
export interface HslBandTrio {
  /** Band hue rotation in slider units; ±100 shifts the band hue by ±30°. */
  hue?: number;
  /** Band saturation gain in slider units; ±100 scales band saturation ×0..2. */
  saturation?: number;
  /** Band lightness gain in slider units; ±100 scales band-encoded rgb ×0..2. */
  lightness?: number;
}

/**
 * HSL Colour Mixer per-layer state: one optional {@link HslBandTrio} per
 * colour band. The band vocabulary (names, centre hues, falloff geometry) is
 * owned by `core/color/hslBands.ts`; this interface is only the STATE shape.
 * Sparse by contract: absent band = all-zero trio, absent trio member = 0, so
 * a layer that never touched the mixer round-trips with no `hsl` key at all.
 */
export interface HslBandsState {
  red?: HslBandTrio;
  orange?: HslBandTrio;
  yellow?: HslBandTrio;
  green?: HslBandTrio;
  aqua?: HslBandTrio;
  blue?: HslBandTrio;
  purple?: HslBandTrio;
  magenta?: HslBandTrio;
}

/**
 * Color Balance per-layer state.
 * Each tone range has 3 sliders: [cyan-red, magenta-green, yellow-blue]
 * Range [-100, +100], 0 = no offset (identity).
 *
 * Consumed by IFilter. Does not change `assetId`.
 */
export interface ColorBalanceState {
  /** Shadows region [cyanRed, magentaGreen, yellowBlue] */
  shadows: [number, number, number];
  /** Midtones region [cyanRed, magentaGreen, yellowBlue] */
  midtones: [number, number, number];
  /** Highlights region [cyanRed, magentaGreen, yellowBlue] */
  highlights: [number, number, number];
  /** Preserve luminosity (default: true, matches Photoshop default). */
  preserveLuminosity: boolean;
}

/**
 * Discriminator for the grade categories. Every adjustment mask carries
 * exactly ONE category's parameters (single-category commit), so the
 * discriminator lets hot-tail matching, per-category reset and the mask-list
 * summary avoid probing every `GradeState` arm.
 */
export type GradeCategory = 'basic' | 'levels' | 'curves' | 'channelMix' | 'colorBalance' | 'hsl';

/** Ordered category list — also the fixed in-stage evaluation order (see `adjust.ts`). */
export const GRADE_CATEGORIES: readonly GradeCategory[] = [
  'basic', 'levels', 'curves', 'channelMix', 'colorBalance', 'hsl',
];

/**
 * The parameter bundle of one adjustment mask. A mask written by the panel
 * holds a single arm (its `category`); a mask produced by the legacy-document
 * migration may hold several arms at once (the old flat layer fields collapsed
 * into one mask), which the renderer evaluates in the fixed in-stage order so
 * the migrated document renders bit-identically. Arms are SPARSE: every arm is
 * optional and absent members inside an arm read as identity (0 / defaults),
 * so the render translation can fold an all-identity bundle to "no descriptor"
 * and untouched layers keep their serialized state and composite signature
 * byte-identical. The panel's hot-tail convention edits the last mask of the
 * same category in place, so a stream of slider gestures never grows the chain.
 */
export interface GradeState {
  adjustments?: AdjustmentState;
  levels?: LevelsState;
  curves?: CurvesState;
  channelMix?: ChannelMixState;
  colorBalance?: ColorBalanceState;
  hsl?: HslBandsState;
}

/**
 * Adjustment mask — the third member of the layer mask family (alongside
 * `vectorMasks` / `bitmapMasks`). Each entry is ONE committed grade step; the
 * array order is the commit order and the renderer evaluates the entries as a
 * chain in that order (`cs = mix(cs, grade_i(cs), coverage_i)`), so two
 * brightness commits stack instead of overwriting and a selection-confined
 * grade sits between two whole-layer grades exactly where the user placed it.
 *
 * `shape` is the FROZEN selection snapshot in the layer-local frame (same space
 * as `vectorMasks` shapes). Absent ⇒ the grade covers the whole layer. Unlike a
 * vector mask the coverage never clips alpha: it only blends original vs graded
 * colour.
 *
 * Entries are immutable once committed, except the HOT TAIL (the last entry)
 * which the panel edits in place while the same category stays active — see
 * the adjustment drawer commands.
 */
/**
 * Linear gradient coverage — the geometry of an ACR-style Linear Gradient
 * mask, in layer-local px. The drag defines a start point (FULL effect) and
 * an end point (ZERO effect); the weight field is the projection onto that
 * segment's axis:
 *
 *   t = clamp(dot(p − p0, p1 − p0) / |p1 − p0|², 0, 1),  w = 1 − t
 *
 * which is `1` over the ENTIRE half-plane before the start perpendicular
 * (t clamps to 0) and `0` beyond the end perpendicular (t clamps to 1) — the
 * support is unbounded, so coverage bakes for a linear gradient always
 * window to the full layer. The falloff is deliberately the pure linear ramp
 * (no smoothstep): the ACR curve is unverified, so the contract is defined
 * here, not copied. `falloff` exists so a future curve value can join
 * WITHOUT reshaping the type; absent means the contract default `'linear'`.
 */
export interface LinearGradientCoverage {
  readonly kind: 'linear';
  /** Segment start (layer-local px) — full effect. */
  readonly x0: number;
  readonly y0: number;
  /** Segment end (layer-local px) — zero effect. */
  readonly x1: number;
  readonly y1: number;
  /** Transition midpoint along p0 -> p1 in [0.05, 0.95]. Absent = 0.5. */
  readonly midpoint?: number;
  /** Falloff curve along the axis. Absent = `'linear'` (`w = 1 − t`). */
  readonly falloff?: 'linear';
  /** Invert the coverage weight (`w = 1 − w`). Absent = false. */
  readonly inverted?: boolean;
}

/**
 * Radial gradient coverage — an ACR-style Radial Gradient mask, in
 * layer-local px. The weight is the elliptical normalized distance
 *
 *   d = length(R(−angleDeg) · (p − c) / (rx, ry))
 *   t = clamp((d − plateau) / (1 − plateau), 0, 1),  w = 1 − t
 *
 * so `plateau` is the full-effect centre fraction of the radius (0 = decay
 * starts at the centre, →1 = hard-edged ellipse) and `inverted` flips the
 * field to full effect OUTSIDE the ellipse (support unbounded — full-layer
 * bake window, same as the linear case). The rotation enters only the
 * distance field, so the iso-weight contours stay rotated ellipses.
 */
export interface RadialGradientCoverage {
  readonly kind: 'radial';
  /** Ellipse centre (layer-local px). */
  readonly cx: number;
  readonly cy: number;
  /** Semi-axis before rotation (layer-local px). */
  readonly rx: number;
  readonly ry: number;
  /** Ellipse rotation in degrees (clockwise, y-down document space). */
  readonly angleDeg: number;
  /** Full-effect centre fraction of the radius, 0..1. Absent = 0. */
  readonly plateau?: number;
  /** Full effect outside the ellipse instead of inside. Absent = false. */
  readonly inverted?: boolean;
}

/** The two parametric gradient coverage geometries of an adjust-family mask. */
export type GradientCoverage = LinearGradientCoverage | RadialGradientCoverage;

export interface AdjustmentMask {
  id: string;
  category: GradeCategory;
  /**
   * Frozen selection snapshot (layer-local ring set); absent = no polygon
   * term in the coverage. Unlike a vector mask the coverage never clips
   * alpha: it only blends original vs graded colour. The polygon's own
   * feather ramps its edge; the mask-level `feather` field below feathers
   * THIS snapshot only.
   */
  shape?: LocalPolygon;
  /**
   * Parametric gradient coverage (layer-local px, `GradientCoverage` linear
   * or radial field); absent = no gradient term. PRESENCE SEMANTICS: the
   * coverage weight of a mask is the PRODUCT of every term it carries —
   *   shape only        → w = w_polygon
   *   gradient only     → w = w_gradient
   *   shape + gradient  → w = w_polygon × w_gradient (selection ∩ gradient,
   *                       the ACR Intersect / PS paint-gradient-into-a-masked-
   *                       adjustment semantics)
   *   neither           → whole-layer coverage
   * so the two fields are ADDITIVE DIMENSIONS of one coverage, not
   * alternatives. The GPU bake multiplies the terms into one weight texture.
   *
   * `feather` is NOT read for the gradient term (the gradient's own falloff
   * IS the feather; radial softness = `plateau`). A gradient-bearing entry
   * REMAINS the editable hot tail of its category — slider writes patch its
   * arm and preserve the gradient (the re-scope model: the confined entry is
   * the panel session's entity); the gradient GEOMETRY is re-edited through
   * the handle overlay, and disabling the entry is the escape hatch that
   * cold-starts the panel for a new same-category step.
   */
  gradient?: GradientCoverage;
  grade: GradeState;
  enabled: boolean;
  /** Feather radius (px) applied to the coverage edge. */
  feather?: number;
  /**
   * Who wrote this mask. `'preset'` marks a mask written by a grade-preset
   * application — applying another preset (or resetting inside the presets
   * panel) removes exactly these masks and leaves everything else intact.
   * ABSENCE MEANS MANUAL: masks written by hand (sliders, curves, levels...)
   * may omit the field and are treated as user-owned, so documents saved
   * before the field existed keep working unchanged.
   */
  origin?: 'preset' | 'manual';
  /**
   * The id of the grade preset whose application produced this mask. Written
   * ONLY by the preset apply path and only on `origin: 'preset'` masks; every
   * mask in one application shares the same id. Identity is recorded at write
   * time, so the presets panel's selection highlight looks this id up
   * directly and NEVER infers it from mask values. Absent = not
   * preset-derived (manual masks, legacy documents saved before the field
   * existed) — such chains simply highlight nothing; the panel's Reset still
   * works because reset removes masks by `origin`, not by this field. All
   * other mask consumers (grade extraction, the render translation) ignore
   * this field; the save/hydrate JSON round-trip carries it for free.
   */
  fromPreset?: string;
}

/** Hard per-layer cap on adjustment masks (product decision, not a performance limit). */
export const MAX_ADJUSTMENT_MASKS_PER_LAYER = 16;

// ─── Layer render effects (A8) ───────────────────────────────────────────────

/** Supported render-effect categories. Shipped: stroke, shadow, outerGlow, innerShadow, innerGlow, colorOverlay, gradientOverlay; the chain model admits future categories (pattern / bevel) without migration. */
export type EffectCategory = 'stroke' | 'shadow' | 'outerGlow' | 'innerShadow' | 'innerGlow' | 'colorOverlay' | 'gradientOverlay';

/** Gradient-overlay geometry style. First release ships the two PS styles; optional-tolerant (absent = `'linear'`). */
export type GradientOverlayStyle = 'linear' | 'radial';

/**
 * Outward stroke parameters. The first release renders OUTWARD strokes only
 * (95% use case per product adjudication): the line is drawn outside the
 * content alpha, so the source pixels are never eaten. No `position` field
 * exists — re-adding center/inside is a data-model change, not a default.
 */
/** Stroke placement relative to the layer alpha contour. */
export type StrokePosition = 'outside' | 'center' | 'inside';

/**
 * Stroke effect parameters. `position` defaults to `'outside'` when omitted
 * (backwards-compatible with documents saved before G1).
 */
export interface StrokeParams {
  /** TRC-encoded stroke colour (same currency as fillColor / penStyle). */
  color: ColorValue;
  /** Stroke width in canvas px (UI range 1–250). */
  widthPx: number;
  /** Placement relative to the contour (`'outside'` default). */
  position?: StrokePosition;
  /**
   * How the stroke ring combines with its compositing target. Reuses
   * {@link LayerBlendMode} — no new enum members. Absent =
   * `'source-over'` (the historical flat behaviour — old documents keep
   * rendering identically).
   *
   * Semantics follow the stroke position: an `outside` ring (and the outer
   * half of a `center` ring) blends against the canvas BACKDROP beneath the
   * layer; an `inside` ring stays a layer-internal surface mix. Any non-
   * Normal `outside` / `center` ring promotes the layer's external effects
   * to standalone composite steps (see SceneCompiler).
   */
  blendMode?: LayerBlendMode;
}

/**
 * Drop-shadow parameters. The offset is stored as canvas-px deltas (positive y
 = down) instead of angle+distance so the render pass needs no trig and the
 future direction-dial control writes its drag vector directly.
 */
export interface ShadowParams {
  /** TRC-encoded shadow colour (same currency as fillColor / penStyle). */
  color: ColorValue;
  /** Offset in canvas px; positive x = right. */
  offsetX: number;
  /** Offset in canvas px; positive y = down. */
  offsetY: number;
  /** Gaussian sigma in canvas px (UI label: softness). */
  blurRadius: number;
  /**
   * Silhouette dilation before the blur, in canvas px — the PS "Spread" job:
   * it makes the shadow BIGGER without making it softer (unlike blurRadius,
   * which grows the area by smearing the edge). Non-negative (PS's Spread has
   * no negative range; a shadow narrower than the content is not offered).
   * Absent = 0 = no spread (older documents hydrate with zero migration).
   */
  spreadPx?: number;
  /** Shadow opacity 0..1 (UI label: strength). */
  opacity: number;
  /**
   * How the shadow combines with the canvas BACKDROP beneath the layer
   * (Photoshop Layer-Style blend mode). Reuses {@link LayerBlendMode} — no
   * new enum members. Optional-tolerant: documents written before the field
   * existed read as `'source-over'` (the historical flat behaviour — old
   * documents keep rendering identically).
   */
  blendMode?: LayerBlendMode;
}

/**
 * Color-overlay parameters: a solid colour blended INTO the layer's own
 * visible pixels (a surface effect — the overlay never extends the content's
 * silhouette and keeps the content alpha untouched).
 *
 * `blendMode` reuses {@link LayerBlendMode} (the full 16-mode set — no new
 * enum members). Both optional fields tolerate documents written before the
 * effect existed or before the fields were added: absent `blendMode` reads
 * as `'multiply'` (the Photoshop Color Overlay default) and absent `opacity`
 * reads as 1.
 */
export interface ColorOverlayParams {
  /** TRC-encoded overlay colour (same currency as fillColor / penStyle). */
  color: ColorValue;
  /** How the overlay colour combines with the content colour (default `'multiply'`). */
  blendMode?: LayerBlendMode;
  /** Overlay strength 0..1 (UI range 0–100). Default 1. */
  opacity?: number;
}

/**
 * Outer-glow parameters: a bright halo around the content silhouette —
 * equivalent to a zero-offset drop shadow of the SAME silhouette, so the
 * pipeline reuses the shadow machinery (EDT spread + Gaussian blur +
 * beneath-compose). The reference product's factory brightening corresponds
 * to the Screen backdrop blend, which the optional `blendMode` now carries
 * explicitly (the exact backdrop blend); documents without the field keep
 * the historical layer-internal approximation.
 *
 * Optional fields tolerate documents written before they existed: absent
 * `spreadPx` reads as 0, absent `strength` reads as 1, absent `blendMode`
 * reads as `'source-over'`.
 */
export interface OuterGlowParams {
  /** TRC-encoded glow colour (same currency as fillColor / penStyle). */
  color: ColorValue;
  /** Gaussian sigma in canvas px (UI label: blur / softness, UI range 0–50). */
  blurRadius: number;
  /**
   * Silhouette dilation before the blur, in canvas px (UI range 0–50) —
   * grows the halo without softening it. Absent = 0.
   */
  spreadPx?: number;
  /** Glow strength 0..1 (UI range 0–100). Absent = 1. */
  strength?: number;
  /**
   * How the glow combines with the canvas BACKDROP beneath the layer.
   * Reuses {@link LayerBlendMode} — no new enum members. Absent =
   * `'source-over'` (the historical bright-halo-over approximation).
   */
  blendMode?: LayerBlendMode;
}

/**
 * Gradient-overlay parameters: a two-stop gradient ramp blended INTO the
 * layer's own visible pixels (a surface effect in the same band as the
 * color overlay — the content alpha is never changed).
 *
 * All non-color fields are optional-tolerant (documents written before the
 * fields existed hydrate with zero migration):
 *   - `style`: absent = `'linear'`.
 *   - `angleDeg`: absent = 90 (the reference product's factory angle — the
 *     ramp rises bottom→top in display orientation).
 *   - `scale`: absent = 100 (percent; 100 fits the visible content rect).
 *   - `opacity`: absent = 1.
 *   - `blendMode`: absent = `'source-over'` — the reference product's
 *     Gradient Overlay factory blend mode is Normal (documented factory
 *     state, distinct from Color Overlay's Multiply).
 */
export interface GradientOverlayParams {
  /** TRC-encoded ramp START colour (t = 0 of the ramp). */
  start: ColorValue;
  /** TRC-encoded ramp END colour (t = 1 of the ramp). */
  end: ColorValue;
  /** Ramp geometry (default `'linear'`). */
  style?: GradientOverlayStyle;
  /** Ramp axis angle in degrees, display orientation, 0–360 (default 90). */
  angleDeg?: number;
  /** Ramp extent as a percent of the visible content rect (default 100). */
  scale?: number;
  /** Overlay strength 0..1 (UI range 0–100). Default 1. */
  opacity?: number;
  /** How the ramp colour combines with the content colour (16 modes; default `'source-over'`). */
  blendMode?: LayerBlendMode;
}

/**
 * Inner-glow parameters: a glow INSIDE the content silhouette — the inverted
 * content alpha (`1 − c.a`), optionally dilated by `spreadPx`, blurred with
 * `blurRadius`, and composited ON the content clipped by its own alpha (the
 * effect never extends the silhouette).
 *
 * Optional-tolerant: absent `spreadPx` reads 0, absent `strength` reads 1,
 * absent `blendMode` reads `'screen'` — the reference product's Inner Glow
 * factory blend mode (the brightening default; the full 16-mode set is
 * exposed because the blend target is the layer's own content, a layer-local
 * operation — unlike the outer glow, whose Screen semantics were a
 * backdrop-blend approximation and therefore not exposed).
 */
export interface InnerGlowParams {
  /** TRC-encoded glow colour (same currency as fillColor / penStyle). */
  color: ColorValue;
  /** Gaussian sigma in canvas px (UI range 0–50). */
  blurRadius: number;
  /** Inverted-region dilation before the blur, in canvas px (UI range 0–50). Absent = 0. */
  spreadPx?: number;
  /** Glow strength 0..1 (UI range 0–100). Absent = 1. */
  strength?: number;
  /** How the glow colour combines with the content colour (16 modes; default `'screen'`). */
  blendMode?: LayerBlendMode;
}

/**
 * Inner-shadow parameters: a shadow INSIDE the content silhouette — the
 * inverted content alpha shifted by `(offsetX, offsetY)`, optionally dilated
 * by `spreadPx`, blurred, and composited ON the content clipped by its own
 * alpha. The offset reuses the outer-shadow AngleDial vocabulary (canvas-px
 * deltas, positive y = down); the ring lands ON THE SIDE THE OFFSET POINTS
 * TO (drag down → the bottom inner edge darkens) — the reference product's
 * inner-shadow convention, where the offset points from the light source
 * toward the shadowed wall.
 *
 * Optional-tolerant: absent `spreadPx` reads 0, absent `strength` reads 1,
 * absent `blendMode` reads `'multiply'` — the reference product's Inner
 * Shadow factory blend mode.
 */
export interface InnerShadowParams {
  /** TRC-encoded shadow colour (same currency as fillColor / penStyle). */
  color: ColorValue;
  /** Offset in canvas px; positive x = right (the ring darkens the right inner edge). */
  offsetX: number;
  /** Offset in canvas px; positive y = down (the ring darkens the bottom inner edge). */
  offsetY: number;
  /** Gaussian sigma in canvas px (UI range 0–50). */
  blurRadius: number;
  /** Inverted-region dilation before the blur, in canvas px (UI range 0–50). Absent = 0. */
  spreadPx?: number;
  /** Shadow strength 0..1 (UI range 0–100). Absent = 1. */
  strength?: number;
  /** How the shadow colour combines with the content colour (16 modes; default `'multiply'`). */
  blendMode?: LayerBlendMode;
}

/**
 * One non-destructive render-effect instance on a layer — the chain-item
 * sibling of {@link AdjustmentMask} (same structural vocabulary: id /
 * category / params / enabled / optional coverage shape / preset provenance).
 *
 * `Layer.effects` array order is the WITHIN-CATEGORY render order (tab order
 * in the effects drawer mirrors it). Across categories the render order is
 * physically fixed — shadow always beneath, stroke above it, content on top —
 * and no UI exposes cross-category reordering (see
 * `sortEffectInstancesForRender` in `core/layer/effects.ts`).
 *
 * At least ONE instance per category is always kept (the removal primitive
 * refuses to empty a category), so "no stroke" is expressed as a disabled
 * instance, never a missing one — the drawer tabs stay stable.
 *
 * `shape` / `feather` are the future per-instance coverage seam (frozen
 * selection snapshot, layer-local, absent = whole-layer coverage). They are
 * RESERVED in the first release: no UI writes them, and the render pass
 * ignores them until the scoping feature lands.
 *
 * Absent `Layer.effects` = no effects — the overwhelmingly common case, so
 * older documents hydrate with zero migration.
 */
export interface EffectInstance {
  id: string;
  category: EffectCategory;
  enabled: boolean;
  /** Discriminated by `category`: stroke → {@link StrokeParams}, shadow → {@link ShadowParams}, outerGlow → {@link OuterGlowParams}, innerShadow → {@link InnerShadowParams}, innerGlow → {@link InnerGlowParams}, colorOverlay → {@link ColorOverlayParams}, gradientOverlay → {@link GradientOverlayParams}. */
  params: StrokeParams | ShadowParams | OuterGlowParams | InnerShadowParams | InnerGlowParams | ColorOverlayParams | GradientOverlayParams;
  /** Reserved future scoping seam (first release: never written, never read). */
  shape?: LocalPolygon;
  /** Reserved future scoping seam — feather radius (px) for the shape edge. */
  feather?: number;
  /**
   * Who wrote this instance (`'preset'` for future preset applications;
   * absence = manual). Reserved in the first release — no preset path writes
   * effects yet — but declared now so the presets seam needs no migration.
   */
  origin?: 'preset' | 'manual';
}

export interface VectorMask {
  id: string;
  shape: LocalShape;          // Shape descriptor (local coordinate system)
  inverted: boolean;               // Whether to invert mask
  feather: number;                 // Feather radius (px)
  enabled: boolean;                // Whether enabled
  reserved?: boolean;              // Whether reserved (prevents inversion/disabling/deletion)

  /** Associated fragment layer id — this hole mask corresponds to a cut fragment layer. */
  assocLayerId?: string;

  /** Optional semantic tag (e.g. 'peel' marks a hole dug by Cmd+drag fragment peeling). */
  tag?: string;
}


// Bitmap Mask (New)
/**
 * assetId-only record: the grayscale pixels are owned by the content-addressed
 * asset (bytes live in the asset store; display URLs are minted lazily via
 * `assets.getObjectURL(assetId)` at read time). Legacy documents / history
 * patches may still carry a stray `src` key on recovered records — it is an
 * ignored surplus property with no reader, and dies on the next repack. Undo
 * replay and re-render rebuild the mask purely from `assetId`.
 */
export interface BitmapMask {
  id: string;
  assetId: string;          // Asset ID (content-addressed, persistent)
  bounds: LocalRect;        // Position and dimensions of mask in layer local space
  /**
   * FAMILY discriminator (restore inverted-record architecture): `false` = erase
   * family (contributes alpha to the combine PRODUCT), `true` = restore family
   * (contributes `1 − alpha` to the combine MAX). Both families boot white, so
   * the two initializations are identical — only the combine-side semantics and
   * the write-side op routing differ.
   */
  inverted: boolean;
  enabled: boolean;         // Whether enabled
  feather: number;          // Feather radius (px), applies Gaussian blur during rendering (0 = no feather)
  /**
   * HARD mask — threshold the sampled alpha at 0.5 instead of using it as-is
   * (1-bit binary edge, "pencil eraser"). Omitted / false = soft (sample alpha
   * as-is). Only settable while brush hardness is 100%; the GPU does the
   * binarization at sample time, the baked alpha stays untouched.
   */
  hard?: boolean;
  /**
   * PAINTED marker — the record has received at least one eraser/restore stamp
   * (set on every stroke bake). A restore-family record without it is PRISTINE:
   * the erase op's hole-fill skips it (no pointless epoch bump / upload for a
   * still-all-white record). Erase-family records are written unconditionally,
   * so the flag only gates the restore family's hole-fill targeting.
   */
  painted?: boolean;
  tag?: string;             // Optional semantic tag (e.g. 'drilled' for drill-merged mask)
}

export interface Snapshot {
  id: string;
  timestamp: number;
  thumbnail?: string;
  data: unknown;
}

export interface HistoryState {
  past: Snapshot[];
  future: Snapshot[];
}

export interface GlobalSnapshot {
  id: string;
  timestamp: number;
  frames: Frame[];
}


export interface CameraState {
  x: number;
  y: number;
  k: number;
}

/**
 * Text box dimension mode. 'auto' is a read-time alias of 'auto_width' — new
 * layers must be created with an explicit modern mode; persisted projects
 * carrying 'auto' keep rendering/measuring as auto-width without migration.
 */
export type TextBoxMode = 'auto' | 'auto_width' | 'auto_height' | 'fixed';

/**
 * Collapse the legacy spellings to the modern canonical value: `undefined`
 * (pre-boxMode layers) and the persisted-project alias 'auto' both read as
 * 'auto_width'. Every consumer that branches on the mode normalizes FIRST, so
 * no downstream code ever needs to know the alias exists.
 */
export function normalizeBoxMode(mode: TextBoxMode | undefined): TextBoxMode {
  return mode === undefined || mode === 'auto' ? 'auto_width' : mode;
}

export interface TextLayerData {
  content: string;
  fontFamily: string;
  fontSize: number;
  fontWeight: number;
  color: ColorValue;  // structured foreground colour (wide-gamut currency)
  align: 'left' | 'center' | 'right';
  lineHeight: number;
  /** Extra spacing inserted after each glyph, in canvas-local px (default 0) */
  letterSpacing?: number;
  /**
   * Vertical alignment of the content block inside a fixed-size text box
   * ('auto_width'/'auto_height' boxes hug the content, so only 'fixed'
   * honors this). Default 'top'.
   */
  verticalAlign?: 'top' | 'middle' | 'bottom';
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  /**
   * Text box dimension mode:
   * - 'auto': legacy alias of 'auto_width' (kept for persisted projects)
   * - 'auto_width': point text — width and height both hug the content, no wrapping
   * - 'auto_height': paragraph text — width locked to boxWidth, wraps, height grows
   * - 'fixed': user-sized box, overflow clipped (no overflow badge)
   */
  boxMode: TextBoxMode;
  /** Fixed width specified by user in fixed mode (canvas local px) */
  boxWidth?: number;
  /** Fixed height specified by user in fixed mode (canvas local px) */
  boxHeight?: number;
}

/**
 * One sample of a logic-brush trajectory.
 * Coordinates are layer-local pixels; the tip radius at this point is
 * `size / 2 × pressure`.
 */
export interface StrokePoint {
  readonly x: number;
  readonly y: number;
  /** 0..1 pen pressure. */
  readonly pressure: number;
  /**
   * Per-sample paint opacity multiplier, 0..1 (undefined/absent = 1). Driven by
   * pressure-opacity dynamics (pen pressure → ink density) and by input-side
   * envelopes; rides the point stream's fourth packed lane into the renderer.
   */
  readonly alpha?: number;
  /**
   * Milliseconds since the stroke started (airbrush dwell timing). Only the
   * dab trajectory consumes it; absent on every legacy stream, which is what
   * keeps old strokes sampling byte-identically (no timestamps → no dwell
   * stamps can ever derive).
   */
  readonly t?: number;
  /**
   * Airbrush dwell tick marker: this point re-anchors the previous position
   * while the pointer held still, and the dab sampler derives
   * `floor(dt / dwell interval)` stacked stamps from the pair. Absent = a
   * plain trajectory sample.
   */
  readonly dwell?: true;
}

/**
 * One committed vector-brush stroke, stroke-box-local: `points` are relative to
 * `box`'s origin (`box` is the stroke's snug bounding box), so a stroke's
 * geometry is position-independent and re-basing it into a different parent
 * layer is pure box arithmetic.
 */
export interface StrokeData {
  readonly points: readonly StrokePoint[];
  /** The stroke's snug bounding box; `points` are local to its origin. */
  readonly box: { readonly x: number; readonly y: number; readonly w: number; readonly h: number };
  /** Author-space colour (mapper converts to working-gamut linear). */
  readonly color: ColorValue;
  /** Tip diameter at pressure=1, in px. */
  readonly size: number;
  /** Soft-edge hardness, 0..1. */
  readonly hardness: number;
  /**
   * Edge anti-aliasing toggle. `undefined`/`true` = analytic smoothstep AA
   * (default, zero-regression); `false` = hard edge (binary capsule coverage,
   * pixel-art style). Persisted with the layer's crafts.strokeData.
   */
  readonly antiAliased?: boolean;
  /**
   * Selection-confinement snapshot, FROZEN at stroke creation. Stroke-box-local
   * deep copy of the active frame selection at the moment the stroke started
   * (re-based by the same box-origin shift as `points`);
   * the render pipeline multiplies the stroke's coverage by this polygon so
   * the stroke only paints inside it.
   *
   * INVARIANT (undo replay self-sufficiency): the rasterization pipeline must
   * NEVER read the live `frame.confinement` for a stroke — replay after
   * undo/redo must reproduce bit-identical pixels even though the selection
   * has since changed or been cleared. Everything needed travels with the
   * stroke: points (full trajectory, never trimmed to the selection) + this
   * snapshot. `undefined` = unconstrained stroke (no selection existed).
   *
   * Never persisted at the LAYER level (`layer.confinement` is deliberately
   * forbidden — a persistent per-layer constraint is what layer masks are
   * for; the two semantics must not collide).
   */
  readonly confinement?: LocalPolygon;
  /**
   * Optional monotonic prefix length in `points` whose geometry and taper
   * envelope are frozen for incremental CPU/GPU caching during live previews.
   */
  readonly solidifiedCount?: number;
  /**
   * Frozen brush tip SHAPE (calligraphic flat/quill tips), a TIP-LEVEL global
   * property: constant for the whole stroke, never per-point (the point
   * stream's packed lanes stay untouched and storage stays compact).
   * `roundness` is the minor-to-major axis ratio (1 = circle), `angleDeg` the
   * base tip rotation in degrees, `followDirection` rotates the tip along the
   * stroke tangent instead of keeping it fixed. `undefined` = a round tip —
   * legacy strokes carry no field and render identically to before (zero
   * migration). Written only when the shape differs from a round tip so old
   * and new payloads stay minimal.
   */
  readonly tip?: StrokeTipShape;
}

/** Tip-level shape attributes shared by `StrokeData.tip` and `StrokeParams.tip`. */
export interface StrokeTipShape {
  /** Minor-to-major axis ratio, 0.05..1 (1 = circle). */
  readonly roundness: number;
  /** Base tip rotation in degrees (0..180). */
  readonly angleDeg: number;
  /** Rotate the tip along the stroke tangent direction instead of staying fixed. */
  readonly followDirection: boolean;
}

/**
 * Texture-stamp (dab) brush stroke payload — EPHEMERAL, preview-only. It rides
 * the in-flight gesture's transient preview layer; the committed form is a
 * plain bitmap layer (the pointerup bake rasterizes the stamps through the
 * same sampler the GPU preview consumes), so this payload NEVER persists.
 * Everything the deterministic sampler needs travels with the stroke so the
 * live preview and the bake land the identical stamps.
 */
export interface DabStrokeData {
  /** Trajectory samples (canvas or layer-local px, matching `box`). */
  readonly points: readonly StrokePoint[];
  /** The trajectory's own bounding box; `points` are local to its origin. */
  readonly box: { readonly x: number; readonly y: number; readonly w: number; readonly h: number };
  /** Author-space colour (mapper converts to working-gamut linear). */
  readonly color: ColorValue;
  /** Tip diameter at pressure 1, px. */
  readonly size: number;
  /** Stamp spacing as a fraction of the tip diameter (0.02..2.0). */
  readonly spacing: number;
  /**
   * Registered grayscale tip asset (`brush.tip.<name>`). `undefined` =
   * ANALYTIC soft-round tip mode: the dab fragment computes a
   * hardness-feathered circular coverage from the stamp quad's corner (no
   * texture sample), with `tipHardness` / `tipAntiAliased` governing the
   * edge. Persisted strokes always carry the field (bitmap was the only tip
   * mode before analytic tips joined the dab engine), so existing payloads
   * render identically; the gesture omits it in analytic mode as the
   * absent-means-analytic payload convention.
   */
  readonly tipAssetId?: string;
  /**
   * Analytic-mode soft-edge fraction 0..1 (1 = hard edge). Meaningful only
   * when `tipAssetId` is absent; absent itself = fully soft (0).
   */
  readonly tipHardness?: number;
  /**
   * Analytic-mode edge anti-aliasing toggle (absent = on). `false` gives a
   * binary hard circle (the pixel-pencil convention).
   */
  readonly tipAntiAliased?: boolean;
  /**
   * Per-stamp ink fraction 0..1 (absent = 1). Frozen at pointerdown like
   * every other sampler input; the sampler multiplies each stamp's alpha by
   * it and overlapping stamps rebuild ink through source-over accumulation.
   */
  readonly flow?: number;
  /**
   * Pressure-transfer strength for the per-stamp FLOW lane, 0..1 (absent = 0 =
   * off). Frozen at pointerdown like every other sampler input: each stamp's
   * ink is additionally scaled by `mix(1, p, transferFlow)` with `p` the RAW
   * pen pressure interpolated at the stamp position — a lane fully independent
   * of the pressureOpacity-composed point `alpha`. The gesture omits the
   * field when off (absent-means-off payload convention), so legacy payloads
   * without it sample byte-identically (zero migration).
   */
  readonly transferFlow?: number;
  /**
   * Pressure-transfer strength for the stroke's accumulation CEILING, 0..1
   * (absent = 0 = off). Second independent dial beside `transferFlow` —
   * Flow's pressure factor scales each stamp's deposit RATE, this dial
   * scales the per-pixel OPACITY CEILING the finished stroke's accumulated
   * alpha clamps to: each stamp's ceiling is `1 + (p - 1) × amount` from its
   * raw pen pressure, so light-pressure strokes build up toward a low
   * ceiling and never exceed it while their arrival speed stays Flow's
   * business. It is NOT a per-stamp rate input: the stamp alpha lane carries
   * no opacity factor (the legacy rate semantics retired with the ceiling
   * engine). Same absent-means-off payload convention as `transferFlow`.
   */
  readonly transferOpacity?: number;
  /**
   * Dab-engine wet edges (absent = off): the shader remodulates each stamp's
   * coverage by its own screen-space rate of change — the tip shape's edge
   * band deposits enhanced, the flat interior attenuated — so overlapping
   * stamps saturate the stroke rim first (watercolor-style darker edges).
   * Unlike `flow` this never touches the per-stamp alpha lane: it is a
   * per-PIXEL shader modulation, so the gesture omits the field when off
   * (absent-means-off payload convention) and existing payloads without the
   * field render byte-identically (zero migration).
   */
  readonly wetEdges?: boolean;
  /**
   * Texture-carve dials (absent = off): a STROKE-LEVEL post pass rescales
   * the accumulated stroke alpha once by `mix(1 - depth, 1, pattern)` — the
   * fixed builtin weave tile (`assetId`, `brush.texture.<name>` convention,
   * brightness in alpha) repeating in CANVAS space at `100 / scale` tiles,
   * anchored to canvas pixels so overlapping stamps reinforce one shared
   * weave (see `shaders/dabTexture.ts`). No box-relative coordinate enters
   * the payload — the transient's box origin rides `DabParams.texture.origin`,
   * derived per coordinate frame exactly like the noise origin (preview
   * (0,0) from the box, bake the bake-box offset) — so no re-basing happens
   * here. Like `flow` this never touches the per-stamp alpha lane: it is a
   * stroke-level post-pass input, so the gesture omits the field when depth
   * is 0 (absent-means-off payload convention) and existing payloads without
   * the field render byte-identically (zero migration). The pattern is
   * engine-fixed for now (no picker yet); the payload carries the asset id
   * so the custom-brush generation can extend it without a payload migration.
   */
  readonly texture?: {
    /** Registered pattern asset id (`brush.texture.<name>` convention). */
    readonly assetId: string;
    /** Carve depth 0..1 (0 = the multiply identity). */
    readonly depth: number;
    /** Pattern repeat scale in percent (10..400; 100 = one tile per 64 canvas px). */
    readonly scale: number;
  };
  /**
   * Per-pixel noise dissolve modulation (absent = off): the shader dissolves
   * each stamp's coverage through two deterministic white-noise lanes hashed
   * from the stamp's stream index plus the quantized pixel coordinates —
   * pixels below the threshold lane (`amount` fraction of them) multiply
   * their coverage by the residual-depth lane, so the salt-and-pepper holes
   * punch partway with random depths instead of vanishing. Purely
   * programmatic (no asset) and never touches the per-stamp alpha lane, so
   * the gesture omits the field when amount is 0 (absent-means-off payload
   * convention) and existing payloads without the field render
   * byte-identically (zero migration).
   */
  readonly noise?: {
    /** Dissolve fraction 0..1: the pixel share below the threshold hash. */
    readonly amount: number;
  };
  /**
   * Per-stamp colour jitter amounts 0..1 (absent = off): every stamp
   * re-tints the brush colour by one deterministic random triplet derived
   * from the stamp's stream index — hue rotates circularly, saturation
   * shifts additively inside 0..1, brightness scales multiplicatively (all
   * defined over the working-gamut linear colour; see the dab shader).
   * Purely programmatic (no asset) and never touches the per-stamp alpha
   * lane, so the gesture omits each field when its amount is 0 (the
   * absent-means-off payload convention; all three at 0 omit all three) and
   * existing payloads without the fields render byte-identically (zero
   * migration).
   */
  readonly colorJitterHue?: number;
  readonly colorJitterSat?: number;
  readonly colorJitterBri?: number;
  /** Tip minor-to-major axis ratio (1 = circle). */
  readonly roundness: number;
  /** Fixed base tip rotation in degrees (0..180). */
  readonly angleDeg: number;
  /** Rotate each stamp along the smoothed local tangent. */
  readonly followDirection: boolean;
  /** Deterministic jitter stream seed (frozen at pointerdown). */
  readonly seed: number;
  /** Diameter jitter amplitude 0..1 (absent = off). */
  readonly sizeJitter?: number;
  /** Rotation jitter amplitude in degrees (absent = off). */
  readonly angleJitterDeg?: number;
  /** Positional scatter as a fraction of the diameter (absent = off). */
  readonly scatter?: number;
  /**
   * Selection-confinement snapshot, FROZEN at gesture start — same contract as
   * `StrokeData.confinement`: a deep-copied `LocalPolygon` in the coordinate
   * frame `box` describes (canvas coordinates on the in-drag preview layer,
   * whose box origin is (0,0)), re-based by the box shift at commit/bake time.
   * The dab fragment stage multiplies the stamp coverage by this polygon's
   * rasterized coverage on BOTH the live preview and the offscreen bake, so
   * the committed bitmap only ever contains paint inside the selection.
   * `undefined` = unconstrained stroke (no selection existed at start).
   */
  readonly confinement?: LocalPolygon;
}

// The pen-path vocabulary (PenAnchor / PenSubPath / PenLayerStyle /
// PenPathData) is plugin-owned, not core vocabulary: the types live in
// PenOverlay/pen/types.ts and attach their craft-payload members
// (`penData` / `penStyle`) by declaration merging, the same pattern the
// marker payload established.

/**
 * Single cubic bézier segment in plain absolute coordinates. The raw math
 * currency of the L0 bézier operators; anchor-based payloads convert down to
 * segments (and back via fitting) at the edges.
 */
export interface CubicSegment {
  p0: Point2D;
  p1: Point2D;
  p2: Point2D;
  p3: Point2D;
}

/**
 * UI-only provenance tag for the layers-panel icon — purely a display label for
 * "which tool produced this layer", decoupled from `Layer.type` (the render-engine
 * dispatch key). The render pipeline (Scene / SceneAssembler / RenderGraph /
 * VectorRenderer) must never read this field — it only ever branches on `Layer.type`.
 *
 * A missing tag, or one the icon table doesn't recognise (e.g. a third-party
 * plugin's own tool tag), resolves to the `misc` fallback icon.
 *
 * OPEN ENUM: the listed members are the built-in stamps (kept as literals for
 * IDE autocomplete — a typo would otherwise surface only as a silent `misc`
 * icon); the `(string & {})` tail accepts any plugin-owned tag. `marker` is
 * deliberately NOT a listed member: MarkerOverlay owns its payload types via
 * declaration merging (the plugin-template pattern), so its stamp rides the
 * open tail like every other plugin vocabulary — listing it here would imply
 * a core-blessed status the type system cannot grant or revoke.
 */
export type LayerSourceTool =
  | 'image'    // Plain imported bitmap
  | 'basic-text' // Basic text-box tool (its only text producer today; family naming reserves 'text-path', 'text-vertical', ...)
  | 'brush'    // Vector brush stroke
  | 'eraser'   // Legacy eraser bake
  | 'restore'  // Legacy restore bake
  | 'mosaic'   // Mosaic bake
  | 'heal'     // Spot-heal bake (mosaic-overlay heal variant)
  | 'blur'     // Blur brush bake (retouch family, convolution stamp)
  | 'sharpen'  // Sharpen brush bake (retouch family, unsharp stamp)
  | 'clone'    // Clone stamp bake (retouch family, source-patch copy)
  | 'dodge'    // Dodge brush (retouch family, localized lightening)
  | 'burn'     // Burn brush (retouch family, localized darkening)
  | 'sponge'   // Sponge brush (retouch family, localized saturation/desaturation)
  | 'redEye'   // Red-eye removal brush (retouch family, pupil darkening)
  | 'pen'      // Pen shape layer (Phase 3 face renderer)
  | 'misc'     // Fallback: tag missing or unrecognised
  | (string & {}); // Open tail: plugin-owned stamps (marker today; third-party tools tomorrow)

/**
 * Craft-payload container — the SINGLE home of every per-layer craft content
 * payload (text, vector strokes, dab preview, color fill) and of the payload
 * types plugins merge in by declaration merging (markerData; penData/penStyle).
 * The five core members below are OPTIONAL and independent: a layer carries
 * only the payloads its owning tool wrote. The container itself lives on
 * `Layer.crafts` — that field is the only payload entry point; reads go
 * through `layer.crafts?.x` and member-level runtime writes go through
 * `LayerUtils.patchCraft` (whole-container replacement, so sibling payloads
 * sharing one container are never clobbered).
 */
export interface CraftPayloads {
  textData?: TextLayerData;
  /**
   * Vector-brush stroke collection — only present when type='vector' and the
   * content came from the Brush Tool. One layer holds MANY strokes (the
   * CSP-vector-layer model): the layer's `bounding` is the union of all
   * strokes' `box`es, and each stroke's geometry is `box`-local. Consecutive
   * strokes append into the active collection layer; a new layer starts when
   * the active layer is not a brush collection.
   */
  strokes?: StrokeData[];
  /**
   * Texture-stamp (dab) brush preview payload — EPHEMERAL ONLY: it exists
   * solely on the in-flight gesture's transient preview layer while a dab
   * brush stroke is being drawn. The committed form is a plain bitmap layer
   * (the pointerup bake rasterizes through the same sampler), so this member
   * never persists and never needs persistence-whitelist registration.
   */
  dabData?: DabStrokeData;
  /**
   * Legacy single-stroke payload, superseded by `strokes`. Only ever present
   * on documents saved before the stroke-collection refactor; the hydration
   * migration lifts it into `strokes: [strokeData]` with no data loss. Kept
   * in the type so unmigrated in-memory history steps still typecheck; the
   * scene mapper accepts it as a one-element collection fallback.
   */
  strokeData?: StrokeData;
  /**
   * Color-fill content payload (type:'color' ONLY): the fill's ColorValue in
   * WORKING_GAMUT. A first-class payload member (P2 review — it is content,
   * not provenance metadata; merged into the kind via `metadata.sourceTool`).
   */
  fillColor?: ColorValue;
}

export interface Layer {
  id: string;
  name: string;
  type: 'image' | 'text' | 'vector' | 'color' | 'group';
  /**
   * Layer nature — how this layer's pixels exist: `'physical'` owns a baked
   * bitmap (the fail-safe default; originals, imports, baked products), and
   * `'logical'` is a fragment that clips a SHARED source asset through
   * geometry (its exact contour lives in `visibleShape`/`contour`). Replaces
   * the temporary `metadata.physicalPixels` boolean key.
   */
  nature: 'logical' | 'physical';
  assetId: string;
  role?: LayerRole;
  /**
   * Craft-payload container — the SINGLE payload entry point on a layer.
   * Optional: the overwhelmingly common layer carries no craft payload at
   * all. Every craft content payload (core seven in {@link CraftPayloads}
   * plus plugin-merged members such as `markerData`) lives inside this one
   * object; there are deliberately no top-level payload fields left on
   * `Layer`. Read via `layer.crafts?.x`; runtime member-level changes go
   * through `LayerUtils.patchCraft` (whole-container replacement); creation
   * paths write `crafts: { ... }` directly in the createLayer config.
   */
  crafts?: CraftPayloads;
  metadata?: {
    /** Layers-panel icon provenance tag, display-only. See `LayerSourceTool`. */
    sourceTool?: LayerSourceTool;
    /** This layer was derived from which source layer (both copy and cut set this). */
    sourceLayerId?: string;
    /** The hole mask id on the source layer that corresponds to this cut fragment (only cut fragments have this). */
    assocMaskId?: string;
    /** Marks a `type:'group'` layer as a craft-family auto group ('craft' = created by the CraftDrawer auto-grouping facility). */
    autoGroup?: 'craft';
    [key: string]: unknown;
  };

  // Transformation properties (relative to Frame)
  cx: number;
  cy: number;
  /**
   * @deprecated Layers in pixel editor are resampled and rasterized to physical pixels by default, scale is constantly 1.0.
   * This property is kept as legacy and can be used in the future to support non-destructive layer transformations like "Smart Objects".
   */
  scale: number;
  rotation: number;
  flip: { h: boolean; v: boolean };

  // Physical attributes
  bounding: Dimensions;
  visibleShape?: LocalShape;

  /**
   * The cut's 50% contour as pure geometry, recorded at
   * cut time for Refocus: the selection intersected with the source layer's
   * selection extent, in this fragment's own coordinate space. Deliberately
   * rings only: the 50% line is independent of any feather radius, so the
   * cut's feather and AA are not part of the selection extent (the tool
   * already lives in `clipTool`). Also NOT the render plane: a physical
   * fragment's `visibleShape` is its trimmed bounding box enclosing the
   * whole feather band, far outside this contour; a logical tight-crop
   * fragment's `visibleShape` carries the same rings. Present on fragments
   * cut through the clip/peel pipelines; absent on layers never cut.
   */
  contour?: { rings: Array<Array<{ x: number; y: number }>> };
  vectorMasks?: VectorMask[];
  bitmapMasks?: BitmapMask[];
  /**
   * Non-destructive colour grading as an ordered chain of adjustment masks
   * (commit order = render order). Absent / empty ⇒ no grade. Replaces the
   * former flat per-category fields (adjustments / curves / levels /
   * channelMix / colorBalance / adjustmentConfinement), which the load-time
   * migration in `Hydrating.ts` folds into a single entry.
   */
  adjustMasks?: AdjustmentMask[];

  /**
   * Non-destructive render effects as an ordered chain of effect instances
   * (adjustMasks' structural sibling). Absent / empty ⇒ no effects — older
   * documents hydrate with zero migration and the field is invisible to every
   * existing consumer. See {@link EffectInstance} for the order/floor contract.
   */
  effects?: EffectInstance[];

  /**
   * Non-destructive pixel filters (blur, sharpen, mosaic) as an ordered chain
   * evaluated sequentially. Each entry may carry a painted coverage mask to
   * confine the filter spatially. Absent / empty means no filters, so older
   * documents hydrate with zero migration.
   */
  filters?: LayerFilterInstance[];

  // State attributes
  visible: boolean;
  locked: boolean;
  opacity: number;
  /** Layer blend mode (maps to globalCompositeOperation). Defaults to 'source-over' (Normal) when undefined. */
  blendMode?: LayerBlendMode;
  /** Layer fill opacity (0–1). Controls content opacity without affecting layer styles. Defaults to 1. */
  fill?: number;

  interactive?: boolean; // Whether involved in collision detection (Hit-Testing)
  /**
   * Clip to the layer below (Photoshop-style clipping mask). Consumed by the v2
   * render pipeline (`Scene.LayerNode.clipMasked` → `blend.wgsl` clip flag). Optional;
   * absent/false means the layer composites normally.
   */
  clipMasked?: boolean;

  birthCenter?: { cx: number; cy: number }; // Initial birth center (world coordinates)

  // Relationship attributes
  hostId?: string;    // Triplet binding: exchange/frag → host layer (internal mechanism)
  groupId?: string;   // Layer group membership: points to a type:'group' layer id (user-facing hierarchy)
  collapsed?: boolean; // Group-only: whether this group is collapsed in the layers panel (default false = expanded)
  ancestor?: boolean; // Mark whether it is the "ancestor" layer (used as reference for coordinate alignment)
}

export interface Frame {
  id: string;
  name: string;
  /** Original source filename (with extension) used to create this frame. */
  source?: string;
  seqNum?: string;
  parentId?: string;

  canvas: Dimensions;
  /** Document resolution in dots per inch. Default 72 (screen). */
  dpi: number;

  camera: CameraState;

  layers: NormalizedState<Layer>;
  activeLayerId: string | null;

  // Clipping attributes
  /**
   * Frame-level selection entity ("confinement") — a single active selection
   * shared by all selection tools.
   *
   * Selections are a property of the document (not of the tool that drew
   * them): M/L/W/S only choose the editing instrument; whatever polygon the
   * user last drew or an AI feature produced IS the selection, and switching
   * tools never discards it. `latestClipTool` is pure UI memory (which
   * tool's editing handles / cursor to present, and what the M shortcut
   * flips back to) — it does NOT route selection storage.
   *
   * Value is a `LocalPolygon` for all tool types (rect/pathellipse/lasso/
   * wand/sam). The rect tool writes a 4-point LocalPolygon via
   * `rectToLocalPolygon`; the pathellipse tool writes a 360-point
   * LocalPolygon via `ellipsePathToLocalPolygon`. Consumers call
   * `polygonToShape` to convert back to a LocalShape when needed.
   *
   * `null` means "no active selection". Documents saved before this field
   * existed simply load with no selection (the legacy per-tool `clipBoxes`
   * record is ignored by every reader via null-tolerant access and treated
   * as expendable transient state — a deliberate product decision: saved
   * selections are not worth a migration).
   */
  confinement: LocalPolygon | null;
  /** Re-Canvas dedicated clip box — orthogonal to tool-based selections. */
  canvasClipBox: LocalShape;

  /**
   * Per-frame active clip tool — **pure UI memory**. Persisted with the
   * frame so switching frames restores the tool the user last used on that
   * specific frame (which handles/cursor to show, what the M shortcut flips
   * to). It does NOT participate in selection storage: the selection lives
   * in `confinement` regardless of this value.
   * Default: 'rect'. Updated by `setClipTool`.
   */
  latestClipTool: string; // 'rect' | 'pathellipse' | 'lasso' | 'wand' | 'sam'

  imageAspect?: number;
  canvasAspect?: number;

  // Other metadata
  rotation: number;
  /**
   * Original imported source file's asset ID (SHA-256 hash).
   * Used for revert (re-decode) and fast-export (lossless round-trip).
   *
   * For 8-bit imports: equals baseLayer.assetId (display = source, same file).
   * For 16-bit imports: points to the original high-res file (registered with skipTiling),
   *   which differs from baseLayer.assetId (8-bit display blob).
   * For animated GIF: points to the original .gif file.
   */
  assetId?: string;
  thumbnail?: {
    assetId?: string;
  } | null;
  history?: HistoryState;
  extra?: Record<string, unknown>;

  /**
   * Per-frame tool drafts — in-progress vector sessions keyed by tool id
   * (the pen tool uses 'pen'). A draft is document state, not tool state:
   * it survives tool switches, frame switches, page reloads and .gpex
   * round-trips, and its changes flow through the SAME per-frame undo
   * ledger as every other edit (one gesture = one history step).
   *
   * Readers never get the stored reference: `readFrameDraft` hands out a
   * frozen deep copy (cached by payload reference), and the only write
   * path is "mutate a private clone, then replace the whole entry" via
   * `writeFrameDraft` (see core/state/drafts.ts). Keys without a
   * registered DraftCodec are dropped at load time, which is what makes
   * old documents load cleanly into newer builds.
   */
  drafts?: Record<string, unknown>;

  /** Document-level image metadata (EXIF, ICC, source info). Persists regardless of layer changes. */
  metadata?: ImageMetadata;

  /**
   * Per-document HDR presentation switch (a render filter). `undefined` =
   * auto: follow the file (HDR sources on, SDR sources off). ON presents via
   * the rgba16float + extended surface and the unclamped-tail view variant; OFF is
   * the SDR surface (hard white clamp at the swapchain). NEVER touches pixel
   * data — the composite buffer always holds the unbounded scene-referred
   * truth; the switch only chooses the presentation filter. Also drives the
   * HDR-container export semantics (WYSIWYG: panel display and exported file
   * share one resolver).
   */
  hdrRender?: boolean;

  /**
   * Per-document RAW style preset switch (the "pre-grade" colour step — a
   * render filter, like {@link hdrRender}). `undefined`/ON = the preset applies
   * to scene-linear (RAW) sources at composite time; OFF renders the neutral
   * chromometric baseline (the pre-2026-10 look). NEVER touches pixel data —
   * the f16 master stays the K-anchored linear truth; the switch only chooses
   * the intent nibble (2 = Filmic + style vs 1 = Filmic). Present/meaningful
   * only on RAW documents; non-RAW sources ignore it structurally (no white
   * domain → SDR passthrough → the style is unreachable).
   */
  rawStyle?: boolean;

}

export interface Asset {
  id: string;
  blob: Blob;
  url: string;
  type: string;
  name: string;
  size: number;
  timestamp: number;
}
