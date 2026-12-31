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
 * maskedFilterCompose.ts — Pointwise MASKED FILTER COMPOSE compute pass (the
 * final dispatch of one masked pixel-filter stage: `blur` / `sharpen` /
 * `mosaic` / `noise` / `vignette` / `motionBlur` / `clarity` / `texture` /
 * `dehaze` from the non-destructive `layer.filters` chain; the Gaussian
 * stages reuse `shaders/gaussian` verbatim).
 *
 * PASS SHAPE
 * ----------
 * A masked filter stage runs: ① an optional filtered-stage pass (the
 * separable Gaussian for blur and for the sharpen / texture / clarity
 * fixed-sigma unsharp inputs; mosaic, noise, vignette, motionBlur and dehaze
 * have NO convolution stage — see MODES below), then ② THIS compose, which
 * blends the filtered result back
 * into the un-filtered base under the painted mask weight. The compose reads
 * its inputs POINTWISE (one `textureLoad` per texel per texture) and writes a
 * separate storage output, so a working texture is never both sampled and
 * written in the same dispatch (WebGPU validation forbids that pairing, and
 * rgba16float has no read-write storage format — the same reasoning as the
 * ping-pong stamp compose). Two modes read a NEIGHBOURHOOD of the read-only
 * base texture (mosaic's block anchor, motion blur's kernel taps) — always
 * through `textureLoad`, never a sampler, and never on a texture this pass
 * writes.
 *
 * COLOUR / GAMUT CONTRACT (hard, matches the windowed FilterPass chain)
 * --------------------------------------------------------------------
 * - The BASE texture arrives in whatever domain the upstream prepared source
 *   holds: sRGB-encoded resident pixels, or linear light when it came from
 *   AdjustPrePass / an earlier linear stage. Uniform `flags` bit 0
 *   (FLAG_BASE_LINEAR) gates the decode: ONLY that bit decides whether the
 *   sampled base RGB passes through srgb_to_linear. NO gamut conversion and
 *   NO render-intent tone-map happen here — the upstream gamut and intent
 *   pass through untouched, so the composed texel stays in the SAME domain
 *   the downstream fx/composite passes expect.
 * - The FILTERED texture arrives PREMULTIPLIED LINEAR (the Gaussian kernel
 *   premultiplies on load and hands premultiplied output to its windowed
 *   consumer — no black fringes by construction). The compose UN-premultiplies
 *   it back to straight linear before blending:
 *       f_rgb = f.rgb / max(f.a, EPS)
 *   with an f.a <= EPS fallback to base_rgb (a fully transparent convolved
 *   texel carries no colour worth restoring; the base texel is the truthful
 *   content there).
 * - The OUTPUT is STRAIGHT LINEAR — the scene-texture contract shared by
 *   FilterPass / CompositePass / the effect prepass. Alpha is copied from the
 *   base VERBATIM: the filter never moves coverage.
 *
 * COMPOSE ALGEBRA (no semi-transparent haze, no double-zero fog)
 * -------------------------------------------------------------
 *   base_rgb = decode(base.rgb)               (straight linear)
 *   if base.a <= EPS: output vec4(0.0)        (transparent double-zero guard:
 *                                             never write convolved colour or
 *                                             residual rgb into empty space)
 *   out = vec4(mix(base_rgb, target_rgb, mask_w), base.a)
 *
 * THE ONLY BLEND FACTOR IS mask_w — NEVER multiply by base.a. The base is a
 * straight-alpha scene texture; its alpha must survive untouched, and
 * multiplying the colour mix by base.a would fade the filter on soft edges
 * (the historical haze/ghost bug family). Where the mask is unpainted
 * (mask_w = 0) the output is exactly the decoded base, which is what makes
 * the first-miss full-copy fallback and partial-ROI writes truthful.
 *
 * MODES (uniform `mode`; constants mirror the TS exports)
 * ------------------------------------------------------
 * - BLUR: target_rgb is the Gaussian output un-premultiplied. NO strength
 *   knob — blur amount is sigma alone; a `mix < 1` remnant would ghost the
 *   sharp original through (the thin-fog bug), so the mix factor is always
 *   exactly the mask weight.
 * - SHARPEN: unsharp-mask in ONE pass. The filtered texture is a Gaussian at
 *   the FIXED sigma FILTER_SHARPEN_SIGMA (no user radius — the sharpened
 *   frequency band must not fork per setting). The unsharp uses the
 *   relational soft-limit limiter (see sharpenRgb / the WGSL sharpen_rgb):
 *       d      = base_rgb - blurred_rgb
 *       Y      = luma(base_rgb);  dY = luma(d)          (Rec.709 weights)
 *       L      = L0 + K_REL * Y                         (brightness-aware budget)
 *       sLimit = L / (L + |dY|)                          (soft limit in (0,1])
 *       sNeg   = min over channels with d.ch < 0 of base_rgb.ch / (GAIN * |d.ch|)
 *       s      = min(sLimit, sNeg, 1)                   (ONE scalar, all channels)
 *       effect = base_rgb + strength * GAIN * s * d
 *   Four invariants (pinned by the golden tests):
 *     1. Luma overshoot is soft-bounded: the applied luma delta is
 *        strength * GAIN * s * |dY| <= strength * GAIN * L * |dY| / (L + |dY|)
 *        < strength * GAIN * L — the budget grows with brightness, so shadows
 *        never sparkle and highlights never ring.
 *     2. Channels stay non-negative: the sNeg term divides by GAIN so the
 *        bound holds at the full amount (a descending channel can at most
 *        reach zero).
 *     3. Uniform regions are EXACTLY unchanged: d = 0 forces s = 1 and the
 *        added term vanishes.
 *     4. Hue is preserved: one scalar multiplies every channel of d equally,
 *        so channel ratios survive.
 *   The formula is ported from the adjudicated retouch unsharp kernel (the
 *   legacy relational soft-limit design) with the SINGLE-PASS calibration
 *   constants L0 / K_REL / GAIN. The legacy stamp route accumulated many
 *   small per-stamp blends, which needed tiny per-stamp constants and
 *   carried the hardness/strength defects; this route evaluates once per
 *   frame per painted mask, so it takes the calibrated single-pass constants
 *   and none of the stamp-blend defects.
 * - MOSAIC: target_rgb is the BASE sampled at the centre texel of the
 *   enclosing mosaic block. The block grid is anchored at LAYER-LOCAL (0,0):
 *       layer_local = stage_texel + tex_origin
 *       block       = floor(layer_local / block_size)
 *       anchor      = block * block_size + floor(block_size / 2) - tex_origin
 *   Accounting for tex_origin is what keeps the blocks glued to the layer's
 *   pixels — when the layer translates, its stage texture's origin inside
 *   the layer grid moves, and WITHOUT the compensation every block would
 *   swim. The anchor clamps into the texture (edge blocks overhang it). NO
 *   convolution reach: the block value derives deterministically from the
 *   layer-local coordinate, so a write ROI covering part of a block still
 *   produces the exact full-block result (the legacy pixelate path relied on
 *   the same per-cell determinism).
 * - NOISE: uniform grain injected in the sRGB-ENCODED (perceptual) domain —
 *   uniform noise in LINEAR light reads weak in the shadows, so the decoded
 *   base is re-encoded first, the centred hash grain rides on top, and the
 *   result decodes back to the straight-linear output. The grain is
 *   DETERMINISTIC: the seed is the stage's instance id hashed to a u32
 *   (aux3, packed by `filterNoiseSeedFromInstanceId`) mixed with the
 *   LAYER-LOCAL texel coordinate through the dab shader's PCG-style
 *   `hash_u32` (bit-identical integer arithmetic), so the same instance
 *   regenerates the identical pattern every frame — the hard contract that
 *   keeps the per-stage cache truthful. The amplitude scales by the texel's
 *   alpha (premultiplied-domain protection: fully transparent texels carry
 *   no grain). `monochrome` (aux1) picks one gray lane or three independent
 *   RGB lanes.
 * - VIGNETTE: multiplicative radial gain in the SAME perceptual domain. The
 *   distance d normalizes each axis by the stage texture's half extent
 *   (aspect corrected) and scales so d = 1 lands exactly at the farthest
 *   texture corner; the falloff weight is `w = smoothstep(midpoint, hi, d)`
 *   with `hi = midpoint + (1 - midpoint) * feather` — zero inside the
 *   midpoint radius, one at the rim, so negative amounts darken the corners
 *   and positive ones brighten them (the PS vignette direction; feather 1
 *   pins the transition to the full midpoint-to-corner span). The gain
 *   `1 + amount * w * alpha` fades with the texel alpha like the noise
 *   amplitude. NO reach: the weight reads the stage texel's position alone.
 * - MOTION BLUR: a TRUE box average along the (cos angle, -sin angle)
 *   direction over the READ-ONLY base, inside this compose. Symmetric taps at
 *   EVERY integral offset t = k, k = 1..ceil(radius) — one texel of step, no
 *   skipped texels (a coarser step would leave comb-teeth ghosts on thin
 *   lines and text, where the skipped texels alternate in and out of the
 *   stroke). `1 + 2 * ceil(radius)` loads total (241 at the 120 texel inner
 *   radius cap). Tap positions round to the nearest texel and clamp into the
 *   full texture (clamp-to-edge: edge pixels are dragged into the streak).
 *   The accumulation runs PREMULTIPLIED (each tap's decoded linear rgb scales
 *   by its own alpha — the same fringe-safety contract the windowed Gaussian
 *   runs under) and un-premultiplies once; radius < 0.5 is the exact identity.
 * - TEXTURE: the FINE band of the detail ladder (sigma 1.0 < sharpen 2.5 <
 *   clarity 20) as an unsharp at the texture gain — the SAME relational
 *   soft-limit limiter and its four invariants (see SHARPEN), with NO
 *   midtone window: surface detail acts across the whole tonal range.
 * - CLARITY: the LARGE band's unsharp at the clarity gain (1.0 — below the
 *   sharpen/texture 2.0 because the large-radius deltas are far bigger),
 *   confined to the MIDTONES: the detail signal is scaled by the perceptual
 *   luma soft window `w_mid = smoothstep(0, 0.5, l) *
 *   (1 - smoothstep(0.5, 1, l))` BEFORE the limiter (full at mid-grey, exact
 *   zero at black and white), so highlights never frost and shadows never
 *   mud. No global tonal remap — the base tone line belongs to the grade arm.
 * - DEHAZE: a UNIFORM atmospheric veil in the perceptual domain, per texel.
 *   One signed amount (aux0, -1..1, positive = dehaze) sets the veil depth
 *   v = |amount| * DEHAZE_VEIL_CAP; dehaze subtracts an even gray veil
 *   g(x) = (x - v) / (1 - v) (wider histogram, more saturation, lower
 *   blacks), haze applies its exact inverse g(x) = x * (1 - v) + v. Alpha
 *   protection mixes toward the veiled value by the texel alpha, THEN the
 *   result clamps to [0, 1] — the mix-before-clamp order is a pinned
 *   contract (the two orders disagree on semi-transparent texels). Amount 0
 *   short-circuits to the exact base. NO reach: the veil is a pure per-texel
 *   map (a full dark-channel-prior dehaze would need its own multi-pass
 *   neighbourhood pipeline and replaces only this mode's internals).
 *
 * MASK
 * ----
 * The mask texture carries the blend weight, fetched through NORMALIZED
 * bounds coordinates: the texel's offset inside the mask bounds rect is
 * divided by the bounds size (uv in [0,1]) and scaled by the bitmap dims
 * (nearest-neighbour floor). Which CHANNEL the weight comes from is a
 * `flags` gate: the default reads the painted grayscale RED channel; flags
 * bit 1 (MASK_ALPHA) reads the ALPHA channel instead, for the adjustment
 * blur's confinement coverage bake whose bitmaps store
 * `vec4(1, 1, 1, coverage)` — neutral white rgb, confining weight in alpha —
 * reusing this fetch verbatim. Because the fetch keys on the BOUNDS
 * rect rather than a raw 1:1 texel index, the mask BITMAP's own texel density
 * affects only SHARPNESS, never coverage: any bitmap density covers exactly
 * its bounds rect (a density-matched 1:1 bitmap — the paint-session quality
 * guideline — is merely the crispest case). Offsets outside the bounds rect
 * contribute weight 0 (explicit check — the unpainted rest of the layer
 * composes as pure passthrough).
 *
 * COORDINATES
 * -----------
 * All rects are in STAGE-texture texels (the working texture this pass
 * writes). roi_origin/roi_dims describe the WRITE rect (the dispatch grid
 * covers exactly it); read_origin is the top-left of the filtered stage's
 * window inside the same texture (the Gaussian transient is window-sized, so
 * its texel j maps to stage texel read_origin + j). tex_origin places the
 * stage texture inside the layer's full pixel grid (layer-local = stage +
 * tex_origin) — the frame every mask bound and mosaic block lives in;
 * tex_dims is the stage texture's size (mosaic anchor clamping).
 *
 * @module core/engine/gpu/shaders/maskedFilterCompose
 */

import { COLORSPACE_WGSL } from './colorspace';

/** Workgroup edge for the 2D-tiled compose dispatch (ceil(roi/8) per axis). */
export const MASKED_FILTER_COMPOSE_WORKGROUP = 8;

/** `mode` selector: blend toward the Gaussian output (un-premultiplied). */
export const MASKED_FILTER_COMPOSE_MODE_BLUR = 0;
/** `mode` selector: relational soft-limit unsharp against a fixed-sigma blur. */
export const MASKED_FILTER_COMPOSE_MODE_SHARPEN = 1;
/** `mode` selector: blend toward the base texel at the enclosing block centre. */
export const MASKED_FILTER_COMPOSE_MODE_MOSAIC = 2;
/** `mode` selector: inject deterministic uniform noise in the perceptual domain. */
export const MASKED_FILTER_COMPOSE_MODE_NOISE = 3;
/** `mode` selector: film silver-halide grain (correlated clumps, midtone-weighted). */
export const MASKED_FILTER_COMPOSE_MODE_FILM_GRAIN = 13;
/** `mode` selector: multiplicative perceptual radial vignette. */
export const MASKED_FILTER_COMPOSE_MODE_VIGNETTE = 4;
/** `mode` selector: directional box-average motion blur over the base. */
export const MASKED_FILTER_COMPOSE_MODE_MOTION_BLUR = 5;
/** `mode` selector: fine-band fixed-sigma unsharp over the whole tonal range. */
export const MASKED_FILTER_COMPOSE_MODE_TEXTURE = 6;
/** `mode` selector: large-band fixed-sigma unsharp confined to the midtones. */
export const MASKED_FILTER_COMPOSE_MODE_CLARITY = 7;
/** `mode` selector: uniform perceptual atmospheric veil (dehaze / add haze). */
export const MASKED_FILTER_COMPOSE_MODE_DEHAZE = 8;
/** `mode` selector: perceptual tonal-range dodge (localized lightening). */
export const MASKED_FILTER_COMPOSE_MODE_DODGE = 9;
/** `mode` selector: perceptual tonal-range burn (localized darkening). */
export const MASKED_FILTER_COMPOSE_MODE_BURN = 10;
/** `mode` selector: perceptual localized saturation / desaturation (sponge). */
export const MASKED_FILTER_COMPOSE_MODE_SPONGE = 11;
/** `mode` selector: perceptual red-dominance pupil darkening (red eye). */
export const MASKED_FILTER_COMPOSE_MODE_RED_EYE = 12;

/** Numeric encoding of `SpongeMode` packed into compose uniform `aux1`. */
export const SPONGE_MODE_CODE = {
  desaturate: 0,
  saturate: 1,
} as const;

/** Encode a sponge mode string into its numeric shader code (default: desaturate). */
export function spongeModeToCode(mode: string | undefined): number {
  return mode === 'saturate' ? SPONGE_MODE_CODE.saturate : SPONGE_MODE_CODE.desaturate;
}

/** Numeric encoding of `DodgeBurnRange` packed into compose uniform `aux1`. */
export const TONAL_RANGE_CODE = {
  shadows: 0,
  midtones: 1,
  highlights: 2,
} as const;

/** Encode a tonal-range string into its numeric shader code (default: midtones). */
export function tonalRangeToCode(range: string | undefined): number {
  if (range === 'shadows') return TONAL_RANGE_CODE.shadows;
  if (range === 'highlights') return TONAL_RANGE_CODE.highlights;
  return TONAL_RANGE_CODE.midtones;
}

/** `flags` bit: the BASE texture already holds linear light — skip the decode. */
export const MASKED_FILTER_COMPOSE_FLAG_BASE_LINEAR = 1 << 0;
/**
 * `flags` bit: the mask weight rides the mask texture's ALPHA channel instead
 * of the painted grayscale RED channel. The consumer is the adjustment-blur
 * CONFINEMENT coverage bake, whose bitmaps store `vec4(1, 1, 1, coverage)` —
 * neutral white rgb with the confining weight in alpha — so the compose can
 * reuse the painted-mask fetch machinery verbatim and only swap the channel.
 * Unset (the default) keeps the painted-mask `.r` fetch, and the packed
 * uniform is byte-identical to the pre-flag behaviour.
 */
export const MASKED_FILTER_COMPOSE_FLAG_MASK_ALPHA = 1 << 1;

/**
 * Straight-alpha guard below which a texel counts as fully transparent. The
 * Gaussian store guard zeroes RGB below this alpha scale, so the
 * un-premultiply divisor can never denormal, and the transparent double-zero
 * protection keys on the same threshold.
 */
export const FILTER_MASK_ALPHA_EPS = 1e-6;

/**
 * Fixed sharpen Gaussian sigma — the unsharp's blurred input is ALWAYS this
 * band, so the sharpened frequency never forks per setting and the reach
 * maths reuse the ordinary sigma-to-radius convention.
 */
export const FILTER_SHARPEN_SIGMA = 2.5;

/**
 * Relational clamp floor of the sharpen soft limit (linear-light units) —
 * the single-pass calibration's darkest-region budget.
 */
export const FILTER_SHARPEN_L0 = 0.05;
/** Sharpen relational budget slope: the budget grows with local luminance. */
export const FILTER_SHARPEN_K_REL = 0.35;
/**
 * Unsharp gain applied on top of the strength slider. The soft-limit and
 * non-negative guards BOTH account for it, so the four sharpen invariants
 * hold across the whole amount range.
 */
export const FILTER_SHARPEN_GAIN = 2.0;

/**
 * Rec.709 luma weights of the sharpen limiter. Fixed constants — hue
 * preservation only needs consistent weights, not colorimetric accuracy.
 */
export const FILTER_SHARPEN_LUMA_WEIGHTS = [0.2126, 0.7152, 0.0722] as const;

// ─── Texture / Clarity / Dehaze constants (the presence-family operators) ────

/**
 * Fixed texture Gaussian sigma — the FINE band of the detail ladder
 * texture (1.0) < sharpen (2.5) < clarity (20). Like sharpen, there is NO
 * user radius: the texture frequency band must not fork per setting, and the
 * reach maths reuse the ordinary sigma-to-radius convention.
 */
export const FILTER_TEXTURE_SIGMA = 1.0;

/**
 * Fixed clarity Gaussian sigma — the LARGE band of the detail ladder. Radius
 * ceil(3 * 20) = 60 stays inside GAUSS_MAX_RADIUS (120), so the existing
 * windowed separable Gaussian serves it with zero new convolution machinery.
 */
export const FILTER_CLARITY_SIGMA = 20;

/**
 * Texture unsharp gain applied on top of the strength slider. Numerically
 * equal to the sharpen gain but a SEPARATE constant so the two families can
 * calibrate independently (a golden pin guards each).
 */
export const FILTER_TEXTURE_GAIN = 2.0;

/**
 * Clarity unsharp gain — DELIBERATELY below the sharpen/texture 2.0: the
 * large-radius detail signal carries far bigger absolute deltas than a fine
 * band, so the same gain would overshoot. The soft-limit limiter consumes
 * this gain in BOTH the non-negative guard denominator and the applied
 * coefficient, so the guard boundary always matches the actual gain.
 */
export const FILTER_CLARITY_GAIN = 1.0;

/**
 * Dehaze veil depth cap: the uniform veil depth v = |amount| * cap saturates
 * at this fraction of full scale at amount = 100%. A calibration constant —
 * the golden pins it and real-use feedback can retune it.
 */
export const FILTER_DEHAZE_VEIL_CAP = 0.35;

// ─── Add Noise constants (the deterministic grain contract) ──────────────────

/**
 * Hash lane constants of the noise filter's uniform grain, XORed into the
 * hashU32 seed stream. Deliberately OUTSIDE the dab module's salt-lane table
 * (0x9e3779b9 / 0x85ebca6b / 0xc2b2ae35 / 0x27d4eb2f / 0x165667b1), so the
 * filter grain never correlates with any brush-engine randomization.
 */
export const MASKED_FILTER_NOISE_LANE_GRAY = 0x811c9dc5;
export const MASKED_FILTER_NOISE_LANE_R = 0x01000193;
export const MASKED_FILTER_NOISE_LANE_G = 0x7feb352d;
export const MASKED_FILTER_NOISE_LANE_B = 0x846ca68b;
/**
 * Coordinate mixing primes of the texel seed — the SAME values the dab
 * shader's noise dissolve uses, so the established mixing pattern carries
 * over bit-for-bit.
 */
export const MASKED_FILTER_NOISE_COORD_PRIME_X = 1973;
export const MASKED_FILTER_NOISE_COORD_PRIME_Y = 9277;

/**
 * Base hash-lane constants of the film grain's smooth value-noise octaves
 * (XORed into the grid-corner coordinates). Distinct from the noise filter's
 * lanes on purpose: the two categories must never share the same underlying
 * pattern at the same layer coordinates.
 */
export const MASKED_FILTER_FILM_GRAIN_LANE_COARSE = 0x6f4f2b1d;
export const MASKED_FILTER_FILM_GRAIN_LANE_BASE = 0x2c9f7fb3;
export const MASKED_FILTER_FILM_GRAIN_LANE_FINE = 0xa1d3e7c5;

/** The shared floor of the film grain's base cell across the WGSL, the TS
 * evaluator and the preview mirror — one constant so the three render
 * surfaces can never disagree on the clamp. */
export const MASKED_FILTER_FILM_GRAIN_CELL_MIN = 1;

/** Reference short edge (px) at which `filmGrain.size` equals raw pixels.
 * Scaling by `min(w, h) / REF` keeps perceived grain size consistent across
 * image resolutions when viewed fit-to-screen. */
export const MASKED_FILTER_FILM_GRAIN_REF_MIN_SIDE = 1500;

/** Convert a frame-relative `filmGrain.size` into texel cell size for the
 * target texture dimensions (clamped to {@link MASKED_FILTER_FILM_GRAIN_CELL_MIN}).
 *
 * REFERENCE-FRAME CONTRACT (`refW`/`refH`): the dims, measured in TARGET
 * TEXELS, that the grain's frame-relative reference frame maps to. The cell
 * is `size × min(refW, refH) / REF` — the caller declares WHICH frame the
 * relative size resolves against:
 *   • omitted (default = the target's own dims): the target IS the reference
 *     frame — the main canvas path and any whole-frame resize (a shrunk
 *     target covering the same content keeps the grain doc-relative, because
 *     `min(target)/REF` already carries the shrink);
 *   • a 1:1 CROP of the release frame (the filter preview window): the
 *     target's texels ARE release-frame pixels but its short edge is NOT the
 *     release frame's — pass the release render's dims here or the grain
 *     would come out N× finer than the release frame (the crop is much
 *     smaller than the document it crops). */
export function filmGrainCellPx(
  size: number,
  dimsW: number,
  dimsH: number,
  refW: number = dimsW,
  refH: number = dimsH,
): number {
  const refMinSide = Math.min(refW, refH);
  if (!(refMinSide > 0)) return Math.max(MASKED_FILTER_FILM_GRAIN_CELL_MIN, size);
  return Math.max(
    MASKED_FILTER_FILM_GRAIN_CELL_MIN,
    size * (refMinSide / MASKED_FILTER_FILM_GRAIN_REF_MIN_SIDE),
  );
}

/** The film grain roughness-mix coefficients (see
 * `filmGrainRoughnessWeights` for the shape). Exported so the WGSL template
 * interpolates the SAME numbers — a TS/WGSL formula fork is structurally
 * impossible (the defect class this replaces: the WGSL kept the old
 * coarse-dominant profile after the TS mirror was inverted). */
export const MASKED_FILTER_FILM_GRAIN_W_COARSE_BASE = 0.34;
export const MASKED_FILTER_FILM_GRAIN_W_COARSE_SLOPE = 0.34;
export const MASKED_FILTER_FILM_GRAIN_W_FINE_BASE = 0.17;
export const MASKED_FILTER_FILM_GRAIN_W_FINE_SLOPE = 0.66;

/**
 * Upper clamp of the normalized vignette midpoint: 1.0 exactly would make the
 * smoothstep's two edges coincide (a WGSL division-by-zero domain), while the
 * 100% user value means "almost no effect" — a transition crammed into the
 * outermost 0.1% radius ring realizes exactly that.
 */
export const MASKED_FILTER_VIGNETTE_MIDPOINT_MAX = 0.999;
/** Floor of the smoothstep's outer edge, keeping the two edges strictly apart. */
export const MASKED_FILTER_VIGNETTE_FEATHER_MIN_SPAN = 1e-4;
/**
 * Corner-normalizing scale of the vignette distance: the per-axis half-extent
 * normalized position reaches length sqrt(2) at the farthest texture corner,
 * and dividing by that value makes the normalized radial distance d = 1
 * exactly there (the design's anchor: midpoint/feather travel 0..1 over the
 * center-to-corner span).
 */
export const MASKED_FILTER_VIGNETTE_CORNER_SCALE = Math.SQRT1_2;

/**
 * `MaskedFilterComposeUniforms` size in bytes: eight vec2 members
 * (8 x 8 = 64) + eight 4-byte scalars (block_size / strength / mode / flags /
 * aux0 / aux1 / aux2 / aux3) = 96, plus the vignette centre offset (vec2) and
 * shape roundness (f32) = 108, tail-padded to the 16-B uniform stride (112).
 */
export const MASKED_FILTER_COMPOSE_UNIFORM_BUFFER_SIZE = 112;

/** Number of 4-byte slots in `MaskedFilterComposeUniforms`. */
export const MASKED_FILTER_COMPOSE_UNIFORM_FLOATS = MASKED_FILTER_COMPOSE_UNIFORM_BUFFER_SIZE / 4;

/** Uniform slot indices (floats) — pinned by the layout unit test. */
export const MASKED_FILTER_COMPOSE_UNIFORM_SLOTS = {
  roiOrigin: 0,
  roiDims: 2,
  readOrigin: 4,
  texOrigin: 6,
  texDims: 8,
  maskOrigin: 10,
  maskDims: 12,
  maskBoundsDims: 14,
  blockSize: 16,
  strength: 17,
  mode: 18,
  flags: 19,
  aux0: 20,
  aux1: 21,
  aux2: 22,
  aux3: 23,
  vignetteOffset: 24, // vec2<f32> — slots 24 and 25
  vignetteRoundness: 26,
} as const;

export interface MaskedFilterComposeUniformParams {
  /** WRITE-rect top-left, stage texels (integral; the dispatch grid covers this). */
  readonly roiX: number;
  readonly roiY: number;
  /** WRITE-rect size in texels (integral, >= 1). */
  readonly roiW: number;
  readonly roiH: number;
  /** Filtered-stage window top-left, stage texels (the Gaussian transient's origin). */
  readonly readX: number;
  readonly readY: number;
  /** Stage texture top-left inside the layer pixel grid (layer-local = stage + origin). */
  readonly texOriginX: number;
  readonly texOriginY: number;
  /** Stage texture size in texels (mosaic anchor clamping). */
  readonly texW: number;
  readonly texH: number;
  /** Mask bounds top-left in LAYER-LOCAL texels. */
  readonly maskX: number;
  readonly maskY: number;
  /** Mask texture size in texels. */
  readonly maskW: number;
  readonly maskH: number;
  /**
   * Mask bounds rect size in the SAME LAYER-LOCAL texel frame as the mask
   * origin — the NORMALIZED fetch's denominator. The mask bitmap dims
   * (`maskW`/`maskH`) may differ from it: bitmap texel density only sets
   * sharpness, coverage is bounds-driven.
   */
  readonly maskBoundsW: number;
  readonly maskBoundsH: number;
  /** Mosaic block size in px, >= 2 (unused by the other modes). */
  readonly blockSize: number;
  /** Sharpen / texture / clarity amount in [0,1] (unused by the other modes). */
  readonly strength: number;
  /** One of the MASKED_FILTER_COMPOSE_MODE_* selectors. */
  readonly mode: number;
  /** Bit 0 set = the base texture is already linear; skip the decode. */
  readonly baseIsLinear: boolean;
  /**
   * Bit 1 set = the mask weight is fetched from the mask texture's ALPHA
   * channel (the coverage bake's `vec4(1, 1, 1, coverage)` layout) instead of
   * the painted grayscale RED channel. Omitted/false packs the flags word
   * byte-identically to the painted-mask behaviour.
   */
  readonly maskAlphaWeight?: boolean;
  /**
   * Mode payload A (float slot 20), packed verbatim — the CALL SITE owns the
   * mode-specific clamping. noise: amount 0..1. filmGrain: amount 0..1.
   * vignette: amount -1..1. motionBlur: direction x = cos(angle). dehaze:
   * amount -1..1 (positive = dehaze).
   */
  readonly aux0?: number;
  /**
   * Mode payload B (float slot 21). noise: monochrome flag (1/0).
   * filmGrain: clump cell size in px (>= 1). vignette: midpoint 0..1.
   * motionBlur: direction y = -sin(angle) — the Y-down screen form of the PS
   * counterclockwise dial (45 degrees trails along the "/" diagonal).
   */
  readonly aux1?: number;
  /**
   * Mode payload C (float slot 22). noise: unused. filmGrain: roughness
   * 0..1. vignette: feather 0..1. motionBlur: KERNEL radius in texels
   * (>= 0) — half the user-facing distance, whose semantics follow PS as
   * the TOTAL trail length (kernel length = distance + 1). The call site
   * divides; the shader sees the inner radius only.
   */
  readonly aux2?: number;
  /**
   * Mode payload D (u32 slot 23). noise / filmGrain: the INSTANCE seed —
   * the deterministic hash of the stage's instance id (see
   * `filterNoiseSeedFromInstanceId`), mixed with the user seed at pack time,
   * so the same instance regenerates the identical grain every frame.
   * Unused by the other modes (packs 0).
   */
  readonly aux3Seed?: number;
  /**
   * Vignette centre offset, normalized -0.5..0.5 of the stage dimension per
   * axis (the percent config maps -100..100 -> -0.5..0.5 at the call site).
   * Omitted/0 = the classic centred vignette (vignette mode only).
   */
  readonly vignetteOffsetX?: number;
  readonly vignetteOffsetY?: number;
  /**
   * Falloff-shape roundness, normalized 0..1 — 0 keeps the frame-fitting
   * ellipse, 1 is a perfect circle inscribed in the longer canvas axis
   * (vignette mode only).
   */
  readonly vignetteRoundness?: number;
}

/**
 * Pack `MaskedFilterComposeUniforms` into a float array sized for one uniform
 * buffer upload. Slot order MUST match the WGSL struct field order. Signed
 * coordinates are packed BIT-exactly through a Uint32 view (two's complement)
 * exactly like the Gaussian's windowed source origin — the WGSL side reads
 * them back as i32.
 */
export function packMaskedFilterComposeUniform(p: MaskedFilterComposeUniformParams): Float32Array {
  const out = new Float32Array(MASKED_FILTER_COMPOSE_UNIFORM_FLOATS);
  const uints = new Uint32Array(out.buffer);
  const s = MASKED_FILTER_COMPOSE_UNIFORM_SLOTS;
  uints[s.roiOrigin] = p.roiX >>> 0;
  uints[s.roiOrigin + 1] = p.roiY >>> 0;
  uints[s.roiDims] = Math.max(1, p.roiW | 0) >>> 0;
  uints[s.roiDims + 1] = Math.max(1, p.roiH | 0) >>> 0;
  uints[s.readOrigin] = p.readX >>> 0;
  uints[s.readOrigin + 1] = p.readY >>> 0;
  uints[s.texOrigin] = p.texOriginX >>> 0;
  uints[s.texOrigin + 1] = p.texOriginY >>> 0;
  uints[s.texDims] = Math.max(1, p.texW | 0) >>> 0;
  uints[s.texDims + 1] = Math.max(1, p.texH | 0) >>> 0;
  uints[s.maskOrigin] = p.maskX >>> 0;
  uints[s.maskOrigin + 1] = p.maskY >>> 0;
  uints[s.maskDims] = Math.max(1, p.maskW | 0) >>> 0;
  uints[s.maskDims + 1] = Math.max(1, p.maskH | 0) >>> 0;
  out[s.maskBoundsDims] = Math.max(1, p.maskBoundsW);
  out[s.maskBoundsDims + 1] = Math.max(1, p.maskBoundsH);
  out[s.blockSize] = Math.max(2, p.blockSize);
  out[s.strength] = Math.min(1, Math.max(0, p.strength));
  uints[s.mode] = p.mode >>> 0;
  uints[s.flags] =
    (p.baseIsLinear ? MASKED_FILTER_COMPOSE_FLAG_BASE_LINEAR : 0) |
    (p.maskAlphaWeight ? MASKED_FILTER_COMPOSE_FLAG_MASK_ALPHA : 0);
  out[s.aux0] = p.aux0 ?? 0;
  out[s.aux1] = p.aux1 ?? 0;
  out[s.aux2] = p.aux2 ?? 0;
  uints[s.aux3] = (p.aux3Seed ?? 0) >>> 0;
  out[s.vignetteOffset] = p.vignetteOffsetX ?? 0;
  out[s.vignetteOffset + 1] = p.vignetteOffsetY ?? 0;
  out[s.vignetteRoundness] = p.vignetteRoundness ?? 0;
  return out;
}

// ─── Pure TS mirror of the compose math (the golden-test authority) ─────────

export type Texel = readonly [number, number, number, number];

/**
 * Decode one sRGB-encoded channel to linear light. Mirrors the WGSL
 * srgb_to_linear (which is itself pinned to the IEC 61966-2-1 reference in
 * the engine's TRC module by the colorspace golden test) so the TS mirror
 * and the shader cannot drift.
 */
function srgbToLinearChannel(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/**
 * Encode one linear-light channel to sRGB (the exact inverse EOTF of
 * {@link srgbToLinearChannel}). Mirrors the WGSL linear_to_srgb the colorspace
 * module contributes to this compose (pinned by the colorspace golden test)
 * VERBATIM — including the absence of a [0,1] clamp, so the TS mirror and the
 * shader cannot drift.
 */
function linearToSrgbChannel(c: number): number {
  return c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

/** Encode a straight linear RGB triple to the sRGB-encoded perceptual domain. */
function encodePerceptualRgb(rgb: readonly [number, number, number]): [number, number, number] {
  return [
    linearToSrgbChannel(rgb[0]),
    linearToSrgbChannel(rgb[1]),
    linearToSrgbChannel(rgb[2]),
  ];
}

// ─── Add Noise: the deterministic grain (bit-identical hash contract) ────────

/**
 * The PCG-style u32 hash core — the TS port of the WGSL `hash_u32` this
 * module embeds, which is itself a bit-identical copy of the dab shader's
 * `hashU32` (integer arithmetic only, so every device and this port agree
 * bit-for-bit). The golden test pins the port against recorded values.
 */
export function filterNoiseHashU32(seed: number): number {
  let x = (Math.imul(seed >>> 0, 747796405) + 2891336453) >>> 0;
  x = ((x >>> (((x >>> 28) + 4) >>> 0)) ^ x) >>> 0;
  x = Math.imul(x, 277803737) >>> 0;
  return ((x >>> 22) ^ x) >>> 0;
}

/**
 * Deterministic u32 seed for a filter instance id: FNV-1a over the UTF-16
 * code units. Stable across sessions and devices (no Math.random, no clock),
 * so the same instance id always regenerates the identical grain pattern —
 * the hard contract that keeps the per-stage cache truthful and the grain
 * from flickering between frames.
 */
export function filterNoiseSeedFromInstanceId(instanceId: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < instanceId.length; i++) {
    h = Math.imul((h ^ instanceId.charCodeAt(i)) >>> 0, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * One uniform noise lane in [0, 1) for a (seed, texel, lane) triple — the TS
 * mirror of the WGSL `noise_lane` using Jarzynski & Olano's `pcg3d` (JCGT
 * 2020). Replaces the former small-prime XOR coordinate mix (`px*1973 ^ py*9277`),
 * which had a ~7% exact collision rate forming a repeating `(±33k, 7k)`
 * diagonal crosshatch lattice on large images.
 */
export function filterNoiseLane(seed: number, pxX: number, pxY: number, lane: number): number {
  let vx = (Math.imul(pxX >>> 0, 1664525) + 1013904223) >>> 0;
  let vy = (Math.imul(pxY >>> 0, 1664525) + 1013904223) >>> 0;
  let vz = (Math.imul((seed ^ lane) >>> 0, 1664525) + 1013904223) >>> 0;
  vx = (vx + Math.imul(vy, vz)) >>> 0;
  vy = (vy + Math.imul(vz, vx)) >>> 0;
  vz = (vz + Math.imul(vx, vy)) >>> 0;
  vx = (vx ^ (vx >>> 16)) >>> 0;
  vy = (vy ^ (vy >>> 16)) >>> 0;
  vz = (vz ^ (vz >>> 16)) >>> 0;
  vx = (vx + Math.imul(vy, vz)) >>> 0;
  return (vx >>> 0) / 4294967296;
}

/**
 * One GAUSSIAN noise deviate (standard normal, unbounded) for the Add Noise
 * filter's gaussian distribution — the TS mirror of the WGSL
 * `noise_gaussian`: Box-Muller over two independent uniform lanes of the
 * same seed/coordinate stream, with the log argument guarded away from zero
 * so a zero lane never produces inf.
 */
export function filterNoiseGaussian(seed: number, pxX: number, pxY: number, lane: number): number {
  const u1 = Math.max(filterNoiseLane(seed, pxX, pxY, lane), 1e-6);
  const u2 = filterNoiseLane(seed, pxX, pxY, lane + 1);
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(6.28318530718 * u2);
}

/**
 * The centred grain triplet for one texel under the selected distribution —
 * the TS mirror of the WGSL `noise_centered`: uniform = the classic flat
 * deviation across ±1 per lane; gaussian = Box-Muller deviates halved (so
 * ±1 spans two standard deviations) and clamped to the same ±1 output
 * domain the uniform grain rides.
 */
export function filterNoiseCentered(
  seed: number,
  pxX: number,
  pxY: number,
  mono: boolean,
  gaussian: boolean,
): [number, number, number] {
  if (gaussian) {
    // 1/3 sigma maps ±3 standard deviations to ±1 (~0.27% clipping vs 4.55%
    // at 0.5), keeping film grain smooth without heavy highlight/shadow spikes.
    const thirdSigma = 1 / 3;
    const clamp1 = (v: number): number => Math.max(-1, Math.min(1, v));
    const gGray = clamp1(
      filterNoiseGaussian(seed, pxX, pxY, MASKED_FILTER_NOISE_LANE_GRAY) * thirdSigma,
    );
    if (mono) return [gGray, gGray, gGray];
    return [
      clamp1(filterNoiseGaussian(seed, pxX, pxY, MASKED_FILTER_NOISE_LANE_R) * thirdSigma),
      clamp1(filterNoiseGaussian(seed, pxX, pxY, MASKED_FILTER_NOISE_LANE_G) * thirdSigma),
      clamp1(filterNoiseGaussian(seed, pxX, pxY, MASKED_FILTER_NOISE_LANE_B) * thirdSigma),
    ];
  }
  const gray = filterNoiseLane(seed, pxX, pxY, MASKED_FILTER_NOISE_LANE_GRAY) * 2 - 1;
  if (mono) return [gray, gray, gray];
  return [
    filterNoiseLane(seed, pxX, pxY, MASKED_FILTER_NOISE_LANE_R) * 2 - 1,
    filterNoiseLane(seed, pxX, pxY, MASKED_FILTER_NOISE_LANE_G) * 2 - 1,
    filterNoiseLane(seed, pxX, pxY, MASKED_FILTER_NOISE_LANE_B) * 2 - 1,
  ];
}

// ─── Film Grain: the silver-halide emulation (shared TS mirror) ───────────────

/**
 * The per-octave weights of the film grain's three-octave value noise, from
 * the roughness mix parameter in [0, 1] — FINE-BAND-DOMINANT, because film
 * texture lives at the grain-particle scale while the coarse octave is only
 * a low-amplitude density modulation (a coarse-dominant mix renders as
 * large smooth luminance clouds, the "mold" defect):
 *
 *   wCoarse = 0.34 - 0.34 r      (0.34 / 0.17 / 0.00 at r = 0 / .5 / 1)
 *   wFine   = 0.17 + 0.66 r      (0.17 / 0.50 / 0.83)
 *   wBase   = 1 - wCoarse - wFine  (0.49 / 0.33 / 0.17)
 *
 * The neutral r = 0.5 split is the three-band reference share (17 / 33 /
 * 50 coarse-to-fine); r = 0 leans toward soft smooth clumps, r = 1 pushes
 * the fine octave toward a harsh, digital-leaning speckle. The weights are
 * non-negative on [0, 1] and sum to 1. NOTE the deviation VARIANCE still
 * grows with r (independent octaves add variances weighted by w², and
 * Σw² rises from ~0.38 at r = 0 to ~0.72 at r = 1) — high roughness reads
 * LOUDER as well as finer; keep authored amounts modest there.
 *
 * KEEP IN SYNC WITH the WGSL `film_grain_roughness_weights`, which
 * interpolates the same exported coefficients.
 */
export function filmGrainRoughnessWeights(roughness01: number): [number, number, number] {
  const r = Math.min(1, Math.max(0, roughness01));
  const wCoarse =
    MASKED_FILTER_FILM_GRAIN_W_COARSE_BASE - MASKED_FILTER_FILM_GRAIN_W_COARSE_SLOPE * r;
  const wFine =
    MASKED_FILTER_FILM_GRAIN_W_FINE_BASE + MASKED_FILTER_FILM_GRAIN_W_FINE_SLOPE * r;
  return [wCoarse, 1 - wCoarse - wFine, wFine];
}

/**
 * The film grain's midtone response weight on the ENCODED Rec.709 luma:
 * `1 - |2l - 1|^1.5` — full amplitude at mid grey, falling to (near) zero at
 * pure black and pure white. This is the property that separates film grain
 * from digital noise: dense emulsion layers respond weakly at the exposure
 * extremes, so real grain lives in the midtones.
 */
export function filmGrainMidtoneWeight(encodedLuma: number): number {
  const l = Math.min(1, Math.max(0, encodedLuma));
  return 1 - Math.pow(Math.abs(2 * l - 1), 1.5);
}

/**
 * ONE octave of the film grain's smooth value noise in [-1, 1]: the PCG hash
 * sampled at the four corners of the cell containing the (layer-local,
 * fractional) coordinate, bilinearly interpolated through a smoothstep fade
 * and centred. The cell size in px sets the clump scale — this spatial
 * correlation is what makes the pattern read as silver-halide clumps instead
 * of per-pixel sensor speckle. `pxX / pxY` are fractional layer-local px;
 * negative grid coordinates hash through the same u32 bitcast the integer
 * noise path uses.
 */
export function filmGrainOctave(
  seed: number,
  pxX: number,
  pxY: number,
  cell: number,
  laneBase: number,
): number {
  const c = Math.max(MASKED_FILTER_FILM_GRAIN_CELL_MIN, cell);
  // HALF-TEXEL PHASE OFFSET on the sample coordinate — load-bearing twice:
  // with integer-only texel coordinates, cell 1 would reduce fx/fy to 0
  // (raw corner hash = per-pixel white noise) and cell 2 would alternate
  // fx between 0 and 0.5 (a checkerboard variance stripe). The offset gives
  // every octave a full fractional range at every cell size.
  const gx = (pxX + 0.5) / c;
  const gy = (pxY + 0.5) / c;
  const ix = Math.floor(gx);
  const iy = Math.floor(gy);
  const fx = gx - ix;
  const fy = gy - iy;
  // smoothstep fade — zero-slope cell transitions (no grid-line artefacts).
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const i0 = (ix | 0) >>> 0;
  const i1 = ((ix | 0) + 1) >>> 0;
  const j0 = (iy | 0) >>> 0;
  const j1 = ((iy | 0) + 1) >>> 0;
  // ONE lane for all four corners — the cell VERTEX must hash identically
  // no matter which cell is sampling it, or the interpolated surface tears
  // at every grid boundary (the octave identity comes from laneBase alone:
  // coarse / base / fine each carry their own constant).
  const n00 = filterNoiseLane(seed, i0, j0, laneBase);
  const n10 = filterNoiseLane(seed, i1, j0, laneBase);
  const n01 = filterNoiseLane(seed, i0, j1, laneBase);
  const n11 = filterNoiseLane(seed, i1, j1, laneBase);
  const top = n00 + (n10 - n00) * ux;
  const bottom = n01 + (n11 - n01) * ux;
  return (top + (bottom - top) * uy) * 2 - 1;
}

/**
 * The film grain's centred deviation in [-1, 1] for one texel BEFORE the
 * amount / alpha / midtone weighting: the three-octave value noise summed
 * with the roughness weights (coarse cell = size×2, base cell = size, fine
 * cell = size×0.5 floored at 1). The octave sum of smoothed uniforms is
 * bell-shaped — the near-gaussian profile film grain needs, with none of the
 * flat uniform distribution's full-amplitude spikes.
 */
export function filmGrainDeviation(
  seed: number,
  pxX: number,
  pxY: number,
  size: number,
  roughness01: number,
): number {
  const [wCoarse, wBase, wFine] = filmGrainRoughnessWeights(roughness01);
  const s = Math.max(MASKED_FILTER_FILM_GRAIN_CELL_MIN, size);
  const coarse = filmGrainOctave(seed, pxX, pxY, s * 2, MASKED_FILTER_FILM_GRAIN_LANE_COARSE);
  const base = filmGrainOctave(seed, pxX, pxY, s, MASKED_FILTER_FILM_GRAIN_LANE_BASE);
  const fine = filmGrainOctave(seed, pxX, pxY, Math.max(1, s * 0.5), MASKED_FILTER_FILM_GRAIN_LANE_FINE);
  return coarse * wCoarse + base * wBase + fine * wFine;
}

/** Decode a straight RGB triple to linear light unless it is already linear. */
function decodeBaseRgb(
  rgb: readonly [number, number, number],
  baseIsLinear: boolean,
): [number, number, number] {
  if (baseIsLinear) return [rgb[0], rgb[1], rgb[2]];
  return [
    srgbToLinearChannel(rgb[0]),
    srgbToLinearChannel(rgb[1]),
    srgbToLinearChannel(rgb[2]),
  ];
}

/** Un-premultiply a premultiplied linear texel to straight RGB (EPS fallback). */
function unpremultiplyRgb(
  f: Texel,
  fallbackRgb: readonly [number, number, number],
): [number, number, number] {
  if (f[3] <= FILTER_MASK_ALPHA_EPS) return [fallbackRgb[0], fallbackRgb[1], fallbackRgb[2]];
  return [f[0] / f[3], f[1] / f[3], f[2] / f[3]];
}

/**
 * The mosaic block's SAMPLE texel for one stage texel: the centre texel of
 * the enclosing block, with the grid anchored at LAYER-LOCAL (0,0) and the
 * stage texture origin compensated so blocks never swim when the layer
 * translates. The result clamps into the stage texture (edge blocks
 * overhang it).
 */
export function mosaicBlockAnchor(
  stageX: number,
  stageY: number,
  texOriginX: number,
  texOriginY: number,
  blockSize: number,
  texWidth: number,
  texHeight: number,
): { readonly x: number; readonly y: number } {
  const size = Math.max(1, blockSize);
  const anchorLocalX = Math.floor((stageX + texOriginX) / size) * size + Math.floor(size / 2);
  const anchorLocalY = Math.floor((stageY + texOriginY) / size) * size + Math.floor(size / 2);
  return {
    x: Math.min(texWidth - 1, Math.max(0, anchorLocalX - texOriginX)),
    y: Math.min(texHeight - 1, Math.max(0, anchorLocalY - texOriginY)),
  };
}

/** WGSL smoothstep semantics on the clamped parametrization (3t^2 - 2t^3). */
function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * The relational soft-limit unsharp LIMITER, parameterized by the unsharp
 * gain. `detail` is the (already windowed) detail signal d the limiter
 * scales; the four invariants (soft luma budget / non-negative channels /
 * uniform-region exact identity / hue conservation via ONE shared scalar)
 * hold for any non-negative gain:
 *   Y      = luma(base);  dY = luma(d)             (Rec.709 weights)
 *   L      = L0 + K_REL * Y                        (brightness-aware budget)
 *   sLimit = L / (L + |dY|)                        (soft limit in (0,1])
 *   sNeg   = min over descending channels of base.ch / (gain * |d.ch|)
 *   s      = min(sLimit, sNeg, 1);  out = base + strength * gain * s * d
 * The gain parameterization is the hard contract: the non-negative guard
 * denominator and the applied coefficient MUST share the SAME gain — clarity
 * (gain 1.0) inheriting the sharpen guard (2.0) would over-protect shadows,
 * and inheriting the sharpen coefficient would double the strength.
 */
function softLimitUnsharpRgb(
  baseRgb: readonly [number, number, number],
  detailRgb: readonly [number, number, number],
  strength: number,
  gain: number,
): [number, number, number] {
  const d = detailRgb;
  const w = FILTER_SHARPEN_LUMA_WEIGHTS;
  const y = w[0] * baseRgb[0] + w[1] * baseRgb[1] + w[2] * baseRgb[2];
  const dY = w[0] * d[0] + w[1] * d[1] + w[2] * d[2];
  const l = FILTER_SHARPEN_L0 + FILTER_SHARPEN_K_REL * y;
  const sLimit = l / (l + Math.abs(dY));
  let sNeg = Infinity;
  if (d[0] < 0 && d[0] < -FILTER_MASK_ALPHA_EPS) {
    sNeg = Math.min(sNeg, baseRgb[0] / (gain * -d[0]));
  }
  if (d[1] < 0 && d[1] < -FILTER_MASK_ALPHA_EPS) {
    sNeg = Math.min(sNeg, baseRgb[1] / (gain * -d[1]));
  }
  if (d[2] < 0 && d[2] < -FILTER_MASK_ALPHA_EPS) {
    sNeg = Math.min(sNeg, baseRgb[2] / (gain * -d[2]));
  }
  const s = Math.min(sLimit, sNeg, 1);
  const k = Math.min(1, Math.max(0, strength)) * gain * s;
  return [
    baseRgb[0] + k * d[0],
    baseRgb[1] + k * d[1],
    baseRgb[2] + k * d[2],
  ];
}

/** Relational soft-limit unsharp on straight linear RGB (the sharpen inner math). */
export function sharpenRgb(
  baseRgb: readonly [number, number, number],
  blurredRgb: readonly [number, number, number],
  strength: number,
): [number, number, number] {
  return softLimitUnsharpRgb(
    baseRgb,
    [
      baseRgb[0] - blurredRgb[0],
      baseRgb[1] - blurredRgb[1],
      baseRgb[2] - blurredRgb[2],
    ],
    strength,
    FILTER_SHARPEN_GAIN,
  );
}

/**
 * Texture: the fixed FINE band's relational soft-limit unsharp — the same
 * limiter algebra as sharpen at the texture gain, over the WHOLE tonal range
 * (surface detail is tonal-agnostic; there is no midtone window — that
 * protection is clarity's contract).
 */
export function textureRgb(
  baseRgb: readonly [number, number, number],
  blurredRgb: readonly [number, number, number],
  strength: number,
): [number, number, number] {
  return softLimitUnsharpRgb(
    baseRgb,
    [
      baseRgb[0] - blurredRgb[0],
      baseRgb[1] - blurredRgb[1],
      baseRgb[2] - blurredRgb[2],
    ],
    strength,
    FILTER_TEXTURE_GAIN,
  );
}

/**
 * The clarity midtone soft window for one straight linear RGB texel: the
 * perceptual (sRGB-encoded) Rec.709 luma runs through the grade
 * highlights/shadows ramp pair — the shadow-side ramp
 * `rampLow = smoothstep(0, 0.5, l)` and the highlight-side weight
 * `wh = smoothstep(0.5, 1, l)` — and the midtone weight is the COMPLEMENT
 * product `rampLow * (1 - wh)`: zero below and on the lower half of the ramp
 * (shadows stay untouched), full at display mid-grey, half at the quarter
 * points (l = 0.25 / 0.75), and EXACT zero at both black and white, so
 * highlights stay un-frosted and shadows stay un-muddied (the pinned
 * five-point curve w_mid(0/0.25/0.5/0.75/1) = 0/0.5/1/0.5/0). Exported for
 * the golden tests.
 */
export function clarityMidtoneWeight(baseRgb: readonly [number, number, number]): number {
  const enc = encodePerceptualRgb(baseRgb);
  const w = FILTER_SHARPEN_LUMA_WEIGHTS;
  const l = w[0] * enc[0] + w[1] * enc[1] + w[2] * enc[2];
  const rampLow = smoothstep(0.0, 0.5, l);
  const wh = smoothstep(0.5, 1.0, l);
  return rampLow * (1 - wh);
}

/**
 * Clarity: the fixed LARGE band's relational soft-limit unsharp confined to
 * the MIDTONES. The detail signal is scaled by the midtone soft window FIRST
 * (the windowed d' feeds every limiter expression, so all four invariants
 * survive the scaled signal), then the limiter runs at the clarity gain. No
 * global tonal remap: the window shapes the DETAIL signal only — the base's
 * tone line belongs to the grade arm.
 */
export function clarityRgb(
  baseRgb: readonly [number, number, number],
  blurredRgb: readonly [number, number, number],
  strength: number,
): [number, number, number] {
  const wMid = clarityMidtoneWeight(baseRgb);
  return softLimitUnsharpRgb(
    baseRgb,
    [
      (baseRgb[0] - blurredRgb[0]) * wMid,
      (baseRgb[1] - blurredRgb[1]) * wMid,
      (baseRgb[2] - blurredRgb[2]) * wMid,
    ],
    strength,
    FILTER_CLARITY_GAIN,
  );
}

/**
 * Perceptual tonal-range soft window for Dodge & Burn.
 * - shadows (code < 0.5): `1 - smoothstep(0, 0.6, L)` (avoids reversed edges)
 * - midtones (0.5 <= code < 1.5): `4 * L * (1 - L)` (peaks at 0.5, 0 at ends)
 * - highlights (code >= 1.5): `smoothstep(0.4, 1, L)`
 */
export function tonalRangeWeight(luma: number, rangeCode: number): number {
  const l = Math.min(1, Math.max(0, luma));
  if (rangeCode < 0.5) return 1 - smoothstep(0.0, 0.6, l);
  if (rangeCode < 1.5) return 4 * l * (1 - l);
  return smoothstep(0.4, 1.0, l);
}

/**
 * Compress an RGB triple back into `[0, 1]` while preserving its target luma
 * by mixing toward neutral gray instead of clipping individual channels.
 */
function compressGamut(
  rgb: readonly [number, number, number],
  luma: number,
): [number, number, number] {
  const l = Math.min(1, Math.max(0, luma));
  const lo = Math.min(rgb[0], rgb[1], rgb[2]);
  const hi = Math.max(rgb[0], rgb[1], rgb[2]);
  let t = 1;
  if (hi > 1 && hi - l > 1e-6) {
    t = Math.min(t, (1 - l) / (hi - l));
  }
  if (lo < 0 && l - lo > 1e-6) {
    t = Math.min(t, l / (l - lo));
  }
  return [
    l + (rgb[0] - l) * t,
    l + (rgb[1] - l) * t,
    l + (rgb[2] - l) * t,
  ];
}

/**
 * Scalar Dodge / Burn transfer curve in the perceptual domain:
 * - shadows / highlights: weighted lift toward 1 or drop toward 0;
 * - midtones: gamma bend weighted by `4 * v * (1 - v)` so 0 and 1 stay fixed.
 */
export function dodgeBurnScalarCurve(
  value: number,
  exposure: number,
  rangeCode: number,
  isBurn: boolean,
): number {
  const v = Math.min(1, Math.max(0, value));
  const e = Math.min(1, Math.max(0, exposure));
  if (rangeCode >= 0.5 && rangeCode < 1.5) {
    const w = 4 * v * (1 - v);
    const bent = isBurn ? Math.pow(v, 1 + e) : Math.pow(v, 1 / (1 + e));
    return v + w * (bent - v);
  }
  const a = e * tonalRangeWeight(v, rangeCode);
  return isBurn ? v * (1 - a) : v + (1 - v) * a;
}

/**
 * Dodge / Burn in the perceptual domain — TS mirror of the WGSL
 * `dodge_burn_target`. Exposure 0 short-circuits to the exact input (no
 * encode/decode round trip). When `protectTones` is enabled, the transfer
 * curve runs on Rec.709 perceptual luma, RGB scales proportionally with
 * neutral-lift handling at black, and out-of-range values compress smoothly
 * back into gamut. Alpha protection mixes before clamping, matching dehaze.
 */
export function dodgeBurnRgb(
  rgbLinear: readonly [number, number, number],
  alpha: number,
  exposure: number,
  rangeCode: number,
  isBurn: boolean,
  protectTones = true,
): [number, number, number] {
  const exp = Math.min(1, Math.max(0, exposure));
  if (exp <= 0) return [rgbLinear[0], rgbLinear[1], rgbLinear[2]];
  const enc = encodePerceptualRgb(rgbLinear);
  let mapped: [number, number, number];
  if (protectTones) {
    const w = FILTER_SHARPEN_LUMA_WEIGHTS;
    const luma = Math.min(1, Math.max(0, w[0] * enc[0] + w[1] * enc[1] + w[2] * enc[2]));
    const newLuma = dodgeBurnScalarCurve(luma, exp, rangeCode, isBurn);
    const scaled: [number, number, number] =
      luma > 1e-6
        ? [
            (enc[0] * newLuma) / luma,
            (enc[1] * newLuma) / luma,
            (enc[2] * newLuma) / luma,
          ]
        : [newLuma, newLuma, newLuma];
    mapped = compressGamut(scaled, newLuma);
  } else {
    mapped = [
      dodgeBurnScalarCurve(enc[0], exp, rangeCode, isBurn),
      dodgeBurnScalarCurve(enc[1], exp, rangeCode, isBurn),
      dodgeBurnScalarCurve(enc[2], exp, rangeCode, isBurn),
    ];
  }
  return [
    srgbToLinearChannel(Math.min(1, Math.max(0, enc[0] + (mapped[0] - enc[0]) * alpha))),
    srgbToLinearChannel(Math.min(1, Math.max(0, enc[1] + (mapped[1] - enc[1]) * alpha))),
    srgbToLinearChannel(Math.min(1, Math.max(0, enc[2] + (mapped[2] - enc[2]) * alpha))),
  ];
}

/**
 * Sponge (saturate / desaturate) in the perceptual domain — TS mirror of the
 * WGSL `sponge_target`. Flow 0 short-circuits to exact input without round-trip
 * encode. Alpha protection mixes before clamping, matching dehaze/dodge/burn.
 */
export function spongeRgb(
  rgbLinear: readonly [number, number, number],
  alpha: number,
  flow: number,
  modeCode: number,
  vibrance: boolean,
): [number, number, number] {
  const f = Math.min(1, Math.max(0, flow));
  if (f <= 0) return [rgbLinear[0], rgbLinear[1], rgbLinear[2]];
  const enc = encodePerceptualRgb(rgbLinear);
  const w = FILTER_SHARPEN_LUMA_WEIGHTS;
  const luma = Math.min(1, Math.max(0, w[0] * enc[0] + w[1] * enc[1] + w[2] * enc[2]));
  const isSaturate = modeCode >= 0.5;
  const maxC = Math.max(enc[0], enc[1], enc[2]);
  const minC = Math.min(enc[0], enc[1], enc[2]);
  const sat = Math.min(1, Math.max(0, maxC - minC));
  const vibWeight = vibrance ? (isSaturate ? 1 - 0.5 * sat : 0.4 + 0.6 * sat) : 1;
  const a = f * vibWeight;
  const mapped: [number, number, number] = isSaturate
    ? [
        luma + (enc[0] - luma) * (1 + a),
        luma + (enc[1] - luma) * (1 + a),
        luma + (enc[2] - luma) * (1 + a),
      ]
    : [
        enc[0] + (luma - enc[0]) * a,
        enc[1] + (luma - enc[1]) * a,
        enc[2] + (luma - enc[2]) * a,
      ];
  return [
    srgbToLinearChannel(Math.min(1, Math.max(0, enc[0] + (mapped[0] - enc[0]) * alpha))),
    srgbToLinearChannel(Math.min(1, Math.max(0, enc[1] + (mapped[1] - enc[1]) * alpha))),
    srgbToLinearChannel(Math.min(1, Math.max(0, enc[2] + (mapped[2] - enc[2]) * alpha))),
  ];
}

/**
 * Red-eye removal in the perceptual domain — TS mirror of the WGSL
 * `red_eye_target`. Uses `(R - max(G, B)) / max(R, 1e-4)` so warm skin tones
 * and white catchlights stay protected while red pupils desaturate and darken
 * with 15% shading preserved.
 */
export function redEyeRgb(
  rgbLinear: readonly [number, number, number],
  alpha: number,
  darken: number,
  sensitivity: number,
): [number, number, number] {
  const d = Math.min(1, Math.max(0, darken));
  if (d <= 0) return [rgbLinear[0], rgbLinear[1], rgbLinear[2]];
  const sens = Math.min(1, Math.max(0, sensitivity));
  const enc = encodePerceptualRgb(rgbLinear);
  const domMax = Math.max(enc[1], enc[2]);
  const redExcess = (enc[0] - domMax) / Math.max(enc[0], 1e-4);
  const lo = 0.55 + (0.25 - 0.55) * sens;
  const hi = lo + 0.2;
  const redMask = smoothstep(lo, hi, redExcess);
  const neutral = 0.5 * (enc[1] + enc[2]);
  const pupil = neutral * (1 - d * 0.85);
  const mapped: [number, number, number] = [
    enc[0] + (pupil - enc[0]) * redMask,
    enc[1] + (pupil - enc[1]) * redMask,
    enc[2] + (pupil - enc[2]) * redMask,
  ];
  return [
    srgbToLinearChannel(Math.min(1, Math.max(0, enc[0] + (mapped[0] - enc[0]) * alpha))),
    srgbToLinearChannel(Math.min(1, Math.max(0, enc[1] + (mapped[1] - enc[1]) * alpha))),
    srgbToLinearChannel(Math.min(1, Math.max(0, enc[2] + (mapped[2] - enc[2]) * alpha))),
  ];
}

/**
 * Dehaze: the uniform atmospheric veil map on one straight linear RGB texel —
 * the TS mirror of the WGSL dehaze_target. Perceptual domain: the texel is
 * encoded first, the veil function applies per channel, the ALPHA PROTECTION
 * mixes toward the veiled value by the texel alpha (`mix(x, g(x), alpha)` —
 * semi-transparent texels take the move proportionally), and the CLAMP ORDER
 * CONTRACT is mix FIRST / clamp SECOND (on semi-transparent texels the two
 * orders disagree: x=0.1, v=0.35, alpha=0.5 mixes below zero and clamps to 0,
 * while clamping first would land at 0.05). `amount` is normalized -1..1
 * (positive = dehaze) and 0 short-circuits to the exact input — no
 * encode/decode round trip.
 */
export function dehazeRgb(
  rgbLinear: readonly [number, number, number],
  alpha: number,
  amount: number,
): [number, number, number] {
  const a = Math.min(1, Math.max(-1, amount));
  if (a === 0) return [rgbLinear[0], rgbLinear[1], rgbLinear[2]];
  const v = Math.abs(a) * FILTER_DEHAZE_VEIL_CAP;
  const enc = encodePerceptualRgb(rgbLinear);
  const veiled = enc.map((x) => (a > 0 ? (x - v) / (1 - v) : x * (1 - v) + v));
  const mixed = enc.map((x, i) => x + (veiled[i] - x) * alpha);
  return [
    srgbToLinearChannel(Math.min(1, Math.max(0, mixed[0]))),
    srgbToLinearChannel(Math.min(1, Math.max(0, mixed[1]))),
    srgbToLinearChannel(Math.min(1, Math.max(0, mixed[2]))),
  ];
}

/**
 * The vignette radial weight w in [0, 1] for one stage texel — the TS mirror
 * of the WGSL vignette geometry. The origin is the stage-texture centre (the
 * layer working frame's bounds centre); the per-axis half-extent normalized
 * distance is aspect corrected, and dividing by sqrt(2) makes d = 1 land
 * exactly at the farthest texture corner. The weight runs
 * smoothstep(midpoint, hi, d) with the outer edge
 * `hi = midpoint + (1 - midpoint) * feather`: zero inside the midpoint radius
 * (the falloff STARTS there — "midpoint 0 = it begins at the centre"), one at
 * the rim, so a negative amount darkens the corners and a positive one
 * brightens them (the PS vignette direction). Feather 1 pins the transition
 * to the full midpoint-to-corner span; feather 0 collapses it to a hard rim,
 * guarded to keep the two smoothstep edges strictly apart.
 */
export function vignetteRadialWeight(
  stageX: number,
  stageY: number,
  texWidth: number,
  texHeight: number,
  midpoint: number,
  feather: number,
  /** Centre offset, normalized -0.5..0.5 of the dimension per axis. */
  offsetX = 0,
  offsetY = 0,
  /** Falloff-shape roundness, normalized 0..1 (0 = frame-fitting ellipse). */
  roundness = 0,
): number {
  const dimsX = Math.max(1, texWidth);
  const dimsY = Math.max(1, texHeight);
  const halfX = Math.max(dimsX * 0.5, 0.5);
  const halfY = Math.max(dimsY * 0.5, 0.5);
  // Centre offset — written in the WGSL twin's exact operation order
  // (dims * 0.5 first, then half * offset) for bit parity.
  const centerX = dimsX * 0.5 + halfX * offsetX;
  const centerY = dimsY * 0.5 + halfY * offsetY;
  // Shape morph: the per-axis radii blend toward a circle inscribed in the
  // shorter axis (mix(a, b, t) written out — the WGSL twin uses the same
  // expression), keeping corners reachable at roundness = 1 on wide/tall frames.
  const circle = Math.min(halfX, halfY);
  const rx = halfX + (circle - halfX) * roundness;
  const ry = halfY + (circle - halfY) * roundness;
  const relX = (stageX - centerX) / rx;
  const relY = (stageY - centerY) / ry;
  const d = Math.sqrt(relX * relX + relY * relY) * MASKED_FILTER_VIGNETTE_CORNER_SCALE;
  const mid = Math.min(MASKED_FILTER_VIGNETTE_MIDPOINT_MAX, Math.max(0, midpoint));
  const hi = Math.max(
    mid + (1 - mid) * Math.min(1, Math.max(0, feather)),
    mid + MASKED_FILTER_VIGNETTE_FEATHER_MIN_SPAN,
  );
  const t = Math.min(1, Math.max(0, (d - mid) / (hi - mid)));
  // WGSL smoothstep: 3t^2 - 2t^3 on the clamped parametrization.
  return t * t * (3 - 2 * t);
}

/**
 * The motion blur box kernel's straight-linear target RGB for one texel — the
 * TS mirror of the WGSL motion blur branch. Symmetric taps at EVERY integral
 * offset t = k, k = 1..ceil(radius) — one texel of step, no skipped texels —
 * for exactly `1 + 2*ceil(radius)` loads (241 at the 120 px inner radius
 * cap). A coarser step would leave comb-teeth ghosts on thin lines and text
 * (the skipped texels alternate in and out of the stroke). Positions round to
 * the nearest texel and clamp into the texture (clamp-to-edge). The
 * accumulation runs PREMULTIPLIED (each tap's decoded linear rgb scales by
 * its own alpha, the same fringe-safety contract the windowed Gaussian runs
 * under) and un-premultiplies once at the end. radius < 0.5 is the exact
 * identity. The direction rides in SCREEN coordinates (y down): the caller
 * packs (cos angle, -sin angle) — the PS counterclockwise dial.
 */
export function motionBlurRgb(
  centerRgb: readonly [number, number, number],
  centerAlpha: number,
  stageX: number,
  stageY: number,
  dirX: number,
  dirY: number,
  radius: number,
  texWidth: number,
  texHeight: number,
  baseIsLinear: boolean,
  sampleStored: (x: number, y: number) => Texel,
): [number, number, number] {
  const r = Math.max(0, radius);
  if (r < 0.5) return [centerRgb[0], centerRgb[1], centerRgb[2]];
  const steps = Math.ceil(r);
  const maxX = Math.max(0, texWidth - 1);
  const maxY = Math.max(0, texHeight - 1);
  const acc: [number, number, number] = [
    centerRgb[0] * centerAlpha,
    centerRgb[1] * centerAlpha,
    centerRgb[2] * centerAlpha,
  ];
  let accA = centerAlpha;
  const accumulate = (px: number, py: number): void => {
    const x = Math.min(maxX, Math.max(0, Math.floor(px)));
    const y = Math.min(maxY, Math.max(0, Math.floor(py)));
    const t = sampleStored(x, y);
    const rgb = decodeBaseRgb([t[0], t[1], t[2]], baseIsLinear);
    acc[0] += rgb[0] * t[3];
    acc[1] += rgb[1] * t[3];
    acc[2] += rgb[2] * t[3];
    accA += t[3];
  };
  for (let k = 1; k <= steps; k++) {
    const t = k;
    accumulate(stageX + dirX * t + 0.5, stageY + dirY * t + 0.5);
    accumulate(stageX - dirX * t + 0.5, stageY - dirY * t + 0.5);
  }
  if (accA <= FILTER_MASK_ALPHA_EPS) return [centerRgb[0], centerRgb[1], centerRgb[2]];
  return [acc[0] / accA, acc[1] / accA, acc[2] / accA];
}

/**
 * The mask fetch for one stage texel, the TS mirror of the WGSL normalized
 * bounds fetch: `offset = physical_texel - mask_origin` locates the texel
 * inside the bounds rect; dividing by the bounds size normalizes it to [0,1)
 * and scaling by the bitmap dims picks the nearest bitmap texel. The scaling
 * is factored as `(offset * dims) / bounds` — the same normalized mapping
 * written so an exact integer quotient stays exact in floating point: a
 * density-matched bitmap (dims == bounds) still fetches texel k at offset k,
 * bit-exactly. The bitmap's own texel density therefore only sets sharpness;
 * ANY density covers the full bounds rect, and offsets outside it fetch
 * nothing (`inside: false` → weight 0, the passthrough contract).
 */
export function maskTexelForBoundsOffset(
  offsetX: number,
  offsetY: number,
  boundsW: number,
  boundsH: number,
  dimsW: number,
  dimsH: number,
): { readonly inside: boolean; readonly x: number; readonly y: number } {
  const boundsX = Math.max(1, boundsW);
  const boundsY = Math.max(1, boundsH);
  if (offsetX < 0 || offsetY < 0 || offsetX >= boundsX || offsetY >= boundsY) {
    return { inside: false, x: 0, y: 0 };
  }
  const dimsX = Math.max(1, dimsW);
  const dimsY = Math.max(1, dimsH);
  const x = Math.min(dimsX - 1, Math.max(0, Math.floor((offsetX * dimsX) / boundsX)));
  const y = Math.min(dimsY - 1, Math.max(0, Math.floor((offsetY * dimsY) / boundsY)));
  return { inside: true, x, y };
}

/**
 * The mask weight for one FETCHED mask texel — the TS mirror of the WGSL
 * channel gate that feeds `maskWeight` into `evaluateMaskedFilterTexel`:
 * default reads the painted grayscale RED channel; the MASK_ALPHA flag reads
 * the ALPHA channel instead (the coverage bake's `vec4(1, 1, 1, coverage)`
 * layout, where rgb is neutral white and alpha carries the confining weight).
 * Splitting the gate into its own helper keeps the compose mirror's
 * `maskWeight` input the POST-GATE weight — exactly what the WGSL body
 * consumes — without reshaping the existing call sites.
 */
export function maskWeightFromMaskTexel(texel: Texel, maskAlphaWeight: boolean): number {
  return maskAlphaWeight ? texel[3] : texel[0];
}

export interface MaskedFilterTexelInput {
  /** One of the MASKED_FILTER_COMPOSE_MODE_* selectors. */
  readonly mode: number;
  /**
   * The base texel AS STORED at this texel: straight alpha, RGB either
   * sRGB-encoded or linear per `baseIsLinear`.
   */
  readonly base: Texel;
  /** True when the base texture already holds linear light (skip the decode). */
  readonly baseIsLinear: boolean;
  /** The filtered-stage texel at this texel: PREMULTIPLIED linear (blur/sharpen). */
  readonly filtered: Texel;
  /**
   * Mask weight at this texel in [0,1] (0 outside the mask bounds) — the
   * POST-CHANNEL-GATE value: painted mode extracts the mask texel's `.r`,
   * coverage mode (the MASK_ALPHA flag) its `.a`; see
   * `maskWeightFromMaskTexel`.
   */
  readonly maskWeight: number;
  /** Stage-texture texel coordinate of this texel (mosaic anchoring input). */
  readonly stageX: number;
  readonly stageY: number;
  /** Stage texture origin inside the layer pixel grid. */
  readonly texOriginX: number;
  readonly texOriginY: number;
  /** Stage texture size in texels (mosaic anchor clamping). */
  readonly texWidth: number;
  readonly texHeight: number;
  /**
   * Lookup of the STORED base texel at any stage-texture coordinate. Required
   * by mosaic mode (the block centre read) and motion blur mode (the kernel
   * taps); blur/sharpen/texture/clarity/noise/vignette/dehaze never call it.
   */
  readonly sampleBase?: (x: number, y: number) => Texel;
  /** Mosaic block size in px, >= 2 (mosaic mode only). */
  readonly blockSize?: number;
  /** Sharpen / texture / clarity amount in [0,1] (those modes only). */
  readonly strength?: number;
  /** Noise amplitude, normalized 0..1 (noise mode only). */
  readonly noiseAmount?: number;
  /** Noise colour mode; false = independent RGB lanes (noise mode only). */
  readonly noiseMonochrome?: boolean;
  /** The FINAL grain seed — the user seed (if any) is mixed with the
   * instance seed at pack time (noise mode only). */
  readonly noiseSeed?: number;
  /**
   * True = bell-shaped gaussian grain (Box-Muller over the same lane
   * stream); false/omitted = the classic flat uniform deviation
   * (noise mode only).
   */
  readonly noiseDistributionGaussian?: boolean;
  /** Film grain peak amplitude, normalized 0..1 (film grain mode only). */
  readonly filmGrainAmount?: number;
  /** Film grain clump (cell) size in stage-texture px (film grain mode only). */
  readonly filmGrainSize?: number;
  /** Film grain roughness (fine-vs-coarse octave mix), normalized 0..1. */
  readonly filmGrainRoughness?: number;
  /** The FINAL film grain seed — user seed mixed at pack time (same rule as noise). */
  readonly filmGrainSeed?: number;
  /** Vignette strength, normalized -1..1 (vignette mode only). */
  readonly vignetteAmount?: number;
  /** Vignette falloff start, normalized 0..1 (vignette mode only). */
  readonly vignetteMidpoint?: number;
  /** Vignette transition softness, normalized 0..1 (vignette mode only). */
  readonly vignetteFeather?: number;
  /** Vignette centre offset, normalized -0.5..0.5 per axis (vignette only). */
  readonly vignetteOffsetX?: number;
  readonly vignetteOffsetY?: number;
  /** Vignette shape roundness, normalized 0..1 (vignette mode only). */
  readonly vignetteRoundness?: number;
  /**
   * Dehaze veil amount, normalized -1..1 — positive DEHAZES, negative ADDS
   * haze, 0 is the exact identity (dehaze mode only).
   */
  readonly dehazeAmount?: number;
  /** Dodge / Burn normalized exposure in [0,1] (dodge / burn modes only). */
  readonly dodgeBurnExposure?: number;
  /** Dodge / Burn tonal range code (0 shadows, 1 midtones, 2 highlights). */
  readonly dodgeBurnRangeCode?: number;
  /** Dodge / Burn tone-protection flag (true = luma-scaled + gamut compress). */
  readonly dodgeBurnProtectTones?: boolean;
  /** Sponge normalized flow in [0,1] (sponge mode only). */
  readonly spongeFlow?: number;
  /** Sponge mode code (0 desaturate, 1 saturate). */
  readonly spongeModeCode?: number;
  /** Sponge vibrance protection flag (sponge mode only). */
  readonly spongeVibrance?: boolean;
  /** Red-eye normalized darken strength in [0,1] (redEye mode only). */
  readonly redEyeDarken?: number;
  /** Red-eye normalized red-dominance sensitivity in [0,1] (redEye mode only). */
  readonly redEyeSensitivity?: number;
  /** Motion blur direction x = cos(angle), clamped -1..1 (motion blur mode only). */
  readonly motionDirX?: number;
  /**
   * Motion blur direction y = -sin(angle) — the Y-down screen form of the PS
   * counterclockwise dial — clamped -1..1 (motion blur mode only).
   */
  readonly motionDirY?: number;
  /**
   * Motion blur KERNEL radius in texels, >= 0 (motion blur mode only) — half
   * the user-facing distance (PS total trail length = distance + 1).
   */
  readonly motionRadius?: number;
}

/**
 * TS mirror of the WGSL `cs_masked_filter_compose` body for ONE texel: the
 * colour/gamut contract, the compose algebra, and all nine modes
 * byte-for-byte. The golden tests re-derive every output from the contract's
 * definitions with independently written formulas.
 */
export function evaluateMaskedFilterTexel(input: MaskedFilterTexelInput): Texel {
  const baseA = input.base[3];
  // Transparent double-zero protection: an empty base texel stays EXACTLY
  // zero in every channel, whatever the mask weight or filtered colour is.
  if (baseA <= FILTER_MASK_ALPHA_EPS) return [0, 0, 0, 0];

  const baseRgb = decodeBaseRgb([input.base[0], input.base[1], input.base[2]], input.baseIsLinear);
  let targetRgb: readonly [number, number, number];
  if (input.mode === MASKED_FILTER_COMPOSE_MODE_MOSAIC) {
    // The base texel at the block centre, through the same decode gate.
    const anchor = mosaicBlockAnchor(
      input.stageX,
      input.stageY,
      input.texOriginX,
      input.texOriginY,
      input.blockSize ?? 0,
      input.texWidth,
      input.texHeight,
    );
    const anchorTexel = input.sampleBase
      ? input.sampleBase(anchor.x, anchor.y)
      : input.base;
    targetRgb = decodeBaseRgb(
      [anchorTexel[0], anchorTexel[1], anchorTexel[2]],
      input.baseIsLinear,
    );
  } else if (input.mode === MASKED_FILTER_COMPOSE_MODE_NOISE) {
    // Perceptual-domain noise injection: encode the decoded base into the
    // sRGB domain, add the centered uniform grain scaled by amount and the
    // texel's alpha (transparent areas carry no grain, the premultiplied-
    // domain protection), then decode back to the straight-linear output.
    // Amount 0 short-circuits to the exact base (no encode/decode round trip).
    const amount = Math.min(1, Math.max(0, input.noiseAmount ?? 0));
    if (amount <= 0) {
      targetRgb = baseRgb;
    } else {
      const enc = encodePerceptualRgb(baseRgb);
      const localX = (input.stageX + input.texOriginX) | 0;
      const localY = (input.stageY + input.texOriginY) | 0;
      const pxX = localX >>> 0;
      const pxY = localY >>> 0;
      const seed = (input.noiseSeed ?? 0) >>> 0;
      const mono = input.noiseMonochrome !== false;
      const gaussian = input.noiseDistributionGaussian === true;
      const delta = filterNoiseCentered(seed, pxX, pxY, mono, gaussian);
      targetRgb = [
        srgbToLinearChannel(enc[0] + delta[0] * amount * baseA),
        srgbToLinearChannel(enc[1] + delta[1] * amount * baseA),
        srgbToLinearChannel(enc[2] + delta[2] * amount * baseA),
      ];
    }
  } else if (input.mode === MASKED_FILTER_COMPOSE_MODE_FILM_GRAIN) {
    // Film silver-halide grain on one texel — the TS mirror of the WGSL
    // `film_grain_target`. Same perceptual-domain injection as the noise
    // branch (encode -> add -> decode), but the deviation is the film
    // model: three-octave CORRELATED value noise (clumped, near-gaussian),
    // weighted toward the midtones on the ENCODED Rec.709 luma (dense
    // emulsion responds weakly at the exposure extremes). Amount 0
    // short-circuits to the exact base. The explicit [0, 1] clamp before
    // the decode TRC keeps the transfer function in its domain (the
    // deviation is small by the midtone weight, but never relies on it).
    const amount = Math.min(1, Math.max(0, input.filmGrainAmount ?? 0));
    if (amount <= 0) {
      targetRgb = baseRgb;
    } else {
      const enc = encodePerceptualRgb(baseRgb);
      const localX = input.stageX + input.texOriginX;
      const localY = input.stageY + input.texOriginY;
      const seed = (input.filmGrainSeed ?? 0) >>> 0;
      const size = Math.max(1, input.filmGrainSize ?? 2);
      const roughness = Math.min(1, Math.max(0, input.filmGrainRoughness ?? 0.5));
      const luma = 0.2126 * enc[0] + 0.7152 * enc[1] + 0.0722 * enc[2];
      const weight = filmGrainMidtoneWeight(luma);
      const deviation = filmGrainDeviation(seed, localX, localY, size, roughness);
      const delta = deviation * weight * (amount * baseA);
      targetRgb = [
        srgbToLinearChannel(Math.min(1, Math.max(0, enc[0] + delta))),
        srgbToLinearChannel(Math.min(1, Math.max(0, enc[1] + delta))),
        srgbToLinearChannel(Math.min(1, Math.max(0, enc[2] + delta))),
      ];
    }
  } else if (input.mode === MASKED_FILTER_COMPOSE_MODE_VIGNETTE) {
    // Perceptual-domain multiplicative vignette: the radial weight grows from
    // the midpoint radius to the rim, and the gain fades with the texel's
    // alpha exactly like the noise amplitude, so a soft coverage edge is
    // never over-modulated. Amount 0 short-circuits to the exact base.
    const gainAmount = Math.min(1, Math.max(-1, input.vignetteAmount ?? 0));
    if (gainAmount === 0) {
      targetRgb = baseRgb;
    } else {
      const enc = encodePerceptualRgb(baseRgb);
      const weight = vignetteRadialWeight(
        input.stageX,
        input.stageY,
        input.texWidth,
        input.texHeight,
        input.vignetteMidpoint ?? 0,
        input.vignetteFeather ?? 1,
        input.vignetteOffsetX ?? 0,
        input.vignetteOffsetY ?? 0,
        input.vignetteRoundness ?? 0,
      );
      // Inside the midpoint radius the weight is EXACTLY zero — short-circuit
      // so inner texels keep the base bit-exact (no encode/decode round trip).
      if (weight <= 0) {
        targetRgb = baseRgb;
      } else {
        const gain = 1 + gainAmount * weight * baseA;
        targetRgb = [
          srgbToLinearChannel(enc[0] * gain),
          srgbToLinearChannel(enc[1] * gain),
          srgbToLinearChannel(enc[2] * gain),
        ];
      }
    }
  } else if (input.mode === MASKED_FILTER_COMPOSE_MODE_MOTION_BLUR) {
    targetRgb = motionBlurRgb(
      baseRgb,
      baseA,
      input.stageX,
      input.stageY,
      Math.min(1, Math.max(-1, input.motionDirX ?? 1)),
      Math.min(1, Math.max(-1, input.motionDirY ?? 0)),
      Math.max(0, input.motionRadius ?? 0),
      input.texWidth,
      input.texHeight,
      input.baseIsLinear,
      input.sampleBase ?? (() => input.base),
    );
  } else if (input.mode === MASKED_FILTER_COMPOSE_MODE_DEHAZE) {
    // Perceptual-domain uniform veil (dehaze / add haze); the filtered stage
    // is never read. Amount 0 short-circuits inside the helper.
    targetRgb = dehazeRgb(baseRgb, baseA, input.dehazeAmount ?? 0);
  } else if (
    input.mode === MASKED_FILTER_COMPOSE_MODE_DODGE ||
    input.mode === MASKED_FILTER_COMPOSE_MODE_BURN
  ) {
    targetRgb = dodgeBurnRgb(
      baseRgb,
      baseA,
      input.dodgeBurnExposure ?? 0,
      input.dodgeBurnRangeCode ?? TONAL_RANGE_CODE.midtones,
      input.mode === MASKED_FILTER_COMPOSE_MODE_BURN,
      input.dodgeBurnProtectTones !== false,
    );
  } else if (input.mode === MASKED_FILTER_COMPOSE_MODE_SPONGE) {
    targetRgb = spongeRgb(
      baseRgb,
      baseA,
      input.spongeFlow ?? 0,
      input.spongeModeCode ?? SPONGE_MODE_CODE.desaturate,
      input.spongeVibrance !== false,
    );
  } else if (input.mode === MASKED_FILTER_COMPOSE_MODE_RED_EYE) {
    targetRgb = redEyeRgb(
      baseRgb,
      baseA,
      input.redEyeDarken ?? 0,
      input.redEyeSensitivity ?? 0.5,
    );
  } else {
    const filteredRgb = unpremultiplyRgb(input.filtered, baseRgb);
    if (input.mode === MASKED_FILTER_COMPOSE_MODE_SHARPEN) {
      targetRgb = sharpenRgb(baseRgb, filteredRgb, input.strength ?? 0);
    } else if (input.mode === MASKED_FILTER_COMPOSE_MODE_TEXTURE) {
      // The fine band's unsharp — same limiter, texture gain, no window.
      targetRgb = textureRgb(baseRgb, filteredRgb, input.strength ?? 0);
    } else if (input.mode === MASKED_FILTER_COMPOSE_MODE_CLARITY) {
      // The large band's unsharp with the midtone soft window applied to the
      // detail signal before the limiter.
      targetRgb = clarityRgb(baseRgb, filteredRgb, input.strength ?? 0);
    } else {
      targetRgb = filteredRgb;
    }
  }

  const w = Math.min(1, Math.max(0, input.maskWeight));
  return [
    baseRgb[0] + (targetRgb[0] - baseRgb[0]) * w,
    baseRgb[1] + (targetRgb[1] - baseRgb[1]) * w,
    baseRgb[2] + (targetRgb[2] - baseRgb[2]) * w,
    baseA,
  ];
}

// ─── WGSL ───────────────────────────────────────────────────────────────────

/**
 * WGSL for the masked filter compose pass. Bindings (group 0):
 *   0 — `MaskedFilterComposeUniforms`
 *   1 — `base_tex`     : texture_2d of f32 (un-filtered stage base; POINTWISE)
 *   2 — `filtered_tex` : texture_2d of f32 (Gaussian window, premultiplied
 *                        linear; POINTWISE; unused by mosaic mode)
 *   3 — `mask_tex`     : texture_2d of f32 (blend weight — the painted
 *                        grayscale r channel, or the coverage bake's alpha
 *                        channel under flags bit 1; POINTWISE)
 *   4 — `dst_tex`      : write-only rgba storage (write-rect-sized output;
 *                        the store lands at the ROI-local coordinate)
 *
 * Every read is a `textureLoad` — no sampler anywhere in the compute pass.
 * The base/filtered/mask fetches are texel-exact per invocation (the Gaussian
 * halo lives entirely in filtered_tex); the two documented exceptions read
 * the READ-ONLY base at computed texels (mosaic's block anchor, motion
 * blur's kernel taps) and never touch a texture this pass writes.
 * DISPATCH CONTRACT: a plain 2D grid, ceil(roiW/8) x
 * ceil(roiH/8) workgroups; every invocation guards against roi_dims.
 */
export function buildMaskedFilterComposeWgsl(format: 'rgba16float' | 'rgba32float'): string {
  return COLORSPACE_WGSL + /* wgsl */ `
struct MaskedFilterComposeUniforms {
  roi_origin  : vec2<i32>,  // WRITE rect top-left, stage texels
  roi_dims    : vec2<u32>,  // WRITE rect size
  read_origin : vec2<i32>,  // filtered-stage window top-left, stage texels
  tex_origin  : vec2<i32>,  // stage texture origin in the layer pixel grid
  tex_dims    : vec2<u32>,  // stage texture size (mosaic anchor clamping)
  mask_origin : vec2<i32>,  // mask bounds top-left, layer-local texels
  mask_dims   : vec2<u32>,  // mask texture size
  mask_bounds_dims : vec2<f32>, // mask bounds rect size, same frame as mask_origin
  block_size  : f32,        // mosaic block size (>= 2)
  strength    : f32,        // sharpen / texture / clarity amount in [0,1]
  mode        : u32,        // 0 blur, 1 sharpen, 2 mosaic, 3 noise,
                            // 4 vignette, 5 motion blur, 6 texture,
                            // 7 clarity, 8 dehaze, 9 dodge, 10 burn,
                            // 11 sponge, 12 red eye
  flags       : u32,        // bit0: base already linear (skip decode)
                            // bit1: mask weight from the alpha channel
  aux0        : f32,        // mode payload A (noise/vignette/dehaze amount / motion dir x / dodge-burn exposure / sponge flow / red-eye darken)
  aux1        : f32,        // mode payload B (noise mono / vignette midpoint / motion dir y / dodge-burn range / sponge mode / red-eye sensitivity)
  aux2        : f32,        // mode payload C (vignette feather / motion radius texels / dodge-burn protect tones / sponge vibrance)
  aux3        : u32,        // mode payload D (noise instance seed u32,
                            //   user seed mixed at pack time)
  vignette_offset   : vec2<f32>,  // vignette centre offset, -0.5..0.5 per axis
  vignette_roundness: f32,        // falloff shape roundness, 0..1
};

@group(0) @binding(0) var<uniform> u : MaskedFilterComposeUniforms;
@group(0) @binding(1) var base_tex : texture_2d<f32>;
@group(0) @binding(2) var filtered_tex : texture_2d<f32>;
@group(0) @binding(3) var mask_tex : texture_2d<f32>;
@group(0) @binding(4) var dst_tex : texture_storage_2d<${format}, write>;

// Decode one sampled base texel to straight LINEAR rgb per the flags gate.
// NO gamut conversion and NO tone-map here: the upstream gamut and intent
// pass through untouched, exactly like the windowed FilterPass chain.
fn base_rgb(t : vec4<f32>) -> vec3<f32> {
  if ((u.flags & ${MASKED_FILTER_COMPOSE_FLAG_BASE_LINEAR}u) != 0u) {
    return t.rgb;
  }
  return srgb_to_linear(t.rgb);
}

// Un-premultiply the filtered texel to straight rgb. A fully transparent
// convolved texel carries no colour, so fall back to the base rgb there.
fn filtered_rgb(f : vec4<f32>, fallback : vec3<f32>) -> vec3<f32> {
  if (f.a <= ${FILTER_MASK_ALPHA_EPS}) {
    return fallback;
  }
  return f.rgb / f.a;
}

// Relational soft-limit unsharp limiter on straight linear rgb, hue-preserving
// via ONE shared scalar, PARAMETERIZED BY THE GAIN. The detail argument is the (already
// windowed) detail signal the limiter scales; the non-negative guard divides
// by the SAME gain the applied coefficient uses, so the guard boundary always
// matches the actual gain — clarity (gain 1.0) inheriting the sharpen guard
// (2.0) would over-protect shadows, and inheriting the sharpen coefficient
// would double the strength. Constants are the single-pass calibration.
fn unsharp_rgb(c_src : vec3<f32>, detail : vec3<f32>, gain : f32) -> vec3<f32> {
  let d = detail;
  let w = vec3<f32>(${FILTER_SHARPEN_LUMA_WEIGHTS[0]}, ${FILTER_SHARPEN_LUMA_WEIGHTS[1]}, ${FILTER_SHARPEN_LUMA_WEIGHTS[2]});
  let y = dot(c_src, w);
  let d_y = dot(d, w);
  let l = ${FILTER_SHARPEN_L0} + ${FILTER_SHARPEN_K_REL} * y;
  let s_limit = l / (l + abs(d_y));
  var s_neg = 3.4e38;
  if (d.r < 0.0) { s_neg = min(s_neg, c_src.r / max(gain * -d.r, 1e-12)); }
  if (d.g < 0.0) { s_neg = min(s_neg, c_src.g / max(gain * -d.g, 1e-12)); }
  if (d.b < 0.0) { s_neg = min(s_neg, c_src.b / max(gain * -d.b, 1e-12)); }
  let s = min(s_limit, min(s_neg, 1.0));
  let amount = clamp(u.strength, 0.0, 1.0) * gain * s;
  return c_src + amount * d;
}

// Sharpen: the fixed-sigma band's unsharp at the sharpen gain (the legacy
// entry point over the gain-parameterized limiter).
fn sharpen_rgb(c_src : vec3<f32>, c_blur : vec3<f32>) -> vec3<f32> {
  return unsharp_rgb(c_src, c_src - c_blur, ${FILTER_SHARPEN_GAIN});
}

// Texture: the FIXED FINE band's unsharp — the same limiter at the texture
// gain, over the WHOLE tonal range (surface detail is tonal-agnostic; the
// midtone window is clarity's contract, not this one).
fn texture_target(c_src : vec3<f32>, c_blur : vec3<f32>) -> vec3<f32> {
  return unsharp_rgb(c_src, c_src - c_blur, ${FILTER_TEXTURE_GAIN});
}

// Clarity: the FIXED LARGE band's unsharp confined to the MIDTONES by the
// perceptual-luma soft window (the grade highlights/shadows ramp pair):
//   l       = dot(linear_to_srgb(c_src), Rec.709)  (perceptual luma)
//   ramp_low = smoothstep(0.0, 0.5, l)             (rises through the shadows)
//   wh      = smoothstep(0.5, 1.0, l)              (highlights own above mid)
//   w_mid   = ramp_low * (1.0 - wh)                (the COMPLEMENT product)
// Full weight at mid-grey, half at the quarter points, EXACT zero at black
// and white (the pinned five-point curve) — highlights never frost and
// shadows never mud. The WINDOWED detail feeds the limiter, so all four
// invariants survive the scaled signal. No global tonal remap: the window
// shapes the DETAIL signal only — the base tone line belongs to the grade
// arm.
fn clarity_target(c_src : vec3<f32>, c_blur : vec3<f32>) -> vec3<f32> {
  let enc = linear_to_srgb(c_src);
  let l = dot(enc, vec3<f32>(${FILTER_SHARPEN_LUMA_WEIGHTS[0]}, ${FILTER_SHARPEN_LUMA_WEIGHTS[1]}, ${FILTER_SHARPEN_LUMA_WEIGHTS[2]}));
  let wh = smoothstep(0.5, 1.0, l);
  let ramp_low = smoothstep(0.0, 0.5, l);
  let w_mid = ramp_low * (1.0 - wh);
  return unsharp_rgb(c_src, (c_src - c_blur) * w_mid, ${FILTER_CLARITY_GAIN});
}

// Dehaze: a uniform atmospheric veil in the PERCEPTUAL domain (the same
// domain decision as the noise / vignette operators). One signed amount a in
// [-1, 1] (positive = dehaze), veil depth v = |a| * cap:
//   dehaze g(x) = (x - v) / (1 - v)  — subtract an even gray veil: the
//                                      histogram widens, channel spread (and
//                                      with it saturation) grows, blacks sink.
//   haze   g(x) = x * (1 - v) + v    — the exact inverse mix.
// ALPHA PROTECTION (the vignette gain * alpha family convention):
//   x' = mix(x, g(x), alpha) — semi-transparent texels take the move
//   proportionally, and the result clamps to [0, 1].
// CLAMP ORDER CONTRACT: mix FIRST, clamp SECOND. On semi-transparent texels
// the two orders disagree (x = 0.1, v = 0.35, alpha = 0.5: mix-then-clamp
// lands at 0, clamp-then-mix would land at 0.05); the TS mirror and the
// golden pin this order. Amount 0 short-circuits to the exact base (no
// encode/decode round trip).
fn dehaze_target(c_src : vec3<f32>, alpha : f32) -> vec3<f32> {
  let a = clamp(u.aux0, -1.0, 1.0);
  if (a == 0.0) {
    return c_src;
  }
  let v = abs(a) * ${FILTER_DEHAZE_VEIL_CAP};
  let enc = linear_to_srgb(c_src);
  var g = vec3<f32>(0.0);
  if (a > 0.0) {
    g = (enc - v) / (1.0 - v);
  } else {
    g = enc * (1.0 - v) + v;
  }
  let mixed = mix(enc, g, vec3<f32>(alpha));
  return srgb_to_linear(clamp(mixed, vec3<f32>(0.0), vec3<f32>(1.0)));
}

// Perceptual tonal-range soft window for Dodge & Burn. Uses
// 1.0 - smoothstep(0.0, 0.6, l) for shadows to avoid reversed smoothstep
// edges that are undefined on some GPU drivers.
fn tonal_range_weight(luma : f32, range_code : f32) -> f32 {
  let l = clamp(luma, 0.0, 1.0);
  if (range_code < 0.5) {
    return 1.0 - smoothstep(0.0, 0.6, l);
  }
  if (range_code < 1.5) {
    return 4.0 * l * (1.0 - l);
  }
  return smoothstep(0.4, 1.0, l);
}

// Compress an RGB triple back into [0, 1] while preserving its target luma
// by mixing toward neutral gray instead of clipping individual channels.
fn compress_gamut(c : vec3<f32>, target_luma : f32) -> vec3<f32> {
  let l = clamp(target_luma, 0.0, 1.0);
  let lo = min(c.r, min(c.g, c.b));
  let hi = max(c.r, max(c.g, c.b));
  var t = 1.0;
  if (hi > 1.0 && hi - l > 1e-6) {
    t = min(t, (1.0 - l) / (hi - l));
  }
  if (lo < 0.0 && l - lo > 1e-6) {
    t = min(t, l / (l - lo));
  }
  return vec3<f32>(l) + (c - vec3<f32>(l)) * t;
}

// Scalar Dodge / Burn transfer curve in the perceptual domain:
// shadows and highlights use weighted lift/drop; midtones use a gamma bend
// weighted by 4*v*(1-v) so 0 and 1 remain fixed points.
fn dodge_burn_curve(value : f32, exposure : f32, range_code : f32, is_burn : bool) -> f32 {
  let v = clamp(value, 0.0, 1.0);
  let e = clamp(exposure, 0.0, 1.0);
  if (range_code >= 0.5 && range_code < 1.5) {
    let w = 4.0 * v * (1.0 - v);
    let exponent = select(1.0 / (1.0 + e), 1.0 + e, is_burn);
    let bent = pow(max(v, 0.0), exponent);
    return v + w * (bent - v);
  }
  let a = e * tonal_range_weight(v, range_code);
  return select(v + (1.0 - v) * a, v * (1.0 - a), is_burn);
}

// Dodge / Burn in the perceptual domain. Exposure 0 short-circuits to exact
// base without round-trip encode. When u.aux2 >= 0.5 (tone protection on),
// toning acts on Rec.709 perceptual luma with proportional RGB scaling and
// gamut compression; otherwise the curve applies per channel. Alpha
// protection mixes before clamping, matching dehaze.
fn dodge_burn_target(c_src : vec3<f32>, alpha : f32, is_burn : bool) -> vec3<f32> {
  let exp = clamp(u.aux0, 0.0, 1.0);
  if (exp <= 0.0) {
    return c_src;
  }
  let enc = linear_to_srgb(c_src);
  var mapped = enc;
  if (u.aux2 >= 0.5) {
    let w = vec3<f32>(${FILTER_SHARPEN_LUMA_WEIGHTS[0]}, ${FILTER_SHARPEN_LUMA_WEIGHTS[1]}, ${FILTER_SHARPEN_LUMA_WEIGHTS[2]});
    let luma = clamp(dot(enc, w), 0.0, 1.0);
    let new_luma = dodge_burn_curve(luma, exp, u.aux1, is_burn);
    let scaled = select(vec3<f32>(new_luma), enc * (new_luma / max(luma, 1e-6)), luma > 1e-6);
    mapped = compress_gamut(scaled, new_luma);
  } else {
    mapped = vec3<f32>(
      dodge_burn_curve(enc.r, exp, u.aux1, is_burn),
      dodge_burn_curve(enc.g, exp, u.aux1, is_burn),
      dodge_burn_curve(enc.b, exp, u.aux1, is_burn),
    );
  }
  let mixed = mix(enc, mapped, vec3<f32>(alpha));
  return srgb_to_linear(clamp(mixed, vec3<f32>(0.0), vec3<f32>(1.0)));
}

// Sponge (saturate / desaturate) in the perceptual domain. Flow 0
// short-circuits to exact base without round-trip encode. Alpha protection
// mixes before clamping, matching dehaze/dodge/burn.
fn sponge_target(c_src : vec3<f32>, alpha : f32) -> vec3<f32> {
  let f = clamp(u.aux0, 0.0, 1.0);
  if (f <= 0.0) {
    return c_src;
  }
  let enc = linear_to_srgb(c_src);
  let w = vec3<f32>(${FILTER_SHARPEN_LUMA_WEIGHTS[0]}, ${FILTER_SHARPEN_LUMA_WEIGHTS[1]}, ${FILTER_SHARPEN_LUMA_WEIGHTS[2]});
  let luma = clamp(dot(enc, w), 0.0, 1.0);
  let gray = vec3<f32>(luma);
  let is_sat = u.aux1 >= 0.5;
  let max_c = max(enc.r, max(enc.g, enc.b));
  let min_c = min(enc.r, min(enc.g, enc.b));
  let sat = clamp(max_c - min_c, 0.0, 1.0);
  let use_vib = u.aux2 >= 0.5;
  let vib_w = select(1.0, select(0.4 + 0.6 * sat, 1.0 - 0.5 * sat, is_sat), use_vib);
  let a = f * vib_w;
  let mapped = select(mix(enc, gray, vec3<f32>(a)), mix(gray, enc, vec3<f32>(1.0 + a)), is_sat);
  let mixed = mix(enc, mapped, vec3<f32>(alpha));
  return srgb_to_linear(clamp(mixed, vec3<f32>(0.0), vec3<f32>(1.0)));
}

// Red-eye removal in the perceptual domain. Uses (R - max(G, B)) / max(R, 1e-4)
// so warm skin tones and white catchlights stay protected while red pupils
// desaturate and darken with 15 percent shading preserved.
fn red_eye_target(c_src : vec3<f32>, alpha : f32) -> vec3<f32> {
  let d = clamp(u.aux0, 0.0, 1.0);
  if (d <= 0.0) {
    return c_src;
  }
  let sens = clamp(u.aux1, 0.0, 1.0);
  let enc = linear_to_srgb(c_src);
  let dom_max = max(enc.g, enc.b);
  let red_excess = (enc.r - dom_max) / max(enc.r, 1e-4);
  let lo = mix(0.55, 0.25, sens);
  let hi = lo + 0.2;
  let red_mask = smoothstep(lo, hi, red_excess);
  let neutral = 0.5 * (enc.g + enc.b);
  let pupil = vec3<f32>(neutral * (1.0 - d * 0.85));
  let mapped = mix(enc, pupil, vec3<f32>(red_mask));
  let mixed = mix(enc, mapped, vec3<f32>(alpha));
  return srgb_to_linear(clamp(mixed, vec3<f32>(0.0), vec3<f32>(1.0)));
}

// Mosaic: the base texel at the centre of the enclosing block. The grid is
// anchored at LAYER-LOCAL (0,0) — the tex_origin compensation is what keeps
// blocks glued to the layer pixels across translations. The anchor clamps
// into the full texture (edge blocks overhang it).
fn mosaic_rgb(stage_xy : vec2<i32>) -> vec3<f32> {
  let size = max(u.block_size, 1.0);
  let local = vec2<f32>(stage_xy + u.tex_origin);
  let half_block = floor(size * 0.5);
  let anchor_local = floor(local / size) * size + half_block;
  let anchor = vec2<i32>(clamp(
    anchor_local - vec2<f32>(u.tex_origin),
    vec2<f32>(0.0),
    vec2<f32>(f32(u.tex_dims.x) - 1.0, f32(u.tex_dims.y) - 1.0),
  ));
  return base_rgb(textureLoad(base_tex, anchor, 0));
}

// Bit-identical copy of the dab shader's PCG-style u32 hash core (shaders
// dab.ts, fn hashU32): integer arithmetic only, so the result is bit-identical
// on every device and driver. The dab module owns the canonical text and the
// compose golden test pins the shared TS port; any change here must land in
// BOTH shader copies in the same change.
fn hash_u32(seed : u32) -> u32 {
  var x = seed * 747796405u + 2891336453u;
  x = ((x >> ((x >> 28u) + 4u)) ^ x) * 277803737u;
  return (x >> 22u) ^ x;
}

// One uniform noise lane in [0, 1) using pcg3d (Jarzynski & Olano, JCGT 2020).
// Bit-identical to the TS filterNoiseLane mirror: avoids the repeating
// (±33k, 7k) diagonal collision lattice of the former small-prime XOR mix.
fn noise_lane(seed : u32, px : vec2<u32>, lane : u32) -> f32 {
  var vx = px.x * 1664525u + 1013904223u;
  var vy = px.y * 1664525u + 1013904223u;
  var vz = (seed ^ lane) * 1664525u + 1013904223u;
  vx = vx + vy * vz;
  vy = vy + vz * vx;
  vz = vz + vx * vy;
  vx = vx ^ (vx >> 16u);
  vy = vy ^ (vy >> 16u);
  vz = vz ^ (vz >> 16u);
  vx = vx + vy * vz;
  return f32(vx) * (1.0 / 4294967296.0);
}

// One GAUSSIAN noise deviate (standard normal, unbounded) for the Add Noise
// filter's gaussian distribution: Box-Muller over two independent uniform
// lanes of the same seed/coordinate stream. The log argument guards away
// from zero so u1 == 0 never produces inf.
fn noise_gaussian(seed : u32, px : vec2<u32>, lane : u32) -> f32 {
  let u1 = max(noise_lane(seed, px, lane), 1e-6);
  let u2 = noise_lane(seed, px, lane + 1u);
  return sqrt(-2.0 * log(u1)) * cos(6.28318530718 * u2);
}

// The centred grain triplet for one texel under the selected distribution:
// uniform = the classic flat deviation across ±1 per lane; gaussian =
// Box-Muller deviates halved (so ±1 spans two standard deviations) and
// clamped to the same ±1 output domain the uniform grain rides.
fn noise_centered(seed : u32, px : vec2<u32>, mono : bool, gaussian : bool) -> vec3<f32> {
  if (gaussian) {
    // 1/3 sigma maps ±3 standard deviations to ±1 (~0.27% clipping vs 4.55%
    // at 0.5), keeping film grain smooth without heavy highlight/shadow spikes.
    let third_sigma = 1.0 / 3.0;
    let g_gray = clamp(noise_gaussian(seed, px, ${MASKED_FILTER_NOISE_LANE_GRAY}u) * third_sigma, -1.0, 1.0);
    if (mono) {
      return vec3<f32>(g_gray);
    }
    return clamp(vec3<f32>(
      noise_gaussian(seed, px, ${MASKED_FILTER_NOISE_LANE_R}u) * third_sigma,
      noise_gaussian(seed, px, ${MASKED_FILTER_NOISE_LANE_G}u) * third_sigma,
      noise_gaussian(seed, px, ${MASKED_FILTER_NOISE_LANE_B}u) * third_sigma,
    ), vec3<f32>(-1.0), vec3<f32>(1.0));
  }
  let gray = noise_lane(seed, px, ${MASKED_FILTER_NOISE_LANE_GRAY}u) * 2.0 - 1.0;
  if (mono) {
    return vec3<f32>(gray);
  }
  return vec3<f32>(
    noise_lane(seed, px, ${MASKED_FILTER_NOISE_LANE_R}u) * 2.0 - 1.0,
    noise_lane(seed, px, ${MASKED_FILTER_NOISE_LANE_G}u) * 2.0 - 1.0,
    noise_lane(seed, px, ${MASKED_FILTER_NOISE_LANE_B}u) * 2.0 - 1.0,
  );
}

// Add Noise: uniform grain injected in the sRGB-ENCODED (perceptual) domain.
// Uniform noise in LINEAR light reads weak in the shadows (the encoding
// compresses it back), so the decoded base is re-encoded first, the centred
// grain rides on top scaled by amount and the texel's alpha (the
// premultiplied-domain protection: fully transparent texels carry no grain,
// partial coverage fades it), and the result decodes back to the straight
// linear output contract. The seed is the INSTANCE seed uniform (aux3) — the
// same instance regenerates the identical pattern every frame — mixed with
// the LAYER-LOCAL texel coordinate so the grain is glued to the layer pixels
// across translations, exactly like the mosaic block grid. Amount 0
// short-circuits to the exact base (no encode/decode round trip).
fn noise_target(c_src : vec3<f32>, alpha : f32, stage_xy : vec2<i32>) -> vec3<f32> {
  let amount = clamp(u.aux0, 0.0, 1.0);
  if (amount <= 0.0) {
    return c_src;
  }
  let enc = linear_to_srgb(c_src);
  let px = vec2<u32>(bitcast<vec2<u32>>(stage_xy + u.tex_origin));
  let centered = noise_centered(u.aux3, px, u.aux1 >= 0.5, u.aux2 >= 0.5);
  return srgb_to_linear(enc + centered * (amount * alpha));
}

// Film Grain: the silver-halide emulation. Same perceptual-domain injection
// contract as the noise filter (encode -> add -> decode), but the deviation
// is the FILM model, not per-pixel speckle:
//   - THREE OCTAVES of smooth value noise (bilinear-interpolated PCG hash
//     over a cell grid, smoothstep fade) at cells size*2 / size / size*0.5,
//     mixed by the roughness weights — spatially CORRELATED clumps (real
//     grain is clumps of silver crystals), and the octave sum is
//     bell-shaped, so the deviation is near-gaussian with none of the flat
//     uniform distribution's full-amplitude spikes;
//   - MIDTONE-WEIGHTED on the encoded Rec.709 luma (1 - |2l-1|^1.5): dense
//     emulsion layers respond weakly at the exposure extremes, so grain
//     lives in the midtones and dies toward pure black / white;
//   - luminance (mono) by nature: ONE deviation shared by the three
//     channels — the film look, vs the noise filter's per-channel option.
// Uniform slots: aux0 = amount 0..1, aux1 = cell size (px, >= 1),
// aux2 = roughness 0..1, aux3 = the FINAL seed (user seed mixed with the
// instance seed at pack time, the noise filter's exact convention).
// KEEP IN SYNC WITH the TS filmGrainRoughnessWeights mirror — the coefficients
// are the SAME exported constants the TS mirror uses, interpolated here, so
// the two render surfaces cannot fork.
fn film_grain_roughness_weights(r : f32) -> vec3<f32> {
  let rr = clamp(r, 0.0, 1.0);
  let wc = ${MASKED_FILTER_FILM_GRAIN_W_COARSE_BASE} - ${MASKED_FILTER_FILM_GRAIN_W_COARSE_SLOPE} * rr;
  let wf = ${MASKED_FILTER_FILM_GRAIN_W_FINE_BASE} + ${MASKED_FILTER_FILM_GRAIN_W_FINE_SLOPE} * rr;
  return vec3<f32>(wc, 1.0 - wc - wf, wf);
}

fn film_grain_midtone_weight(l : f32) -> f32 {
  return 1.0 - pow(abs(2.0 * clamp(l, 0.0, 1.0) - 1.0), 1.5);
}

// ONE octave of smooth value noise in [-1, 1]: the hash at the four corners
// of the cell containing the (fractional) layer-local coordinate, bilinearly
// interpolated through a smoothstep fade and centred. Grid coordinates hash
// through the same u32 bitcast the integer noise path uses, so negative
// layer-local cells are stable.
fn film_grain_octave(seed : u32, px : vec2<f32>, cell : f32, lane_base : u32) -> f32 {
  // HALF-TEXEL PHASE OFFSET (see the TS mirror): integer-only texel
  // coordinates would collapse cell 1 to raw corner hash and cell 2 to a
  // checkerboard variance stripe.
  let c = max(cell, ${MASKED_FILTER_FILM_GRAIN_CELL_MIN}.0);
  let g = (px + vec2<f32>(0.5)) / c;
  let i = floor(g);
  let f = g - i;
  let u = f * f * (3.0 - 2.0 * f);
  let ix = i32(i.x);
  let iy = i32(i.y);
  // ONE lane for all four corners — the shared vertex must hash identically
  // from both neighbouring cells or the surface tears at every boundary.
  let n00 = noise_lane(seed, vec2<u32>(bitcast<u32>(ix), bitcast<u32>(iy)), lane_base);
  let n10 = noise_lane(seed, vec2<u32>(bitcast<u32>(ix + 1), bitcast<u32>(iy)), lane_base);
  let n01 = noise_lane(seed, vec2<u32>(bitcast<u32>(ix), bitcast<u32>(iy + 1)), lane_base);
  let n11 = noise_lane(seed, vec2<u32>(bitcast<u32>(ix + 1), bitcast<u32>(iy + 1)), lane_base);
  let top = n00 + (n10 - n00) * u.x;
  let bottom = n01 + (n11 - n01) * u.x;
  return (top + (bottom - top) * u.y) * 2.0 - 1.0;
}

fn film_grain_deviation(seed : u32, px : vec2<f32>, size : f32, roughness : f32) -> f32 {
  let w = film_grain_roughness_weights(roughness);
  let s = max(size, ${MASKED_FILTER_FILM_GRAIN_CELL_MIN}.0);
  let coarse = film_grain_octave(seed, px, s * 2.0, ${MASKED_FILTER_FILM_GRAIN_LANE_COARSE}u);
  let base = film_grain_octave(seed, px, s, ${MASKED_FILTER_FILM_GRAIN_LANE_BASE}u);
  let fine = film_grain_octave(seed, px, max(s * 0.5, 1.0), ${MASKED_FILTER_FILM_GRAIN_LANE_FINE}u);
  return coarse * w.x + base * w.y + fine * w.z;
}

fn film_grain_target(c_src : vec3<f32>, alpha : f32, stage_xy : vec2<i32>) -> vec3<f32> {
  let amount = clamp(u.aux0, 0.0, 1.0);
  if (amount <= 0.0) {
    return c_src;
  }
  let enc = linear_to_srgb(c_src);
  let l = 0.2126 * enc.x + 0.7152 * enc.y + 0.0722 * enc.z;
  let weight = film_grain_midtone_weight(l);
  let px = vec2<f32>(stage_xy + u.tex_origin);
  let dev = film_grain_deviation(u.aux3, px, max(u.aux1, 1.0), u.aux2);
  let delta = dev * weight * (amount * alpha);
  // The midtone weight keeps the excursion small, but clamp explicitly so
  // the decode TRC stays inside its domain.
  return srgb_to_linear(clamp(enc + vec3<f32>(delta), vec3<f32>(0.0), vec3<f32>(1.0)));
}

// Vignette: multiplicative radial gain in the PERCEPTUAL domain (the same
// domain decision as the noise injection). The distance is normalized per
// axis by the stage texture's half extent (aspect corrected) and scaled so
// d = 1 lands exactly at the farthest texture corner. The weight runs
// smoothstep(midpoint, midpoint + (1 - midpoint) * feather, d) — zero inside
// the midpoint radius (the falloff STARTS there), one at the rim — so a
// negative amount darkens the corners and a positive one brightens them (the
// PS vignette direction); feather 1 pins the transition to the full
// midpoint-to-corner span and feather 0 a hard rim (the span guard keeps the
// smoothstep edges strictly apart). The gain fades with the texel alpha
// exactly like the noise amplitude, so soft coverage edges are never
// over-modulated. Amount 0 short-circuits to the exact base.
fn vignette_target(c_src : vec3<f32>, alpha : f32, stage_xy : vec2<i32>) -> vec3<f32> {
  let gain_amount = clamp(u.aux0, -1.0, 1.0);
  if (gain_amount == 0.0) {
    return c_src;
  }
  let dims = vec2<f32>(u.tex_dims);
  let half_dims = max(dims * 0.5, vec2<f32>(0.5));
  // Centre offset: aux-free named uniforms, -0.5..0.5 per axis — the centre
  // slides by half a canvas dimension at the extremes. Operation order is
  // the TS mirror's (half first, then the offset term) for bit parity.
  let center = dims * vec2<f32>(0.5) + half_dims * vec2<f32>(u.vignette_offset);
  let roundness = clamp(u.vignette_roundness, 0.0, 1.0);
  // Shape morph: frame-fitting ellipse radii blend toward a circle
  // inscribed in the shorter axis so corners stay reachable on wide/tall
  // frames. mix() == a + (b - a) * t, written out in the TS mirror for bit parity.
  let circle = min(half_dims.x, half_dims.y);
  let rx = half_dims.x + (circle - half_dims.x) * roundness;
  let ry = half_dims.y + (circle - half_dims.y) * roundness;
  let rel = (vec2<f32>(stage_xy) - center) / vec2<f32>(rx, ry);
  let d = length(rel) * ${MASKED_FILTER_VIGNETTE_CORNER_SCALE};
  let mid = clamp(u.aux1, 0.0, ${MASKED_FILTER_VIGNETTE_MIDPOINT_MAX});
  let hi = max(mid + (1.0 - mid) * clamp(u.aux2, 0.0, 1.0), mid + ${MASKED_FILTER_VIGNETTE_FEATHER_MIN_SPAN});
  let w = smoothstep(mid, hi, d);
  // Inside the midpoint radius the weight is exactly zero — short-circuit so
  // inner texels keep the base bit-exact (no encode/decode round trip).
  if (w <= 0.0) {
    return c_src;
  }
  let enc = linear_to_srgb(c_src);
  let gain = 1.0 + gain_amount * w * alpha;
  return srgb_to_linear(enc * gain);
}

// Motion blur: a TRUE box average along the aux0/aux1 direction over the
// base. The kernel samples EVERY integral offset t = k, k = 1..ceil(radius) —
// one texel of step, no skipped texels — for exactly 1 + 2 * ceil(radius)
// loads (241 at the 120 texel inner radius cap). A coarser step (half the
// taps, two texels apart) would leave comb-teeth ghosts: on thin lines and
// text the skipped texels alternate in and out of the stroke, so the streak
// breaks into teeth. Tap positions round to the nearest texel and clamp into
// the full texture (clamp-to-edge, the gauss_load boundary semantics: edge
// pixels are dragged into the streak). The accumulation runs PREMULTIPLIED —
// every tap's decoded linear rgb scales by its own alpha, the same
// fringe-safety contract the windowed Gaussian runs under — then
// un-premultiplies once.
fn motion_blur_target(c_src : vec3<f32>, alpha : f32, stage_xy : vec2<i32>) -> vec3<f32> {
  let r = max(u.aux2, 0.0);
  if (r < 0.5) {
    return c_src;
  }
  let dir = vec2<f32>(clamp(u.aux0, -1.0, 1.0), clamp(u.aux1, -1.0, 1.0));
  let steps = i32(ceil(r));
  let last = vec2<i32>(i32(u.tex_dims.x) - 1, i32(u.tex_dims.y) - 1);
  let center = vec2<f32>(stage_xy);
  var acc = c_src * alpha;
  var acc_a = alpha;
  for (var k = 1; k <= steps; k = k + 1) {
    let t = f32(k);
    let fwd = clamp(vec2<i32>(floor(center + dir * t + vec2<f32>(0.5))), vec2<i32>(0), last);
    let bwd = clamp(vec2<i32>(floor(center - dir * t + vec2<f32>(0.5))), vec2<i32>(0), last);
    let tf = textureLoad(base_tex, fwd, 0);
    let tb = textureLoad(base_tex, bwd, 0);
    acc = acc + base_rgb(tf) * tf.a;
    acc = acc + base_rgb(tb) * tb.a;
    acc_a = acc_a + tf.a + tb.a;
  }
  return select(acc / max(acc_a, ${FILTER_MASK_ALPHA_EPS}), c_src, acc_a <= ${FILTER_MASK_ALPHA_EPS});
}

@compute @workgroup_size(${MASKED_FILTER_COMPOSE_WORKGROUP}, ${MASKED_FILTER_COMPOSE_WORKGROUP}, 1)
fn cs_masked_filter_compose(@builtin(global_invocation_id) gid : vec3<u32>) {
  if (gid.x >= u.roi_dims.x || gid.y >= u.roi_dims.y) {
    return;
  }
  let roi_xy = vec2<i32>(gid.xy);
  let stage_xy = u.roi_origin + roi_xy;

  // POINTWISE reads only: each texture is loaded at exactly one texel per
  // invocation, and no texture written here is ever re-read (the Gaussian
  // halo lives entirely in filtered_tex).
  let base = textureLoad(base_tex, stage_xy, 0);
  // Transparent double-zero protection: empty base texels stay exactly zero —
  // no convolved colour, no residual rgb, whatever the mask says.
  if (base.a <= ${FILTER_MASK_ALPHA_EPS}) {
    textureStore(dst_tex, roi_xy, vec4<f32>(0.0));
    return;
  }

  let c_src = base_rgb(base);
  // The colour the mask-weighted blend moves toward, seeded with the decoded
  // base (weight-0 output is exactly this seed). The bare word is a WGSL
  // reserved keyword and fails to parse on device, hence target_rgb.
  var target_rgb = c_src;
  if (u.mode == ${MASKED_FILTER_COMPOSE_MODE_BLUR}u || u.mode == ${MASKED_FILTER_COMPOSE_MODE_SHARPEN}u
    || u.mode == ${MASKED_FILTER_COMPOSE_MODE_TEXTURE}u || u.mode == ${MASKED_FILTER_COMPOSE_MODE_CLARITY}u) {
    let f = textureLoad(filtered_tex, stage_xy - u.read_origin, 0);
    let c_f = filtered_rgb(f, c_src);
    if (u.mode == ${MASKED_FILTER_COMPOSE_MODE_SHARPEN}u) {
      target_rgb = sharpen_rgb(c_src, c_f);
    } else if (u.mode == ${MASKED_FILTER_COMPOSE_MODE_TEXTURE}u) {
      target_rgb = texture_target(c_src, c_f);
    } else if (u.mode == ${MASKED_FILTER_COMPOSE_MODE_CLARITY}u) {
      target_rgb = clarity_target(c_src, c_f);
    } else {
      target_rgb = c_f;
    }
  } else if (u.mode == ${MASKED_FILTER_COMPOSE_MODE_MOSAIC}u) {
    target_rgb = mosaic_rgb(stage_xy);
  } else if (u.mode == ${MASKED_FILTER_COMPOSE_MODE_NOISE}u) {
    target_rgb = noise_target(c_src, base.a, stage_xy);
  } else if (u.mode == ${MASKED_FILTER_COMPOSE_MODE_FILM_GRAIN}u) {
    target_rgb = film_grain_target(c_src, base.a, stage_xy);
  } else if (u.mode == ${MASKED_FILTER_COMPOSE_MODE_VIGNETTE}u) {
    target_rgb = vignette_target(c_src, base.a, stage_xy);
  } else if (u.mode == ${MASKED_FILTER_COMPOSE_MODE_MOTION_BLUR}u) {
    target_rgb = motion_blur_target(c_src, base.a, stage_xy);
  } else if (u.mode == ${MASKED_FILTER_COMPOSE_MODE_DEHAZE}u) {
    target_rgb = dehaze_target(c_src, base.a);
  } else if (u.mode == ${MASKED_FILTER_COMPOSE_MODE_DODGE}u) {
    target_rgb = dodge_burn_target(c_src, base.a, false);
  } else if (u.mode == ${MASKED_FILTER_COMPOSE_MODE_BURN}u) {
    target_rgb = dodge_burn_target(c_src, base.a, true);
  } else if (u.mode == ${MASKED_FILTER_COMPOSE_MODE_SPONGE}u) {
    target_rgb = sponge_target(c_src, base.a);
  } else if (u.mode == ${MASKED_FILTER_COMPOSE_MODE_RED_EYE}u) {
    target_rgb = red_eye_target(c_src, base.a);
  }

  // Mask bounds: the painted weight is fetched through NORMALIZED bounds
  // coordinates. mask_off locates the stage texel inside the bounds rect;
  // scaling it by dims / bounds_size picks the nearest bitmap texel (the
  // factored form keeps an exact integer quotient exact in f32, so a
  // density-matched bitmap still fetches texel k at offset k). The BITMAP's
  // texel density only sets sharpness — any density covers the full bounds
  // rect — and offsets outside the bounds rect are weight 0, exactly as
  // before (the unpainted rest of the layer composes as pure passthrough).
  let mask_off = stage_xy + u.tex_origin - u.mask_origin;
  var mask_w = 0.0;
  if (mask_off.x >= 0 && mask_off.y >= 0
    && f32(mask_off.x) < u.mask_bounds_dims.x && f32(mask_off.y) < u.mask_bounds_dims.y) {
    // Divide dims by bounds_dims first so large masks never overflow f32's 2^24
    // mantissa, add 1e-4 to guard against Metal fast-math rcp(b) 1-ULP
    // underflow (e.g. 55 * rcp(55) < 1.0), and bypass float division altogether
    // on exact 1:1 density-matched masks.
    let scaled_xy = vec2<i32>(floor(
      vec2<f32>(mask_off) * (vec2<f32>(u.mask_dims) / max(u.mask_bounds_dims, vec2<f32>(1e-6))) + vec2<f32>(1e-4),
    ));
    let mask_xy = clamp(
      select(scaled_xy, mask_off, vec2<f32>(u.mask_dims) == u.mask_bounds_dims),
      vec2<i32>(0),
      vec2<i32>(u.mask_dims) - vec2<i32>(1),
    );
    // Channel gate (same flag style as base_rgb): the default reads the
    // painted grayscale red; flags bit 1 reads the coverage bake's alpha
    // instead — that bake stores vec4(1, 1, 1, coverage), so the confining
    // weight rides the alpha channel while rgb stays neutral white.
    mask_w = textureLoad(mask_tex, mask_xy, 0).r;
    if ((u.flags & ${MASKED_FILTER_COMPOSE_FLAG_MASK_ALPHA}u) != 0u) {
      mask_w = textureLoad(mask_tex, mask_xy, 0).a;
    }
  }

  // THE ONLY blend factor is the mask weight — never the base alpha. The
  // output is straight linear with the base alpha VERBATIM (the filter never
  // moves coverage), matching the scene-texture contract downstream.
  let out_rgb = mix(c_src, target_rgb, clamp(mask_w, 0.0, 1.0));
  textureStore(dst_tex, roi_xy, vec4<f32>(out_rgb, base.a));
}
`;
}

/**
 * Default-format module source (the `rgba16float` working format, which is
 * unconditionally available). Exported as a stable string so the pure-Node
 * structural guards can parse it, mirroring GAUSSIAN_WGSL.
 */
export const MASKED_FILTER_COMPOSE_WGSL = buildMaskedFilterComposeWgsl('rgba16float');
