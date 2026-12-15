/**
 * OpenGPEX - An Open-source, Web-based Graphics and Photo editor.
 * Copyright (C) 2026 The OpenGPEX Authors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, version 3 of the License.
 *
 * SPDX-License-Identifier: GPL-3.0-only
 */

/**
 * distanceField.ts — the ONE CPU Euclidean distance-field operator
 * (Felzenszwalb exact EDT, two-pass 1D squared-distance propagation).
 *
 * ── Contract ─────────────────────────────────────────────────────────────────
 *
 * Input is a binary mask (`1` = foreground, `0` = background) on a `w × h`
 * integer pixel grid. The `inside` flag selects the seed class:
 *
 *   - `inside === false`: seeds are the FOREGROUND pixels; the returned field
 *     is, for every pixel, the Euclidean distance (in PIXELS) to the nearest
 *     foreground pixel (0 on foreground pixels themselves).
 *   - `inside === true`: seeds are the BACKGROUND pixels; the field is the
 *     distance to the nearest background pixel (0 on background pixels).
 *
 * Units are pixels measured between INTEGER pixel indices (pixel centers on
 * an integer lattice — no 0.5 offsets); the implementation propagates squared
 * distances through the Felzenszwalb lower-envelope algorithm and takes a
 * single `sqrt` at the end, so results are exact Euclidean distances up to
 * f32 rounding. When the seed class is empty the whole field degenerates to
 * large finite values (the `INF` sentinel squared-propagated); callers must
 * guarantee both classes are non-empty before thresholding the field.
 *
 * ── Why `edt1d` writes to a SEPARATE output buffer ───────────────────────────
 *
 * The widely-copied in-place form of Felzenszwalb's `dt()` (query loop reads
 * the same `f` it writes) carries a read-after-overwrite hazard: when an
 * envelope site's segment does NOT contain its own vertex (possible whenever
 * a neighbour seed dominates the vertex — e.g. disc interior corners), the
 * query loop reads the already-final (smaller) distance at the site index
 * instead of the site's original squared value and returns an
 * underestimate. Measured against a brute-force nearest-seed oracle this
 * reached 1.5 px on a 33×29 disc, 1.8 px on a 41×37 donut and 13 px on a
 * 160×120 r=50 disc (the morphology worker runs full-canvas selections, so
 * the drift scaled with real usage). Keeping `src` pristine through the
 * query loop restores exactness (agrees with the oracle to ~1e-15); the
 * envelope arithmetic itself is unchanged.
 *
 * ── Dual-backend contract (G6) ───────────────────────────────────────────────
 *
 * The distance field has TWO backends under ONE contract:
 *
 *   - CPU (this file) — the authoritative implementation. Consumers:
 *     the ClipOptions morphological offset worker (expand/contract verdicts).
 *   - GPU — the dual-field 1+JFA seed map (`core/engine/gpu/shaders/edtJfa.ts`,
 *     dispatched by `EffectStrokePass.computeEdt` for the stroke-ring, shadow
 *     spread and inner-edge effect passes). Its `.rg`/`.ba` seed coordinates
 *     answer the same two queries: nearest-foreground and nearest-background
 *     pixel, distance derived at read time as `length(pixel - seed)` on the
 *     same integer lattice.
 *
 * The two backends are aligned by the cross-backend parity probe
 * `gpex-assets/tests/opengpex_v2/scripts/probe/distance-parity.mjs`, which
 * feeds identical synthetic masks to `computeEdt` and the shipped JFA
 * shaders on a real GPU and gates per-pixel distance deltas (render-class
 * delta/PSNR tolerance, not byte equality — JFA seed discretization is a
 * documented approximation source).
 *
 * @module core/geometry/operators/distanceField
 */

/**
 * Exact Euclidean distance transform over a binary mask (Felzenszwalb &
 * Huttenlocher, two-pass column-then-row 1D lower envelope).
 *
 * @param mask   `w * h` binary mask, row-major; `1` = foreground.
 * @param w      Mask width in pixels.
 * @param h      Mask height in pixels.
 * @param inside Seed-class selector: `true` seeds from BACKGROUND pixels
 *               (distance-to-outside, the erosion direction), `false` seeds
 *               from FOREGROUND pixels (distance-to-inside, the dilation
 *               direction).
 * @returns `w * h` row-major field of Euclidean distances in pixels.
 */
export function computeEdt(mask: Uint8Array, w: number, h: number, inside: boolean): Float32Array {
  const INF = 1e20;
  const size = w * h;
  const d = new Float32Array(size);
  for (let i = 0; i < size; i++) {
    d[i] = inside ? (mask[i] === 1 ? INF : 0) : (mask[i] === 0 ? INF : 0);
  }

  const maxDim = Math.max(w, h);
  const f = new Float32Array(maxDim);
  const g = new Float32Array(maxDim);
  const z = new Float32Array(maxDim + 1);
  const v = new Int32Array(maxDim);

  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) f[y] = d[y * w + x];
    edt1d(f, g, h, v, z);
    for (let y = 0; y < h; y++) d[y * w + x] = g[y];
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) f[x] = d[y * w + x];
    edt1d(f, g, w, v, z);
    for (let x = 0; x < w; x++) d[y * w + x] = g[x];
  }

  for (let i = 0; i < size; i++) d[i] = Math.sqrt(d[i]);
  return d;
}

/**
 * One-dimensional squared-distance lower-envelope pass (Felzenszwalb `dt`).
 * Reads `src` (the per-axis squared-distance samples, `INF` = no seed) and
 * writes the transformed samples to `dst` — deliberately NOT in place: the
 * query loop must keep reading each site's ORIGINAL squared value, which the
 * in-place form violates once earlier iterations have already finalized a
 * site index (see the module JSDoc for the measured drift).
 * `v` holds the parabola site indices, `z` the envelope break points; both
 * are caller-allocated scratch sized to at least the row/column length
 * (`z` needs one extra slot).
 */
function edt1d(src: Float32Array, dst: Float32Array, n: number, v: Int32Array, z: Float32Array): void {
  v[0] = 0; z[0] = -1e20; z[1] = 1e20;
  let k = 0;
  for (let q = 1; q < n; q++) {
    while (true) {
      const vk = v[k];
      const s = ((src[q] + q * q) - (src[vk] + vk * vk)) / (2 * q - 2 * vk);
      if (s > z[k]) { k++; v[k] = q; z[k] = s; z[k + 1] = 1e20; break; }
      k--;
    }
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    const vk = v[k];
    dst[q] = (q - vk) * (q - vk) + src[vk];
  }
}
