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
export const BUILTIN_TIP_NAMES = ['charcoal', 'spatter'] as const;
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

/** Generate any builtin tip by name (exhaustive over BUILTIN_TIP_NAMES). */
export function generateBuiltinTipPixels(name: BuiltinTipName): TipPixels {
  switch (name) {
    case 'charcoal':
      return generateCharcoalTipPixels();
    case 'spatter':
      return generateSpatterTipPixels();
  }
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
