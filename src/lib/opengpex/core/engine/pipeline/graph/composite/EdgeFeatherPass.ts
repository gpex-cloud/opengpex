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
 * EdgeFeatherPass.ts — the standalone edge-feather Pass (the `alphaFeather`
 * filter), extracted verbatim from the legacy whole-layer `FilterPass` so the
 * feather can run as its own ~60-line stage without riding the filter chain
 * that is being re-routed into `MaskedFilterPass`'s fixed-size cache model.
 *
 * THREE-STEP FEATHER CONTRACT (identical to the legacy `FilterPass.alphaFeather`):
 *
 *   ① H gaussian, PREMULTIPLY_ON_LOAD        — round input → ping
 *   ② V gaussian, UNPREMULTIPLY_ON_STORE     — ping → pong
 *        ⇒ pong is the normalized-convolution BLEED:
 *          `bleed.rgb = blur(c·a) / blur(a)`, `bleed.a = blur(a)`
 *          (straight LINEAR colour + the feathered alpha).
 *   ③ cs_feather_combine, pointwise          — (bleed=pong, orig=input) → ping
 *        `c' = mix(bleed.rgb, orig.rgb, orig.a)`
 *        `a' = bleed.a`
 *      ⇒ INTERIOR texels (a=1) keep the ORIGINAL colour bit-for-bit (feathering
 *        must never smooth textured interior detail, unlike a plain blur);
 *      ⇒ formerly TRANSPARENT texels (a=0) take the bleed's extended colour —
 *        the outward decay ramp lands on real colour instead of garbage
 *        straight-RGB, so no dark halo;
 *      ⇒ existing soft edges blend smoothly between the two regimes.
 *      The H intermediate `ping` is recycled as the combine's destination and
 *      returned, so one feather allocates exactly as many transients as one
 *      plain blur.
 *
 * COLOUR SPACE: identical contract to the blur — every round's OUTPUT holds
 * LINEAR light, so only the FIRST round may face an encoded source
 * (`sourceIsLinear=false` decodes once); every subsequent round chains on
 * linear output with the decode suppressed (`sourceIsLinear=true`,
 * `srcFlagBits=0`), exactly mirroring the legacy `FilterPass.run` serial
 * alphaFeather semantics.
 *
 * beyondSource: only CROPPED (fragment) layers produce a window that extends
 * past the source texture bounds (see {@link resolveFeatherWindow}) — the
 * feathered alpha ramp must land on real output texels OUTSIDE the baked
 * fragment's tight bbox. The FIRST round's H dispatch therefore samples the
 * source with transparent-zero OOB semantics (`GAUSS_FLAG_SRC_ZERO_OOB`)
 * instead of clamp-to-edge; later rounds chain on window-sized transients
 * whose outermost ring has already decayed to ≈0, so their historical
 * clamp-to-edge is imperceptible.
 *
 * The context parameter is a minimal structural type — the exact render
 * facilities this Pass reads — so callers satisfy it by plain structural
 * typing, the same convention the `filterDispatch` primitives use.
 *
 * @module core/engine/pipeline/graph/composite/EdgeFeatherPass
 */

import type { LayerNode } from '../../scene/Scene';
import type { PipelineCache } from '@opengpex/editor/core/engine/gpu/resources/PipelineCache';
import type { BufferRing } from '@opengpex/editor/core/engine/gpu/resources/BufferRing';
import type { TexturePool } from '@opengpex/editor/core/engine/gpu/resources/TexturePool';
import type { LayerTexture } from '@opengpex/editor/core/engine/gpu/resources/LayerTexture';
import type { ResidentTransientDesc } from '@opengpex/editor/core/engine/gpu/resources/ResidentTransientCache';
import {
  GAUSS_AXIS_HORIZONTAL,
  GAUSS_AXIS_VERTICAL,
  GAUSS_FLAG_PREMULTIPLY_ON_LOAD,
  GAUSS_FLAG_UNPREMULTIPLY_ON_STORE,
  GAUSS_FLAG_SRC_LINEAR,
  GAUSS_FLAG_SRC_ZERO_OOB,
  gaussianKernelRadius,
} from '@opengpex/editor/core/engine/gpu/shaders/gaussian';
import {
  acquireFilterTransient,
  dispatchFeatherCombine,
  dispatchGaussian,
  resolveFilterWindow,
  type FilterWindow,
} from '../support/filterDispatch';

export class EdgeFeatherPass {
  /**
   * Feather `source` once per non-identity radius in `radii`, chaining each
   * round's output into the next, and return the LAST round's `ping`.
   *
   * Records compute passes on `encoder` (three per effective radius — Feather
   * H → Feather V → Feather Combine). With no effective radius at all the
   * SOURCE is returned untouched and nothing is recorded (identity no-op).
   */
  static run(
    encoder: GPUCommandEncoder,
    ctx: {
      readonly device: GPUDevice;
      readonly pipelineCache: PipelineCache;
      readonly bufferRing: BufferRing;
      readonly texturePool: TexturePool;
      readonly workingFormat: 'rgba16float' | 'rgba32float';
      /** Transients are appended here; the caller releases them after submit. */
      readonly scratch: GPUTexture[];
      /**
       * Engine-owned resident-transient provider (render path only; undefined
       * on export). Oversized transients bypass the POT pool through it — the
       * SAME bypass the whole filter family takes.
       */
      readonly acquireResidentTransient?: (
        key: string,
        desc: ResidentTransientDesc,
      ) => GPUTexture;
    },
    params: {
      readonly layer: LayerNode;
      readonly source: LayerTexture;
      /**
       * Does `source` already hold LINEAR light? Only the FIRST round can face
       * an encoded source; every round writes linear output, so subsequent
       * rounds never decode again.
       */
      readonly sourceIsLinear?: boolean;
      /** One feather σ per round; σ with zero kernel reach (≤ 0) is skipped. */
      readonly radii: readonly number[];
      /**
       * WINDOWED feather rect (source-texture texels — see
       * {@link resolveFeatherWindow}). Undefined → feather the whole source.
       * Every round reuses the SAME window; only the first round's H reads the
       * full source at the window offset, later rounds chain on window-sized
       * transients at origin (0,0).
       */
      readonly window?: FilterWindow;
    },
  ): LayerTexture {
    const { layer, source, radii } = params;
    const win = params.window;
    let current = source;
    let currentIsLinear = params.sourceIsLinear ?? false;
    let isFirst = true;
    // A beyondSource window (the unclamped feather ring of a cropped fragment)
    // reads past the source bounds on the FIRST dispatch — switch that dispatch
    // to transparent-zero OOB addressing.
    const srcOobFlag = win?.beyondSource ? GAUSS_FLAG_SRC_ZERO_OOB : 0;

    for (const sigma of radii) {
      // Identity guard, identical to the legacy chain's effectiveness gate:
      // a σ with no kernel reach records nothing and must not consume a round.
      if (gaussianKernelRadius(sigma) <= 0) continue;

      const srcOrigin = win && isFirst ? { x: win.x, y: win.y } : undefined;
      const ping = acquireFilterTransient(ctx, layer.id, 'h', win ? { width: win.w, height: win.h } : current);
      const pong = acquireFilterTransient(ctx, layer.id, 'v', win ? { width: win.w, height: win.h } : current);

      // ①② The blur pipeline verbatim — H premultiplies on load, V
      // un-premultiplies on store (→ normalized-convolution bleed + feathered
      // alpha). Later rounds re-read a LINEAR round output, so H never decodes
      // again and never needs the OOB bit (its input is window-sized).
      dispatchGaussian(encoder, ctx, layer, {
        src: current,
        dst: ping,
        sigma,
        axis: GAUSS_AXIS_HORIZONTAL,
        flags:
          GAUSS_FLAG_PREMULTIPLY_ON_LOAD |
          (currentIsLinear ? GAUSS_FLAG_SRC_LINEAR : 0) |
          (isFirst ? srcOobFlag : 0),
        label: 'Feather H',
        win,
        srcOrigin,
      });
      dispatchGaussian(encoder, ctx, layer, {
        src: ping,
        dst: pong,
        sigma,
        axis: GAUSS_AXIS_VERTICAL,
        flags: GAUSS_FLAG_UNPREMULTIPLY_ON_STORE | GAUSS_FLAG_SRC_LINEAR,
        label: 'Feather V',
        win,
      });

      // ③ Combine: interior colour back from the round input, alpha from the
      // bleed. The ORIG binding is the same full/window input pass ① read —
      // its window offset is the one this round was given.
      dispatchFeatherCombine(encoder, ctx, layer, {
        bleed: pong,
        orig: current,
        dst: ping,
        sigma,
        sourceIsLinear: currentIsLinear,
        win,
        srcOrigin,
      });

      current = ping;
      currentIsLinear = true;
      isFirst = false;
    }
    return current;
  }
}

/**
 * Derive the feather WINDOW for a fragment layer, or `undefined` when the
 * feather must run over the whole source (no crop → the historical
 * full-asset behaviour).
 *
 * Zero-copy delegation: `resolveFilterWindow` already owns the hasFeather
 * branch — an unclamped window expanded by the kernel reach (`ceil(3σ)`) on
 * every side, marked `beyondSource` when it crosses the source bounds — and
 * its margin accumulation treats `gaussianBlur` and `alphaFeather` identically.
 * Synthesising one `alphaFeather` descriptor per radius and delegating lands
 * exactly on that branch (the largest radius drives the reach), so the feather
 * window can never drift from the filter-chain window it must stay compatible
 * with.
 */
export function resolveFeatherWindow(
  layer: LayerNode,
  radii: readonly number[],
  srcWidth: number,
  srcHeight: number,
): FilterWindow | undefined {
  return resolveFilterWindow(
    {
      ...layer,
      filters: radii.map((radius) => ({ kind: 'alphaFeather' as const, radius })),
    },
    srcWidth,
    srcHeight,
  );
}
