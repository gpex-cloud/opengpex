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
 * public.ts — Whitelisted public geometry exports for plugin code.
 *
 * ── Why this file exists ──────────────────────────────────────────────────────
 *
 * The ESLint rule `no-restricted-imports` (see `eslint.config.mjs`) forbids
 * `plugins/**` from importing internal operators directly:
 *
 *     import ... from '@opengpex/editor/core/geometry/operators/*'   // ❌ blocked in plugins
 *
 * The intent is that plugins should consume geometry through the injected
 * `GeometryService` (`ctx.geometry.*` / `e.geometry.*` / `useEditorServices().geometry`),
 * so that internal operator refactors never ripple into the plugin layer.
 *
 * That rule only guards the `operators/*` subdirectory. Files at the geometry
 * ROOT (this file, `poly-clip.ts`) are NOT blocked
 * and are treated as the deliberate public surface of the geometry engine.
 *
 * ── When to use this file ─────────────────────────────────────────────────────
 *
 * PREFER `GeometryService` (via context / InteractionEvent). Only use this file
 * as an escape hatch for the rare plugin code that genuinely cannot reach a
 * `GeometryService` instance — e.g. a pure utility/helper function with no
 * `ctx` / `e` / React-hook access in scope.
 *
 * ── What may be added here ────────────────────────────────────────────────────
 *
 * ONLY pure, DOM-free functions that are explicitly approved for direct plugin
 * consumption. Each `export` below is effectively an entry on that approved
 * whitelist. Do NOT re-export anything that touches the DOM/Canvas or that
 * carries heavy internal-only semantics — those belong behind the service.
 *
 * Usage from a plugin:
 *     import { <fn> } from '@opengpex/editor/core/geometry/public';
 *
 * ── Current whitelist ─────────────────────────────────────────────────────────
 *
 * - `traceAlphaRings` — the alpha-contour tracer (marching squares →
 *   smoothing/simplification). Consumed by the ClipOptions alpha worker
 *   ("Select from Alpha") and the bake family's outline rebuild
 *   (services/baking.ts); the worker runs outside any service context.
 * - `isPointInPathRings` — the boundary-inclusive even-odd containment test
 *   over point rings. Consumed by the PenOverlay plugin void probe
 *   (`penVoidProber`): the layer void probe's slot dispatch runs outside
 *   any service context, and the probe must keep the same on-edge-inclusive
 *   semantics the core's built-in hit branches use (`isPointInPolygon` above
 *   is a non-boundary variant and would silently shrink the hit target).
 * - `rasterizeRingsToMask` — the contract rings → binary coverage rasterizer
 *   (same pixel membership as the vmask GPU fill-pass, per the shared
 *   pixel-center rule). Consumed by the ClipOptions offset worker: the
 *   morphological path's EDT seed mask is derived in a worker outside any
 *   service context, and its boundary-pixel verdict must be the ONE shared
 *   contract verdict, not a private second rasterizer.
 * - `simplifyOpen` / `simplifyRing` / `computeRingArea` — the ONE
 *   Douglas–Peucker simplification pair and the ONE unsigned shoelace ring
 *   area. Workers with no GeometryService instance (e.g. the magic-wand
 *   worker) consume these directly so the iterative DP and shoelace contracts
 *   stay single-implementation instead of forking per worker bundle.
 * - `computeEdt` — the ONE CPU Euclidean distance-field operator
 *   (Felzenszwalb exact EDT; pixel units, foreground/background seed
 *   classes). Consumed by the ClipOptions offset worker: the morphological
 *   expand/contract verdicts run in a worker outside any service context,
 *   and their distance field must be the ONE CPU authoritative
 *   implementation that the G6 cross-backend parity probe aligns against
 *   the GPU 1+JFA dual-field backend (`shaders/edtJfa`).
 */

export {
  computeRingArea,
  isPointInPolygon,
  polygonToShape,
  rasterizeRingsToMask,
  simplifyOpen,
  simplifyRing,
} from './operators/polygon';
export { isPointInRect, isPointInShape } from './operators/space';
export { isPointInPathRings } from './operators/point2d';
export { traceAlphaRings } from './operators/alpha';
export { computeEdt } from './operators/distanceField';
