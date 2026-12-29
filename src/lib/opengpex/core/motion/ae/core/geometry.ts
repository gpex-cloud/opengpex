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

/** Motion axis for 1D layout, drag, and reorder geometry. */
export type Axis = 'x' | 'y';

/** Axis-projected layout snapshot for a single DOM element. */
export interface AxisSnapshot {
  readonly id: string;
  readonly start: number;
  readonly size: number;
  readonly mid: number;
}

/** Read pointer coordinate along the given axis. */
export function pointerOnAxis(event: { clientX: number; clientY: number }, axis: Axis): number {
  return axis === 'x' ? event.clientX : event.clientY;
}

/** Read element start edge along the given axis. */
export function rectStartOnAxis(rect: DOMRect, axis: Axis): number {
  return axis === 'x' ? rect.left : rect.top;
}

/** Read element extent along the given axis. */
export function rectSizeOnAxis(rect: DOMRect, axis: Axis): number {
  return axis === 'x' ? rect.width : rect.height;
}

/** Format a CSS translate transform string along the given axis. */
export function translateOnAxis(axis: Axis, offsetPx: number): string {
  return axis === 'x' ? `translateX(${offsetPx}px)` : `translateY(${offsetPx}px)`;
}

/**
 * Project axis snapshots cumulatively from the first measured item's start.
 *
 * When a caller provides `resolveSize` (for example, the compact collapsed
 * height of a row whose attached sublist is still animating closed), projecting
 * cumulatively guarantees every following item's midpoint is accurate on
 * frame 0 instead of reflecting stale pre-collapse positions.
 */
export function projectAxisSnapshots(
  orderedIds: readonly string[],
  axis: Axis,
  resolveElement: (id: string) => HTMLElement | null,
  resolveSize?: (id: string, liveSize: number) => number,
): AxisSnapshot[] {
  const snapshots: AxisSnapshot[] = [];
  let cursor: number | null = null;

  for (const id of orderedIds) {
    const el = resolveElement(id);
    if (!el) continue;
    const rect = el.getBoundingClientRect();
    if (cursor === null) {
      cursor = rectStartOnAxis(rect, axis);
    }
    const liveSize = rectSizeOnAxis(rect, axis);
    const size = resolveSize ? resolveSize(id, liveSize) : liveSize;
    snapshots.push({
      id,
      start: cursor,
      size,
      mid: cursor + size / 2,
    });
    cursor += size;
  }

  return snapshots;
}

/**
 * Resolve target insertion index by comparing the dragged item's leading edge
 * against frozen sibling midpoints in the direction of movement. Using the
 * leading edge (instead of raw pointer position) keeps swaps accurate for
 * unequal-width/height items regardless of where the user grabbed the handle.
 */
export function resolveInsertIndex(
  snapshots: readonly AxisSnapshot[],
  fromIndex: number,
  deltaPx: number,
  _pointerPos: number,
): number {
  const fromSnap = snapshots[fromIndex];
  if (!fromSnap) return fromIndex;

  let nextIndex = fromIndex;
  if (deltaPx > 0) {
    const leadingEdge = fromSnap.start + fromSnap.size + deltaPx;
    for (let i = fromIndex + 1; i < snapshots.length; i++) {
      if (leadingEdge > snapshots[i].mid) {
        nextIndex = i;
      } else {
        break;
      }
    }
  } else if (deltaPx < 0) {
    const leadingEdge = fromSnap.start + deltaPx;
    for (let i = fromIndex - 1; i >= 0; i--) {
      if (leadingEdge < snapshots[i].mid) {
        nextIndex = i;
      } else {
        break;
      }
    }
  }
  return nextIndex;
}
