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
 * ae — OpenGPEX UI Animation Engine public facade.
 *
 * Layered so the framework-agnostic kernel (`core/`) can grow into a broader
 * UI motion engine (Presence, Collapse, Layout, Springs) while callers import
 * strictly from this entry point.
 */

export { AE_TRANSITIONS, toTransformTransition } from './core/transitions';
export type { TransitionSpec } from './core/transitions';

export {
  pointerOnAxis,
  rectStartOnAxis,
  rectSizeOnAxis,
  translateOnAxis,
  projectAxisSnapshots,
  resolveInsertIndex,
} from './core/geometry';
export type { Axis, AxisSnapshot } from './core/geometry';

export {
  clearElementTransform,
  setElementOffset,
  applySiblingShifts,
  glideElementToZero,
} from './core/runner';

export { useReorder } from './primitives/useReorder';
export type { ReorderController, UseReorderOptions } from './primitives/useReorder';

export { Reorder, useReorderScopeActive } from './primitives/Reorder';
export type {
  ReorderScopeProps,
  ReorderGroupProps,
  ReorderItemProps,
  ReorderItemHandle,
} from './primitives/Reorder';

export { Collapse } from './primitives/Collapse';
export type { CollapseProps } from './primitives/Collapse';
