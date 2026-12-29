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

'use client';

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  type Axis,
  type AxisSnapshot,
  pointerOnAxis,
  projectAxisSnapshots,
  rectStartOnAxis,
  resolveInsertIndex,
} from '../core/geometry';
import {
  applySiblingShifts,
  clearElementTransform,
  glideElementToZero,
  setElementOffset,
} from '../core/runner';
import { AE_TRANSITIONS, type TransitionSpec } from '../core/transitions';

export interface ReorderController<TItem extends { id: string }> {
  /** Current dragged item id once drag intent crosses the threshold, or null. */
  readonly activeDragId: string | null;
  /** True while a drag reorder gesture is active. */
  readonly isReordering: boolean;
  /** Attach to an item container element so the engine can measure & transform it. */
  registerItem: (id: string) => (el: HTMLElement | null) => void;
  /** Call from the item's drag handle `onPointerDown`. */
  startDrag: (id: string, event: React.PointerEvent) => void;
  /** Current ordered items reference (convenience passthrough). */
  readonly items: readonly TItem[];
}

export interface UseReorderOptions<TItem extends { id: string }> {
  /** Current ordered items. */
  items: readonly TItem[];
  /** Axis of movement ('y' for vertical lists, 'x' for horizontal strips). */
  axis?: Axis;
  /** Minimum pointer movement (px) before drag intent activates. Default: 4. */
  thresholdPx?: number;
  /**
   * Optional override returning an item's compact collapsed size along `axis`
   * during active drag. Enables cumulative projection so sibling midpoints stay
   * accurate even while attached sublists animate closed.
   */
  resolveCollapsedSize?: (item: TItem, liveSize: number) => number;
  /** Transition used when siblings slide out of the way. */
  shiftTransition?: TransitionSpec;
  /** Transition used when the released item glides to its target slot. */
  settleTransition?: TransitionSpec;
  /** Invoked once on release when the item order actually changed. */
  onReorder: (nextItems: TItem[], movedId: string) => void;
}

interface ActiveDragState {
  readonly id: string;
  readonly pointerId: number;
  startPos: number;
  readonly pointerDownStart: number;
  lastPointerPos: number;
  active: boolean;
  snapshotsReady: boolean;
  fromIndex: number;
  insertIndex: number;
  draggedSize: number;
  snapshots: AxisSnapshot[];
}

/**
 * useReorder — core React binding over ae's frozen-DOM, transform-only reorder
 * engine. Keeps DOM order frozen during dragging so variable-height rows and
 * collapsible sublists never oscillate or clip.
 */
export function useReorder<TItem extends { id: string }>(
  options: UseReorderOptions<TItem>,
): ReorderController<TItem> {
  const {
    items,
    axis = 'y',
    thresholdPx = 4,
    resolveCollapsedSize,
    shiftTransition = AE_TRANSITIONS.shift,
    settleTransition = AE_TRANSITIONS.settle,
    onReorder,
  } = options;

  const elementMapRef = useRef<Record<string, HTMLElement | null>>({});
  const dragRef = useRef<ActiveDragState | null>(null);
  const cleanupListenersRef = useRef<() => void>(() => {});

  const itemsRef = useRef(items);
  const resolveCollapsedSizeRef = useRef(resolveCollapsedSize);
  const onReorderRef = useRef(onReorder);
  useEffect(() => {
    itemsRef.current = items;
    resolveCollapsedSizeRef.current = resolveCollapsedSize;
    onReorderRef.current = onReorder;
  });

  useEffect(() => () => cleanupListenersRef.current(), []);

  const [activeDragId, setActiveDragId] = useState<string | null>(null);

  const registerItem = useCallback((id: string) => {
    return (el: HTMLElement | null) => {
      elementMapRef.current[id] = el;
    };
  }, []);

  const resolveElement = useCallback(
    (id: string): HTMLElement | null =>
      elementMapRef.current[id] ?? document.getElementById(id),
    [],
  );

  // Snapshot cumulative axis geometry right after drag intent activates so
  // any collapsible sublists triggered by `isReordering` are accounted for.
  useLayoutEffect(() => {
    const state = dragRef.current;
    if (!state || !state.active || state.snapshotsReady) return;

    const currentItems = itemsRef.current;
    const itemById = new Map(currentItems.map((item) => [item.id, item]));
    const orderedIds = currentItems.map((item) => item.id);
    const sizeResolver = resolveCollapsedSizeRef.current;

    const snapshots = projectAxisSnapshots(
      orderedIds,
      axis,
      (id) => document.getElementById(id),
      sizeResolver
        ? (id, liveSize) => {
            const item = itemById.get(id);
            return item ? sizeResolver(item, liveSize) : liveSize;
          }
        : undefined,
    );

    const fromIndex = snapshots.findIndex((snap) => snap.id === state.id);
    if (fromIndex < 0) return;

    // Keep the grabbed handle glued to the pointer if preceding items shrank.
    const collapsedStart = snapshots[fromIndex].start;
    state.startPos += collapsedStart - state.pointerDownStart;
    state.snapshots = snapshots;
    state.fromIndex = fromIndex;
    state.insertIndex = fromIndex;
    state.draggedSize = snapshots[fromIndex].size;
    state.snapshotsReady = true;

    const draggedEl = document.getElementById(state.id);
    if (draggedEl) {
      setElementOffset(draggedEl, axis, state.lastPointerPos - state.startPos, {
        zIndex: '50',
      });
    }
  }, [activeDragId, axis]);

  const startDrag = useCallback(
    (id: string, event: React.PointerEvent) => {
      if (event.button !== 0) return;

      const currentItems = itemsRef.current;
      if (currentItems.length <= 1) return;

      const fromIndex = currentItems.findIndex((item) => item.id === id);
      if (fromIndex < 0) return;

      const initialEl = resolveElement(id);
      if (!initialEl) return;

      cleanupListenersRef.current();
      const pointerPos = pointerOnAxis(event, axis);
      const state: ActiveDragState = {
        id,
        pointerId: event.pointerId,
        startPos: pointerPos,
        pointerDownStart: rectStartOnAxis(initialEl.getBoundingClientRect(), axis),
        lastPointerPos: pointerPos,
        active: false,
        snapshotsReady: false,
        fromIndex,
        insertIndex: fromIndex,
        draggedSize: 0,
        snapshots: [],
      };
      dragRef.current = state;

      const handlePointerMove = (moveEvent: PointerEvent) => {
        if (dragRef.current !== state || moveEvent.pointerId !== state.pointerId) {
          return;
        }
        const currentPos = pointerOnAxis(moveEvent, axis);
        state.lastPointerPos = currentPos;
        const delta = currentPos - state.startPos;

        if (!state.active) {
          if (Math.abs(delta) < thresholdPx) return;
          state.active = true;
          setActiveDragId(state.id);
          return;
        }

        if (!state.snapshotsReady || state.snapshots.length === 0) return;

        const draggedEl = resolveElement(state.id);
        if (draggedEl) {
          setElementOffset(draggedEl, axis, delta, { zIndex: '50' });
        }

        const nextInsertIndex = resolveInsertIndex(
          state.snapshots,
          state.fromIndex,
          delta,
          currentPos,
        );
        if (nextInsertIndex !== state.insertIndex) {
          state.insertIndex = nextInsertIndex;
          applySiblingShifts(
            state.snapshots,
            state.fromIndex,
            state.insertIndex,
            state.draggedSize,
            axis,
            shiftTransition,
            resolveElement,
          );
        }
      };

      const finish = (commit: boolean) => {
        cleanupListenersRef.current();
        const movedId = state.id;
        const changed =
          commit && state.active && state.insertIndex !== state.fromIndex;
        const currentDelta = state.lastPointerPos - state.startPos;
        const fromSnap = state.snapshots[state.fromIndex];
        const targetSnap = state.snapshots[state.insertIndex];
        const shouldGlideBack =
          state.active && !changed && Math.abs(currentDelta) > 0.5 && Boolean(fromSnap);

        for (const snap of state.snapshots) {
          const el = resolveElement(snap.id);
          if (el) clearElementTransform(el);
        }
        dragRef.current = null;
        setActiveDragId(null);

        if (shouldGlideBack) {
          glideElementToZero(
            () => document.getElementById(movedId),
            axis,
            currentDelta,
            settleTransition,
          );
          return;
        }

        if (!changed) return;

        if (fromSnap && targetSnap) {
          // When moving forward across an item of a different size, the moved
          // item lands aligned to the target's trailing edge, not its start.
          const slotDelta =
            state.insertIndex > state.fromIndex
              ? targetSnap.start + targetSnap.size - (fromSnap.start + fromSnap.size)
              : targetSnap.start - fromSnap.start;
          glideElementToZero(
            () => document.getElementById(movedId),
            axis,
            currentDelta - slotDelta,
            settleTransition,
          );
        }

        const nextItems = [...itemsRef.current];
        const [movedItem] = nextItems.splice(state.fromIndex, 1);
        nextItems.splice(state.insertIndex, 0, movedItem);
        onReorderRef.current(nextItems, movedId);
      };

      const handlePointerUp = (upEvent: PointerEvent) => {
        if (upEvent.pointerId !== state.pointerId) return;
        finish(true);
      };
      const handlePointerCancel = (cancelEvent: PointerEvent) => {
        if (cancelEvent.pointerId !== state.pointerId) return;
        finish(false);
      };

      cleanupListenersRef.current = () => {
        window.removeEventListener('pointermove', handlePointerMove);
        window.removeEventListener('pointerup', handlePointerUp);
        window.removeEventListener('pointercancel', handlePointerCancel);
      };

      window.addEventListener('pointermove', handlePointerMove);
      window.addEventListener('pointerup', handlePointerUp);
      window.addEventListener('pointercancel', handlePointerCancel);
    },
    [axis, resolveElement, settleTransition, shiftTransition, thresholdPx],
  );

  return {
    activeDragId,
    isReordering: activeDragId !== null,
    registerItem,
    startDrag,
    items,
  };
}
