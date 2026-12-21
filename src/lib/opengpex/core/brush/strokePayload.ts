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
 * strokePayload.ts — the single stroke-payload PRODUCER behind every painting
 * surface (the C1 construction-level consistency seam).
 *
 * WHY A SINGLE PRODUCER: the invariant "a coverage texture IS the byte mirror
 * of the engine's rendering of the same stroke" used to rest on CONVENTION —
 * the Brush gesture and the retouch coverage sessions each kept a private
 * copy of the params→payload assembly, agreeing only by discipline. One
 * missed field mapping (an ink-taper regression found on a real device) was
 * enough to break it. This module collapses those copies into ONE function
 * per engine route: the Brush gesture's live preview, the retouch coverage
 * producers (clone / blur / sharpen / heal) and the vector preview all call
 * the SAME builders here, so "coverage params ≠ brush params" is no longer
 * expressible — a missed mapping misses on both sides at once and the Brush
 * golden surfaces go red first.
 *
 * CONTRACT: pure assembly only. The callers own everything gesture-specific —
 * config reads, definition seeding, per-stroke seeds, pointer sampling and
 * the preview submission channel — and hand this module the already-frozen
 * values. Nothing here reads a store, a DOM node, or a GPU object.
 *
 * BYTE-PARITY NOTES (the absent-means-off payload conventions, kept verbatim
 * from the gesture modules this extracts):
 *   - A modulation lane is PRESENT in the payload only when its dial is
 *     armed; off strokes omit the field entirely so legacy payloads stay
 *     minimal and the engine's byte-identity baselines hold.
 *   - The tip-mode convention: a present `tipAssetId` IS the bitmap mode
 *     (analytic lanes omitted); an absent one IS the analytic soft-round
 *     mode (hardness / AA ride along).
 *   - `points` is shallow-copied so the payload freezes the caller's stream
 *     at assembly time instead of aliasing a trajectory array that keeps
 *     growing.
 *
 * @module core/brush/strokePayload
 */

import type { StrokePoint, StrokeData, DabStrokeData } from '@opengpex/editor/core/types';
import type { ColorValue } from '@opengpex/editor/core/color';
import type { VectorSamplingParams } from '@opengpex/editor/core/brush/strokeSampling';
import { builtinTextureAssetId } from '@opengpex/editor/core/brush/texture-assets';

/**
 * The dab render payload's frozen inputs: everything the assembled
 * `DabStrokeData` carries, in final engine units. This is exactly the
 * payload-affecting subset of the Brush gesture's frozen paint params —
 * the gesture's own copy extends the same field set with the lanes that
 * never enter the payload (layer opacity, the sampler's stabilizer /
 * pressure-opacity dials), so one call site passes the frozen params
 * straight through.
 *
 * The three DEPOSITION modulations (`wetEdges` / texture / noise) and the
 * input-RESPONSE lanes (transfer / colour dynamics) are optional: absent or
 * zero means off, and the producer omits their payload fields entirely (the
 * absent-means-off convention). The retouch coverage producer passes the
 * pressure-transfer pair through — a coverage stroke responds to pen
 * pressure exactly like a Brush stroke — but never the colour-dynamics trio
 * (its consumers read the alpha channel only, so a coverage payload
 * structurally cannot carry a re-tint); the Brush gesture arms all of them
 * from its dialed values.
 */
export interface DabStrokePayloadParams {
  /** Author-space colour (the engine converts to working-gamut linear). */
  color: ColorValue;
  /** Tip diameter at pressure 1, px. */
  size: number;
  /** Stamp spacing as a fraction of the tip diameter. */
  spacing: number;
  /** Registered bitmap tip asset; `undefined` = analytic soft-round mode. */
  tipAssetId: string | undefined;
  /** Analytic-mode soft-edge fraction 0..1 (bitmap strokes leave it absent). */
  tipHardness?: number;
  /** Analytic-mode edge AA toggle (absent = on). */
  tipAntiAliased?: boolean;
  /** Per-stamp ink fraction 0..1. */
  flow: number;
  /** Wet edges post pass (absent/false = off). */
  wetEdges?: boolean;
  /** Texture-carve depth 0..1 (0 = off; the payload omits the whole field). */
  textureDepth: number;
  /** Texture-carve repeat scale in percent (10..400; consumed when armed). */
  textureScale: number;
  /** The builtin texture-pattern name (resolved to its asset id here). */
  texturePattern: string;
  /** Noise-dissolve fraction 0..1 (0 = off; the payload omits the field). */
  noise: number;
  /** Pressure-transfer dial for the per-stamp FLOW lane (absent/0 = off). */
  transferFlow?: number;
  /** Pressure-transfer dial for the accumulation CEILING (absent/0 = off). */
  transferOpacity?: number;
  /** Colour-dynamics jitter fractions 0..1 (absent/0 = off). */
  colorJitterHue?: number;
  colorJitterSat?: number;
  colorJitterBri?: number;
  /** Tip minor-to-major axis ratio (1 = circle). */
  roundness: number;
  /** Fixed base tip rotation in degrees (0..180). */
  angleDeg: number;
  /** Rotate each stamp along the smoothed local tangent. */
  followDirection: boolean;
  /** Diameter jitter amplitude 0..1 (0 = off). */
  sizeJitter: number;
  /** Rotation jitter amplitude in degrees (0 = off). */
  angleJitterDeg: number;
  /** Positional scatter as a fraction of the diameter (0 = off). */
  scatter: number;
  /** Deterministic jitter stream seed (frozen by the caller per stroke). */
  seed: number;
}

/** Presentation options a payload consumer can attach at assembly time. */
export interface DabStrokePayloadOptions {
  /**
   * Selection-confinement snapshot in the payload's own coordinate frame
   * (the Brush gesture's canvas-space preview). The coverage producers omit
   * it — their confinement arrives through the engine's rasterized mask
   * channel instead of the payload field.
   */
  confinement?: DabStrokeData['confinement'];
}

/**
 * The dab engine's single payload producer: frozen dab params + the point
 * stream → the business `DabStrokeData` both the live brush preview and the
 * retouch coverage sessions hand to the engine (whose scene translator maps
 * it to the render params). Same params + same points + same seed always
 * assemble a byte-identical payload — the property the coverage parity
 * matrix and the payload-determinism suite pin.
 */
export function buildDabStrokePayload(
  params: DabStrokePayloadParams,
  points: readonly StrokePoint[],
  canvas: { readonly w: number; readonly h: number },
  options?: DabStrokePayloadOptions,
): DabStrokeData {
  // The preview/coverage payloads are canvas-sized with their box origin at
  // (0,0) — the trajectory stays in canvas coordinates and the scene
  // translator derives the box-relative lanes (texture/noise origin,
  // confinement re-base) from this origin.
  const box = { x: 0, y: 0, w: canvas.w, h: canvas.h };
  return {
    // Freeze the stream: the caller's array may keep growing (the live
    // trajectory), the payload must not follow it.
    points: [...points],
    box,
    color: params.color,
    size: params.size,
    spacing: params.spacing,
    // Tip-mode payload convention: an absent `tipAssetId` IS the analytic
    // soft-round mode (carrying `tipHardness`/`tipAntiAliased` instead);
    // bitmap strokes carry the asset id and omit the analytic lanes. Both
    // modes carry `flow`.
    ...(params.tipAssetId
      ? { tipAssetId: params.tipAssetId }
      : {
          tipHardness: params.tipHardness,
          tipAntiAliased: params.tipAntiAliased,
        }),
    flow: params.flow,
    // Wet edges rides the absent-means-off payload convention (same shape
    // as the jitter fields): off strokes omit the field so payloads stay
    // minimal and legacy readers see no change.
    ...(params.wetEdges ? { wetEdges: true } : {}),
    // Texture combine rides the same absent-means-off convention: depth 0
    // omits the whole field (the off baseline output is byte-identical);
    // depth > 0 carries the three lanes together, the pattern name resolved
    // to its registry asset id here — the ONE resolution both surfaces share.
    ...(params.textureDepth > 0
      ? { texture: { assetId: builtinTextureAssetId(params.texturePattern), depth: params.textureDepth, scale: params.textureScale } }
      : {}),
    // Noise dissolve rides the same convention: amount 0 omits the whole
    // field (purely programmatic — no asset, no prewarm).
    ...(params.noise > 0 ? { noise: { amount: params.noise } } : {}),
    // Pressure transfer rides the same convention: both dials at 0 (or
    // absent) omit their fields (the sampler's byte-identity baseline — the
    // transfer factors multiply by exactly 1 when unarmed). Both the Brush
    // gesture and the coverage producer feed these lanes.
    ...((params.transferFlow ?? 0) > 0 ? { transferFlow: params.transferFlow } : {}),
    ...((params.transferOpacity ?? 0) > 0 ? { transferOpacity: params.transferOpacity } : {}),
    // Color dynamics rides the same convention: all three dials at 0 (or
    // absent) omit their fields (the shader's byte-identity baseline — the
    // gate skips the whole re-tint block when unarmed). Purely programmatic
    // shader lanes, like noise — no asset, no prewarm.
    ...((params.colorJitterHue ?? 0) > 0 ? { colorJitterHue: params.colorJitterHue } : {}),
    ...((params.colorJitterSat ?? 0) > 0 ? { colorJitterSat: params.colorJitterSat } : {}),
    ...((params.colorJitterBri ?? 0) > 0 ? { colorJitterBri: params.colorJitterBri } : {}),
    roundness: params.roundness,
    angleDeg: params.angleDeg,
    followDirection: params.followDirection,
    seed: params.seed,
    // Jitter/scatter amplitudes: 0 omits the field (the sampler's baseline),
    // matching the jitter lanes' own absent-means-off convention.
    ...(params.sizeJitter > 0 ? { sizeJitter: params.sizeJitter } : {}),
    ...(params.angleJitterDeg > 0 ? { angleJitterDeg: params.angleJitterDeg } : {}),
    ...(params.scatter > 0 ? { scatter: params.scatter } : {}),
    // Frozen selection snapshot (the Brush gesture's preview/commit parity
    // lane). Omitted when absent — legacy readers see no change.
    ...(options?.confinement ? { confinement: options.confinement } : {}),
  };
}

/**
 * The vector engine's live-preview payload producer: the O(1) incremental
 * view (solidified prefix + dynamic tail) wrapped into the business
 * `StrokeData` the engine's stroke translator consumes mid-drag. The COMMIT
 * path uses `buildStrokeData` (the full-stream taper envelope over the
 * settled trajectory); the coverage producers use it with the requested-zone
 * freeze — all three share this module's single-assembly contract, one
 * engine route each.
 */
export function buildVectorStrokePreviewData(
  params: VectorSamplingParams,
  points: readonly StrokePoint[],
  solidifiedCount: number,
  canvas: { readonly w: number; readonly h: number },
  confinement?: StrokeData['confinement'],
): StrokeData {
  return {
    points,
    solidifiedCount,
    box: { x: 0, y: 0, w: canvas.w, h: canvas.h },
    color: params.color,
    size: params.size,
    hardness: params.hardness,
    antiAliased: params.antiAliased,
    // Preview/commit parity: the drag-time preview MUST carry the same tip
    // shape the committed stroke will — otherwise a calligraphic stroke
    // renders round while dragging and snaps flat on pointerup.
    tip: params.tip,
    // Preview/commit parity, confinement lane: the preview layer is
    // canvas-sized with its origin at (0, 0), so the canvas-space snapshot
    // attaches verbatim and `fs_paint` clips the live drag exactly like the
    // committed stroke will.
    confinement,
  };
}
