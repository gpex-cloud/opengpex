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
 * resizingScaler.ts — the layer-domain REGISTRY for plugin-owned live payload
 * resizing during uniform document resample.
 *
 * WHY THIS EXISTS — the craft-payload container (`Layer.crafts`) carries
 * plugin-merged members whose type definitions are plugin property
 * (`markerData` today; the core model only knows the name, the plugin owns
 * the shape). The uniform resample path (`resampleLayer`'s `resampleUniform`)
 * resizes every core-owned live payload (strokes / penData / textData) itself,
 * but it cannot know a plugin payload's internal px quantities, so a plugin
 * declares a resizing scaler here and the orchestrator merges whatever the
 * scaler returns into the single container update.
 *
 * WHO CONSUMES — `core/layer/services/resizing.ts` (`resampleUniform`): after
 * the core payload patches, it walks `getResizingScalers()` and spreads every
 * non-`undefined` result into the final patch. Scalers are non-overlapping
 * (each returns `undefined` for layers whose payload it does not own),
 * mirroring the engine's vector-source contributor contract.
 *
 * WHO REGISTERS — `core/plugin/registry.ts` forwards every plugin's
 * `contributions.layer.resizingScaler` here at import time, so importing that
 * registry is sufficient to have all scalers in place before the first
 * resample.
 *
 * LEAF MODULE — this file must stay import-free of the plugin registry and of
 * any plugin (it is imported by the resample orchestrator and by the plugin
 * registry's wiring; the dependency arrow only points at `core/types`, where
 * the `ResizingScaler` anchor type lives).
 *
 * ERROR CONTRACT — a scaler that throws does NOT get a local guard: the
 * exception propagates out of `resampleUniform` into `resampleLayer`'s
 * existing catch, which falls back to the destructive flatten resample for
 * that layer. That is the deliberate degrade path (correct pixels, baked
 * structure), so swallowing here would silently skip a payload resize and
 * leave the layer visually wrong at its new size.
 *
 * @module core/layer/contributions/resizingScaler
 */

import type { ResizingScaler } from '@opengpex/editor/core/types';

// Re-exported for the existing import surface: the anchor type lives in
// `core/types/plugins.ts` (it only references core/types symbols), while this
// registry module stays the runtime home next to its consumer.
export type { ResizingScaler };

/** Registered scalers in registration order (the dispatch order). */
const scalers = new Set<ResizingScaler>();

/** Lazy snapshot cache — rebuilt only after a membership change. */
let snapshot: readonly ResizingScaler[] = [];

/**
 * Register a plugin resizing scaler. Idempotent by function identity (a
 * repeated registration of the same scaler — e.g. an HMR double-load — is a
 * no-op). Returns the unregister function; test suites use it to keep
 * registrations from leaking across cases.
 */
export function registerResizingScaler(scaler: ResizingScaler): () => void {
  scalers.add(scaler);
  snapshot = [...scalers];
  return () => {
    if (scalers.delete(scaler)) snapshot = [...scalers];
  };
}

/**
 * Snapshot of the currently registered scalers, in registration order. The
 * array is stable between registrations, so a resample pass can iterate it
 * with zero per-layer allocation.
 */
export function getResizingScalers(): readonly ResizingScaler[] {
  return snapshot;
}

/** Test-only teardown: drop every registered scaler. */
export function resetResizingScalersForTest(): void {
  scalers.clear();
  snapshot = [];
}
