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
 * Scene.ts — The declarative frame descriptor.
 *
 * ARCHITECTURAL ROLE:
 * `Scene` replaces v1's imperative renderer lifecycle
 * (`beginFrame → pushCommand* → flush → endFrame` + the `drawLayerDirect`
 * back-door). The UI/state layer emits an immutable, pure-data `Scene`; the
 * engine compiles it into a RenderGraph. No implicit state machine, no
 * interaction flags leaking into the render contract.
 *
 * HARD INVARIANTS:
 *   1. Everything here is PURE DATA — serializable, no class instances, no DOM
 *      handles, no callbacks. This is what makes replay / caching / dirty-region
 *      diffing possible.
 *   2. All members are `readonly`. A Scene is never mutated; a new frame means
 *      a new Scene object (structural sharing is fine and encouraged).
 *   3. `layers` is FLAT and ordered bottom-to-top. Layer groups are flattened
 *      by the SceneAssembler — group-as-composite-unit is v3 scope.
 *
 * ⚠️ NAMING: this file's `LayerNode` is a FLAT RENDER ITEM (an element of
 * `Scene.layers`). The v3 roadmap's `LayerNode` is a TREE AST node. Same name,
 * different things.
 *
 * @module core/gpu/scene/Scene
 */

import type { Rect, LayerBlendMode, GamutId, StrokeTipShape, FilterCategory, LayerFilterParams, GradientCoverage } from '@opengpex/editor/core/types';
import type { TextLayout } from '@opengpex/editor/core/engine/text/textLayout';
import type { SdfSolverOutline } from '@opengpex/editor/core/engine/pipeline/graph/build/vectorRenderers/sdfPolygonSolver';

// ────────────────────────────────────────────────────────────
// Geometry
// ────────────────────────────────────────────────────────────

/**
 * 2D affine transform (local → world), stored as the 6 meaningful components
 * of a 3×3 matrix whose last row is implicitly [0, 0, 1]:
 *
 *   | a  c  tx |
 *   | b  d  ty |
 *   | 0  0  1  |
 *
 * Component order/naming matches v1's `MatrixData` and the DOMMatrix
 * convention, so `SceneAssembler` can pass existing layer matrices through
 * unchanged. The engine expands this to a padded `mat3x3<f32>` uniform.
 */
export interface Mat3 {
  readonly a: number;
  readonly b: number;
  readonly c: number;
  readonly d: number;
  readonly tx: number;
  readonly ty: number;
}

/** Identity transform — a no-op local → world mapping. */
export const MAT3_IDENTITY: Mat3 = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };

// ────────────────────────────────────────────────────────────
// View (camera / viewport transform) — Compose-Once, View-Many
// ────────────────────────────────────────────────────────────

/**
 * The VIEW transform — how the composited DOCUMENT is mapped onto the swapchain
 * ("Compose-Once, View-Many").
 *
 * ARCHITECTURAL ROLE (compose / view separation):
 *   • Document compositing (`Scene.frame` + `LayerNode.transform`) is CAMERA-
 *     INDEPENDENT: layers composite into a document-sized target once, and the
 *     result is cached until layer content/attributes/order change.
 *   • The VIEW transform is CAMERA-DEPENDENT and cheap: it blits that cached
 *     composited texture onto the swapchain applying camera pan/zoom + DPR.
 *     Pan/zoom only replays this view pass — no re-compositing.
 *
 * `transform` maps document/canvas-space coordinates (0..frame.width,
 * 0..frame.height in document units) → swapchain physical pixels. It is exactly
 * the `M_camera` that was previously baked into every layer's `transform` and
 * is now the SOLE camera source.
 *
 * COMPOSE/VIEW CONTRACT:
 *   • `Scene.frame` is the DOCUMENT (canvas native) size; `LayerNode.transform`
 *     is camera-INDEPENDENT (local → canvas space). The RenderGraph composites
 *     into a document-sized texture.
 *   • `view.transform` (this) + `view.target` present that document texture onto
 *     the swapchain. Pan/zoom only replay the view pass — no re-compositing.
 */
export interface ViewConfig {
  /** Document/canvas-space → swapchain physical-pixel affine (the camera). */
  readonly transform: Mat3;
  /** Swapchain target size in physical pixels (viewport × DPR). */
  readonly target: { readonly width: number; readonly height: number };
  /**
   * FIXED composite density: texels per document pixel the interactive
   * composite is baked at. CONSTANT with respect to camera zoom — the
   * composite is baked once per document resolution and every zoom replays
 * it (the zooming reveals the document's own pixels, never a sharper
   * re-rasterization). Stamped by `SceneAssembler.composeView` from the
   * adaptive-rendering preference × devicePixelRatio (ceil, ≥ 1); `1` is the
   * strict-WYSIWYG value. Export supplies its own supersampling and ignores
   * this. Optional so hand-built test scenes default to 1.
   */
  readonly density?: number;
}

// ────────────────────────────────────────────────────────────
// Layer sources
// ────────────────────────────────────────────────────────────

/**
 * How a layer produces its pixels.
 *
 * Classified by RASTERIZATION METHOD, not by product-level tool type. Text /
 * vector layers are all `raster` in this arm: the SceneAssembler pre-rasterizes
 * their declarative payloads on the Worker CPU into an `ImageBitmap`, then
 * `upload()`s it as a resident texture. This keeps the union from growing one
 * arm per annotation tool.
 */
/**
 * The engine-owned geometry primitive an {@link SdfShapeParams} describes. A
 * RENDER-CORE enum, deliberately DISTINCT from any business discriminant: the
 * vector-source translators (translators/vector registry) translate business kinds
 * into these primitive names, so nothing under `gpu/` / `pipeline/graph/` /
 * `shaders/` ever imports a business model.
 */
export type SdfPrimitive =
  | 'rounded_rect'
  | 'ellipse'
  | 'line-segment'
  | 'star'
  | 'callout';

/**
 * Analytic SDF description of a vector primitive — PURE GPU maths, no business
 * model. Produced by the scene-assembly layer (translators/vector) and consumed
 * by `SdfRenderer` as a compact uniform. Colours are already in the document WORKING
 * gamut (Display-P3) LINEAR light, so the offscreen render feeds the compositor as an
 * already-linear / already-working-gamut source.
 */
export interface SdfShapeParams {
  /** The geometry primitive to solve (engine-owned; see {@link SdfPrimitive}). */
  readonly prim: SdfPrimitive;
  /** Shape-local base size [width, height] in LOGICAL pixels. */
  readonly size: readonly [number, number];
  /** Stroke width in LOGICAL pixels. */
  readonly strokeWidth: number;
  /** Stroke colour: working-gamut LINEAR RGBA (0..1). */
  readonly strokeColor: readonly [number, number, number, number];
  /** Whether fill is drawn (`fill.opacity > 0`). */
  readonly hasFill: boolean;
  /** Fill colour: working-gamut LINEAR RGB + alpha already ×fill.opacity (0..1). */
  readonly fillColor: readonly [number, number, number, number];
  /** Head length factor (`line-segment` heads only; length = strokeWidth × headScale). */
  readonly headScale: number;
  /**
   * Edge anti-aliasing. `true` (the normalized default — the scene-assembly mapper
   * turns an absent business flag into this) keeps the analytic `smoothstep` AA;
   * `false` snaps coverage to a single-pixel hard edge (`select` on the sign of the
   * signed distance) for 8-bit / UI-annotation art styles.
   */
  readonly antiAliased: boolean;
  /**
   * Shape-specific geometry (LOCAL pixel space), up to 8 scalars; the renderer
   * zero-pads the tail, so each primitive lists only what it uses:
   * - rounded_rect: [cornerRadius]
   * - ellipse:      [] (geometry implied by `size`)
   * - line-segment: [a.x, a.y, b.x, b.y, headA, headB] — solid capsule between two
   *                 arbitrary-direction endpoints; scalars 4/5 are the head flags
   *                 (1 = triangle head at that end, length `strokeWidth × headScale`;
   *                 0 = plain round cap). Covers line (no heads), arrow (head at b)
   *                 and darrow (heads at both ends) as one primitive.
   * - star:         [points, sharpness] — `points` ≥ 3 (integer-valued),
   *                 `sharpness` in [2, points] (2 = regular polygon, points =
   *                 spikes thinning to the centre); the star is inscribed in `size`
   * - callout:      [body.x, body.y, body.w, body.h, tip.x, tip.y, cornerRadius,
   *                 tailHalfBase] — speech-bubble body rect, tail apex, body corner
   *                 radius, and half width of the tail base (which lies across the
   *                 body centre so the union hides it and only the wedge shows)
   */
  readonly shapeParams: readonly number[];
  /**
   * L2 analytic coverage outline (`sdfPolygonSolver.sdfSolverOutline`): flat
   * [x, y, ...] vertex rings in layer-local logical pixels. When present the
   * fragment shader solves coverage as the exact "outline ∩ texel cell" area
   * integral (`outer − inner`), replacing the smoothstep+fwidth approximation
   * for this shape — exact 0/1/fractional on grid-aligned edges, no fwidth
   * density dependence. Absent (or an empty `outer`) keeps the legacy path.
   */
  readonly solverOutline?: SdfSolverOutline;
}

/**
 * GPU-side params for the `text` renderer (instanced glyph quads over a
 * coverage atlas). Pure engine-neutral data: the CPU layout (`TextLayout`,
 * box-local LOGICAL pixels — the single layout source of truth produced by
 * `computeTextLayout`) plus the font identity the renderer needs to
 * rasterize glyphs into the atlas at the target density band. Colours are
 * already in the document WORKING gamut (ProPhoto RGB) LINEAR light, straight
 * alpha, resolved by the scene-assembly mapper (translators/vector).
 */
export interface TextParams {
  /** Pure CPU layout — box-local logical px. The renderer NEVER re-computes layout. */
  readonly layout: TextLayout;
  /** Atlas identity: `family|weight|italic`. Glyphs key on this + fontSize + band. */
  readonly fontKey: string;
  /** CSS font family string (as measured by the layout). */
  readonly fontFamily: string;
  /** Font size in logical px (quad sizing + atlas raster size = fontSize × band). */
  readonly fontSize: number;
  /** CSS weight (part of the atlas font identity). */
  readonly fontWeight: number;
  /** Italic flag (part of the atlas font identity). */
  readonly italic: boolean;
  /** Text colour: working-gamut LINEAR straight-alpha RGBA (0..1). */
  readonly color: readonly [number, number, number, number];
  /**
   * Bounding width in LOGICAL pixels — the value `prepareVectorSources` sizes
   * the transient from (`layer.width`); the vertex shader maps the logical-pixel
   * glyph quads into NDC by dividing by this (same channel as `StrokeParams.width`).
   */
  readonly width: number;
  /** Bounding height in LOGICAL pixels (see {@link TextParams.width}). */
  readonly height: number;
}

/** The built-in vector rendering strategies (static union — no runtime registry). */
export type VectorRendererId = 'sdf' | 'stroke' | 'text' | 'face' | 'dab';

/**
 * GPU-side params for the `dab` renderer (texture-stamp brush). The CPU
 * sampler has already turned the trajectory into discrete stamp instances
 * ([x, y, cos, sin, halfSize, alpha] per stamp, layer-local logical px); this
 * renderer is a pure GPU consumer of that stream — it stamps the tip bitmap
 * with straight source-over blending. The tip asset id keys the renderer's
 * GPU texture cache (the bitmap itself resolves through the asset registry).
 */
export interface DabParams {
  /** Packed instance stream (see {@link DAB_INSTANCE_FLOATS}). */
  readonly instances: Float32Array;
  /** Number of instances (instances.length === instanceCount * 6). */
  readonly instanceCount: number;
  /** Brush colour: working-gamut LINEAR straight-alpha RGBA (0..1). */
  readonly color: readonly [number, number, number, number];
  /**
   * Tip asset id (`brush.tip.<name>` convention) — keys the GPU texture
   * cache. `undefined` = ANALYTIC soft-round tip mode: the fragment computes
   * a hardness-feathered circular coverage from the stamp quad's corner and
   * the renderer binds a 1x1 all-white dummy tip instead of a bitmap.
   */
  readonly tipAssetId?: string;
  /**
   * Analytic-mode soft-edge fraction 0..1 (1 = hard edge), passed to the
   * shader's hardness lane. Meaningful only when `tipAssetId` is absent.
   */
  readonly tipHardness?: number;
  /**
   * Analytic-mode edge anti-aliasing toggle (absent = on). `false` = binary
   * hard edge (step, no smoothstep).
   */
  readonly tipAntiAliased?: boolean;
  /**
   * Per-stamp ink fraction 0..1 (absent = 1) — informational passthrough of
   * the frozen stroke value; the per-stamp alpha lane in `instances` already
   * carries its product, this keeps the full frozen parameter set on the
   * source for signatures and parity checks.
   */
  readonly flow?: number;
  /**
   * Dab-engine wet edges (absent = off): a STROKE-LEVEL post pass modulates
   * the accumulated straight-alpha coverage after the whole stamp stream
   * lands — a box-blur band estimate of the alpha drives a rim weight, the
   * interior attenuates toward the interior scale and the outer rim band
   * keeps its deposited alpha (see `shaders/dabWet.ts`). `bandPx` is the
   * blur band radius in transient px, derived from the brush diameter at
   * translation time (`dabWetBandPx`). A pure post-pass input — it changes
   * pixel output but never the packed instance stream — so both the
   * live-cache signature and the composite fingerprint carry it explicitly.
   */
  readonly wet?: {
    /** Blur band radius in px (integer, 2..32). */
    readonly bandPx: number;
  };
  /**
   * Texture-carve lanes (absent = off): a STROKE-LEVEL post pass rescales
   * the accumulated stroke alpha once by `mix(1 - depth, 1, pattern)` — the
   * fixed builtin weave tile (`assetId`, brightness in alpha) sampled with
   * repeat addressing at the CANVAS-anchored coordinate `world * 100/scale`
   * (see `shaders/dabTexture.ts`). The pattern is anchored to canvas pixels
   * through `origin` — the transient's box offset in canvas px, (0, 0) on
   * the canvas-sized drag preview and the bake-box offset on the box-tight
   * commit — so both coordinate frames carve the SAME canvas pixels and the
   * committed weave lands exactly where the preview showed it (the noise
   * origin's parity mechanism). Carving the ACCUMULATED stroke once (not
   * per stamp at per-stamp phases) means overlapping stamps reinforce the
   * same weave and the saturated fill keeps its texture. A pure post-pass
   * input — it changes pixel output but never the packed instance stream —
   * so both the live-cache signature and the composite fingerprint carry the
   * dials explicitly; `origin` is a per-stroke constant (every stroke
   * payload is its own layer) and needs no lane of its own. Absent = the
   * byte-identity baseline (depth 0 would be one too — the payload omits
   * the field whenever depth is 0).
   */
  readonly texture?: {
    /** Registered pattern asset id (`brush.texture.<name>` convention). */
    readonly assetId: string;
    /** Carve depth 0..1 (0 = the multiply identity). */
    readonly depth: number;
    /** Pattern repeat scale in percent (10..400; 100 = one tile per 64 canvas px). */
    readonly scale: number;
    /** The transient's box origin in canvas px (preview `[0, 0]`, bake the box offset). */
    readonly origin: readonly [number, number];
  };
  /**
   * Noise-dissolve lanes (absent = off): the fragment dissolves each stamp's
   * coverage per pixel through two deterministic hash lanes — a threshold
   * lane gates which pixels dissolve (the fraction below `amount`) and a
   * residual-depth lane scales the dissolved coverage, so holes punch partway
   * with random depths (salt-and-pepper grain, pixel-level frequency; see
   * `shaders/dab.ts`). The hash salt is the STROKE seed (`salt` — one value
   * for the whole stroke, uniform-borne): dense spacing stacks several stamps
   * over an interior pixel, and a per-stamp salt would let them disagree
   * about which pixels dissolve until the overlaps wash the speckle down to
   * a flat density drop — a shared salt makes every stamp reinforce the same
   * canvas-anchored grain. The grain is hashed against quantized CANVAS
   * pixels: `origin` is the transient's box offset in canvas coordinates
   * (zero on the canvas-sized preview, the bake-box offset at commit) so
   * preview and bake hash the SAME canvas pixels and the committed stroke
   * keeps exactly the grain its preview rolled. A pure shader input, so both
   * the live-cache signature and the composite fingerprint carry the amount
   * explicitly; the salt and origin are per-stroke constants and every
   * stroke payload is its own layer, so they need no signature lanes of
   * their own. Absent = the byte-identity baseline (amount 0 with the flag
   * on would be one too — the payload omits the field whenever amount is 0).
   */
  readonly noise?: {
    /** Dissolve fraction 0..1: the pixel share below the threshold hash. */
    readonly amount: number;
    /** Stroke trajectory seed hashed into the pixel lanes (per-stroke constant). */
    readonly salt: number;
    /** The transient's box origin in canvas px (preview `[0, 0]`, bake the box offset). */
    readonly origin: readonly [number, number];
  };
  /**
   * Color-dynamics lanes (absent = off): every stamp re-tints `color` by one
   * deterministic random triplet — the vertex stage hashes the stamp's
   * instance index into three [-1, 1) lanes and the fragment converts the
   * working-gamut linear colour to HSV, jitters hue circularly (fract),
   * saturation additively (clamped 0..1) and brightness multiplicatively
   * (values above 1 ride the float pipeline to the downstream encode clamp).
   * The HSV model is defined over the working-gamut linear RGB basis —
   * basis-relative by construction, no sRGB roundtrip, wide-gamut safe. A
   * pure shader input (the triplet rides the vertex stage's instance_index),
   * so both the live-cache signature and the composite fingerprint carry the
   * amounts explicitly. Absent = the byte-identity baseline (the gate skips
   * the whole conversion block, so `color` passes through untouched).
   */
  readonly colorDynamics?: {
    /** Hue jitter amount 0..1 (amount 1 = a half-turn offset, the standard
     * plus-or-minus-180-degree Color Dynamics spread). */
    readonly hue: number;
    /** Saturation jitter amount 0..1 (additive around the stamp's value). */
    readonly sat: number;
    /** Brightness jitter amount 0..1 (multiplicative around the stamp's value). */
    readonly bri: number;
  };
  /**
   * Per-stamp accumulation-CEILING dial 0..1 (absent = off, the
   * byte-identity baseline) — the re-homed Transfer Opacity. Each stamp owns
   * a region ceiling `1 + (p - 1) * amount` derived from its raw pen
   * pressure (see `transferCeilingOf` in the dab sampler), and the finished
   * stroke's accumulated alpha clamps to the recorded ceiling per pixel, so
   * light-pressure build-up converges to a low ceiling and never exceeds it
   * while the per-stamp RATE (the flow lane) stays untouched. It is NOT a
   * rate input: the packed `instances` alpha lane carries no ceiling-dial
   * factor any more. A pure shader-side input — it changes pixel output
   * without altering the packed instance stream, and the stream stopped
   * encoding the dial when the rate factor left — so the live-cache
   * signature carries it explicitly (the `cap:` lane).
   */
  readonly transferCeiling?: number;
  /**
   * Ceiling instance stream parallel to {@link DabParams.instances} (the
   * `packDabCapInstances` product, re-based by the same box-origin shift):
   * [x, y, cos, sin, halfSize, ceiling] per stamp, with
   * `length === instanceCount * 6`. The geometry/orientation slots are
   * byte-identical to `instances` — the cap pass reuses the ink pass's
   * vertex stage to rasterize the same quads, and its contour discard only
   * carves the real ink footprint while the cap quad coincides with it.
   * Present only while `transferCeiling` is present; the off baseline omits
   * the stream entirely (the cap pass consumes it GPU-side).
   */
  readonly capInstances?: Float32Array;
  /** Tip minor-to-major axis ratio (1 = circle). */
  readonly tipRoundness: number;
  /**
   * Bounding width in LOGICAL pixels — the NDC map channel (the instance
   * positions divide by this exactly like the stroke trajectory does).
   */
  readonly width: number;
  /** Bounding height in LOGICAL pixels (see {@link DabParams.width}). */
  readonly height: number;
  /**
   * Frozen selection-confinement snapshot (from `DabStrokeData.confinement`):
   * even-odd rings in the box-local logical px the instance stream already
   * lives in, plus the edge AA flag and feather radius. When present, the dab
   * fragment stage multiplies each stamp's coverage by this polygon's
   * rasterized coverage (baked into a coverage texture sized `width × height`,
   * sampled 1:1 via normalized uv), clipping the stroke to the selection it
   * was drawn in. Absent = unconstrained.
   */
  readonly confinement?: {
    readonly rings: readonly (readonly (readonly [number, number])[])[];
    readonly antiAliased: boolean;
    /**
     * Feather radius (px) frozen with the snapshot (undefined/0 = hard).
     * Same multiply-once contract as the stroke pipeline: coverage falls off
     * across the selection edge instead of clipping hard at it.
     */
    readonly feather?: number;
  };
}

/**
 * GPU-side params for the `face` renderer (filled polygon regions — the
 * FaceRenderer strategy). An engine-neutral triangle/edge stream: CPU-tessellated
 * fill triangles + boundary edge quads of normalized simple polygons, packed by
 * the scene mapper (plugin translator). Carries NO business model (that lives on
 * `Layer.crafts.penData`); colours arrive working-gamut linear.
 *
 * NAMING NOTE: "face" = the REGION enclosed by boundary rings, unrelated to the
 * mesh-topology sense of face (a mesh triangle / front-back culling).
 */
export interface FaceParams {
  /**
   * Packed vertex stream: [x, y, dist, kind] × N (logical layer-local px).
   * kind 0 = fill triangle vertex (`dist` unused), kind 1 = edge quad/join
   * vertex (`dist` = signed distance to the boundary centerline in px).
   */
  readonly verts: Float32Array;
  /** Number of VERTICES in `verts` (verts.length === vertexCount × 4). */
  readonly vertexCount: number;
  /** Fill colour: working-gamut LINEAR straight-alpha RGBA (0..1). */
  readonly fillColor: readonly [number, number, number, number];
  /** Edge/stroke colour, or null when the face has no stroke. */
  readonly edgeColor: readonly [number, number, number, number] | null;
  /** Stroke width in px (the edge half-width is width/2). */
  readonly strokeWidth: number;
  /** Bounding width in LOGICAL pixels — the NDC map channel (see StrokeParams.width). */
  readonly width: number;
  /** Bounding height in LOGICAL pixels (see {@link FaceParams.width}). */
  readonly height: number;
  /**
   * Content digest computed by the translator from the business payload +
   * style (stable stringify). Drives the composite signature — unlike the
   * stroke fingerprint's first/last-point O(1) shortcut, a face's MID-path
   * anchor edits must flip the signature, so the digest is full-content.
   */
  readonly digest: string;
}

/**
 * GPU-side params for the `stroke` renderer (logic brush ribbon extrusion).
 * An engine-neutral trajectory: the packed point stream + brush attributes the
 * StrokeRenderer's compute pass extrudes into a ribbon mesh. Carries NO business
 * model (that lives on `Layer.strokes`); the scene-assembly mapper resolves colour
 * to working-gamut linear and packs the geometry before it reaches here.
 *
 * A stroke COLLECTION layer carries one entry per stroke: every stroke renders
 * as its own ribbon draw into the layer's single shared transient (the strokes
 * composite into each other inside the layer, then the layer composites once).
 */
export interface StrokeParams {
  /** Packed trajectory: [x, y, width, alpha] × N — lane 2 is the effective tip
   *  diameter (size × pressure), lane 3 the per-point opacity multiplier. */
  readonly points: Float32Array;
  /** Number of points in `points` (points.length === pointCount × 4). */
  readonly pointCount: number;
  /** Brush colour: working-gamut LINEAR straight-alpha RGBA (0..1). */
  readonly color: readonly [number, number, number, number];
  /** Tip diameter at pressure=1, in px. */
  readonly size: number;
  /** Soft-edge hardness, 0..1. */
  readonly hardness: number;
  /**
   * Bounding width in LOGICAL pixels — the same value `prepareVectorSources` sizes
   * the transient from (`layer.width`). The StrokeRenderer's vertex shader maps the
   * logical-pixel trajectory into NDC by dividing by this, exactly as `SdfShapeParams.size`
   * feeds `SdfRenderer`'s vs; the renderer has no other channel to the bounding extent.
   */
  readonly width: number;
  /** Bounding height in LOGICAL pixels (see {@link StrokeParams.width}). */
  readonly height: number;
  /**
   * Normalized by the scene mapper (translators/vector, `!== false`): `true`
   * keeps the analytic smoothstep AA edge, `false` selects binary capsule
   * coverage (hard edge, `dn <= 1`) in `fs_paint`. Required — never `undefined`
   * by the time params reach the renderer.
   */
  readonly antiAliased: boolean;
  /**
   * Frozen selection-confinement snapshot (from `StrokeData.confinement`):
   * even-odd rings in LAYER-LOCAL logical px + the edge AA flag. When present,
   * the paint fragment multiplies the stroke's coverage by this polygon's
   * rasterized coverage (baked per layer by the vector spine), clipping the
   * stroke to the selection it was drawn in. Absent = unconstrained.
   */
  readonly confinement?: {
    readonly rings: readonly (readonly (readonly [number, number])[])[];
    readonly antiAliased: boolean;
    /**
     * Feather radius (px) frozen with the snapshot (undefined/0 = hard).
     * The coverage bake derives `1 - smoothstep(-f, f, d)` around the rings,
     * so a feathered stroke falls off across the selection edge instead of
     * clipping hard at it. Same multiply-once contract as the hard case.
     */
    readonly feather?: number;
  };
  /**
   * Optional monotonic prefix length in `points` whose geometry and taper
   * envelope are frozen for incremental GPU caching during live previews.
   */
  readonly solidifiedCount?: number;
  /**
   * Frozen brush tip shape (calligraphic flat/quill), a tip-level global
   * property carried straight from `StrokeData.tip`. The paint fragment
   * measures its distance field in the tip frame (rotated by `angleDeg`,
   * minor axis divided by `roundness`); `followDirection` adds the segment
   * direction on top. The extruded geometry is unchanged — quads already
   * span the major radius, so a flat tip is always fully covered.
   * `undefined` = round tip (legacy strokes, zero migration).
   */
  readonly tip?: StrokeTipShape;
}

/**
 * Which built-in vector renderer draws a `vector` source, plus its params. A STATIC
 * union (not a runtime registry): both strategies are engine built-ins, so the
 * discriminant `renderer` is all the render core needs to dispatch.
 */
export type VectorParams =
  | { readonly renderer: 'sdf'; readonly sdf: SdfShapeParams }
  | { readonly renderer: 'stroke'; readonly strokes: readonly StrokeParams[] }
  | { readonly renderer: 'text'; readonly text: TextParams }
  | { readonly renderer: 'face'; readonly face: FaceParams }
  | { readonly renderer: 'dab'; readonly dab: DabParams };

export type LayerSource =
  /** A resident GPUTexture, keyed by asset id (bitmap / pre-rasterized text / vector). */
  | {
    readonly kind: 'raster';
    readonly assetId: string;
    /**
     * The asset's TRANSFER CHARACTERISTIC.
     *
     * Compositing happens in LINEAR LIGHT, so the shaders decode sRGB→linear on
     * sample unless this says the pixels are already linear. Omitted ⇒
     * `'srgb-trc'`, which is correct for every 8-bit `bitmap` asset (browser
     * decoders always produce sRGB-encoded pixels) and for the overwhelming
     * majority of 16-bit TIFF/PNG sources.
     *
     * ⚠️ PER-ASSET BY CONTRACT — do NOT derive this from `frame.trc`. That
     * document-level field defaults to `'linear'` for any bitDepth>=16 document
     * (`LayerFactory.getNewFrame`, a v1 VipsBackend-era convention unrelated to the
     * real pixel encoding) while the importer hard-codes `'srgb-trc'`; trusting it
     * would skip the decode for ordinary sRGB 16-bit TIFFs and visibly wash the
     * image out. Precision AND domain are per-layer properties.
     */
    readonly trc?: 'srgb-trc' | 'linear';
    /**
     * The asset's SOURCE PHYSICAL COLOR GAMUT. Omitted ⇒ `'srgb'`.
     *
     * Tags the source gamut; consumed by GPU per-asset gamut→working matrix
     * conversion (via the Uniforms flags field).
     */
    readonly gamut?: GamutId;
    /**
     * The asset's PER-FILE filmic knee white domain (decoded RAW only).
     * Omitted ⇒ `FILMIC_WHITE_DOMAIN` (0.31) — and absence IS the SDR
     * passthrough intent: every bitmap/text/vector is display-referred (its
     * camera-baked look passes through untouched), while RAW ingest samples the
     * anchored highlight percentile alongside the exposure-anchor median so a
     * high-contrast capture's highlights don't slam to display white under the
     * default domain (probe 2026-10-14, IMG_1795).
     *
     * Consumed by `resolveSourceRawWhiteDomain` (one resolver, two products):
     * presence packs the `render_intent` flags nibble, the value packs the
     * `filmic_white` uniform field → `tone_map_filmic`'s `white_domain` parameter.
     */
    readonly rawWhiteDomain?: number;
    /**
     * The RAW style preset ("pre-grade") user toggle for THIS document, filled
     * by SceneAssembler only on scene-linear sources (`rawWhiteDomain` present):
     * `frame.rawStyle !== false` at assembly time. The intent nibble then packs
     * 2 (Filmic + style) instead of 1. Undefined on every non-RAW source — the
     * resolver's domain-presence gate keeps the style structurally unreachable
     * for display-referred pixels, so this flag alone is never a colour hazard.
     */
    readonly rawStyleOn?: boolean;
  }
  /**
   * A PROCEDURAL vector primitive rendered on the GPU by a {@link VectorParams}
   * strategy — analytic SDF fragment solve today (`renderer: 'sdf'`), with a
   * mesh-extrusion stroke renderer as a declared empty slot (`renderer: 'stroke'`).
   * Carries NO texture — the shape is derived from its params at draw time
   * (zero upload, zero CPU rasterization), so it must NOT be conflated with a raster.
   */
  | ({
    readonly kind: 'vector';
    /**
     * The neighbourhood crop-completion policy, DECLARED by the vector arm at
     * dispatch (translators/vector). A vector transient's texture edges are
     * PAD (stroke half-width plus anti-alias headroom), not content edges, so
     * its neighbourhood lanes (edge feathers, adjustment blurs) need
     * `layer.crop` present to open their beyondSource windows; the assembler
     * completes the crop with the full extent when this policy is declared, the lanes are
     * non-empty, and no explicit crop exists. Absent on every other source
     * kind — raster sources keep their accepted whole-source feather /
     * clamped-halo semantics, and a cropped raster fragment sharing a larger
     * source asset must never leak cut-away pixels into a blur halo. The
     * assembler reads this declared lane and never asks what kind of source
     * it is assembling.
     */
    readonly cropCompletion?: 'fullExtent';
  } & VectorParams)
  /**
   * A DECLARATIVE solid fill — the layer's `crafts.fillColor` payload is a mathematical
   * description rendered analytically, NOT a pixel asset. The color is
   * working-gamut (ProPhoto RGB) LINEAR straight-alpha RGBA, converted ONCE by
   * the scene-assembly translator (translators/solid), and the sampling shader
   * reads it from the layer uniform's tail vec4 (flagged by
   * `LAYER_FLAG_SOURCE_SOLID`) instead of sampling a texture: no texels, no
   * upload, no cache entry, no asset identity. The quad's PLACEMENT is
   * unchanged from a raster's — `resolveLayerGeometry` still derives
   * `localOffset = crop.xy` (the D6 source-continued coordinate contract for
   * logical fragments) and pins the sampled uv to [0,1] via the shared 1×1
   * white texture (a stretched constant has no croppable content), so masks,
   * blending, opacity and the crop→local_to_world chain all reuse the raster
   * mechanics verbatim. The color being already working-LINEAR is why the
   * composite packs `LAYER_FLAG_SOURCE_LINEAR` + gamut 0 alongside the solid
   * flag: the normalize step must pass the value through untouched.
   */
  | { readonly kind: 'solid'; readonly color: readonly [number, number, number, number] };

// ────────────────────────────────────────────────────────────
// Masks
// ────────────────────────────────────────────────────────────

/**
 * Layer mask descriptors (split contract).
 *
 * NOTE the v2 posture: masks are applied as exact per-fragment alpha in the
 * shader. v1's geometric mask shrink fudge — which existed purely to
 * paper over `ctx.clip()`'s 0.75px seam — is DELETED, not ported.
 *
 * The old single `MaskDesc` union (bitmap | vector-rings) is split into two
 * orthogonal channels carried side-by-side on a `LayerNode`:
 * `bmask` (freehand raster alpha — eraser/restore) and `vmask`
 * (analytic geometry selection — ellipse/lasso/wand/fragment hole). They are
 * multiplied together in-shader (`color.a *= bmask.a * vmask.a`), never merged
 * into one representation.
 */

/**
 * One enabled bmask record contributing to the layer's combined mask texture.
 * A pure reference to a resident alpha texture plus its two SEMANTIC bits —
 * the record's pixels are untouched by these; the combine pass applies them
 * when it bakes the combined texture.
 */
export interface BitmapMaskRecord {
  readonly maskId: string;
  /**
   * FAMILY discriminant of the restore inverted-record architecture:
   * `false` = erase family (coverage α multiplies into the erase product);
   * `true` = restore family (contributes `1 − α` into the restore max).
   * No v2 producer writes `true` yet (restore lands in T3) — the field is
   * carried now so the combine pass is the single place the two-family
   * semantics live.
   */
  readonly inverted: boolean;
  /**
   * HARD record — threshold the sampled alpha at 0.5 BEFORE the family op
   * (binary "pencil eraser" edge). Omitted / false = soft (sample alpha as-is).
   */
  readonly hard?: boolean;
  /**
   * PRESENT-TIME GEOMETRY HINT for the mask-coverage-tint overlay: the
   * record's mask-canvas placement in the layer-local frame (the same frame
   * the mask's stamps and `BitmapMask.bounds` live in, origin at the layer
   * bounding top-left). The tint pass draws a quad over exactly this rect so
   * the overlay lands where the record's canvas does. Pure hint data: the
   * combine pass never reads it, `compositeSignature`'s bmaskSig serializes
   * only maskId/epoch/inverted/hard (so a bounds stamp never invalidates a
   * cached composite), and an absent bounds simply contributes no tint desc
   * for that record (e.g. a brand-new mid-stroke override that has not
   * resolved its placement yet).
   */
  readonly bounds?: {
    readonly x: number;
    readonly y: number;
    readonly w: number;
    readonly h: number;
  };
}

/** Bitmap mask: alpha record textures combined into ONE texture sampled 1:1 over the layer quad (eraser/restore). */
export interface BitmapMaskDesc {
  /**
   * ALL enabled bmask records with a RESOLVED texture, NEWEST first. The GPU
   * bmask combine pass evaluates, per pixel:
   *
   *   `vis = max( Π_erase-family αᵢ , max_restore-family (1 − αⱼ) )`
   *
   * and the layer/blend shaders multiply that single combined alpha in — no
   * per-record sampling, no stack slots. With no `inverted` record (today's
   * only production shape) this reduces to the plain coverage product the
   * retired stack slots computed. The FIRST entry (the live override
   * mid-stroke, else the newest enabled record) anchors the combined
   * texture's dimensions — the record the pre-combine pipeline bound as the
   * primary mask; multiply/max are commutative, so order carries no other
   * semantics. There is deliberately NO cap: the combine pass enumerates
   * every record (the retired 4-record slot limit is gone).
   */
  readonly records: readonly BitmapMaskRecord[];
}

/**
 * One mask-coverage-tint overlay draw: a half-transparent colour wash whose
 * opacity is proportional to the mask's painted weight (Photoshop Rubylith
 * semantics — soft edges stay visible, unpainted areas stay clear), rendered
 * by the present-time `MaskTintPass` (inside `RenderGraph.present`, over the
 * just-presented swapchain pixels) for ONE mask family's resident texture.
 *
 * PER-FRAME DISPATCH HINT — same discipline as `useIncreComp`: stamped by
 * `SceneAssembler.composeView` onto the per-frame clone of the cached
 * `SceneContent` layers ONLY. It never appears on `SceneContent` layers
 * (they are memoized across camera frames and shared by reference), and it
 * is deliberately EXCLUDED from `compositeSignature` — the overlay draws at
 * present time over the cached composite and changes no composited pixels, so
 * a gate flip must not (and does not) re-composite. Absent ⇒ zero tint nodes,
 * zero bindings, zero cost.
 *
 * UNIFIED MASK FAMILIES: both batch-1 families (painted filter masks and
 * bitmap eraser/restore records) keep their weight in the resident texture's
 * RED channel; they differ only in polarity (`invertWeight`) and edge
 * hardness (`hard`). Later coverage families sample an alpha channel instead
 * (`weightChannel`).
 */
export interface MaskCoverageTintDesc {
  /**
   * Gate identity of the mask this overlay visualizes — a filter instance id
   * (`LayerFilterInstance.id`) or a bitmap record id (`BitmapMask.id`). The
   * same id the volatile tint gate keys on; also useful for debugging.
   */
  readonly maskId: string;
  /**
   * Resident texture key the overlay samples: the committed mask's content
   * asset id, the `fltmask-live:<layerId>:<instanceId>` mid-stroke scratch
   * key, or the bare bitmap record id (records upload under their own id).
   * The exact key `MaskedFilterPass` / the bmask combine resolve through the
   * asset registry.
   */
  readonly textureKey: string;
  /**
   * Mask placement rect in the LAYER-LOCAL frame (origin at the layer
   * bounding top-left — the frame `LayerNode.transform` maps). The vertex
   * shader expands a unit quad to this rect before applying
   * `scene.view.transform * layer.transform`, so the overlay inherits the
   * layer's pose (rotation / flip / scale) for free.
   */
  readonly boundsLocal: {
    readonly x: number;
    readonly y: number;
    readonly w: number;
    readonly h: number;
  };
  /**
   * Which resident-texture channel carries the painted weight. Defaults to
   * `'.r'` (both batch-1 families fold their weight into red at upload);
   * `'.a'` is reserved for the later rgba8unorm coverage families.
   */
  readonly weightChannel?: '.r' | '.a';
  /**
   * Invert the weight (`1 − w`). `true` for bitmap mask records, whose
   * textures boot all-white (1.0) and are painted toward 0.0, so the painted
   * weight is the inverse of the stored texel. Omitted = forward weight.
   */
  readonly invertWeight?: boolean;
  /**
   * Threshold the weight at 0.5 (binary edge) — mirrors a bitmap record's
   * `hard` bit. Omitted = soft weight passthrough.
   */
  readonly hard?: boolean;
  /**
   * Overlay colour as sRGB-normalized RGB in [0,1]. Authored in sRGB (the
   * same space the UI picks family colours in) and converted to linear light
   * once at uniform pack time, because the composite target is the linear
   * working space.
   */
  readonly color: readonly [number, number, number];
  /** Peak overlay opacity in [0,1] (the weight scales below it). */
  readonly opacity: number;
}

// ─── Mask-coverage-tint family constants (the batch-1 colour semantics) ──────
// The tint overlay colours are authored as sRGB-normalized triples (converted
// to linear light once at uniform pack time — the composite target is the
// linear working space). The palette reads as: RUBYLITH RED for "coverage is
// painted here" — shared deliberately by the filter family and the bitmap
// erase family (the Photoshop rubylith convention: every painted mask wears
// the same red, the drawer context tells you which mask it belongs to; the
// gates are also usually consumed one at a time) — and EMERALD GREEN
// exclusively for "visibility restored here", the one family whose meaning
// inverts, so it keeps a hue nothing else claims.

/** Filter-mask family colour (blur / sharpen / mosaic coverage) — sRGB. */
export const MASK_TINT_COLOR_FILTER: readonly [number, number, number] = [1.0, 0.28, 0.58];
/** Bitmap-mask erase-family colour (`inverted: false`) — sRGB. Intentionally
 * the SAME rubylith red as the filter family (see the palette note above). */
export const MASK_TINT_COLOR_BITMAP_ERASE: readonly [number, number, number] = [1.0, 0.28, 0.58];
/** Bitmap-mask restore-family colour (`inverted: true`) — sRGB. The cool
 * blue against the warm rubylith red: erase/restore read as a warm/cool pair
 * on canvas (UI chrome accents like the editing highlight are separate
 * surfaces and deliberately reuse the blue family). */
export const MASK_TINT_COLOR_BITMAP_RESTORE: readonly [number, number, number] = [
  0.22, 0.62, 1.0,
];
/** Peak overlay opacity shared by every family (weight scales below it). */
export const MASK_TINT_OPACITY = 0.45;

/**
 * Vector mask: declarative geometry resolved on the GPU. Two sub-paths:
 * - `analytic`: a single rect/ellipse evaluated per-fragment via SDF — no
 *   texture, the shape rides in the layer uniform (`vmask_rect`/`vmask_flags`).
 * - `polygon`: one or more arbitrary sub-masks (lasso/wand/multi-overlay,
 *   even-odd, possibly self-intersecting) baked once by a GPU compute fill-pass
 *   into a resident `rgba8unorm` texture. ≥2 sub-masks are INTERSECTED (v1
 *   `ctx.clip()` intersection semantics): the fill-pass computes each sub-mask's
 *   coverage (its OWN feather + invert baked) and multiplies them. The baked
 *   texture is NOT part of the descriptor — it is a build-local product keyed by
 *   `getVmaskKey(subMasks…)` (position-free, so moving the layer never
 *   re-bakes).
 */
export type VectorMaskDesc =
  | {
    readonly kind: 'analytic';
    readonly shape: 'rect' | 'ellipse';
    /**
     * NORMALIZED FRACTION of the layer's content size:
     * `[cx/w, cy/h, halfW/w, halfH/h]` (each in [0,1]). Resolution-independent —
     * `vmaskUniform` multiplies back to layer-local px at bind time. featherPx
     * stays in absolute px.
     */
    readonly rect: readonly [number, number, number, number];
    readonly featherPx: number;
    readonly inverted: boolean;
    readonly hard?: boolean;
  }
  | {
    readonly kind: 'polygon';
    /**
     * The intersected sub-masks (≥1). Each keeps its OWN feather + invert
     * because those must bake per-mask before the coverage product — they
     * cannot be flattened into one ring set. A single sub-mask is the plain
     * one-polygon case.
     */
    readonly subMasks: readonly VectorSubMask[];
  };

/**
 * One intersected sub-mask of a `polygon` {@link VectorMaskDesc}. Rings are in
 * layer-local pixel space (world→layer-local already applied), even-odd wound,
 * self-intersection allowed. `featherPx`/`inverted` are baked per sub-mask by
 * the fill-pass before the coverage product.
 */
export interface VectorSubMask {
  /** Arbitrary rings for this sub-mask, layer-local pixel space. */
  readonly rings: readonly (readonly (readonly [number, number])[])[];
  readonly featherPx: number;
  readonly inverted: boolean;
  /**
   * Document-space anti-aliasing for this sub-mask. `false` ⇒ the fill-pass
   * emits a pure 1-bit binary edge (`select(0,1,inside)`); `true` (the default
   * whenever the upstream `Shape.antiAliased` is not explicitly false) ⇒ the
   * baked coverage is `clamp(0.5 - d, 0, 1)`, a 1-document-pixel-wide sub-pixel
   * falloff. Feather (when > 0) takes precedence over this flag.
   */
  readonly antiAliased: boolean;
  /**
   * Signed distance-field bias in document px, added to `d_signed` before the
   * coverage ramp (`d_used = d + distBiasPx`); positive values erode the mask.
   * No producer sets it today — a cut is an exact complementary split (the
   * hole keeps 1 − c where the fragment keeps c), so every sub-mask renders
   * its exact geometric ramp. The slot stays in the sub-mask table layout and
   * the fill-pass honours it, so the packing is unchanged.
   */
  readonly distBiasPx?: number;
}

// ────────────────────────────────────────────────────────────
// Adjustments & filters
// ────────────────────────────────────────────────────────────

/**
 * A colour adjustment, evaluated in-shader by `adjust.wgsl`.
 *
 * SINGLE-TRACK CONTRACT: unlike v1 — which split every adjustment into
 * Track A (`FilterFastTrack`, downsampled CPU preview) and Track B
 * (`FilterCache` Worker RPC) because the CPU could not keep up — v2 has ONE
 * path. Curve/level tables are uploaded as 1D LUT textures; matrices and
 * scalars ride in a uniform buffer. 4K adjustment costs <0.2ms.
 */
export type AdjustmentDesc =
  /** Basic scalars (brightness/contrast/saturation/hue, plus the optional
   * white-balance and highlight/shadow recovery scalars) — a fused colour matrix. */
  | {
    readonly kind: 'basic';
    readonly brightness: number;
    readonly contrast: number;
    readonly saturation: number;
    readonly hueRotate: number;
    /** White balance, blue↔yellow (−100..+100); absent = 0 = identity. */
    readonly temperature?: number;
    /** White balance, green↔magenta (−100..+100); absent = 0 = identity. */
    readonly tint?: number;
    /** Highlights recovery (−100..+100); absent = 0 = identity. */
    readonly highlights?: number;
    /** Shadows recovery (−100..+100); absent = 0 = identity. */
    readonly shadows?: number;
  }
  /** Per-channel tone curves — uploaded as a 1D LUT texture. */
  | { readonly kind: 'curves'; readonly lutId: string }
  /** Levels (input/output black-white + gamma) — uploaded as a 1D LUT texture. */
  | { readonly kind: 'levels'; readonly lutId: string }
  /** Channel mixer — a 3×3 matrix plus per-channel constant offset. */
  | {
    readonly kind: 'channelMix';
    readonly matrix: readonly number[];
    readonly constant: readonly [number, number, number];
  }
  /** Colour balance — per-tonal-range (shadow/midtone/highlight) RGB shifts. */
  | {
    readonly kind: 'colorBalance';
    readonly shadows: readonly [number, number, number];
    readonly midtones: readonly [number, number, number];
    readonly highlights: readonly [number, number, number];
    readonly preserveLuminosity: boolean;
  }
  /**
   * HSL colour-band mixer — per-band hue/saturation/lightness over the 8
   * fixed non-uniform hue bands. Emission is SPARSE: only bands with at least
   * one non-zero parameter are carried, and an all-zero arm never produces
   * this descriptor at all — untouched layers keep their descriptor list and
   * composite signature byte-identical to the pre-HSL spelling. Band names
   * follow `core/color/hslBands.ts` (the single source of the band table).
   */
  | {
    readonly kind: 'hsl';
    readonly bands: readonly {
      readonly name: string;
      readonly hue: number;
      readonly saturation: number;
      readonly lightness: number;
    }[];
  }
  /** 3D colour LUT (e.g. a .cube film emulation) sampled as a 3D texture. */
  | { readonly kind: 'lut3d'; readonly lutId: string; readonly strength: number };

/**
 * One stage of a layer's grade chain. `adjustments` is evaluated in the fixed
 * in-stage order of `adjust.ts` (a panel-written stage holds ONE kind; a
 * migrated legacy stage may hold several, exactly reproducing the old single
 * pass). `coverage` is the FROZEN coverage geometry the stage is confined
 * to — the multi-term snapshot of `MaskedFilterStageCoverage` (polygon rings
 * and/or a parametric gradient, crop-local px, same re-base as `vmask`
 * sub-masks). The build bakes every covered stage of a layer into one
 * `texture_2d_array` (one array layer per covered stage, over the union
 * window of their support rects) and the shaders blend
 * `mix(colour, graded, coverage)`: inside the coverage the grade applies,
 * outside the original passes through, and the layer's ALPHA IS NEVER
 * CLIPPED. Absent ⇒ whole-layer coverage, which the shader takes as a
 * constant 1 without sampling.
 */
export interface AdjustStageDesc {
  readonly adjustments: readonly AdjustmentDesc[];
  readonly coverage?: MaskedFilterStageCoverage;
}

/**
 * Spatial coverage mask of one {@link MaskedFilterStageDesc} — a pure SCENE
 * reference to a resident grayscale coverage texture plus its layer-local
 * placement. Unlike the business `FilterMask` it carries NO blob URL / painted
 * bookkeeping: the scene layer stores only what the render side needs to
 * sample the mask (the resident texture key and the coverage rectangle).
 *
 * `assetId` is the RESIDENT TEXTURE KEY, which is one of two things depending
 * on where the stage's pixels came from at assembly time:
 *   • a committed mask — the mask's content-addressed persistent asset id;
 *   • a live mid-stroke scratch — the `fltmask-live:<layerId>:<instanceId>`
 *     override key the assembler uploaded the mutating canvas under.
 * `version` is present only for live scratches: the override entry's
 * monotonic per-stroke stamp. It lets the composite signature detect every
 * in-stroke mutation directly; committed masks have no version and fall to
 * their texture's asset epoch instead.
 */
export interface MaskedFilterMaskDesc {
  /** Resident mask-texture key (committed asset id or the live override key). */
  readonly assetId: string;
  /** Mask coverage rectangle in layer-local coordinates. */
  readonly bounds: {
    readonly x: number;
    readonly y: number;
    readonly w: number;
    readonly h: number;
  };
  /** Monotonic live-scratch stamp (present only for live-overridden stages). */
  readonly version?: number;
}

/**
 * The spatial-coverage terms of one confined stage — the layer-local frozen
 * coverage geometry of the originating adjustment mask. A stage's effective
 * weight is the PRODUCT of every term it carries:
 *   rings only        → w = w_polygon
 *   gradient only     → w = w_gradient
 *   rings + gradient  → w = w_polygon × w_gradient (selection ∩ gradient)
 * and the bake multiplies the terms into one weight texture slice. Pure
 * scene data: rings are crop-space logical px, the gradient carries plain
 * layer-local px numbers, and there is NO GPU reference here — the
 * sampleable weight texture is baked from these terms by
 * `prepareMaskedFilterCoverage` (blur lane) / `prepareAdjustCoverage` (grade
 * lane) and reaches the executor separately, so this field only DECLARES
 * the confinement (which stages bake, in which order, over which geometry).
 */
export interface MaskedFilterStageCoverage {
  /** Even-odd rings term in layer-local crop-space logical px; absent = no polygon term. */
  readonly rings?: readonly (readonly (readonly [number, number])[])[];
  /** Anti-aliased edge sampling flag of the rings term (frozen with the snapshot). */
  readonly antiAliased: boolean;
  /** Coverage edge feather σ in px of the rings term (0 = hard edge, AA only). */
  readonly featherPx: number;
  /** Parametric gradient term (`GradientCoverage`, layer-local px); absent = no gradient term. */
  readonly gradient?: GradientCoverage;
}

/**
 * One MASKED pixel-filter stage of a layer's non-destructive filter chain
 * (`Layer.filters`), produced by `translators/filters` from the committed
 * chain overlaid with the volatile live mask scratch. This channel ALSO
 * carries the adjustment-side blur: each adjustment mask whose grade sets a
 * non-zero `blur` contributes one stage assembled ahead of the business
 * stages — MASKLESS (whole-layer direct-out) when the mask carries no shape,
 * or COVERAGE-bearing (composed through the baked coverage weight) when it
 * does — while the adjustment `edgeFeather` arm rides the separate
 * `edgeFeathers` lane. Stages evaluate sequentially (each stage reads the
 * previous stage's output).
 *
 * One stage per ENABLED instance, scoped by its EFFECTIVE mask — the live
 * override during a stroke, else the committed mask (`undefined` = whole
 * layer, a mask = local by its bitmap content, an empty asset composing at
 * weight 0). A disabled instance contributes no stage and no upload. Absent /
 * empty on the node means no masked filters: zero signature contribution,
 * zero uploads.
 * The render-side executor is `MaskedFilterPass` (its cross-frame stage cache
 * is keyed on the stage's params, mask, and the upstream source identity).
 */
export interface MaskedFilterStageDesc {
  /** Stable unique identifier of the originating `LayerFilterInstance`. */
  readonly instanceId: string;
  /** Filter algorithm category determining how `params` are interpreted. */
  readonly category: FilterCategory;
  /** Resolved (clamped, schema-exact) category parameters — never Partial. */
  readonly params: LayerFilterParams;
  /** Whether this stage participates in rendering (always true as assembled). */
  readonly enabled: boolean;
  /** Painted coverage mask confining the filter; absent = whole-layer. */
  readonly mask?: MaskedFilterMaskDesc;
  /**
   * Layer-local coverage terms (polygon rings and/or a parametric gradient,
   * multiplied in the bake) confining this blur (adjustment blur stages
   * only; never paired with `mask` — a coverage stage composes through the
   * baked `coverageMask` weight, not a painted bitmap). Absent = no scene
   * confinement: a blur falls to the maskless whole-layer direct-out lane.
   */
  readonly coverage?: MaskedFilterStageCoverage;
}

// ────────────────────────────────────────────────────────────
// Layer render effects (A8)
// ────────────────────────────────────────────────────────────

/**
 * One stage of a layer's non-destructive effect chain, produced by
 * `translators/effects` from `Layer.effects` (the adjustMasks sibling). Pure
 * engine-neutral data consumed by the effect prepass
 * (`prepareEffectSources`); colours are already working-gamut LINEAR
 * straight-alpha, resolved by the translator, so the prepass converts nothing.
 * Absent `LayerNode.effects` = no effects — zero signature contribution.
 */
export type EffectStageDesc =
  /**
   * OUTWARD stroke: the prepass dilates the content alpha by `radiusPx`
   * (half the stroke width, rounded up), tints the ring outside the original
   * alpha with `color`, and composites it beneath the content.
   */
  | {
    readonly kind: 'stroke';
    /** Stroke colour: working-gamut LINEAR straight-alpha RGBA (0..1). */
    readonly color: readonly [number, number, number, number];
    /** Stroke width in logical px (1..250). */
    readonly widthPx: number;
    /** Placement relative to the alpha contour. */
    readonly position: 'outside' | 'center' | 'inside';
    /**
     * How the ring combines with its compositing target (16-mode set).
     * `'source-over'` keeps the historical flat ring-in-source compose. Any
     * other mode on an `outside` / `center` ring blends the ring against the
     * canvas BACKDROP and promotes the WHOLE layer's external effects to
     * standalone composite steps (see SceneCompiler); an `inside` ring stays
     * layer-internal regardless of the mode.
     */
    readonly blendMode: LayerBlendMode;
  }
  /**
   * DROP SHADOW (P5): the content silhouette offset by `(offsetX, offsetY)`,
   * blurred with a Gaussian of sigma `blurRadius`, tinted `color` at
   * `opacity`, composited BENEATH the content (and beneath any stroke ring —
   * the cross-category render order is shadow beneath stroke beneath content).
   * The offset rides in canvas-px deltas (positive y = down) so the render
   * pass needs no trig; the AngleDial writes its drag vector directly.
   */
  | {
    readonly kind: 'shadow';
    /** Shadow colour: working-gamut LINEAR straight-alpha RGBA (0..1). */
    readonly color: readonly [number, number, number, number];
    /** Offset in logical px; positive x = right. */
    readonly offsetX: number;
    /** Offset in logical px; positive y = down. */
    readonly offsetY: number;
    /** Gaussian sigma in logical px (the UI's "softness"). */
    readonly blurRadius: number;
    /**
     * Silhouette dilation before the blur, in logical px (the UI's
     * "spread" — PS Layer Style vocabulary). Grows the shadow without
     * softening it; non-negative (PS's Spread has no negative range).
     * Absent = 0.
     */
    readonly spreadPx?: number;
    /** Shadow opacity 0..1 (the UI's "strength"). */
    readonly opacity: number;
    /**
     * How the shadow combines with the canvas BACKDROP beneath the layer
     * (16-mode LayerBlendMode set). `'source-over'` keeps the historical
     * flat beneath-compose; any other mode promotes the WHOLE layer's
     * external effects to standalone composite steps (see SceneCompiler).
     */
    readonly blendMode: LayerBlendMode;
  }
  /**
   * COLOR OVERLAY (surface effect): the solid `color` blended into the
   * content's own visible pixels by `blendMode` (the full 16-mode
   * LayerBlendMode set), weighted by `opacity` and the per-texel content
   * coverage. The content ALPHA is never changed — the overlay re-colours
   * the surface without altering the silhouette. The prepass executes this
   * stage on the mask-baked content BEFORE any stroke (the stroke then rings
   * the overlay-coloured pixels), although the chain evaluation order ranks
   * the category above the stroke.
   */
  | {
    readonly kind: 'color-overlay';
    /** Overlay colour: working-gamut LINEAR straight-alpha RGBA (0..1). */
    readonly color: readonly [number, number, number, number];
    /** How the overlay colour combines with the content colour (16 modes). */
    readonly blendMode: LayerBlendMode;
    /** Overlay strength 0..1. */
    readonly opacity: number;
  }
  /**
   * OUTER GLOW: a bright halo around the content silhouette — a zero-offset
   * drop shadow of the same silhouette, so the prepass reuses the shadow
   * machinery (EDT spread + Gaussian blur + beneath-compose) with the glow
   * colour at `strength`. With the default `source-over` blend the factory
   * Screen brightening stays approximated layer-internally; an explicit
   * backdrop blend promotes the glow to its own composite step. The
   * glow silhouette derives from the ORIGINAL mask-baked content (never from
   * the stroke output), and the prepass executes it AFTER the stroke chain
   * and BEFORE the shadow chain: the final stacking is shadow (bottom) <
   * glow < stroked content.
   */
  | {
    readonly kind: 'outer-glow';
    /** Glow colour: working-gamut LINEAR straight-alpha RGBA (0..1). */
    readonly color: readonly [number, number, number, number];
    /** Gaussian sigma in logical px (the UI's "blur"). */
    readonly blurRadius: number;
    /**
     * Silhouette dilation before the blur, in logical px (the UI's
     * "spread"). Grows the halo without softening it; non-negative.
     * Absent = 0.
     */
    readonly spreadPx?: number;
    /** Glow strength 0..1 (multiplies the halo alpha). */
    readonly strength: number;
    /**
     * How the glow combines with the canvas BACKDROP beneath the layer
     * (16-mode LayerBlendMode set). `'source-over'` keeps the historical
     * layer-internal bright-halo approximation; any other mode promotes the
     * WHOLE layer's external effects to standalone composite steps.
     */
    readonly blendMode: LayerBlendMode;
  }
  /**
   * GRADIENT OVERLAY (surface effect, same band as the color overlay): a
   * two-stop ramp sampled per content texel and blended into the content's
   * own visible pixels by `blendMode` (the full 16-mode LayerBlendMode
   * set), weighted by `opacity` and the per-texel content coverage. The
   * content ALPHA is never changed — the gradient re-colours the surface
   * without altering the silhouette. The ramp's UV basis is the VISIBLE
   * content rect (contentRectInTexture contract), never the full texture
   * dims. The prepass executes this stage AFTER the color overlays and
   * BEFORE any stroke (intra-band order: color overlay beneath gradient
   * overlay, the reference product's Layer Style dialog order).
   */
  | {
    readonly kind: 'gradient-overlay';
    /** Ramp START colour: working-gamut LINEAR straight-alpha RGBA (t = 0). */
    readonly colorStart: readonly [number, number, number, number];
    /** Ramp END colour: working-gamut LINEAR straight-alpha RGBA (t = 1). */
    readonly colorEnd: readonly [number, number, number, number];
    /** Ramp geometry. */
    readonly style: 'linear' | 'radial';
    /** Ramp axis angle in DEGREES, display orientation (0..360). */
    readonly angleDeg: number;
    /** Ramp extent percent of the visible rect. */
    readonly scale: number;
    /** Overlay strength 0..1. */
    readonly opacity: number;
    /** How the ramp colour combines with the content colour (16 modes). */
    readonly blendMode: LayerBlendMode;
  }
  /**
   * INNER GLOW (inner-edge family): a glow INSIDE the content silhouette —
   * the inverted content alpha, optionally dilated by `spreadPx`, blurred,
   * and composited ON the final foreground clipped by the silhouette. The
   * blurred band temp carries ≥ (blurReach + spread + slack) truthful-1.0
   * headroom (the full-bleed border incident), so the effect survives at
   * full bleed. The blend target is the layer's own content (layer-local),
   * so the full 16-mode set is exposed.
   */
  | {
    readonly kind: 'inner-glow';
    /** Glow colour: working-gamut LINEAR straight-alpha RGBA (0..1). */
    readonly color: readonly [number, number, number, number];
    /** Gaussian sigma in logical px (the UI's "blur"). */
    readonly blurRadius: number;
    /** Inverted-region dilation before the blur, in logical px. Absent = 0. */
    readonly spreadPx?: number;
    /** Glow strength 0..1. */
    readonly strength: number;
    /** How the glow colour combines with the content colour (16 modes). */
    readonly blendMode: LayerBlendMode;
  }
  /**
   * INNER SHADOW (inner-edge family): the same inverted-silhouette band as
   * the inner glow, shifted by `(offsetX, offsetY)` so the ring lands ON
   * the offset's side (offset down → the bottom inner edge darkens — the
   * reference product's convention: the offset points from the light source
   * toward the shadowed wall). Composited ON the final foreground clipped
   * by the silhouette; the blend target is layer-local, full 16 modes.
   */
  | {
    readonly kind: 'inner-shadow';
    /** Shadow colour: working-gamut LINEAR straight-alpha RGBA (0..1). */
    readonly color: readonly [number, number, number, number];
    /** Band shift in logical px; positive x = the RIGHT inner edge darkens. */
    readonly offsetX: number;
    /** Band shift in logical px; positive y = the BOTTOM inner edge darkens. */
    readonly offsetY: number;
    /** Gaussian sigma in logical px (the UI's "blur"). */
    readonly blurRadius: number;
    /** Inverted-region dilation before the blur, in logical px. Absent = 0. */
    readonly spreadPx?: number;
    /** Shadow strength 0..1. */
    readonly strength: number;
    /** How the shadow colour combines with the content colour (16 modes). */
    readonly blendMode: LayerBlendMode;
  };

// ────────────────────────────────────────────────────────────
// Layer node
// ────────────────────────────────────────────────────────────

/**
 * One flat render item. Pure data; the engine derives all GPU state from it.
 */
export interface LayerNode {
  readonly id: string;
  /** How this layer's pixels come into being. */
  readonly source: LayerSource;
  /** Local → world affine transform. */
  readonly transform: Mat3;
  /** Explicit layer display width (defaults to texture width if not specified). */
  readonly width?: number;
  /** Explicit layer display height (defaults to texture height if not specified). */
  readonly height?: number;
  /** Optional texture sub-region crop (for fragment layers with visibleShape). */
  readonly crop?: {
    readonly x: number;
    readonly y: number;
    readonly w: number;
    readonly h: number;
  };
  /**
   * Physical-to-logical pixel ratio of the resident texture.
   *
   * `crop` / `width` / `height` are expressed in LOGICAL (document) pixels, but a
   * DPR-aware rasterized texture (e.g. a resampled layer bitmap) is
   * `bounding × dpr` PHYSICAL pixels. This factor —
   * sourced from the asset's `AssetEntry.dprScale` — lets `resolveLayerGeometry`
   * map the logical crop into the physical texture's UV space
   * (`uv = crop × dprScale / texSize`). Defaults to 1 (bitmap / fragment layers
   * whose crop is already in source pixels), keeping their UV identical.
   */
  readonly dprScale?: number;
  /** [0, 1]. */
  readonly opacity: number;
  /** Selects the branch in `blend.ts` `apply_blend`. */
  readonly blendMode: LayerBlendMode;
  /** Freehand raster alpha mask (eraser/restore). Sampled 1:1 over the quad. */
  readonly bmask?: BitmapMaskDesc;
  /** Analytic/polygon geometry selection mask, resolved on the GPU. */
  readonly vmask?: VectorMaskDesc;
  /**
   * The grade CHAIN: one stage per enabled, non-identity adjustment mask, in
   * commit order. The grading shaders evaluate `cs = mix(cs, stage_i(cs),
   * coverage_i)` stage by stage (`apply_adjust_chain` in `adjust.ts`), so the
   * chain order IS the user's commit order. Absent ⇒ no grade. Always applied
   * before the neighbourhood arms (`edgeFeathers`, then the masked blur
   * stages).
   */
  readonly adjustStages?: readonly AdjustStageDesc[];
  /**
   * Resident per-layer 1D-LUT ATLAS id (`texture_2d`, row i = the table of
   * stage i; levels and curves share the row since a stage samples at most one
   * table). Present iff some stage samples a table. Content-hashed over the
   * stages' table ids so identical chains share one resident atlas.
   */
  readonly adjustLutAtlasId?: string;
  /**
   * The alpha-edge FEATHER lane: one Gaussian σ per adjustment mask whose
   * grade sets a non-zero `edgeFeather`, in mask chain order. Executed by
   * `EdgeFeatherPass` ahead of the masked blur stages (feather-all before
   * blur-all). Absent when no mask sets a feather: zero signature
   * contribution, zero recorded passes.
   */
  readonly edgeFeathers?: readonly number[];
  /**
   * Non-destructive masked pixel-filter chain (`Layer.filters`, plus the
   * adjustment-side maskless blur stages assembled in front of it): one stage
   * per enabled, painted filter instance in sequential evaluation order.
   * Absent when no active masked filters exist, contributing zero tokens to
   * the composite signature.
   */
  readonly maskedFilters?: readonly MaskedFilterStageDesc[];
  /**
   * The non-destructive effect chain (A8): one stage per enabled effect
   * instance, in render evaluation order (category precedence — shadow
   * beneath, stroke above — then the chain array order). Consumed by the
   * effect prepass AFTER the filter spine (effects modify the outermost
   * content). Absent ⇒ no effects; a layer with every instance disabled
   * translates back to absent, so the composite signature reverts to the
   * no-effects token.
   */
  readonly effects?: readonly EffectStageDesc[];  /** Clip to the layer below (Photoshop-style clipping mask). */
  readonly clipMasked?: boolean;
  /**
   * Present-time scheduling hint: this vector source is being LIVE-EDITED
   * (mid-gesture — the stage's fast-track draft is streaming source-defining
   * patches into it), so its transient re-renders every frame and gets special
   * care — exact-size resident texture routing instead of the POT pool,
   * and the below-cache fast path. Never affects pixels or cache keys: it is
   * deliberately excluded from the composite signature (same discipline as the
   * gain-map decision), and `composeView` stamps it fresh on a CLONE each frame
   * — the cached `SceneContent` layers are never mutated, so the flag cannot go
   * stale. Gestures are exclusive, so at most one node carries it per frame.
   */
  readonly useIncreComp?: boolean;
  /**
   * Present-time dispatch hint: the mask-coverage-tint overlays this layer
   * renders this frame (see {@link MaskCoverageTintDesc}). Same discipline as
   * `useIncreComp`: stamped by `composeView` on the per-frame CLONE only —
   * the cached `SceneContent` layers are never mutated, so the list cannot go
   * stale — and deliberately excluded from `compositeSignature` (the tint
   * pass draws AFTER the composite and changes no composited pixels, so a
   * gate flip must not re-composite). Absent ⇒ zero tint nodes, zero
   * bindings, zero cost. Gate visibility, per-family colour and polarity are
   * decided at stamp time; the tint pass itself is a pure draw over whatever
   * descs arrive.
   */
  readonly tintOverlays?: readonly MaskCoverageTintDesc[];
}

// ────────────────────────────────────────────────────────────
// Display config
// ────────────────────────────────────────────────────────────

/**
 * Channel isolation for inspection — a 4-bit visibility mask
 * (bit0 = R, bit1 = G, bit2 = B, bit3 = A).
 *
 * v1 injected `<filter>` elements into the DOM to achieve this. v2 packs this
 * mask into a uniform and runs ONE Photoshop-style rule in the view-pass shader:
 *   • alpha bit set        → grayscale alpha (coverage, not TRC-encoded)
 *   • exactly one RGB bit   → grayscale of that channel (TRC-encoded)
 *   • exactly two RGB bits  → colour with the disabled channel zeroed
 *   • all three (or all-off safety) → normal RGB present (identity)
 *
 * So single-channel, alpha, and any two-channel colour view all fall out of the
 * same rule — no per-combination enum, no "missing case" (the class of bug that
 * the old `'rgb'|'r'|'g'|'b'|'a'` string enum produced when the UI emitted a
 * value it did not list). Isolation is a VIEW concern — see {@link DisplayConfig}
 * and `compositeSignature` (compositing stays channel-agnostic).
 */
export type SceneChannelMask = number;

/** Channel-mask bit for the Red channel. */
export const CHANNEL_MASK_R = 1 << 0;
/** Channel-mask bit for the Green channel. */
export const CHANNEL_MASK_G = 1 << 1;
/** Channel-mask bit for the Blue channel. */
export const CHANNEL_MASK_B = 1 << 2;
/** Channel-mask bit for the Alpha channel. */
export const CHANNEL_MASK_A = 1 << 3;
/** Default mask: full colour (R+G+B, alpha off) — the identity present. */
export const CHANNEL_MASK_RGB = CHANNEL_MASK_R | CHANNEL_MASK_G | CHANNEL_MASK_B;

/**
 * Signal key for the active display channel mask, stored in
 * `state.interaction.signals[DISPLAY_CHANNEL_SIGNAL_KEY]`.
 *
 * Lives here (core) rather than in a plugin because BOTH sides sit outside the
 * plugin: the LayersDrawer Channels panel WRITES it, and `CanvasStage` READS it
 * to fill `scene.display.channelMask`. Runtime-only — it lives in
 * `interaction.signals`, never the persisted document (see `state/reducer.ts`
 * `SET_INTERACTION`), so it has no save-format coupling.
 */
export const DISPLAY_CHANNEL_SIGNAL_KEY = 'engine.display_transform.channel_mask';

/** Final-sink presentation config. */
export interface DisplayConfig {
  readonly channelMask: SceneChannelMask;
  /** Working colour space; drives the swapchain's `colorSpace`. */
  readonly colorSpace: GamutId;
  /** When true the swapchain requests `toneMapping: { mode: 'extended' }`. */
  readonly hdr: boolean;
  /**
   * The gain-map-eligible single source's asset id, when THIS frame qualifies
   * for HDR gain-map presentation (`resolveGainMapEligibility`): exactly one
   * visible non-group layer, whose asset is the frame's gain-map-carrying
   * base, covering the canvas. Undefined → the HDR variant still presents (the
   * extended surface is a presentation mode) but with `gain_enabled = 0` — the
   * authoritative SDR base, verbatim.
   */
  readonly gainMapAssetId?: string;
}

// ────────────────────────────────────────────────────────────
// Scene
// ────────────────────────────────────────────────────────────

/**
 * An immutable description of ONE frame.
 *
 * The SAME Scene drives both sinks — `render()` (swapchain) and `export()`
 * (readback) share one compiled RenderGraph, which is what structurally
 * guarantees "preview === export".
 */
export interface Scene {
  /** Target surface size in physical pixels. */
  readonly frame: { readonly width: number; readonly height: number };
  /** Artboard clip bounds in world pixels. Omit for unclipped. */
  readonly artboard?: Rect;
  readonly display: DisplayConfig;
  /**
   * View (camera) transform — maps the composited document onto the swapchain.
   * Carries `M_camera` + swapchain size, serving as the sole camera source.
   */
  readonly view: ViewConfig;
  /** Bottom-to-top order. Flat: groups are already flattened. */
  readonly layers: readonly LayerNode[];
}

/**
 * The CAMERA-INDEPENDENT half of a Scene — everything that determines the
 * COMPOSITED document texture.
 *
 * WHY THIS EXISTS (compose-once/view-many, extended to CPU assembly):
 * Compose-once/view-many made the GPU skip re-compositing on pan/zoom, but `SceneAssembler`
 * still re-assembled the ENTIRE Scene (the O(layers) content half) every camera
 * frame. This type is the assembly-level mirror of the
 * data split the engine already relies on: the content half here is
 * camera/viewport/DPR-INDEPENDENT and can be memoized across cam-only frames,
 * while {@link ViewConfig} + `channelMask` are rebuilt cheaply per frame.
 *
 * INVARIANT (mirrors compositeSignature's inclusion set): every field here is an
 * input to `computeCompositeSignature`; NOTHING camera/present-related lives
 * here. So "same content object reference ⟹ same composite signature", which is
 * what makes reference-identity a SOUND (never false-clean) reuse key.
 */
export interface SceneContent {
  /** Document (canvas native) composite size — camera-independent. */
  readonly frame: { readonly width: number; readonly height: number };
  /** Artboard clip bounds in document space. */
  readonly artboard?: Rect;
  /**
   * The WORKING gamut — always `'prophoto-rgb'` (`WORKING_GAMUT`) as assembled. It
   * is an INVARIANT, not a document property: per-asset colour truth lives on each
   * `LayerNode.source.gamut`, and the sampling shader treats the working gamut as
   * the passthrough id. Do NOT re-derive it from the document.
   */
  readonly colorSpace: GamutId;
  readonly hdr: boolean;
  /**
   * Gain-map eligibility verdict (see {@link DisplayConfig.gainMapAssetId}).
   * DELIBERATE EXCEPTION to the "every field feeds `computeCompositeSignature`"
   * invariant: the verdict changes NOTHING about the composited pixels (the
   * gain applies at the view pass only), so it must not take part in the
   * composite signature — including it would force re-composites on eligibility
   * flips that render identically. Read-side consumers reach it via
   * `scene.display.gainMapAssetId`, populated by `composeView`.
   */
  readonly gainMap?: { readonly assetId: string };
  /** Bottom-to-top, flat. The composited layer set. */
  readonly layers: readonly LayerNode[];
}

/** An empty scene — a valid, renderable no-op. Useful for init and teardown. */
export const EMPTY_SCENE: Scene = {
  frame: { width: 0, height: 0 },
  display: { channelMask: CHANNEL_MASK_RGB, colorSpace: 'srgb', hdr: false },
  view: { transform: MAT3_IDENTITY, target: { width: 0, height: 0 } },
  layers: [],
};


