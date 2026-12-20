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
 * texture-assets.ts — builtin grayscale pattern tiles for the dab engine's
 * per-tip Texture combine (the shader multiplies stamp coverage by
 * `mix(1 - depth, 1, pattern)`), plus the CPU-side decoded-bitmap cache the
 * GPU renderers consume.
 *
 * Structurally a mirror of `tip-assets.ts`: patterns are generated
 * PROCEDURALLY and deterministically (hash noise under a woven thread model —
 * no base64 blob to ship, byte-stable across loads) and registered into the
 * ordinary content-addressed asset registry on first use under the
 * `brush.texture.<name>` id convention, so the rest of the pipeline (layers,
 * caches, GC) treats a pattern exactly like any other asset.
 *
 * Pixel convention: RGBA8 with rgb pinned to WHITE and the pattern BRIGHTNESS
 * in the ALPHA channel — the same white-rgb/density-alpha contract as the tip
 * assets, so the decode/upload machinery is shared verbatim. The shader reads
 * alpha as `tex ∈ 0..1` where 1 (the brightest thread crowns) leaves the stamp
 * coverage untouched and 0 (the thread gaps) multiplies it down by
 * `(1 - depth)`.
 *
 * @module core/brush/texture-assets
 */

/** A decoded pattern bitmap: white rgb, brightness in alpha. */
export interface TexturePixels {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8ClampedArray;
}

/** The storage-facing registration input a host asset service accepts. */
export interface TextureAssetRegisterInput {
  displayBlob: Blob;
  width: number;
  height: number;
  /** Fixed registry id — the `brush.texture.<name>` convention. */
  precomputedHash: string;
}

/** Minimal facade over the editor's AssetService that registration needs. */
export interface TextureAssetRegistrar {
  register(input: TextureAssetRegisterInput): Promise<unknown>;
}

export interface TextureAssetEncodeDeps {
  /** Encode RGBA pixels into a PNG blob (host provides OffscreenCanvas/Canvas). */
  encodePng(pixels: TexturePixels): Promise<Blob>;
}

/** Fixed registry id of a builtin pattern tile. */
export function builtinTextureAssetId(name: string): string {
  return `brush.texture.${name}`;
}

/**
 * The exact inverse of {@link builtinTextureAssetId}: strips the fixed id
 * prefix from an id the same helper minted, recovering the pattern name.
 * The stroke-payload producer takes pattern NAMES (the caller-facing dial
 * domain) and resolves ids itself, so a params bundle that already carries
 * a resolved id (the coverage params' texture lane) feeds the producer
 * through this round trip — `builtinTextureAssetId(builtinTexturePatternName(id))`
 * is the identity for every id the convention minted.
 */
export function builtinTexturePatternName(assetId: string): string {
  return assetId.startsWith('brush.texture.')
    ? assetId.slice('brush.texture.'.length)
    : assetId;
}

/**
 * Builtin pattern names (S2-2b ships exactly one — the combine is a fixed
 * pattern until the S2-4 custom-brush generation adds a picker).
 */
export const BUILTIN_TEXTURE_NAMES = ['canvas_weave', 'sponge_pores'] as const;
export type BuiltinTextureName = (typeof BUILTIN_TEXTURE_NAMES)[number];

/**
 * Pattern tiles are square and seamlessly tileable; 64 px with a 16 px thread
 * pitch gives four warp × four weft threads per tile — readable weave grain at
 * scale 100% (one tile per stamp) and still intact when a 400% scale packs
 * sixteen tiles into one stamp.
 */
export const TEXTURE_TILE_SIZE = 64;
/** Thread pitch in px; the tile size must be an exact multiple for seamless repeat. */
const THREAD_PITCH = 16;
/** Deterministic fiber-break count per tile. */
const FIBER_COUNT = 6;

/**
 * Deterministic u32 hash (same family as the tip-assets generator). Plain u32
 * arithmetic — identical output on every platform and every load.
 */
function textureHash(a: number, b: number): number {
  let h = (a ^ 0x85ebca6b) >>> 0;
  h = (Math.imul(h ^ b, 0xc2b2ae35) ^ (h >>> 13)) >>> 0;
  h = (Math.imul(h, 0x27d4eb2f) ^ (h >>> 16)) >>> 0;
  return h >>> 0;
}

function textureUnit(a: number, b: number): number {
  return textureHash(a, b) / 4294967296;
}

/**
 * Generate the builtin CANVAS WEAVE tile: warp and weft threads crossing in a
 * plain over-under basket weave, thread crowns bright, thread gaps dark, plus
 * a handful of randomly placed fiber breaks. The base lattice is periodic
 * (the tile size is an exact multiple of the thread pitch) and fibers wrap
 * across the tile edge, so the tile repeats seamlessly under the sampler's
 * repeat addressing. Fully deterministic: same call, same bytes, forever.
 */
export function generateCanvasWeaveTexturePixels(): TexturePixels {
  const size = TEXTURE_TILE_SIZE;
  const rgba = new Uint8ClampedArray(size * size * 4);
  // Fiber-break darkening mask, painted first (values wrap the tile edge so
  // the repeat seam stays invisible), then multiplied into the thread field.
  const fibers = new Float32Array(size * size).fill(1);
  for (let k = 0; k < FIBER_COUNT; k++) {
    const horizontal = textureUnit(k, 401) < 0.5;
    const lineAt = Math.floor(textureUnit(k, 402) * size);
    const startAt = Math.floor(textureUnit(k, 403) * size);
    const length = 6 + Math.floor(textureUnit(k, 404) * 12);
    for (let d = 0; d < length; d++) {
      for (let t = -1; t <= 1; t++) {
        const along = (startAt + d) % size;
        const across = (lineAt + t + size) % size;
        const idx = horizontal ? across * size + along : along * size + across;
        // A soft one-pixel core with faded shoulders.
        fibers[idx] = Math.min(fibers[idx], t === 0 ? 0.4 : 0.75);
      }
    }
  }
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // Cross-section position within the owning thread: 0 at the thread
      // boundary, 0.5 at the crown. sin(π·t) is the round-thread profile.
      const warpT = (x % THREAD_PITCH) / THREAD_PITCH;
      const weftT = (y % THREAD_PITCH) / THREAD_PITCH;
      const warpBump = Math.sin(Math.PI * warpT);
      const weftBump = Math.sin(Math.PI * weftT);
      // Plain basket weave: the thread whose index sum is even rides on top
      // at full brightness; the crossing thread shows through at a shadowed
      // fraction. Gaps between threads (both bumps near 0) go darkest.
      const warpIdx = Math.floor(x / THREAD_PITCH);
      const weftIdx = Math.floor(y / THREAD_PITCH);
      const warpOver = (warpIdx + weftIdx) % 2 === 0;
      // Per-thread shade jitter keeps the lattice from reading as plastic.
      const warpShade = 0.85 + 0.15 * textureUnit(warpIdx, 501);
      const weftShade = 0.85 + 0.15 * textureUnit(weftIdx, 601);
      const raw = warpOver
        ? Math.max(warpBump * warpShade, weftBump * weftShade * 0.45)
        : Math.max(weftBump * weftShade, warpBump * warpShade * 0.45);
      const tex = Math.max(0, Math.min(1, raw * fibers[y * size + x]));
      const base = (y * size + x) * 4;
      rgba[base + 0] = 255;
      rgba[base + 1] = 255;
      rgba[base + 2] = 255;
      rgba[base + 3] = Math.round(tex * 255);
    }
  }
  return { width: size, height: size, rgba };
}

/**
 * Tile extent for the non-repeating organic sponge pore pattern. A 64 px tile
 * repeats visibly across a single stroke (every 64 canvas px at scale 100%);
 * 512 px keeps the exact same pore cell size in canvas pixels while pushing
 * the repeat period beyond a typical stroke width.
 */
export const SPONGE_TEXTURE_SIZE = 512;

/**
 * Periodic bilinear value noise on a lattice of `cells × cells` nodes over
 * a `tileSize × tileSize` tile (nodes hashed, samples smoothly interpolated).
 * The lattice wraps at `cells` so the noise tiles seamlessly under the pattern
 * sampler's repeat addressing — no visible seam at tile boundaries.
 */
function texturePoreNoise(x: number, y: number, tileSize: number, cells: number, seed: number): number {
  const gx = (x / tileSize) * cells;
  const gy = (y / tileSize) * cells;
  const x0 = Math.floor(gx);
  const y0 = Math.floor(gy);
  const fx = gx - x0;
  const fy = gy - y0;
  const n00 = textureUnit(x0 % cells, (y0 % cells) * 613 + seed);
  const n10 = textureUnit((x0 + 1) % cells, (y0 % cells) * 613 + seed);
  const n01 = textureUnit(x0 % cells, ((y0 + 1) % cells) * 613 + seed);
  const n11 = textureUnit((x0 + 1) % cells, ((y0 + 1) % cells) * 613 + seed);
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  return n00 + (n10 - n00) * sx + (n01 + (n11 - n01) * sx - n00 - (n10 - n00) * sx) * sy;
}

/**
 * Generate the builtin SPONGE PORES pattern tile: a fBm hole field over the
 * full 512x512 tile — bright walls (pattern = 1) and dark connected pores
 * (pattern approaching 0), the same multi-scale fBm threshold paradigm as the
 * sponge tip's pore structure but covering the ENTIRE tile without a disc mask,
 * so the stroke-level texture carve can apply it uniformly over any
 * accumulated stroke. Seamless (fBm noise wraps via the periodic bilinear
 * lattice).
 */
export function generateSpongePoreTexturePixels(): TexturePixels {
  const size = SPONGE_TEXTURE_SIZE;
  const rgba = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // fBm: three octaves at 48/96/192 cells over 512 px (~10.7/5.3/2.7 px
      // per cell, matching the tip's pore scale without short-period tiling).
      let pores = 0;
      let amp = 1;
      let total = 0;
      let cell = 48;
      for (let o = 0; o < 3; o++) {
        pores += texturePoreNoise(x, y, size, cell, 55 + o * 131) * amp;
        total += amp;
        amp *= 0.5;
        cell *= 2;
      }
      pores /= total;
      // Threshold at 0.42, steep ramp ×6 — bright walls (tex ≈ 1) carry
      // paint, dark pores (tex ≈ 0) carve.
      const wall = Math.max(0, Math.min(1, (pores - 0.42) * 6.0));
      const base = (y * size + x) * 4;
      rgba[base + 0] = 255;
      rgba[base + 1] = 255;
      rgba[base + 2] = 255;
      rgba[base + 3] = Math.round(wall * 255);
    }
  }
  return { width: size, height: size, rgba };
}

/** Generate any builtin pattern tile by name (exhaustive over BUILTIN_TEXTURE_NAMES). */
export function generateBuiltinTexturePixels(name: BuiltinTextureName): TexturePixels {
  switch (name) {
    case 'canvas_weave':
      return generateCanvasWeaveTexturePixels();
    case 'sponge_pores':
      return generateSpongePoreTexturePixels();
  }
}

/**
 * Register every builtin pattern tile into the host asset registry (idempotent:
 * the registry's own content-address dedup makes repeat calls cheap no-ops).
 * Returns the fixed asset ids in BUILTIN_TEXTURE_NAMES order.
 */
export async function registerBuiltinTextureAssets(
  registrar: TextureAssetRegistrar,
  encode: TextureAssetEncodeDeps,
): Promise<string[]> {
  const ids: string[] = [];
  for (const name of BUILTIN_TEXTURE_NAMES) {
    const pixels = generateBuiltinTexturePixels(name);
    const blob = await encode.encodePng(pixels);
    await registrar.register({
      displayBlob: blob,
      width: pixels.width,
      height: pixels.height,
      precomputedHash: builtinTextureAssetId(name),
    });
    ids.push(builtinTextureAssetId(name));
  }
  return ids;
}

// ─── CPU decoded-bitmap cache (the GPU renderers' per-frame source) ───────────

/**
 * Minimal read facade over the editor's asset pool: the cache needs the
 * registered display blob to decode into an ImageBitmap.
 */
export interface TextureBitmapResolver {
  /** The registered display blob for an asset id, or undefined when absent. */
  getBlob(assetId: string): Blob | undefined;
}

const cpuBitmapCache = new Map<string, ImageBitmap>();

/**
 * Decode-and-cache the CPU bitmap for a registered pattern asset. The bitmap
 * is cached by asset id for the session (the tile is a tiny fixed texture the
 * dab shader samples per fragment; createImageBitmap per frame would dominate).
 * Returns null while the asset id is not registered yet — callers should await
 * `registerBuiltinTextureAssets` once at first use.
 */
export async function textureBitmapCpu(
  assetId: string,
  resolver: TextureBitmapResolver,
): Promise<ImageBitmap | null> {
  const cached = cpuBitmapCache.get(assetId);
  if (cached) return cached;
  const blob = resolver.getBlob(assetId);
  if (!blob) return null;
  const bitmap = await createImageBitmap(blob);
  cpuBitmapCache.set(assetId, bitmap);
  return bitmap;
}

/** Test/session teardown: drop every cached CPU pattern bitmap. */
export function clearTextureBitmapCacheForTest(): void {
  for (const b of cpuBitmapCache.values()) b.close();
  cpuBitmapCache.clear();
}

/**
 * Synchronous peek at the decoded CPU cache — the GPU renderer's per-frame
 * pattern lookup is sync, so consumers prewarm through
 * {@link textureBitmapCpu} and then peek. Returns undefined while the decode
 * is still in flight (the dab renderer degrades that frame to the 1x1 white
 * identity texture instead of dropping stamps — unlike tips, a missing
 * pattern only loses one modulation, never the stroke).
 */
export function textureBitmapPeek(assetId: string): ImageBitmap | undefined {
  return cpuBitmapCache.get(assetId);
}

// ─── Session bootstrap (register + decode, shared by every consumer) ─────────

/** Facade over the editor's AssetService that bootstrap needs. */
export interface TextureAssetService {
  register(input: TextureAssetRegisterInput): Promise<unknown>;
  /**
   * The registered display blob for an asset id, or undefined when absent.
   * The blob itself is optional too: an asset inside its deferred-encode
   * window has no bytes yet, and the consumer (`getBlob` → `textureBitmapCpu`)
   * already treats absence as "decode later".
   */
  getPooled(assetId: string): { blob?: Blob } | undefined;
}

let bootstrapPromise: Promise<void> | null = null;

/**
 * One-shot session bootstrap: register every builtin pattern tile into the
 * asset registry and decode the CPU bitmaps. Idempotent; safe to fire-and-
 * forget at editor startup — consumers read the result synchronously through
 * {@link textureBitmapPeek} once it resolves. A failure resets the promise so
 * a later call retries (transient IDB/decoding errors are recoverable).
 */
export function ensureBuiltinTexturesReady(assets: TextureAssetService): Promise<void> {
  if (!bootstrapPromise) {
    bootstrapPromise = (async () => {
      await registerBuiltinTextureAssets(assets, {
        encodePng: async (pixels) => {
          const canvas = new OffscreenCanvas(pixels.width, pixels.height);
          const ctx = canvas.getContext('2d');
          if (!ctx) throw new Error('OffscreenCanvas 2d context unavailable for texture encoding');
          const img = ctx.createImageData(pixels.width, pixels.height);
          img.data.set(pixels.rgba);
          ctx.putImageData(img, 0, 0);
          return canvas.convertToBlob({ type: 'image/png' });
        },
      });
      for (const name of BUILTIN_TEXTURE_NAMES) {
        await textureBitmapCpu(builtinTextureAssetId(name), {
          getBlob: (id) => assets.getPooled(id)?.blob,
        });
      }
    })();
    bootstrapPromise.catch((err) => {
      console.warn('[texture-assets] builtin texture bootstrap failed:', err);
      bootstrapPromise = null;
    });
  }
  return bootstrapPromise;
}
