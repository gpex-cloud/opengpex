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
 * compositeSignature.ts — Content signature for the composite cache.
 *
 * WHY A VALUE-BASED STRING (not reference / version-counter)
 * ----------------------------------------------------------
 * `SceneAssembler` builds a BRAND-NEW `Scene` object every frame even when
 * nothing changed, so `scene === lastScene` is ALWAYS false — reference
 * equality cannot drive the cache. And a hand-maintained global revision counter
 * would spread "what counts as dirty" across every edit entry-point in the app
 * (the exact class of bug: one forgotten bump → a stale frame). Instead we
 * derive a value-based signature from the declarative Scene in ONE place: the
 * signature IS the single source of truth for "would re-compositing change the
 * pixels?". Missing a field here is a visible, reviewable, testable omission.
 *
 * WHAT IS IN THE SIGNATURE (everything that affects the COMPOSITED TEXTURE):
 *   • document dimensions (frame.width/height) — texture size + NDC mapping;
 *   • working format — the composite texture's pixel format;
 *   • per layer, in order: id, transform, width/height, crop, opacity, blendMode,
 *     clipMasked, mask (all fields), source (kind + assetId), adjustments,
 *     edge feathers, masked filter stages;
 *   • per raster layer: the asset EPOCH — bumps whenever the resident texture is
 *     actually re-transferred (erase/filter/redecode). This is the defence
 *     against "same assetId, new pixels".
 *   • per bitmap-kind mask RECORD (override / BitmapMask / vector-composited):
 *     the same asset EPOCH treatment, keyed by the record's `maskId` — a re-bake
 *     onto an already-non-empty mask (e.g. a second cmdj/drill hole, or a second
 *     Eraser stroke into the same BitmapMask) keeps `maskId`/`inverted`/`hard`
 *     unchanged, so without the epoch the sig is identical and the new mask
 *     content never gets composited.
 *
 * WHAT IS DELIBERATELY EXCLUDED (present-time concerns — do NOT re-composite):
 *   • `scene.view` (camera transform + swapchain target) — pan/zoom only
 *     replays the view pass.
 *   • `scene.display.channelMask` — applied in the VIEW pass, not the compose
 *     passes (which are channel-agnostic and never receive the mask), so channel
 *     isolation toggling only re-presents. ⚠️ COUPLING: this exclusion is correct
 *     ONLY while compositing is channel-agnostic. If channelMask ever moves into a
 *     compose pass, it MUST be added here.
 *   • `scene.display.colorSpace` / `hdr` — swapchain sink concerns, no effect on
 *     the linear working-space composite (color management is applied
 *     at present/export sinks). Same coupling caveat applies if that changes.
 *
 * @module core/gpu/scene/compositeSignature
 */

import type { Scene, LayerNode, BitmapMaskDesc, VectorMaskDesc, VectorParams, MaskedFilterStageDesc } from './Scene';
import { dabSourceFingerprint, strokeSourceFingerprint } from './translators';

export interface CompositeSignatureOptions {
  /**
   * Returns a monotonically-increasing epoch for a resident asset that bumps on
   * every genuine re-transfer (not on deduped no-op uploads). Undefined/unknown
   * assets return 0. This is what makes "same assetId, edited pixels" dirty.
   */
  readonly getAssetEpoch: (assetId: string) => number;
  /** Working (composite) texture format — a format change requires re-compositing. */
  readonly workingFormat: string;
}

function bmaskSig(mask: BitmapMaskDesc | undefined, opts: CompositeSignatureOptions): string {
  if (!mask) return '-';
  // Same "same assetId, edited pixels" trap as the raster source below:
  // `maskId` is stable (per-mask for real BitmapMasks) across re-bakes, so the
  // epoch must be in the sig or a second bake onto an already-non-empty mask
  // never triggers recomposite.
  // FULL RECORD ENUMERATION (the retired primary+stack split is gone): every
  // enabled record's id/epoch/hard/invert enters the sig — a record added,
  // removed, re-baked, or enabled-toggled (membership is re-assembled by
  // SceneAssembler from the enabled records) must invalidate the composite.
  // Multiply/max are commutative, so only the SET matters; the serialization
  // order (newest first) is stable per membership, which keeps sigs comparable.
  const parts = mask.records.map(
    (r) => `${r.maskId}:${opts.getAssetEpoch(r.maskId)}:${r.inverted ? 1 : 0}:${r.hard ? 1 : 0}`,
  );
  return `bitmap:${parts.join('+')}`;
}

function vmaskSig(mask: VectorMaskDesc | undefined): string {
  if (!mask) return '-';
  // Geometry-only, position-free: analytic carries a layer-local rect, polygon
  // carries layer-local rings — both are declarative pixels (no asset epoch).
  // The layer transform is already in `tSig`, so moving the layer changes the
  // composite via the transform token, not this one (mirrors getVmaskKey).
  if (mask.kind === 'analytic') {
    return `analytic:${mask.shape}:${mask.rect.join(',')}:${mask.featherPx}:${mask.inverted ? 1 : 0}:${mask.hard ? 1 : 0}`;
  }
  // polygon: serialize every sub-mask (rings + its own feather/invert/antiAliased).
  // Rings are layer-local, so a geometry/feather/invert edit flips the sig while a
  // pure move does not (mirrors getVmaskKey). The AA token is REQUIRED here: the
  // baked coverage texture (and thus the composited pixels) changes with the AA
  // toggle even though rings/feather/invert stay identical.
  const parts = mask.subMasks.map(
    (sm) => `${JSON.stringify(sm.rings)}:${sm.featherPx}:${sm.inverted ? 1 : 0}:${sm.antiAliased ? 1 : 0}`,
  );
  return `polygon:${parts.join('|')}`;
}

/**
 * Per-renderer source-signature routing. Renderers that own a large dynamic
 * buffer (an in-place-mutated packed point stream) provide their own O(1)
 * fingerprinter, defined in the renderer's OWN domain file beside the writer
 * contract it encodes — this module only routes to it and knows nothing about
 * the stream's layout or mutation rules. All other renderers take the generic
 * JSON path (slow but always correct — no renderer can be forgotten): the
 * `renderer` discriminator keeps the strategies' param blobs from colliding,
 * all fields are plain numbers/arrays so JSON is deterministic, and any style/
 * geometry edit changes the token and re-composites.
 */
/**
 * Shared with the masked-filter chain's per-stage cache key
 * (`prepareMaskedFilterSources`): a vector layer's slot cache needs the same
 * pixel-content axis the composite sig uses, so the routing lives here as the
 * single definition. Only the pixel-affecting fields may enter the token —
 * see the routing notes per renderer below.
 */
export function vectorSourceSig(src: VectorParams): string {
  switch (src.renderer) {
    case 'stroke':
      return strokeSourceFingerprint(src.strokes);
    case 'sdf':
      return `vector:sdf:${JSON.stringify(src.sdf, charXReplacer)}`;
    case 'face':
      // The translator's full-content digest (business payload + style) —
      // mid-path anchor edits MUST flip the signature, so the stroke
      // fingerprint's first/last-point shortcut does not apply here.
      return `vector:face:${src.face.digest}`;
    case 'text':
      return `vector:text:${JSON.stringify(src.text, charXReplacer)}`;
    case 'dab':
      // The instance stream is DERIVED (the sampler recomputes it from the
      // trajectory every frame), so its fingerprint rides the stream's head
      // and tail plus the identity fields — same O(1) shape as the stroke
      // fingerprint, defined beside the dab writer contract in the translator.
      return dabSourceFingerprint(src.dab);
  }
}

/** The text layout's per-char x offsets (`charX`) are DERIVED data (prefix
 * measures of the line text under the same metrics) — excluded to keep the
 * signature compact. */
function charXReplacer(_k: string, v: unknown): unknown {
  return _k === 'charX' ? undefined : v;
}

/**
 * Serialize non-destructive masked pixel-filter stages (`LayerNode.maskedFilters`)
 * as two appended tokens — `|mflt:` (stage parameters, bounds and coverage
 * geometry) and `|mfltm:` (mask texture asset epochs and live scratch
 * versions).
 *
 * Returns an empty string when `stages` is absent or empty so layers without
 * masked filters keep byte-identical signatures (the token is append-only).
 */
function maskedFiltersSig(
  stages: readonly MaskedFilterStageDesc[] | undefined,
  opts: CompositeSignatureOptions,
): string {
  if (!stages || stages.length === 0) return '';
  const stageSummary = stages.map((st) => ({
    id: st.instanceId,
    cat: st.category,
    en: st.enabled ? 1 : 0,
    params: st.params,
    bounds: st.mask
      ? [st.mask.bounds.x, st.mask.bounds.y, st.mask.bounds.w, st.mask.bounds.h]
      : null,
    // A coverage-bearing adjustment blur's confinement terms (layer-local
    // rings + feather + AA flag, plus the parametric gradient field — plain
    // numbers, deterministic JSON): a shape, feather or gradient edit flips
    // the |mflt: token and re-composites. A coverage stage never carries a
    // painted `mask`, so its bounds stay null and the |mfltm: `${id}:-`
    // branch is untouched.
    coverage: st.coverage
      ? {
        rings: st.coverage.rings,
        antiAliased: st.coverage.antiAliased,
        featherPx: st.coverage.featherPx,
        gradient: st.coverage.gradient ?? null,
      }
      : null,
  }));
  const maskVersions = stages.map((st) => {
    if (!st.mask) return `${st.instanceId}:-`;
    const epoch = opts.getAssetEpoch(st.mask.assetId);
    const ver = st.mask.version !== undefined ? `:v${st.mask.version}` : '';
    return `${st.instanceId}:${st.mask.assetId}:${epoch}${ver}`;
  });
  return `|mflt:${JSON.stringify(stageSummary)}|mfltm:${maskVersions.join('+')}`;
}

function layerSig(layer: LayerNode, opts: CompositeSignatureOptions): string {
  const t = layer.transform;
  const tSig = `${t.a},${t.b},${t.c},${t.d},${t.tx},${t.ty}`;
  const crop = layer.crop ? `${layer.crop.x},${layer.crop.y},${layer.crop.w},${layer.crop.h}` : '-';
  // dprScale changes the crop→UV mapping (physical vs logical
  // texture space), so it affects the composited pixels and must be part of the
  // signature. Defaults to 1 (bitmap/fragment) so existing sigs are unchanged.
  const dpr = layer.dprScale ?? 1;
  let srcSig: string;
  if (layer.source.kind === 'raster') {
    // Include the epoch so an in-place pixel edit (same assetId) is detected.
    // Also include `trc` — the asset's colour DOMAIN changes the composited
    // pixels (decode-on-sample vs not), so a late high-depth decode landing and
    // flipping an asset from 'srgb-trc' to 'linear' MUST re-composite. Omitted/
    // 'srgb-trc' hashes to the same token, so existing signatures are unchanged.
    const trc = layer.source.trc ?? 'srgb-trc';
    srcSig = `raster:${layer.source.assetId}:${opts.getAssetEpoch(layer.source.assetId)}:${trc}`;
    // The RAW style preset flips the render-intent nibble (1↔2) at the
    // composite — its composited output differs, so the toggle must re-composite
    // (20261016 device finding: without this token the Style switch rendered
    // stale pixels until an unrelated change rebuilt the cache). RAW-only field;
    // undefined (every non-RAW source) hashes to the same token as before.
    if (layer.source.rawStyleOn !== undefined) {
      srcSig += layer.source.rawStyleOn ? ':style1' : ':style0';
    }
  } else if (layer.source.kind === 'solid') {
    // DECLARATIVE SOLID: no asset, no epoch — the working-LINEAR colour tuple
    // IS the pixels. Plain-number JSON is deterministic; any fill edit changes
    // the tuple and re-composites.
    srcSig = `solid:${layer.source.color[0]},${layer.source.color[1]},${layer.source.color[2]},${layer.source.color[3]}`;
  } else {
    // Vector source: no asset epoch — the geometry/colour params ARE the pixels.
    // Signature shape is each renderer's own concern (routed via
    // vectorSourceSig); only the pixel-affecting fields may enter the token.
    srcSig = vectorSourceSig(layer.source);
  }

  // adjustStages are small declarative arrays; JSON is deterministic
  // for these plain-number descriptors and future-proofs the sig. A stage's
  // coverage rings (layer-local geometry, no asset epoch) ride inside it, so a
  // re-confined or re-ordered chain dirties the composite like any edit.
  // `edgeFeathers` is the alpha-edge feather lane (plain σ numbers) — a comma
  // join is deterministic and every feather edit flips the token.
  const adjSig = layer.adjustStages && layer.adjustStages.length ? JSON.stringify(layer.adjustStages) : '-';
  const efSig = layer.edgeFeathers && layer.edgeFeathers.length ? layer.edgeFeathers.join(',') : '-';
  // Effect chain (A8): small declarative descriptors (working-LINEAR colour
  // tuples + a dilation radius), so plain JSON is deterministic. Any param
  // edit, enable/disable flip, or chain append/remove changes this token and
  // re-composites. The token is APPENDED ONLY when effects exist, so every
  // pre-A8 signature string stays byte-identical (no cache-wide invalidation).
  const effSig = layer.effects && layer.effects.length ? `|eff:${JSON.stringify(layer.effects)}` : '';
  const mfltSig = maskedFiltersSig(layer.maskedFilters, opts);

  return [
    `id:${layer.id}`,
    `t:${tSig}`,
    // Explicit content dims size the draw quad whenever `crop` is absent
    // (resolveLayerGeometry: crop dims, else width/height, else texture dims) —
    // they MUST ride the sig: a first frame that raced its own bounding
    // (fresh fast-track draft) bakes a texture-sized quad, and without this
    // token the late-arriving bounding would never invalidate the
    // dot-sized composite (2026-11-12 finding: solid fills rendered as a 1px
    // dot at their top-left corner, cached forever).
    `wh:${layer.width ?? ''},${layer.height ?? ''}`,
    `crop:${crop}`,
    `dpr:${dpr}`,
    `op:${layer.opacity}`,
    `bm:${layer.blendMode}`,
    `cm:${layer.clipMasked ? 1 : 0}`,
    `bmask:${bmaskSig(layer.bmask, opts)}`,
    `vmask:${vmaskSig(layer.vmask)}`,
    `src:${srcSig}`,
    `adj:${adjSig}`,
    `ef:${efSig}`,
  ].join('|') + effSig + mfltSig;
}

/**
 * Compute the composite-cache signature for a Scene. Two Scenes with equal
 * signatures produce a pixel-identical composited texture, so the cached
 * composite can be reused and only the (cheap, camera-dependent) view pass
 * replayed. See module doc for the field inclusion/exclusion rationale.
 */
export function computeCompositeSignature(scene: Scene, opts: CompositeSignatureOptions): string {
  const head = `f:${scene.frame.width}x${scene.frame.height}|wf:${opts.workingFormat}|n:${scene.layers.length}`;
  if (scene.layers.length === 0) return head;
  const body = scene.layers.map((l) => layerSig(l, opts)).join('||');
  return `${head}||${body}`;
}
