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
 * translators/vector/dab — the `dab` strategy translator (texture-stamp
 * brush): samples the trajectory into a deterministic stamp stream, packs it
 * into the 6-float instance layout (+ the parallel cap stream), maps payloads
 * to {@link DabParams}, and owns the dab source change fingerprint (the
 * composite-once cache key lane).
 *
 * @module core/engine/pipeline/scene/translators/vector/dab
 */

import type { Layer, DabStrokeData, GamutId } from '@opengpex/editor/core/types';
import { toWorkingLinearRgba } from '@opengpex/editor/core/color';
import { sampleDabStamps, packDabInstances, packDabCapInstances } from '@opengpex/editor/core/brush/dab-sampler';
import { dabWetBandPx } from '@opengpex/editor/core/engine/gpu/shaders/dabWet';
import type { DabParams, LayerSource } from '../../Scene';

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
