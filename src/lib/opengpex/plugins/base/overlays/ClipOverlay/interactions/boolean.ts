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
 * Selection boolean combine helper (P5).
 *
 * While drawing a new selection, holding Shift unions it with the existing
 * selection and Alt subtracts the new shape from it (Photoshop marquee
 * semantics). The boolean math runs on the shared polygon-clipping worker so
 * arbitrarily complex ring sets stay off the main thread.
 *
 * Both operands must be frame-local LocalPolygons. The result inherits the
 * BASE selection's antiAliased entity flag: an existing selection keeps its
 * own edge treatment no matter which tool drew the incoming shape (same rule
 * the AA toggle has always followed across tool switches).
 *
 * ERROR/EMPTY SEPARATION: the worker protocol's `error` field and a null
 * ring payload mean different things, and collapsing them into one null (as
 * earlier revisions did) let a worker failure silently wipe the user's
 * selection. {@link BooleanCombineResult} carries the distinction: `error`
 * = keep the existing selection untouched; `empty` = a legal empty boolean
 * result the caller may clear with; `ok` = geometry to write.
 */

import {
  LocalPoint,
  LocalPolygon,
  asLocalPoint,
  asLocalPolygon,
  asLocalRect,
  PolygonFlags,
} from '@opengpex/editor/core/types';
import { clipComputeClient } from '../../../options/ClipOptions/workers/client';
import { intersectRingsWithRect } from '@opengpex/editor/core/geometry/poly-clip';
import type { PolyBoolOp } from '@opengpex/editor/core/geometry/poly-bool';

/** Minimal slice of GeometryService used to rebuild the result bbox. */
interface PolygonBoundsService {
  polygon: {
    computePolygonBounds(rings: { x: number; y: number }[][]): { x: number; y: number; w: number; h: number };
  };
}

/**
 * Three-state result of a selection boolean combine:
 *   `ok`    — the operation produced geometry; the caller writes it.
 *   `empty` — the boolean LEGALLY produced nothing (e.g. Alt subtracted the
 *             whole selection); the caller may clear the selection.
 *   `error` — the worker/combine FAILED; the caller must keep the existing
 *             selection untouched and surface the failure. A failed combine
 *             must never be folded into `empty`.
 */
export type BooleanCombineResult =
  | { status: 'ok'; polygon: LocalPolygon }
  | { status: 'empty' }
  | { status: 'error'; message: string };

/**
 * Resolve the boolean operation from pointer-event modifier keys.
 * Shift wins over Alt when both are held. Returns null when neither modifier
 * means "combine with the existing selection" (plain replace semantics).
 */
export function booleanOpFromModifiers(shiftKey: boolean, altKey: boolean): PolyBoolOp | null {
  if (shiftKey) return 'union';
  if (altKey) return 'difference';
  return null;
}

/**
 * Combine the freshly drawn polygon with the existing selection.
 *
 * Returns the three-state {@link BooleanCombineResult}: `error` when the
 * worker reported a failure (caller keeps the existing selection), `empty`
 * when the boolean legally produced nothing such as Alt subtracting the
 * whole selection (caller may write `confinement: null`), `ok` with the
 * combined polygon otherwise.
 */
export async function combineWithSelection(
  base: LocalPolygon,
  incoming: LocalPolygon,
  op: PolyBoolOp,
  geometry: PolygonBoundsService
): Promise<BooleanCombineResult> {
  const toPoint2D = (poly: LocalPolygon) =>
    poly.rings.map(ring => ring.map(p => ({ x: p.x, y: p.y })));

  const resp = await clipComputeClient.runBoolean({
    op,
    base: toPoint2D(base),
    incoming: toPoint2D(incoming),
  });

  if (resp.error) {
    return { status: 'error', message: resp.error };
  }
  if (!resp.rings || resp.rings.length === 0) {
    return { status: 'empty' };
  }

  const rings = resp.rings.map(ring => ring.map(p => asLocalPoint(p)));
  const bounds = geometry.polygon.computePolygonBounds(rings);
  // Entity-flag inheritance: the BASE selection owns the combined result's
  // rendering flags (AA / ssdep / feather) — the incoming drawn shape only
  // contributes geometry, matching the AA inheritance rule documented above.
  return {
    status: 'ok',
    polygon: asLocalPolygon(rings as LocalPoint[][], asLocalRect(bounds), base),
  };
}

/**
 * Intersect a drawn selection's rings with the canvas rectangle and rebuild
 * the LocalPolygon — the write-time half of the draw-entry canvas
 * intersection (the selection entity itself may live outside the canvas;
 * only DRAWN selections are clipped). The clipping math is the core
 * `intersectRingsWithRect` primitive; this wrapper is the geometry-result →
 * LocalPolygon assembly (tight bbox + AA flag), the same responsibility
 * {@link combineWithSelection} carries for boolean results. Returns null
 * when nothing of the polygon lies inside the canvas.
 */
export function intersectPolygonWithCanvas(
  rings: LocalPoint[][],
  canvas: { w: number; h: number },
  geometry: PolygonBoundsService,
  flags?: PolygonFlags
): LocalPolygon | null {
  const clipped = intersectRingsWithRect(
    rings.map(ring => ring.map(p => ({ x: p.x, y: p.y }))),
    { x: 0, y: 0, w: canvas.w, h: canvas.h }
  );
  if (!clipped || clipped.length === 0) return null;
  const outRings = clipped.map(ring => ring.map(p => asLocalPoint(p))) as LocalPoint[][];
  const bounds = geometry.polygon.computePolygonBounds(outRings);
  return asLocalPolygon(outRings, asLocalRect(bounds), flags);
}

/**
 * Live boolean preview streamer for streaming create gestures (rect /
 * pathellipse). While the user drags with Shift/Alt held, each throttled tick
 * combines the BASE selection with the in-progress shape and writes the
 * RESULT into the gesture transaction — so the marching ants show the real
 * union/difference as it forms, instead of the raw drag shape briefly
 * replacing the existing selection (the boolean only materializing on
 * pointer-up).
 *
 * Leading + trailing throttle (~60ms): the worker roundtrip is a few
 * milliseconds, but pointermove fires at frame rate; each newer tick
 * supersedes stale results via a token, and writes are skipped once the
 * transaction is no longer active (gesture ended or cancelled).
 *
 * Error handling follows the three-state contract: an `error` result skips
 * the transaction write entirely (the current preview stays up — a failed
 * combine must never clobber it) and logs ONE deduplicated console.warn,
 * because the 60ms throttle would otherwise spam the console every tick;
 * `empty` writes null as usual; `ok` writes the combined polygon.
 */
export function createLiveBooleanPreview() {
  let token = 0;
  let lastEmitAt = 0;
  // Dedup gate for failure diagnostics: set on the first error warn, reset
  // by the next successful combine, so a persistent failure warns once
  // instead of once per throttled tick.
  let warnedError = false;

  return (params: {
    base: LocalPolygon;
    incoming: LocalPolygon;
    op: PolyBoolOp;
    geometry: PolygonBoundsService;
    tx: { isActive: boolean; update: (patch: { confinement: LocalPolygon | null }, channel: 'frame') => void };
  }): void => {
    const my = ++token;
    const emit = () => {
      combineWithSelection(params.base, params.incoming, params.op, params.geometry).then((combined) => {
        if (my !== token || !params.tx.isActive) return;
        if (combined.status === 'error') {
          if (!warnedError) {
            warnedError = true;
            console.warn(`[boolean] combine failed: ${combined.message}`);
          }
          // Keep the current preview; never write a failed combine.
          return;
        }
        warnedError = false;
        params.tx.update(
          { confinement: combined.status === 'ok' ? combined.polygon : null },
          'frame'
        );
      });
    };
    const now = Date.now();
    const gap = now - lastEmitAt;
    if (gap >= 60) {
      lastEmitAt = now;
      emit();
    } else {
      setTimeout(() => {
        if (my !== token) return;
        lastEmitAt = Date.now();
        emit();
      }, 60 - gap);
    }
  };
}
