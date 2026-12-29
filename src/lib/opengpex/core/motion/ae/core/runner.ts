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

import { type Axis, type AxisSnapshot, translateOnAxis } from './geometry';
import { type TransitionSpec, toTransformTransition } from './transitions';

const activeCleanupTimers = new WeakMap<HTMLElement, number>();

function cancelCleanupTimer(el: HTMLElement): void {
  const timerId = activeCleanupTimers.get(el);
  if (timerId !== undefined) {
    window.clearTimeout(timerId);
    activeCleanupTimers.delete(el);
  }
}

/** Clear all inline transform/layering styles applied by the runner. */
export function clearElementTransform(el: HTMLElement): void {
  cancelCleanupTimer(el);
  el.style.transition = '';
  el.style.transform = '';
  el.style.zIndex = '';
  el.style.position = '';
}

/** Immediately pin an element to a translated offset on the given axis. */
export function setElementOffset(
  el: HTMLElement,
  axis: Axis,
  offsetPx: number,
  options?: { zIndex?: string },
): void {
  cancelCleanupTimer(el);
  el.style.position = 'relative';
  if (options?.zIndex !== undefined) {
    el.style.zIndex = options.zIndex;
  }
  el.style.transition = 'none';
  el.style.transform = translateOnAxis(axis, offsetPx);
}

/**
 * Slide all sibling elements between `fromIndex` and `insertIndex` out of the
 * way by the exact extent of the dragged element.
 */
export function applySiblingShifts(
  snapshots: readonly AxisSnapshot[],
  fromIndex: number,
  insertIndex: number,
  draggedSize: number,
  axis: Axis,
  transition: TransitionSpec,
  resolveElement: (id: string) => HTMLElement | null,
): void {
  const transitionCss = toTransformTransition(transition);
  for (let i = 0; i < snapshots.length; i++) {
    if (i === fromIndex) continue;
    const el = resolveElement(snapshots[i].id);
    if (!el) continue;

    let shift = 0;
    if (insertIndex > fromIndex && i > fromIndex && i <= insertIndex) {
      shift = -draggedSize;
    } else if (insertIndex < fromIndex && i >= insertIndex && i < fromIndex) {
      shift = draggedSize;
    }

    cancelCleanupTimer(el);
    el.style.transition = transitionCss;
    el.style.transform = translateOnAxis(axis, shift);
  }
}

/**
 * Smoothly glide an element from `fromOffsetPx` back to zero along `axis`.
 *
 * Uses a double requestAnimationFrame so the initial offset commits to a real
 * paint frame before the transition starts, preventing React commits from
 * swallowing the animation.
 */
export function glideElementToZero(
  resolveElement: () => HTMLElement | null,
  axis: Axis,
  fromOffsetPx: number,
  transition: TransitionSpec,
  zIndex = '50',
): void {
  if (Math.abs(fromOffsetPx) < 0.5) return;

  window.requestAnimationFrame(() => {
    const el = resolveElement();
    if (!el) return;
    setElementOffset(el, axis, fromOffsetPx, { zIndex });

    window.requestAnimationFrame(() => {
      el.style.transition = toTransformTransition(transition);
      el.style.transform = translateOnAxis(axis, 0);

      const timerId = window.setTimeout(() => {
        activeCleanupTimers.delete(el);
        clearElementTransform(el);
      }, transition.durationMs + 20);
      activeCleanupTimers.set(el, timerId);
    });
  });
}
