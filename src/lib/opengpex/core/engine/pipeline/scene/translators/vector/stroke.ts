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
 * translators/vector/stroke — the `stroke` strategy translator (vector brush):
 * packs a stroke's trajectory into the `Pt` point stream the extrude compute
 * reads, maps payloads to {@link StrokeParams}, and owns the packed-stream
 * change fingerprint (the composite-once cache key lane). Also hosts the
 * incremental live-preview pack cache — a module-level singleton keyed by
 * layer id, so the whole app shares ONE cache instance.
 *
 * @module core/engine/pipeline/scene/translators/vector/stroke
 */

import type { Layer, StrokeData, GamutId } from '@opengpex/editor/core/types';
import { toWorkingLinearRgba } from '@opengpex/editor/core/color';
import type { LayerSource, StrokeParams } from '../../Scene';

// ─── stroke → point stream (vector brush) ───────────────────────────────────

/** Float32 lanes per packed point: [x, y, width, _pad] (mirrors the WGSL `Pt`). */
const FLOATS_PER_POINT = 4;

/**
 * Re-base a stroke's box-local geometry into the PARENT layer's local space.
 *
 * A committed `StrokeData` stores its trajectory and frozen selection snapshot
 * relative to its OWN box (`StrokeData.box`, in layer-local coordinates — i.e.
 * offsets from the layer bounding's top-left). The same shift applies to the
 * trajectory and to the confinement rings, keeping the pairing invariant
 * (points and snapshot land in ONE coordinate frame).
 */
function strokeBoxToLayerOffset(strokeBox: {
  readonly x: number;
  readonly y: number;
}): { readonly dx: number; readonly dy: number } {
  return { dx: strokeBox.x, dy: strokeBox.y };
}

const INITIAL_PACK_CAPACITY_POINTS = 256;

interface IncrementalPackEntry {
  buf: Float32Array;
  packedSolidified: number;
  size: number;
}

const incrementalPackCache = new Map<string, IncrementalPackEntry>();

function packPointRange(
  dst: Float32Array,
  src: StrokeData['points'],
  start: number,
  end: number,
  size: number,
  dx: number,
  dy: number,
): void {
  for (let i = start; i < end; i++) {
    const p = src[i];
    const base = i * FLOATS_PER_POINT;
    dst[base + 0] = p.x + dx;
    dst[base + 1] = p.y + dy;
    dst[base + 2] = size * p.pressure;
    dst[base + 3] = p.alpha ?? 1;
  }
}

/** Pack one stroke's trajectory into the `Pt` stream the extrude compute reads. */
function packStrokePoints(
  layerId: string,
  data: StrokeData,
  dx: number,
  dy: number,
): { readonly points: Float32Array; readonly pointCount: number } {
  const pointCount = data.points.length;

  // Incremental live-preview path: only pack newly solidified points and the
  // bounded dynamic tail into a growable per-layer Float32Array.
  if (data.solidifiedCount !== undefined && dx === 0 && dy === 0) {
    const solidified = Math.min(data.solidifiedCount, pointCount);
    let entry = incrementalPackCache.get(layerId);
    const neededFloats = pointCount * FLOATS_PER_POINT;
    if (!entry) {
      const cap = Math.max(INITIAL_PACK_CAPACITY_POINTS * FLOATS_PER_POINT, neededFloats);
      entry = { buf: new Float32Array(cap), packedSolidified: 0, size: data.size };
      if (incrementalPackCache.size > 4) {
        const oldestKey = incrementalPackCache.keys().next().value;
        if (oldestKey !== undefined) incrementalPackCache.delete(oldestKey);
      }
      incrementalPackCache.set(layerId, entry);
    } else if (entry.size !== data.size || solidified < entry.packedSolidified) {
      entry.packedSolidified = 0;
      entry.size = data.size;
    }

    if (neededFloats > entry.buf.length) {
      let nextCap = entry.buf.length;
      while (nextCap < neededFloats) nextCap *= 2;
      const grown = new Float32Array(nextCap);
      grown.set(entry.buf.subarray(0, entry.packedSolidified * FLOATS_PER_POINT));
      entry.buf = grown;
    }

    if (solidified > entry.packedSolidified) {
      packPointRange(entry.buf, data.points, entry.packedSolidified, solidified, data.size, 0, 0);
      entry.packedSolidified = solidified;
    }
    packPointRange(entry.buf, data.points, entry.packedSolidified, pointCount, data.size, 0, 0);

    return {
      points: entry.buf.subarray(0, neededFloats),
      pointCount,
    };
  }

  const points = new Float32Array(pointCount * FLOATS_PER_POINT);
  packPointRange(points, data.points, 0, pointCount, data.size, dx, dy);
  return { points, pointCount };
}

/**
 * Map a logic-brush layer to a `vector` {@link LayerSource} (`renderer: 'stroke'`),
 * or `undefined` if the layer carries no stroke payload.
 *
 * A collection layer (`Layer.crafts.strokes`) maps EVERY stroke to its own
 * {@link StrokeParams}: each stroke extrudes and draws separately, but they all
 * render into the layer's ONE shared transient (the strokes composite into each
 * other inside the layer, then the layer composites once). The in-drag payload
 * (`strokeData`, the gesture layer's live trajectory) maps as a one-element
 * collection; its points are canvas coordinates, so the box offset is zero.
 *
 * `workingSpace` is the document compositing gamut (always `WORKING_GAMUT`,
 * ProPhoto RGB — see `SceneAssembler` invariant). `width`/`height` are read from the
 * layer's BOUNDING box (`layer.bounding.w/h`): they become the `LayerNode.width/height`
 * the compositor places the quad at, and the StrokeRenderer's vertex shader divides the
 * logical-pixel trajectory by them to reach NDC (see {@link StrokeParams.width}).
 */
export function strokeToVectorSource(
  layer: Layer,
  workingSpace: GamutId,
): LayerSource | undefined {
  if (layer.type !== 'vector') return undefined;
  const strokesData: readonly StrokeData[] | undefined = layer.crafts?.strokes ?? (layer.crafts?.strokeData ? [layer.crafts.strokeData] : undefined);
  if (!strokesData || strokesData.length === 0) return undefined;

  const w = Math.max(1, layer.bounding?.w ?? 0);
  const h = Math.max(1, layer.bounding?.h ?? 0);
  return {
    kind: 'vector',
    renderer: 'stroke',
    strokes: strokesData.map((data) =>
      strokeDataToStrokeParams(data, w, h, workingSpace, layer.id),
    ),
  };
}

/**
 * Map ONE stroke payload to its engine {@link StrokeParams}, at the data
 * level (no Layer wrapper) — the shared mapping the layer translator and the
 * offscreen coverage sessions both consume, so a coverage stroke renders with
 * byte-identical params the layer path would produce.
 *
 * `width`/`height` are the payload's bounding extent in logical px (the
 * renderer's NDC basis). `layerId` keys the incremental live-preview pack
 * cache; omit it for one-shot mappings (coverage sessions, bakes) which pack
 * the full stream fresh every call.
 */
export function strokeDataToStrokeParams(
  data: StrokeData,
  width: number,
  height: number,
  workingSpace: GamutId,
  layerId?: string,
): StrokeParams {
  // Straight-alpha working-gamut linear rgba (never premultiplied here — the
  // StrokeRenderer emits STRAIGHT alpha and the shared drawLayer tail applies
  // layer.opacity / blend downstream).
  const color = toWorkingLinearRgba(data.color, workingSpace);
  // Legacy strokes carry no box (points were layer-local).
  const { dx, dy } = data.box
    ? strokeBoxToLayerOffset(data.box)
    : { dx: 0, dy: 0 };
  const { points, pointCount } = layerId
    ? packStrokePoints(layerId, data, dx, dy)
    : packStrokePointsFresh(data, dx, dy);

  return {
    points,
    pointCount,
    color: [color[0], color[1], color[2], color[3]] as [number, number, number, number],
    size: data.size,
    hardness: data.hardness,
    // Normalize: undefined = AA on (zero-regression default for legacy strokes).
    antiAliased: data.antiAliased !== false,
    width,
    height,
    // Frozen selection snapshot (box-local, travels with the stroke, re-based
    // into layer space by the same box shift as the trajectory). The vector
    // spine bakes it into a coverage texture and the paint fragment
    // multiplies by it — the stroke only paints inside its selection.
    confinement: data.confinement
      ? {
          rings: data.confinement.rings.map((ring) =>
            ring.map((p) => [p.x + dx, p.y + dy] as [number, number]),
          ),
          antiAliased: data.confinement.antiAliased !== false,
          feather: data.confinement.feather,
        }
      : undefined,
    solidifiedCount: data.solidifiedCount,
    // Frozen tip shape (calligraphic flat), tip-level and constant for the
    // whole stroke. Undefined = round tip (legacy strokes).
    tip: data.tip
      ? {
          roundness: data.tip.roundness,
          angleDeg: data.tip.angleDeg,
          followDirection: data.tip.followDirection,
        }
      : undefined,
  };
}

/** Packs one stroke's full trajectory fresh (no incremental cache) — the
 * one-shot path for coverage sessions and bakes. */
function packStrokePointsFresh(
  data: StrokeData,
  dx: number,
  dy: number,
): { readonly points: Float32Array; readonly pointCount: number } {
  const pointCount = data.points.length;
  const points = new Float32Array(pointCount * FLOATS_PER_POINT);
  packPointRange(points, data.points, 0, pointCount, data.size, dx, dy);
  return { points, pointCount };
}

/**
 * O(1)-per-stroke change fingerprint for a stroke collection's packed
 * trajectories — the composite-once cache key for the stroke source. Lives
 * HERE, not in `compositeSignature.ts`, because its validity is a WRITER
 * CONTRACT of this renderer: it must flip on every mutation the packed
 * trajectories can undergo, and only this domain knows who writes it.
 *
 * WHY THIS SHAPE IS SOUND — the writer contract: within one stroke's packed
 * trajectory (`[x, y, width, alpha] × N`) the writers are the live drag on the
 * gesture's own layer (APPEND flips pointCount; TAIL-PREVIEW REPLACE rewrites
 * the last sample, including a stationary stylus changing ONLY its pressure or
 * alpha) and the pointerup tighten, which rebuilds the payload in place
 * (pointCount changes when taper densification inserts samples; bounding moves
 * flip the LayerNode tokens anyway, and undo/redo replaces the whole layer
 * object). So a per-stroke (pointCount, first point, last point) token
 * plus the stroke COUNT sees every mutation; the array walk is O(stroke count),
 * which is tens at worst and cheap against the serialized-trajectory costs it
 * guards. The first point's width/alpha lanes are technically redundant (the
 * first sample is immutable during a drag) and kept anyway — they future-proof
 * the token against new writers.
 *
 * Scalar brush attributes (colour / size / hardness / antiAliased), the
 * bounding extent, and each stroke's confinement presence ride the token so
 * undo/redo restoration and parameter edits flip the signature too.
 *
 * Degenerate shapes: `pointCount <= 0` yields a fixed token with NO index
 * arithmetic; `pointCount === 1` reads first and last at the SAME offset, which
 * is valid. The token is recomputed against the LIVE params every frame by the
 * composite signature — the trajectory buffer is mutated in place while the
 * assembled LayerNode is reused across frames, so a build-time string would go
 * stale; per-frame recomputation is exactly the cost this shape was chosen for.
 */
export function strokeSourceFingerprint(strokes: readonly StrokeParams[]): string {
  const lanes: string[] = ['vector:stroke', String(strokes.length)];
  for (const stroke of strokes) {
    const { points, pointCount, color, size, hardness, antiAliased, width, height } = stroke;
    // Confinement lane: the snapshot is written once at stroke creation and is
    // immutable for the stroke's lifetime, so a presence bit suffices as the
    // writer contract (a future writer that mutates a frozen snapshot must
    // extend this token — same rule as for the packed trajectory). The feather
    // radius rides the lane because the coverage bake derives from it: two
    // snapshots with identical rings but different feather must not share
    // signatures (and downstream, cache keys).
    const confLane = stroke.confinement
      ? `conf${stroke.confinement.feather ? `:f${stroke.confinement.feather}` : ''}`
      : '-';
    if (pointCount <= 0) {
      lanes.push(`0:-:${size}:${hardness}:${antiAliased ? 1 : 0}:${color.join(',')}:${width}x${height}:${confLane}`);
      continue;
    }
    const lastBase = (pointCount - 1) * 4;
    lanes.push([
      pointCount,
      `${points[0]},${points[1]},${points[2]},${points[3]}`,
      `${points[lastBase]},${points[lastBase + 1]},${points[lastBase + 2]},${points[lastBase + 3]}`,
      `${size}:${hardness}:${antiAliased ? 1 : 0}:${color.join(',')}:${width}x${height}:${confLane}`,
    ].join('|'));
  }
  return lanes.join(':');
}
