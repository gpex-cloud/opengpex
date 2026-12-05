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
 * vector.ts — Engine-neutral volatile preview protocol for in-flight vector
 * gestures that create their persisted layer on pointer-up rather than
 * pointer-down.
 *
 * The tool writes an ephemeral Layer snapshot into `volatile.transient` under
 * `VECTOR_TRANSIENT_KEY`; `RenderController` forwards it to
 * `SceneAssembler.composeView`, which inserts the assembled `LayerNode` at the
 * requested z-order without invalidating `SceneContentCache` or dispatching to
 * Redux `frame.layers`.
 */

import type { Layer } from '@opengpex/editor/core/types';

/** Transient key carrying an in-flight ephemeral vector preview layer. */
export const VECTOR_TRANSIENT_KEY = 'vector';

/** Payload for the ephemeral vector preview transient slot. */
export interface VectorPreviewPayload {
  readonly frameId: string;
  /**
   * Ephemeral preview layer. Its id IS the handover guard: gestures that bake
   * a committed layer on pointer-up pre-allocate the FINAL id here, so once
   * `frame.layers.byId[layer.id]` exists `RenderController` drops the preview
   * in the exact same frame the real layer renders (zero blank/double flash).
   */
  readonly layer: Layer;
  /** Optional z-order anchor: insert right after this layer id (defaults to stack top). */
  readonly insertAfterLayerId?: string;
}

/**
 * Reads the in-flight ephemeral vector preview payload from the fast-track
 * transient store, or undefined when no vector preview is in flight (or the
 * payload is malformed — readers must never crash on a partial fast-track
 * write). This is the engine-side reader over the same slot the tool writes;
 * consumers on both sides take the payload from this module so the wire
 * contract stays single-sourced. The payload is returned BY REFERENCE when
 * it passes the shape guard: the render bridge's dirty check compares
 * consecutive reads for identity, so a reader that rebuilt the object every
 * call would dirty every frame.
 */
export function vectorPreviewOf(
  transient: Record<string, Record<string, unknown>> | undefined,
): VectorPreviewPayload | undefined {
  const t = transient?.[VECTOR_TRANSIENT_KEY] as unknown as VectorPreviewPayload | undefined;
  if (!t || typeof t.frameId !== 'string' || !t.layer || typeof t.layer !== 'object') return undefined;
  return t;
}
