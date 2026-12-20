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
 * translators/vector/sdf — change fingerprint for the `sdf` strategy payloads
 * (analytic primitive fragment solve, consumed today by the marker plugin's
 * rect/ellipse/arrow shapes). The `sdf` translator itself is contributed by
 * the plugin; this module hosts the payload writer-contract token the
 * composite-once raster cache keys on.
 *
 * @module core/engine/pipeline/scene/translators/vector/sdf
 */

import type { SdfShapeParams } from '../../Scene';

/**
 * Full-field change fingerprint for ONE `sdf` source payload (marker / shape
 * primitives) — the composite-once cache key content lane for the SDF
 * renderer. Same standing as {@link strokeSourceFingerprint}: the token's
 * validity is a WRITER CONTRACT of this renderer, so it lives here where the
 * writers are known.
 *
 * WHY THIS SHAPE IS SOUND — the writer contract: `SdfShapeParams` is a flat,
 * immutable value struct; every edit (marker parameter change, colour change,
 * shape-geometry change) replaces the whole object wholesale in the translator
 * output — there is no in-place mutation path. Enumerating EVERY value field
 * is therefore a complete writer contract: any replacement that can change
 * the rendered raster flips at least one lane, and two payloads with
 * identical fields always produce the identical token (plain deterministic
 * `String()` / `join()` serialization, no float re-formatting).
 *
 * `shapeParams` is serialized by walking the FULL array: its length varies per
 * primitive (0 for ellipse … 8 for callout), so fixed indices would both alias
 * different shapes and — worse — hide mutations of trailing scalars (e.g.
 * callout's tailHalfBase at index 7). `join(',')` rides the length
 * implicitly, so value edits AND length edits flip the token.
 *
 * `solverOutline` is deliberately EXCLUDED: it is a deterministic pure
 * function of the enumerated inputs (the analytic polygon solver derives it
 * downstream from prim / size / shapeParams), not an independent writer —
 * including it would re-encode the same information twice and invite the two
 * representations to drift apart.
 *
 * POSITION IS NOT CONTENT: moving a marker changes none of these fields —
 * only the layer's placement (transform / bounding), which rides the static
 * raster key's width×height / scale lanes downstream. A moved marker keeps
 * this token intact, hits the raster cache, and the compositor places the
 * SAME raster at the new position; a resize grows the transient's texel dims
 * and misses on the placement lanes instead.
 */
export function sdfSourceFingerprint(sdf: SdfShapeParams): string {
  return [
    'vector:sdf',
    sdf.prim,
    `${sdf.size[0]},${sdf.size[1]}`,
    String(sdf.strokeWidth),
    sdf.strokeColor.join(','),
    sdf.hasFill ? 1 : 0,
    sdf.fillColor.join(','),
    String(sdf.headScale),
    sdf.antiAliased ? 1 : 0,
    sdf.shapeParams.join(','),
  ].join(':');
}
