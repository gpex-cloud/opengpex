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
 * cloneCompositeTypes.ts — the type CONTRACT of the `'clone-composite'` GPU
 * session kind: the setup/batch shapes plus the `declare module` augmentation
 * that hosts the kind in SessionedDispatcher's `GpuSessionKindMap`. The
 * batch carries the stroke payload in its BUSINESS form (the exact shape the
 * live preview carries) — the engine maps it through the scene translator's
 * data-level functions and renders it via the built-in brush strategies, so
 * a coverage stroke is byte-identical to what the same payload paints on the
 * layer path. Pure type module with zero runtime imports — callers consume
 * the shapes through the dispatcher's derived aliases; the hardware half
 * lives in the sibling CloneCompositeRunner.ts.
 */

import type { DabStrokeData, StrokeData } from '@opengpex/editor/core/types';
import type {
  GpuConfinementMask,
  GpuIntRect,
} from '@opengpex/editor/core/engine/dispatch/SessionedDispatcher';

/**
 * One coverage update: the stroke payload so far (the session re-sends the
 * WHOLE payload each dispatch — the sampler is deterministic, so the coverage
 * texture is a pure function of it), in its business form with the logical
 * extent it was collected against.
 */
export type CloneCoverageUpdate =
  | { readonly kind: 'stroke'; readonly data: StrokeData; readonly width: number; readonly height: number }
  | { readonly kind: 'dab'; readonly data: DabStrokeData; readonly width: number; readonly height: number };

/**
 * One ordered dispatch: the coverage update to re-render (absent on a dispatch
 * that only re-composites — today every dispatch carries it), the canvas-space
 * composite domain (the stroke's dirty rect), and the stroke-fixed INTEGER
 * source offset the composite samples by.
 */
export interface CloneCompositeBatch {
  readonly coverage?: CloneCoverageUpdate;
  readonly dirtyRect?: GpuIntRect;
  readonly srcOffset: { readonly x: number; readonly y: number };
}

/** Caller setup payload for `'clone-composite'` sessions (`begin` argument). */
export interface CloneCompositeSetupInput {
  readonly kind: 'clone-composite';
  readonly width: number;
  readonly height: number;
  readonly confinementMask?: GpuConfinementMask;
}

/** Setup bound to its session `previewId` (received by `createSession`). */
export type CloneCompositeSetup = CloneCompositeSetupInput & { readonly previewId: string };

declare module '@opengpex/editor/core/engine/dispatch/SessionedDispatcher' {
  interface GpuSessionKindMap {
    'clone-composite': {
      setup: CloneCompositeSetupInput;
      batch: CloneCompositeBatch;
    };
  }
}
