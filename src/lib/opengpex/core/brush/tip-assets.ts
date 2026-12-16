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
 * tip-assets.ts — builtin grayscale tip-bitmap assets for the dab (texture
 * stamp) engine, plus the CPU-side decoded-bitmap cache the Eraser/Retouch
 * stamp paths consume.
 *
 * Built-in tips are generated PROCEDURALLY and deterministically (hash noise
 * under a radial falloff — no base64 blob to ship, byte-stable across loads),
 * and registered into the ordinary content-addressed asset registry on first
 * use under the `brush.tip.<name>` id convention, so the rest of the pipeline
 * (layers, caches, GC) treats a tip exactly like any other asset.
 *
 * Pixel convention: RGBA8 with rgb pinned to WHITE and the tip density in the
 * ALPHA channel. Consumers tint with the stroke colour themselves (the GPU
 * shader multiplies its uniform colour; the CPU bake fills through the mask),
 * which keeps one bitmap serving every colour.
 *
 * @module core/brush/tip-assets
 */

/** A decoded tip bitmap: white rgb, density in alpha. */
export interface TipPixels {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8ClampedArray;
}

/** The storage-facing registration input a host asset service accepts. */
export interface TipAssetRegisterInput {
  displayBlob: Blob;
  width: number;
  height: number;
  /** Fixed registry id — the `brush.tip.<name>` convention. */
  precomputedHash: string;
}

/** Minimal facade over the editor's AssetService that registration needs. */
export interface TipAssetRegistrar {
  register(input: TipAssetRegisterInput): Promise<unknown>;
}

export interface TipAssetEncodeDeps {
  /** Encode RGBA pixels into a PNG blob (host provides OffscreenCanvas/Canvas). */
  encodePng(pixels: TipPixels): Promise<Blob>;
}

/** Fixed registry id of a builtin tip. */
export function builtinTipAssetId(name: string): string {
  return `brush.tip.${name}`;
}

/** Builtin tip names (order = gallery order once Batch 3b lists them). */
export const BUILTIN_TIP_NAMES = ['charcoal', 'spatter', 'chalk', 'sketch_pencil', 'grunge', 'sponge', 'bristle', 'gouache', 'watercolor', 'ink_bleed'] as const;
export type BuiltinTipName = (typeof BUILTIN_TIP_NAMES)[number];

/** Builtin tips are square; 64 px is plenty for a grain texture and decodes instantly. */
export const TIP_TEXTURE_SIZE = 64;

/**
 * Deterministic u32 hash (same family as the dab sampler's jitter stream).
 * Plain u32 arithmetic — identical output on every platform and every load.
 */
function tipHash(a: number, b: number): number {
  let h = (a ^ 0x85ebca6b) >>> 0;
  h = (Math.imul(h ^ b, 0xc2b2ae35) ^ (h >>> 13)) >>> 0;
  h = (Math.imul(h, 0x27d4eb2f) ^ (h >>> 16)) >>> 0;
  return h >>> 0;
}

function tipUnit(a: number, b: number): number {
  return tipHash(a, b) / 4294967296;
}

/**
 * Generate the builtin CHARCOAL tip: a soft radial dome under multi-octave
 * grain. The dome keeps the stamp's centre dense (so dense spacing reads as a
 * continuous charcoal ribbon) while the grain breaks up the interior with the
 * paper-catching speckle charcoal is picked for. Fully deterministic: same
 * call, same bytes, forever.
 */
export function generateCharcoalTipPixels(): TipPixels {
  const size = TIP_TEXTURE_SIZE;
  const rgba = new Uint8ClampedArray(size * size * 4);
  const center = (size - 1) / 2;
  const radius = size / 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (x - center) / radius;
      const dy = (y - center) / radius;
      const r = Math.hypot(dx, dy);
      // Radial dome falloff: fully dense at the centre, eased to 0 at the rim
      // (keeps a soft AA'd stamp edge, not a hard cookie cutter).
      const falloff = r >= 1 ? 0 : Math.pow(1 - r * r, 0.6);
      // Two-octave value noise: coarse clumps + fine speckle, both seeded.
      const coarse = bilinearNoise(x, y, 4, 11);
      const fine = tipUnit(x, y * 7919 + 13);
      const rawGrain = coarse * 0.65 + fine * 0.35;
      // Boost grain contrast and lower the floor so paper valleys stay sparse
      // even under overlapping stamps.
      const grain = Math.pow(rawGrain, 1.8);
      const density = Math.max(0, Math.min(1, falloff * (0.08 + 0.92 * grain)));
      const base = (y * size + x) * 4;
      rgba[base + 0] = 255;
      rgba[base + 1] = 255;
      rgba[base + 2] = 255;
      rgba[base + 3] = Math.round(density * 255);
    }
  }
  return { width: size, height: size, rgba };
}

/**
 * Force a fully transparent border ring on a generated tip: procedural
 * density math (domes, blotches, streaks) is not trusted to stay inside the
 * tile on its own — a texel clipped by the tile edge reads as a straight
 * D-shaped cut once per-stamp colour differences expose the boundary. One
 * pixel of guaranteed clear border on every generated builtin tip.
 */
function applyTransparentBorder(rgba: Uint8ClampedArray, size: number): void {
  for (let i = 0; i < size; i++) {
    rgba[(0 * size + i) * 4 + 3] = 0;
    rgba[((size - 1) * size + i) * 4 + 3] = 0;
    rgba[(i * size + 0) * 4 + 3] = 0;
    rgba[(i * size + (size - 1)) * 4 + 3] = 0;
  }
}

/**
 * Bilinear value noise on a coarse lattice: lattice nodes carry hash-random
 * values, samples interpolate — the cheap clumpy grain charcoal needs without
 * shipping a texture file.
 */
function bilinearNoise(x: number, y: number, cell: number, seed: number): number {
  const gx = x / cell;
  const gy = y / cell;
  const x0 = Math.floor(gx);
  const y0 = Math.floor(gy);
  const fx = gx - x0;
  const fy = gy - y0;
  const n00 = tipUnit(x0, y0 * 613 + seed);
  const n10 = tipUnit(x0 + 1, y0 * 613 + seed);
  const n01 = tipUnit(x0, (y0 + 1) * 613 + seed);
  const n11 = tipUnit(x0 + 1, (y0 + 1) * 613 + seed);
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  return n00 + (n10 - n00) * sx + (n01 + (n11 - n01) * sx - n00 - (n10 - n00) * sx) * sy;
}

/**
 * Fractal Brownian Motion: sum N octaves of bilinear value noise at
 * doubling frequencies and halving amplitudes (Perlin 1985). Large octaves
 * carry the large-scale structure, small octaves add detail — the
 * multi-scale self-similarity that natural porous materials exhibit.
 */
function fbm(x: number, y: number, baseCell: number, octaves: number, seed: number): number {
  let value = 0;
  let amplitude = 1;
  let total = 0;
  let cell = baseCell;
  for (let o = 0; o < octaves; o++) {
    value += bilinearNoise(x, y, cell, seed + o * 131) * amplitude;
    total += amplitude;
    amplitude *= 0.5;
    cell *= 2;
  }
  return value / total;
}

/**
 * Generate the builtin CHALK tip: a high-coverage chalk stick. Opposite
 * policy from charcoal (which keeps paper valleys sparse): the floor stays
 * high so strokes read as solid laid chalk, the grain is coarse chalk
 * clumps, and the rim is eaten by angular noise for the rough, chalky,
 * never-smooth edge.
 */
export function generateChalkTipPixels(): TipPixels {
  const size = TIP_TEXTURE_SIZE;
  const rgba = new Uint8ClampedArray(size * size * 4);
  const center = (size - 1) / 2;
  const radius = size / 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (x - center) / radius;
      const dy = (y - center) / radius;
      const r = Math.hypot(dx, dy);
      // Rough rim: the local edge radius wobbles with coarse angular noise,
      // so the stamp boundary is chalky-irregular instead of a clean circle.
      const angle = Math.atan2(dy, dx);
      const rimWobble = bilinearNoise(Math.cos(angle) * 24 + 64, Math.sin(angle) * 24 + 64, 4, 91);
      const rEdge = 1 - 0.14 * rimWobble;
      const falloff = r >= rEdge ? 0 : Math.pow(1 - (r / rEdge) * (r / rEdge), 0.5);
      // Chalk clumps: coarse lattice noise, mild contrast — high coverage is
      // the point, so the floor stays well above charcoal's sparse valleys.
      const clump = bilinearNoise(x, y, 5, 77);
      const fine = tipUnit(x, y * 7919 + 29);
      const grain = clump * 0.75 + fine * 0.25;
      const density = Math.max(0, Math.min(1, falloff * (0.45 + 0.55 * grain)));
      const base = (y * size + x) * 4;
      rgba[base + 0] = 255;
      rgba[base + 1] = 255;
      rgba[base + 2] = 255;
      rgba[base + 3] = Math.round(density * 255);
    }
  }
  applyTransparentBorder(rgba, size);
  return { width: size, height: size, rgba };
}

/**
 * Generate the builtin SKETCHING PENCIL tip: a narrow graphite streak with
 * dense fine grain and sparse stray flecks. Stamped at tight spacing the
 * streaks chain into a continuous hatching line; the flecks are the graphite
 * dust that lands outside the stroke core.
 */
export function generateSketchingPencilTipPixels(): TipPixels {
  const size = TIP_TEXTURE_SIZE;
  const rgba = new Uint8ClampedArray(size * size * 4);
  const center = (size - 1) / 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // Narrow horizontal streak band (stamps rotate by angle jitter, so the
      // band's absolute orientation is a generator detail, not a contract).
      const ny = (y - center) / size;
      const band = Math.exp(-(ny * ny) / (2 * 0.09 * 0.09));
      // Graphite grain: horizontally stretched fine noise (dragged streaks).
      const gx = Math.floor(x / 1);
      const grain = bilinearNoise(gx * 2, y, 2, 137) * 0.6 + tipUnit(x * 3, y * 7919 + 5) * 0.4;
      let density = band * Math.pow(grain, 1.1);
      // Sparse stray flecks: graphite dust outside the streak core.
      const fleck = tipUnit(x, y * 911 + 41);
      if (fleck < 0.03) density = Math.max(density, 0.35 * (0.5 + 0.5 * tipUnit(x * 7, y * 13)));
      const base = (y * size + x) * 4;
      rgba[base + 0] = 255;
      rgba[base + 1] = 255;
      rgba[base + 2] = 255;
      rgba[base + 3] = Math.round(Math.max(0, Math.min(1, density)) * 255);
    }
  }
  applyTransparentBorder(rgba, size);
  return { width: size, height: size, rgba };
}

/**
 * Generate the builtin GRUNGE tip: irregular weathered blotches with eroded
 * cracks, stamped as a whole worn patch. Two octaves of value noise
 * threshold into connected blotches; a ridge-shaped second field eats crack
 * lines through them; the rim softens over one texel.
 */
export function generateGrungeTipPixels(): TipPixels {
  const size = TIP_TEXTURE_SIZE;
  const rgba = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const coarse = bilinearNoise(x, y, 12, 311);
      const mid = bilinearNoise(x, y, 5, 409);
      // Contrast AMPLIFICATION first: bilinear interpolation pulls raw
      // lattice noise toward its mean, and an unamplified mix would sit in a
      // band too narrow for the blotch threshold to ever fire.
      const coarseAmp = Math.min(1, Math.max(0, (coarse - 0.5) * 2.5 + 0.5));
      const midAmp = Math.min(1, Math.max(0, (mid - 0.5) * 2.5 + 0.5));
      const field = coarseAmp * 0.6 + midAmp * 0.4;
      // Blotch threshold with a soft ramp: connected irregular patches.
      let density = Math.min(1, Math.max(0, (field - 0.42) / 0.16));
      // Cracks: the ridge of a second noise field eats thin winding lines
      // through the blotches (the grunge signature).
      const crackField = bilinearNoise(x, y, 8, 617);
      const crack = 1 - Math.abs(2 * crackField - 1);
      if (crack > 0.86) density *= Math.max(0, (1 - crack) / 0.14) * 0.7;
      // Radial rim erosion with coarse angular wobble: fades smoothly to zero
      // along an irregular circular contour so stamped patches never show a
      // rectangular tile boundary.
      const center = (size - 1) / 2;
      const radius = size / 2;
      const dx = (x - center) / radius;
      const dy = (y - center) / radius;
      const r = Math.hypot(dx, dy);
      const angle = Math.atan2(dy, dx);
      const rimWobble = bilinearNoise(Math.cos(angle) * 20 + 48, Math.sin(angle) * 20 + 48, 4, 521);
      const rEdge = 1 - 0.16 * rimWobble;
      const rim = r >= rEdge ? 0 : Math.max(0, Math.min(1, (rEdge - r) * 3.5));
      density *= rim;
      const base = (y * size + x) * 4;
      rgba[base + 0] = 255;
      rgba[base + 1] = 255;
      rgba[base + 2] = 255;
      rgba[base + 3] = Math.round(density * 255);
    }
  }
  applyTransparentBorder(rgba, size);
  return { width: size, height: size, rgba };
}

/**
 * Generate the builtin SPONGE tip: a disc riddled with holes of different
 * sizes, built on the canonical procedural-texturing paradigm — multi-octave
 * fBm noise thresholded to carve pores. The three fBm octaves provide the
 * multi-scale self-similarity that natural porous materials exhibit (large
 * connected canals from the base octave, medium chambers from the second,
 * fine pitting from the third); the steep ramp after thresholding gives
 * pores crisp walls rather than soft fades. The disc edge wobbles with
 * angular noise so the stamp boundary reads ragged like a real sea sponge.
 * Fully deterministic.
 */
export function generateSpongeTipPixels(): TipPixels {
  const size = TIP_TEXTURE_SIZE;
  const rgba = new Uint8ClampedArray(size * size * 4);
  const center = (size - 1) / 2;
  const radius = size / 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (x + 0.5 - center) / radius;
      const dy = (y + 0.5 - center) / radius;
      const r = Math.hypot(dx, dy);
      const angle = Math.atan2(dy, dx) + Math.PI;
      // Wobbly disc edge: the local edge radius varies with coarse angular
      // noise (0.78..0.98 of the nominal radius), so the stamp boundary is
      // irregular like a real sea sponge.
      const edge = 0.78 + 0.2 * bilinearNoise(
        Math.cos(angle) * 2.5 + 31, Math.sin(angle) * 2.5 + 31,
        16, 941,
      );
      // Sharp disc body: full density inside the wobbly edge, steep AA ramp
      // (×6 = fast transition) — NO gradual dome falloff, the pore field
      // provides ALL the structure (a dome would compress the pores toward
      // the centre and leave the rim featureless).
      const disc = Math.max(0, Math.min(1, (edge - r) * 6.0));
      // fBm pore field: three octaves at 6/12/24 cells. The steep threshold
      // ramp (×6 past 0.42) carves connected multi-scale pores — large
      // canals from the base octave, medium chambers from the second, fine
      // pitting from the third.
      const pores = fbm(x, y, 6, 3, 55);
      const poreWall = Math.max(0, Math.min(1, (pores - 0.42) * 6.0));
      const density = disc * poreWall;
      const base = (y * size + x) * 4;
      rgba[base + 0] = 255;
      rgba[base + 1] = 255;
      rgba[base + 2] = 255;
      rgba[base + 3] = Math.round(density * 255);
    }
  }
  applyTransparentBorder(rgba, size);
  return { width: size, height: size, rgba };
}

/** Generate any builtin tip by name (exhaustive over BUILTIN_TIP_NAMES). */
export function generateBuiltinTipPixels(name: BuiltinTipName): TipPixels {
  switch (name) {
    case 'charcoal':
      return generateCharcoalTipPixels();
    case 'spatter':
      return generateSpatterTipPixels();
    case 'chalk':
      return generateChalkTipPixels();
    case 'sketch_pencil':
      return generateSketchingPencilTipPixels();
    case 'grunge':
      return generateGrungeTipPixels();
    case 'sponge':
      return generateSpongeTipPixels();
    case 'bristle':
      return generateBristleTipPixels();
    case 'gouache':
      return generateGouacheTipPixels();
    case 'watercolor':
      return generateWatercolorTipPixels();
    case 'ink_bleed':
      return generateInkBleedTipPixels();
  }
}

/**
 * Generate the builtin BRISTLE tip: a cross-section of 12 bristle tufts
 * arranged top-to-bottom (along local Y, perpendicular to local X) and
 * elongated slightly along local X. Because `followDirection: true` aligns
 * local X with the stroke tangent, dragging the brush sweeps each tuft into
 * a continuous parallel bristle streak along the stroke.
 */
export function generateBristleTipPixels(): TipPixels {
  const size = TIP_TEXTURE_SIZE;
  const rgba = new Uint8ClampedArray(size * size * 4);
  const BRISTLES = 12;
  const center = (size - 1) / 2;
  const tufts: { y: number; xOff: number; rx: number; ry: number; alpha: number }[] = [];
  for (let i = 0; i < BRISTLES; i++) {
    tufts.push({
      y: (i + 0.5) * (size / BRISTLES) + (tipUnit(i, 91) - 0.5) * 2.5,
      xOff: center + (tipUnit(i, 149) - 0.5) * 8,
      rx: 5 + tipUnit(i, 163) * 4,
      ry: 1.2 + tipUnit(i, 113) * 1.3,
      alpha: 0.45 + tipUnit(i, 127) * 0.55,
    });
  }
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let density = 0;
      for (const t of tufts) {
        const dx = (x - t.xOff) / t.rx;
        const dy = (y - t.y) / t.ry;
        const d = Math.hypot(dx, dy);
        const a = d >= 1 ? 0 : d >= 0.7 ? ((1 - d) / 0.3) * t.alpha : t.alpha;
        if (a > density) density = a;
      }
      const base = (y * size + x) * 4;
      rgba[base + 0] = 255;
      rgba[base + 1] = 255;
      rgba[base + 2] = 255;
      rgba[base + 3] = Math.round(Math.max(0, Math.min(1, density)) * 255);
    }
  }
  applyTransparentBorder(rgba, size);
  return { width: size, height: size, rgba };
}

/**
 * Generate the builtin GOUACHE tip: a chunky thick-paint body — high
 * coverage with lumpy interior ridges (thick media reads by its uneven
 * thickness, not by grain) and a blunt, slightly eroded edge.
 */
export function generateGouacheTipPixels(): TipPixels {
  const size = TIP_TEXTURE_SIZE;
  const rgba = new Uint8ClampedArray(size * size * 4);
  const center = (size - 1) / 2;
  const radius = size / 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (x - center) / radius;
      const dy = (y - center) / radius;
      const r = Math.hypot(dx, dy);
      const falloff = r >= 1 ? 0 : Math.pow(1 - r * r, 0.35);
      const lumps = bilinearNoise(x, y, 9, 211);
      const density = Math.max(0, Math.min(1, falloff * (0.7 + 0.3 * lumps)));
      const base = (y * size + x) * 4;
      rgba[base + 0] = 255;
      rgba[base + 1] = 255;
      rgba[base + 2] = 255;
      rgba[base + 3] = Math.round(density * 255);
    }
  }
  applyTransparentBorder(rgba, size);
  return { width: size, height: size, rgba };
}

/**
 * Generate the builtin WATERCOLOR tip: a soft irregular wash bloom — a
 * rounded blob whose edge wanders with low-frequency noise, feathered over
 * several texels, with a gently mottled interior (wash pooling). Light body
 * by design: watercolour deposits thin, transparent films.
 */
export function generateWatercolorTipPixels(): TipPixels {
  const size = TIP_TEXTURE_SIZE;
  const rgba = new Uint8ClampedArray(size * size * 4);
  const center = (size - 1) / 2;
  const radius = size / 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (x - center) / radius;
      const dy = (y - center) / radius;
      const r = Math.hypot(dx, dy);
      const angle = Math.atan2(dy, dx);
      const wander = bilinearNoise(Math.cos(angle) * 20 + 33, Math.sin(angle) * 20 + 33, 4, 577);
      const rEdge = 1 - 0.22 * wander;
      const t = Math.min(1, Math.max(0, (rEdge - r) / (rEdge * 0.55)));
      const body = t * t;
      const mottle = bilinearNoise(x, y, 6, 701);
      const density = Math.max(0, Math.min(1, body * (0.35 + 0.5 * mottle)));
      const base = (y * size + x) * 4;
      rgba[base + 0] = 255;
      rgba[base + 1] = 255;
      rgba[base + 2] = 255;
      rgba[base + 3] = Math.round(density * 255);
    }
  }
  applyTransparentBorder(rgba, size);
  return { width: size, height: size, rgba };
}

/**
 * Generate the builtin INK BLEED tip: a dense ink core ringed by a bleeding
 * fringe — the blot runs past its own boundary and dissolves into the paper.
 */
export function generateInkBleedTipPixels(): TipPixels {
  const size = TIP_TEXTURE_SIZE;
  const rgba = new Uint8ClampedArray(size * size * 4);
  const center = (size - 1) / 2;
  const radius = size / 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (x - center) / radius;
      const dy = (y - center) / radius;
      const r = Math.hypot(dx, dy);
      const angle = Math.atan2(dy, dx);
      const wander = bilinearNoise(Math.cos(angle) * 22 + 55, Math.sin(angle) * 22 + 55, 4, 911);
      const rEdge = 0.62 - 0.18 * wander;
      let density = 0;
      if (r < rEdge) {
        density = 0.85 + 0.15 * bilinearNoise(x, y, 5, 13);
      } else if (r < rEdge + 0.38) {
        const t = (r - rEdge) / 0.38;
        const speck = tipUnit(x, y * 7919 + 97);
        density = speck < 1 - t ? 0.85 * (1 - t) : 0;
      }
      const base = (y * size + x) * 4;
      rgba[base + 0] = 255;
      rgba[base + 1] = 255;
      rgba[base + 2] = 255;
      rgba[base + 3] = Math.round(Math.max(0, Math.min(1, density)) * 255);
    }
  }
  applyTransparentBorder(rgba, size);
  return { width: size, height: size, rgba };
}

/**
 * Generate the builtin SPATTER tip: a loose cluster of seeded ink dots of
 * varying radius scattered across the tile. Spatter is picked for the
 * isolated-splat look, so unlike the charcoal dome there is no body under
 * the dots — the tile is transparent except for the dots themselves, each
 * crisp with a one-texel AA edge. Fully deterministic: same call, same
 * bytes, forever.
 */
export function generateSpatterTipPixels(): TipPixels {
  const size = TIP_TEXTURE_SIZE;
  const rgba = new Uint8ClampedArray(size * size * 4);
  // Seeded dot layout: 16 dots, radii 2..9 px, centers rejected into a 4 px
  // margin so the AA edges survive the tile border. The hash stream is the
  // same family as every other builtin tip (identical bytes on every load).
  const DOT_COUNT = 16;
  const centers: { x: number; y: number; r: number }[] = [];
  for (let i = 0; i < DOT_COUNT; i++) {
    // Radius FIRST, then the per-dot margin: the center is constrained so
    // the dot's AA edge keeps a clear texel to the tile border. A fixed
    // margin smaller than the dot radius would let edge dots flat-clip
    // against the tile boundary — invisible on a single-colour spatter but
    // obvious as straight D-shaped cuts once Color Dynamics tints each
    // stamp differently.
    const r = 2 + tipUnit(i, 307) * 7;
    const pad = Math.ceil(r) + 1;
    const x = pad + tipUnit(i, 101) * (size - 2 * pad);
    const y = pad + tipUnit(i, 211) * (size - 2 * pad);
    centers.push({ x, y, r });
  }
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // Max-composite the AA edge of every dot: overlapping dots stay fully
      // opaque (spatter is ink coverage, not accumulation).
      let density = 0;
      for (const c of centers) {
        const r = Math.hypot(x - c.x, y - c.y);
        // One-texel smooth edge: fully opaque inside r-1, eased to 0 at r.
        const a = r <= c.r - 1 ? 1 : r >= c.r ? 0 : c.r - r;
        if (a > density) density = a;
      }
      const base = (y * size + x) * 4;
      rgba[base + 0] = 255;
      rgba[base + 1] = 255;
      rgba[base + 2] = 255;
      rgba[base + 3] = Math.round(density * 255);
    }
  }
  return { width: size, height: size, rgba };
}

/**
 * Register every builtin tip into the host asset registry (idempotent: the
 * registry's own content-address dedup makes repeat calls cheap no-ops).
 * Returns the fixed asset ids in BUILTIN_TIP_NAMES order.
 */
export async function registerBuiltinTipAssets(
  registrar: TipAssetRegistrar,
  encode: TipAssetEncodeDeps,
): Promise<string[]> {
  const ids: string[] = [];
  for (const name of BUILTIN_TIP_NAMES) {
    const pixels = generateBuiltinTipPixels(name);
    const blob = await encode.encodePng(pixels);
    await registrar.register({
      displayBlob: blob,
      width: pixels.width,
      height: pixels.height,
      precomputedHash: builtinTipAssetId(name),
    });
    ids.push(builtinTipAssetId(name));
  }
  return ids;
}

// ─── CPU decoded-bitmap cache (Eraser/Retouch stamp source, Batch 3b) ─────────

/**
 * Minimal read facade over the editor's asset pool: the cache needs the
 * registered display blob to decode into an ImageBitmap.
 */
export interface TipBitmapResolver {
  /** The registered display blob for an asset id, or undefined when absent. */
  getBlob(assetId: string): Blob | undefined;
}

const cpuBitmapCache = new Map<string, ImageBitmap>();

/**
 * Decode-and-cache the CPU bitmap for a registered tip asset. The bitmap is
 * cached by asset id for the session (tips are tiny fixed textures; callers
 * stamp them hundreds of times per frame and createImageBitmap per stamp would
 * dominate). Returns null while the asset id is not registered yet — callers
 * should await `registerBuiltinTipAssets` once at first use.
 */
export async function tipBitmapCpu(assetId: string, resolver: TipBitmapResolver): Promise<ImageBitmap | null> {
  const cached = cpuBitmapCache.get(assetId);
  if (cached) return cached;
  const blob = resolver.getBlob(assetId);
  if (!blob) return null;
  const bitmap = await createImageBitmap(blob);
  cpuBitmapCache.set(assetId, bitmap);
  return bitmap;
}

/** Test/session teardown: drop every cached CPU tip bitmap. */
export function clearTipBitmapCacheForTest(): void {
  for (const b of cpuBitmapCache.values()) b.close();
  cpuBitmapCache.clear();
}

/**
 * Synchronous peek at the decoded CPU cache — the GPU renderer's per-frame
 * tip lookup is sync, so consumers prewarm through {@link tipBitmapCpu} and
 * then peek. Returns undefined while the decode is still in flight.
 */
export function tipBitmapPeek(assetId: string): ImageBitmap | undefined {
  return cpuBitmapCache.get(assetId);
}

// ─── Session bootstrap (register + decode, shared by every consumer) ─────────

/** Facade over the editor's AssetService that bootstrap needs. */
export interface TipAssetService {
  register(input: TipAssetRegisterInput): Promise<unknown>;
  /**
   * The registered display blob for an asset id, or undefined when absent.
   * The blob itself is optional too: an asset inside its deferred-encode
   * window has no bytes yet, and the consumer (`getBlob` → `tipBitmapCpu`)
   * already treats absence as "decode later".
   */
  getPooled(assetId: string): { blob?: Blob } | undefined;
}

let bootstrapPromise: Promise<void> | null = null;

/**
 * One-shot session bootstrap: register every builtin tip into the asset
 * registry and decode the CPU bitmaps. Idempotent; safe to fire-and-forget at
 * the first gesture/pick — consumers read the result synchronously through
 * {@link tipBitmapPeek} once it resolves. A failure resets the promise so a
 * later call retries (transient IDB/decoding errors are recoverable).
 */
export function ensureBuiltinTipsReady(assets: TipAssetService): Promise<void> {
  if (!bootstrapPromise) {
    bootstrapPromise = (async () => {
      await registerBuiltinTipAssets(assets, {
        encodePng: async (pixels) => {
          const canvas = new OffscreenCanvas(pixels.width, pixels.height);
          const ctx = canvas.getContext('2d');
          if (!ctx) throw new Error('OffscreenCanvas 2d context unavailable for tip encoding');
          const img = ctx.createImageData(pixels.width, pixels.height);
          img.data.set(pixels.rgba);
          ctx.putImageData(img, 0, 0);
          return canvas.convertToBlob({ type: 'image/png' });
        },
      });
      for (const name of BUILTIN_TIP_NAMES) {
        await tipBitmapCpu(builtinTipAssetId(name), {
          getBlob: (id) => assets.getPooled(id)?.blob,
        });
      }
    })();
    bootstrapPromise.catch((err) => {
      console.warn('[tip-assets] builtin tip bootstrap failed:', err);
      bootstrapPromise = null;
    });
  }
  return bootstrapPromise;
}

/**
 * Downsample a decoded tip bitmap into a `side × side` normalized density
 * footprint (0..1 per cell, the bitmap's alpha channel) — the shared brush
 * shape the retouch kernels multiply their radial falloff by when the ACTIVE
 * brush is a texture-stamp tip. Built once per session (the diameter is
 * session-fixed) and sampled per kernel pixel.
 */
export function buildTipFootprint(bitmap: ImageBitmap, side: number): Float32Array {
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext('2d');
  if (!ctx) return new Float32Array(side * side).fill(1);
  ctx.drawImage(bitmap, 0, 0);
  const img = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
  const footprint = new Float32Array(side * side);
  for (let y = 0; y < side; y++) {
    const sy = Math.min(bitmap.height - 1, Math.max(0, Math.floor((y / side) * bitmap.height)));
    for (let x = 0; x < side; x++) {
      const sx = Math.min(bitmap.width - 1, Math.max(0, Math.floor((x / side) * bitmap.width)));
      footprint[y * side + x] = img.data[(sy * bitmap.width + sx) * 4 + 3] / 255;
    }
  }
  return footprint;
}
