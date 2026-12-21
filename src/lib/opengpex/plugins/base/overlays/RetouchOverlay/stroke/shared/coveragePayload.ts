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
 * coveragePayload.ts — the coverage stroke's payload contract: the ONE
 * whole-stroke payload builder, the route's reach pad, and the payload type
 * every coverage consumer shares.
 *
 * Both coverage supply routes — the clone GPU session's `'clone-composite'`
 * dispatches and the CPU consumers' `'coverage-source'` feed (blur / sharpen
 * masks, heal chapters) — delegate to the SAME builders here, so the same
 * params + point stream always produce byte-identical payloads. The payload
 * ASSEMBLY itself is the single core producer
 * (`core/brush/strokePayload` / `strokeSampling` — the same functions the
 * Brush gesture's preview runs); this module only adapts the coverage
 * params' texture/noise lanes (already resolved to registry ids by the
 * coverage builder — the definition default unless the retouch dial
 * overrides it) into the producer's name-domain dials — an
 * exact `builtinTextureAssetId` round trip — and carries the route
 * selection. The builders previously lived in the clone session module (a
 * C1-era anchoring expedient); they are the SHARED contract, so they live in
 * `stroke/shared/` beside the coverage feed that pumps them.
 *
 * @module plugins/base/overlays/RetouchOverlay/stroke/shared/coveragePayload
 */

import type { DabStrokeData, StrokeData, StrokePoint } from '@opengpex/editor/core/types';
import {
  buildStrokeData,
  type DabStrokeCoverageParams,
} from '@opengpex/editor/core/brush/strokeSampling';
import { buildDabStrokePayload } from '@opengpex/editor/core/brush/strokePayload';
import { builtinTexturePatternName } from '@opengpex/editor/core/brush/texture-assets';
import type { CloneCoverageParams } from '../clone/cloneSession';

/**
 * The whole-stroke coverage payload in its business form: the exact shapes
 * the live brush preview and the coverage consumers carry — the engine maps
 * them through the scene translator's data-level functions.
 */
export type CoverageStrokePayload =
  | { readonly kind: 'stroke'; readonly data: StrokeData; readonly width: number; readonly height: number }
  | { readonly kind: 'dab'; readonly data: DabStrokeData; readonly width: number; readonly height: number };

/** The dab route's coverage margin: max stamp radius (with size jitter) +
 * scatter reach + 2px AA — the same pad formula the Brush gesture's bake box
 * and the clone session's dirty rect use. */
function dabCoveragePad(params: DabStrokeCoverageParams): number {
  return (params.size * (1 + params.sizeJitter)) / 2 + params.scatter * params.size + 2;
}

/** The coverage route's reach pad in canvas px (every flight's rect grows by
 * it, so a read always contains the full new coverage). Shared with the CPU
 * coverage consumers (blur / sharpen / heal).
 *
 * The pad is an INTEGRAL canvas px count: the heal chapter atlas packs slot
 * rects as kernel span + pad×2 and those slots are `CoverageIntRect`s (integer
 * rects by contract — a fractional pad once fractionated the pack cursor, the
 * flight read rect, and the patch walk's array indices, landing NaN patches in
 * the solver). The exact dab reach is ceiled up: a pad is a safety margin, so
 * the at-most-1px overshoot only widens read rects and dirty rects, which
 * floor/ceil their margins anyway and lose nothing. */
export function coverageStrokePad(params: CloneCoverageParams): number {
  return params.kind === 'dab'
    ? Math.ceil(dabCoveragePad(params.params))
    : Math.ceil((params.params.size) / 2) + 2;
}

/**
 * The whole-stroke coverage payload builder — the single coverage entry the
 * GPU dispatches and the CPU consumers' `'coverage-source'` publishes alike,
 * so the same params + point stream always produce byte-identical payloads.
 * BOTH routes delegate to the ONE shared core producers
 * (`core/brush/strokePayload` / `strokeSampling`): this wrapper only adapts
 * the coverage params' texture/noise lanes (already resolved to registry ids
 * by the coverage builder — the definition default unless the retouch dial
 * overrides it) into the producer's name-domain dials
 * — an exact `builtinTextureAssetId` round trip — and carries the route
 * selection.
 *
 * The input-RESPONSE lanes split: the pressure-transfer PAIR may be armed
 * (the retouch dial's value, else the definition's own dynamic — see
 * `DabStrokeCoverageParams`), so it passes straight through to the producer
 * and a coverage stroke damps under light pressure exactly like a Brush
 * stroke. Colour dynamics is structurally ABSENT from the coverage params
 * and never reaches this call: coverage consumers read the alpha channel
 * only, so a per-stamp RGB re-tint is a dead value, and the parity matrix
 * asserts its absence per definition.
 *
 * VECTOR ROUTE TAPER MODE: the shared Brush-commit contract, verbatim — the
 * arc-fraction clamp (`taperZones` caps every zone at 40% of the current
 * total arc, and the half-arc ceiling keeps short strokes' mid-sections at
 * full width). There is deliberately NO per-consumer shape override: a
 * never-arc-clamped requested-zone variant once produced stroke-length-
 * dependent geometry — any stroke shorter than twice the requested zone had
 * its head+tail ramps overlap and its middle pinched into a filament. The
 * cost of the shared clamp lands on the mask-painting consumers (blur /
 * sharpen): a stretching zone RESHAPES already-rendered texels (an entry-
 * ramp texel's weight decreases as the zone grows past it), so a per-flight
 * local-max accumulation would ratchet an early, less-tapered state in
 * permanently. Those consumers heal that at their accumulation layer — every
 * coverage flight reads the WHOLE-STROKE bbox and its add-channel landing is
 * re-composited `max(pre-stroke state, full-stroke coverage)` instead of
 * local-max (see `MaskedFilterSession`), which converges the mask to exactly
 * the Brush-shaped current coverage mid-stroke (preview == pen-up) without
 * ever dropping weights painted by earlier strokes. The clone composite is
 * unaffected either way (each dispatch REPLACES its accumulator with the
 * whole current coverage).
 */
export function buildCoverageStrokePayload(
  params: CloneCoverageParams,
  points: readonly StrokePoint[],
  canvas: { w: number; h: number },
): CoverageStrokePayload | null {
  const box = { x: 0, y: 0, w: canvas.w, h: canvas.h };
  if (params.kind === 'dab') {
    const p = params.params;
    // The shared producer assembles the payload; the coverage params' recipe
    // maps onto its dial domain verbatim. The texture/noise lanes arrive as
    // resolved objects (the coverage builder's output shape — the definition
    // default unless the retouch dial overrides it) and
    // travel as the producer's name-domain dials — the id↔name helpers are
    // exact inverses, so the producer re-resolves the identical registry id.
    const data = buildDabStrokePayload(
      {
        color: p.color,
        size: p.size,
        spacing: p.spacing,
        tipAssetId: p.tipAssetId,
        tipHardness: p.tipHardness,
        tipAntiAliased: p.tipAntiAliased,
        flow: p.flow,
        wetEdges: p.wetEdges,
        textureDepth: p.texture?.depth ?? 0,
        textureScale: p.texture?.scale ?? 100,
        texturePattern: p.texture ? builtinTexturePatternName(p.texture.assetId) : 'canvas_weave',
        noise: p.noise?.amount ?? 0,
        // Pressure transfer passes through as-is (present only when armed on
        // the coverage params; the producer omits absent lanes) — never the
        // colour-dynamics trio, which the coverage params cannot carry.
        transferFlow: p.transferFlow,
        transferOpacity: p.transferOpacity,
        roundness: p.roundness,
        angleDeg: p.angleDeg,
        followDirection: p.followDirection,
        sizeJitter: p.sizeJitter,
        angleJitterDeg: p.angleJitterDeg,
        scatter: p.scatter,
        seed: p.seed,
      },
      points,
      canvas,
    );
    return { kind: 'dab', data, width: box.w, height: box.h };
  }
  const p = params.params;
  const data: StrokeData = buildStrokeData(p, [...points], box, undefined);
  return { kind: 'stroke', data, width: box.w, height: box.h };
}
