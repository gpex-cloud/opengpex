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
 * toolState.ts — the gradient tool's gesture-state seam between the two
 * halves of one tool: the InteractionHandler (which mutates the draft on
 * press/move) and the overlay component (whose ticker loop renders it). The
 * draft lives in THIS module — not in React state and not written straight
 * to the DOM by the handler — so exactly ONE writer (the ticker loop)
 * produces the overlay, and pan/zoom (which bypasses React entirely on the
 * volatile camera lane) still re-projects the guides every frame.
 */

import type { GradientCoverage } from '@opengpex/editor/core/types/models';

/** The in-flight gradient draft (layer-local px); null = nothing in flight. */
let draft: GradientCoverage | null = null;

/** The grabbed re-edit handle id ('p0' | 'p1' | 'mid' | 'center' | 'rx' | 'ry'); null = draw mode / idle. */
let activeHandle: string | null = null;

/** True while a pointer drag is LIVE on the armed overlay (press → release):
 * the ticker renders the drag-time weight shading only inside this window. */
let dragging = false;

export function setGradientToolDragging(v: boolean): void {
  dragging = v;
}

export function getGradientToolDragging(): boolean {
  return dragging;
}

export function setGradientToolDraft(g: GradientCoverage | null): void {
  draft = g;
}

export function getGradientToolDraft(): GradientCoverage | null {
  return draft;
}

export function setGradientToolActiveHandle(handle: string | null): void {
  activeHandle = handle;
}

export function getGradientToolActiveHandle(): string | null {
  return activeHandle;
}

/** Clear all — the gesture's disarm path. */
export function resetGradientToolState(): void {
  draft = null;
  activeHandle = null;
  dragging = false;
}
