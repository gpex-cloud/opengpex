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
 * sampledStampTypes.ts — the type CONTRACT of the `'sampled-stamp'` GPU
 * session kind: the item/batch/setup shapes plus the `declare module`
 * augmentation that hosts the kind in SessionedDispatcher's
 * `GpuSessionKindMap`. Pure type module with zero runtime imports —
 * callers consume the shapes through the dispatcher's derived aliases;
 * the hardware half lives in the sibling SampledStampRunner.ts.
 */

import type { GpuConfinementMask } from '@opengpex/editor/core/engine/dispatch/SessionedDispatcher';

/** One ordered stamp in canvas coordinates for the `'sampled-stamp'` runner. */
export interface SampledStampItem {
  readonly cx: number;
  readonly cy: number;
  readonly srcX: number;
  readonly srcY: number;
  readonly radius: number;
  readonly hardness: number;
}

/** Ordered stamp batch passed to `submitBatch`. */
export type SampledStampBatch = readonly SampledStampItem[];

/** Caller setup payload for `'sampled-stamp'` sessions (`begin` argument). */
export interface SampledStampSetupInput {
  readonly kind: 'sampled-stamp';
  readonly width: number;
  readonly height: number;
  readonly tipFootprint?: Float32Array;
  readonly confinementMask?: GpuConfinementMask;
}

/** Setup bound to its session `previewId` (received by `createSession`). */
export type SampledStampSetup = SampledStampSetupInput & { readonly previewId: string };

declare module '@opengpex/editor/core/engine/dispatch/SessionedDispatcher' {
  interface GpuSessionKindMap {
    'sampled-stamp': {
      setup: SampledStampSetupInput;
      batch: SampledStampBatch;
    };
  }
}
