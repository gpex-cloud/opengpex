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

import { geometry } from '@opengpex/editor/core/geometry';
import {
  PixelService, AssetService,
  Frame, Layer, VectorMask, BitmapMask, LocalRect,
  asLocalShape, asLocalRect,
  type CraftPayloads
} from '@opengpex/editor/core/types';
import { scaleFilterParams } from '../filters';
import { LayerUtils } from '../utils';
import { scaleStrokes } from '@opengpex/editor/core/brush/scale-strokes';
import { getResizingScalers } from '../contributions/resizingScaler';
import { highDepthCache, type HighDepthSource } from '../../engine/sources/HighDepthCache';
import { resampleBilinear } from '@opengpex/editor/core/color';

/**
 * createResampleOperations: Factory that creates layer resampling operations
 * with access to the required service dependencies.
 */
export function createResampleOperations(
  pixels: PixelService,
  assets: AssetService,
) {
  /**
   * resampleLayer: Resamples a layer's pixel content to a new resolution.
   *
   * Uniform scale (|scaleX - scaleY| < 0.001):
   *   Non-destructive. The shared source is resampled by its TRUE pixel
   *   dimensions × scale (NOT bounding × scale), and every
   *   geometric attribute (visibleShape rect + pathData, vectorMasks rect +
   *   pathData + feather, bitmapMasks bounds + feather + grayscale src,
   *   filter masks bounds + grayscale src at the layer's NEW raster density,
   *   adjustments.blur, textData fontSize/box, vector-brush strokes
   *   points/box/tip/confinement, plugin-owned payload px quantities via the
   *   resizingScaler slot — pen anchors/handles + style stroke width, marker
   *   geometry) is mapped from the old coordinate system to the new one.
   *   Zero-copy sharing, visibleShape offset semantics and the full mask list are
   *   all preserved; only the pixel resolution changes.
   *
   * Non-uniform scale:
   *   Destructive bake (flatten) then resample, resetting orientation. Vector /
   *   bitmap masks and the visibleShape offset are collapsed into the baked pixels
   *   (known trade-off). Pure live layers (vector / text / color) bake too even
   *   though their assetId is always the transparent placeholder: their pixels
   *   exist only as live payload, so skipping the bake while stripping that
   *   payload would erase the layer's entire content. Group layers are NOT
   *   baked — they receive a geometry-only patch. Also used as the safety
   *   fallback when the uniform path cannot resolve the source's true
   *   dimensions — we NEVER fall back to the old buggy `bounding × scale`
   *   behavior.
   */
  async function resampleLayer(
    frame: Frame,
    layer: Layer,
    scaleX: number,
    scaleY: number
  ): Promise<{ newAssetId: string; patch: Partial<Layer> } | null> {
    // Content existence keys off the persistent asset id: the one id that
    // names "no real pixels" is the built-in transparent-pixel placeholder
    // solid layers carry.
    const hasContent = !!layer.assetId && layer.assetId !== 'asset-transparent-pixel';
    // The flatten bake gate: real pixels OR a live payload. Pure live layers
    // (vector / text / color) always carry the transparent placeholder as
    // assetId — their actual content lives solely in the payload fields
    // (strokes / penData / textData / markerData / fillColor). A non-uniform
    // resize must bake them, otherwise the payload strip below would leave an
    // empty transparent shell (total content loss). Groups are excluded: they
    // keep the geometry-only patch behavior.
    const shouldBake = hasContent || (layer.type !== 'image' && layer.type !== 'group');
    const isUniform = Math.abs(scaleX - scaleY) < 0.001;

    // ── Non-uniform scale / uniform fallback: bake (flatten) then resample ──
    async function flattenResample(): Promise<{ newAssetId: string; patch: Partial<Layer> }> {
      // getLayerBoundingBox is exact-continuous (pure geometry, no lattice
      // snap); the composite below publishes a lattice-snapped window, so the
      // placement center must be derived from the SAME snap (single source)
      // or the product shifts by up to half a texel against its bounds.
      const aabb = geometry.snapping.snapWorldRectToLatticeExpanded(
        geometry.space.getLayerBoundingBox(layer),
        frame.canvas,
      );
      const targetW = Math.max(1, Math.round(aabb.w * scaleX));
      const targetH = Math.max(1, Math.round(aabb.h * scaleY));

      let assetId = layer.assetId;

      if (shouldBake) {
        const composited = await pixels.render.compositeResizedLayers([layer], frame, { w: targetW, h: targetH });
        const bundle = await assets.storeBundle(composited);
        assetId = bundle.assetId;
      }

      // Base geometry fields apply unconditionally (a group is never baked but
      // its geometry must still scale). The type normalization to 'image' and
      // the craft-payload strip are bake-dependent: they run only when this
      // layer actually produced real baked pixels, keeping type and payload in
      // lockstep with the bake (same canonical pairing the merge-down survivor
      // uses). Stripping a layer that never baked would discard its live
      // content with nothing to replace it.
      const patch: Partial<Layer> = {
        assetId,
        cx: (aabb.x + aabb.w / 2) * scaleX,
        cy: (aabb.y + aabb.h / 2) * scaleY,
        bounding: { w: targetW, h: targetH },
        scale: 1, rotation: 0, flip: { h: false, v: false },
        visibleShape: asLocalShape({ x: 0, y: 0, w: targetW, h: targetH }),
        vectorMasks: [],
        filters: undefined,
        ...(shouldBake ? { type: 'image' as const, crafts: undefined } : {}),
      };

      return { newAssetId: assetId || '', patch };
    }

    try {
      if (!isUniform) {
        return await flattenResample();
      }
      return await resampleUniform();
    } catch (err) {
      // Uniform path failed (e.g. src decode failed / asset missing). Fall back to
      // the flatten path — correct pixels, degraded structure — NEVER the old buggy
      // bounding × scale behavior.
      if (isUniform) {
        try {
          console.warn('[LayerService] Uniform resample failed, falling back to flatten for layer:', layer.id, err);
          return await flattenResample();
        } catch (fallbackErr) {
          console.error('[LayerService] Resample flatten fallback failed for layer:', layer.id, fallbackErr);
          return null;
        }
      }
      console.error('[LayerService] Resample failed for layer:', layer.id, err);
      return null;
    }

    // ── Uniform scale: non-destructive resample of the shared source ──
    async function resampleUniform(): Promise<{ newAssetId: string; patch: Partial<Layer> }> {
      // Bounding is the "selection window" size — scale it independently of the
      // source's true pixel dimensions (they are two distinct quantities). Bitmaps
      // must have integer sizes, so round + clamp (matches prior behavior).
      const boundingW = Math.max(1, Math.round(layer.bounding.w * scaleX));
      const boundingH = Math.max(1, Math.round(layer.bounding.h * scaleY));

      // Uniform branch guarantees scaleX ≈ scaleY, so a single scalar safely
      // covers px-quantity attributes (feather / blur).
      const featherScale = scaleX;

      let assetId = layer.assetId;
      // The resampled raster's width in texels (undefined when the layer has
      // no pixel content) — the basis for the filter-mask bitmap density.
      let newRasterWidth: number | undefined;

      if (hasContent) {
        // Resample by the source's TRUE dimensions × scale.
        // The Worker resolves src size, so a shared full-image src scales correctly
        // instead of being squashed into the selection window. Throws on decode
        // failure → caught above → flatten fallback.

        // PR-4.1a: Check if this layer has a 16/32-bit high-depth source
        let hdSource: HighDepthSource | undefined = layer.assetId
          ? highDepthCache.get(layer.assetId)
          : undefined;
        // Light record lookup (sync, near-zero cost): needed for BOTH the cold-reload
        // high-depth recovery below AND the 8-bit path's source gamut (so the Worker's
        // OffscreenCanvas colorSpace matches instead of clamping wide-gamut sources).
        const lightRecord = layer.assetId ? assets.getPooled(layer.assetId) : undefined;
        if (!hdSource && lightRecord?.dataFormat && layer.assetId) {
          // Cold reload (this session never warmed the in-memory cache): the light
          // record's `dataFormat` is the persisted "a truth exists" predicate,
          // and per the truth-accessor contract, geometry + colour identity are
          // reassembled from that SAME light record, not from the bare truth
          // buffer (the dec:/brew: channel routes through the record's own
          // `hdChannel`).
          const decData = await assets.getHD(layer.assetId);
          if (decData && lightRecord) {
            hdSource = {
              data: decData,
              width: lightRecord.width,
              height: lightRecord.height,
              dataFormat: lightRecord.dataFormat,
              // ⚠️ NO identity fields (trc/gamut/rawWhiteDomain) — the entry is
              // bytes-only (2026-11-15); the identity below re-reads the SAME
              // `lightRecord`, the single authority.
            };
          } else {
            // dataFormat promised a truth that isn't there — persist failure /
            // mis-GC, not a silent degrade (the truth accessor's own contract).
            console.warn('[LayerService] high-depth data missing for high-depth asset:', layer.assetId);
          }
        }

        // The dispatcher routes internal ids through the Worker's resident
        // cache (no blob: fetch round-trip).
        let resampled = await pixels.image.resample(layer.assetId, { scale: scaleX, sourceGamut: lightRecord?.gamut });
        newRasterWidth = resampled.dimensions.w;

        if (hdSource) {
          // PR-4.1a: a resized 16-bit layer resamples the STRAIGHT high-depth naked
          // pixels DIRECTLY via CPU bilinear (f32 intermediate) to preserve high precision.
          // The element type round-trips, so a 32-bit float layer stays f32.
          //
          // The truth's target dims are the WORKER's own answer (`resampled.
          // dimensions`) — the same numbers the stored light record adopts below —
          // never a local `round(source dims × scale)` re-derivation. The uniform
          // gate only requires |scaleX - scaleY| < 0.001, so the two scales may be
          // slightly asymmetric; the Worker resolves its target from the pooled
          // record's extent with the SINGLE `scaleX` scalar applied to both axes,
          // while a per-axis re-derivation rounds the height against `scaleY`.
          // When the scaled height lands near a .5 boundary the two roundings
          // land one row apart: the record then declares one row more than the
          // naked buffer carries, and the product's first float-texture upload
          // fails validation (WriteTexture "required size for texture data
          // layout exceeds the linear data size" — e.g. a 3010×2258 source
          // resampled to a 2258×1693 canvas produced a 2258×1694 record over
          // 2258×1693 rows). Adopting the Worker's dims keeps the record dims,
          // the naked-pixel dims and the 8-bit proxy geometry one single
          // quantity by construction.
          const targetW = Math.max(1, resampled.dimensions.w);
          const targetH = Math.max(1, resampled.dimensions.h);
          const scaledData = resampleBilinear(
            hdSource.data,
            hdSource.width,
            hdSource.height,
            targetW,
            targetH,
          );
          resampled = {
            ...resampled,
            highDepthData: scaledData,
            colorIdentity: {
              gamut: lightRecord?.gamut ?? 'srgb',
              trc: lightRecord?.trc ?? 'linear',
              bitDepth: hdSource.dataFormat === 'rgba32float' ? 32 : 16,
              dataFormat: hdSource.dataFormat,
              // Preserve the raw white domain across a resize re-store
              // (its presence IS the render intent) — read from the SAME
              // light record, the single authority.
              rawWhiteDomain: lightRecord?.rawWhiteDomain,
            },
          };
        }

        const bundle = await assets.storeBundle(resampled);
        assetId = bundle.assetId;
      }

      // Snap "positioning" quantities (rect / bounds) to the integer pixel grid to
      // avoid sub-pixel AA blur / seams. pathData vertices are NOT snapped
      // (they are a sub-pixel-precise clip source); the enclosing rect carries the
      // alignment instead.
      const scaleRectSnap = (r: { x: number; y: number; w: number; h: number }): LocalRect =>
        geometry.snapping.snapToPixel(
          asLocalRect({ x: r.x * scaleX, y: r.y * scaleY, w: r.w * scaleX, h: r.h * scaleY }),
          'round'
        );

      // Half-pixel alignment for layer center world coords (same convention as
      // resizeCanvas): even dimensions → integer, odd → x.5.
      const snapHalf = (v: number) => Math.round(v * 2) / 2;

      // visibleShape: rect (scale + snap) + pathData (scale only).
      let visibleShapePatch: Partial<Layer> = {};
      if (layer.visibleShape) {
        const vs = layer.visibleShape;
        const nextVs = { ...vs, rect: scaleRectSnap(vs.rect) };
        if (vs.pathData) {
          (nextVs as { pathData?: string }).pathData = geometry.shape.scalePathData(vs.pathData, scaleX, scaleY);
        }
        visibleShapePatch = { visibleShape: nextVs };
      }

      // vectorMasks: rect (scale + snap) + pathData (scale) + feather (scale).
      // All other fields (inverted / enabled / reserved / assocLayerId / id) preserved.
      let vectorMasksPatch: Partial<Layer> = {};
      if (layer.vectorMasks) {
        vectorMasksPatch = {
          vectorMasks: layer.vectorMasks.map((m: VectorMask) => {
            const nextShape = { ...m.shape, rect: scaleRectSnap(m.shape.rect) };
            if (m.shape.pathData) {
              (nextShape as { pathData?: string }).pathData = geometry.shape.scalePathData(m.shape.pathData, scaleX, scaleY);
            }
            return { ...m, shape: nextShape, feather: m.feather * featherScale };
          }),
        };
      }

      // bitmapMasks: bounds (scale + snap) + feather (scale) + grayscale resample.
      // The grayscale bitmap is per-record (not shared), so it must be resampled
      // to match the new bounds size. All other fields (inverted / enabled / tag / id) preserved.
      let bitmapMasksPatch: Partial<Layer> = {};
      if (layer.bitmapMasks && layer.bitmapMasks.length > 0) {
        const nextBitmapMasks = await Promise.all(
          layer.bitmapMasks.map(async (bm: BitmapMask) => {
            const scaledBounds = scaleRectSnap(bm.bounds);
            const targetSize = { w: Math.max(1, scaledBounds.w), h: Math.max(1, scaledBounds.h) };
            // Bitmap masks are assetId-only: the content-addressed id keys the
            // Worker's resident cache copy (no blob: URL resolution at all).
            const bmResampled = await pixels.image.resample(bm.assetId, { targetSize });
            const { assetId: bmAssetId } = await assets.storeBundle(bmResampled);
            return {
              ...bm,
              bounds: scaledBounds,
              feather: bm.feather * featherScale,
              assetId: bmAssetId,
            };
          })
        );
        bitmapMasksPatch = { bitmapMasks: nextBitmapMasks };
      }

      // adjustMasks: every px-quantity scales — a basic entry's blur/edgeFeather
      // (σ in px), a confined entry's rings (layer-local px) and its feather.
      // Colour parameters are unit-free and stay as they are.
      let adjustmentsPatch: Partial<Layer> = {};
      if (layer.adjustMasks && layer.adjustMasks.length > 0) {
        adjustmentsPatch = {
          adjustMasks: layer.adjustMasks.map((m) => {
            const next = { ...m, grade: { ...m.grade } };
            const a = m.grade.adjustments;
            if (a && ((a.blur ?? 0) > 0 || (a.edgeFeather ?? 0) > 0)) {
              next.grade.adjustments = {
                ...a,
                blur: (a.blur ?? 0) * featherScale,
                ...(a.edgeFeather !== undefined ? { edgeFeather: a.edgeFeather * featherScale } : {}),
              };
            }
            // Both coverage terms scale independently, through the injected
            // geometry service (the polygon scaler and the parametric gradient
            // scaler are sibling operators on the service face; a mask may
            // carry either or both — multiply semantics).
            if (m.shape) {
              next.shape = geometry.polygon.scalePolygon(m.shape, { x: 0, y: 0 }, scaleX, scaleY);
            }
            if (m.gradient) {
              next.gradient = geometry.gradient.scaleGradient(m.gradient, scaleX, scaleY);
            }
            if (m.feather !== undefined) next.feather = m.feather * featherScale;
            return next;
          }),
        };
      }

      // filters: scale spatial mask bounds + resample grayscale mask bitmap, and scale
      // resolution-dependent parameters via the filter domain helper.
      let filtersPatch: Partial<Layer> = {};
      if (layer.filters && layer.filters.length > 0) {
        const nextFilters = await Promise.all(
          layer.filters.map(async (filter) => {
            const nextParams = scaleFilterParams(filter.category, filter.params, featherScale);

            if (!filter.mask) {
              return { ...filter, params: nextParams };
            }

            const scaledBounds = scaleRectSnap(filter.mask.bounds);
            // The mask's registered asset id keys the internal WorkerCache
            // channel — no blob: URL resolution at all.
            const maskKey = filter.mask.assetId;
            if (!maskKey) {
              return {
                ...filter,
                params: nextParams,
                mask: {
                  ...filter.mask,
                  bounds: scaledBounds,
                },
              };
            }

            // The mask bitmap must keep the layer's NEW raster density: the
            // masked-filter compose fetches the mask through the layer-local
            // PHYSICAL frame (logical × texelsPerLogical), so the stored
            // bitmap's dims are expected to equal bounds × that density — a
            // 1x resample would shrink a dpr>1 layer's painted stroke into a
            // corner of its bounds. A uniform resize scales the raster and
            // the logical extent equally, so the density to match is the
            // resampled raster width over the scaled logical extent
            // (bounding). Falls back to 1 when it cannot be derived (no
            // raster content was resampled this run).
            const rawDensity = newRasterWidth !== undefined
              ? newRasterWidth / boundingW
              : 1;
            const maskDensity = Number.isFinite(rawDensity) && rawDensity >= 1e-6 ? rawDensity : 1;
            const targetSize = {
              w: Math.max(1, Math.ceil(scaledBounds.w * maskDensity)),
              h: Math.max(1, Math.ceil(scaledBounds.h * maskDensity)),
            };
            const maskResampled = await pixels.image.resample(maskKey, { targetSize });
            const { assetId: maskAssetId } = await assets.storeBundle(maskResampled);
            return {
              ...filter,
              params: nextParams,
              mask: {
                ...filter.mask,
                bounds: scaledBounds,
                assetId: maskAssetId,
              },
            };
          }),
        );
        filtersPatch = { filters: nextFilters };
      }

      // ── Craft-payload container fragments ──────────────────────────────
      // Every payload branch below produces only a `Partial<CraftPayloads>`
      // fragment. They merge into ONE `craftUpdates` object and a SINGLE
      // `LayerUtils.patchCraft` call applies it at the end: each patchCraft
      // call re-copies the container as it was at call time, so per-branch
      // calls followed by spreading their results would let a later stale
      // copy clobber an earlier member (a plugin fragment would overwrite
      // the scaled strokes). Sibling payloads legitimately share one
      // container (a uniform-scaled vector layer carries strokes AND pen
      // / marker payloads), hence the synthesis-then-one-write discipline.

      // textData: text layers render LIVE from textData via fillText (their src is the
      // transparent pixel), so bounding/visibleShape scaling alone leaves the glyphs at
      // the old size. Scale the px-quantity fields (fontSize + fixed-box dims) by the
      // uniform factor so text grows/shrinks with the document. `lineHeight` is a
      // UNITLESS multiplier of fontSize — it must NOT be scaled (fontSize already carries
      // the size change); font family / weight / color / align are style, left untouched.
      let textDataFragment: Partial<CraftPayloads> = {};
      if (layer.type === 'text' && layer.crafts?.textData) {
        const td = layer.crafts.textData;
        textDataFragment = {
          textData: {
            ...td,
            fontSize: td.fontSize * featherScale,
            ...(td.boxWidth != null ? { boxWidth: td.boxWidth * featherScale } : {}),
            ...(td.boxHeight != null ? { boxHeight: td.boxHeight * featherScale } : {}),
          },
        };
      }

      // strokes: committed vector-brush collection layers (type 'vector' + a
      // non-empty `strokes` payload) render LIVE from the strokes (their src is
      // the transparent pixel), so scaling bounding/cx/cy alone leaves the brush
      // marks at their old absolute px footprint and line width — the same gap
      // textData had. The whole payload is handed to the stroke domain scaler:
      // points/box/tip diameter/confinement scale, dimensionless fields
      // (pressure, hardness, color, tip shape...) ride through. No per-field
      // stroke arithmetic is inlined here — this orchestrator only wires the
      // patch, the field knowledge lives in the stroke domain.
      //
      // Deliberately NOT handled: the legacy single `strokeData` field. This
      // orchestrator walks committed frame layers only, and a committed layer
      // carrying `strokeData` is unreachable: the sole live writer of that
      // field is the brush gesture's transient preview layer (BrushOverlay
      // streamPreview), which never enters `frame.layers.order`, and the
      // persisted legacy single-stroke shape is lifted into `strokes:
      // [strokeData]` (original field deleted) by the load-time migrators.
      // No branch is written for a dead path; should a stray ever surface, the
      // bake side's `crafts: undefined` removes it as the backstop.
      let strokesFragment: Partial<CraftPayloads> = {};
      if (layer.type === 'vector' && layer.crafts?.strokes && layer.crafts.strokes.length > 0) {
        strokesFragment = { strokes: scaleStrokes(layer.crafts.strokes, scaleX, scaleY) };
      }

      // Plugin-owned live payload members (the pen and marker payloads today —
      // the pen family pluginized out of a former built-in `penFragment`
      // branch and now rides the same slot). Core knows these payload FIELD
      // NAMES but not their internal shapes, so each registered plugin scaler
      // (wired through `contributions.layer.resizingScaler` →
      // `core/plugin/registry.ts` → `contributions/resizingScaler.ts`)
      // receives the container SLICE and returns its own fragment, or
      // `undefined` for layers it does not own. Members never collide, so the
      // fragments just merge into `craftUpdates`. With no scalers registered
      // this loop is a no-op (zero overhead). A scaler that throws is
      // deliberately unguarded: the exception reaches `resampleLayer`'s catch
      // and takes the layer through the flatten fallback instead of silently
      // skipping a payload resize.
      let contributedFragment: Partial<CraftPayloads> = {};
      for (const scaler of getResizingScalers()) {
        const contribution = scaler(layer.crafts, scaleX, scaleY);
        if (contribution) contributedFragment = { ...contributedFragment, ...contribution };
      }

      const craftUpdates: Partial<CraftPayloads> = {
        ...textDataFragment,
        ...strokesFragment,
        ...contributedFragment,
      };
      const craftPatch = Object.keys(craftUpdates).length > 0
        ? LayerUtils.patchCraft(layer, craftUpdates)
        : {};

      const patch: Partial<Layer> = {
        assetId,
        cx: snapHalf(layer.cx * scaleX),
        cy: snapHalf(layer.cy * scaleY),
        bounding: { w: boundingW, h: boundingH },
        scale: 1,
        ...visibleShapePatch,
        ...vectorMasksPatch,
        ...bitmapMasksPatch,
        ...adjustmentsPatch,
        ...filtersPatch,
        ...craftPatch,
      };

      return { newAssetId: assetId || '', patch };
    }
  }

  return { resampleLayer };
}
