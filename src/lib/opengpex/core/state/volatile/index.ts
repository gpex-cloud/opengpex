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
 * Volatile fast-track — cohesive module (single sole entry point).
 *
 * The Volatile fast-track is the zero-latency override channel for 60/120fps
 * interactions (drag / brush / viewport roaming write into `volatileRef` without
 * triggering React re-renders or Undo snapshots; the commit lands in Redux only
 * on release). Its full implementation lives here, layered as:
 *
 *   - Producer  (useVolatileState.ts) — owns volatileRef + atomic handles
 *   - Merge/SSOT (merge.ts)           — the single "volatile draft + state → latest" fusion
 *   - Consumer  (useFastSync.ts)      — per-frame ticker hooks that drive overlays
 *
 * Station layering (`stations/`): feature-owned wire contracts over the
 * transient bag/mailbox — one file per feature (straighten, fragment,
 * vector, filter). Usage invariants:
 *
 *   1. Writes go through the facade / generic `fast.setTransient` — never
 *      touch the transient bag directly from plugins.
 *   2. The engine bridge consumes ONLY the aggregate readers exported here —
 *      never station files.
 *   3. No module-global state — every channel's data lives inside the
 *      caller's `VolatileState` (reset/teardown inherits for free).
 *
 * The `facade` (actions.fast.*) is assembled inside `useEditorStore` via
 * `createFastFacade`.
 */

import type { VolatileState } from './types';
import { vectorPreviewOf } from './stations/vector';
import { rasterPreviewOf } from './stations/raster';
import { filterTickOf, type FilterHint } from './stations/filter';
export type { FilterHint } from './stations/filter';
import { maskTintTickOf } from './stations/maskTint';
import type { VectorPreviewPayload } from './stations/vector';
import type { RasterPreviewPayload } from './stations/raster';
import type { MaskTintTick } from './stations/maskTint';

export { useVolatileState, INITIAL_VOLATILE } from './useVolatileState';
export { createFastFacade } from './facade';
export type { FastFacadeDeps } from './facade';
export {
  getCompositeKey,
  mergeLayerDraft,
  mergeFrameDraft,
  mergeCamera,
  mergeFrameSnapshot,
} from './merge';
export {
  useFastSync,
  useFastRectSync,
  useFastAnchorSync,
  useFastMatrixSync,
  useFastSvgGroupSync,
  useFastMarchingAntsSync,
} from './useFastSync';
export type { MatrixRect } from './useFastSync';
export { useMaskTintActive, useAnyMaskTintActive } from './useMaskTint';
export type { VolatileState, VolatileInteraction, VolatileStateHandle } from './types';
export { VECTOR_TRANSIENT_KEY } from './stations/vector';
export type { VectorPreviewPayload } from './stations/vector';
export { vectorPreviewOf } from './stations/vector';
export {
  RASTER_PREVIEW_TRANSIENT_KEY,
  RASTER_PREVIEW_ID_PREFIX,
  createRasterPreviewId,
  rasterPreviewOf,
  isRasterPreviewLanded,
} from './stations/raster';
export type {
  RasterPreviewPayload,
  RasterPreviewSource,
  RasterPreviewEncoding,
  RasterPreviewHandover,
  RasterPreviewDirtyRect,
} from './stations/raster';
export {
  straightenPreviewRotation,
  straightenPreviewStamp,
  straightenPoseOverrideOf,
  straightenTickOf,
  type StraightenPreviewPayload,
  type StraightenTick,
} from './stations/straighten';
export {
  fragmentTransformOf,
  fragmentTransformStamp,
  fragmentPoseOverrideOf,
  fragmentTickOf,
  type FragmentTick,
} from './stations/fragment';
export { filterTickOf } from './stations/filter';
export {
  maskTintTickOf,
  isMaskTintActive,
  isMaskTintTargetActive,
  isAnyMaskTintActive,
  isAnyMaskTintTargetActive,
  maskTintCompositeKey,
} from './stations/maskTint';
export type { MaskTintTick } from './stations/maskTint';

/**
 * The volatile family's aggregate per-tick bundle — ONE call
 * ({@link volatileTickOf}) yields everything the engine bridge consumes from
 * the preview stations for a single frame. Each member is the exact product
 * of its station reader, forwarded by reference with zero transformation, so
 * every station's own semantics ride through untouched:
 *
 *   - `vectorPreview` / `rasterPreview` — payload objects handed back BY
 *     REFERENCE (the writers replace them per move / per published flush, so
 *     reference identity IS the per-tick change signal);
 *   - `filter` — the station's `RenderHints` bundle (the drag flag value plus
 *     the consume-once stroke-rect closure capturing THIS call's volatile;
 *     the hints object itself is rebuilt fresh every call and must never be
 *     diffed as a whole);
 *   - `maskTint` — the gate members the writers replace per write (fresh
 *     record per pin toggle, fresh target per preview flip), so their object
 *     identity tracks every gate flip including the release frame.
 *
 * The bundle is a COMPOSITION seam, not a new wire: it adds no state, no
 * writes and no judgment — consumers that need a single station's product
 * keep calling that station's reader directly.
 */
export interface VolatileTickBundle {
  /** `vectorPreviewOf`'s product (reference-identity token). */
  readonly vectorPreview: VectorPreviewPayload | undefined;
  /** `rasterPreviewOf`'s product (reference-identity token). */
  readonly rasterPreview: RasterPreviewPayload | undefined;
  /** `filterTickOf`'s product (rebuilt per call — diff its FIELDS, never it). */
  readonly filterHint: FilterHint;
  /** `maskTintTickOf`'s product (both members reference-diffed per write). */
  readonly maskTint: MaskTintTick;
}

/**
 * Reads ALL preview-station products for one frame in a single call: the
 * aggregate consumer seam for bridges that consume the whole volatile family
 * per tick (the render bridge's dirty gate). Pure forwarding over the four
 * station readers above — each member keeps its reader's exact return value,
 * by reference, with no re-reading, caching or transformation.
 */
export function volatileTickOf(volatile: VolatileState): VolatileTickBundle {
  return {
    vectorPreview: vectorPreviewOf(volatile.transient),
    rasterPreview: rasterPreviewOf(volatile.transient),
    filterHint: filterTickOf(volatile),
    maskTint: maskTintTickOf(volatile.transient),
  };
}
