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
 * You should have received a copy of the GNU General Public License,
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 *
 * SPDX-License-Identifier: GPL-3.0-only
 */

/**
 * depthBaseline.ts — the document DEPTH-BASELINE GATE, as a dependency-free
 * pure module.
 *
 * The gate is the single authority deciding whether an internal composite /
 * stamp session / paint commit may register a 16-bit master. It reads the
 * DOCUMENT's own asset bit depth (`frame.assetId` -> `assets.get().bitDepth`),
 * exactly the authority the export path uses; a participating layer's format
 * never inflates the product. 16-bit documents register a straight linear
 * rgba16float master; 8-bit documents fall 8-bit only (registering a 16-bit
 * master an 8-bit codec chain cannot honor was the prior refactor's
 * regression).
 *
 * Lives outside `CompositeDispatcher.ts` so that CORE services (painting.ts)
 * and Worker-side code can enforce the same gate without importing the
 * dispatcher's heavy render-graph module graph. Pure so the unit tests pin it
 * without any service wiring.
 */

import { WORKING_GAMUT } from '@opengpex/editor/core/engine/color/gamut';

export interface DepthBaselineGate {
  /** Whether the 16-bit master track is allowed for this document. */
  readonly registerHighDepth: boolean;
  /** The master container when allowed (undefined = 8-bit-only). */
  readonly masterDataFormat: 'rgba16float' | undefined;
  /** The ColorIdentity TRC implied by the gate (linear iff high-depth). */
  readonly trc: 'linear' | 'srgb-trc';
  /** The document's effective baseline bit depth (missing asset = 8). */
  readonly bitDepth: 8 | 16;
}

/**
 * Resolve the gate from the document asset's declared bit depth. Any depth
 * other than exactly 16 (missing asset, future 32, corrupt values) resolves
 * to the 8-bit baseline — the gate fails CLOSED toward the cheaper,
 * always-honorable track, never inflates.
 */
export function resolveDepthBaseline(docBitDepth?: number): DepthBaselineGate {
  const bitDepth: 8 | 16 = docBitDepth === 16 ? 16 : 8;
  return {
    registerHighDepth: bitDepth > 8,
    masterDataFormat: bitDepth > 8 ? 'rgba16float' : undefined,
    trc: bitDepth > 8 ? 'linear' : 'srgb-trc',
    bitDepth,
  };
}

/**
 * The ColorIdentity a gated commit registers for its 16-bit master: the
 * working gamut, linear TRC, 16-bit, f16 container. Kept next to the gate so
 * every registration site (paint commit) and the tests that pin them share
 * one literal source of truth — a repeated-overwrite commit must land here
 * on every stroke.
 */
export const HIGH_DEPTH_MASTER_IDENTITY = {
  gamut: WORKING_GAMUT,
  trc: 'linear',
  bitDepth: 16,
  dataFormat: 'rgba16float',
} as const;
