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
 * translators/vector.ts — the vector arm of the business → engine translation
 * seam (SceneTranslator family): the SINGLE vector-source REGISTRY.
 *
 * ARCHITECTURAL IDENTITY — this file owns the vector-source REGISTRY: the
 * vocabulary of pixel-production strategies, the contributor contract, and the
 * dispatcher that consults it. The engine itself knows NO tool: each tool
 * (built-in or plugin) contributes a translator (pure: `Layer` payload →
 * engine-neutral `LayerSource`) and the dispatcher walks the registry until one
 * recognizes the layer. Built-in strategies (stroke, text) self-register at
 * module load below; plugin tools register through the plugin registry
 * (`core/plugin/registry.ts`), which forwards every plugin's
 * `contributions.engine.vectorSource` — so importing that registry is
 * sufficient to have ALL contributors in place before the first scene
 * assembly (production, engine tests, and headless pipelines alike).
 *
 * Registration contract: translators are non-overlapping — a contributor
 * returns `undefined` for any layer whose payload it does not own, and the
 * dispatcher takes the first non-`undefined` result. No dispatch ordering
 * guarantee exists or is needed; a new tool therefore plugs in with ZERO
 * edits to this file.
 *
 * Source vocabulary (engine pixel-production strategies, NOT tool identities):
 *   • `sdf`    — analytic primitive fragment solve (consumed today by the
 *     marker plugin's rect/ellipse/arrow shapes)
 *   • `stroke` — compute-extruded ribbon from a packed point stream (vector brush)
 *   • `text`   — GPU glyph quads over a coverage atlas (text; CPU layout runs in
 *     the translator, the GPU side never re-computes layout)
 *
 * All colours are converted ONCE into the document WORKING gamut (ProPhoto RGB)
 * linear light via `toWorkingLinearRgba`; the shared drawLayer tail applies
 * layer opacity / blend downstream for every strategy alike.
 *
 * @module core/engine/pipeline/scene/translators/vector
 */

import type { Layer, StrokeData, GamutId, DabStrokeData } from '@opengpex/editor/core/types';
import { toWorkingLinearRgba } from '@opengpex/editor/core/color';
import { sampleDabStamps, packDabInstances, packDabCapInstances } from '@opengpex/editor/core/brush/dab-sampler';
import { dabWetBandPx } from '@opengpex/editor/core/engine/gpu/shaders/dabWet';
import {
  computeTextLayout,
  type TextMeasureContext,
} from '@opengpex/editor/core/engine/text/textLayout';
import type { DabParams, LayerSource, StrokeParams, SdfShapeParams } from '../Scene';

// Re-exported: the contributor contract's input/output types travel with it.
export type { LayerSource };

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

/**
 * Full-field change fingerprint for ONE `sdf` source payload (marker / shape
 * primitives) — the composite-once cache key content lane for the SDF
 * renderer. Same standing as {@link strokeSourceFingerprint}: the token's
 * validity is a WRITER CONTRACT of this renderer, so it lives here where the
 * writers are known.
 *
 * WHY THIS SHAPE IS SOUND — the writer contract: `SdfShapeParams` is a flat,
 * immutable value struct; every edit (marker parameter change, colour change,
 * shape-geometry change) replaces the whole object wholesale in the translator
 * output — there is no in-place mutation path. Enumerating EVERY value field
 * is therefore a complete writer contract: any replacement that can change
 * the rendered raster flips at least one lane, and two payloads with
 * identical fields always produce the identical token (plain deterministic
 * `String()` / `join()` serialization, no float re-formatting).
 *
 * `shapeParams` is serialized by walking the FULL array: its length varies per
 * primitive (0 for ellipse … 8 for callout), so fixed indices would both alias
 * different shapes and — worse — hide mutations of trailing scalars (e.g.
 * callout's tailHalfBase at index 7). `join(',')` rides the length
 * implicitly, so value edits AND length edits flip the token.
 *
 * `solverOutline` is deliberately EXCLUDED: it is a deterministic pure
 * function of the enumerated inputs (the analytic polygon solver derives it
 * downstream from prim / size / shapeParams), not an independent writer —
 * including it would re-encode the same information twice and invite the two
 * representations to drift apart.
 *
 * POSITION IS NOT CONTENT: moving a marker changes none of these fields —
 * only the layer's placement (transform / bounding), which rides the static
 * raster key's width×height / scale lanes downstream. A moved marker keeps
 * this token intact, hits the raster cache, and the compositor places the
 * SAME raster at the new position; a resize grows the transient's texel dims
 * and misses on the placement lanes instead.
 */
export function sdfSourceFingerprint(sdf: SdfShapeParams): string {
  return [
    'vector:sdf',
    sdf.prim,
    `${sdf.size[0]},${sdf.size[1]}`,
    String(sdf.strokeWidth),
    sdf.strokeColor.join(','),
    sdf.hasFill ? 1 : 0,
    sdf.fillColor.join(','),
    String(sdf.headScale),
    sdf.antiAliased ? 1 : 0,
    sdf.shapeParams.join(','),
  ].join(':');
}

// ─── text → glyph layout ────────────────────────────────────────────────────

/**
 * Shared offscreen measuring surface (Canvas2D satisfies `TextMeasureContext`
 * structurally). Lazily created; `undefined` when no DOM canvas is available —
 * the translator then reports the layer as not mappable.
 */
let sharedMeasureContext: TextMeasureContext | undefined;

function getMeasureContext(): TextMeasureContext | undefined {
  if (sharedMeasureContext) return sharedMeasureContext;
  if (typeof document === 'undefined') return undefined;
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) return undefined;
  sharedMeasureContext = ctx as unknown as TextMeasureContext;
  return sharedMeasureContext;
}

/**
 * Map a text layer to a `vector` {@link LayerSource} (`renderer: 'text'`), or
 * `undefined` when the layer is not a GPU-text candidate: no `textData`, wrong
 * layer type, or no measure surface in the current environment.
 *
 * `workingSpace` is the document compositing gamut (always `WORKING_GAMUT`,
 * ProPhoto RGB — see `SceneAssembler` invariant). The layout is computed at
 * `layer.bounding` (the same extent the compositor places the quad at); the
 * GPU-side density multiplication and atlas banding happen in `TextRenderer`.
 *
 * `measureContext` is injectable for tests; production uses the shared
 * offscreen canvas above.
 */
export function textToVectorSource(
  layer: Layer,
  workingSpace: GamutId,
  measureContext?: TextMeasureContext,
): LayerSource | undefined {
  const data = layer.crafts?.textData;
  if (!data || layer.type !== 'text') return undefined;
  const mc = measureContext ?? getMeasureContext();
  if (!mc) return undefined;

  const w = Math.max(1, layer.bounding?.w ?? 0);
  const h = Math.max(1, layer.bounding?.h ?? 0);

  const layout = computeTextLayout(mc, data, w, h);

  // Straight-alpha working-gamut linear rgba (the shared drawLayer tail applies
  // layer.opacity / blend downstream, exactly as for the other strategies).
  const color = data.color ? toWorkingLinearRgba(data.color, workingSpace) : ([0, 0, 0, 1] as const);

  return {
    kind: 'vector',
    renderer: 'text',
    text: {
      layout,
      fontKey: `${data.fontFamily}|${data.fontWeight || 400}|${data.italic ? 1 : 0}`,
      fontFamily: data.fontFamily,
      fontSize: data.fontSize || 24,
      fontWeight: data.fontWeight || 400,
      italic: data.italic === true,
      color,
      width: w,
      height: h,
    },
  };
}

// ─── dab (texture-stamp brush) → instance stream ────────────────────────────

/**
 * Map an in-flight dab stroke layer to a `vector` {@link LayerSource}
 * (`renderer: 'dab'`), or `undefined` for layers without a dab payload.
 *
 * The trajectory points are box-local; the instance stream is re-based into
 * layer-local coordinates by the same box shift the stroke translator uses.
 * `sampleDabStamps` is deterministic, so the GPU preview and the CPU bitmap
 * bake (which calls the same function with the same seed) land the identical
 * stamps — preview/commit parity is a sampler property, not a coordination
 * effort.
 */
export function dabToVectorSource(layer: Layer, workingSpace: GamutId): LayerSource | undefined {
  const data: DabStrokeData | undefined = layer.crafts?.dabData;
  if (!data) return undefined;
  return {
    kind: 'vector',
    renderer: 'dab',
    dab: dabDataToDabParams(
      data,
      Math.max(1, layer.bounding?.w ?? 0),
      Math.max(1, layer.bounding?.h ?? 0),
      workingSpace,
    ),
  };
}

/**
 * Map one dab payload to its engine {@link DabParams}, at the data level (no
 * Layer wrapper) — the shared mapping the layer translator and the offscreen
 * coverage sessions both consume, so a coverage stroke renders with
 * byte-identical instances the layer path would produce. `width`/`height`
 * are the payload's bounding extent in logical px.
 */
export function dabDataToDabParams(
  data: DabStrokeData,
  width: number,
  height: number,
  workingSpace: GamutId,
): DabParams {
  const color = toWorkingLinearRgba(data.color, workingSpace);
  const dx = data.box.x;
  const dy = data.box.y;
  const stamps = sampleDabStamps(data.points, {
    spacing: data.spacing,
    size: data.size,
    baseAngleDeg: data.angleDeg,
    followDirection: data.followDirection,
    seed: data.seed,
    sizeJitter: data.sizeJitter,
    angleJitterDeg: data.angleJitterDeg,
    scatter: data.scatter,
    flow: data.flow,
    transferFlow: data.transferFlow,
  });
  // Re-base into layer-local px (box origin shift) while packing.
  const instances = packDabInstances(stamps, data.size);
  for (let i = 0; i < stamps.length; i++) {
    instances[i * 6 + 0] += dx;
    instances[i * 6 + 1] += dy;
  }
  // Accumulation-ceiling lane (the re-homed Transfer Opacity): while the
  // dial is armed the payload additionally packs the parallel cap instance
  // stream — the same stamps' per-stamp ceilings in the identical 6-float
  // layout, re-based by the SAME box shift so the cap quads rasterize
  // exactly over the ink quads. The off baseline leaves both payload fields
  // absent; the packed ink stream itself never carries the dial (it left
  // the rate lane).
  const ceiling = data.transferOpacity;
  const ceilingArmed = ceiling !== undefined && ceiling > 0;
  const capInstances = ceilingArmed ? packDabCapInstances(stamps, data.size, ceiling) : undefined;
  if (capInstances) {
    for (let i = 0; i < stamps.length; i++) {
      capInstances[i * 6 + 0] += dx;
      capInstances[i * 6 + 1] += dy;
    }
  }

  return {
    instances,
    instanceCount: stamps.length,
    color: [color[0], color[1], color[2], color[3]] as [number, number, number, number],
      // Payload convention: an absent tipAssetId means the analytic soft-round
      // tip mode (the fragment branches on it), with the hardness / AA lanes
      // riding along; bitmap strokes omit them.
      tipAssetId: data.tipAssetId,
      tipHardness: data.tipAssetId ? undefined : data.tipHardness,
      tipAntiAliased: data.tipAssetId ? undefined : data.tipAntiAliased,
      flow: data.flow,
      // Wet edges derives the blur band from the brush diameter (a stroke
      // shape property frozen at translation); absent = off (no post pass).
      wet: data.wetEdges ? { bandPx: dabWetBandPx(data.size) } : undefined,
      // Texture-carve lanes: the payload carries the asset id + the two
      // dials; the CANVAS ORIGIN is derived here from the box offset — this
      // preview transient is canvas-sized with its box origin at (0,0), so
      // the origin resolves to (0,0) and the bake request (box-tight,
      // origin = its box offset, derived gesture-side) carves the identical
      // canvas pixels. The weave is stroke-level and canvas-anchored
      // (shaders/dabTexture.ts) — no per-stamp coordinate rides the payload.
      texture: data.texture
        ? {
            assetId: data.texture.assetId,
            depth: data.texture.depth,
            scale: data.texture.scale,
            origin: [data.box.x, data.box.y] as const,
          }
        : undefined,
      // Noise-dissolve lanes: the payload carries the amount; the SALT is
      // derived here from the stroke's trajectory seed — one value per
      // STROKE, so every stamp hashes the same canvas-anchored dissolve
      // decision and the speckle reinforces under dense overlap (a per-stamp
      // salt would wash the pattern back down to a flat density drop). The
      // pixel coordinates are quantized CANVAS pixels (`world + origin`) —
      // this preview transient is canvas-sized with its box origin at (0,0),
      // so the origin rides through verbatim and the bake (box-tight,
      // origin = its box offset) hashes the identical canvas pixels.
      noise: data.noise
        ? { amount: data.noise.amount, salt: data.seed, origin: [data.box.x, data.box.y] as const }
        : undefined,
      // Color-dynamics lanes: the payload carries the three amounts; any
      // one above zero arms the shader's per-stamp re-tint gate (absent =
      // off, the byte-identity baseline).
      colorDynamics: data.colorJitterHue || data.colorJitterSat || data.colorJitterBri
        ? {
            hue: data.colorJitterHue ?? 0,
            sat: data.colorJitterSat ?? 0,
            bri: data.colorJitterBri ?? 0,
          }
        : undefined,
      // Accumulation-ceiling lane: absent-means-off like the lanes above.
      // `capInstances` is only ever produced alongside the armed dial, so
      // one guard keeps the two payload fields in lockstep.
      ...(ceilingArmed ? { transferCeiling: ceiling, capInstances } : {}),
      tipRoundness: data.roundness,
      width,
      height,
      // Frozen selection snapshot (box-local, travels with the stroke, re-based
      // into layer space by the same box shift as the instances). The vector
      // spine bakes it into a coverage texture and the dab fragment multiplies
      // by it — the stroke only paints inside its selection. Same re-basing
      // pattern as the stroke translator's confinement.
      confinement: data.confinement
        ? {
            rings: data.confinement.rings.map((ring) =>
              ring.map((pt) => [pt.x + dx, pt.y + dy] as [number, number]),
            ),
            antiAliased: data.confinement.antiAliased !== false,
            feather: data.confinement.feather,
          }
        : undefined,
  };
}

/**
 * O(1) change fingerprint for the dab source — the composite-once cache key.
 * Writers: the live drag APPENDS trajectory samples (the sampler then appends
 * stamps) and rewrites the last preview sample; the tip identity, roundness,
 * colour and bounding extent ride along. Same head/tail shortcut shape as the
 * stroke fingerprint (a mid-stream instance cannot move without its count or
 * an endpoint moving, because the stream is a pure function of the ordered
 * trajectory). An absent `tipAssetId` fingerprints as the literal
 * `'analytic'` marker, with the analytic hardness / AA lanes appended — they
 * are the only tip properties NOT baked into the instance stream, so a
 * mid-gesture hardness or AA change must flip the key. The wet band (the
 * blur radius modulates different pixels for different bands), the
 * texture-carve dials and the color-dynamics amounts ride lanes for the
 * same reason: post-pass / shader inputs that change pixel output without
 * touching the packed instance stream, so any change must invalidate the
 * composite cache. Absent wet fingerprints as the stable `'wet0'` literal
 * (the off baseline). Absent texture fingerprints as the stable `'tex0'`
 * literal (the off baseline; the carve origin is a per-stroke constant and
 * every stroke payload is its own layer, so it needs no lane of its own).
 * Absent noise fingerprints as the stable `'noise0'` literal (the off
 * baseline; the amount fraction changes which pixels dissolve, so a present
 * noise lane rides it verbatim). Absent color dynamics fingerprints as the
 * stable `'cd0'` literal (the off baseline; the amounts change which tint
 * each stamp lands, so present lanes ride them verbatim).
 */
export function dabSourceFingerprint(dab: {
  readonly instances: Float32Array;
  readonly instanceCount: number;
  readonly color: readonly [number, number, number, number];
  readonly tipAssetId?: string;
  readonly tipRoundness: number;
  readonly tipHardness?: number;
  readonly tipAntiAliased?: boolean;
  readonly wet?: {
    readonly bandPx: number;
  };
  readonly texture?: {
    readonly assetId: string;
    readonly depth: number;
    readonly scale: number;
  };
  readonly noise?: {
    readonly amount: number;
  };
  readonly colorDynamics?: {
    readonly hue: number;
    readonly sat: number;
    readonly bri: number;
  };
  readonly width: number;
  readonly height: number;
}): string {
  const lanes: string[] = ['vector:dab', String(dab.instanceCount)];
  if (dab.instanceCount > 0) {
    const first = dab.instances.subarray(0, 6);
    const lastBase = (dab.instanceCount - 1) * 6;
    const last = dab.instances.subarray(lastBase, lastBase + 6);
    lanes.push(`${Array.from(first).join(',')}`, `${Array.from(last).join(',')}`);
  }
  lanes.push(
    dab.tipAssetId ?? 'analytic',
    String(dab.tipRoundness),
    String(dab.tipHardness ?? -1),
    dab.tipAntiAliased === false ? 'aa0' : 'aa1',
    // Absent wet fingerprints as the stable 'wet0' literal; present rides the
    // integer band radius (a different band modulates different pixels).
    dab.wet ? `wet${dab.wet.bandPx}` : 'wet0',
    // Absent texture fingerprints as the stable 'tex0' literal; present
    // rides all three lanes (asset id, depth, scale each change the output).
    dab.texture ? `tex:${dab.texture.assetId}:${dab.texture.depth}:${dab.texture.scale}` : 'tex0',
    // Absent noise fingerprints as the stable 'noise0' literal; present rides
    // the amount fraction (a different amount dissolves different pixels).
    dab.noise ? `noise:${dab.noise.amount}` : 'noise0',
    // Absent color dynamics fingerprints as the stable 'cd0' literal; present
    // rides all three amounts (each changes the per-stamp tint).
    dab.colorDynamics ? `cd:${dab.colorDynamics.hue}:${dab.colorDynamics.sat}:${dab.colorDynamics.bri}` : 'cd0',
    dab.color.join(','),
    `${dab.width}x${dab.height}`,
  );
  return lanes.join(':');
}

// ─── contributor registry (the one routing point) ───────────────────────────

/** Per-strategy extras forwarded to translators; each picks what it needs. */
export interface VectorSourceOptions {
  /** Explicit bounding dims (SDF translators take them explicitly; stroke/text read `layer.bounding`). */
  readonly width?: number;
  readonly height?: number;
  /** Injectable measure surface (text; tests only — production uses the shared canvas). */
  readonly measureContext?: TextMeasureContext;
}

/** Everything a translator may need to translate one layer. */
export interface VectorSourceContext {
  /** Document compositing gamut (always WORKING_GAMUT — see SceneAssembler invariant). */
  readonly workingSpace: GamutId;
  /** Explicit bounding dims (required by SDF translators; missing ⇒ the caller
   *  silently misplaces the shape — SceneAssembler always supplies them). */
  readonly width?: number;
  readonly height?: number;
  /** Injectable measure surface (text; tests only). */
  readonly measureContext?: TextMeasureContext;
}

/** A vector tool's entire exposure to the engine: one pure translator. */
export interface VectorSourceContributor {
  /** Registration/dedup key; engine dispatch logic never branches on it. */
  readonly toolId: string;
  /** Translate a business layer into an engine-neutral source, or `undefined`
   *  for layers whose payload this tool does not own (non-overlap contract). */
  translate(layer: Layer, ctx: VectorSourceContext): LayerSource | undefined;
}


const contributors = new Map<string, VectorSourceContributor>();

/** Register a contributor (idempotent by toolId; later registration wins).
 *  Returns the unregister function. Plugin contributors are wired by
 *  `core/plugin/registry.ts`; built-in engine strategies self-register at this
 *  module's load below. */
export function registerVectorSourceContributor(c: VectorSourceContributor): () => void {
  contributors.set(c.toolId, c);
  // Identity-checked removal: an unregister from an OVERWRITTEN registration
  // must not evict the newer contributor that now owns the key.
  return () => {
    if (contributors.get(c.toolId) === c) contributors.delete(c.toolId);
  };
}

/** Test-only teardown: drop every contributor (including built-ins). */
export function resetVectorSourceContributorsForTest(): void {
  contributors.clear();
}

/**
 * Translate a business layer into an engine-neutral vector {@link LayerSource}
 * by walking the contributor registry. Translators are non-overlapping (each
 * returns `undefined` for foreign payloads), so first non-`undefined` wins and
 * no ordering guarantee is needed. `undefined` overall ⇒ the caller falls
 * through to the ordinary raster path (this dispatcher never fabricates a
 * bitmap branch).
 */
export function layerToVectorSource(
  layer: Layer,
  workingSpace: GamutId,
  opts?: VectorSourceOptions,
): LayerSource | undefined {
  const ctx: VectorSourceContext = { workingSpace, ...opts };
  for (const c of contributors.values()) {
    const src = c.translate(layer, ctx);
    if (src) return src;
  }
  return undefined;
}

// Built-in engine strategies: translators live here, registered through the
// same registry as plugin contributors (module load = registration, so any
// importer of this module always sees them).
registerVectorSourceContributor({
  toolId: 'stroke',
  translate: (layer, ctx) => strokeToVectorSource(layer, ctx.workingSpace),
});
registerVectorSourceContributor({
  toolId: 'text',
  translate: (layer, ctx) => textToVectorSource(layer, ctx.workingSpace, ctx.measureContext),
});
registerVectorSourceContributor({
  toolId: 'dabBrush',
  translate: (layer, ctx) => dabToVectorSource(layer, ctx.workingSpace),
});
