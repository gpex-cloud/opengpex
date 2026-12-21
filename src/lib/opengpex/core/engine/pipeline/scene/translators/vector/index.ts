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
 * translators/vector — the vector arm of the business → engine translation
 * seam (SceneTranslator family): the SINGLE vector-source REGISTRY.
 *
 * ARCHITECTURAL IDENTITY — this module owns the vector-source REGISTRY: the
 * vocabulary of pixel-production strategies, the contributor contract, and the
 * dispatcher that consults it. The engine itself knows NO tool: each tool
 * (built-in or plugin) contributes a translator (pure: `Layer` payload →
 * engine-neutral `LayerSource`) and the dispatcher walks the registry until one
 * recognizes the layer. Built-in strategies self-register at module load below
 * (their translators live in the sibling modules `stroke.ts`, `text.ts` and
 * `dab.ts`); plugin tools register through the plugin registry
 * (`core/plugin/registry.ts`), which forwards every plugin's
 * `contributions.engine.vectorSource` — so importing that registry is
 * sufficient to have ALL contributors in place before the first scene
 * assembly (production, engine tests, and headless pipelines alike).
 *
 * Registration contract: translators are non-overlapping — a contributor
 * returns `undefined` for any layer whose payload it does not own, and the
 * dispatcher takes the first non-`undefined` result. No dispatch ordering
 * guarantee exists or is needed; a new tool therefore plugs in with ZERO
 * edits to this file.
 *
 * Source vocabulary (engine pixel-production strategies, NOT tool identities):
 *   • `sdf`    — analytic primitive fragment solve (consumed today by the
 *     marker plugin's rect/ellipse/arrow shapes; its payload fingerprint
 *     lives in the sibling `sdf.ts`)
 *   • `stroke` — compute-extruded ribbon from a packed point stream (vector brush)
 *   • `text`   — GPU glyph quads over a coverage atlas (text; CPU layout runs in
 *     the translator, the GPU side never re-computes layout)
 *
 * All colours are converted ONCE into the document WORKING gamut (ProPhoto RGB)
 * linear light via `toWorkingLinearRgba`; the shared drawLayer tail applies
 * layer opacity / blend downstream for every strategy alike.
 *
 * @module core/engine/pipeline/scene/translators/vector
 */

import type { Layer, GamutId } from '@opengpex/editor/core/types';
import type { TextMeasureContext } from '@opengpex/editor/core/engine/text/textLayout';
import type { LayerSource } from '../../Scene';
import { strokeToVectorSource } from './stroke';
import { textToVectorSource } from './text';
import { dabToVectorSource } from './dab';

// Re-exported: the contributor contract's input/output types travel with it.
export type { LayerSource };

// ─── contributor registry (the one routing point) ───────────────────────────

/** Per-strategy extras forwarded to translators; each picks what it needs. */
export interface VectorSourceOptions {
  /** Explicit bounding dims (SDF translators take them explicitly; stroke/text read `layer.bounding`). */
  readonly width?: number;
  readonly height?: number;
  /** Injectable measure surface (text; tests only — production uses the shared canvas). */
  readonly measureContext?: TextMeasureContext;
}

/** Everything a translator may need to translate one layer. */
export interface VectorSourceContext {
  /** Document compositing gamut (always WORKING_GAMUT — see SceneAssembler invariant). */
  readonly workingSpace: GamutId;
  /** Explicit bounding dims (required by SDF translators; missing ⇒ the caller
   *  silently misplaces the shape — SceneAssembler always supplies them). */
  readonly width?: number;
  readonly height?: number;
  /** Injectable measure surface (text; tests only). */
  readonly measureContext?: TextMeasureContext;
}

/** A vector tool's entire exposure to the engine: one pure translator. */
export interface VectorSourceContributor {
  /** Registration/dedup key; engine dispatch logic never branches on it. */
  readonly toolId: string;
  /** Translate a business layer into an engine-neutral source, or `undefined`
   *  for layers whose payload this tool does not own (non-overlap contract). */
  translate(layer: Layer, ctx: VectorSourceContext): LayerSource | undefined;
}


const contributors = new Map<string, VectorSourceContributor>();

/** Register a contributor (idempotent by toolId; later registration wins).
 *  Returns the unregister function. Plugin contributors are wired by
 *  `core/plugin/registry.ts`; built-in engine strategies self-register at this
 *  module's load below. */
export function registerVectorSourceContributor(c: VectorSourceContributor): () => void {
  contributors.set(c.toolId, c);
  // Identity-checked removal: an unregister from an OVERWRITTEN registration
  // must not evict the newer contributor that now owns the key.
  return () => {
    if (contributors.get(c.toolId) === c) contributors.delete(c.toolId);
  };
}

/** Test-only teardown: drop every contributor (including built-ins). */
export function resetVectorSourceContributorsForTest(): void {
  contributors.clear();
}

/**
 * Translate a business layer into an engine-neutral vector {@link LayerSource}
 * by walking the contributor registry. Translators are non-overlapping (each
 * returns `undefined` for foreign payloads), so first non-`undefined` wins and
 * no ordering guarantee is needed. `undefined` overall ⇒ the caller falls
 * through to the ordinary raster path (this dispatcher never fabricates a
 * bitmap branch).
 */
export function layerToVectorSource(
  layer: Layer,
  workingSpace: GamutId,
  opts?: VectorSourceOptions,
): LayerSource | undefined {
  const ctx: VectorSourceContext = { workingSpace, ...opts };
  for (const c of contributors.values()) {
    const src = c.translate(layer, ctx);
    if (!src) continue;
    // The dispatch IS the kind boundary, so the arm declares its neighbourhood
    // crop-completion policy HERE, once, on its own production: a vector
    // transient's texture edges are PAD (stroke half-width plus anti-alias
    // headroom), not content edges, so a layer carrying edge feathers or
    // adjustment blur stages needs `layer.crop` present — without it
    // `resolveFeatherWindow` returns undefined and EdgeFeatherPass degrades to
    // feathering the WHOLE transient texture (the layer visually shrinks
    // anchored at its texture's top-left), and the maskless blur's read window
    // clamps at the transient TEXTURE edge, cutting the halo at the layer's
    // bbox exactly like an un-feathered decay. The assembler completes the
    // crop with the full extent from this declared policy when the lanes are non-empty and no
    // explicit crop exists; a cropped vector fragment keeps its own crop
    // verbatim, and selection-confined blurs are unaffected (their confinement
    // lives in the baked coverage mask, so the crop cannot make them spill).
    // This is deliberately a VECTOR-only declaration: routed raster
    // edge-feather semantics (whole-source feather over a full-bleed texture)
    // are accepted, real-device-verified behavior and must not be disturbed,
    // and a cropped raster fragment shares a larger source ASSET whose
    // cut-away pixels must never leak into a blur halo. The assembler stays
    // source-kind-blind: it reads the declared lane, never a kind literal.
    // (`kind` narrowing is defensive only — the historical union typing lets a
    // strategy declare any arm, but all of them produce vector sources.)
    return src.kind === 'vector' ? { ...src, cropCompletion: 'fullExtent' } : src;
  }
  return undefined;
}

// Built-in engine strategies: translators live in the sibling modules, but
// they register through the same registry as plugin contributors (module load
// = registration, so any importer of this module always sees them).
registerVectorSourceContributor({
  toolId: 'stroke',
  translate: (layer, ctx) => strokeToVectorSource(layer, ctx.workingSpace),
});
registerVectorSourceContributor({
  toolId: 'text',
  translate: (layer, ctx) => textToVectorSource(layer, ctx.workingSpace, ctx.measureContext),
});
registerVectorSourceContributor({
  toolId: 'dabBrush',
  translate: (layer, ctx) => dabToVectorSource(layer, ctx.workingSpace),
});
