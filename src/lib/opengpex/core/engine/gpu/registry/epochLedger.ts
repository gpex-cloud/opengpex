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
 * EpochLedger.ts — the registry's shared per-key epoch + global-version ledger.
 *
 * Two counters, one book:
 *   • per-key `epochs` — how many times a given resident key's CONTENT changed
 *     (genuine re-upload, in-place volatile copy, texture adoption, or an
 *     explicit bump). Consumers resolve one key's epoch to decide "same pixels
 *     as last frame?".
 *   • the global `version` — bumped on EVERY content change across every
 *     family that participates. The composite signature reads exactly this one
 *     number, so any resident pixel change anywhere invalidates the memoized
 *     composite in O(1).
 *
 * The ledger is deliberately family-agnostic and SHARED by the asset and
 * volatile resident families: a committed asset re-upload and a volatile
 * preview bump must invalidate the same composite signature, so they must
 * stamp the same global version. LUTs deliberately do NOT participate — a
 * 1D/3D LUT is upload-once-immutable by contract (deterministic content id ⇒
 * same pixels), so it contributes no epoch traffic and no signature churn.
 *
 * Note what the ledger does NOT track: releasing a resident does NOT bump
 * anything. Epochs persist across individual releases (a re-upload of a
 * previously released id continues its epoch count — the composite signature
 * only ever needs to distinguish CONTENT, and a released key is not
 * composited until it re-uploads, which bumps). Only the wholesale `clear()`
 * (device loss / engine destroy) resets the per-key table and stamps the
 * global version, so every memo keyed on it drops in one stroke.
 *
 * @module core/engine/gpu/registry/epochLedger
 */

export class EpochLedger {
  private readonly epochs = new Map<string, number>();
  private version = 0;

  /** Record one content change for `key`: per-key epoch +1 and the global
   * composite-signature version +1. */
  bump(key: string): void {
    this.epochs.set(key, (this.epochs.get(key) ?? 0) + 1);
    this.version++;
  }

  /** The content-change count for one key (0 = never seen). */
  epochOf(key: string): number {
    return this.epochs.get(key) ?? 0;
  }

  /** The global composite-signature version (the memo key every composite
   * product cache reads). */
  versionOf(): number {
    return this.version;
  }

  /** Wholesale reset (device loss / engine destroy): the per-key table drops
   * and the global version stamps once, invalidating every signature memo. */
  clear(): void {
    this.epochs.clear();
    this.version++;
  }
}
