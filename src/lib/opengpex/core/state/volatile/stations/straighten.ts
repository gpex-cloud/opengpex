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
 * straighten.ts — the live CONTENT TRANSFORM (free-angle straighten) drag
 * protocol. Terminology: the ±90/flip family is the CANVAS TRANSFORM (the
 * whole document coordinate system changes, content rides along); this
 * family keeps the canvas fixed and rotates the content under it.
 *
 * The protocol triangle: the StraightenControl WRITES the transient (angle +
 * pivot per pointermove), the render engine's pose-override seam and the DOM
 * overlays READ it. This module owns the wire contract (the transient key)
 * and the readers both consumer families share — state layer, because the
 * transient store lives here; the geometry math it dispatches to stays in
 * the pure operator layer (downward import only).
 */

import { Matrix3x3 } from '@opengpex/editor/core/geometry/matrix';
import type { Frame, LayerPoseOverride, Point2D, Dimensions } from '@opengpex/editor/core/types';
import { geometry } from '@opengpex/editor/core/geometry';

/** Fast-track transient key carrying the live preview — written by the
 * straighten control, cleared by the straighten command. THE single copy of
 * the key (control, engine seam and overlays all import it from here). */
export const STRAIGHTEN_TRANSIENT_KEY = 'straighten';

/** Wire contract of the in-flight content-transform drag transient.
 *
 * Content transform is a committed materialization operation: the angle shown
 * while dragging has NO persistent field anywhere. During the drag it lives
 * only in this transient and reaches the renderer through the
 * `getLayerPoseOverride` seam as a per-layer pivot rotation; on release the
 * angle is materialized into the pose records about the same pivot and this
 * transient is cleared — preview and materialization are two consumers of
 * the same pivot map, so the pixels never move at the hand-over.
 */
export interface StraightenPreviewPayload {
  /** Free rotation angle in degrees (clockwise-positive, y-down convention). */
  thetaDeg: number;
  /** The rotation pivot, TOP-LEFT-origin canvas coordinates (effective clip
   * rect center — see getStraightenPivot for the selection rule). */
  pivot: Point2D;
}

/**
 * Reads the live content-transform drag transient and returns the preview
 * pose for ONE layer, or undefined when no straighten drag is in flight
 * (or the payload is malformed — overlays must never crash on a partial
 * fast-track write). This is the DOM-side twin of the engine's
 * pose-override seam: both sides call rotatePoseAboutPivot with the same
 * payload, so outlines track the preview pixels exactly.
 */
export function straightenPreviewPose(
  transient: Record<string, unknown> | undefined,
  layer: { cx: number; cy: number; rotation: number },
  canvas: Dimensions,
): { cx: number; cy: number; rotation: number } | undefined {
  const t = transient?.[STRAIGHTEN_TRANSIENT_KEY] as Partial<StraightenPreviewPayload> | undefined;
  if (!t || typeof t.thetaDeg !== 'number' || !t.pivot
    || typeof t.pivot.x !== 'number' || typeof t.pivot.y !== 'number') return undefined;
  return geometry.transform.rotatePoseAboutPivot(layer, t.pivot, canvas, t.thetaDeg);
}

/**
 * Reads the raw live content-transform drag payload (angle + pivot), or
 * undefined when no straighten drag is in flight (or the payload is
 * malformed). For consumers that need the ANGLE itself — e.g. an overlay
 * feeding the committed selection polygon through the same rotate primitive
 * the materializer uses — rather than a per-point or per-pose map.
 */
export function straightenPreviewRotation(
  transient: Record<string, unknown> | undefined,
): StraightenPreviewPayload | undefined {
  const t = transient?.[STRAIGHTEN_TRANSIENT_KEY] as Partial<StraightenPreviewPayload> | undefined;
  if (!t || typeof t.thetaDeg !== 'number' || !t.pivot
    || typeof t.pivot.x !== 'number' || typeof t.pivot.y !== 'number') return undefined;
  return { thetaDeg: t.thetaDeg, pivot: t.pivot };
}

/**
 * Serializes the straighten preview into a cache/dirty stamp — a changed
 * angle or pivot must never be served from a memo keyed without it.
 *
 * Lives beside the payload it fingerprints: a future field that must affect
 * dirtiness (a new drag axis, a changed rotation origin) has to update this
 * serialization in the same file as the payload it reads, or the render
 * gate and every cache keyed with the stamp silently go stale. Consumers
 * (the render bridge's per-tick dirty gate, scene-content cache keys) only
 * ever compare the string; the field layout is this station's contract.
 */
export function straightenPreviewStamp(
  s: StraightenPreviewPayload | undefined,
): string {
  return s ? `${s.thetaDeg.toFixed(4)}@${s.pivot.x.toFixed(2)},${s.pivot.y.toFixed(2)}` : '';
}

/**
 * Resolves the STRAIGHTEN arm of the render bridge's pose-override seam:
 * while a drag with a non-zero angle is live, EVERY layer renders with its
 * committed pose rotated about the frozen pivot — content rotation turns
 * the whole drawing, so every layer is hit. The rotation uses exactly the
 * expressions the release materialization applies to the records (same
 * pivot map, same `rotatePoseAboutPivot` the DOM overlays call), so
 * preview pixels == materialized pixels by construction and the hand-over
 * cannot shift a pixel. No drag, a still-zero angle (rotation by 0° is
 * identity), or a layer missing from the frame resolves to `undefined` =
 * committed pose.
 *
 * Takes the ALREADY-RESOLVED payload (not the transient bag): the render
 * bridge reads the transient once per tick anyway — the same payload feeds
 * the dirty stamp — so re-parsing here would be redundant work per layer.
 */
export function straightenPoseOverrideOf(
  payload: StraightenPreviewPayload | undefined,
  layerId: string,
  frame: Frame,
): LayerPoseOverride | undefined {
  if (!payload || !payload.thetaDeg) return undefined;
  const layer = frame.layers.byId[layerId];
  if (!layer) return undefined;
  return geometry.transform.rotatePoseAboutPivot(layer, payload.pivot, frame.canvas, payload.thetaDeg);
}

/** The per-tick bundle a render bridge needs from this station — see
 * {@link straightenTickOf}. */
export interface StraightenTick {
  /** Cache/dirty stamp of the live drag — `''` when not dragging. */
  readonly stamp: string;
  /** Pose override for one layer, `undefined` = committed pose. Bound to
   * THIS tick's payload; consult per layer during scene assembly. */
  readonly poseOverride: (layerId: string, frame: Frame) => LayerPoseOverride | undefined;
}

/**
 * ONE-CALL PER-TICK BUNDLE for the render bridge: everything it needs from
 * this station for a single frame, derived from ONE transient read.
 *
 * Before this bundle the bridge had to know three station functions and
 * thread their intermediate (the resolved payload) from the dirty gate to
 * the pose seam itself — station internals leaking into bridge code. The
 * bundle makes the resolve-once-per-tick contract EXPLICIT at the type
 * level: parse once here, hand out the stamp and a payload-bound pose
 * resolver; the bridge's remaining job is only comparing stamps and
 * composing this arm into its priority chain.
 *
 * The allocation (one object + one closure per tick) is negligible next to
 * the merged-frame work the same tick already performs.
 */
export function straightenTickOf(
  transient: Record<string, unknown> | undefined,
): StraightenTick {
  const payload = straightenPreviewRotation(transient);
  return {
    stamp: straightenPreviewStamp(payload),
    poseOverride: (layerId: string, frame: Frame) =>
      straightenPoseOverrideOf(payload, layerId, frame),
  };
}

/**
 * Reads the live content-transform drag transient and returns a map for
 * CANVAS-LOCAL points (top-left-origin space: pen work-path drafts, rubber
 * tips — anything that is not a layer pose), or undefined when no straighten
 * drag is in flight. Same payload contract and validation as
 * straightenPreviewPose.
 */
export function straightenPreviewPointMap(
  transient: Record<string, unknown> | undefined,
): ((p: Point2D) => Point2D) | undefined {
  const t = transient?.[STRAIGHTEN_TRANSIENT_KEY] as Partial<StraightenPreviewPayload> | undefined;
  if (!t || typeof t.thetaDeg !== 'number' || !t.pivot
    || typeof t.pivot.x !== 'number' || typeof t.pivot.y !== 'number') return undefined;
  const O = Matrix3x3.rotate(t.thetaDeg);
  const P = t.pivot;
  return (p: Point2D) => ({
    x: P.x + (p.x - P.x) * O.a + (p.y - P.y) * O.c,
    y: P.y + (p.x - P.x) * O.b + (p.y - P.y) * O.d,
  });
}

/**
 * The pivot a CONTENT TRANSFORM turns about: the center of the effective
 * clip rectangle. This is a PRODUCT RULE, not math — the Re-Canvas box rests
 * at an over-scan default (larger than the canvas, anchored to one corner)
 * even when the user never touched cropping; that resting box is NOT a crop
 * and must not pull the pivot off the canvas center. Only a box contained
 * within the canvas bounds counts as an effective crop ("rotate about the
 * output center" invariant); anything else falls back to the canvas center.
 * (Business policy therefore lives in the straighten domain module, not in
 * the pure operator layer.)
 */
export function getStraightenPivot(frame: Frame): Point2D {
  const rect = frame.canvasClipBox?.rect;
  if (
    rect &&
    rect.x >= 0 &&
    rect.y >= 0 &&
    rect.x + rect.w <= frame.canvas.w &&
    rect.y + rect.h <= frame.canvas.h
  ) {
    return { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 };
  }
  return { x: frame.canvas.w / 2, y: frame.canvas.h / 2 };
}
