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
 * vectorSource.ts — the marker plugin's translation into the engine's vector
 * source vocabulary: business `markerData` → `renderer: 'sdf'` LayerSource.
 *
 * This is the plugin's ENTIRE exposure to the engine's scene assembly. It
 * imports only engine public exports (colour conversion + types) and the
 * shapes' React-free `render.ts` modules; the engine never imports this module —
 * the contributor is wired through the plugin registry's
 * `contributions.engine.vectorSource` slot.
 *
 * @module plugins/base/overlays/MarkerOverlay/contribution
 */

import type { Layer } from '@opengpex/editor/core/types';
import type { MarkerData, MarkerBounding, SdfGeometry } from './marker/types';
import { toWorkingLinearRgba } from '@opengpex/editor/core/color';
import type {
  LayerSource,
  VectorSourceContributor,
  VectorSourceContext,
} from '@opengpex/editor/core/engine/pipeline/scene/translators';
import { rectToSdf } from './marker/shapes/rect/render';
import { ellipseToSdf } from './marker/shapes/ellipse/render';
import { segmentToSdf } from './marker/shapes/line-segment/geometry';
import { radialToSdf } from './marker/shapes/polygon-family/geometry';
import { calloutToSdf } from './marker/shapes/callout/render';
import { sdfSolverOutline } from '@opengpex/editor/core/engine/pipeline/graph/build/vectorRenderers/sdfPolygonSolver';

/** Fill is considered present above this opacity (mirrors "0 = no fill"). */
const FILL_EPSILON = 0.001;

/**
 * Business kind → engine SDF geometry. Each kind owns its translation in
 * `shapes/<kind>/render.ts` (render-side, React-free); this switch is the ONLY
 * place the business discriminant meets the engine primitive vocabulary.
 */
function markerToSdfGeometry(data: MarkerData, size: MarkerBounding): SdfGeometry {
  switch (data.kind) {
    case 'rect':
      return rectToSdf(data, size);
    case 'ellipse':
      return ellipseToSdf(data, size);
    case 'arrow':
    case 'line':
    case 'darrow':
      return segmentToSdf(data);
    case 'star':
    case 'polygon':
      return radialToSdf(data);
    case 'callout':
      return calloutToSdf(data, size);
    default: {
      const _never: never = data;
      void _never;
      throw new Error('unknown marker kind');
    }
  }
}

/**
 * Map a Marker layer to a `vector` {@link LayerSource} (`renderer: 'sdf'`), or
 * `undefined` if the layer is not a marker.
 *
 * `ctx.workingSpace` is the document compositing gamut (always `WORKING_GAMUT`,
 * ProPhoto RGB — see `SceneAssembler` invariant). `ctx.width`/`ctx.height` are the
 * layer's BOUNDING dimensions in LOGICAL pixels (`latestLayer.bounding.w/h`) — they
 * become the `LayerNode.width/height` the compositor places the quad at, so the
 * SDF's `size` MUST use the same numbers, not `layer.width` (which may differ from
 * the bounding box). The shader resolves sub-pixel AA at the render target's density
 * via `fwidth`.
 */
function markerToVectorSource(
  layer: Layer,
  ctx: VectorSourceContext,
): LayerSource | undefined {
  const data = layer.crafts?.markerData;
  if (!data || layer.type !== 'vector') return undefined;

  const w = Math.max(1, ctx.width ?? 0);
  const h = Math.max(1, ctx.height ?? 0);

  const strokeColor = toWorkingLinearRgba(data.stroke.color, ctx.workingSpace);

  // fill is a required field on MarkerDataBase; "no fill" is expressed as opacity 0.
  const fillOpacity = data.fill.opacity ?? 0;
  const fillLinear = toWorkingLinearRgba(data.fill.color, ctx.workingSpace);
  const fillColor: readonly [number, number, number, number] = [
    fillLinear[0],
    fillLinear[1],
    fillLinear[2],
    fillLinear[3] * fillOpacity,
  ];

  const geometry = markerToSdfGeometry(data, { w, h });

  return {
    kind: 'vector',
    renderer: 'sdf',
    sdf: {
      prim: geometry.prim,
      size: [w, h],
      strokeWidth: data.stroke.width,
      strokeColor,
      hasFill: fillOpacity > FILL_EPSILON,
      fillColor,
      headScale: geometry.headScale ?? 0,
      // AA defaults ON: only an explicit `false` on the business data opts out.
      antiAliased: data.antiAliased !== false,
      shapeParams: geometry.shapeParams,
      // L2 analytic coverage: expand the shape to its exact polygon outline
      // for the polygon prims (star / callout / line-segment / rounded_rect).
      // The ellipse deliberately stays OFF the solver (null, no warn): the
      // exact `sdf_ellipse` distance field renders the true continuous curve
      // at every zoom, while a polygonized ellipse is capped by the uniform
      // vertex budget and shows visible facets on large shapes. Null also
      // when an expansion degenerates or exceeds the vertex budget (warns).
      solverOutline: sdfSolverOutline(
        geometry.prim, [w, h], data.stroke.width, geometry.shapeParams,
        geometry.headScale ?? 0,
      ) ?? undefined,
    },
  };
}

/** The marker plugin's entire exposure to the engine's vector-source registry.
 *  The produced source doubles as the hit-test truth: the engine's void probe
 *  adjudicates it from the SAME geometry the renderer paints — polygon prims
 *  derive even-odd coverage rings from the analytic `solverOutline` (engine-side
 *  `sdfCoverage`: filled → outer ring only, stroke-only → outer+inner band),
 *  while the ellipse family is answered analytically from the exact distance
 *  field the shader itself rasterizes with (the ellipse carries no outline by
 *  design). Either way hit and render share one artifact. */
export const markerContributor: VectorSourceContributor = {
  toolId: 'marker',
  translate: markerToVectorSource,
};

// The payload-side twin of the translator above: when a uniform document
// resample scales a marker layer non-destructively, the layer service merges
// this scaler's patch so the stored px quantities follow the scaled bounding
// (see `marker/transform.ts` for the complete field contract).
export { markerResizingScaler } from './marker/transform';
