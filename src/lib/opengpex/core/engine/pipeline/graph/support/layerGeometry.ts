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
 * layerGeometry.ts — Shared per-layer quad geometry resolution.
 *
 * CompositePass and BlendPass previously duplicated the same ~22 lines deriving
 * a layer's content size, local offset and texture UV sub-rect from its `crop`
 * / `width` / `height` and the resident texture dimensions. Extracted here as a
 * single pure function so both passes stay in lock-step.
 *
 * @module core/gpu/graph/support/layerGeometry
 */

import type { LayerNode, Mat3 } from '../../scene/Scene';

export interface LayerGeometry {
  /** Quad width in content (source) pixels. */
  readonly contentWidth: number;
  /** Quad height in content (source) pixels. */
  readonly contentHeight: number;
  /** Local-space translation of the quad (crop origin), in content pixels. */
  readonly localOffset: [number, number];
  /** Texture sub-region to sample: (u0, v0, du, dv), normalized. */
  readonly uvRect: [number, number, number, number];
}

/**
 * Resolve the quad geometry + UV sub-rect for a layer against its resident
 * texture size. Behavior mirrors the original inline logic exactly:
 *   • `crop` wins → content = crop.w/h, offset = crop.x/y, uv = crop / texSize
 *   • else `width`/`height` (>0) → content = those, no crop, full uv
 *   • else → fall back to full texture size, full uv
 *
 * DPR NOTE: `crop` / `width` / `height` are LOGICAL (document)
 * pixels, whereas a DPR-aware texture is `logical × dprScale` PHYSICAL pixels
 * (e.g. a committed Text layer rasterized at `bounding × devicePixelRatio`). The
 * quad size (`contentWidth/Height`) and `localOffset` stay in logical pixels —
 * they are correct as-is — but the texture UV must be taken in the texture's own
 * (physical) space, so the crop is scaled by `dprScale` before dividing by the
 * texture size: `uv = crop × dprScale / texSize`. For bitmap / fragment layers
 * `dprScale === 1`, so the UV is byte-for-byte identical to before (zero
 * regression — the crop there is already in source pixels).
 */
export function resolveLayerGeometry(
  layer: LayerNode,
  textureWidth: number,
  textureHeight: number,
  dprScale = 1,
  /**
   * WINDOWED-CONVOLUTION content rect (source-texture texels): the texture
   * holds ONLY this sub-rect of the source, so `uvRect` is re-expressed
   * relative to it (`(crop·dpr − rect.xy) / texSize`). Everything else
   * (`contentWidth/Height`, `localOffset`) describes the LAYER's document
   * placement and is unchanged — the window is a texture-content fact, not a
   * geometry fact. Undefined → the texture is content-aligned with the full
   * source (historical behaviour, byte-identical UVs).
   */
  textureContentRect?: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
  /**
   * The texture's content rect extends BEYOND the layer's crop (alphaFeather's
   * beyondSource window, or an effect prepass's stroke window): the region
   * outside the crop is REAL visible content, so the drawn quad covers the
   * whole content rect — quad size / local offset derive from the rect and the
   * UV spans the full [0,1] domain. Without this the quad would stop at the
   * crop edge and the extra ring would never reach the screen.
   */
  quadCoversContentRect = false,
  /**
   * Which space `textureContentRect` (the reported `contentWindow`) is
   * expressed in — producers stamp it explicitly. `'asset'` converts the rect
   * back to logical px through `dprScale`; `'content-local'` uses the rect
   * as-is (vector transients and materialized solids have dpr 1 by
   * construction, and a stale `layer.dprScale` on the node must not squeeze
   * the quad). Defaults to `'asset'` — the historical implicit assumption.
   */
  contentWindowBasis: 'asset' | 'content-local' = 'asset',
): LayerGeometry {
  if (quadCoversContentRect && textureContentRect && layer.crop) {
    const d = contentWindowBasis === 'asset' && dprScale > 0 ? dprScale : 1;
    return {
      contentWidth: textureContentRect.w / d,
      contentHeight: textureContentRect.h / d,
      localOffset: [textureContentRect.x / d, textureContentRect.y / d],
      uvRect: [0, 0, 1, 1],
    };
  }
  const contentWidth = layer.crop
    ? layer.crop.w
    : typeof layer.width === 'number' && layer.width > 0
      ? layer.width
      : textureWidth;
  const contentHeight = layer.crop
    ? layer.crop.h
    : typeof layer.height === 'number' && layer.height > 0
      ? layer.height
      : textureHeight;

  const localOffset: [number, number] = [layer.crop?.x ?? 0, layer.crop?.y ?? 0];

  let uvRect: [number, number, number, number] = [0, 0, 1, 1];
  // A GENUINELY 1×1 texture is a STRETCHED CONSTANT (the solid-colour fill's
  // texel): it has no croppable content, so the crop rides quad placement only
  // (localOffset above) and the sampled uv stays the full [0,1] domain.
  // Normalizing the crop against the 1-px size would produce UVs far beyond 1,
  // which the layer shader's bitmap-extent gate turns into a fully transparent
  // layer (2026-11-12 finding: fills painted a single texel at the layer's
  // local origin). Judged on the RAW dims — the 0-size clamp below is a
  // divide-by-zero guard for degenerate textures, not a stretched constant.
  const isStretchedConstant = textureWidth === 1 && textureHeight === 1;
  if (layer.crop && !isStretchedConstant) {
    // Scale the logical crop into physical texture space (see DPR NOTE above).
    const d = dprScale > 0 ? dprScale : 1;
    const texW = Math.max(1, textureWidth);
    const texH = Math.max(1, textureHeight);
    // Windowed: the texture's content starts at rect.x/y in the source, so the
    // crop's physical offset shifts by the rect origin. (texW/texH are already
    // the WINDOW's dims — the caller passes the filtered texture's own size.)
    const cropX = layer.crop.x * d - (textureContentRect?.x ?? 0);
    const cropY = layer.crop.y * d - (textureContentRect?.y ?? 0);
    uvRect = [
      cropX / texW,
      cropY / texH,
      (layer.crop.w * d) / texW,
      (layer.crop.h * d) / texH,
    ];
  }

  return { contentWidth, contentHeight, localOffset, uvRect };
}

/**
 * Effective on-screen scale of a layer's sampled texture.
 *
 * `layer.transform` maps local content pixels → screen pixels (the camera zoom
 * is baked in by SceneAssembler). The per-axis scale magnitudes are the column
 * norms of the 2×2 linear part; we take the MIN axis so that "is any axis being
 * magnified" decides the sampler (matches GIMP's whole-image FILTER_AUTO). A
 * value ≥ 1 means one source texel covers ≥ 1 screen pixel → magnify → nearest;
 * < 1 means minify → linear. Rotation-invariant (uses column norms, not raw a/d).
 */
export function effectiveScale(transform: Mat3): number {
  const sx = Math.hypot(transform.a, transform.b);
  const sy = Math.hypot(transform.c, transform.d);
  return Math.min(sx, sy);
}

/**
 * Physical-texels-per-LOGICAL-px ratio for {@link resolveLayerGeometry}'s UV
 * mapping (the `dprScale` factor).
 *
 *   • Raster layers: the resident asset's own `layer.dprScale` (a DPR-aware
 *     baked bitmap is `logical × dprScale` physical px).
 *   • VECTOR transients (`isVectorTransient`): the texture IS the content at
 *     composite density, so the ratio is derived from the texture itself —
 *     `textureWidth / logical content width`. Inheriting `layer.dprScale` here
 *     would apply the retired commit-time baked bitmap's factor (`dpr ×
 *     superscale`) to a texture that was never bitmap-scaled, squeezing the
 *     content into the quad's top-left corner (the committed-text-layer case:
 *     it carries BOTH the vector source and the stale baked asset).
 *   • PREVIEW sources (`previewScale > 1`, batch 7c): divides `layer.dprScale`
 *     by `previewScale` for rasters (preserving cropped-fragment UV mapping
 *     when a fragment shares a larger source asset); vector transients already
 *     encode the reduced density in `textureWidth`.
 */
export function resolveLayerDprScale(
  layer: LayerNode,
  textureWidth: number,
  isVectorTransient = false,
  previewScale = 1,
): number {
  if (!isVectorTransient) {
    const baseDpr = layer.dprScale ?? 1;
    return previewScale > 1 ? baseDpr / previewScale : baseDpr;
  }
  // The transient covers the layer's FULL logical extent (`layer.width` — the
  // same basis `prepareVectorSources` sizes it with); `crop` only selects a
  // sub-rect within it, so the ratio must NOT be derived from `crop.w`.
  const logicalW =
    typeof layer.width === 'number' && layer.width > 0 ? layer.width : textureWidth;
  return textureWidth / Math.max(1, logicalW);
}
