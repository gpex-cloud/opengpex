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
 * Primitive Vocabulary Types: bottom-most raw definitions of the geometry and
 * color vocabularies (points/rects/brands/polygons, GamutId, TRC,
 * ColorIdentity). This is a LEAF node file: it imports nothing from the
 * project, so every other type module can safely depend on it.
 */

export interface Point2D { x: number; y: number; }
export interface Size2D { w: number; h: number; }
export interface Dimensions { w: number; h: number; }

export type Rect = { x: number; y: number; w: number; h: number };

/** 
 * Branded Types: Enforce distinction of different coordinate spaces to prevent calculation errors
 */

// 1. World Space - Origin (0,0) at artboard center
export type WorldPoint = Point2D & { readonly __brand: 'world' };
export type WorldRect = Rect & { readonly __brand: 'world' };

// 2. Local Space - Origin (0,0) at top-left of layer or parent container
export type LocalPoint = Point2D & { readonly __brand: 'local' };
export type LocalRect = Rect & { readonly __brand: 'local' };

// 3. Viewport/Screen Space - Browser CSS px
export type ViewportPoint = Point2D & { readonly __brand: 'viewport' };
export type ViewportRect = Rect & { readonly __brand: 'viewport' };

/** Helper Casters (Type Casters) */
export const asWorldPoint = (p: { x: number, y: number }) => p as WorldPoint;
export const asWorldRect = (r: Rect) => r as WorldRect;

export const asLocalPoint = (p: { x: number, y: number }) => p as LocalPoint;
export const asLocalRect = (r: Rect) => r as LocalRect;

export const asViewportPoint = (p: { x: number, y: number }) => p as ViewportPoint;
export const asViewportRect = (r: Rect) => r as ViewportRect;

// Alias support
export type WPoint = WorldPoint;
export type WRect = WorldRect;
export type LPoint = LocalPoint;
export type LRect = LocalRect;
export type VPoint = ViewportPoint;
export type VRect = ViewportRect;

export const asWPoint = asWorldPoint;
export const asWRect = asWorldRect;
export const asLPoint = asLocalPoint;
export const asLRect = asLocalRect;
export const asVPoint = asViewportPoint;
export const asVRect = asViewportRect;

export const asWorldRectangle = asWorldRect;
export const asLocalRectangle = asLocalRect;

/**
 * Matrix data structure and operation interface
 */
export interface IMatrix3x3 {
  a: number;
  b: number;
  c: number;
  d: number;
  tx: number;
  ty: number;

  multiply(other: IMatrix3x3): IMatrix3x3;
  apply(p: Point2D): Point2D;
  inverse(): IMatrix3x3;
  translate(tx: number, ty: number): IMatrix3x3;
  scale(sx: number, sy?: number): IMatrix3x3;
  rotate(deg: number): IMatrix3x3;
  zoomAt(anchor: Point2D, ratio: number): IMatrix3x3;
  toCSS(): string;
}

export type GeometryOp = 'rotate_r' | 'rotate_l' | 'flip_h' | 'flip_v';

/**
 * Matrix constructor and static method contract
 */
export interface IMatrix3x3Constructor {
  new (a?: number, b?: number, c?: number, d?: number, tx?: number, ty?: number): IMatrix3x3;
  identity(): IMatrix3x3;
  translate(tx: number, ty: number): IMatrix3x3;
  scale(sx: number, sy?: number): IMatrix3x3;
  rotate(deg: number): IMatrix3x3;
  rotate90(steps: number): IMatrix3x3;
  flipH(): IMatrix3x3;
  flipV(): IMatrix3x3;
  zoomAt(anchor: Point2D, ratio: number): IMatrix3x3;
  transformRect(rect: Rect, container: Dimensions, op: GeometryOp): Rect;
}

/**
 * Shape Engine Models: Unified shape engine models
 */
export type ShapeType = 'rect' | 'circle' | 'path';

export interface Shape {
  type: ShapeType;
  rect: Rect;            // Bounding box of shape (basic definition)
  antiAliased?: boolean; // New: whether anti-aliasing is enabled (defaults to true)
  pathData?: string;     // Data for complex paths (e.g. SVG Path)
  /**
   * Viewport DISPLAY-ONLY edge-mode flag (three-state model: ss / aa / na).
   * `ssdepMode === true` selects the SSDEP display mode ("ss": smooth viewport
   * ants, reserved for the future SSDEP pass). INVARIANT:
   * `ssdepMode === true ⇒ antiAliased === true` — for the GPU an ss shape IS an
   * aa shape, so this flag must NEVER enter a GPU descriptor (`VectorSubMask`
   * carries only `antiAliased`, and `getVmaskKey`/`vmaskSig` key on
   * `antiAliased` alone, so ss ↔ aa switching never re-bakes). Readers must
   * normalize `antiAliased === false && ssdepMode === true` to
   * `ssdepMode = false`. Display-mode derivation:
   * `ssdepMode ? 'ss' : (antiAliased ? 'aa' : 'na')`.
   * Defaults to false (absent) — zero regression for existing data.
   */
  ssdepMode?: boolean;
  /**
   * Feather radius (px) carried by a fragment's `visibleShape`.
   * When >0, the implicit shape mask synthesised in `SceneAssembler` renders a soft
   * edge instead of a hard clip. Absent/0 = hard edge (the crop rect IS the shape),
   * the zero-regression default for every non-feathered shape. NOT part of the
   * boolean topology — feathering never changes which pixels are inside the shape,
   * only the alpha falloff at its boundary.
   */
  featherPx?: number;
}

/**
 * WorldShapeDescriptor: Shape descriptor in world coordinate system (used for selection)
 */
export interface WorldShape extends Shape {
  readonly __brand: 'world';
  rect: WorldRect; 
}

/**
 * LocalShapeDescriptor: Shape descriptor in layer local coordinate system (used for mask)
 */
export interface LocalShape extends Shape {
  readonly __brand: 'local';
  rect: LocalRect; 
}

export const asWorldShape = (rect: Rect, type: ShapeType = 'rect', antiAliased: boolean = true): WorldShape => ({
  type,
  rect: asWorldRect(rect),
  antiAliased
} as WorldShape);

export const asLocalShape = (rect: Rect, type: ShapeType = 'rect', antiAliased: boolean = true): LocalShape => ({
  type,
  rect: asLocalRect(rect),
  antiAliased
} as LocalShape);

/**
 * Polygon Engine Models: Independent vector polygon for irregular selection
 *
 * Polygon is a SEPARATE type system from Shape:
 *   - Shape  = single rect + regular type (rect/circle/path), used by render pipeline / hit-test / clip masks
 *   - Polygon = multi-ring point set (outer ring + inner holes), used by lasso / wand / AI matting selections
 *
 * The two MUST NOT be merged into a union type.
 */

/**
 * Polygon: base structure (multi-ring with bounds)
 *
 *  - rings[0]    = outer ring (winding: CW / clockwise)
 *  - rings[1..]  = inner holes (winding: CCW / counter-clockwise)
 *  - evenodd fill rule applies, so disconnected rings are also supported
 *  - bounds      = axis-aligned bounding box, computed at construction time and frozen,
 *                  used for SVG group projection / hit-test optimization / offscreen mask sizing
 */
export interface Polygon {
  rings: Point2D[][];
  rect: Rect;
  /**
   * Whether polygon rendering and rasterization uses anti-aliasing (smooth float lines).
   * Defaults to true; when false, represents a stair-stepped/pixelated boundary.
   */
  antiAliased?: boolean;
  /**
   * Viewport DISPLAY-ONLY SSDEP flag (see {@link Shape.ssdepMode} for the
   * invariant and normalization rule). Not persisted to GPU descriptors.
   */
  ssdepMode?: boolean;
  /**
   * Accumulated rotation (degrees) applied to the selection since it was
   * drawn. Orientation DECREE: a selection is created at 0° and this field
   * is the ONLY orientation record — the HUD/chips read it as caller
   * state, never guessing from vertices (vertex probes misread every
   * shape whose ring does not start along its x-axis). Carried by the
   * rigid transforms (rotate adds, translate/scale pass through);
   * rebuilding the selection (draw, boolean, invert, wand pick) forges a
   * fresh polygon without the field — back to 0° by construction.
   */
  orientationDeg?: number;
  /**
   * Selection feather radius in px (undefined / 0 = hard selection). The
   * soft-mask weight is derived on the GPU as `1 - smoothstep(-f, f, d)`
   * from the signed distance to the polygon edge, so the 50% isoline is
   * ALWAYS the polygon itself (marching ants need no change). This is a
   * property of the selection entity (frame.confinement and the frozen
   * stroke snapshots), NOT a command parameter: the ClipOptions toolbar
   * value is the input that seeds it at creation time and edits it live
   * while a selection is active. Field-fidelity decree: every polygon
   * REBUILDER (translate/scale/rotate/affine/viewport transforms, ants
   * simplification, boolean intersection) must carry this field through —
   * dropping it silently de-feathers the selection.
   */
  feather?: number;
}

/**
 * Construction flags for polygon-building factories (GeometryService polygon
 * factories and the raw point2d builders). An options object, NOT positional
 * parameters: flag-style fields grow (feather joined antiAliased/ssdepMode),
 * and positional booleans force unreadable `undefined` placeholders at call
 * sites. Omitted = per-factory default (see each factory's doc).
 */
export interface PolygonFlags {
  /** Anti-aliased edge. Defaults per factory (rect: false; ellipse/point2d: true). */
  antiAliased?: boolean;
  /** Selection feather radius in px. Defaults to 0 (hard). */
  feather?: number;
  /** Display-only SSDEP flag. Defaults to false. */
  ssdepMode?: boolean;
  /**
   * Accumulated rotation record (degrees). CARRY-ONLY: construction sites
   * must not set it (the orientation decree — a fresh polygon is 0° by
   * construction); it exists in the flags so whole-polygon pass-through
   * (rebuilders hand the old polygon in AS the flags argument) transports
   * the record across rebuild/transit paths without dropping it.
   */
  orientationDeg?: number;
}

/** Polygon in canvas-local coordinate space (origin (0,0) at canvas top-left). */
export interface LocalPolygon extends Polygon {
  readonly __brand: 'local';
  rings: LocalPoint[][];
  rect: LocalRect;
}

/**
 * Polygon in world coordinate space (origin (0,0) at artboard center).
 * Used purely as a transit form: frame-local -> world -> layer-local.
 */
export interface WorldPolygon extends Polygon {
  readonly __brand: 'world';
  rings: WorldPoint[][];
  rect: WorldRect;
}

/** Polygon casters (parallel to asLocalShape / asWorldShape). */
export const asLocalPolygon = (
  rings: LocalPoint[][],
  rect: LocalRect,
  flags?: PolygonFlags
): LocalPolygon => ({
  rings,
  rect,
  antiAliased: flags?.antiAliased ?? true,
  ssdepMode: flags?.ssdepMode ?? false,
  ...(flags?.orientationDeg !== undefined ? { orientationDeg: flags.orientationDeg } : {}),
  ...(flags?.feather !== undefined && flags.feather > 0 ? { feather: flags.feather } : {}),
  __brand: 'local'
} as LocalPolygon);

export const asWorldPolygon = (
  rings: WorldPoint[][],
  rect: WorldRect,
  flags?: PolygonFlags
): WorldPolygon => ({
  rings,
  rect,
  antiAliased: flags?.antiAliased ?? true,
  ssdepMode: flags?.ssdepMode ?? false,
  ...(flags?.feather !== undefined && flags.feather > 0 ? { feather: flags.feather } : {}),
  __brand: 'world'
} as WorldPolygon);

/**
 * Type guard: discriminates whether a selection is a Polygon or a Shape.
 * Used by LayerService and commands to handle the `LocalShape | LocalPolygon` union.
 */
export function isPolygon(sel: LocalShape | LocalPolygon): sel is LocalPolygon;
export function isPolygon(sel: WorldShape | WorldPolygon): sel is WorldPolygon;
export function isPolygon(sel: Shape | Polygon): sel is Polygon {
  return Array.isArray((sel as Polygon).rings);
}

/**
 * Color primitives
 *
 * `GamutId` — the canonical source physical color gamut of a set of pixels.
 * Consumed as a per-asset tag by the wide-gamut pipeline and GPU matrix conversion.
 */
export type GamutId = 'srgb' | 'display-p3' | 'adobe-rgb' | 'prophoto-rgb' | 'rec2020';

/**
 * Transfer Characteristic (TRC) — describes the gamma encoding of pixel values.
 *
 * - `'srgb-trc'`: Standard sRGB transfer curve (IEC 61966-2-1), ~gamma 2.2 with linear segment.
 * - `'linear'`: Linear-light encoding (gamma 1.0). Physically correct for compositing/blending.
 */
export type TRC = 'srgb-trc' | 'linear';

/**
 * ColorIdentity — the flattened colour + format identity of one layer's
 * pixels: physical gamut, transfer characteristic, source bit depth, and the
 * high-depth predicate. Previously `gamut`/`trc` were nested under a separate
 * `ColorSpace` value object while `bitDepth`/`dataFormat` sat beside it at the
 * parent level — one identity split across two shapes for no reason. All four
 * axes now live flat on the same object, and every caller passes/reads one
 * object instead of a nested one plus two loose siblings.
 *
 * Home: this vocabulary file (moved from `storage/asset/AssetStore.ts`, which
 * re-exports it) — it is colour vocabulary consumed across storage, files,
 * engine and dispatch, so it belongs with `GamutId`/`TRC`, not with the
 * persistence layer. The policy layer (`core/color/policy.ts`) builds on it
 * for the identity-default and precision-gate judgements.
 *
 * NOTE: distinct from `files/types.ts`'s `ColorSpaceId` (a SOURCE-semantic tag
 * that also carries `cmyk`/`grayscale`/`unknown`, used at the import entry).
 * `ColorIdentity` here answers "what gamut + TRC + depth are THIS layer's
 * pixels right now" — the storage/render identity. The two are neighbours,
 * not interchangeable.
 */
export interface ColorIdentity {
  gamut: GamutId; // srgb | display-p3 | adobe-rgb | prophoto-rgb | rec2020
  trc: TRC;       // srgb-trc | linear
  bitDepth: 1 | 2 | 4 | 8 | 10 | 12 | 14 | 16 | 32; // source depth axis (1/2/4 = sub-8-bit PNG indexed/grayscale)
  /** High-depth predicate: present ⟺ `dec:${id}` holds the f16 truth. */
  dataFormat?: 'rgba16float' | 'rgba32float';
  /**
   * The filmic knee's PER-FILE white domain for this asset (decoded RAW only):
   * the anchored-linear input the knee maps to display white, sampled by the
   * decoder from the same luma histogram as the exposure-anchor median and
   * clamped by `clampFilmicWhiteDomain` ([0.31, 0.95]). The median anchor
   * places middle grey but not highlights, so a high-contrast capture needs a
   * larger domain to keep its highlights off display white (probe 2026-10-14,
   * IMG_1795: fixed 0.31 blew 14.6% of pixels to ≥224 vs Apple's 0.1%).
   *
   * ⚠️ ITS PRESENCE **IS** THE RENDERING INTENT (2026-10-15): the former
   * `RenderIntent` string tag was deleted — 'filmic' was set by exactly the
   * decode that produces this domain, so the tag was redundant. Present ⇒ the
   * GPU sampling shader applies the filmic knee at composite via
   * `resolveSourceRawWhiteDomain` → `normalize_source_components`; absent ⇒ SDR
   * passthrough (every JPEG/PNG/TIFF/bitmap — they are display-referred already,
   * their look was baked by whoever produced them, so a per-file display
   * transform is meaningless by definition). Persisted alongside `trc`/`gamut`
   * so a cold reload renders identically.
   */
  rawWhiteDomain?: number;
}
