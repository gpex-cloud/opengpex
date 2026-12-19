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
 * offscreenResidents.ts — hosted offscreen render textures (`registry.offscreen`).
 *
 * Manages pooled GPU textures produced by `renderOffscreen` under opaque
 * string ids until a consumer takes ownership (`take`) or discards them
 * (`release`). Hosting this map inside the engine singleton's registry ensures
 * minting and resolution always hit the same table regardless of how many
 * facade instances are constructed.
 *
 * @module core/engine/gpu/registry/offscreenResidents
 */

/** Pooled GPU texture produced by an offscreen composite render. */
export interface OffscreenTexture {
  readonly texture: GPUTexture;
  readonly width: number;
  readonly height: number;
  readonly format: GPUTextureFormat;
}

/** Host callback used to return unclaimed or cleared textures to the pool. */
export interface OffscreenResidentsHost {
  releaseScratchTexture(texture: GPUTexture): void;
}

export class OffscreenResidents {
  private readonly hosted = new Map<string, OffscreenTexture>();
  private seq = 0;

  constructor(private readonly host: OffscreenResidentsHost) {}

  /** Stores an offscreen texture and returns a unique opaque source id. */
  hostTexture(retained: OffscreenTexture): string {
    const sourceId = `offscreen-source:${++this.seq}`;
    this.hosted.set(sourceId, retained);
    return sourceId;
  }

  /** Transfers ownership of a hosted texture out of the map, or returns null
   * if the id is unknown or already taken. */
  take(sourceId: string): OffscreenTexture | null {
    const entry = this.hosted.get(sourceId);
    if (!entry) return null;
    this.hosted.delete(sourceId);
    return entry;
  }

  /** Returns an unclaimed hosted texture back to the pool. Idempotent if the
   * id was already taken or never existed. */
  release(sourceId: string): void {
    const entry = this.hosted.get(sourceId);
    if (!entry) return;
    this.hosted.delete(sourceId);
    this.host.releaseScratchTexture(entry.texture);
  }

  /** Returns all remaining unclaimed offscreen textures to the pool. */
  clear(): void {
    for (const entry of this.hosted.values()) {
      this.host.releaseScratchTexture(entry.texture);
    }
    this.hosted.clear();
  }
}
