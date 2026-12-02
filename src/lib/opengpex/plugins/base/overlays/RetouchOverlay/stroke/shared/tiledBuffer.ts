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
 * TiledFloatBuffer — the retouch stroke accumulation buffer.
 *
 * WHY TILES: a retouch stroke only ever touches the brush's swept area, but a
 * naive full-canvas Float32 accumulation buffer pays `w*h*4` floats up front
 * (~132 MB at 4K) for pixels the stroke never visits. This buffer splits the
 * canvas into 256x256 tiles that are allocated LAZILY on first write, so a
 * spot heal, a small blur, or a short clone run cost a handful of tiles
 * instead of a canvas-sized array. Allocation stays lazy per tile; reads of
 * unallocated tiles are well-defined zeros.
 *
 * PIXEL CONTRACT (must match every retouch kernel):
 * - STRAIGHT (un-premultiplied) RGBA: `rgb` is the per-channel linear-light
 *   color, `a` in [0,1] is coverage. RGB carries linear headroom (values may
 *   exceed 1.0 — sharpen legitimately overshoots into over-range and must not
 *   be clamped here; only alpha is bounded to [0,1]).
 * - Pixels never written read as (0,0,0,0): transparent black. Blending a
 *   patch over unwritten tiles is therefore plain source-over onto empty.
 *
 * BLEND SEMANTICS: `blendPatchSourceOver` composites a square patch straight
 * source-over into the buffer (exactly the `drawImage` semantics the old
 * canvas-based stroke buffer provided, but in float precision):
 *   oa = sa + da*(1-sa); out.rgb = (s.rgb*sa + d.rgb*da*(1-sa)) / oa
 * with the divide skipped where oa ~ 0 (result stays 0 — nothing visible).
 *
 * DIRTY TRACKING: each write expands a per-tile dirty subrect so the session
 * can rasterize only the changed pixels into the preview canvas (the canvas
 * remains the preview/commit surface; the buffer is the pixel authority).
 * `consumeDirtyTiles` hands out and clears the accumulated dirty set.
 *
 * Pure data structure: no canvas, no DOM, deterministic, reentrant.
 */

/** Side length of one tile (256x256 RGBA floats = 1 MB per tile). */
export const TILE_SIZE = 256;

/** Straight linear-light RGBA float buffer (the capture-side source contract). */
export interface RgbaFloatBuffer {
  /** Row-major RGBA, `width*height*4` floats, rgb linear (headroom allowed), a in [0,1]. */
  data: Float32Array;
  width: number;
  height: number;
}

/** Square straight linear RGBA float patch (a kernel stamp result). */
export interface FloatPatch {
  /** Row-major RGBA, `size*size*4` floats. */
  data: Float32Array;
  /** Side length in pixels. */
  size: number;
}

/** Tile-local dirty subrect (inclusive x1/y1). */
interface DirtyRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** Per-tile dirty record handed to `consumeDirtyTiles`. */
export interface DirtyTile {
  tile: Float32Array;
  /** Tile origin in buffer coordinates. */
  tileX: number;
  tileY: number;
  /** Tile-local dirty subrect (x1/y1 exclusive). */
  rect: { x0: number; y0: number; x1: number; y1: number };
}

export class TiledFloatBuffer {
  readonly width: number;
  readonly height: number;
  private readonly tilesX: number;
  private readonly tilesY: number;
  private readonly tiles: (Float32Array | null)[];
  private readonly dirty = new Map<number, DirtyRect>();
  private allocated = 0;

  constructor(width: number, height: number) {
    this.width = Math.max(1, Math.floor(width));
    this.height = Math.max(1, Math.floor(height));
    this.tilesX = Math.ceil(this.width / TILE_SIZE);
    this.tilesY = Math.ceil(this.height / TILE_SIZE);
    this.tiles = new Array(this.tilesX * this.tilesY).fill(null);
  }

  /** Number of tiles actually allocated (memory footprint probe for tests). */
  getAllocatedTileCount(): number {
    return this.allocated;
  }

  /** Total number of tile slots covering the canvas. */
  getTileSlotCount(): number {
    return this.tilesX * this.tilesY;
  }

  private tileAt(tx: number, ty: number): Float32Array | null {
    if (tx < 0 || ty < 0 || tx >= this.tilesX || ty >= this.tilesY) return null;
    return this.tiles[ty * this.tilesX + tx];
  }

  private tileAtAllocate(tx: number, ty: number): Float32Array {
    const idx = ty * this.tilesX + tx;
    let tile = this.tiles[idx];
    if (!tile) {
      tile = new Float32Array(TILE_SIZE * TILE_SIZE * 4);
      this.tiles[idx] = tile;
      this.allocated++;
    }
    return tile;
  }

  /** Reads one pixel into `out` (r,g,b,a). Unwritten/out-of-bounds reads zeros. */
  getPixel(x: number, y: number, out: Float32Array): void {
    out[0] = 0; out[1] = 0; out[2] = 0; out[3] = 0;
    x = Math.floor(x); y = Math.floor(y);
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return;
    const tile = this.tileAt(Math.floor(x / TILE_SIZE), Math.floor(y / TILE_SIZE));
    if (!tile) return;
    const i = ((y % TILE_SIZE) * TILE_SIZE + (x % TILE_SIZE)) * 4;
    out[0] = tile[i]; out[1] = tile[i + 1]; out[2] = tile[i + 2]; out[3] = tile[i + 3];
  }

  /** Writes one pixel verbatim (straight store, allocates the tile). */
  setPixel(x: number, y: number, r: number, g: number, b: number, a: number): void {
    x = Math.floor(x); y = Math.floor(y);
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return;
    const tx = Math.floor(x / TILE_SIZE);
    const ty = Math.floor(y / TILE_SIZE);
    const tile = this.tileAtAllocate(tx, ty);
    const lx = x - tx * TILE_SIZE;
    const ly = y - ty * TILE_SIZE;
    const i = (ly * TILE_SIZE + lx) * 4;
    tile[i] = r; tile[i + 1] = g; tile[i + 2] = b; tile[i + 3] = a;
    this.expandDirty(tx, ty, lx, ly, lx + 1, ly + 1);
  }

  /**
   * Blends a square straight source-over patch whose top-left lands at
   * `(px, py)` in buffer coordinates. Out-of-bounds patch pixels are skipped.
   * `mask` (optional, `width*height` alpha bytes 0..255 in buffer space)
   * multiplies the patch alpha per pixel — the selection-confinement clip.
   */
  blendPatchSourceOver(px: number, py: number, patch: FloatPatch, mask: Uint8Array | null = null): void {
    const { data, size } = patch;
    for (let y = 0; y < size; y++) {
      const by = Math.floor(py) + y;
      if (by < 0 || by >= this.height) continue;
      const ty = Math.floor(by / TILE_SIZE);
      const ly = by - ty * TILE_SIZE;
      for (let x = 0; x < size; x++) {
        const bx = Math.floor(px) + x;
        if (bx < 0 || bx >= this.width) continue;
        const tx = Math.floor(bx / TILE_SIZE);
        const lx = bx - tx * TILE_SIZE;
        const si = (y * size + x) * 4;
        const sa = data[si + 3];
        if (sa <= 0) continue;
        const m = mask ? mask[by * this.width + bx] / 255 : 1;
        const effSa = sa * m;
        if (effSa <= 0) continue;

        const tile = this.tileAtAllocate(tx, ty);
        const di = (ly * TILE_SIZE + lx) * 4;
        const da = tile[di + 3];
        const oa = effSa + da * (1 - effSa);
        if (oa <= 1e-6) continue;
        const sW = effSa / oa;
        const dW = (da * (1 - effSa)) / oa;
        tile[di] = data[si] * sW + tile[di] * dW;
        tile[di + 1] = data[si + 1] * sW + tile[di + 1] * dW;
        tile[di + 2] = data[si + 2] * sW + tile[di + 2] * dW;
        tile[di + 3] = oa;
        this.expandDirty(tx, ty, lx, ly, lx + 1, ly + 1);
      }
    }
  }

  /**
   * Blends a rectangular uniform-color patch (straight source-over) whose
   * top-left lands at `(px, py)` — the mosaic block emit path (blocks are
   * rectangular at canvas edges). Same semantics as `blendPatchSourceOver`.
   */
  blendRectSourceOver(px: number, py: number, w: number, h: number, r: number, g: number, b: number, a: number, mask: Uint8Array | null = null): void {
    if (a <= 0 || w <= 0 || h <= 0) return;
    for (let y = 0; y < h; y++) {
      const by = Math.floor(py) + y;
      if (by < 0 || by >= this.height) continue;
      const ty = Math.floor(by / TILE_SIZE);
      const ly = by - ty * TILE_SIZE;
      for (let x = 0; x < w; x++) {
        const bx = Math.floor(px) + x;
        if (bx < 0 || bx >= this.width) continue;
        const tx = Math.floor(bx / TILE_SIZE);
        const lx = bx - tx * TILE_SIZE;
        const m = mask ? mask[by * this.width + bx] / 255 : 1;
        const effSa = a * m;
        if (effSa <= 0) continue;
        const tile = this.tileAtAllocate(tx, ty);
        const di = (ly * TILE_SIZE + lx) * 4;
        const da = tile[di + 3];
        const oa = effSa + da * (1 - effSa);
        if (oa <= 1e-6) continue;
        const sW = effSa / oa;
        const dW = (da * (1 - effSa)) / oa;
        tile[di] = r * sW + tile[di] * dW;
        tile[di + 1] = g * sW + tile[di + 1] * dW;
        tile[di + 2] = b * sW + tile[di + 2] * dW;
        tile[di + 3] = oa;
        this.expandDirty(tx, ty, lx, ly, lx + 1, ly + 1);
      }
    }
  }

  /**
   * Reads a buffer-space rect into a fresh row-major straight RGBA Float32Array
   * (`w*h*4`). Unwritten pixels read zeros. Used by the commit-side content
   * probe and future readback paths.
   */
  readRect(x: number, y: number, w: number, h: number): Float32Array {
    const out = new Float32Array(Math.max(0, w) * Math.max(0, h) * 4);
    const px = new Float32Array(4);
    for (let yy = 0; yy < h; yy++) {
      for (let xx = 0; xx < w; xx++) {
        this.getPixel(x + xx, y + yy, px);
        const i = (yy * w + xx) * 4;
        out[i] = px[0]; out[i + 1] = px[1]; out[i + 2] = px[2]; out[i + 3] = px[3];
      }
    }
    return out;
  }

  /** True when any pixel in the rect carries alpha > 0 (content probe). */
  hasAlphaInRect(x: number, y: number, w: number, h: number): boolean {
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(this.width, Math.ceil(x + w));
    const y1 = Math.min(this.height, Math.ceil(y + h));
    for (let ty = Math.floor(y0 / TILE_SIZE); ty <= Math.floor((y1 - 1) / TILE_SIZE); ty++) {
      for (let tx = Math.floor(x0 / TILE_SIZE); tx <= Math.floor((x1 - 1) / TILE_SIZE); tx++) {
        const tile = this.tileAt(tx, ty);
        if (!tile) continue;
        const lx0 = Math.max(0, x0 - tx * TILE_SIZE);
        const ly0 = Math.max(0, y0 - ty * TILE_SIZE);
        const lx1 = Math.min(TILE_SIZE, x1 - tx * TILE_SIZE);
        const ly1 = Math.min(TILE_SIZE, y1 - ty * TILE_SIZE);
        for (let ly = ly0; ly < ly1; ly++) {
          for (let lx = lx0; lx < lx1; lx++) {
            if (tile[(ly * TILE_SIZE + lx) * 4 + 3] > 0) return true;
          }
        }
      }
    }
    return false;
  }

  /** True when at least one dirty pixel is pending rasterization. */
  hasDirty(): boolean {
    return this.dirty.size > 0;
  }

  /**
   * Hands out every dirty tile (with its dirty subrect) to `cb` and clears the
   * dirty set. Iteration order is row-major tile order — deterministic.
   */
  consumeDirtyTiles(cb: (entry: DirtyTile) => void): void {
    const keys = [...this.dirty.keys()].sort((a, b) => a - b);
    for (const idx of keys) {
      const rect = this.dirty.get(idx)!;
      this.dirty.delete(idx);
      const tx = idx % this.tilesX;
      const ty = Math.floor(idx / this.tilesX);
      const tile = this.tileAt(tx, ty);
      if (!tile) continue;
      cb({ tile, tileX: tx * TILE_SIZE, tileY: ty * TILE_SIZE, rect });
    }
  }

  private expandDirty(tx: number, ty: number, x0: number, y0: number, x1: number, y1: number): void {
    const idx = ty * this.tilesX + tx;
    const cur = this.dirty.get(idx);
    if (!cur) {
      this.dirty.set(idx, { x0, y0, x1, y1 });
    } else {
      cur.x0 = Math.min(cur.x0, x0);
      cur.y0 = Math.min(cur.y0, y0);
      cur.x1 = Math.max(cur.x1, x1);
      cur.y1 = Math.max(cur.y1, y1);
    }
  }
}
