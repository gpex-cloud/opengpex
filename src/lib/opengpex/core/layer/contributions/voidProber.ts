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
 * voidProber.ts — the layer-domain REGISTRY for plugin-owned void probes
 * (the layer-picking slot).
 *
 * WHY THIS EXISTS — layer picking answers "did the pointer land on painted
 * content or on empty ink". The void probe (`core/layer/void-probe.ts`)
 * adjudicates the core's own families (image alpha, brush strokes,
 * declarative SDF coverage) itself, but a plugin payload's painted-shape
 * semantics are plugin knowledge (the pen family's flatten + fill/capsule
 * channels today; the core model only knows the payload field name). A plugin
 * declares a void probe here and the void probe consults it after the
 * built-in families decline.
 *
 * WHO CONSUMES — `core/layer/void-probe.ts`: after the built-in branches, it
 * walks `getVoidProbers()` and adopts the first non-`undefined` verdict AS THE
 * FINAL VOID ANSWER (the probe answers in the same VOID semantics the
 * consumer speaks — `true` = pierce through, `false` = content — no
 * inversion anywhere). Probes are non-overlapping (each returns `undefined`
 * for payloads it does not own), mirroring the engine's vector-source
 * contributor contract — `undefined` means "decline", never "no hit".
 *
 * WHO REGISTERS — `core/plugin/registry.ts` forwards every plugin's
 * `contributions.layer.voidProber` here at import time, so importing that
 * registry is sufficient to have all probes in place before the first pick.
 *
 * LEAF MODULE — this file must stay import-free of the plugin registry and of
 * any plugin (it is imported by the void probe and by the plugin registry's
 * wiring; the dependency arrow only points at `core/types`, where the
 * `VoidProber` anchor type lives).
 *
 * ERROR CONTRACT — a probe that throws does NOT get a local guard: the
 * exception propagates out of the pick scan. A probe is a pure predicate over
 * already-committed payloads; throwing means a broken plugin, and swallowing
 * here would silently turn every pick into a whole-box hit.
 *
 * @module core/layer/contributions/voidProber
 */

import type { VoidProber } from '@opengpex/editor/core/types';

// Re-exported for the existing import surface: the anchor type lives in
// `core/types/plugins.ts` (it only references core/types symbols), while this
// registry module stays the runtime home next to its consumer.
export type { VoidProber };

/** Registered probes in registration order (the dispatch order). */
const probes = new Set<VoidProber>();

/** Lazy snapshot cache — rebuilt only after a membership change. */
let snapshot: readonly VoidProber[] = [];

/**
 * Register a plugin void probe. Idempotent by function identity (a repeated
 * registration of the same probe — e.g. an HMR double-load — is a no-op).
 * Returns the unregister function; test suites use it to keep registrations
 * from leaking across cases.
 */
export function registerVoidProber(probe: VoidProber): () => void {
  probes.add(probe);
  snapshot = [...probes];
  return () => {
    if (probes.delete(probe)) snapshot = [...probes];
  };
}

/**
 * Snapshot of the currently registered probes, in registration order. The
 * array is stable between registrations, so a pick pass can iterate it with
 * zero per-call allocation.
 */
export function getVoidProbers(): readonly VoidProber[] {
  return snapshot;
}

/** Test-only teardown: drop every registered probe. */
export function resetVoidProbersForTest(): void {
  probes.clear();
  snapshot = [];
}
