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
 * void-probe.ts — the layer's void probe: the content gate for layer picking.
 *
 * One probe, several adjudication paths, each mirroring the implementation
 * that renders that family:
 *
 *   - image → bitmap alpha probe (alphaAtTexel, bitmap via injected deps);
 *   - vector brush strokes → swept-disc trajectory test mirroring the stroke
 *     extrude compute's coverage model;
 *   - declarative SDF shapes (plugin-contributed vector sources — markers)
 *     → even-odd over the render source's own analytic `solverOutline`
 *     (polygon prims: star / callout / line-segment / rounded_rect), or the
 *     exact analytic distance field for the ellipse family (the ellipse has
 *     no solver outline by design — the GPU renders it from the closed-form
 *     `sdf_ellipse` field, so the probe mirrors that same geometry). Hit and
 *     render read ONE produced artifact, so they cannot drift;
 *   - registered plugin payloads → the `contributions.layer.voidProber`
 *     slot (see below).
 *
 * SLOT DISPATCH: after the built-in families decline (`undefined`), the probe
 * walks `getVoidProbers()` and adopts the first non-`undefined` verdict AS THE
 * FINAL ANSWER — registered probes speak the same VOID semantics this module
 * speaks (`true` = pierce, `false` = content, `undefined` = decline), so no
 * inversion happens anywhere. The pen family is the founding plugin probe
 * (PenOverlay) — it used to be a built-in branch here and moved out with its
 * flatten + fill/capsule logic when it pluginized (the renderer-shaped HIT
 * judgment runs inside the plugin; the exit flips it into VOID). The built-in
 * image/strokes/SDF families never route through the slot.
 *
 * SEAM: this module lives in `core/layer` and never imports `core/engine`
 * (the engine must not be a layer-domain dependency, and the probe is the
 * layer domain's own gate). The two engine facilities it needs arrive
 * injected through {@link VoidProbeDeps}: the bitmap resolver (production
 * binds `imageBitmapCache.getOrFetch`) and the render-source resolver
 * (production binds `layerToVectorSource` over the working gamut with the
 * layer's bounding dims — the gamut choice belongs to the injector).
 *
 * Contract: returns `true` when the point is
 * over empty content (pointer pierces underneath), `false` when content is
 * confirmed, and `undefined` to degrade (keep the geometric hit) whenever a
 * faithful CPU answer is impossible — non-bitmap content, GPU-composited
 * bitmap masks, cold-cache bitmaps (hover must never trigger a decode),
 * non-browser environment, or a content family no adjudicator owns.
 *
 * @module core/layer/void-probe
 */

import type { Layer, Point2D, StrokeData } from '@opengpex/editor/core/types';
import { getVoidProbers } from './contributions/voidProber';
import { geometry } from '@opengpex/editor/core/geometry';

/**
 * Structural view of the engine-neutral `LayerSource` union
 * (`core/engine/pipeline/scene/Scene`) narrowed to what the SDF branch reads.
 * Declared locally so this module stays engine-free: the real union is
 * structurally assignable to this superset view, and narrowing on the
 * `kind`/`renderer` discriminants then reading the optional `sdf` member is
 * type-safe without naming the engine type.
 */
interface ProbeVectorSource {
  readonly kind: string;
  readonly renderer?: string;
  readonly sdf?: {
    /** The SDF primitive discriminant (`'ellipse'`, `'star'`, …). */
    readonly prim?: string;
    /** Shape-local base size [width, height] in layer-local logical px. */
    readonly size?: readonly [number, number];
    /** Stroke width in layer-local logical px. */
    readonly strokeWidth?: number;
    readonly solverOutline?: { readonly outer: readonly number[]; readonly inner: readonly number[] };
    readonly hasFill: boolean;
  };
}

/**
 * Engine facilities the void probe needs, injected by the caller (the layer
 * service's pick scan binds the production implementations; tests bind stubs,
 * which is what keeps this module engine-free and Node-testable).
 */
interface VoidProbeDeps {
  /**
   * Bitmap resolver for the image branch: production binds
   * `imageBitmapCache.getOrFetch` — a cold-cache `undefined` degrades (the
   * probe must never trigger a decode on the hover path).
   */
  readonly getBitmap: (assetId: string) => ImageBitmap | undefined;
  /**
   * Render-source resolver for the declarative SDF branch: production binds
   * `layerToVectorSource(layer, WORKING_GAMUT, { width, height })` with the
   * layer's bounding dims (the SDF translators need explicit dims; the
   * compositing gamut is the injector's choice). The WeakMap memo below keeps
   * repeated picks over the same untouched layer free.
   */
  readonly getVectorSource: (layer: Layer) => ProbeVectorSource | undefined;
}

// ─────────────────────── Alpha probe (hit-test pass-through) ───────────────────────

/**
 * Lazily created 1x1 readback scratch canvas. Drawing the 1x1 source rect of a
 * bitmap into it and reading it back with `getImageData` yields the alpha byte
 * under the point. A single module-level scratch avoids per-call canvas
 * construction, and `willReadFrequently` keeps it on the software backend,
 * dodging the GPU-canvas readback sync penalty on hover-frequency reads.
 * `null` means the environment has no OffscreenCanvas (Node tests / SSR).
 */
let alphaProbeCtx: OffscreenCanvasRenderingContext2D | null | undefined;

function getAlphaProbeContext(): OffscreenCanvasRenderingContext2D | null {
  if (alphaProbeCtx !== undefined) return alphaProbeCtx;
  if (typeof OffscreenCanvas === 'undefined') {
    alphaProbeCtx = null;
    return alphaProbeCtx;
  }
  const canvas = new OffscreenCanvas(1, 1);
  alphaProbeCtx = canvas.getContext('2d', { willReadFrequently: true });
  return alphaProbeCtx;
}

/**
 * alphaAtTexel: Read the alpha byte (0-255) of `bitmap` at point `p` in
 * BITMAP PIXEL coordinates, or `undefined` when the environment cannot
 * perform CPU canvas readbacks. This is the pure bitmap-domain probe — no
 * layer knowledge, no cache access: the caller decides WHICH bitmap to probe
 * and whether probing is meaningful.
 *
 * The name pins the discrete semantics: the point is resolved to a single
 * texel by exact source-rect sampling (`floor` to the pixel grid), never by
 * destination scaling — fractional coordinates quantize down. A point outside
 * the bitmap extent answers 0 (fully transparent) — the bitmap IS the content
 * extent. Module-private: the only consumer is `hitVoidOfLayerAtPoint`'s
 * image branch.
 */
function alphaAtTexel(bitmap: ImageBitmap, p: Point2D): number | undefined {
  const px = Math.floor(p.x);
  const py = Math.floor(p.y);
  if (px < 0 || py < 0 || px >= bitmap.width || py >= bitmap.height) return 0;

  const ctx = getAlphaProbeContext();
  if (!ctx) return undefined;

  ctx.clearRect(0, 0, 1, 1);
  ctx.drawImage(bitmap, px, py, 1, 1, 0, 0, 1, 1);
  return ctx.getImageData(0, 0, 1, 1).data[3];
}

// ─────────────── Content-hit resolution (per-layer adjudication) ───────────────

/**
 * HIT_TOLERANCE_PX: hit tolerance in local px, added to the nominal radius.
 * Matches the inclusive on-edge semantics of the geometric hit branches: a
 * point exactly on the stroke boundary is a hit, and one pixel of slop
 * forgives sub-pixel rounding between the declared tip size and the rendered
 * coverage. Shared by the built-in stroke branch and by plugin probes (the
 * pen capsule imports it) so every family keeps the same on-edge generosity.
 */
export const HIT_TOLERANCE_PX = 1;

/**
 * Squared distance from `p` to the closed segment a→b. Degenerate → to a.
 * Exported for the plugin probes (the pen capsule band rides the same
 * segment-distance primitive as the built-in stroke branch — one contract,
 * one implementation).
 */
export function pointSegmentDistanceSq(p: Point2D, a: Point2D, b: Point2D): number {
  const ex = b.x - a.x;
  const ey = b.y - a.y;
  const lenSq = ex * ex + ey * ey;
  if (lenSq < 1e-12) {
    const dx = p.x - a.x;
    const dy = p.y - a.y;
    return dx * dx + dy * dy;
  }
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * ex + (p.y - a.y) * ey) / lenSq));
  const dx = p.x - (a.x + t * ex);
  const dy = p.y - (a.y + t * ey);
  return dx * dx + dy * dy;
}

/**
 * isPointInStrokeLayer: Does the point lie on any stroke of a brush-collection
 * layer? Mirrors the engine's stroke extrude model (the sweep of discs of
 * radius `size × pressure / 2` riding the trajectory — see the vector
 * translator's width lane packing). Per stroke, three gates, all in the
 * stroke's box-local frame:
 *
 *   1. box fast screen — outside the snug box expanded by the maximum reach,
 *      the stroke cannot reach the point (most strokes exit here);
 *   2. confinement gate — a stroke drawn inside a selection only paints (and
 *     therefore only hits) inside that frozen snapshot; the rings travel with
 *     the stroke in box-local coordinates, so the containment test uses the
 *     same re-based point as the trajectory;
 *   3. trajectory distance — per-segment radius uses the interpolated
 *     pressure of the segment endpoints (the discs at both ends bound the
 *     swept band between them).
 *
 * Soft-edge semantics (decision D1 of the vector-content-hit spec): the hit
 * radius is the nominal tip radius. Softer brushes (hardness < 1) fade before
 * that radius, so their faint fringe stays clickable — deliberately generous.
 * Tightening to the 50%-coverage isoline needs this renderer's smoothstep
 * formula pinned first; deferred until on-device feedback.
 */
function isPointInStrokeLayer(strokes: readonly StrokeData[], p: Point2D): boolean {
  for (const stroke of strokes) {
    const box = stroke.box;
    // Re-base into the stroke's box-local frame (trajectory + confinement both
    // live there — the renderer re-bases both by the same box shift). Legacy
    // strokes without a box kept layer-local points; the persistence migration
    // gives every stroke a box, so absent box = origin 0.
    const lx = p.x - (box?.x ?? 0);
    const ly = p.y - (box?.y ?? 0);

    // Gate 1: snug-box fast screen. The box bounds the TRAJECTORY; the swept
    // discs plus the hit tolerance reach beyond it, so the screen expands by
    // maxReach = max tip radius + tolerance on every side.
    if (box) {
      let maxHalf = 0;
      for (const pt of stroke.points) {
        const half = (stroke.size * pt.pressure) / 2;
        if (half > maxHalf) maxHalf = half;
      }
      const reach = maxHalf + HIT_TOLERANCE_PX;
      if (lx < -reach || ly < -reach ||
          lx > box.w + reach || ly > box.h + reach) {
        continue;
      }
    }

    // Gate 2: frozen selection snapshot — outside it the stroke never paints.
    if (stroke.confinement) {
      if (!geometry.space.isPointInPathRings({ x: lx, y: ly }, stroke.confinement.rings)) {
        continue;
      }
    }

    // Gate 3: distance to the swept-disc trajectory.
    const pts = stroke.points;
    const n = pts.length;
    if (n === 0) continue;
    if (n === 1) {
      const half = (stroke.size * pts[0].pressure) / 2 + HIT_TOLERANCE_PX;
      const dx = lx - pts[0].x;
      const dy = ly - pts[0].y;
      if (dx * dx + dy * dy <= half * half) return true;
      continue;
    }
    for (let i = 0; i < n - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const half = (stroke.size * Math.max(a.pressure, b.pressure)) / 2 + HIT_TOLERANCE_PX;
      if (pointSegmentDistanceSq({ x: lx, y: ly }, a, b) <= half * half) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Transparency threshold (0-255) for the bitmap alpha probe: samples below it
 * read as "no ink here". Baked into the probe — no caller has ever
 * needed a different value (add an option only when one shows up).
 */
const ALPHA_TRANSPARENCY_THRESHOLD = 10;

/**
 * Analytic ellipse coverage descriptor: the translated SDF source's ellipse
 * family resolved to the scalars the analytic ink test needs. The ellipse
 * carries no `solverOutline` (polygonizing a curve under the fixed vertex
 * budget visibly facets it — the engine renders it from the exact
 * `sdf_ellipse` distance field instead), so its void verdict is computed from
 * the same geometry the GPU solves: an ellipse centred in the layer box with
 * semi-axes = half the box, plus the paint mode.
 */
interface SdfEllipseCoverage {
  readonly cx: number;
  readonly cy: number;
  readonly rx: number;
  readonly ry: number;
  readonly strokeWidth: number;
  readonly hasFill: boolean;
}

/**
 * One layer's declarative SDF coverage: even-odd rings for the polygon prims,
 * the analytic ellipse descriptor for the ellipse family, or `null` = no
 * declarative SDF source / nothing this probe can adjudicate faithfully (the
 * caller keeps the geometric hit).
 */
type SdfCoverage = Point2D[][] | SdfEllipseCoverage | null;

/**
 * Exact signed distance from `p` to the axis-aligned ellipse centred at
 * `(cx, cy)` with semi-axes `(rx, ry)` — negative inside, zero on the outline,
 * positive outside. This is the TypeScript twin of the WGSL `sdf_ellipse` in
 * the engine's SDF shader math (the function that actually rasterizes the
 * ellipse), so the probe answers the SAME field the pixels see:
 *
 * - a collapsed semi-axis degenerates to the capsule distance of a segment;
 * - the centre column's closest point is the minor vertex;
 * - the centre row: outside the evolute (|qx| > (a²−b²)/a) the closest point
 *   is the major vertex, INSIDE the evolute it is the perpendicular foot with
 *   cos t = a·qx/(a²−b²) — the axis endpoints sit on the field's medial-axis
 *   ridge there and a naive vertex distance would be wrong;
 * - the general quadrant solves the closest-point Lagrange multiplier λ of
 *   F(λ) = a²·qx²/(a²+λ)² + b²·qy²/(b²+λ)² − 1 by bisection. F is strictly
 *   decreasing on (−b², ∞), so the root is unique and bisection is
 *   unconditionally convergent (no Newton branch flips); 24 iterations match
 *   the shader's convergence budget. The closest point is
 *   (a²·qx/(a²+λ), b²·qy/(b²+λ)).
 *
 * The SIGN always comes from the exact ellipse inequality
 * `(qx/a)² + (qy/b)² < 1`, never from the iteration, so the zero set is the
 * true outline even where the bisection's magnitude is at its tolerance floor.
 * Kept file-local: the ellipse family has exactly one consumer (this probe's
 * declarative branch) and the engine must not grow a geometry API for it.
 */
function signedDistanceToEllipse(
  px: number, py: number, cx: number, cy: number, rx: number, ry: number,
): number {
  // Normalize so a = the major semi-axis (the WGSL accepts either order).
  const a = Math.max(rx, ry);
  const b = Math.min(rx, ry);
  // Work in the abs() quadrant — the field is symmetric in both axes.
  const qx = Math.abs(px - cx);
  const qy = Math.abs(py - cy);
  // Degenerate: a collapsed semi-axis is a segment (the capsule distance) —
  // unsigned, mirroring the WGSL's segment building block exactly.
  if (b < 1e-6) {
    const a2 = a * a;
    const h = Math.min(Math.max((qx * a) / Math.max(a2, 1e-4), 0), 1);
    return Math.hypot(qx - a * h, qy);
  }
  // Centre column (qx == 0): the closest point is the minor vertex. The WGSL's
  // inside/outside select folds to this one expression in exact arithmetic.
  if (qx < 1e-9) {
    return qy - b;
  }
  // Centre row (qy == 0): outside the evolute the major vertex wins; inside it
  // the perpendicular foot (cos t = a·qx/(a²−b²)) is the true closest point.
  if (qy < 1e-9) {
    const evolute = (a * a - b * b) / a;
    if (qx >= evolute) {
      return qx - a;
    }
    const ct = (a * qx) / (a * a - b * b);
    const footX = a * ct;
    const footY = b * Math.sqrt(1 - ct * ct);
    return -Math.hypot(qx - footX, footY);
  }
  // General quadrant: bisect the Lagrange multiplier λ over (−b², 2a²+1].
  const a2 = a * a;
  const b2 = b * b;
  const qx2 = qx * qx;
  const qy2 = qy * qy;
  let lo = -b2;
  let hi = 2 * a2 + 1;
  let v1 = 0;
  let v2 = 0;
  for (let i = 0; i < 24; i++) {
    const lam = (lo + hi) * 0.5;
    v1 = a2 / (a2 + lam);
    v2 = b2 / (b2 + lam);
    const f = (v1 * v1 * qx2) / a2 + (v2 * v2 * qy2) / b2 - 1;
    if (f > 0) {
      lo = lam;
    } else {
      hi = lam;
    }
  }
  const closestX = v1 * qx;
  const closestY = v2 * qy;
  const dist = Math.hypot(qx - closestX, qy - closestY);
  // Exact zero set: |p/r| == 1 is the outline, < 1 inside.
  const inside = (qx / a) * (qx / a) + (qy / b) * (qy / b) < 1;
  return inside ? -dist : dist;
}

/**
 * Analytic ink verdict for the ellipse family, mirroring the legacy analytic
 * fragment path's paint model (SVG fill-then-stroke over the exact distance
 * field `d`):
 *
 * - `hasFill`: the fill paints the WHOLE shape (`d ≤ 0`) and the band
 *   composites over it — every interior point is content;
 * - stroke-only: the band is the shape minus the stroke-eroded interior,
 *   i.e. `−strokeWidth < d ≤ 0`; the hollow interior (`d ≤ −strokeWidth`) and
 *   the exterior (`d > 0`) are void and pierce. A non-positive stroke width
 *   means no band ink at all — the whole plane is void (pierce), matching the
 *   render where the stroke paints nothing.
 *
 * Frame contract: `p` arrives in LAYER-LOCAL coordinates (the same frame the
 * pick scan hands every probe) and the helper subtracts the ellipse centre
 * internally — exactly the `sdf_ellipse(p − c, c)` framing the fragment shader
 * solves in, so hit and render cannot drift.
 *
 * Boundary parity with the rings family: the outline (`d = 0`) is inclusive
 * ink on both paths, and this branch deliberately adds NO hit tolerance — the
 * declarative SDF families adjudicate on the exact geometry (the same
 * no-tolerance convention the rings path runs), unlike the brush-stroke
 * branch whose swept discs carry the one-pixel slop.
 */
function isPointInSdfEllipseInk(p: Point2D, e: SdfEllipseCoverage): boolean {
  const d = signedDistanceToEllipse(p.x, p.y, e.cx, e.cy, e.rx, e.ry);
  if (d > 0) return false;
  return e.hasFill || d > -e.strokeWidth;
}

/**
 * Declarative SDF coverage for a layer, derived from the layer's TRANSLATED
 * RENDER SOURCE (the same `LayerSource` the compositor consumes — hit and
 * render read one produced artifact, so they cannot drift). Two families:
 *
 * - polygon prims (star / callout / line-segment / rounded_rect): even-odd
 *   rings over the source's own analytic `solverOutline`. The ring-set
 *   semantics follow the paint mode: a filled shape's interior is all content
 *   (outer ring only), a stroke-only shape's even-odd over outer+inner is
 *   exactly the stroke band (hollow pierces);
 * - the ellipse family: an {@link SdfEllipseCoverage} descriptor — the ellipse
 *   has no solver outline by design, so the probe adjudicates analytically
 *   (see `isPointInSdfEllipseInk`) from the same centred box geometry the
 *   shader's distance field uses.
 *
 * `null` = no declarative SDF source, no rings the source declares, or a
 * degenerate ring — the caller keeps the geometric hit.
 *
 * Cost guards: only `vector` layers can carry a declarative SDF source (text /
 * color / group never do — skipping them avoids wasted translator work such
 * as a text layout pass), and a WeakMap memo on the layer's object identity
 * keeps repeated picks over the same untouched layer free (layers are
 * immutable patches: any geometry change produces a new object and a fresh
 * translation — the same reference-identity memo pattern the plugin probes
 * use for their flatten caches). The memo caches the COVERAGE (rings or
 * descriptor), not the verdict: the ellipse ink test itself is cheap scalar
 * math and stays uncached, while the source translation feeding it (colour
 * conversion + geometry build) is the part worth memoizing.
 */
const sdfCoverageMemo = new WeakMap<Layer, SdfCoverage>();

function sdfCoverage(layer: Layer, deps: VoidProbeDeps): SdfCoverage {
  if (layer.type !== 'vector') return null;
  if (sdfCoverageMemo.has(layer)) return sdfCoverageMemo.get(layer) ?? null;
  const source = deps.getVectorSource(layer);
  let coverage: SdfCoverage = null;
  if (source && source.kind === 'vector' && source.renderer === 'sdf') {
    const sdf = source.sdf;
    if (sdf && sdf.prim === 'ellipse' && sdf.size) {
      // The shader's ellipse is centred in the layer box with semi-axes =
      // half the box (shape geometry fully implied by `size`). Degenerate
      // boxes (non-finite or non-positive extents → non-positive semi-axes)
      // decline: no descriptor, the caller keeps the geometric hit — the
      // analytic verdict must never run on geometry the GPU cannot render
      // meaningfully, and a declined verdict can never produce a NaN answer.
      const [w, h] = sdf.size;
      if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
        coverage = {
          cx: w / 2,
          cy: h / 2,
          rx: w / 2,
          ry: h / 2,
          // A non-positive stroke width carries no band ink: clamp to 0 so
          // the stroke-only band test (−sw < d ≤ 0) empties out instead of
          // inverting into a phantom band.
          strokeWidth: Math.max(0, sdf.strokeWidth ?? 0),
          hasFill: sdf.hasFill,
        };
      }
    } else {
      const outline = sdf?.solverOutline;
      if (outline && outline.outer.length >= 6) {
        const toRing = (flat: readonly number[]): Point2D[] => {
          const ring: Point2D[] = [];
          for (let i = 0; i + 1 < flat.length; i += 2) {
            ring.push({ x: flat[i], y: flat[i + 1] });
          }
          return ring;
        };
        const outer = toRing(outline.outer);
        if (outer.length >= 3) {
          if (sdf!.hasFill) {
            coverage = [outer];
          } else {
            const inner = toRing(outline.inner);
            coverage = inner.length >= 3 ? [outer, inner] : [outer];
          }
        }
      }
    }
  }
  sdfCoverageMemo.set(layer, coverage);
  return coverage;
}

export function hitVoidOfLayerAtPoint(
  layer: Layer,
  p: Point2D,
  deps: VoidProbeDeps,
): boolean | undefined {
  // The built-in families below adjudicate the content they render; the
  // declarative branch derives coverage from the layer's translated render
  // source (plugin-contributed SDF shapes — markers), and the slot dispatch
  // hands plugin-owned payloads to their registered probes. `undefined`
  // overall keeps the geometric hit (degrade, never reject).

  // 1. Bitmap alpha (image layers): the CPU bitmap predates GPU-stage
  //    opacity/blend by design — a semi-transparent layer must stay clickable.
  if (layer.type === 'image') {
    if (layer.bitmapMasks && layer.bitmapMasks.length > 0) return undefined;
    // Internal cache key (the asset id the decode lands under).
    const bitmap = deps.getBitmap(layer.assetId);
    if (!bitmap) return undefined; // Cold asset — degrade, never fetch on hover.
    const alpha = alphaAtTexel(bitmap, p);
    if (alpha === undefined) return undefined;
    return alpha < ALPHA_TRANSPARENCY_THRESHOLD;
  }

  // 2. Brush-stroke collections (vector renderer: swept-disc extrude).
  if (layer.crafts?.strokes || layer.crafts?.strokeData) {
    const strokes = layer.crafts.strokes ?? (layer.crafts.strokeData ? [layer.crafts.strokeData] : []);
    return !isPointInStrokeLayer(strokes, p);
  }

  // 3. Declarative SDF coverage (plugin-contributed vector sources): even-odd
  //    over the render source's own analytic outline for the polygon prims,
  //    the exact analytic distance field for the ellipse family (no outline by
  //    design — see sdfCoverage).
  const coverage = sdfCoverage(layer, deps);
  if (coverage) {
    if (Array.isArray(coverage)) {
      return !geometry.space.isPointInPathRings(p, coverage);
    }
    return !isPointInSdfEllipseInk(p, coverage);
  }

  // 4. Plugin-owned payloads: the first probe claiming the layer decides —
  //    probes answer in the same VOID semantics as this module
  //    (true = pierce / false = content), so the verdict IS the answer.
  //    All-probes-decline keeps the degrade.
  for (const probe of getVoidProbers()) {
    const verdict = probe(layer, p);
    if (verdict !== undefined) return verdict;
  }

  return undefined;
}
