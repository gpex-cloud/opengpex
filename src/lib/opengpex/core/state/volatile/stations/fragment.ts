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
 * fragment.ts — Engine-neutral volatile preview protocol for the in-flight
 * Clip FRAGMENT scale gesture (peel exchange).
 *
 * This site carries the live magnification preview payload
 * (`Partial<TransformLayer>`: layerId + sourceAssetId + scaleX/scaleY, plus
 * rotationDeg/sourceAngle once the gesture gains rotation) while the user
 * drags a fragment's scale gizmo. The WRITER is the ClipOverlay session
 * transform gesture through the generic `fast.setTransient` (the gesture
 * clears the slot with `null` on end/cancel and after a settle bake); the
 * READER is the render engine's pose-override seam in `RenderController`:
 * it resolves the transient once per tick through {@link fragmentTransformOf}
 * (shape-guarded payload), fingerprints it with {@link fragmentTransformStamp}
 * for the dirty/cache key, and hands the payload to
 * {@link fragmentPoseOverrideOf} (gate + scale slots for one layer) — the
 * seam composes this arm after the straighten arm.
 *
 * Division of responsibility: this module owns the wire contract, the
 * shape guard, and the GESTURE-SIDE gates (layer match, scale validity,
 * post-bake hand-over) — they are peel-domain facts: the exchange id, the
 * bake asset swap, and the payload's own field contract. The render bridge
 * owns only the composition (when and in what priority order this arm is
 * consulted versus the straighten arm). The payload is returned BY
 * REFERENCE when it passes the guard: the stamp consumes its VALUES, but
 * the bridge hands the same object to the resolver per layer, so a reader
 * that rebuilt the object every call would allocate redundantly per tick.
 */

import type { Frame, LayerPoseOverride, TransformLayer } from '@opengpex/editor/core/types';

/** Transient key carrying an in-flight Clip fragment-scale preview payload. */
export const FRAGMENT_TRANSFORM_TRANSIENT_KEY = 'fragmentTransform';

/**
 * Reads the in-flight Clip fragment-scale preview payload from the
 * fast-track transient store, or undefined when no fragment gesture is in
 * flight (or the payload is malformed — readers must never crash on a
 * partial fast-track write). The guard is deliberately shallow: a non-null
 * object whose `layerId` is a string is handed back as-is; field-level
 * validity (numeric scales, matching asset) is the pose-override resolver's
 * policy.
 */
export function fragmentTransformOf(
  transient: Record<string, unknown> | undefined,
): Partial<TransformLayer> | undefined {
  const t = transient?.[FRAGMENT_TRANSFORM_TRANSIENT_KEY] as unknown as
    | Partial<TransformLayer>
    | undefined;
  if (!t || typeof t !== 'object' || typeof t.layerId !== 'string') return undefined;
  return t;
}

/**
 * Serializes the fragment-scale payload into a cache/dirty stamp — a VALUE
 * stamp, not a reference stamp: the gesture writer may rewrite the slot
 * with a fresh object carrying identical fields every pointermove, and only
 * a genuinely changed VALUE may dirty a frame.
 *
 * Layout: `layerId|scaleX|scaleY|sourceAssetId|rotationDeg|sourceAngle`;
 * missing fields render as empty segments. Numeric segments serialize at a
 * fixed precision so trivially-different floats never flense the cache.
 *
 * Lives beside the payload it fingerprints (same discipline as
 * straightenPreviewStamp): a future payload field that must affect
 * dirtiness has to update this serialization in the same file as the
 * payload it reads, or the dirty gate and every cache keyed with the stamp
 * silently go stale. The stamp participates in the content-cache key (the
 * poseKey segment) through the per-tick bundle; the field layout
 * is THIS station's contract.
 */
export function fragmentTransformStamp(payload: Partial<TransformLayer> | undefined): string {
  if (!payload) return '';
  const seg = (n: number | undefined): string => (typeof n === 'number' ? n.toFixed(4) : '');
  return [
    payload.layerId ?? '',
    seg(payload.scaleX),
    seg(payload.scaleY),
    payload.sourceAssetId ?? '',
    seg(payload.rotationDeg),
    seg(payload.sourceAngle),
  ].join('|');
}

/**
 * Resolves the FRAGMENT-SCALE arm of the pose-override protocol: while a
 * peel fragment scale gesture is live, the transformed layer renders with
 * the gesture's scale slots stacked onto its committed transform —
 * `Layer` has no field for them (`Layer.scale` stays
 * deprecated and constantly 1.0), so the preview has nowhere to land
 * except this side channel. Everything else resolves to `undefined` =
 * committed transform.
 *
 * The payload arrives PRE-RESOLVED: the per-tick bundle ({@link
 * fragmentTickOf}) resolves the transient once per tick and hands the
 * payload here, so re-parsing it per layer would be redundant work.
 *
 * Gates, in order:
 *   1. Shape guard — a malformed or absent payload resolves to `undefined`
 *      (the bundle's read already applied {@link fragmentTransformOf};
 *      this keeps the resolver total over any payload).
 *   2. Layer match — the gesture transforms exactly ONE layer (the peel
 *      exchange id); every other layer renders committed.
 *   3. `scaleX` validity — the payload must carry a usable magnification.
 *   4. Hand-over guard — the commit model is bake-on-release: pointer-up
 *      re-rasterizes the layer into a NEW asset in one undoable step. Once
 *      `frame` references that new assetId the magnification is already IN
 *      the pixels, so the preview slots must stand down — without this
 *      gate the scale would apply twice (baked pixels, then live slots).
 */
export function fragmentPoseOverrideOf(
  payload: Partial<TransformLayer> | undefined,
  layerId: string,
  frame: Frame,
): LayerPoseOverride | undefined {
  if (!payload || payload.layerId !== layerId || typeof payload.scaleX !== 'number') return undefined;
  if (payload.sourceAssetId && frame.layers.byId[layerId]?.assetId !== payload.sourceAssetId) return undefined;
  return {
    scale: payload.scaleX,
    scaleY: typeof payload.scaleY === 'number' ? payload.scaleY : payload.scaleX,
    ...(typeof payload.rotationDeg === 'number' && typeof payload.sourceAngle === 'number'
      ? { rotation: payload.rotationDeg, sourceAngle: payload.sourceAngle }
      : {}),
  };
}

/** The per-tick bundle a render bridge needs from this station — see
 * {@link fragmentTickOf}. */
export interface FragmentTick {
  /** Cache/dirty stamp of the live gesture — `''` when not transforming. */
  readonly stamp: string;
  /** Pose override for one layer, `undefined` = committed transform. Bound
   * to THIS tick's payload; consult per layer during scene assembly. */
  readonly poseOverride: (layerId: string, frame: Frame) => LayerPoseOverride | undefined;
}

/**
 * ONE-CALL PER-TICK BUNDLE for the render bridge — the fragment arm's
 * mirror of the straighten station's `straightenTickOf`: everything the
 * bridge needs from this station for a single frame, derived from ONE
 * transient read (parse once here; the pose resolver reuses the payload
 * per layer instead of re-parsing the bag N times).
 *
 * The bridge composes the arms at the call site (straighten first — the
 * gestures are mutually exclusive), so this bundle carries NO priority
 * policy: parse, fingerprint, and a payload-bound resolver only.
 */
export function fragmentTickOf(
  transient: Record<string, unknown> | undefined,
): FragmentTick {
  const payload = fragmentTransformOf(transient);
  return {
    stamp: fragmentTransformStamp(payload),
    poseOverride: (layerId: string, frame: Frame) =>
      fragmentPoseOverrideOf(payload, layerId, frame),
  };
}
