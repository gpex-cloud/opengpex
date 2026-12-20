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
 * Spot Heal Kernel — V2 "harmonic fill + texture residual transfer".
 *
 * Fills a circular stamp region (center cx,cy, radius r) in two stages:
 *
 * 1. Harmonic base solve. The pixels inside the disk are solved so that the
 *    Laplacian vanishes (grad-squared I = 0) with Dirichlet boundary values
 *    taken from a thin source ring at d in [r, r+2]. Because the solution is
 *    a smooth interpolation of the surrounding pixels with NO grid, tiling,
 *    or candidate picking involved, the visible tile lattice of the previous
 *    patch-copy synthesizer is eliminated by construction. The solve runs on
 *    a 2-level pyramid of Gauss-Seidel sweeps (coarse first, then full
 *    resolution) which converges the low-frequency error that plain
 *    iterations converge on slowly, while staying well under a millisecond
 *    per channel for stamp radii up to ~32 px.
 *
 * 2. Texture micro-grain return (statistical residual re-injection). A
 *    purely harmonic fill looks plasticky smooth (zero high-frequency
 *    energy), so the fill's grain is rebuilt from the surrounding band
 *    STATISTICALLY, never geometrically: the band's high-pass residual
 *    (band minus its own 3x3 box blur, on the annulus r..1.4r) is
 *    summarized into one robust per-channel spread sigma (a median ± k·MAD
 *    outlier trim, plus a tail quantile cut and a hard sigma ceiling, so
 *    neither a single extreme edge — an eyelash crossing the band — nor a
 *    genuinely BIMODAL band — the ring half over dark eyebrow hair, half
 *    over bright skin — can set the level), and the interior receives a
 *    deterministic
 *    per-pixel white-noise grain field scaled by sigma, a radial falloff
 *    that fades to zero at the rim, and TEXTURE_STRENGTH. The noise field
 *    is an integer hash of the patch pixel mixed with the stamp's own
 *    geometry (the chapter's center/radius identity): identical inputs
 *    produce identical patches (undo replay and tests stay stable) while
 *    neighboring chapters in a drag get uncorrelated grain instead of a
 *    repeated stamp pattern. Because no interior pixel READS any band
 *    pixel, no band structure — however high-contrast — can be imaged,
 *    stretched, or mirrored into the disk: the radial star streaks of every
 *    historical sampling map (the clamped mirror and the later monotonic
 *    antipodal map, both projecting opposite-side band content through the
 *    center) are impossible by construction, and per-pixel white noise
 *    carries no directional lattice that could stand in for them.
 *
 * The outer-rim smoothstep feather (opaque inside 0.6r, ramping to exactly 0
 * at r) is unchanged from V1 so the session's source-over composite keeps
 * melting the stamp into its backdrop without a hard seam.
 *
 * COVERAGE ROUTE (optional `coverage` param): when the session drives the
 * stamp from the brush engine's stroke coverage, the optional weights
 * replace the radial disk as the SOLVE SHAPE (unknowns = cov > 0, boundary
 * = the shape's own surroundings) and the emitted blend alpha IS the
 * coverage. Omitting the param keeps the exact historical disk behavior
 * byte for byte (the no-GPU degraded posture and every existing contract).
 *
 * Future direction: if band texture quality ever needs to improve further
 * (structured grain — fibers, weave — that a scalar-spread noise field
 * cannot represent), the documented upgrade path is "Option B" — overlapping
 * candidate patches composited with tent-weight voting — which keeps seams
 * soft while preserving actual band texture. Its seam risk is exactly why
 * the statistical grain route ships first.
 *
 * KNOWN BOUNDARY (accepted, not addressed here): dragging the brush across a
 * WIDE high-contrast region (a broad brow, a jawline) grays the healed
 * trail. Each chapter solves its own Laplace equation against the band it
 * happens to sit in, so chapters whose ring is majority-dark settle toward
 * dark and majority-bright ones toward bright, and consecutive chapters
 * melt together into a washed mix. Fixing that needs cross-chapter
 * coordination (a stroke-wide solve or tone hand-off between chapters), not
 * a better per-chapter sigma — the sigma ceiling below only keeps the GRAIN
 * amplitude sane in that regime; it cannot and does not rebalance the base.
 *
 * PIXEL DOMAIN CONTRACT (the source-sampling upgrade — kernel-internal math is
 * calibrated in the PERCEPTUAL (transfer-encoded) domain, so the domain book
 *keeping is split around it):
 * - INPUT (source window): straight alpha, transfer-encoded (perceptual)
 *   pixels in the document's proxy gamut, scaled 0..255. Storage is u8 (8-bit
 *   documents feed their already-encoded bytes directly — re-encoding them
 *   would double-apply the curve) or f32 (high-depth documents feed a full
 *   precision producer encode). The kernel only does numeric loads, so it is
 *   storage-type agnostic.
 * - INTERNAL MATH: unchanged perceptual-domain linear combinations (ambient
 *   mean, Gauss-Seidel solve, grain return). Every constant is either a
 *   dimensionless ratio (TEXTURE_STRENGTH self-scales with the 0..255 range)
 *   or a geometric fraction of the radius, so nothing binds to a specific
 *   dynamic range and the math below needs no edits when the source is f32.
 * - OUTPUT (patch): straight RGBA in a Float32Array. RGB stays in the SAME
 *   perceptual 0..255 scale as the input (the session's exit decode turns it
 *   into working-gamut linear); alpha is normalized to 0..1. The historical
 *   implicit Uint8ClampedArray clamp+round is gone: the value clamp moved to
 *   the session's exit decode (clamp01), and the byte round WAS the 8-bit
 *   precision floor this contract removes.
 *
 * Constraints honored by the implementation:
 * - Fully deterministic: no RNG anywhere; identical inputs produce identical
 *   patches, so undo replay and tests are stable.
 * - Reentrant: no module-level mutable state; all working buffers are local
 *   to a call.
 * - Pure CPU on plain RGBA buffers (ImageData-shaped), unit testable with
 *   no canvas/DOM dependency.
 * - Consecutive stamps chain naturally: the CALLER passes a source buffer
 *   that already contains earlier stamp results (the stroke session's
 *   working composite), so a dragged stroke heals coherently.
 */

// ─── Tuning constants ──────────────────────────────────────────────────────────

/**
 * How much of the band-measured grain energy is re-injected inside the disk.
 * The interior's high-pass RMS lands at sigma * TEXTURE_STRENGTH * radial
 * weight; 0 would give a perfectly smooth (plastic) harmonic fill; ~0.6
 * keeps a believable skin grain while avoiding double-exposing the noise.
 */
const TEXTURE_STRENGTH = 0.6;

/**
 * Gauss-Seidel sweeps on the half-resolution pyramid level. Coarse grids
 * propagate boundary information across the whole disk in few sweeps, which
 * is what kills the slow low-frequency error; 25 sweeps on a grid of at most
 * (2*ceil(r)/2)^2 = ~32x32 cells cost a few microseconds while being close
 * enough to converged that the fine level only polishes.
 */
const COARSE_GS_ITERATIONS = 25;

/**
 * Gauss-Seidel sweeps at full resolution after upscaling the coarse
 * solution. These only clean up the half-pixel-scale error left by the
 * bilinear upsample, so a small budget (~10 sweeps) keeps the whole solve
 * comfortably under the 1 ms-per-channel target for r <= 32.
 */
const FINE_GS_ITERATIONS = 10;

/**
 * Outer radius of the texture-statistics band, as a multiple of r. The grain
 * amplitude is measured from this annulus' high-pass residual, so the
 * defect's own pixels (strictly inside r) never leak into the fill.
 */
const RESIDUAL_BAND_OUTER = 1.4;

/**
 * Outlier cut for the band's robust spread, in MAD units: band residual
 * values farther than SIGMA_TRIM_MAD * MAD from the median are excluded
 * from the sigma estimate. This is what keeps a single high-contrast edge
 * (an eyelash crossing the band, spanning a few percent of its pixels)
 * from inflating the grain everywhere; for an approximately normal residual
 * distribution a 3-MAD cut trims only ~0.7% of samples.
 */
const SIGMA_TRIM_MAD = 3;

/**
 * Tail cut for the band's robust spread, as a quantile of the |residual −
 * median| distribution: band samples whose absolute deviation exceeds the
 * SIGMA_TRIM_QUANTILE quantile of ALL band deviations are excluded from the
 * sigma estimate, on top of the MAD cut above. The quantile is chosen high
 * enough to be provably inert on an ordinary band: for an approximately
 * normal residual distribution the 98th percentile of |deviation| sits at
 * ~2.33σ while the 3·MAD cut already sits at ~2.02σ, so the MAD cut binds
 * first and plain bands estimate exactly as before. It only shaves samples
 * in skewed configurations where a near-half minority mode inflates the MAD
 * itself and pushes the MAD cut beyond the true texture tail.
 */
const SIGMA_TRIM_QUANTILE = 0.98;

/**
 * Hard ceiling for the band spread sigma, in the kernel's perceptual 0..255
 * levels (the pixel-domain contract keeps RGB on that scale for u8 and f32
 * sources alike, so the value is storage-agnostic). A band whose residual
 * distribution is genuinely BIMODAL — the ring half over dark eyebrow hair,
 * half over bright skin — defeats every median-anchored trim: both modes
 * survive any median-centered cut, the survivors' plain std grows linearly
 * with the texture contrast, and the patch used to receive visibly coarse
 * speckle. Only this bound stops that. Rationale for 10: it is roughly twice
 * the strongest ordinary facial-skin pore grain (3x3 high-pass sigma of real
 * 8-bit perceptual skin stays around 3-6 levels, so real skin texture is
 * never clamped) and roughly 4-10x below an eyebrow/skin bimodal sigma
 * (40-100 levels), so the failure mode is compressed hard while genuinely
 * grainy areas keep breathing. Worst case the injected interior RMS lands
 * at SIGMA_MAX * TEXTURE_STRENGTH = 6 levels — visible fine grain, not the
 * coarse speckle a hard edge used to paint.
 */
const SIGMA_MAX = 10;

/**
 * Minimum band sample count below which no sigma is estimated (and the fill
 * stays a pure harmonic solve). Tiny bands (sub-pixel radii, clipped corner
 * wedges at the patch corners) carry too few pixels for a meaningful spread.
 */
const SIGMA_MIN_BAND_SAMPLES = 16;

/**
 * RMS normalization of the grain field: the integer hash is mapped to a
 * uniform value in [-1, 1), whose RMS is 1/sqrt(3); scaling by sqrt(3)
 * makes the field unit-RMS, so the injected high-pass RMS is exactly
 * sigma * TEXTURE_STRENGTH * radial weight — sigma keeps its statistical
 * meaning instead of an arbitrary tuning scale.
 */
const GRAIN_RMS = Math.sqrt(3);

/** Alpha stays fully opaque inside this fraction of r, then smoothsteps to 0 at r. */
const FEATHER_INNER = 0.6;

// ─── Types ─────────────────────────────────────────────────────────────────────

/** RGBA pixel buffer view (structurally identical to ImageData, DOM-free).
 * `data` accepts u8 stores (8-bit document bytes) and f32 stores (high-depth
 * producer encodes); every read in this module is a numeric load. */
export interface RgbaBuffer {
  data: Uint8ClampedArray | Uint8Array | Float32Array;
  width: number;
  height: number;
}

export interface HealStampParams {
  /** Composited source pixels the stamp samples from (may contain earlier stamps). */
  source: RgbaBuffer;
  /** Stamp center, in the SOURCE buffer's coordinate space. */
  cx: number;
  cy: number;
  /** Stamp radius in source-buffer pixels. */
  radius: number;
  /**
   * COVERAGE WEIGHTS (the brush-engine stroke coverage, when the session is
   * coverage-driven): `size * size` weights in 0..1 aligned with the patch
   * grid (patch pixel (x,y) ↔ the same source pixel the patch samples).
   * When present the solve region is `cov > 0` (the boundary is the covered
   * shape's own edge, not a circle), and the emitted blend alpha is `cov`
   * itself. When absent the kernel keeps its exact parametric-disk behavior
   * (the no-GPU degraded posture and the historical contract).
   */
  coverage?: {
    readonly data: Float32Array;
  };
}

export interface HealStampResult {
  /** Square straight-alpha RGBA patch covering the stamp bounding box, side = size.
   * RGB carries the input's perceptual 0..255 scale verbatim (no clamp/round);
   * alpha is normalized to 0..1. The session's exit decode owns the clamp and
   * the linear/gamut conversion. */
  data: Float32Array;
  /** Side length of the square patch in pixels (2 * ceil(radius)). */
  size: number;
}

// ─── Helpers ───────────────────────────────────────────────────────────────────

/** Smoothstep in [0,1] over edge0..edge1 (clamped). Same curve as CSS easing. */
function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * One in-place Gauss-Seidel relaxation sweep set over a Laplace grid.
 * `fixed[i]` pixels are Dirichlet boundary values and are never touched;
 * every other pixel is repeatedly replaced by the average of its 4
 * neighbors, which is the discrete form of grad-squared I = 0. Border grid
 * cells use clamped neighbors so the sweep stays branch-cheap; the disk's
 * fixed boundary ring always lies well inside the grid, so clamped corners
 * never influence the interior solution.
 */
function relaxLaplace(values: Float32Array, fixed: Uint8Array, side: number, iterations: number): void {
  for (let it = 0; it < iterations; it++) {
    for (let y = 0; y < side; y++) {
      const row = y * side;
      for (let x = 0; x < side; x++) {
        const i = row + x;
        if (fixed[i] !== 0) continue;
        const l = x > 0 ? i - 1 : i;
        const r = x < side - 1 ? i + 1 : i;
        const u = y > 0 ? i - side : i;
        const d = y < side - 1 ? i + side : i;
        const b = i * 3;
        values[b] = (values[l * 3] + values[r * 3] + values[u * 3] + values[d * 3]) * 0.25;
        values[b + 1] = (values[l * 3 + 1] + values[r * 3 + 1] + values[u * 3 + 1] + values[d * 3 + 1]) * 0.25;
        values[b + 2] = (values[l * 3 + 2] + values[r * 3 + 2] + values[u * 3 + 2] + values[d * 3 + 2]) * 0.25;
      }
    }
  }
}

/**
 * Deterministic 2D integer hash of one patch pixel, mixed with a
 * stamp-derived seed, mapped to a uniform value in [-1, 1). Integer
 * avalanche mixing (murmur3-style xor-shift/multiply finalizer) gives
 * adjacent pixels completely uncorrelated outputs: the grain is per-pixel
 * white noise with no lattice, no angular sectors, and no directional
 * structure of any kind. Pure integer math (imul + xor-shift) — fully
 * deterministic, no RNG, identical inputs produce identical patches.
 */
function grainNoise(px: number, py: number, seed: number): number {
  let h = (seed ^ Math.imul(px, 0x27d4eb2d) ^ Math.imul(py, 0x165667b1)) | 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return ((h >>> 0) / 4294967296) * 2 - 1;
}

/**
 * The grain seed a stamp derives from its own geometry — the quantized
 * chapter center and radius (the chapter identity a stroke session places
 * stamps with). Two purposes: determinism (the same stamp parameters always
 * produce the same grain, so undo replay and tests are stable) and
 * decorrelation (neighboring chapters in a drag sit a spacing step apart,
 * so their quantized identities — and thus their grain fields — differ,
 * avoiding a repeated identical grain tile printed along the stroke).
 */
function grainSeedForStamp(cx: number, cy: number, radius: number): number {
  let s =
    Math.imul(Math.round(cx * 4) | 0, 0x27d4eb2d) ^
    Math.imul(Math.round(cy * 4) | 0, 0x165667b1) ^
    Math.imul(Math.round(radius * 4) | 0, 0x2545f491);
  s ^= s >>> 15;
  s = Math.imul(s, 0x85ebca6b);
  s ^= s >>> 13;
  return s | 0;
}

/** Median of a numerically sorted (ascending) array of samples. */
function medianOfSorted(sorted: Float32Array): number {
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Linear-interpolated q-quantile (q in 0..1) of a numerically sorted
 * (ascending) array of samples. */
function quantileOfSorted(sorted: Float32Array, q: number): number {
  const pos = q * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/**
 * Robust standard deviation of the band's high-pass residual for one
 * channel — the sigma the interior grain is scaled by. Three guards stack:
 *
 * 1. MAD trim. Residual samples whose deviation from the median exceeds
 *    SIGMA_TRIM_MAD * MAD are excluded, so a high-contrast edge crossing
 *    the band (an eyelash: a handful of extreme samples) cannot inflate the
 *    grain, while a genuinely textured band (skin pores, fabric) keeps its
 *    measured spread.
 * 2. Quantile trim. Samples beyond the SIGMA_TRIM_QUANTILE quantile of all
 *    |deviation| values are excluded as well; inert on an ordinary
 *    near-normal band (its quantile sits beyond the MAD cut) but shaves the
 *    extreme tail when a near-half minority mode has inflated the MAD cut
 *    itself.
 * 3. Hard ceiling. A genuinely bimodal band — the ring half over dark
 *    eyebrow hair, half over bright skin — keeps BOTH modes under any
 *    median-anchored trim (each mode carries ~half the mass, so the median
 *    lands between them and every median-centered cut passes both), and the
 *    survivors' plain std grows linearly with the texture contrast. Only
 *    the SIGMA_MAX ceiling stops that from scaling the injected grain.
 *
 * A flat band (MAD = 0 — more than half the samples share one value)
 * returns 0: there is nothing to return, and this is exactly the state that
 * previously let rim-edge content mirror into the disk.
 */
function robustResidualSigma(samples: Float32Array, count: number): number {
  if (count < SIGMA_MIN_BAND_SAMPLES) return 0;
  const values = samples.slice(0, count);
  values.sort();
  const median = medianOfSorted(values);
  const absDev = new Float32Array(count);
  for (let i = 0; i < count; i++) absDev[i] = Math.abs(values[i] - median);
  absDev.sort();
  const mad = medianOfSorted(absDev);
  if (!(mad > 0)) return 0;
  const trim = Math.min(SIGMA_TRIM_MAD * mad, quantileOfSorted(absDev, SIGMA_TRIM_QUANTILE));
  let sum = 0;
  let sumSq = 0;
  let kept = 0;
  for (let i = 0; i < count; i++) {
    const v = values[i];
    if (Math.abs(v - median) <= trim) {
      sum += v;
      sumSq += v * v;
      kept++;
    }
  }
  if (kept < SIGMA_MIN_BAND_SAMPLES) return 0;
  const mean = sum / kept;
  const sigma = Math.sqrt(Math.max(0, sumSq / kept - mean * mean));
  return Math.min(sigma, SIGMA_MAX);
}

// ─── healStamp ─────────────────────────────────────────────────────────────────

/**
 * Synthesizes one heal stamp. See module doc for the algorithm contract.
 * Returns the square RGBA patch (straight alpha); the caller composites it
 * onto its working buffer with source-over so the feather ramp blends.
 */
export function healStamp(params: HealStampParams): HealStampResult {
  const { source, cx, cy, radius } = params;
  const half = Math.ceil(radius);
  const size = half * 2;
  const out = new Float32Array(size * size * 4);

  // Degenerate stamps (zero/negative radius, sub-pixel disk) produce a fully
  // transparent patch so the caller's composite stays untouched.
  if (!(radius > 0.5) || size <= 0) {
    return { data: out, size };
  }

  // COVERAGE ROUTE: the weights replace the radial disk as the solve shape.
  const cov = params.coverage?.data;
  const covAt = (i: number): number => (cov ? (cov[i] ?? 0) : 1);

  const sW = source.width;
  const sH = source.height;
  const c = size / 2; // patch-space center; patch pixel (x,y) maps to source (cx - half + x, cy - half + y)

  // ── 0. Ambient color: mean RGB over the opaque ring band r..1.5r ──
  // Used to seed the interior solve and as the fallback wherever the source
  // is transparent or out of bounds, guaranteeing the whole pipeline is
  // NaN-free even on mostly-transparent input.
  let meanR = 0, meanG = 0, meanB = 0;
  {
    let totalR = 0, totalG = 0, totalB = 0, count = 0;
    let allR = 0, allG = 0, allB = 0, allCount = 0;
    const bx0 = Math.max(0, Math.floor(cx - radius * 1.5));
    const bx1 = Math.min(sW - 1, Math.ceil(cx + radius * 1.5));
    const by0 = Math.max(0, Math.floor(cy - radius * 1.5));
    const by1 = Math.min(sH - 1, Math.ceil(cy + radius * 1.5));
    for (let y = by0; y <= by1; y++) {
      for (let x = bx0; x <= bx1; x++) {
        const d = Math.hypot(x - cx, y - cy);
        if (d < radius || d > radius * 1.5) continue;
        const i = (y * sW + x) * 4;
        allR += source.data[i];
        allG += source.data[i + 1];
        allB += source.data[i + 2];
        allCount++;
        if (source.data[i + 3] === 0) continue;
        totalR += source.data[i];
        totalG += source.data[i + 1];
        totalB += source.data[i + 2];
        count++;
      }
    }
    if (count > 0) {
      meanR = totalR / count;
      meanG = totalG / count;
      meanB = totalB / count;
    } else if (allCount > 0) {
      // Fully transparent band: fall back to every sampled band pixel
      // (black) rather than fabricating color, keeping the output sane.
      meanR = allR / allCount;
      meanG = allG / allCount;
      meanB = allB / allCount;
    }
  }

  // ── 1. Source sampling grid over the patch square ──
  // srcRGB holds the band/boundary colors the solve reads; for patch pixels
  // whose source sample is transparent or out of bounds the ambient mean is
  // substituted so the Dirichlet ring never carries holes.
  const n = size * size;
  const srcRGB = new Float32Array(n * 3);
  const dist = new Float32Array(n);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      dist[i] = Math.hypot(x + 0.5 - c, y + 0.5 - c);
      const sx = Math.min(sW - 1, Math.max(0, Math.round(cx - half + x)));
      const sy = Math.min(sH - 1, Math.max(0, Math.round(cy - half + y)));
      const si = (sy * sW + sx) * 4;
      const b = i * 3;
      if (source.data[si + 3] === 0) {
        srcRGB[b] = meanR;
        srcRGB[b + 1] = meanG;
        srcRGB[b + 2] = meanB;
      } else {
        srcRGB[b] = source.data[si];
        srcRGB[b + 1] = source.data[si + 1];
        srcRGB[b + 2] = source.data[si + 2];
      }
    }
  }

  // ── 2. Harmonic base solve (2-level pyramid Gauss-Seidel) ──
  // Fine grid: boundary pixels are Dirichlet (fixed) values read from the
  // source; covered pixels are the unknowns, seeded with the ambient mean.
  // The legacy radial boundary is `d >= r`; the coverage boundary is the
  // covered shape's own edge (`cov <= 0`). The interior's neighbors reach at
  // most one texel outside the region, so only a thin ring around the shape
  // influences the solution either way.
  const values = new Float32Array(n * 3);
  const fixed = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const b = i * 3;
    if (cov ? covAt(i) <= 0 : dist[i] >= radius) {
      fixed[i] = 1;
      values[b] = srcRGB[b];
      values[b + 1] = srcRGB[b + 1];
      values[b + 2] = srcRGB[b + 2];
    } else {
      values[b] = meanR;
      values[b + 1] = meanG;
      values[b + 2] = meanB;
    }
  }

  // Coarse level: each coarse cell copies the fine cell at its top-left
  // corner (value + fixed flag). The Dirichlet ring survives downsampling
  // because every ring pixel's 2x2 block shares its fixed status closely
  // enough; the coarse solve only needs a good smooth seed, not exactness.
  const cs = Math.ceil(size / 2);
  const cValues = new Float32Array(cs * cs * 3);
  const cFixed = new Uint8Array(cs * cs);
  for (let y = 0; y < cs; y++) {
    for (let x = 0; x < cs; x++) {
      const fi = Math.min(size - 1, y * 2) * size + Math.min(size - 1, x * 2);
      const ci = y * cs + x;
      cFixed[ci] = fixed[fi];
      cValues[ci * 3] = values[fi * 3];
      cValues[ci * 3 + 1] = values[fi * 3 + 1];
      cValues[ci * 3 + 2] = values[fi * 3 + 2];
    }
  }
  relaxLaplace(cValues, cFixed, cs, COARSE_GS_ITERATIONS);

  // Upsample the coarse solve into the fine interior (fixed pixels keep
  // their exact boundary values), then polish at full resolution.
  for (let i = 0; i < n; i++) {
    if (fixed[i] !== 0) continue;
    const x = i % size;
    const y = (i / size) | 0;
    const ci = (Math.min(cs - 1, y >> 1) * cs + Math.min(cs - 1, x >> 1)) * 3;
    const b = i * 3;
    values[b] = cValues[ci];
    values[b + 1] = cValues[ci + 1];
    values[b + 2] = cValues[ci + 2];
  }
  relaxLaplace(values, fixed, size, FINE_GS_ITERATIONS);

  // ── 3. Band texture statistics (the grain amplitude source) ──
  // High-pass residual of the source over the band: H = src - blur3, the
  // same 3x3 box blur the historical field used. The residual is not stored
  // or sampled anywhere — it is collected per channel and summarized into
  // one robust spread sigma per channel (see `robustResidualSigma`). The
  // legacy band is the radial annulus r..1.4r (only the patch square's
  // corner wedges carry it); the coverage band is the UNCOVERED zone within
  // the same outer radial bound (the shape's own surroundings supply the
  // grain level). No interior pixel ever reads a band pixel, so band
  // structure cannot be imaged into the disk — only its AMPLITUDE travels.
  const bandR = new Float32Array(n);
  const bandG = new Float32Array(n);
  const bandB = new Float32Array(n);
  let bandCount = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      const d = dist[i];
      const inBand = cov
        ? covAt(i) <= 0 && d <= radius * RESIDUAL_BAND_OUTER
        : d >= radius && d <= radius * RESIDUAL_BAND_OUTER;
      if (!inBand) continue;
      const b = i * 3;
      // 3x3 box blur of the sampled source colors, clamped at patch edges.
      let sumR = 0, sumG = 0, sumB = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = Math.min(size - 1, Math.max(0, y + dy));
        for (let dx = -1; dx <= 1; dx++) {
          const xx = Math.min(size - 1, Math.max(0, x + dx));
          const nb = (yy * size + xx) * 3;
          sumR += srcRGB[nb];
          sumG += srcRGB[nb + 1];
          sumB += srcRGB[nb + 2];
        }
      }
      bandR[bandCount] = srcRGB[b] - sumR / 9;
      bandG[bandCount] = srcRGB[b + 1] - sumG / 9;
      bandB[bandCount] = srcRGB[b + 2] - sumB / 9;
      bandCount++;
    }
  }
  const sigmaR = robustResidualSigma(bandR, bandCount);
  const sigmaG = robustResidualSigma(bandG, bandCount);
  const sigmaB = robustResidualSigma(bandB, bandCount);

  // ── 3b. Deterministic micro-grain return (Plan A) ──
  // Interior pixels receive per-pixel white noise — a hash of the patch
  // pixel mixed with this stamp's own geometry seed — scaled by the band's
  // robust per-channel sigma, the shared TEXTURE_STRENGTH, and a radial
  // falloff `w = 1 - (d/r)^2` that fades the grain to zero at the rim (the
  // same curve the historical transfer used, so the feathered rim blend is
  // untouched). The field is unit-RMS (GRAIN_RMS renormalizes the uniform
  // hash), so the injected high-pass RMS is sigma * TEXTURE_STRENGTH * w
  // per channel. One shared spatial field drives all three channels: skin
  // grain is largely achromatic, and a shared field lets the per-channel
  // sigmas carry the band's actual color balance instead of confetti RGB
  // speckle. Flat-band stamps (sigma 0 in every channel — including the
  // eyelash-on-flat-band case the robust trim produces) skip the pass
  // entirely and emit the pure harmonic solve.
  if (sigmaR !== 0 || sigmaG !== 0 || sigmaB !== 0) {
    const grainSeed = grainSeedForStamp(cx, cy, radius);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const i = y * size + x;
        const d = dist[i];
        if (cov ? covAt(i) <= 0 : d >= radius) continue;
        const g = grainNoise(x, y, grainSeed) * GRAIN_RMS;
        const w = 1 - (d / radius) * (d / radius);
        const amp = g * w * TEXTURE_STRENGTH;
        const b = i * 3;
        values[b] += sigmaR * amp;
        values[b + 1] += sigmaG * amp;
        values[b + 2] += sigmaB * amp;
      }
    }
  }

  // ── 4. Emit patch with the route's blend alpha ──
  // The coverage route blends with the coverage itself (cov IS the melt
  // weight); the legacy route keeps the unchanged outer-rim smoothstep
  // feather (1 inside 0.6r, exactly 0 at r). RGB keeps the input's
  // perceptual 0..255 scale verbatim — no clamp, no byte round; both are the
  // exit decode's job (clamp01 there preserves the value clamp, and dropping
  // the round removes the 8-bit precision floor).
  const inner = radius * FEATHER_INNER;
  for (let i = 0; i < n; i++) {
    const a = cov
      ? covAt(i)
      : (dist[i] >= radius ? 0 : 1 - smoothstep(inner, radius, dist[i]));
    const oi = i * 4;
    if (a <= 0) continue; // leave RGB at 0 where alpha is 0
    out[oi] = values[i * 3];
    out[oi + 1] = values[i * 3 + 1];
    out[oi + 2] = values[i * 3 + 2];
    out[oi + 3] = a;
  }

  return { data: out, size };
}
