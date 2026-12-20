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
 * coverageSourceTypes.ts — the type CONTRACT of the `'coverage-source'` GPU
 * session kind: a bare offscreen COVERAGE producer with a readback exit.
 *
 * The clone-composite kind renders stroke coverage AND composites it into a
 * registry-adopted preview accumulator. The CPU-mask retouch consumers
 * (blur/sharpen filter-mask painting, heal) need only the first half: the
 * brush engine's whole-stroke coverage rendered into a session texture whose
 * ALPHA channel they read back ROI-bounded and consume as a CPU weight field.
 * This kind is that producer: no accumulator, no composite pass, no preview
 * publication — the adopted resident is a neutral 1x1 pad so the dispatcher's
 * registry contract stays uniform while the real texture stays session-
 * private. The batch reuses the clone contract's coverage payload verbatim
 * (the business stroke payload the engine maps through the scene translator).
 * Pure type module with zero runtime imports.
 */

import type { CloneCoverageUpdate } from './cloneCompositeTypes';
import type { CoverageSourceSlotInput } from '@opengpex/editor/core/engine/pipeline/graph/build/vectorRenderers/offscreenCoverage';

/** Caller setup payload for `'coverage-source'` sessions (`begin` argument). */
export interface CoverageSourceSetupInput {
  readonly kind: 'coverage-source';
  /** Canvas dims — the coverage texture's exact size. */
  readonly width: number;
  readonly height: number;
}

/** Setup bound to its session `previewId` (received by `createSession`). */
export type CoverageSourceSetup = CoverageSourceSetupInput & { readonly previewId: string };

/**
 * One ordered dispatch. Exactly one of the two members renders:
 *  - `coverage`: the whole-stroke re-render (the payload is the business
 *    stroke payload so far — the sampler is deterministic, so re-rendering
 *    is idempotent and every readback sees the newest state);
 *  - `slots`: one batch of isolated atlas slots (see
 *    {@link CoverageSourceSlotInput}) — zero-filled then drawn per slot, all
 *    on one command encoder, so a flight of many chapters costs exactly one
 *    readback.
 */
export interface CoverageSourceBatch {
  readonly coverage?: CloneCoverageUpdate;
  /**
   * One ATLAS slot per isolated impression (heal chapter supply): each slot
   * is zero-filled, then rendered per slot with a load pass so previously
   * drawn slots survive; the slot input contract itself lives with its
   * producer (`CoverageSourceSlotInput` in
   * `pipeline/graph/build/vectorRenderers/offscreenCoverage`).
   */
  readonly slots?: readonly CoverageSourceSlotInput[];
}

declare module '@opengpex/editor/core/engine/dispatch/SessionedDispatcher' {
  interface GpuSessionKindMap {
    'coverage-source': {
      setup: CoverageSourceSetupInput;
      batch: CoverageSourceBatch;
    };
  }
}
