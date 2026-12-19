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
 * SceneAssembler.ts — Translates UI / Redux state & Volatile fast-track
 * into an immutable declarative `Scene` descriptor.
 *
 * KEY RESPONSIBILITIES:
 *   1. Flattening layer groups: groups are purely organisational in v2.
 *   2. Computing final destination affine transforms (local quad -> screen pixels).
 *   3. Synchronising resident textures into the WebGpuEngine via `uploadSource`.
 *   4. Producing a pure-data, immutable `Scene` ready for `engine.render(scene)`.
 *
 * @module core/gpu/scene/SceneAssembler
 */

import type {
  Frame,
  CameraState,
  Dimensions,
  GeometryService,
  AssetService,
  Layer,
  LayerPoseOverride,
  VectorMask,
  LocalShape,
  BitmapMaskOverrideMap,
  FilterMaskOverrideMap,
} from '@opengpex/editor/core/types';
import { snapCanvasRect } from '@opengpex/editor/core/geometry/operators/snapping';
import { resolveLayerGeometry } from '@opengpex/editor/core/engine/pipeline/graph/support/layerGeometry';
import { translatePathData } from '@opengpex/editor/core/geometry/operators/shape';
import { shapeToPoint2D } from '@opengpex/editor/core/geometry/operators/point2d';
import type { Scene, SceneContent, LayerNode, LayerSource, BitmapMaskDesc, BitmapMaskRecord, VectorMaskDesc, VectorSubMask, Mat3, SceneChannelMask, MaskedFilterStageCoverage, MaskCoverageTintDesc } from './Scene';
import { CHANNEL_MASK_RGB, MASK_TINT_COLOR_FILTER, MASK_TINT_COLOR_BITMAP_ERASE, MASK_TINT_COLOR_BITMAP_RESTORE, MASK_TINT_OPACITY } from './Scene';
import type { IEngine, UploadSource, LutUpload } from '@opengpex/editor/core/engine/pipeline/IEngine';
import type { HighDepthSource } from '@opengpex/editor/core/engine/sources/HighDepthCache';
import { translateLayerAdjustments } from './adjustments';
import { translateLayerEffects } from './translators/effects';
import { translateLayerFilters, isFilterMaskLiveKey } from './translators/filters';
import { translateLayer } from './translators';
import { WORKING_GAMUT } from '@opengpex/editor/core/color/gamut';
import { resolveCompositeDensity } from '@opengpex/editor/core/engine/pipeline/runtime/densityComposite';
import { resolveClipBaseId } from '@opengpex/editor/core/layer/cmask';
import type { VectorPreviewPayload, RasterPreviewPayload } from '@opengpex/editor/core/state/volatile';

/**
 * UNIFIED raw-upload seam — the single convergence point for every
 * high-precision layer source onto the engine's one `{kind:'raw'}` upload
 * contract (`UploadSource`, WebGpuEngine).
 *
 * The producer is `HighDepthSource` (core/engine/cache) — a decoded 16/32-bit
 * image buffer reduced to naked float texels + a `{w,h,format}` descriptor, so
 * the engine (and the RenderGraph beyond it) never needs to know which decoder
 * produced the texture. (A declarative solid fill is NOT an upload producer —
 * it carries no bytes at all.) Returns undefined for an 8-bit source, which
 * stays on the zero-copy `{kind:'bitmap'}` path.
 */
function toRawUpload(
  highDepth: HighDepthSource | undefined,
): Extract<UploadSource, { kind: 'raw' }> | undefined {
  if (highDepth) {
    return {
      kind: 'raw',
      data: highDepth.data,
      desc: { w: highDepth.width, h: highDepth.height, format: highDepth.dataFormat },
    };
  }
  return undefined;
}

/**
 * Insert an in-flight preview `LayerNode` as a SIBLING into the bottom→top
 * layer fold, directly above `anchorLayerId` (the anchor's index + 1 slot).
 *
 * DIRECTION CONTRACT (shared by the vector and raster preview seams): the
 * fold array is bottom→top, so "insert after the anchor" = "render directly
 * above the anchor" — the same z-order the paint commit produces (a new
 * layer lands at the stack top above the active layer; an overwrite keeps
 * its own slot with the stroke composited above it). An absent anchor
 * (undefined, unknown id, or a not-yet-committed layer id — which is exactly
 * the new-layer gesture's anchor) or a last-slot anchor resolves to a
 * STACK-TOP insertion, matching the commit's default placement. Pure, so
 * the position/inheritance contract is unit-testable without an engine.
 */
export function insertSiblingPreviewNode(
  layers: readonly LayerNode[],
  node: LayerNode,
  anchorLayerId: string | undefined,
): LayerNode[] {
  const anchorIdx = anchorLayerId ? layers.findIndex((l) => l.id === anchorLayerId) : -1;
  if (anchorIdx >= 0 && anchorIdx < layers.length - 1) {
    return [...layers.slice(0, anchorIdx + 1), node, ...layers.slice(anchorIdx + 1)];
  }
  return [...layers, node];
}

/**
 * Normalize a `LocalShape` (as stored on `Layer.visibleShape`,
 * in the SOURCE layer's local space) into the FRAGMENT layer's own local
 * origin `(0, 0)`. Mirrors the old Canvas2D engine's implicit-clip convention
 * (`buildClipSequence`) so a non-rect `visibleShape` can be re-expressed as a
 * `VectorMask` and pushed through the existing mask pipeline.
 *
 * `rect` is always translated. `pathData` (type `'path'`) stores ABSOLUTE
 * coordinates independent of `rect` and must be translated in lockstep via
 * `translatePathData`, or the path renders offset from the mask canvas.
 * `circle` has no coordinates of its own (derived entirely from `rect`).
 */
export function translateLocalShapeToOrigin(shape: LocalShape, dx: number, dy: number): LocalShape {
  return {
    ...shape,
    rect: { ...shape.rect, x: shape.rect.x + dx, y: shape.rect.y + dy },
    pathData: shape.type === 'path' && shape.pathData
      ? translatePathData(shape.pathData, dx, dy)
      : shape.pathData,
  };
}

/**
 * Build the DECLARATIVE {@link VectorMaskDesc} for a layer's vmask set.
 * No CPU rasterization, no upload — the descriptor is consumed on the GPU:
 *   • analytic — a SINGLE unfeathered-or-feathered rect/circle collapses to a
 *     per-fragment SDF in `layer.ts`/`blend.ts`, no intermediate texture.
 *     `rect` is a NORMALIZED FRACTION `[cx/w, cy/h, halfW/w, halfH/h]` so it
 *     is resolution-independent (vmaskUniform multiplies back to content px).
 *     A cut hole renders exactly like any other mask: its coverage is the
 *     complement of the fragment's along the same contour and feather, so a
 *     cut is a complementary split (the fragment keeps m, the source 1−m).
 *   • polygon — every other case (paths, ≥2 stacked masks) becomes a sub-mask
 *     table baked by the compute fill-pass (`prepareVmaskSources.ts`). Each mask
 *     contributes its rings (layer-local px, via `shapeToPoint2D`) plus its own
 *     feather/invert/antiAliased; the shader INTERSECTS them (v1 `ctx.clip()`
 *     intersection).
 *
 * `masks` are the already-combined, origin-translated `VectorMask`s for the layer
 * (same set the deleted CPU path consumed). `w`/`h` are the layer's content dims.
 * Exported for the dispatch truth-table tests.
 */
export function buildVectorMaskDesc(
  masks: VectorMask[],
  w: number,
  h: number,
): VectorMaskDesc {
  if (masks.length === 1) {
    const m = masks[0];
    const t = m.shape.type;
    if (t === 'rect' || t === 'circle') {
      const r = m.shape.rect;
      const sw = w > 0 ? w : 1;
      const sh = h > 0 ? h : 1;
      const cx = r.x + r.w / 2;
      const cy = r.y + r.h / 2;
      return {
        kind: 'analytic',
        shape: t === 'circle' ? 'ellipse' : 'rect',
        rect: [cx / sw, cy / sh, r.w / 2 / sw, r.h / 2 / sh] as const,
        featherPx: m.feather ?? 0,
        inverted: m.inverted,
        // `antiAliased === false` is the ONLY hard-edge signal (Shape.hardEdge
        // was deleted — it was a v1 leftover that was false everywhere with no
        // UI to set it). A rect's edges are pixel-snapped upstream
        // (geometry/operators/snapping.ts), so the flag is effectively a no-op
        // for plain rects, but the mapping stays uniform for the ellipse
        // legacy branch. Feather takes precedence over the flag, exactly as
        // on the polygon path: the shader binarizes AFTER the smoothstep, so a
        // hard bit on a feathered mask would silently discard the feather.
        hard: m.shape.antiAliased === false && !((m.feather ?? 0) > 0),
      };
    }
  }

  const subMasks: VectorSubMask[] = masks.map((m) => ({
    rings: shapeToPoint2D(m.shape).map((ring) => ring.map((p) => [p.x, p.y] as const)),
    featherPx: m.feather ?? 0,
    inverted: m.inverted,
    // GPU-side AA switch (default ON): only an EXPLICIT `antiAliased: false`
    // downgrades the fill-pass to the 1-bit binary edge. Display-only modes
    // (e.g. the future ssdepMode) must never reach the GPU descriptor.
    antiAliased: m.shape.antiAliased !== false,
  }));
  return { kind: 'polygon', subMasks };
}

/**
 * One resident-texture upload the built Scene depends on. Captured by
 * `buildScene` (pure) and flushed by `syncAssets` (side-effecting).
 *
 * `source` is the `UploadSource` discriminated union: 8-bit layers carry
 * `{ kind: 'bitmap' }`; 16/32-bit sources carry `{ kind: 'raw' }`.
 * The engine selects the resident texture format from the source bit depth.
 */
export interface AssetUpload {
  readonly assetId: string;
  readonly source: UploadSource;
  /**
   * Content-change stamp consumed by the engine's upload dedup. Optional —
   * most producers upload a fresh bitmap reference per call and don't need
   * it. Omitting it on a producer that mutates and re-dispatches the SAME
   * source reference (e.g. a live-preview `OffscreenCanvas`) silently falls
   * back to reference-equality dedup, which treats every in-place edit as
   * "unchanged" and freezes the preview.
   */
  readonly version?: number;
}

/**
 * Re-exported from the ingest-axis cache: decoded high-bit-depth naked
 * pixels for a single asset. `SceneAssembler` consumes it PURELY to choose the
 * resident texture format per layer: when present for a
 * layer's source asset, that layer uploads via `{ kind: 'raw' }` → `rgba16float`;
 * when absent, the layer stays on the 8-bit `{ kind: 'bitmap' }` path.
 */
export type { HighDepthSource } from '@opengpex/editor/core/engine/sources/HighDepthCache';

/**
 * The CAMERA-INDEPENDENT inputs to assembly — everything that determines the
 * composited document texture. `buildContent` consumes ONLY these, so
 * its output ({@link SceneContent} + uploads) is safe to memoize across
 * cam-only frames (pan/zoom). Deliberately excludes camera/viewport/dpr.
 */
export interface SceneContentOptions {
  readonly frame: Frame;
  readonly geometry: GeometryService;
  readonly assets?: AssetService;
  readonly engine?: IEngine;
  readonly getBitmapMaskOverride?: (
    layerId: string,
  ) => BitmapMaskOverrideMap | undefined;
  readonly getFilterMaskOverride?: (
    layerId: string,
  ) => FilterMaskOverrideMap | undefined;
  /**
   * Per-layer precision seam. Given a source `assetId`,
   * returns decoded high-bit-depth pixels when that asset is a 16/32-bit source,
   * or `undefined` for an 8-bit source (the overwhelming majority).
   * The dispatch judges ONLY the single source's bit depth here — NEVER `frame.bitDepth`.
   */
  readonly getHighDepthSource?: (assetId: string) => HighDepthSource | undefined;
  /**
   * 8-bit read seam (the `getHighDepthSource` twin for the decoded-bitmap
   * axis): given a resolved src URL, returns the cached `ImageBitmap` or
   * undefined, kicking the one-shot decode on a miss (subscribers notified →
   * next-frame dirty rebuild — see the source-resolution stage note below for
   * why hidden I/O inside this reduction is sound). Injected as a direct cache read
   * (`getHighDepthSource: (id) => highDepthCache.get(id)`). Omitted
   * (engine-less test assembly) ⇒ no 8-bit source ever resolves and those
   * layers carry no upload.
   */
  readonly getBitmapSource?: (src: string) => ImageBitmap | undefined;
  /**
   * Live-pose seam (LIVE-EDIT stamp discipline, same family as
   * `needIncreComp`): returns the GESTURE-TIME pose override for a layer —
   * today only the scale slots (`LayerPoseOverride.scale/scaleY`), since
   * cx/cy/rotation reach the scene through the regular fast-track layer
   * patch merge. Consulted once per visible layer per assembly, never
   * cached and never part of a composite signature: a gesture frame
   * re-assembles anyway (the buffered patch gives `layers` a fresh
   * reference every tick), and committed frames must resolve it to
   * `undefined`. Omitted ⇒ no layer is ever overridden (tests, export,
   * idle frames).
   */
  readonly getLayerPoseOverride?: (layerId: string) => LayerPoseOverride | undefined;
  readonly hdr?: boolean;
}

/**
 * The CAMERA-DEPENDENT inputs — cheap to recompute every frame. `composeView`
 * folds these onto a (possibly reused) {@link SceneContent} to produce the final
 * `Scene`. This is the only work that MUST run on a pan/zoom frame.
 */
export interface SceneViewOptions {
  readonly frame: Frame;
  readonly camera: CameraState;
  readonly viewportDim: Dimensions;
  readonly dpr: number;
  /**
   * Adaptive composite rendering (the user preference): when true the
   * interactive composite bakes at `ceil(dpr)` texels per document pixel so
   * vector/text edges stay crisp at 100% on hi-dpi displays; when false (or
   * omitted — tests, export, idle paths) it bakes at exactly 1. Either way the
   * value is a per-frame CONSTANT independent of camera zoom.
   */
  readonly adaptiveDensity?: boolean;
  readonly geometry: GeometryService;
  readonly channelMask?: SceneChannelMask;
  /**
   * Session-side probe for the LIVE-EDIT hint: returns whether the named
   * vector layer's fast-track draft is currently streaming source-defining
   * patches (tool gesture in flight). Injected by the stage — this is
   * editor session state the assembler (and engine) must not reach into, the
   * same seam as buildContent's override getters. Omitted ⇒ no layer is ever
   * stamped live (tests, export, idle frames).
   */
  readonly needIncreComp?: (layerId: string) => boolean;
  /**
   * Mask-coverage-tint gate probe (present-time interaction state → engine
   * seam, same shape as `needIncreComp`): returns whether the named mask's
   * overlay is currently active — a drawer-pinned switch, a tool's transient
   * preview, or both. `maskId` is the gate identity of the mask family's
   * instance (`LayerFilterInstance.id` for painted filter masks,
   * `BitmapMask.id` for bitmap records). Injected per frame by the render
   * bridge from the volatile tint station; Omitted ⇒ the gate is OFF and no
   * node is ever stamped (tests, export, idle frames).
   */
  readonly maskTintGate?: (layerId: string, maskId: string) => boolean;
  /**
   * Optional vector preview layer (in-flight tool gesture that creates its
   * persisted layer on pointer-up). Assembled directly onto `Scene.layers` in
   * `composeView` without invalidating `SceneContentCache`.
   */
  readonly vectorPreview?: VectorPreviewPayload;
  /**
   * Optional in-flight PIXEL-STAMP raster preview (heal/clone retouch): an
   * ordinary raster node over the gesture's volatile texture, inserted as a
   * sibling at the commit-side z-order by `composeView`. Same present-time
   * discipline as `vectorPreview` — never enters `SceneContentCache`, never
   * part of a composite signature beyond the volatile texture's own per-flush
   * asset epoch (which is exactly the "new pixels ⇒ re-composite" signal).
   */
  readonly rasterPreview?: RasterPreviewPayload;
}

// (The 8-bit canvas fold is `tellDisplayProxyGamut`, living in the dependency-free
// colour policy layer `core/color/policy.ts`; the raster translator's identity
// adjudication applies it when building the source. The TRANSFER-time upload
// tag below reads the ALREADY-FOLDED `source.gamut` off that built source, so
// both channels share the one fold — the SYNC contract between the transfer
// and render tags is documented there.)

/**
 * Whether a clipping member would be dropped during scene assembly because
 * its document-level base cannot render: the base does not resolve at all
 * (orphan — the member must not silently re-pair onto the next visible layer
 * further down), the base layer is hidden, or the base sits inside a hidden
 * group. Pairing is resolved against the DOCUMENT layer list because the
 * scene list has already dropped hidden/grouped entries at this point.
 *
 * Shared by buildScene's skip chain and the gain-map sole-visible-layer probe
 * so both stay consistent: content the composite will never draw must not be
 * counted as present by any other path.
 */
function clipMemberDroppedByAssembly(
  layer: Layer,
  layers: Frame['layers'],
  hiddenGroupIds: Set<string>,
): boolean {
  if (!layer.clipMasked) return false;
  const baseId = resolveClipBaseId(layers.order, layers.byId, layer.id);
  if (!baseId) return true;
  const base = layers.byId[baseId];
  if (!base || !base.visible) return true;
  return !!base.groupId && hiddenGroupIds.has(base.groupId);
}

/**
 * Gain-map presentation eligibility — the view-pass single-source ruling. The
 * HDR gain application is only CORRECT when the presented composite IS the
 * gain-map asset's pixels: a second visible layer would composite un-gained
 * content under a gained frame (or vice versa), so any ambiguity degrades to
 * the authoritative SDR presentation. A frame qualifies when:
 *
 *   1. its source FILE carried a gain map (`metadata.raw.hasGainmap`) and the
 *      frame still points at that base asset (`frame.assetId`);
 *   2. exactly ONE visible non-group layer exists (hidden groups excluded —
 *      their children render nothing);
 *   3. that layer is the base image itself (`type 'image'`, same asset id) —
 *      fragments/adjustment proxies of other assets never qualify.
 *
 * Coverage (the layer's content actually spanning the canvas) is judged
 * separately by {@link gainLayerCoversCanvas} on the assembled LayerNode, and
 * a failing check equally degrades to SDR — silently by design: a non-eligible
 * frame is not an error, it is a normal composite that happens to have no
 * single HDR source.
 */
export function resolveGainMapEligibility(frame: Frame): { readonly assetId: string; readonly layerId: string } | null {
  if (!frame.metadata?.raw?.hasGainmap || !frame.assetId) return null;

  const hiddenGroups = new Set<string>();
  for (const id of frame.layers.order) {
    const l = frame.layers.byId[id];
    if (l && l.type === 'group' && !l.visible) hiddenGroups.add(l.id);
  }

  let sole: Layer | undefined;
  for (const id of frame.layers.order) {
    const l = frame.layers.byId[id];
    if (!l || l.hostId || l.visible === false || l.type === 'group') continue;
    if (l.groupId && hiddenGroups.has(l.groupId)) continue;
    // A clip member whose base will not render is dropped by buildScene — it
    // must not be counted as the frame's one visible layer here either, or
    // the gain-map fast path would present it unclipped on an empty scene.
    if (clipMemberDroppedByAssembly(l, frame.layers, hiddenGroups)) continue;
    if (sole) return null; // a second visible layer → no single source
    sole = l;
  }
  if (!sole || sole.type !== 'image' || sole.assetId !== frame.assetId) return null;
  return { assetId: sole.assetId, layerId: sole.id };
}

/**
 * Whether the eligible layer's CONTENT rect actually spans the canvas: the
 * four content corners (`resolveLayerGeometry` sizes — crop-aware) mapped
 * through the layer's document-space transform must bound the canvas rect.
 * The LayerNode transform is the LOCAL matrix (`getLayerLocalMatrix` =
 * translate(canvas/2) ∘ world) — TOP-LEFT-origin document space, so the canvas
 * is [0, canvasW] × [0, canvasH] (the center-origin convention belongs to the
 * WORLD matrix used by culling, a different space). Axis-aligned corner bounds
 * are exact for unrotated/quarter-turn placements; an arbitrary rotation yields
 * the conservative corner hull, which for the base-photo placements this
 * ruling targets (identity, flip, move) is the exact answer.
 */
export function gainLayerCoversCanvas(node: LayerNode, canvasW: number, canvasH: number): boolean {
  const geo = resolveLayerGeometry(node, node.width ?? 0, node.height ?? 0, node.dprScale ?? 1);
  const w = geo.contentWidth;
  const h = geo.contentHeight;
  if (!(w > 0) || !(h > 0) || !(canvasW > 0) || !(canvasH > 0)) return false;
  const t = node.transform;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const cx of [0, w]) {
    for (const cy of [0, h]) {
      const x = t.a * cx + t.c * cy + t.tx;
      const y = t.b * cx + t.d * cy + t.ty;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  return minX <= 0 && maxX >= canvasW && minY <= 0 && maxY >= canvasH;
}

export interface SceneAssemblerOptions extends SceneContentOptions, SceneViewOptions {}


/**
 * Assemble one layer node's mask-coverage-tint descriptors for the current
 * frame gate. Pure stamping over the node's declarative mask channels:
 *
 *   • FilterMask family — every masked-filter stage that carries a painted
 *     mask (`maskedFilters[i].mask`): pink wash, forward weight (the upload
 *     path folds the stroke alpha into the resident texture's red channel, so
 *     weight = texel.r), no hard binarization. `textureKey` is the stage's
 *     resident mask key verbatim — the committed content asset id, or the
 *     `fltmask-live:` scratch key while a stroke overrides the mask — exactly
 *     the key `MaskedFilterPass` resolves through the asset registry, so the
 *     overlay tracks in-stroke updates with zero extra uploads.
 *   • BitmapMask family — every combined-mask record that resolved a texture
 *     AND carries the tint-quad `bounds` hint: blue wash for the erase family
 *     (`inverted: false`), green for the restore family (`inverted: true`),
 *     weight inverted (`1 − texel.r` — the textures boot all-white and the
 *     brush paints toward 0) and thresholded when the record is hard.
 *     `textureKey` is the record id itself (records upload under their own
 *     id). A record without a bounds hint contributes nothing — the overlay
 *     never guesses a rectangle.
 *
 * Bounds PLACEMENT CONTRACT: every live override entry carries its full
 * placement rect, and the CONTENT BUILD stamps it onto the enumerated record
 * — the domain record's bounds winning when the record already exists — so a
 * brand-new record's first stroke is described through the record loop like
 * every other record, and this fold reads committed-shaped records only,
 * with no volatile access at all (composeView stays a pure function of
 * content + gate).
 *
 * Returns undefined when the gate selects nothing on this layer, so the
 * caller can leave `tintOverlays` absent (zero signature exposure, zero
 * per-frame allocations for un-gated layers).
 */
function assembleMaskTintOverlays(
  node: LayerNode,
  gate: (layerId: string, maskId: string) => boolean,
): readonly MaskCoverageTintDesc[] | undefined {
  const descs: MaskCoverageTintDesc[] = [];

  for (const stage of node.maskedFilters ?? []) {
    const mask = stage.mask;
    if (!mask) continue;
    if (!gate(node.id, stage.instanceId)) continue;
    descs.push({
      maskId: stage.instanceId,
      textureKey: mask.assetId,
      boundsLocal: mask.bounds,
      color: MASK_TINT_COLOR_FILTER,
      opacity: MASK_TINT_OPACITY,
    });
  }

  for (const record of node.bmask?.records ?? []) {
    if (!record.bounds) continue;
    if (!gate(node.id, record.maskId)) continue;
    descs.push({
      maskId: record.maskId,
      textureKey: record.maskId,
      boundsLocal: record.bounds,
      invertWeight: true,
      hard: record.hard === true,
      color: record.inverted ? MASK_TINT_COLOR_BITMAP_RESTORE : MASK_TINT_COLOR_BITMAP_ERASE,
      opacity: MASK_TINT_OPACITY,
    });
  }

  return descs.length > 0 ? descs : undefined;
}

export class SceneAssembler {
  /**
   * Build an immutable `Scene` plus the ordered list of asset uploads it needs,
   * WITHOUT performing any GPU side-effects. Pure w.r.t. the engine:
   * safe to unit-test with no engine mock. `options.engine` is ignored here;
   * the caller flushes `uploads` via {@link SceneAssembler.syncAssets}.
   *
   * NOTE: a `Scene` only carries `assetId`s, not the decoded bitmaps, so the upload plan
   * must be captured here where the bitmaps are resolved — hence `buildScene`
   * returns `{ scene, uploads }` and `syncAssets` consumes `uploads`.
   */
  /**
   * Build the CAMERA-INDEPENDENT content half: the
   * composited-document descriptor ({@link SceneContent}) + ordered upload plan.
   * Consumes ONLY {@link SceneContentOptions} (no camera/viewport/dpr), so its
   * output is safe to MEMOIZE across pan/zoom frames — avoiding
   * re-running this O(layers) loop every camera frame even though nothing here
   * changes on a cam-only frame.
   *
   * SOUNDNESS: every field produced here is an input to
   * `computeCompositeSignature`; nothing camera/present-related leaks in. So a
   * reused content object implies an unchanged composite signature — reference
   * identity is a safe reuse key that can only ever be falsely-DIRTY (a wasted
   * rebuild), never falsely-CLEAN. Pure w.r.t. the
   * engine: `options.engine` is ignored; the caller flushes `uploads`.
   *
   * HIDDEN-I/O CONTRACT (the one deliberate impurity): the source-resolution
   * stage probes the read seams (`getBitmapSource` / `getHighDepthSource`),
   * and a cache MISS kicks a one-shot async decode + notifies subscribers —
   * side effects inside a reduction that is memoized by reference. This is
   * sound because of three cooperating facts:
   *   1. Each cache dedups in-flight fetches (`pending` map) and lands the
   *      result once — a repeated probe is a cheap map hit, never a repeat
   *      decode.
   *   2. The cache `notify()` reaches the stage's dirty flag
   *      (`needsRenderRef` → `SceneContentCache` `dirty` input), forcing a
   *      rebuild on the next tick even though `f.layers` did not change —
   *      the never-false-clean proof in SceneContentCache covers exactly
   *      this class of content change.
   *   3. A miss resolves to `undefined` THIS frame (layer renders as the
   *      8-bit fallback / unmasked) and upgrades on the rebuild — the
   *      degrade-then-upgrade path is part of the seam contracts, not a
   *      memoization hazard.
   *
   * The per-layer loop body is organized into five NAMED STAGES (a readability
   * scaffolding over ONE single reduction — the reduction shape, statement
   * order and side-effect interleaving are the memoize invariant and must not
   * be restructured):
   *   1. GEOMETRY & CULL      — snapshot, live-pose override, canvas cull,
   *                             local matrix, content dims, crop.
   *   2. SOURCE RESOLUTION    — vector translation, kind synthesize + identity
   *                             registration, bitmap / high-depth probes
   *                             (the hidden-I/O point), drift guard.
   *   3. UPLOAD PLAN          — raw/bitmap source uploads + bmask record
   *                             uploads (order is observable by the engine's
   *                             flush loop; keep stable).
   *   4. MASK & GRADE DESCRIPTORS — bmask/vmask descriptors + adjustment
   *                             stage list (declarative, GPU-consumed).
   *   5. NODE ASSEMBLY        — the LayerNode literal consuming every prior
   *                             stage's outputs + LUT plan dedup.
   */
  static buildContent(options: SceneContentOptions): { content: SceneContent; uploads: AssetUpload[]; lutUploads: LutUpload[] } {
    const {
      frame: f,
      geometry,
      assets,
      getBitmapMaskOverride,
      getFilterMaskOverride,
      getBitmapSource,
      getHighDepthSource,
      getLayerPoseOverride,
      hdr = false,
    } = options;

    const uploads: AssetUpload[] = [];
    // Curves/levels 1D-LUT upload plan (dedup by lutId across layers).
    const lutUploads: LutUpload[] = [];
    const lutSeen = new Set<string>();

    // The DOCUMENT composite size is the canvas NATIVE pixel
    // count (canvas.w × canvas.h, NO dpr) — camera- AND display-INDEPENDENT, so
    // the composited texture can be cached and only the view pass replays on
    // pan/zoom. DPR is a DISPLAY concern owned by the view pass (via M_camera's
    // renderScale, which maps canvas-logical → device-physical). Compositing at
    // native resolution + view-upscaling by dpr matches Photoshop's "100% on
    // retina = 1 image px → dpr device px".
    const docW = Math.max(1, Math.floor(f.canvas.w));
    const docH = Math.max(1, Math.floor(f.canvas.h));

    // Collect hidden groups so their children are culled
    const hiddenGroupIds = new Set<string>();
    for (const id of f.layers.order) {
      const l = f.layers.byId[id];
      if (l && l.type === 'group' && !l.visible) {
        hiddenGroupIds.add(l.id);
      }
    }

    const sceneLayers: LayerNode[] = [];

    // CPU coarse-culling now culls against the CANVAS
    // (document) bounds, NOT the viewport. Compositing happens in document space
    // and is clipped to the canvas (off-canvas content does not participate in compositing and is not displayed — the confirmed
    // Photoshop behavior), so a layer whose world AABB lies fully outside the
    // canvas contributes nothing and can be skipped. Culling against the canvas
    // (camera-independent) — rather than the viewport (camera-dependent) — is
    // also required for compose-caching: the composite set must not change when
    // only the camera pans/zooms. Guarded: fall back to no culling if the
    // geometry service lacks the APIs (slim test mocks).
    const canCull =
      typeof geometry.space?.getLayerBoundingBox === 'function' &&
      typeof geometry.space?.getRectIntersection === 'function';
    // Canvas rect in world space (centered at canvas center — the convention of
    // getLayerWorldMatrix). Pad by 2px so edge-straddling layers are never wrongly culled.
    const CULL_PADDING = 2;
    const canvasWorldRect = canCull
      ? {
          x: -f.canvas.w / 2 - CULL_PADDING,
          y: -f.canvas.h / 2 - CULL_PADDING,
          w: f.canvas.w + CULL_PADDING * 2,
          h: f.canvas.h + CULL_PADDING * 2,
        }
      : null;

    // Traverse layers bottom-to-top
    for (const layerId of f.layers.order) {
      // ═══ STAGE 1 · GEOMETRY & CULL ═══
      // In:  layer record, getLayerPoseOverride, geometry, canvas rect.
      // Out: latestLayer, transform, layerWidth/Height, crop — or `continue`.
      const layer = f.layers.byId[layerId];
      if (!layer || !layer.visible) continue;

      // Group layers have no pixel data — skip rendering
      if (layer.type === 'group') continue;

      // If parent group is hidden, skip
      const groupId = layer.groupId;
      if (groupId && hiddenGroupIds.has(groupId)) continue;

      // A clip member whose document-level base is gone, hidden, or inside a
      // hidden group is dropped too. The member must never reach scene.layers
      // without its base: the renderer resolves the clip base by scanning the
      // assembled list, so a member alone here would re-pair onto the next
      // visible layer BELOW the missing base and paint on the wrong backdrop.
      // Resolution uses the document layer list (f.layers) — the scene list
      // has already lost the hidden entries this check needs.
      if (clipMemberDroppedByAssembly(layer, f.layers, hiddenGroupIds)) continue;

      // Construct layer snapshot (rotation is read straight from committed state;
      // the ±90° canvas-rotation transition is a DOM-transform compensation, not a
      // per-frame scene rebuild — see stage/viewport swapRotate).
      const latestLayer: Layer = {
        ...layer,
      };

      // Live-pose override (gesture scale), resolved fresh per assembly and
      // never cached — the LIVE-EDIT stamp discipline documented on
      // `getLayerPoseOverride`.
      const poseOverride = getLayerPoseOverride?.(layerId);

      // Cull layers whose world AABB is fully outside the
      // CANVAS. Skips packing the LayerNode and any upload check for layers that
      // lie entirely in the (now non-composited) off-canvas scratch area.
      // The cull box must honor the live-pose override, or a fragment being
      // scaled UP toward a canvas edge could be wrongly culled mid-gesture.
      if (canCull && canvasWorldRect) {
        const layerBBox = poseOverride
          ? geometry.space.getLayerBoundingBox(latestLayer, geometry.transform.getLayerWorldMatrix(latestLayer, poseOverride))
          : geometry.space.getLayerBoundingBox(latestLayer);
        if (!geometry.space.getRectIntersection(layerBBox, canvasWorldRect)) continue;
      }

      // Layer transform is now CAMERA-INDEPENDENT — local quad
      // → canvas/document space only. The camera lives in `scene.view.transform`
      // and is applied by the view pass, NOT baked here (keeping camera changes from
      // forcing a full re-composite every frame).
      const M_layer = geometry.transform.getLayerLocalMatrix(latestLayer, f, poseOverride);

      const transform: Mat3 = {
        a: M_layer.a,
        b: M_layer.b,
        c: M_layer.c,
        d: M_layer.d,
        tx: M_layer.tx,
        ty: M_layer.ty,
      };

      const layerWidth = latestLayer.bounding.w;
      const layerHeight = latestLayer.bounding.h;

      // ═══ STAGE 2 · SOURCE RESOLUTION ═══
      // ONE call: translateLayer (translators/index — the SceneTranslator)
      // resolves the layer's LayerSource across the three arms
      // (vector → solid → raster) and runs the raster arm's probes through the
      // injected seams (the HIDDEN-I/O point — see the buildContent JSDoc
      // contract). Declarative arms (vector/solid) short-circuit the probes:
      // there is no asset behind the declaration, and a legacy persisted id
      // resolving to nothing is the normal path, never a decode attempt.
      // Out: translated.source (the push site reads it verbatim) +
      //      translated.raster (raster-arm probe results → the upload plan).
      // NOTE (solid × crop): the crop STAYS on solid layers — it carries the
      // quad's localOffset, which for a logical color fragment is the
      // source-continued coordinate offset (D6 contract) that places the fill
      // at the cut position. The shared 1×1 white texture's UV stays pinned to
      // [0,0,1,1] in `resolveLayerGeometry` (a 1-px texture has no croppable
      // content; normalizing the crop against it once put the UVs far beyond 1
      // and the layer shader's bitmap-extent gate zeroed the whole layer —
      // 2026-11-12 finding).
      const translated = translateLayer(latestLayer, {
        workingSpace: WORKING_GAMUT,
        dims: { width: layerWidth, height: layerHeight },
        getBitmapSource,
        getHighDepthSource,
        getAssetRecord: assets ? (assetId) => assets.getPooled(assetId) : undefined,
        rawStyleOn: f.rawStyle !== false,
      });
      const rasterArm = translated.raster;

      let crop: { x: number; y: number; w: number; h: number } | undefined;
      if (latestLayer.visibleShape) {
        crop = {
          x: latestLayer.visibleShape.rect.x,
          y: latestLayer.visibleShape.rect.y,
          w: latestLayer.visibleShape.rect.w,
          h: latestLayer.visibleShape.rect.h,
        };
      }

      // Dev-only drift guard, HIGH-DEPTH
      // ONLY: the naked buffer is EXIF-uprighted at decode, so its dims must equal
      // this layer's bounding (at DPR 1). A mismatch means a decoder skipped
      // `rotateNakedRgba` and we're about to upload a mis-oriented / mis-strided
      // texture. Guarded to DPR 1 to avoid false alarms on HiDPI rasters. A
      // FRAGMENT layer
      // (copy/cut logical path) shares the source assetId and samples a
      // SUB-RECT of the full texture via its narrowed `visibleShape` — its
      // bounding is smaller than the texture by design, so the guard only
      // applies to layers that claim the whole asset.
      const highDepth = rasterArm?.highDepth;
      if (
        highDepth && process.env.NODE_ENV !== 'production' && (rasterArm?.dprScale ?? 1) === 1 &&
        !latestLayer.visibleShape
      ) {
        console.assert(
          highDepth.width === layerWidth && highDepth.height === layerHeight,
          `SceneAssembler: high-depth texture ${highDepth.width}×${highDepth.height} ≠ ` +
          `layer bounding ${layerWidth}×${layerHeight} for asset ${(translated.source as { assetId: string }).assetId} — ` +
          `naked buffer not EXIF-uprighted`,
        );
      }

      // ═══ STAGE 3 · UPLOAD PLAN ═══
      // In:  stage-2 resolutions (rasterArm probes — highDepth / bitmap),
      //      the tellDisplayProxyGamut fold via the raster source, getBitmapMaskOverride + bmask records.
      // Out: uploads.push entries — the raw/bitmap source upload FIRST, then
      //      live-override mask uploads, then baked-record uploads. Push order
      //      is consumed by `syncAssets` verbatim; keep it stable.
      //
      // Single raw-upload branch: high-precision image sources converge through
      // `toRawUpload` onto `{kind:'raw'}`. An 8-bit source yields none and falls
      // through to the zero-copy bitmap path. The declarative arms (vector /
      // solid) upload NOTHING — `rasterArm` is undefined there (vector renders
      // GPU-analytically into a transient; solid's colour rides the layer
      // uniform with the shared 1×1 white formality).
      if (rasterArm) {
        // The source is the raster arm's by construction here; narrow once and
        // read the upload keys/tags off it (they are NOT duplicated on the
        // probes — see RasterPayload).
        const rasterSource = translated.source as Extract<LayerSource, { kind: 'raster' }>;
        const rawUpload = toRawUpload(rasterArm.highDepth);
        if (rawUpload) {
          uploads.push({ assetId: rasterSource.assetId, source: rawUpload });
        } else if (rasterArm.bitmap && typeof rasterArm.bitmap.close === 'function') {
        uploads.push({
          assetId: rasterSource.assetId,
          // Tag the 8-bit color raster with the asset's OWN
          // colorIdentity.gamut (StoredAsset is the sole owner of per-asset color
          // truth) so the upload copy
          // is an identity when the source is already in the working gamut.
          // SYNC ⚠️: this is the TRANSFER-time tag (steers copyExternalImageToTexture
          // into an identity copy). It MUST stay equal to the RENDER-time tag inside
          // the built source — both come from the
          // `tellDisplayProxyGamut` fold (core/color/policy.ts documents the twin-channel
          // contract; diverging them double-converts or fails to align).
          // SYNC ⚠️: the TRANSFER-time tag = the RENDER-time source.gamut on this
          // 8-bit path — both are the tellDisplayProxyGamut fold (core/color/policy.ts).
          source: { kind: 'bitmap', data: rasterArm.bitmap, gamut: rasterSource.gamut },
        });
        }
      }

      // Resolve optional mask — SPLIT model. A layer can
      // carry BOTH an eraser bitmap mask (bitmapMasks / live override) AND a
      // vector "hole" mask (vectorMasks / implicit non-rect visibleShape). They
      // are NO LONGER combined on the CPU: the bmask records are enumerated
      // into a declarative descriptor (the GPU bmask combine pass bakes ALL of
      // them into ONE texture), the vmask becomes a DECLARATIVE descriptor
      // solved on the GPU (analytic per-fragment SDF, or a compute fill-pass
      // for polygons). The layer shader multiplies both combined results:
      // `color.a *= bmask.a * vmask.a`.
      let bmaskDesc: BitmapMaskDesc | undefined;
      let vmaskDesc: VectorMaskDesc | undefined;

      // ── (1) bmask records: each live override REPLACES its own record's baked copy ──
      // ALL enabled records with a RESOLVED texture are enumerated (no cap —
      // the retired stack-slot limit is gone). Live-override entries come
      // FIRST (map insertion order), then the baked enabled records newest
      // first; the FIRST entry — the live scratch mid-stroke, else the newest
      // enabled record — anchors the combined texture's dims exactly as the
      // pre-combine pipeline's primary mask did. An override keyed to a record
      // that does not exist in `layer.bitmapMasks` yet (a brand-new record
      // mid-stroke, baked as an add at stroke end) still contributes. If NO
      // record resolves at all, the layer renders unmasked.
      const bmaskRecords: BitmapMaskRecord[] = [];
      const overrideMap = getBitmapMaskOverride ? getBitmapMaskOverride(layer.id) : undefined;
      // Live scratch first. `entry.source` is EITHER a live-preview
      // `OffscreenCanvas` (an in-progress eraser/restore drag, which never has
      // `.close`) OR an already-baked `ImageBitmap` — both upload through the
      // same path, no discriminator needed. Each entry uploads with its own
      // `version` stamp so the engine's upload dedup re-transfers the mutated
      // canvas and bumps the asset epoch — which invalidates the GPU bmask
      // combine cache for this layer (the per-frame re-combine of a live stroke).
      const overriddenMaskIds = new Set<string>();
      if (overrideMap) {
        for (const [maskId, entry] of Object.entries(overrideMap)) {
          if (!entry || !entry.source) continue;
          overriddenMaskIds.add(maskId);
          const domainBounds = layer.bitmapMasks?.find((m) => m.id === maskId)?.bounds;
          bmaskRecords.push({
            maskId,
            // The override entry carries the record's FAMILY (erase vs restore)
            // so the combine pass samples the live scratch with the same
            // semantics the baked record gets — preview == landing.
            inverted: entry.inverted === true,
            ...(entry.hard === true ? { hard: true } : {}),
            // Tint-quad geometry hint: the DOMAIN record's placement wins when
            // the record already exists; a brand-new record (first stroke, not
            // yet in bitmapMasks) inherits the ENTRY's own placement rect —
            // the same maskOrigin/maskW/maskH the stroke-end bake persists as
            // the record's BitmapMask.bounds, so the tint hands over to the
            // committed record at identical coordinates. Absent on both sides
            // ⇒ the record stays bounds-less and contributes no tint desc
            // (never guess a rectangle).
            ...(domainBounds
              ? { bounds: { x: domainBounds.x, y: domainBounds.y, w: domainBounds.w, h: domainBounds.h } }
              : entry.bounds
                ? { bounds: { x: entry.bounds.x, y: entry.bounds.y, w: entry.bounds.w, h: entry.bounds.h } }
                : {}),
          });
          uploads.push({
            assetId: maskId,
            source: { kind: 'bitmap', data: entry.source, channel: 'r' },
            ...(entry.version !== undefined ? { version: entry.version } : {}),
          });
        }
      }
      const enabled = layer.bitmapMasks?.filter((m) => m.enabled !== false) ?? [];
      // No live stroke: the NEWEST enabled record anchors the descriptor —
      // the pre-combine primary, selection standard unified with factory.
      // If ITS texture is unresolved the layer renders unmasked entirely (the
      // pre-combine "primary unloaded → unmasked" behaviour — no silent
      // fallback to an older record), so the enumeration below is skipped.
      let anchorUnloaded = false;
      if (overriddenMaskIds.size === 0 && bmaskRecords.length === 0 && enabled.length > 0) {
        const activeMask = enabled[enabled.length - 1];
        // Internal cache key: the mask asset's content-addressed id (the key
        // the bake wrote the decoded mask under). Records carry no display URL.
        const maskImg = getBitmapSource ? getBitmapSource(activeMask.assetId) : null;
        if (maskImg && typeof (maskImg as ImageBitmap).close === 'function') {
          bmaskRecords.push({
            maskId: activeMask.id,
            inverted: !!activeMask.inverted,
            ...(activeMask.hard === true ? { hard: true } : {}),
            // Tint-quad geometry hint (the record's own layer-local placement).
            ...(activeMask.bounds
              ? { bounds: { x: activeMask.bounds.x, y: activeMask.bounds.y, w: activeMask.bounds.w, h: activeMask.bounds.h } }
              : {}),
          });
          uploads.push({
            assetId: activeMask.id,
            source: { kind: 'bitmap', data: maskImg as ImageBitmap, channel: 'r' },
          });
        } else {
          anchorUnloaded = true;
        }
      }
      // Remaining enabled records, newest first. A record whose id is live-
      // overridden is skipped: its baked copy is stale mid-stroke; the live
      // scratch above already carries the current content. The no-override
      // anchor (already pushed above) is skipped too. Unresolved records are
      // skipped (multiply identity), matching the primary mask's
      // "unloaded → unmasked" behaviour.
      const anchorMaskId = overriddenMaskIds.size === 0 && bmaskRecords.length > 0
        ? bmaskRecords[0].maskId
        : null;
      for (let i = enabled.length - 1; i >= 0 && !anchorUnloaded; i--) {
        const rec = enabled[i];
        if (overriddenMaskIds.has(rec.id) || rec.id === anchorMaskId) continue;
        const recImg = getBitmapSource ? getBitmapSource(rec.assetId) : null;
        if (!recImg || typeof (recImg as ImageBitmap).close !== 'function') continue;
        bmaskRecords.push({
          maskId: rec.id,
          inverted: !!rec.inverted,
          ...(rec.hard === true ? { hard: true } : {}),
          // Tint-quad geometry hint (the record's own layer-local placement).
          ...(rec.bounds
            ? { bounds: { x: rec.bounds.x, y: rec.bounds.y, w: rec.bounds.w, h: rec.bounds.h } }
            : {}),
        });
        uploads.push({
          assetId: rec.id,
          source: { kind: 'bitmap', data: recImg as ImageBitmap, channel: 'r' },
        });
      }
      // ═══ STAGE 4 · MASK & GRADE DESCRIPTORS ═══
      // In:  bmaskRecords (from stage 3's enumeration), vectorMasks +
      //      visibleShape, adjustment chain.
      // Out: bmaskDesc, vmaskDesc, adjustStages — declarative GPU-consumed
      //      descriptors, no CPU rasterization, no uploads here.
      if (bmaskRecords.length > 0) {
        // Every record's pixels are uploaded AS-IS (no CPU combine — the GPU
        // combine pass applies each record's hard/family semantics), as
        // single-channel `r8unorm` textures: `channel: 'r'` has the engine
        // remap each record's alpha coverage into the red channel at upload
        // time (4× VRAM saving per record; the sampling side reads `.r`).
        bmaskDesc = { records: bmaskRecords };
      }

      // ── (2) vmask: vectorMasks + implicit non-rect visibleShape → declarative ──
      // (implicit shape mask preserves the fragment non-rect clip, see
      // translateLocalShapeToOrigin.)
      //
      // COORDINATE CONTRACT: masks are STORED in the layer-local frame — the same
      // frame `visibleShape.rect` lives in, where a fragment's content sits at the
      // rect origin (vx, vy) inside its bounding box. The GPU mask space, however,
      // is CROP-LOCAL: `resolveLayerGeometry` sets `localOffset = crop.xy`, so the
      // shader's layer-local pixel origin is the content window's top-left. Every
      // mask must therefore be re-based by (-vx, -vy) before entering the
      // descriptor — the implicit shape mask below always was; explicit masks
      // (cut holes, drill, to-mask) were not, which shifted the hole of a second
      // cut performed on an off-origin fragment by exactly (+vx, +vy).
      const shape = latestLayer.visibleShape;
      const explicitMasks = (latestLayer.vectorMasks?.filter((m) => m.enabled !== false) ?? [])
        .map((m) => ((shape?.rect.x ?? 0) !== 0 || (shape?.rect.y ?? 0) !== 0)
          ? { ...m, shape: translateLocalShapeToOrigin(m.shape, -(shape!.rect.x), -(shape!.rect.y)) }
          : m);
      // A non-rect visibleShape is an implicit clip mask; a rect visibleShape that
      // carries a feather (feathered fragment) also needs one so its soft edge
      // renders. A plain rect fragment (featherPx 0/absent) keeps the crop-only path.
      // PHYSICAL layers take the crop-only path unconditionally: their exact
      // contour lives in the baked alpha (`layer.nature` is the declaration
      // the geometry/shape route keys on — a recorded visibleShape feather
      // must not re-soften baked pixels), and a redundant clip can only
      // double-apply edge treatment.
      const isPhysicalLayer = latestLayer.nature !== 'logical';
      const implicitFeatherPx = isPhysicalLayer
        ? 0
        : (shape as { featherPx?: number } | undefined)?.featherPx ?? 0;
      const hasImplicitShapeMask = shape !== undefined && !isPhysicalLayer
        && (shape.type !== 'rect' || implicitFeatherPx > 0);
      let combinedMasks: VectorMask[] = explicitMasks;
      if (hasImplicitShapeMask) {
        const vx = shape!.rect.x;
        const vy = shape!.rect.y;
        const normalizedShape = translateLocalShapeToOrigin(shape!, -vx, -vy);
        const implicitMask: VectorMask = {
          id: `implicit-visible-shape-${layer.id}`,
          shape: normalizedShape,
          inverted: false,
          feather: implicitFeatherPx,
          enabled: true,
        };
        combinedMasks = [implicitMask, ...explicitMasks];
      }
      if (combinedMasks.length > 0 && layerWidth > 0 && layerHeight > 0) {
        // No CPU rasterization, no upload — the GPU resolves it (analytic SDF or
        // compute fill-pass baked in prepareVmaskSources.ts).
        vmaskDesc = buildVectorMaskDesc(combinedMasks, layerWidth, layerHeight);
      }

      // ── (3) Grade chain: translate the layer's adjustment masks into the
      // declarative stage list. Each stage's coverage rings live in the
      // layer-local frame where visibleShape.rect lives; the GPU mask space is
      // crop-local, so the rings re-base exactly like the vmasks above. Unlike
      // a vmask this NEVER clips alpha — the grading shaders blend each stage's
      // grade by its own coverage.
      // `adjustStages` / `adjustLutAtlasId` spread into the node; the
      // neighbourhood arms are routed separately (`blurStages` merge in front
      // of the business masked stages, `edgeFeathers` onto its own lane);
      // `luts` is NOT a LayerNode field — it is the per-layer LUT ATLAS upload
      // plan, collected separately below and flushed via syncAssets.
      const { luts: lutPlan, blurStages: adjBlurStages, edgeFeathers: adjEdgeFeathers, ...adjustmentResult } = translateLayerAdjustments(latestLayer);
      const adjVx = shape?.rect.x ?? 0;
      const adjVy = shape?.rect.y ?? 0;
      // Rings re-base shared by BOTH coverage lanes: the grade stages' and the
      // blur stages' rings live in the layer-local frame where visibleShape
      // rect lives, and the GPU mask space is crop-local, so an off-origin
      // fragment shifts both identically (identity at vx=vy=0 — the array is
      // passed through by reference, as before).
      const rebaseCoverageRings = <T extends { readonly coverage?: MaskedFilterStageCoverage }>(
        stages: T[] | undefined,
      ): T[] | undefined =>
        (adjVx !== 0 || adjVy !== 0) && stages
          ? stages.map((st) =>
            st.coverage
              ? {
                ...st,
                coverage: {
                  ...st.coverage,
                  rings: st.coverage.rings.map((ring) => ring.map((p) => [p[0] - adjVx, p[1] - adjVy] as const)),
                },
              }
              : st,
          )
          : stages;
      const adjustStages = rebaseCoverageRings(adjustmentResult.adjustStages);
      const adjBlurStagesRebased = rebaseCoverageRings(adjBlurStages);

      // ── (3b) Effect chain: translate the layer's render-effect instances
      // (A8) into the declarative stage list. Colours resolve to working-LINEAR
      // here, once, like every other colour-bearing translator. The result
      // spreads into the node below — the same single fill point the composite
      // cache's dirty-detection depends on: the signature serialises
      // `effects`, so a stroke width drag re-composites while pan/zoom stays
      // cached. Identity state → undefined (no signature contribution).
      const effectResult = translateLayerEffects(latestLayer, WORKING_GAMUT);

      // ── (3c) Non-destructive pixel filters: translate `Layer.filters` + live
      // `fmask` overrides into declarative masked filter stages and queue their
      // single-channel (`r8unorm`) coverage mask uploads. Layers with no active
      // masked filters trigger zero uploads and leave `LayerNode.maskedFilters`
      // absent (zero composite-signature contribution).
      const filterMaskOverrides = getFilterMaskOverride
        ? getFilterMaskOverride(layer.id)
        : undefined;
      // Adjustment blur stages ride the SAME masked-filter channel, assembled
      // AHEAD of the business `Layer.filters` stages (the evaluation order is
      // grade bake → edge feather → adjustment blur → business filters). The
      // adjustment stages carry no painted mask, so the upload loop below
      // skips them at zero cost; a coverage-bearing one confines through its
      // baked scene shape (rings re-based above, same as the grade lane).
      const maskedFilters = [
        ...(adjBlurStagesRebased ?? []),
        ...translateLayerFilters(latestLayer, filterMaskOverrides),
      ];
      if (maskedFilters.length > 0) {
        const committedById = new Map(
          (latestLayer.filters ?? []).map((item) => [item.id, item]),
        );
        const uploadedFilterMaskIds = new Set<string>();
        for (const stage of maskedFilters) {
          const mask = stage.mask;
          if (!mask || uploadedFilterMaskIds.has(mask.assetId)) continue;
          if (isFilterMaskLiveKey(mask.assetId)) {
            const entry = filterMaskOverrides?.[stage.instanceId];
            if (!entry || !entry.source) continue;
            uploadedFilterMaskIds.add(mask.assetId);
            uploads.push({
              assetId: mask.assetId,
              source: { kind: 'bitmap', data: entry.source, channel: 'r' },
              ...(entry.version !== undefined ? { version: entry.version } : {}),
            });
            continue;
          }
          const committedMask = committedById.get(stage.instanceId)?.mask;
          if (!committedMask) continue;
          const maskImg = getBitmapSource ? getBitmapSource(committedMask.assetId) : null;
          if (maskImg && typeof (maskImg as ImageBitmap).close === 'function') {
            uploadedFilterMaskIds.add(mask.assetId);
            uploads.push({
              assetId: mask.assetId,
              source: { kind: 'bitmap', data: maskImg as ImageBitmap, channel: 'r' },
            });
          }
        }
      }

      // ═══ STAGE 5 · NODE ASSEMBLY ═══
      // In:  every prior stage's outputs (transform / source / crop / masks /
      //      grade chain / dims / blend / clip).
      // Out: one LayerNode pushed into sceneLayers + the per-layer LUT plan
      //      deduped into lutUploads.
      sceneLayers.push({
        id: layer.id,
        // Source dispatch priority: vector spine (analytic payload) → declarative
        // solid (fill payload) → resident raster (asset pool). The solid
        // declaration carries its own colour identity — working-LINEAR in the
        // working gamut by construction (`layerToSolidSource` converted the
        // ColorValue), so the renderer skips both the TRC decode and the gamut
        // alignment; no pool-record lookup ever happens for it (the 2026-11-12
        // fill-painted-dark class of bug is structurally gone: there is no
        // identity to evict or mis-tag).
        // The push site reads the translator's verdict verbatim — the ONE
        // source call happened at stage 2 (its raster probes had to precede
        // the upload plan above).
        source: translated.source,
        transform,
        width: layerWidth,
        height: layerHeight,
        dprScale: rasterArm ? rasterArm.dprScale : 1,
        opacity: typeof layer.opacity === 'number' ? layer.opacity : 1.0,
        blendMode: layer.blendMode || 'source-over',
        bmask: bmaskDesc,
        vmask: vmaskDesc,
        // The grade chain / atlas id / neighbourhood arms. Identity state →
        // undefined or absent (no signature contribution). This is the single
        // fill point the composite cache's dirty-detection depends on
        // (stale-frame guard): the signature already serialises
        // `adjustStages`/`edgeFeathers`/`maskedFilters`, so filling them here
        // is what makes a slider drag re-composite while pan/zoom stays clean.
        ...adjustmentResult,
        adjustStages,
        ...(maskedFilters.length > 0 ? { maskedFilters } : {}),
        ...(adjEdgeFeathers && adjEdgeFeathers.length > 0 ? { edgeFeathers: adjEdgeFeathers } : {}),
        ...effectResult,
        // Effect-bearing layers ALWAYS carry an explicit full-extent crop: the
        // composite's expandQuadToWindow geometry branch keys on `layer.crop`
        // being present, and an uncropped raster/vector node would otherwise
        // fall back to the crop-less quad path where the stroke ring outside
        // the content extent is unreachable. A full-extent crop is a no-op for
        // the un-effect geometry (content dims == extent), so this is purely
        // the effect prepass's entry ticket.
        //
        // A VECTOR layer carrying edge feathers needs the same completion:
        // without `layer.crop`, `resolveFeatherWindow` returns undefined and
        // EdgeFeatherPass degrades to feathering the WHOLE transient texture.
        // A vector transient's texture edges are PAD (stroke half-width plus
        // anti-alias headroom), not content edges, so whole-source feathering
        // decays the content inward from the texture boundary (the layer
        // visually shrinks anchored at its texture's top-left), and the
        // crop-less composite quad path cannot consume the feathered window
        // geometry either (stroke ring and halo stay unreachable). The
        // full-extent crop gives `resolveFeatherWindow` the basis for a
        // beyondSource window whose feather ramp lands on real texels just
        // outside the content edges. A VECTOR layer carrying adjustment BLUR
        // stages needs the same completion for the masked-filter spine: the
        // builder gates the maskless blur's beyondSource window expansion on
        // `layer.crop` presence, and without a crop the blur's read window
        // clamps at the transient TEXTURE edge (stroke pad, not content) —
        // the halo is cut at the layer's bbox exactly like an un-feathered
        // decay. Selection-confined blurs are unaffected by the completed
        // crop: their confinement lives in the baked coverage mask, so the
        // crop cannot make them spill. This deliberately EXCLUDES raster
        // layers: their routed edge-feather semantics (whole-source feather
        // over a full-bleed texture) are accepted, real-device-verified
        // behavior and must not be disturbed, and a cropped raster fragment
        // shares a larger source ASSET whose cut-away pixels must never leak
        // into a blur halo — key on the vector kind, not on either lane alone.
        crop:
          effectResult.effects ||
          (latestLayer.type === 'vector' &&
            ((adjEdgeFeathers && adjEdgeFeathers.length > 0) ||
              (adjBlurStagesRebased && adjBlurStagesRebased.length > 0)))
            ? (crop ?? { x: 0, y: 0, w: layerWidth, h: layerHeight })
            : crop,
        clipMasked: !!layer.clipMasked,
      });

      // Collect the LUT upload plan (dedup by lutId across layers happens in the
      // engine's uploadLut; we still avoid queueing duplicates here for cheapness).
      if (lutPlan) {
        for (const lut of lutPlan) {
          if (!lutSeen.has(lut.lutId)) {
            lutSeen.add(lut.lutId);
            lutUploads.push(lut);
          }
        }
      }
    }

    // Gain-map eligibility: judge the FRAME's visibility semantics (independent
    // of the cull), then confirm the assembled node still spans the canvas. A
    // culled eligible layer is by definition off-canvas → not covering → SDR.
    // The verdict is present-time only — it never changes the composite, so it
    // deliberately stays out of `computeCompositeSignature` (see SceneContent).
    let gainMap: SceneContent['gainMap'];
    const eligible = resolveGainMapEligibility(f);
    if (eligible) {
      const node = sceneLayers.find((n) => n.id === eligible.layerId);
      if (node && gainLayerCoversCanvas(node, docW, docH)) {
        gainMap = { assetId: eligible.assetId };
      }
    }

    const content: SceneContent = {
      // `frame` is the DOCUMENT (canvas) size — the composite
      // target — NOT the screen. Camera-independent, cacheable.
      frame: {
        width: docW,
        height: docH,
      },
      // Artboard clip bounds in DOCUMENT space. The document IS the canvas here,
      // so the artboard is the full frame (origin 0,0). Off-canvas scratch is not
      // composited (not displayed outside the artboard), so no separate clip rect is needed.
      artboard: {
        x: 0,
        y: 0,
        w: docW,
        h: docH,
      },
      // The WORKING gamut, which is a hard invariant rather than a document
      // property: per-asset colour truth lives on each layer's `source.gamut`
      // above, and `resolveSourceGamutId` treats the working gamut (ProPhoto RGB)
      // as the passthrough id. There is nothing document-level left for this
      // field to carry — it must NOT be re-derived from the frame.
      colorSpace: WORKING_GAMUT,
      hdr,
      gainMap,
      layers: sceneLayers,
    };

    return { content, uploads, lutUploads };
  }

  /**
   * Assemble a single vector preview layer into a `LayerNode` with
   * `useIncreComp: true`, bypassing `SceneContentCache` and Redux `frame.layers`.
   */
  static assembleVectorPreviewLayer(
    layer: Layer,
    frame: Frame,
    geometry: GeometryService,
  ): LayerNode | undefined {
    if (layer.type !== 'vector') return undefined;
    const layerWidth = layer.bounding.w;
    const layerHeight = layer.bounding.h;
    const translated = translateLayer(layer, {
      workingSpace: WORKING_GAMUT,
      dims: { width: layerWidth, height: layerHeight },
      rawStyleOn: frame.rawStyle !== false,
    });
    if (translated.source.kind !== 'vector') return undefined;

    const M_layer = geometry.transform.getLayerLocalMatrix(layer, frame);
    const transform: Mat3 = {
      a: M_layer.a,
      b: M_layer.b,
      c: M_layer.c,
      d: M_layer.d,
      tx: M_layer.tx,
      ty: M_layer.ty,
    };

    const crop = layer.visibleShape
      ? {
          x: layer.visibleShape.rect.x,
          y: layer.visibleShape.rect.y,
          w: layer.visibleShape.rect.w,
          h: layer.visibleShape.rect.h,
        }
      : undefined;

    return {
      id: layer.id,
      source: translated.source,
      transform,
      width: layerWidth,
      height: layerHeight,
      dprScale: 1,
      opacity: typeof layer.opacity === 'number' ? layer.opacity : 1.0,
      blendMode: layer.blendMode || 'source-over',
      crop,
      clipMasked: !!layer.clipMasked,
      useIncreComp: true,
    };
  }

  /**
   * Assemble the in-flight pixel-stamp retouch preview (heal/clone) into a
   * full-canvas raster `LayerNode` backed by the gesture's namespaced-id
   * resident texture (uploaded by the render bridge through
   * `syncVolatilePreview`). The node is an ordinary `{kind:'raster'}` in the
   * engine's vocabulary, so every downstream spine (blend, grade, clip,
   * masked filter) treats it like a committed layer with zero special cases.
   *
   * COLOR IDENTITY: the preview texture is `rgba8unorm-srgb`, so the hardware
   * sampler performs the sRGB transfer-curve decode and the shader-side `trc`
   * must NOT decode again — hence `'linear'`. The gamut tag rides the
   * session's encoding authority (`payload.encoding.gamut`): the stroke bytes
   * are encoded in that gamut, and the shader's gamut→working matrix is the
   * same conversion the commit path applies to the same canvas bytes (the
   * commit's canvas-tag detour composes to the identical srgb→working
   * transform). The mapping from the session's `{trc:'srgb-trc'}` canvas
   * identity to the node's `{trc:'linear'}` texture identity is documented
   * HERE and nowhere else.
   *
   * PLACEMENT GEOMETRY: the session canvas spans the whole document with its
   * texel (0,0) at canvas (0,0), so the node is a full-canvas quad with the
   * identity transform — the exact local→canvas mapping of a committed
   * full-canvas paint layer (`cx: 0, cy: 0, bounding = canvas`), i.e. where
   * the stroke pixels land when the bake commits.
   *
   * SIBLING SEMANTICS: blend/opacity inherit from the payload (normal/1 for
   * a new-layer gesture — the committed layer's own semantics; the reused
   * layer's values for an overwrite gesture — see the station's known
   * approximation note for blend ≠ normal or opacity < 1).
   */
  static assembleRasterPreviewLayer(payload: RasterPreviewPayload): LayerNode {
    return {
      // The namespaced id doubles as the node id: unique per gesture,
      // impossible to collide with a real layer id.
      id: payload.previewId,
      source: {
        kind: 'raster',
        assetId: payload.previewId,
        trc: 'linear',
        gamut: payload.encoding.gamut,
      },
      // Full-canvas quad at the document origin (see the placement note).
      transform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
      width: payload.width,
      height: payload.height,
      dprScale: 1,
      opacity: payload.opacity,
      blendMode: payload.blendMode,
      clipMasked: false,
    };
  }

  /**
   * Fold the CAMERA-DEPENDENT view onto a (possibly reused) {@link SceneContent}
   * to produce the final immutable `Scene`. CHEAP and
   * pure: one snap + one matrix multiply + object spread — the only assembly work
   * that must run on a pan/zoom frame. `channelMask` is a view (present-pass)
   * concern, not a compositing one, so it lives here — matching its exclusion
   * from `computeCompositeSignature`.
   */
  static composeView(content: SceneContent, options: SceneViewOptions): Scene {
    const {
      frame: f,
      camera: cam,
      viewportDim,
      dpr,
      geometry,
      channelMask = CHANNEL_MASK_RGB,
    } = options;

    const targetW = Math.max(1, Math.floor(viewportDim.w * dpr));
    const targetH = Math.max(1, Math.floor(viewportDim.h * dpr));
    // The fixed composite density (texels per document pixel). A zoom-free
    // constant: the composite is baked once per document resolution and every
    // camera frame replays it. See `resolveCompositeDensity` for the dpr fold.
    const density = resolveCompositeDensity(dpr, options.adaptiveDensity ?? false);

    // Pixel-snap canvas boundary to integer physical pixels
    const snap = snapCanvasRect(cam, f.canvas, dpr);

    // M_camera maps canvas-space coordinates (0..canvas.w, 0..canvas.h)
    // to physical screen pixel coordinates. This is now the SOLE
    // camera source — it lives in `scene.view.transform` and is NO LONGER baked
    // into per-layer transforms (which stay in document/canvas space).
    const M_camera = geometry.Matrix.translate(snap.physical.x, snap.physical.y).multiply(
      geometry.Matrix.scale(snap.renderScale.x, snap.renderScale.y),
    );

    // Stamp the LIVE-EDIT hint (present-time scheduling fact, same discipline
    // as the gain-map decision below: recomputed every frame, never cached,
    // never part of composite signatures). Gestures are exclusive, so the scan
    // names at most one layer — the topmost one whose writer declared; it is
    // stamped on a CLONE — the cached `content.layers` are shared across frames
    // and must never be mutated. The probe decides ALONE: source kind is not a
    // gate here, because a raster topmost layer declaring through a mask-stroke
    // gesture (eraser/restore below-cache) must stamp exactly like a vector
    // source being redefined, and every downstream consumer keeps its own
    // guards anyway — the below-cache engagement requires the TOPMOST stamped
    // node plus the below-scene signature, and the vector-source churn reader
    // only ever looks at vector nodes. Stamping a node whose fast path never
    // engages is harmless; skipping a declared node silently disables the
    // gesture's fast path.
    const needIncreComp = options.needIncreComp;
    let liveLayerId: string | undefined;
    if (needIncreComp) {
      for (let i = content.layers.length - 1; i >= 0; i--) {
        const l = content.layers[i];
        if (needIncreComp(l.id)) {
          liveLayerId = l.id;
          break;
        }
      }
    }
    let layers = liveLayerId
      ? content.layers.map((l) => (l.id === liveLayerId ? { ...l, useIncreComp: true } : l))
      : content.layers;

    if (options.vectorPreview && options.vectorPreview.frameId === f.id) {
      const previewNode = SceneAssembler.assembleVectorPreviewLayer(
        options.vectorPreview.layer,
        f,
        geometry,
      );
      if (previewNode) {
        layers = insertSiblingPreviewNode(layers, previewNode, options.vectorPreview.insertAfterLayerId);
      }
    }

    // In-flight PIXEL-STAMP raster preview (heal/clone): an ordinary raster
    // node backed by the gesture's volatile texture, inserted as a sibling at
    // the payload's anchor (the commit-side z-order — see
    // assembleRasterPreviewLayer + insertSiblingPreviewNode). Gestures are
    // exclusive, so at most one of the two preview seams is ever armed; the
    // render bridge already dropped handover-landed payloads before this fold.
    if (options.rasterPreview && options.rasterPreview.frameId === f.id) {
      layers = insertSiblingPreviewNode(
        layers,
        SceneAssembler.assembleRasterPreviewLayer(options.rasterPreview),
        options.rasterPreview.anchorLayerId,
      );
    }

    // Stamp the mask-coverage-tint overlays (present-time dispatch hint, same
    // discipline as the live-edit stamp above: computed every frame, applied
    // to CLONES only, never part of any composite signature — the overlay
    // draws at PRESENT time over the swapchain (RenderGraph.present), so a
    // gate flip re-presents without re-compositing and nothing caches the
    // wash). Hidden layers never reach here (buildContent culls
    // them and their hidden groups), and locked layers DO tint (the overlay
    // helps read a locked layer's mask boundary). When the gate selects
    // nothing anywhere, the layers array keeps its reference and every node
    // stays unstamped — the exact zero-cost gate-off shape.
    const maskTintGate = options.maskTintGate;
    if (maskTintGate) {
      let anyTint = false;
      const tinted = layers.map((l) => {
        const overlays = assembleMaskTintOverlays(l, maskTintGate);
        if (!overlays) return l;
        anyTint = true;
        return { ...l, tintOverlays: overlays };
      });
      if (anyTint) layers = tinted;
    }

    return {
      frame: content.frame,
      artboard: content.artboard,
      display: {
        channelMask,
        colorSpace: content.colorSpace,
        hdr: content.hdr,
        gainMapAssetId: content.gainMap?.assetId,
      },
      // The SOLE camera source. `M_camera` maps document/canvas
      // space → swapchain physical pixels; the view pass folds it into the
      // unit-quad→NDC matrix (see ViewPass.composeViewMatrix). `target` is the
      // swapchain physical size (viewport × dpr).
      view: {
        transform: {
          a: M_camera.a,
          b: M_camera.b,
          c: M_camera.c,
          d: M_camera.d,
          tx: M_camera.tx,
          ty: M_camera.ty,
        },
        target: { width: targetW, height: targetH },
        density,
      },
      layers,
    };
  }

  /**
   * Build an immutable `Scene` plus the ordered list of asset uploads it needs,
   * WITHOUT performing any GPU side-effects. Pure w.r.t. the engine:
   * safe to unit-test with no engine mock. `options.engine` is ignored here;
   * the caller flushes `uploads` via {@link SceneAssembler.syncAssets}.
   *
   * Orchestrator over {@link SceneAssembler.buildContent} (camera-independent) +
   * {@link SceneAssembler.composeView} (camera-dependent). CanvasStage calls the
   * two halves separately so it can memoize `buildContent` across pan/zoom; this
   * combined entry stays for one-shot / test callers.
   *
   * NOTE: a `Scene` only carries `assetId`s, not the decoded bitmaps, so the upload plan
   * must be captured here where the bitmaps are resolved — hence `buildScene`
   * returns `{ scene, uploads }` and `syncAssets` consumes `uploads`.
   */
  static buildScene(options: SceneAssemblerOptions): { scene: Scene; uploads: AssetUpload[]; lutUploads: LutUpload[] } {
    const { content, uploads, lutUploads } = SceneAssembler.buildContent(options);
    const scene = SceneAssembler.composeView(content, options);
    return { scene, uploads, lutUploads };
  }

  /**
   * Flush the upload plan produced by {@link SceneAssembler.buildScene} into the
   * engine. Idempotent w.r.t. residency: the registry
   * dedups unchanged assets + LUTs, so calling this every frame is
   * zero-transfer on pan/zoom. Registry access crosses the engine's single
   * `getRegistry()` hand-out (the assets / luts families).
   */
  static syncAssets(
    uploads: readonly AssetUpload[],
    engine: IEngine,
    lutUploads?: readonly LutUpload[],
  ): void {
    const registry = engine.getRegistry();
    for (const u of uploads) {
      registry.assets.uploadSource(u.assetId, u.source, u.version);
    }
    if (lutUploads) {
      for (const lut of lutUploads) {
        registry.luts.uploadLut(lut);
      }
    }
  }

  /**
   * Assemble an immutable `Scene` and synchronize its assets into the engine in
   * one call. Backward-compatible orchestrator over `buildScene` + `syncAssets`.
   */
  static assemble(options: SceneAssemblerOptions): Scene {
    const { scene, uploads, lutUploads } = SceneAssembler.buildScene(options);
    if (options.engine) {
      SceneAssembler.syncAssets(uploads, options.engine, lutUploads);
    }
    return scene;
  }
}
