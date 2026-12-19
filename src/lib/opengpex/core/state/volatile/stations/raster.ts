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
 * raster.ts — Engine-neutral volatile preview protocol for in-flight
 * PIXEL-STAMP retouch gestures (heal / clone), whose live stroke reaches the
 * GPU RenderGraph as a transient sibling raster layer while the gesture runs.
 *
 * Two source variants share one payload wire (a discriminated union):
 *   • `canvas` — the session's live stroke accumulates into an sRGB
 *     `OffscreenCanvas` (the heal path); `RenderController` hands the canvas
 *     to the engine's resident-asset seam (a namespaced-handle texture that
 *     is sub-rect updated per flush).
 *   • `gpu-texture` — the session's live stroke accumulates DIRECTLY on the
 *     GPU into a working-linear rgba16float accumulation texture hosted by
 *     the engine's volatile clone-stroke runtime (the clone path); the
 *     texture is registered in the resident-asset map under the SAME
 *     namespaced handle, so the render bridge has nothing to upload — every
 *     stamp dispatch bumps the handle's asset epoch and the composite
 *     refreshes.
 *
 * The tool writes an ephemeral {@link RasterPreviewPayload} into
 * `volatile.transient` under {@link RASTER_PREVIEW_TRANSIENT_KEY} (through
 * the generic `fast.setTransient` channel — the straighten/vector
 * discipline); `RenderController` reads it once per tick, syncs the payload's
 * source into the resident-asset seam (canvas uploads; gpu-texture is a
 * no-op), and forwards the payload to `SceneAssembler.composeView`, which
 * inserts the assembled full-canvas raster `LayerNode` at the requested
 * z-order without invalidating `SceneContentCache` or dispatching to Redux
 * `frame.layers`.
 *
 * HANDOVER (zero-flash commit boundary): the payload carries how the gesture
 * will land, and the render bridge drops the preview in the exact frame the
 * committed result first renders:
 *   - `new-layer` — the gesture pre-allocates the FINAL layer id at stroke
 *     start, so once `frame.layers.byId[layerId]` exists the real layer
 *     renders this exact frame and the preview retires (the vector station's
 *     same id-presence guard);
 *   - `overwrite` — the gesture snapshots the reused layer's `assetId` at
 *     stroke start, so once the current `byId[targetLayerId].assetId` differs
 *     the baked product renders this exact frame. A missing target layer
 *     (deleted mid-gesture) also retires — a stale preview over a ghost
 *     anchor is never correct.
 * The payload intentionally OUTLIVES the pointer-up: the session keeps
 * publishing until the bake lands, and the tool clears the slot only after
 * commit resolves (plus one rAF). Whichever of "guard fired" or "slot
 * cleared" the render bridge sees first retires the preview; both are
 * idempotent, and the in-between orderings are all flash-free because the
 * guard compares against the SAME frame the new content renders in.
 */

import type { GamutId, LayerBlendMode } from '@opengpex/editor/core/types';

/** Transient key carrying an in-flight pixel-stamp raster preview. */
export const RASTER_PREVIEW_TRANSIENT_KEY = 'raster';

/**
 * Resident-texture id namespace for volatile preview textures. Real
 * asset ids are content hashes / deferred ids, so this prefix can never
 * collide with a committed asset; the engine's asset registry resolves the
 * id like any ordinary resident texture (the "lookaside" is the registry
 * map itself — preview entries are first-class entries with their own
 * per-flush epoch bumps).
 */
export const RASTER_PREVIEW_ID_PREFIX = 'volatile-raster-preview';

/**
 * Mints one unique namespaced preview id. The SINGLE minting authority
 * for every preview gesture (the canvas seam's render-bridge uploads and the
 * gpu-texture seam's engine-side accumulation host both key on it), so the
 * per-gesture counter can never collide across the two variants. Called once
 * per gesture start.
 */
let nextPreviewGestureId = 1;
export function createRasterPreviewId(): string {
  return `${RASTER_PREVIEW_ID_PREFIX}:${nextPreviewGestureId++}`;
}

/**
 * Where one payload's live pixels live — the discriminated union behind the
 * two preview variants:
 *   • `canvas` — the session's sRGB `OffscreenCanvas` (same object for the
 *     gesture); the render bridge uploads/sub-rect-updates it per flush.
 *   • `gpu-texture` — the session accumulates on the GPU; the engine's
 *     volatile clone-stroke runtime already hosts the accumulation texture
 *     in the resident-asset map under the payload's own id, so there is
 *     nothing for the render bridge to upload (per-dispatch epoch bumps keep
 *     the composite fresh).
 */
export type RasterPreviewSource =
  | { readonly kind: 'canvas'; readonly sourceCanvas: OffscreenCanvas }
  | { readonly kind: 'gpu-texture' };

/**
 * The preview surface's color identity, as declared by the stroke session's
 * encoding getter. The session's producer writes pixels into exactly this
 * encoding, and every consumer — the commit path's decode and the preview
 * node's GPU sampling tags — must agree with it rather than hard-code its own
 * assumption:
 *   • `srgb-trc` — a canvas variant: the flush encodes working-linear buffer
 *     pixels into sRGB transfer-curve bytes in `gamut` chromaticities.
 *   • `linear` — a gpu-texture variant: the accumulation texture holds
 *     working-gamut LINEAR light directly (`gamut` names the working gamut,
 *     so the preview node's gamut→working conversion is the identity).
 */
export interface RasterPreviewEncoding {
  readonly trc: 'srgb-trc' | 'linear';
  readonly gamut: GamutId;
}

/**
 * How the in-flight gesture will land on pointer-up — the render bridge's
 * retirement criterion. See the module doc for the two-branch contract.
 */
export type RasterPreviewHandover =
  | { readonly kind: 'insert'; readonly layerId: string }
  | { readonly kind: 'overwrite'; readonly baselineAssetId: string };

/** Canvas-pixel-space dirty rect carried by one preview payload. */
export interface RasterPreviewDirtyRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/**
 * Payload for the in-flight pixel-stamp raster preview transient slot. The
 * writer REBUILDS this object on every published flush (per-flush dirty rect
 * + version), so payload identity is the render bridge's per-tick dirty
 * signal — the same reference-identity discipline as the vector station.
 */
export interface RasterPreviewPayload {
  /** Owning frame — a payload for another frame is invisible to this one. */
  readonly frameId: string;
  /**
   * Namespaced resident-texture id for this gesture (prefix
   * {@link RASTER_PREVIEW_ID_PREFIX}). Unique per gesture, stable within
   * it: the engine keys the live texture and its per-flush epoch by it.
   */
  readonly previewId: string;
  /** Where the live pixels live (the canvas upload vs the resident texture). */
  readonly source: RasterPreviewSource;
  /** Preview pixel dims (the texture's size and the node's quad size). */
  readonly width: number;
  readonly height: number;
  /** Monotonic per-gesture counter (the session's flush version). */
  readonly version: number;
  /**
   * Canvas-space union rect of the flushes this payload carries, or
   * undefined on the FIRST publish (the engine then uploads the full canvas
   * while creating the texture).
   */
  readonly dirtyRect?: RasterPreviewDirtyRect;
  /** The committed target's layer id (minted at stroke start for new layers). */
  readonly targetLayerId: string;
  /**
   * Z-order anchor: insert the preview node right after this layer id
   * (bottom→top order = directly above the anchor). For a new-layer gesture
   * the anchor IS the not-yet-existing final layer id, which resolves to a
   * stack-top insertion — exactly where the default commit placement lands.
   */
  readonly anchorLayerId: string;
  /**
   * Blend/opacity inheritance: `normal` (source-over) / 1 for a new-layer
   * gesture (the committed sibling's semantics); the reused layer's own
   * values for an overwrite gesture (known approximation for blend ≠ normal
   * or opacity < 1 — the over operator's associativity holds only for the
   * normal mode, so preview-vs-commit can differ there; documented boundary,
   * not a bug).
   */
  readonly blendMode: LayerBlendMode;
  readonly opacity: number;
  /** The retirement criterion (see the module doc + the guard below). */
  readonly handover: RasterPreviewHandover;
  /** The session's preview encoding authority (see {@link RasterPreviewEncoding}). */
  readonly encoding: RasterPreviewEncoding;
}

/**
 * Reads the in-flight pixel-stamp raster preview payload from the fast-track
 * transient store, or undefined when no preview is in flight (or the payload
 * is malformed — readers must never crash on a partial fast-track write,
 * including the `null` clear write). This is the engine-side reader over the
 * same slot the tool writes; consumers on both sides take the payload from
 * this module so the wire contract stays single-sourced. The payload is
 * returned BY REFERENCE when it passes the shape guard: the render bridge's
 * dirty check compares consecutive reads for identity, so a reader that
 * rebuilt the object every call would dirty every frame.
 */
export function rasterPreviewOf(
  transient: Record<string, Record<string, unknown>> | undefined,
): RasterPreviewPayload | undefined {
  const t = transient?.[RASTER_PREVIEW_TRANSIENT_KEY] as unknown as
    | RasterPreviewPayload
    | undefined;
  if (
    !t ||
    typeof t !== 'object' ||
    typeof t.frameId !== 'string' ||
    typeof t.previewId !== 'string' ||
    !t.source ||
    typeof t.source !== 'object' ||
    // The union's shape: a canvas variant carries its canvas; a gpu-texture
    // variant is bare (the resident texture lives under the id).
    (t.source.kind !== 'canvas' && t.source.kind !== 'gpu-texture') ||
    (t.source.kind === 'canvas' &&
      (!t.source.sourceCanvas || typeof t.source.sourceCanvas !== 'object')) ||
    typeof t.width !== 'number' ||
    typeof t.height !== 'number' ||
    typeof t.version !== 'number' ||
    typeof t.targetLayerId !== 'string' ||
    typeof t.anchorLayerId !== 'string' ||
    !t.handover ||
    typeof t.handover !== 'object' ||
    !t.encoding ||
    typeof t.encoding !== 'object'
  ) {
    return undefined;
  }
  return t;
}

/**
 * Pure commit-landing judge: given the current frame's layer table, returns
 * true once the committed product has landed in `byId` so the preview
 * retires on the exact same frame the baked result renders.
 */
export function isRasterPreviewLanded(
  payload: RasterPreviewPayload,
  byId: Record<string, { assetId?: string } | undefined>,
): boolean {
  if (payload.handover.kind === 'insert') {
    return !!byId[payload.handover.layerId];
  }
  const layer = byId[payload.targetLayerId];
  return !layer || layer.assetId !== payload.handover.baselineAssetId;
}
