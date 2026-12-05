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
 * gaussian.ts — Separable Gaussian blur COMPUTE shader + kernel maths
 * (separable-Gaussian blur).
 *
 * TWO PASSES, ONE ENTRY POINT: the blur is separable, so a 2D Gaussian is two
 * 1D passes (horizontal then vertical) sharing this single `cs_gaussian` kernel;
 * `axis` selects which. Cost is O(2r) taps per pixel instead of O(r²).
 *
 * TILING + HALO (shared memory tile with halo): each workgroup produces
 * `GAUSS_WORKGROUP_SIZE` consecutive output pixels along the filtered axis and
 * cooperatively loads that tile PLUS its `radius`-wide halo on both sides into
 * `var<workgroup>` shared memory. Every tap then reads shared memory instead of
 * re-fetching global texels, so each input texel is fetched once per workgroup
 * rather than up to (2r+1) times.
 *
 * ⚠️ COLOUR SPACE — LINEAR LIGHT
 * -------------------------------------------------------------
 * Blur runs in LINEAR LIGHT + PREMULTIPLIED alpha, and
 * delivers it: `gauss_load` decodes sRGB→linear (unless the source is already
 * linear, see `GAUSS_FLAG_SRC_LINEAR`) and only THEN premultiplies, so the whole
 * convolution accumulates physically-meaningful radiance. This is what removes
 * the halo artefacts a gamma-domain blur produces around high-contrast edges.
 *
 * ⚠️ ORDER IS LOAD-BEARING: decode MUST precede the premultiply. `encode(c)·a` and
 * `encode⁻¹(encode(c))·a` are different values; premultiplying in the gamma domain
 * is the classic dark-edge bug (v1's `filter2d.ts` manual TRC dance).
 *
 * ⚠️ DOWNSTREAM DOMAIN CONTRACT: the output stays LINEAR. When the input came from
 * `AdjustPrePass` (an rgba16float bake that is already linear), `FilterPass` sets
 * `GAUSS_FLAG_SRC_LINEAR` so this kernel does not decode a second time; the
 * composite/blend pass that consumes the result likewise sets
 * `LAYER_FLAG_SOURCE_LINEAR`. Every hand-off is explicit — no implicit assumption
 * about who converted what.
 *
 * ⚠️ ALPHA — PREMULTIPLY ACROSS THE CONVOLUTION (no edge darkening)
 * ----------------------------------------------------------------
 * Resident asset textures hold STRAIGHT (un-premultiplied) alpha:
 * `CompositePass.drawLayer` never sets `LAYER_FLAG_PREMULTIPLIED_SOURCE`, and
 * `layer.wgsl` premultiplies on output. Convolving straight RGB would let the
 * (meaningless) RGB of fully-transparent texels bleed into visible pixels — the
 * classic dark halo. So the kernel premultiplies on LOAD, accumulates in
 * premultiplied space, and un-premultiplies on the FINAL store:
 *   pass H → `GAUSS_FLAG_PREMULTIPLY_ON_LOAD`     (intermediate stays premultiplied)
 *   pass V → `GAUSS_FLAG_UNPREMULTIPLY_ON_STORE`  (output is STRAIGHT again)
 * The output alpha convention therefore MATCHES the input, leaving the downstream
 * composite/blend passes unchanged.
 *
 * SIGMA SEMANTICS (v1 continuity): the blur stage's `sigma` parameter is the
 * Gaussian STANDARD DEVIATION σ in pixels — the same quantity v1 passed to
 * `boxBlurRGBAInPlace(…, radius)` (whose parameter is `sigma` internally) and the
 * same quantity CSS `filter: blur(Npx)` takes. Kernel half-width is `ceil(3σ)`
 * (≈99.7% of the Gaussian's mass).
 *
 * ⚠️ NOT v1-BOX-BLUR PARITY: v1 approximated the Gaussian with a 3-pass box blur
 * (Wells 1986). A true separable Gaussian is used, so v2 is deliberately a
 * quality UPGRADE and does NOT reproduce v1's box-approximation pixels. The golden
 * gate compares against an independent TRUE-Gaussian reference (≤1/255), not v1.
 *
 * @module core/gpu/shaders/gaussian
 */

import { COLORSPACE_WGSL } from './colorspace';

/** Output pixels produced per workgroup along the filtered axis. */
export const GAUSS_WORKGROUP_SIZE = 64;

/**
 * Largest kernel half-width supported. Blur σ sliders run up to 40 px and
 * half-width is `ceil(3σ)`, so 120 covers the whole UI range. Shared memory is
 * `(64 + 2·120) × vec4<f32>` = 4 864 B — far below the 16 KiB workgroup limit.
 */
export const GAUSS_MAX_RADIUS = 120;

/**
 * Kernel half-width cap kept for the EFFECT family (shadow / outer glow /
 * inner glow / inner shadow). Effect ROIs pad their windows with
 * `shadowBlurReachPx` = min(this cap, ceil(3σ)), and the glow/inner sliders
 * reach σ > 20, so raising this cap would silently widen those blurs AND
 * clip their halos against the stale ROI. The cap pins the historical value
 * (the global kernel cap before the blur σ-range extension raised
 * {@link GAUSS_MAX_RADIUS} to 120 for the blur filter path), keeping effect
 * weights, reach and ROI arithmetic bit-identical. Effect dispatches pass it
 * explicitly; every other consumer uses the larger {@link GAUSS_MAX_RADIUS}.
 */
export const GAUSS_EFFECT_MAX_RADIUS = 60;

/** Shared-memory tile length: the output tile plus a halo on both sides. */
export const GAUSS_TILE_LEN = GAUSS_WORKGROUP_SIZE + 2 * GAUSS_MAX_RADIUS;

/** `flags` bit: premultiply RGB by alpha when loading (first pass). */
export const GAUSS_FLAG_PREMULTIPLY_ON_LOAD = 1 << 0;
/** `flags` bit: un-premultiply RGB on store (final pass). */
export const GAUSS_FLAG_UNPREMULTIPLY_ON_STORE = 1 << 1;
/**
 * `flags` bit: the SOURCE texture already holds linear light, so `gauss_load` must
 * SKIP the sRGB→linear decode.
 *
 * Set for (a) the second (vertical) pass, whose input is this kernel's own linear
 * output, and (b) a first pass fed by `AdjustPrePass`'s rgba16float bake or by a
 * genuinely linear source asset. Clear for a first pass reading an sRGB-encoded
 * `rgba8unorm` asset — the common case.
 */
export const GAUSS_FLAG_SRC_LINEAR = 1 << 2;
/**
 * `flags` bit: sample the source with TRANSPARENT-ZERO out-of-bounds semantics
 * instead of clamp-to-edge. Required by the edge-feather windowed route, whose
 * window legitimately extends BEYOND the source texture (the feathered alpha
 * ramp must land on real output texels outside the baked fragment's tight
 * bbox — see `resolveFeatherWindow`'s `beyondSource`). Clamping there would
 * repeat the edge texel outward and inflate the feathered alpha; transparency
 * is what actually lives beyond the source. When the flag is clear the load
 * keeps its historical clamp-to-edge addressing (bit-identical windows).
 */
export const GAUSS_FLAG_SRC_ZERO_OOB = 1 << 3;


/** `axis` value: filter along X (horizontal pass). */
export const GAUSS_AXIS_HORIZONTAL = 0;
/** `axis` value: filter along Y (vertical pass). */
export const GAUSS_AXIS_VERTICAL = 1;

/** vec4-packed weight slots (31 × vec4 = 124 f32 ≥ GAUSS_MAX_RADIUS + 1). */
export const GAUSS_WEIGHT_VEC4_COUNT = 31;

/**
 * `GaussianUniforms` size in bytes: `array<vec4<f32>, 31>` weights (496) +
 * `dims` vec2<u32> (8) + `radius` u32 (4) + `axis` u32 (4) + `flags` u32 (4) +
 * pad 4 + `src_dims` vec2<u32> (8) + `src_origin` vec2<u32> (8) + 8 B tail
 * padding to a 16-B multiple = 544.
 */
export const GAUSS_UNIFORM_BUFFER_SIZE = GAUSS_WEIGHT_VEC4_COUNT * 16 + 48;

/** Number of 4-byte slots in `GaussianUniforms`. */
export const GAUSS_UNIFORM_FLOATS = GAUSS_UNIFORM_BUFFER_SIZE / 4;

/**
 * Float-slot offsets of the `GaussianUniforms` TAIL fields (everything after the
 * vec4-packed half-kernel weights, which occupy slots `[0 .. GAUSS_WEIGHT_VEC4_COUNT*4)`).
 *
 * The WGSL struct lays the tail out as `dims vec2<u32>` (8 B) → `radius u32` →
 * `axis u32` → `flags u32` → 4 B pad → `src_dims vec2<u32>` (8 B) →
 * `src_origin vec2<u32>` (8 B), i.e. in 4-byte float slots: dims at TAIL/TAIL+1,
 * radius at TAIL+2, axis at TAIL+3, flags at TAIL+4, srcDims at TAIL+6,
 * srcOrigin at TAIL+8 (the pad slot TAIL+5 is skipped; vec2 members are 8-B
 * aligned). Producers (`packGaussianUniform`) and consumers (tests reading the
 * packed buffer) must both go through this table instead of hardcoded indices,
 * so a future `GAUSS_WEIGHT_VEC4_COUNT` change moves the tail automatically.
 */
const TAIL = GAUSS_WEIGHT_VEC4_COUNT * 4;
export const GAUSS_UNIFORM_SLOTS = {
  dims: TAIL,
  radius: TAIL + 2,
  axis: TAIL + 3,
  flags: TAIL + 4,
  srcDims: TAIL + 6,
  srcOrigin: TAIL + 8,
} as const;

/**
 * Kernel half-width for a given σ: `ceil(3σ)` clamped to `maxRadius`
 * (default {@link GAUSS_MAX_RADIUS}; the effect family passes
 * {@link GAUSS_EFFECT_MAX_RADIUS} — see that constant).
 * σ ≤ 0 yields 0 (identity — no taps beyond the centre).
 */
export function gaussianKernelRadius(sigma: number, maxRadius: number = GAUSS_MAX_RADIUS): number {
  if (!Number.isFinite(sigma) || sigma <= 0) return 0;
  return Math.min(maxRadius, Math.ceil(3 * sigma));
}

/**
 * Normalised HALF-kernel for a given σ: `out[0]` is the centre weight and `out[i]`
 * the weight of BOTH taps at ±i, so the full kernel sums to 1
 * (`out[0] + 2·Σ_{i≥1} out[i] === 1`). Length = `gaussianKernelRadius(sigma, maxRadius) + 1`.
 *
 * The discrete Gaussian is sampled at integer offsets then normalised by the
 * ACTUAL (truncated) sum rather than the analytic `1/(σ√2π)`. That is what keeps
 * the kernel energy-preserving despite truncation at 3σ — a flat region keeps its
 * exact value instead of darkening or brightening.
 */
export function gaussianWeights(sigma: number, maxRadius: number = GAUSS_MAX_RADIUS): Float32Array {
  const r = gaussianKernelRadius(sigma, maxRadius);
  const out = new Float32Array(r + 1);
  if (r === 0) {
    out[0] = 1;
    return out;
  }
  const twoSigmaSq = 2 * sigma * sigma;
  let sum = 0;
  for (let i = 0; i <= r; i++) {
    const w = Math.exp(-(i * i) / twoSigmaSq);
    out[i] = w;
    // Centre tap counted once, every offset tap twice (±i).
    sum += i === 0 ? w : 2 * w;
  }
  for (let i = 0; i <= r; i++) out[i] /= sum;
  return out;
}

/**
 * Pack `GaussianUniforms` for one pass. Weights are written as
 * {@link GAUSS_WEIGHT_VEC4_COUNT} `vec4<f32>` elements (WGSL uniform arrays
 * stride 16 B per element), so half-kernel entry `i` lands at float slot `i` —
 * i.e. `weights[i/4][i%4]`, exactly how the shader indexes it.
 */
export function packGaussianUniform(
  sigma: number,
  width: number,
  height: number,
  axis: number,
  flags: number,
  /**
   * WINDOWED-CONVOLUTION coordinates (crop-window filtering). `dims` above
   * describes the OUTPUT window; the SOURCE texture may be larger (the full
   * asset / AdjustPre bake) with the window living at `origin` inside it.
   * Defaults (source == window at (0,0)) reproduce the un-windowed behaviour
   * bit-for-bit. All values in source texels.
   */
  src?: { readonly width: number; readonly height: number; readonly originX: number; readonly originY: number },
  /** Kernel half-width cap (default {@link GAUSS_MAX_RADIUS}; effects pass {@link GAUSS_EFFECT_MAX_RADIUS}). */
  maxRadius: number = GAUSS_MAX_RADIUS,
): Float32Array {
  const out = new Float32Array(GAUSS_UNIFORM_FLOATS);
  const uints = new Uint32Array(out.buffer);
  const weights = gaussianWeights(sigma, maxRadius);
  const radius = weights.length - 1;

  // Weights (GAUSS_WEIGHT_VEC4_COUNT × vec4<f32>), zero-filled beyond the
  // half-kernel. Half-kernel entry i lands at float slot i.
  out.set(weights.subarray(0, Math.min(weights.length, GAUSS_WEIGHT_VEC4_COUNT * 4)), 0);

  const S = GAUSS_UNIFORM_SLOTS;
  // dims (vec2), radius, axis, flags.
  uints[S.dims] = Math.max(1, width) >>> 0;
  uints[S.dims + 1] = Math.max(1, height) >>> 0;
  uints[S.radius] = radius >>> 0;
  uints[S.axis] = axis >>> 0;
  uints[S.flags] = flags >>> 0;
  // src_dims, src_origin (vec2<u32> members are 8-B aligned in the WGSL struct,
  // so they land on even float slots after a 4-B pad post-flags).
  // The origin is packed BIT-exactly (`>>> 0` two's-complement): the
  // alphaFeather window may start at a NEGATIVE source coordinate (beyondSource
  // windows), and the WGSL side converts back with `i32(u32)` which reinterprets
  // the same bits.
  uints[S.srcDims] = Math.max(1, src?.width ?? width) >>> 0;
  uints[S.srcDims + 1] = Math.max(1, src?.height ?? height) >>> 0;
  uints[S.srcOrigin] = (src?.originX ?? 0) >>> 0;
  uints[S.srcOrigin + 1] = (src?.originY ?? 0) >>> 0;
  return out;
}

/**
 * WGSL for the separable Gaussian compute pass, parameterised by the STORAGE
 * texture format (WGSL bakes the format into `texture_storage_2d<F, write>`, so a
 * `rgba16float` and a `rgba32float` working format need distinct modules).
 *
 * Bindings (group 0):
 *   0 — `GaussianUniforms` (weights + dims + radius + axis + flags)
 *   1 — `src_tex` : `texture_2d<f32>`                     (read, textureLoad)
 *   2 — `dst_tex` : `texture_storage_2d<format, write>`   (write, textureStore)
 *
 * DISPATCH CONTRACT: `x` = tiles along the FILTERED axis
 * (`ceil(axisLen / GAUSS_WORKGROUP_SIZE)`), `y` = number of lines (the other
 * axis), `z` = 1. So one workgroup owns one `GAUSS_WORKGROUP_SIZE`-long run of a
 * single row (axis=0) or column (axis=1).
 */
export function buildGaussianWgsl(format: 'rgba16float' | 'rgba32float'): string {
  return COLORSPACE_WGSL + /* wgsl */ `
struct GaussianUniforms {
  // Half-kernel, vec4-packed: entry i is weights[i/4][i%4]. weights[0] is the
  // centre tap; entry i applies to BOTH taps at ±i (see gaussianWeights()).
  weights : array<vec4<f32>, ${GAUSS_WEIGHT_VEC4_COUNT}>,
  dims    : vec2<u32>,   // output window size in texels (== src size when un-windowed)
  radius  : u32,         // kernel half-width, 0 = identity
  axis    : u32,         // 0 = horizontal, 1 = vertical
  flags   : u32,         // bit0 premultiply-on-load, bit1 unpremultiply-on-store, bit2 src-is-linear
  // WINDOWED CONVOLUTION: the source may be the FULL asset with the
  // output window at src_origin inside it. Halo taps read real neighbour
  // texels beyond the window (clamped at the SOURCE bounds — the same
  // clamp-to-edge behaviour the un-windowed pass had at the asset edge), so
  // every output texel inside the window is bit-identical to a full-asset
  // convolution of the same texels.
  src_dims   : vec2<u32>,
  src_origin : vec2<u32>,
};

@group(0) @binding(0) var<uniform> gauss : GaussianUniforms;
@group(0) @binding(1) var src_tex : texture_2d<f32>;
@group(0) @binding(2) var dst_tex : texture_storage_2d<${format}, write>;

// Shared tile: GAUSS_WORKGROUP_SIZE outputs + GAUSS_MAX_RADIUS halo either side.
// Sized for the MAX radius so the array length stays a compile-time constant; the
// live prefix is (workgroup_size + 2·radius).
var<workgroup> tile : array<vec4<f32>, ${GAUSS_TILE_LEN}>;

fn gauss_weight(i : u32) -> f32 {
  return gauss.weights[i / 4u][i % 4u];
}

// Fetch one source texel with clamp-to-edge addressing (matches the v1 blur's
// edge behaviour), DECODING to linear light and then premultiplying so the
// convolution runs in linear premultiplied space and transparent texels
// cannot bleed dark RGB.
//
// coord is WINDOW-local; the source offset maps it into the source texture,
// where it clamps against the FULL source dims (not the window) so halo taps
// at the window edge still read the real neighbouring texels.
//
// ⚠️ ORDER: decode BEFORE premultiply. Premultiplying gamma-encoded values is
// mathematically wrong and is the classic edge-darkening bug. Alpha itself is a
// coverage ratio and is never transfer-encoded.
fn gauss_load(coord : vec2<i32>) -> vec4<f32> {
  let max_x = i32(gauss.src_dims.x) - 1;
  let max_y = i32(gauss.src_dims.y) - 1;
  let sc = coord + vec2<i32>(gauss.src_origin);
  // TRANSPARENT-ZERO addressing (bit 3): beyondSource windows read past the
  // source bounds, where the truthful content is transparency — not the
  // repeated edge texel clamp-to-edge would smear outward.
  if ((gauss.flags & ${GAUSS_FLAG_SRC_ZERO_OOB}u) != 0u) {
    if (sc.x < 0 || sc.y < 0 || sc.x >= i32(gauss.src_dims.x) || sc.y >= i32(gauss.src_dims.y)) {
      return vec4<f32>(0.0);
    }
  }
  let c = vec2<i32>(clamp(sc.x, 0, max_x), clamp(sc.y, 0, max_y));
  var s = textureLoad(src_tex, c, 0);
  if ((gauss.flags & ${GAUSS_FLAG_SRC_LINEAR}u) == 0u) {
    s = vec4<f32>(srgb_to_linear(s.rgb), s.a);
  }
  if ((gauss.flags & ${GAUSS_FLAG_PREMULTIPLY_ON_LOAD}u) != 0u) {
    s = vec4<f32>(s.rgb * s.a, s.a);
  }
  return s;
}

@compute @workgroup_size(${GAUSS_WORKGROUP_SIZE}, 1, 1)
fn cs_gaussian(
  @builtin(workgroup_id) wg : vec3<u32>,
  @builtin(local_invocation_id) lid : vec3<u32>,
) {
  // Clamp defensively: keeps every tile index provably in range even if a caller
  // ever packs a radius above GAUSS_MAX_RADIUS.
  let r = min(gauss.radius, ${GAUSS_MAX_RADIUS}u);
  let tile_len = ${GAUSS_WORKGROUP_SIZE}u + 2u * r;
  let tile_start = i32(wg.x * ${GAUSS_WORKGROUP_SIZE}u) - i32(r);
  let line = i32(wg.y);

  // ① Cooperative load of tile + halo. Every invocation strides by the workgroup
  // size, so the (tile_len) texels are fetched exactly once per workgroup.
  for (var t = lid.x; t < tile_len; t = t + ${GAUSS_WORKGROUP_SIZE}u) {
    let pos = tile_start + i32(t);
    var coord = vec2<i32>(pos, line);
    if (gauss.axis != 0u) {
      coord = vec2<i32>(line, pos);
    }
    tile[t] = gauss_load(coord);
  }

  // Barrier is reached by EVERY invocation (the bounds check below happens after)
  // — required for uniform control flow.
  workgroupBarrier();

  let out_pos = i32(wg.x * ${GAUSS_WORKGROUP_SIZE}u + lid.x);
  var out_coord = vec2<i32>(out_pos, line);
  var axis_len = i32(gauss.dims.x);
  if (gauss.axis != 0u) {
    out_coord = vec2<i32>(line, out_pos);
    axis_len = i32(gauss.dims.y);
  }
  if (out_pos >= axis_len) {
    return;
  }

  // ② Convolve from shared memory. centre index is provably within [r, 63+r] and
  // centre ± i within [0, tile_len-1] because i <= r.
  let centre = lid.x + r;
  var acc = tile[centre] * gauss_weight(0u);
  for (var i = 1u; i <= r; i = i + 1u) {
    acc = acc + (tile[centre - i] + tile[centre + i]) * gauss_weight(i);
  }

  // ③ Restore STRAIGHT alpha on the final pass so the output convention matches
  // the input (resident textures are un-premultiplied — see the module header).
  if ((gauss.flags & ${GAUSS_FLAG_UNPREMULTIPLY_ON_STORE}u) != 0u) {
    if (acc.a > 0.0001) {
      acc = vec4<f32>(acc.rgb / acc.a, acc.a);
    } else {
      acc = vec4<f32>(0.0, 0.0, 0.0, acc.a);
    }
  }

  textureStore(dst_tex, out_coord, acc);
}
`;
}

/**
 * Default-format module source (the `rgba16float` working format, which is
 * unconditionally available). Exported as a stable string so the pure-Node
 * structural guards (`wgsl-entrypoint`, `bindgroup-visibility`) can parse it.
 */
export const GAUSSIAN_WGSL = buildGaussianWgsl('rgba16float');

// ────────────────────────────────────────────────────────────
// cs_feather_combine — pointwise alphaFeather combine pass
// ────────────────────────────────────────────────────────────

/** Workgroup edge for the 2D-tiled combine dispatch (`ceil(dim/8)` per axis). */
export const FEATHER_COMBINE_WORKGROUP = 8;

/**
 * WGSL for the alphaFeather COMBINE pass — the third and final dispatch of an
 * `{ kind: 'alphaFeather', radius }` filter.
 *
 * WHY A COMBINE EXISTS (and why plain `gaussianBlur` is not enough):
 * the blur's premultiplied pipeline already produces the normalized-convolution
 * result — `a' = blurHV(a)`, `bleed = blurHV(c·a) / blurHV(a)` (see the
 * un-premultiply on store) — but its colour is the CONVOLVED colour, so textured
 * interior detail is blurred across the whole opaque region (`c' = blur(c)` where
 * the window is fully opaque). Edge feathering must NOT do that.
 *
 * The combine restores the interior by blending the bleed back toward the
 * ORIGINAL texel using the original straight alpha as the mix factor:
 *
 *   c'(x) = mix(bleed.rgb, orig.rgb, orig.a)      // a=1 → orig EXACT (interior
 *            // bit-preserved; a=0 → bleed (garbage-RGB texels get the extended
 *            // colour, no halo); 0<a<1 → smooth blend across existing soft edges)
 *   a'(x) = bleed.a  (= blurHV(a) — the feathered alpha)
 *
 * The blur's own store guard (`acc.a > 0.0001`, else rgb=0) guarantees
 * `bleed.rgb` is already zeroed wherever the divisor would be denormal, so this
 * pass needs NO division and cannot produce NaN.
 *
 * Bindings (group 0) — same uniform struct as `cs_gaussian` (only `dims` and
 * `flags` are read; the kernel weights are ignored):
 *   0 — `GaussianUniforms` (dims + flags; `flags` reuses `GAUSS_FLAG_SRC_LINEAR`
 *       to say the ORIG binding is already linear and must not be decoded)
 *   1 — `bleed_tex` : `texture_2d<f32>`  (blur output — straight LINEAR)
 *   2 — `orig_tex`  : `texture_2d<f32>`  (the filter INPUT — straight, possibly
 *                                          sRGB-encoded)
 *   3 — `dst_tex`   : `texture_storage_2d<format, write>`
 *
 * DISPATCH CONTRACT: a plain 2D grid, `ceil(w/8) × ceil(h/8)` workgroups; every
 * invocation guards against `dims`.
 */
export function buildFeatherCombineWgsl(format: 'rgba16float' | 'rgba32float'): string {
  return COLORSPACE_WGSL + /* wgsl */ `
struct GaussianUniforms {
  weights : array<vec4<f32>, ${GAUSS_WEIGHT_VEC4_COUNT}>,  // unused here — layout parity
  dims    : vec2<u32>,   // output window size
  radius  : u32,                                           // unused here — layout parity
  axis    : u32,                                           // unused here — layout parity
  flags   : u32,                                           // bit2: orig is already linear
  // Layout parity with cs_gaussian's windowed uniforms: orig may be the FULL
  // asset while bleed/dst are the window, so orig is sampled at
  // xy + src_origin.
  src_dims   : vec2<u32>,                                 // unused here — layout parity
  src_origin : vec2<u32>,
};

@group(0) @binding(0) var<uniform> gauss : GaussianUniforms;
@group(0) @binding(1) var bleed_tex : texture_2d<f32>;
@group(0) @binding(2) var orig_tex : texture_2d<f32>;
@group(0) @binding(3) var dst_tex : texture_storage_2d<${format}, write>;

@compute @workgroup_size(${FEATHER_COMBINE_WORKGROUP}, ${FEATHER_COMBINE_WORKGROUP}, 1)
fn cs_feather_combine(@builtin(global_invocation_id) gid : vec3<u32>) {
  if (gid.x >= gauss.dims.x || gid.y >= gauss.dims.y) {
    return;
  }
  let xy = vec2<i32>(gid.xy);
  let bleed = textureLoad(bleed_tex, xy, 0);
  // ORIG may be the FULL source with a beyondSource window inside it: the
  // shifted coordinate can fall outside the source bounds (negative or past the
  // far edge). WGSL defines out-of-bounds textureLoad as transparent zero, so
  // the mix takes the bleed there (original alpha zero) — exactly the desired
  // "no original content beyond the source" semantics.
  let orig = textureLoad(orig_tex, xy + vec2<i32>(gauss.src_origin), 0);
  var o = orig.rgb;
  if ((gauss.flags & ${GAUSS_FLAG_SRC_LINEAR}u) == 0u) {
    o = srgb_to_linear(o);
  }
  // Interior (a=1) keeps the original colour exactly; formerly-transparent
  // texels (a=0) take the normalized-convolution bleed; soft texels blend.
  let c = mix(bleed.rgb, o, orig.a);
  textureStore(dst_tex, xy, vec4<f32>(c, bleed.a));
}
`;
}

/**
 * Default-format combine module source (stable string for the pure-Node
 * structural guards, mirroring {@link GAUSSIAN_WGSL}).
 */
export const FEATHER_COMBINE_WGSL = buildFeatherCombineWgsl('rgba16float');
