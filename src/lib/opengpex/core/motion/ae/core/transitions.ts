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
 * TransitionSpec — engine-level timing contract shared by all ae primitives.
 * Keeping timing declarative allows swapping the underlying runner (CSS
 * transitions, Web Animations API, or a spring solver) without changing callers.
 */
export interface TransitionSpec {
  readonly durationMs: number;
  readonly easing: string;
}

/** Format a TransitionSpec for a CSS transition on transform. */
export function toTransformTransition(spec: TransitionSpec): string {
  return `transform ${spec.durationMs}ms ${spec.easing}`;
}

/** Shared default timing presets for UI motion. */
export const AE_TRANSITIONS = {
  /** Sibling slot shifting during active pointer drag reordering. */
  shift: {
    durationMs: 180,
    easing: 'cubic-bezier(0.2, 0, 0, 1)',
  } satisfies TransitionSpec,
  /** Calm settle / snap-back glide when releasing a freely dragged item. */
  settle: {
    durationMs: 420,
    easing: 'cubic-bezier(0.25, 0.46, 0.45, 0.94)',
  } satisfies TransitionSpec,
  /** Fast collapse / expand for attached sublists during drag intent. */
  collapse: {
    durationMs: 140,
    easing: 'ease-out',
  } satisfies TransitionSpec,
} as const;
