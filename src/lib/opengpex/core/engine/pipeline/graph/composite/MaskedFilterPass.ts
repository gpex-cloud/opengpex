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
 * MaskedFilterPass.ts — The pixel-filter stage runner: the MASKED
 * `layer.filters` blur / sharpen / mosaic stages, one at a time, PLUS the
 * MASKLESS whole-layer adjustment blur (dispatched directly, no compose),
 * with a per-stage cross-frame output cache. A Pass class over the SHARED
 * dispatch primitives of `filterDispatch.ts` (context type, windowed
 * transient acquisition, the windowed Gaussian dispatch) — deliberately
 * ORTHOGONAL to the legacy whole-layer executor `FilterPass.ts`: zero imports
 * between the two, so the legacy executor can be deleted at unification
 * without touching this file.
 *
 * LIFETIME: the cross-frame cache is INSTANCE state. Production uses the
 * module singleton `maskedFilterPass` (the builder holds one per process, the
 * same cross-frame discipline as the confinement bake cache); the constructor
 * registers the teardown hook with `engineContentCache`, so engine destroy
 * clears it like every other cross-frame pass cache. Tests construct fresh
 * instances instead.
 *
 * STAGE PIPELINE (per MASKED stage, on frames where its cache cannot serve it)
 * ---------------------------------------------------------------------------
 *   base (upstream output) ──▶ ① windowed Gaussian (blur σ / sharpen's fixed
 *                                 band; mosaic has none) ──▶ ② pointwise
 *   compose through the painted mask into an ROI-sized storage output
 *   ──▶ ③ copyTextureToTexture into the cache slot at the ROI offset.
 *
 * UNMASKED BLUR — DIRECT WHOLE-LAYER OUTPUT (no compose pass)
 * ----------------------------------------------------------
 * A blur stage WITHOUT a painted mask AND WITHOUT a scene coverage shape is
 * the adjustment-blur lane (Phase 1 of the filter-lane retirement). There is
 * no compose pass and no mask to blend through, so the blurred window itself
 * is the stage output:
 *
 *   seedCache (FULL path only, when the window does not already cover the
 *     slot) → dispatchGaussian(HORIZONTAL, PREMULTIPLY_ON_LOAD |
 *     (linear ? SRC_LINEAR : 0)) → dispatchGaussian(VERTICAL,
 *     UNPREMULTIPLY_ON_STORE | SRC_LINEAR) → copyTextureToTexture pong →
 *     cache slot at the window offset.
 *
 * The window is the SAME clamped ROI maths the masked path uses
 * (`computeMaskedFilterRoi` with no mask bounds → the whole content rect;
 * the read window expands it by the kernel reach), the transients are the
 * SAME `acquireFilterTransient` slots, and the H/V flags are the SAME as a
 * masked blur's — so the recorded dispatches are bit-identical to the legacy
 * whole-layer `FilterPass` blur over the same window (pinned by the parity
 * test). The fixed-size invariant holds for every legacy frame: the slot is
 * the base's full (W, H), the window is clamped into it, and pixels OUTSIDE
 * the window keep the seeded base content while pixels INSIDE it carry the
 * premultiplied blur result — alpha is convolved open together with the
 * colour, the legacy whole-layer blur semantics.
 *
 * VECTOR beyondSource EXPANSION — the one gated exception: when the builder
 * sets `allowBeyondSource` (ONLY for a vector layer whose source is the full
 * frame — never a cropped raster fragment), a maskless blur with kernel reach
 * expands its window `reach` texels past every base edge instead of
 * clamping. The output slot/transient IS the expanded window, the first H
 * dispatch reads the base with transparent-zero OOB semantics
 * (`GAUSS_FLAG_SRC_ZERO_OOB`), and the stage result stamps the expansion as
 * `window`, which `run` accumulates across the chain and reports to the
 * builder so the compositor draws the quad over the whole expanded extent.
 * A cropped raster fragment must NEVER expand: transparent-zero OOB only
 * guards the base TEXTURE bounds, not the crop — past the crop lies cut-away
 * source content that would leak into the halo.
 *
 * A blur stage that DOES carry a scene coverage shape is deliberately
 * EXCLUDED from this direct path: its confinement lives in the baked coverage
 * mask, so letting it fall through here would blur the WHOLE layer for one
 * frame — the whole-frame-flash bug the trigger's `!coverage` narrowing
 * exists to prevent.
 *
 * COVERAGE-BEARING BLUR — COMPOSE THROUGH THE BAKED ALPHA WEIGHT
 * -------------------------------------------------------------
 * An adjustment blur confined by a scene shape carries a `coverage` field on
 * the scene stage descriptor (`MaskedFilterStageDesc.coverage` — the
 * layer-local shape snapshot). It composes like a painted-mask stage EXCEPT:
 *   • the weight source is `params.coverageMask.views[ordinal]` — the bake's
 *     view for this stage's running ordinal among the chain's ENABLED
 *     coverage-bearing stages (the bake enumerates the same set, so the
 *     indices cannot drift);
 *   • the compose sets the MASK_ALPHA flag: the bake stores
 *     `vec4(1, 1, 1, coverage)`, so the weight is fetched from the ALPHA
 *     channel (the painted path keeps its untouched `.r` fetch);
 *   • the ROI is the whole content window — the confinement is carried by
 *     the WEIGHT (weight 0 outside the shape composes as pure passthrough),
 *     not by the write rect — the same full-window derivation the maskless
 *     blur uses, with the read window expanded by the kernel reach as ever;
 *   • the mask validity axis appends `cov:${bakeKey}`: a re-bake (shape /
 *     feather / geometry change) rides the SAME mask-only axis and takes the
 *     INCREMENTAL union compose (erasures restore the base), while an
 *     unchanged bake keeps hitting the warm slot with zero dispatches.
 * If `coverageMask` is absent or its views do not cover this stage's ordinal,
 * the stage SKIPS the frame (correct-but-unfiltered — the same posture as an
 * unresolved painted mask), never a whole-layer blur fallback.
 *
 * CACHE POSTURE (unmasked blur): deliberately FULL-or-hit only. The mask axis
 * is the constant `stageMaskKey` value (`'whole'`), so the slot is either
 * exactly current (zero dispatches) or fully re-run (seed + H/V + window
 * copy) — there is no INCREMENTAL union compose without a compose pass. σ
 * rides the stage's params key, and is dispatched RAW: the translator's
 * 1..20 normalization does not apply to adjustment blur.
 *
 * MASKLESS WHOLE-IMAGE STAGES (every category) — COMPOSE THROUGH A WEIGHT-ONE
 * DUMMY MASK
 * -------------------------------------------------------------
 * A stage WITHOUT a painted mask and WITHOUT a coverage shape is the filter
 * panel's whole-image birth (B2 semantics: `mask === undefined` means "act on
 * the entire layer"). Blur keeps its direct lane above; every OTHER category
 * (sharpen / mosaic / noise / vignette / motionBlur) reaches the compose bound
 * to a shared 1x1 opaque-white dummy mask whose fetch phase is staged to cover
 * the whole stage texture (bounds = the texture's layer-local extent, bitmap
 * dims 1x1): every composed texel's normalized offset lands inside the bounds
 * and fetches the single white texel, so the blend weight is exactly 1
 * everywhere and the compose is the pure whole-image filter. The dummy reuses
 * the EXISTING mask binding (binding 3) — no new bind group requirement is
 * introduced (a Dawn module-level trap: any entrypoint referencing a bind
 * group forces every pipeline built from that module to bind it on every
 * draw, so adding one to the shared compose module would poison every masked
 * stage). The mask axis is the constant `'whole'`, so the cache posture is
 * the same FULL-or-hit as the maskless blur: the slot is either exactly
 * current (zero dispatches) or fully re-run (seed + filter + compose + copy).
 *
 * The Gaussian stage records the SHARED windowed H-then-V dispatch
 * (`dispatchGaussian` from `../support/filterDispatch` — the exact primitive the
 * whole-layer chain records), so the masked blur's premultiply/un-premultiply
 * and domain decode cannot drift from the whole-layer filter chain. Sharpen /
 * texture / clarity run the SAME Gaussian at their OWN fixed band
 * (`FILTER_SHARPEN_SIGMA` / `FILTER_TEXTURE_SIGMA` / `FILTER_CLARITY_SIGMA`)
 * and the compose applies the unsharp; mosaic and dehaze have no convolution
 * stage — mosaic's compose derives the block value from the base directly
 * (layer-local anchored, see `maskedFilterCompose.ts`) and dehaze is a pure
 * per-texel veil map.
 *
 * ⚠️ WEBGPU READ/WRITE DISCIPLINE — every dispatch reads one texture set and
 * writes a DISJOINT target; no texture is ever both read and written inside
 * one dispatch (unbindable same-texture read/write, and rgba16float has no
 * read-write storage format):
 *   • seed        reads `base`                     writes cache slot (full surface)
 *   • gaussian H  reads `base`                     writes `ping`
 *   • gaussian V  reads `ping`                     writes `pong`
 *   • compose     reads `base` + `pong` + `mask`   writes ROI-sized `dst`
 *   • copy        reads `dst` (COPY_SRC)           writes cache slot (COPY_DST)
 * The MASKLESS blur path reuses the gaussian rows verbatim and ends in a
 * direct copy of `pong` into the slot (COPY_SRC → COPY_DST, disjoint).
 * The compose reads the UPSTREAM base (never the cache slot) precisely so the
 * slot can be its copy target — this also keeps mosaic's block-centre read on
 * the TRUE base texel (the compose contract), never an already-composed one.
 *
 * FIRST-MISS / INVALIDATION DISCIPLINE (deliberately NOT the legacy quirk)
 * ------------------------------------------------------------------------
 * The legacy whole-layer chain pre-cleared its `isFirst` flag BEFORE the
 * dispatch switch, so its flag-guarded first-dispatch arguments could never
 * fire. This pass's analogous decision — FULL path (cold seed + compose the
 * stage's write rect) vs INCREMENTAL path (compose the union rect) — is a
 * `const` decided ONCE from cache state BEFORE any bookkeeping mutates, and
 * both paths derive their rects from that decision independently. There is no
 * mutable flag reused across the branch, and the first-miss handling is
 * pinned by dedicated tests.
 *
 *   • FULL path (no cache entry, upstream `sourceKey` changed, or dims
 *     changed): the slot is re-seeded with the base — a full-surface pointwise
 *     compose dispatch whose mask fetch is displaced out of bounds, so the
 *     blend weight is exactly 0 everywhere and the store is the decoded base
 *     (`mix(c_src, target, 0) === c_src`). This IS the "copy the full base"
 *     step: resident asset textures carry no COPY_SRC (they are
 *     TEXTURE_BINDING | COPY_DST | RENDER_ATTACHMENT), so copyTextureToTexture
 *     FROM the base would fail validation — the weight-0 compose is the
 *     sanctioned full-surface copy. The compose then runs on the stage's
 *     `writeRoi`; the seed is skipped when that rect already covers the whole
 *     slot (the ROI copy would rewrite every texel anyway).
 *   • INCREMENTAL path (upstream unchanged, only the stage's mask moved or
 *     re-baked): no seed; the compose runs on `union(lastWriteRoi, writeRoi)`
 *     — the union makes erasures truthful (texels the mask vacated recompose
 *     back to the base through their weight-0 fetch) and growth correct. The
 *     Gaussian re-runs over the union's read window so every composed texel
 *     keeps full kernel support. `lastWriteRoi` then tracks the union.
 *
 * STROKE DIRTY-RECT LOCAL PATH (batch 7a — a refinement of the INCREMENTAL
 * path, never a replacement)
 * ---------------------------------------------------------------------------
 * While a retouch stroke paints the mask live, the session publishes a
 * per-frame transient dirty rect (the stamps painted since the previous
 * render consumed one) through a volatile side-channel registry — NEVER
 * through the Scene, the slot key, or any signature. The builder consumes it
 * once per frame and hands it in as `params.strokeDirtyRect`. When every
 * safety gate holds — incremental frame, the stage's mask is a live override
 * key, the record's `fromVersion` is exactly one past the version the slot
 * last composed (`lastLiveVersion`), and its `toVersion` equals this frame's
 * mask version — the compose rect is the scaled, outward-rounded,
 * content-clamped dirty rect instead of the whole union, and the read window
 * is `expandTexelRectClamped(composeRoi, reach)` as always. Mosaic qualifies
 * with reach 0: its block value is a deterministic function of the stage
 * texel (no convolution window), so its local compose needs no read
 * expansion at all.
 * Pointwise compose + full-kernel read window ⇒ the local result is texel-
 * identical to what the union path would have written inside the rect, and
 * the slot's pixels outside it are already current. `lastWriteRoi` still
 * tracks the full union coverage, so any frame whose gates fail falls back to
 * the union path and stays exact. Mathematically paint and erase are the same
 * delta (a weight change inside the touched rect), so erase strokes take the
 * same local path.
 *
 * CACHE KEY AXES
 * --------------
 * Slot key: `${layerId}:mfilter:${instanceId}#${stageIndex}`.
 * `sourceKey` (upstream identity — a change forces the FULL path): the
 * caller-composed upstream key (raster epoch, TRC/gamut domain flags, the
 * adjustStages CONTENT digest, the legacy whole-layer blur/edgeFeather values,
 * base dims) PLUS this stage's own category+params PLUS the PREVIOUS stage's
 * output identity — chained invalidation, so `blur#1 → mosaic#1 → blur#2`
 * re-runs every downstream stage whenever an upstream stage re-ran at all.
 * `maskKey` (mask freshness — a change alone takes the INCREMENTAL path): the
 * resident mask key, its live `version` / committed asset epoch, and its
 * bounds (placement affects both the ROI and the mask fetch phase). A
 * coverage-bearing stage appends `cov:${bakeKey}` to the constant `'whole'`
 * axis, so a coverage re-bake is a mask-only (INCREMENTAL) invalidation.
 *
 * COORDINATES: the stage texture is the upstream base; its texels map into
 * the LAYER-LOCAL PHYSICAL frame (logical × texelsPerLogical) through the
 * pure translation `texOrigin = contentWindowOffset − cropOffset`. Mask
 * bounds arrive in layer-LOCAL LOGICAL px and are scaled into that frame
 * before the ROI maths; the compose fetches the mask through NORMALIZED
 * bounds coordinates (offset in the bounds rect / bounds size), so a painted
 * mask bitmap's own texel density affects only SHARPNESS, never coverage —
 * any density covers exactly its bounds rect. A density-matched 1:1 bitmap
 * (dims == bounds × texelsPerLogical, the paint-session quality guideline)
 * is merely the crispest case, not a correctness requirement. A stage WITHOUT
 * a mask and WITHOUT a coverage shape is a whole-image stage: a maskless blur
 * takes the direct whole-layer output path (see the module header) and every
 * other category composes through the shared weight-one dummy mask (bounds =
 * the whole stage texture, a 1x1 white bitmap — the weight is 1 everywhere).
 * A COVERAGE-bearing stage does reach the compose (through its baked alpha
 * weight); see the coverage section in this header.
 *
 * INTERACTIVE BLUR PREVIEW MODE (batch 7c + the Phase 1 stage-targeted tail)
 * ----------------------------------------
 * While a global-recalc slider drags (`params.preview` — set by the builder
 * from the volatile drag flag, never from Scene data), the layer's chain runs
 * at a REDUCED base (the builder downsampled the prepared source; every rect
 * and density parameter arrives already in preview-texel terms) and every
 * enabled stage reruns from scratch with frame-transient stand-ins instead of
 * the cross-frame cache: no slot is acquired, written, or registered, the
 * sweep behaves as if the layer paused, and the stage output is the transient
 * itself (dying with the frame's scratch release). The exact release write
 * gives every stage a new params key, so the next frame misses the cache and
 * re-runs 1:1 into the resident slots — the low-resolution frames never
 * pollute them. The 7a stroke dirty-rect local path is structurally
 * unreachable in preview (it requires a warm incremental slot), so retouch
 * strokes keep their exact 1:1 local increments regardless of the drag flag.
 *
 * STAGE-TARGETED PREVIEW TAIL (Phase 1 — `liveStageInstanceId`): a filter
 * dial drag names the exact stage whose dial moved, and the builder then
 * hands the chain a FULL-RESOLUTION base. The run loop keeps a per-chain
 * cache mode: stages UPSTREAM of the first miss keep their exact 1:1 cache
 * semantics (hits are reused and claimed in touchedSlots — zero dispatches
 * for untouched upstream), and the first miss — or the dragged stage itself —
 * starts the TAIL: the current 1:1 upstream is reduced once (cross-frame
 * cached per upstream key + reduced dims, so a stable drag never re-runs the
 * reduction) and every stage from there on runs the legacy preview posture
 * over the reduced base (descriptors re-expressed via the shared
 * `scaleFilterParams`). The tail's stages never write resident slots, so the
 * release frame naturally re-runs them 1:1 while the untouched upstream
 * keeps serving warm slots.
 *
 * CACHE LIFETIME: owned exact-size textures (never pooled — the pool does not
 * preserve content across frames), swept once per frame by the builder for
 * slots the frame did not touch, registered with `engineContentCache` so
 * engine teardown destroys everything.
 *
 * @module core/engine/pipeline/graph/composite/MaskedFilterPass
 */

import type { FilterStrokeRect } from '@opengpex/editor/core/types';
import type {
  MaskedFilterStageDesc,
  MaskedFilterStageCoverage,
} from '../../scene/Scene';
import { isFilterMaskLiveKey } from '../../scene/translators/filters';
import type { PipelineCache } from '@opengpex/editor/core/engine/gpu/resources/PipelineCache';
import type { BufferRing } from '@opengpex/editor/core/engine/gpu/resources/BufferRing';
import type { TexturePool } from '@opengpex/editor/core/engine/gpu/resources/TexturePool';
import type { TransientDesc } from '@opengpex/editor/core/engine/gpu/resources/TransientCache';
import { LayerTexture } from '@opengpex/editor/core/engine/gpu/resources/LayerTexture';
import { GPUTextureUsage } from '@opengpex/editor/core/engine/gpu/constants';
import { engineContentCache } from '@opengpex/editor/core/engine/gpu/resources/EngineContentCache';
import {
  GAUSS_AXIS_HORIZONTAL,
  GAUSS_AXIS_VERTICAL,
  GAUSS_FLAG_PREMULTIPLY_ON_LOAD,
  GAUSS_FLAG_SRC_LINEAR,
  GAUSS_FLAG_SRC_ZERO_OOB,
  GAUSS_FLAG_UNPREMULTIPLY_ON_STORE,
  gaussianKernelRadius,
} from '@opengpex/editor/core/engine/gpu/shaders/gaussian';
import {
  MASKED_FILTER_COMPOSE_MODE_BLUR,
  MASKED_FILTER_COMPOSE_MODE_BURN,
  MASKED_FILTER_COMPOSE_MODE_CLARITY,
  MASKED_FILTER_COMPOSE_MODE_DEHAZE,
  MASKED_FILTER_COMPOSE_MODE_DODGE,
  MASKED_FILTER_COMPOSE_MODE_MOSAIC,
  MASKED_FILTER_COMPOSE_MODE_MOTION_BLUR,
  MASKED_FILTER_COMPOSE_MODE_NOISE,
  MASKED_FILTER_COMPOSE_MODE_FILM_GRAIN,
  MASKED_FILTER_COMPOSE_MODE_RED_EYE,
  MASKED_FILTER_COMPOSE_MODE_SHARPEN,
  MASKED_FILTER_COMPOSE_MODE_SPONGE,
  MASKED_FILTER_COMPOSE_MODE_TEXTURE,
  MASKED_FILTER_COMPOSE_MODE_VIGNETTE,
  MASKED_FILTER_COMPOSE_UNIFORM_BUFFER_SIZE,
  MASKED_FILTER_COMPOSE_WORKGROUP,
  FILTER_CLARITY_SIGMA,
  FILTER_SHARPEN_SIGMA,
  FILTER_TEXTURE_SIGMA,
  filmGrainCellPx,
  filterNoiseSeedFromInstanceId,
  packMaskedFilterComposeUniform,
  spongeModeToCode,
  tonalRangeToCode,
  type MaskedFilterComposeUniformParams,
} from '@opengpex/editor/core/engine/gpu/shaders/maskedFilterCompose';
import {
  computeMaskedFilterRoi,
  expandTexelRectEdgesClamped,
  filterStageReachEdgesTexels,
  unionTexelRect,
  type TexelRect,
} from '../build/support/maskedFilterRoi';
// Neutral shared primitives — NEVER `./FilterPass` (the orthogonality
// invariant; pinned by a source-analysis test). The context type lives HERE:
// this Pass declares the render facilities it reads in its own interface and
// satisfies the dispatch primitives' parameter shapes by structural typing.
import {
  acquireFilterTransient,
  dispatchGaussian,
  downsampleForFilterPreview,
  type FilterWindow,
} from '../support/filterDispatch';
import {
  DEFAULT_TEXEL_BUDGET,
  FAST_DOWNSAMPLING,
  resolveDownscaleFactor,
} from '../support/downsampleFactor';
import { scaleFilterParams } from '@opengpex/editor/core/layer/filters';
import type { FilterCategory, LayerFilterParams } from '@opengpex/editor/core/types';

/**
 * The render-facilities context THIS Pass reads — owned by this file, satisfied
 * structurally by the caller's context object (never by an import from
 * `FilterPass.ts`: the two executors must stay orthogonal). The field set is
 * exactly what the stage chain touches: the four GPU facilities (device and
 * pipeline cache directly, buffer ring for uniforms, the texture pool for the
 * windowed stage transients), the negotiated working format, the post-submit
 * release scratch, and the optional engine-owned resident-transient provider
 * that oversized stage transients reuse. Callers that also drive
 * `FilterPass` / the effect passes forward the same object — those passes
 * declare their own (same-shaped) interfaces.
 */
export interface MaskedFilterPassContext {
  readonly device: GPUDevice;
  readonly pipelineCache: PipelineCache;
  readonly bufferRing: BufferRing;
  readonly texturePool: TexturePool;
  /** Storage format for the transients — the negotiated working format. */
  readonly workingFormat: 'rgba16float' | 'rgba32float';
  /** Transients are appended here; the caller releases them after submit. */
  readonly scratch: GPUTexture[];
  /**
   * Engine-owned resident-transient provider (render path only; undefined on
   * export). Oversized transients that bypass the POT pool reuse resident slots
   * through it instead of churning `createTexture` every frame.
   */
  readonly acquireResidentTransient?: (
    key: string,
    desc: TransientDesc,
  ) => GPUTexture;
}

/** Usage of one per-stage cache slot: sampled downstream, compose-written, copy-target. */
const MASKED_FILTER_CACHE_USAGE =
  GPUTextureUsage.TEXTURE_BINDING |
  GPUTextureUsage.STORAGE_BINDING |
  GPUTextureUsage.COPY_DST;

/** Usage of the ROI-sized compose output transient. */
const MASKED_FILTER_ROI_USAGE =
  GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC;

/**
 * The cache slot key of one masked filter stage — exported so tests and the
 * sweep guard agree on the namespace byte-for-byte.
 */
export function maskedFilterStageCacheKey(
  layerId: string,
  instanceId: string,
  stageIndex: number,
): string {
  return `${layerId}:mfilter:${instanceId}#${stageIndex}`;
}

/** One cross-frame cache slot: the stage's composed output + its validity keys. */
interface MaskedFilterCacheEntry {
  /** Full validity key (`sourceKey` + `maskKey`) recorded at last compose. */
  key: string;
  /** Upstream identity part alone (decides FULL vs INCREMENTAL). */
  sourceKey: string;
  width: number;
  height: number;
  /** The composed output — straight LINEAR, full base extent. */
  output: GPUTexture;
  /** Cached view of {@link output} (one view per slot, never per dispatch). */
  view: GPUTextureView;
  /** Rect the slot currently holds composed pixels in (slot texels). */
  lastWriteRoi: TexelRect;
  /**
   * The live override `version` the slot last composed (present only while a
   * live-key mask drove the slot). The stroke dirty-rect local path checks its
   * `fromVersion` against this to prove the rect is a COMPLETE delta of every
   * stamp the slot has not yet seen; `undefined` (committed mask / fresh slot)
   * disqualifies the local path.
   */
  lastLiveVersion?: number;
  /**
   * PREVIEW MODE ONLY: the frame-transient the entry is backed by (a
   * cross-frame cache entry never carries this). The stage result hands it to
   * the caller verbatim — its POT-allocated metadata is the truthful wrap, and
   * it dies with the frame's scratch release.
   */
  previewTexture?: LayerTexture;
}

/** The per-pass cross-frame cache: one output slot per stage. */
class MaskedFilterCache {
  private device: GPUDevice | null = null;
  private readonly entries = new Map<string, MaskedFilterCacheEntry>();

  private disposeAll(): void {
    for (const entry of this.entries.values()) entry.output.destroy();
    this.entries.clear();
  }

  /** Device-aware entry lookup (a device change invalidates every texture). */
  get(slotKey: string, device: GPUDevice): MaskedFilterCacheEntry | undefined {
    if (this.device !== device) this.disposeAll();
    this.device = device;
    return this.entries.get(slotKey);
  }

  set(slotKey: string, entry: MaskedFilterCacheEntry): void {
    const prev = this.entries.get(slotKey);
    if (prev && prev !== entry) prev.output.destroy();
    this.entries.set(slotKey, entry);
  }

  /** Destroy every entry whose slot key is not in `seen` this frame. */
  sweep(seen: ReadonlySet<string>): void {
    for (const [slotKey, entry] of this.entries) {
      if (!seen.has(slotKey)) {
        entry.output.destroy();
        this.entries.delete(slotKey);
      }
    }
  }

  /** Teardown seam (engine destroy / device change). */
  clear(): void {
    this.disposeAll();
    this.device = null;
  }
}

/**
 * One cross-frame STAGE-TARGETED tail-start downsample (the G1 cache slot):
 * the reduced upstream texture + the validity key it was reduced for. Owned
 * exact-size texture (never pooled — the pool does not preserve content
 * across frames), swept with the stage slots on the once-per-frame sweep.
 */
interface PreviewDownsampleEntry {
  /** Full validity key (`layerId|chained upstream key|previewW x previewH`). */
  key: string;
  width: number;
  height: number;
  texture: GPUTexture;
  view: GPUTextureView;
}

/**
 * The expansion window a maskless blur stage (or the whole chain) stamps on
 * its result when the gated `beyondSource` expansion ran: the output texture
 * extends past its INPUT texture's bounds, and `x`/`y` are the input texel
 * coordinates the output's texel (0,0) anchors at (negative when the window
 * reaches past the input's top-left edge). The kernel reach is symmetric, so
 * the window grows equally on all four sides around the input's full extent.
 */
/** Result of running one layer's masked-filter stage chain. */
export interface MaskedFilterChainResult {
  /** The final stage texture (a cache slot, or `base` when nothing ran). */
  readonly texture: LayerTexture;
  /** True when the output holds LINEAR light (any cache slot is linear). */
  readonly outputIsLinear: boolean;
  /**
   * Identity of the chain's output — the builder folds it into the composite
   * signature axis and any downstream consumer's validity key, so a re-run
   * anywhere in the chain invalidates everything downstream.
   */
  readonly chainOutputKey: string;
  /**
   * The final texture's window relative to the chain's INPUT `base`, in base
   * texels — present only when a maskless blur took the gated beyondSource
   * expansion (the accumulated origin of every expanding stage). The builder
   * converts it to logical px and composes the downstream content window, so
   * the compositor draws the quad over the expanded extent (the blur halo
   * outside the content edges is real visible output).
   */
  readonly window?: FilterWindow;
  /**
   * The reduction the Pass itself applied at the STAGE-TARGETED preview tail
   * start (Phase 1): absent (≈ 1) when the chain output is full resolution —
   * every stage served from its resident slot, or the whole-chain preview
   * whose reduction the CALLER (the builder) owns. When the tail ran a
   * reduction, the final texture holds tail texels and the builder must
   * stamp this scale on the re-registered source (preview density
   * downstream, never upsampled). Also folds into the `window` contract
   * above: a tail-frame window is reported in CHAIN-BASE texels (the tail
   * offsets pre-multiplied by this scale), so the builder's logical
   * conversion is scale-agnostic.
   */
  readonly previewScale?: number;
}

/** Parameters of one layer's masked-filter chain run (see the module header). */
export interface MaskedFilterChainParams {
  /** The host layer (slot keys are namespaced by its id). */
  readonly layerId: string;
  readonly stages: readonly MaskedFilterStageDesc[];
  /** The upstream prepared texture this chain reads from. */
  readonly base: LayerTexture;
  /** Does `base` already hold LINEAR light? */
  readonly baseIsLinear: boolean;
  /** Visible content rect in BASE texels (ROI clip). Absent = full texture. */
  readonly contentRectInBase?: TexelRect;
  /** Base texel (0,0) in the LAYER-LOCAL PHYSICAL frame (translation only). */
  readonly texOriginX: number;
  readonly texOriginY: number;
  /** Base texels per layer-LOGICAL px (dpr for raster; transient density for vector). */
  readonly texelsPerLogical: number;
  /**
   * Upstream validity key — raster epoch, TRC/gamut domain flags, the
   * adjustStages CONTENT digest, the legacy whole-layer blur/edgeFeather
   * values and the base dims. Composed by the caller (it owns the
   * prepared-source identity); the runner appends per-stage params and chains
   * stage outputs.
   */
  readonly upstreamSourceKey: string;
  /** Resident texture registry (mask bitmaps uploaded by the assembler). */
  readonly assets: ReadonlyMap<string, LayerTexture>;
  /** Committed-mask freshness (live overrides carry their own `version`). */
  readonly getAssetEpoch?: (assetId: string) => number;
  /**
   * Set the builder accumulates across the frame for the final sweep. The
   * runner adds every slot key it consulted; absent → no tracking (tests).
   */
  readonly touchedSlots?: Set<string>;
  /**
   * Baked blur-coverage masks for the chain's coverage-bearing stages (the
   * adjustment blurs confined by a scene shape), one view per coverage-bearing
   * stage in RUNNING order (enabled stages, declaration order — the same
   * enumeration the bake sweep uses, so the indices cannot drift; disabled or
   * non-coverage stages consume no slot). Absent or short → the uncovered
   * stage skips its frame (correct-but-unfiltered), never a whole-layer blur
   * fallback. `bounds` is ALREADY in layer-local PHYSICAL texels (the caller
   * has done the logical→physical scaling, so the Pass uses it verbatim);
   * `dims` is the bake bitmap's texel size (the normalized fetch's density).
   */
  readonly coverageMask?: {
    readonly views: readonly GPUTextureView[];
    readonly bounds: TexelRect;
    readonly dims: { readonly w: number; readonly h: number };
    readonly bakeKey: string;
  };
  /**
   * The live stroke's per-frame transient dirty rect (batch 7a), consumed
   * from the volatile side-channel registry by the builder — the union of
   * the stamps painted SINCE the last render consumed a record, in
   * LAYER-LOCAL LOGICAL px, with the facade-issued `from`/`to` override
   * versions it covers. Present only on a frame whose scene carries a live
   * mid-stroke filter mask. NEVER part of the scene, the slot key, or any
   * signature: it only steers WHICH rect this frame composes. The Pass uses
   * it when every safety gate holds (incremental frame, live-key mask,
   * version chain contiguous with the slot's last composed version); any
   * failed gate — or its absence — takes the existing
   * `union(lastWriteRoi, writeRoi)` path unchanged. `bounds` is a per-frame
   * snapshot: stale records are harmless (the version gates reject them).
   */
  readonly strokeDirtyRect?: FilterStrokeRect;
  /**
   * INTERACTIVE BLUR PREVIEW (batch 7c): the layer's chain runs this frame as
   * a slider-drag preview at a REDUCED base (the builder has already
   * downsampled the source — every rect/density parameter arrives already in
   * preview-texel terms). Set by the builder from the volatile drag flag;
   * never derived from Scene data.
   *
   * Preview mode reruns EVERY enabled stage from scratch (FULL path) with
   * frame-transient stand-ins instead of the cross-frame cache:
   *   • NO cache slot is acquired, written, or registered — `touchedSlots`
   *     stays free of this layer's keys, so the sweep behaves as if the layer
   *     paused, and the release frame (exact value → new stage params key)
   *     naturally misses and re-runs 1:1 into the resident slots;
   *   • the 7a stroke dirty-rect local path is structurally unreachable
   *     (it requires a warm `!fullRun` slot, and preview never consults the
   *     cache) — retouch strokes stay exact 1:1 local increments;
   *   • the stage output is the transient itself (its POT metadata is the
   *     truthful wrap) and dies with the frame's scratch release.
   */
  readonly preview?: boolean;
  /**
   * STAGE-TARGETED PREVIEW TAIL (Phase 1): the id of the filter instance
   * CURRENTLY BEING EDITED — the volatile payload's `liveInstanceId`,
   * forwarded by the builder ONLY when the drag flag names this layer AND
   * carries a live instance. NOT a preview property: it names the live-edit
   * target itself. Its presence switches the chain from the legacy
   * whole-chain preview to the stage-targeted discipline:
   *   • stages UPSTREAM of the first miss keep consulting and REUSING their
   *     resident 1:1 cache slots (zero dispatches, claimed in touchedSlots);
   *   • the first miss — or the edited stage itself, even on a key hit —
   *     starts the preview TAIL: the pass reduces the current 1:1 upstream
   *     ONCE (cached, see `previewTexelBudget`) and every stage from there on
   *     runs on frame transients, never touching the resident cache.
   * Absent → the legacy whole-chain preview (the builder has already reduced
   * the base; every stage reruns from scratch — the batch-7c posture).
   */
  readonly liveStageInstanceId?: string;
  /**
   * The frame's preview texel budget (hints.filterPreviewTexelBudget) for the
   * tail-start reduction. Read ONLY when `liveStageInstanceId` is set;
   * absent → DEFAULT_TEXEL_BUDGET (the same fallback the whole-chain DS uses).
   */
  readonly previewTexelBudget?: number;
  /**
   * PREVIEW-TRANSIENT-ONLY posture: run the WHOLE chain in the tail posture
   * (frame transients, no slot reads or writes) even though the caller did
   * not reduce the base. Set by the filter preview window's render (Phase
   * 4): the window shares this Pass's cross-frame cache with the main canvas
   * and runs at its own crop dims — writing slots sized to its crop would
   * evict/churn the main canvas's full-resolution slots every gesture. The
   * release frame (main canvas) re-runs 1:1 into its own slots as ever.
   */
  readonly previewTransientOnly?: boolean;
  /**
   * The grain REFERENCE FRAME for the filmGrain stages of this chain: the
   * dims, in TARGET TEXELS, that the frame-relative `filmGrain.size`
   * resolves against (see filmGrainCellPx's reference-frame contract).
   * Present ONLY on a render whose target is a 1:1 CROP of the release
   * frame — the filter preview window — where the target texel IS a release
   * texel but the target's short edge is not the release frame's. Absent →
   * the target's own dims (every existing path, zero behavior change).
   */
  readonly grainReferenceDims?: { readonly w: number; readonly h: number };
  /**
   * Gate for the maskless blur's beyondSource window expansion: when true, a
   * blur with kernel reach grows its window past every base edge (negative
   * origin, `GAUSS_FLAG_SRC_ZERO_OOB` on the first H dispatch) so the halo is
   * NOT cut at the base texture's bounds. The vector-only gate lives in the
   * builder (`layer.source.kind === 'vector' && !!layer.crop`) and must stay
   * FALSE for cropped raster fragments sharing a larger source asset: the
   * transparent-zero OOB flag only guards the base TEXTURE bounds, not the
   * crop, so an expanded window would sample past the crop and leak cut-away
   * background pixels into the halo. Full-frame rasters keep the clamped
   * legacy behaviour too.
   */
  readonly allowBeyondSource?: boolean;
}

/**
 * The spatial-coverage shape of an adjustment blur stage — defined on the
 * scene stage descriptor (`MaskedFilterStageDesc.coverage` in `Scene.ts`)
 * and re-exported here so the bake arm's structural typing
 * (`prepareConfinedSources.ts`'s `CoverageBearingStage`) keeps one name for
 * the shape.
 */
export type { MaskedFilterStageCoverage };

/**
 * The SHARED coverage-weight predicate — the single source of truth for
 * WHICH masked-filter stages carry a baked coverage weight, consumed by
 * every side that must enumerate the SAME set in the SAME order:
 *   • this Pass (`coverageStageOrdinal` — the index into
 *     `coverageMask.views`);
 *   • the bake arm in `prepareMaskedFilterCoverage.ts` (which array layer
 *     each stage's shape bakes into, and how many views the layer gets);
 *   • the scene translators (`adjustments.ts` for the blur lane,
 *     `translators/filters.ts` for gradient-bearing business instances)
 *     deciding which stage carries the scene `coverage` field at all.
 *
 * CATEGORY-AGNOSTIC since the gradient batch: the compose's weight-source
 * branch keys on `stage.coverage` alone, so a gradient-confined sharpen /
 * mosaic / noise / vignette / motionBlur stage consumes a bake slot exactly
 * like an adjustment-blur stage. Sharing the predicate is what makes the
 * indices unable to drift: a disabled stage or a coverage with no term
 * consumes no view slot on the Pass side and no array layer on the bake side
 * alike.
 *
 * (The former name, `isConfinedBlurStage`, described the enumeration's
 * historical blur-only population — a gradient-bearing business instance of
 * ANY category now joins the same views array.)
 */
export function isCoverageWeightStage(
  stage: MaskedFilterStageDesc,
): stage is MaskedFilterStageDesc & { readonly coverage: MaskedFilterStageCoverage } {
  if (!stage.enabled) return false;
  const coverage = stage.coverage;
  // A coverage CONFINES when it carries at least one term: polygon rings or
  // a parametric gradient (the bake multiplies whatever terms are present).
  // It is the exact "has at least one term" condition the shared translator
  // extraction emits a coverage under, so the two enumerations cannot drift.
  return coverage !== undefined
    && ((coverage.rings?.length ?? 0) > 0 || coverage.gradient !== undefined);
}

/**
 * The running ordinal of the stage at `stageIndex` among the chain's ENABLED
 * coverage-bearing stages (declaration order) — the index into
 * `coverageMask.views`. The bake enumerates the SAME shared predicate
 * ({@link isCoverageWeightStage}), so a disabled or non-coverage stage
 * between two coverage stages consumes no view slot and the indices stay
 * aligned.
 */
function coverageStageOrdinal(
  stages: readonly MaskedFilterStageDesc[],
  stageIndex: number,
): number {
  let ordinal = 0;
  for (let i = 0; i < stageIndex; i++) {
    if (isCoverageWeightStage(stages[i])) ordinal++;
  }
  return ordinal;
}

/**
 * The mask freshness + placement part of a stage's validity key. A MASKLESS
 * stage (the direct whole-layer blur, or any whole-image composed stage)
 * carries the CONSTANT `'whole'`: the axis never changes, so its slot only
 * invalidates through `sourceKey` (stage params / upstream identity) — the
 * FULL-or-hit posture both maskless lanes share.
 */
function stageMaskKey(stage: MaskedFilterStageDesc, epoch: number): string {
  const mask = stage.mask;
  if (!mask) return 'whole';
  const b = mask.bounds;
  const freshness = mask.version !== undefined ? `v${mask.version}` : `e${epoch}`;
  return `${mask.assetId}:${freshness}:${b.x},${b.y},${b.w},${b.h}`;
}

/** The stage's own parameters part of its `sourceKey`. */
function stageParamsKey(stage: MaskedFilterStageDesc): string {
  return `${stage.category}:${JSON.stringify(stage.params)}`;
}

/** The compose `mode` selector for one stage category. */
function stageCategoryMode(stage: MaskedFilterStageDesc): number {
  if (stage.category === 'sharpen') return MASKED_FILTER_COMPOSE_MODE_SHARPEN;
  if (stage.category === 'mosaic') return MASKED_FILTER_COMPOSE_MODE_MOSAIC;
  if (stage.category === 'noise') return MASKED_FILTER_COMPOSE_MODE_NOISE;
  if (stage.category === 'filmGrain') return MASKED_FILTER_COMPOSE_MODE_FILM_GRAIN;
  if (stage.category === 'vignette') return MASKED_FILTER_COMPOSE_MODE_VIGNETTE;
  if (stage.category === 'motionBlur') return MASKED_FILTER_COMPOSE_MODE_MOTION_BLUR;
  if (stage.category === 'texture') return MASKED_FILTER_COMPOSE_MODE_TEXTURE;
  if (stage.category === 'clarity') return MASKED_FILTER_COMPOSE_MODE_CLARITY;
  if (stage.category === 'dehaze') return MASKED_FILTER_COMPOSE_MODE_DEHAZE;
  if (stage.category === 'dodge') return MASKED_FILTER_COMPOSE_MODE_DODGE;
  if (stage.category === 'burn') return MASKED_FILTER_COMPOSE_MODE_BURN;
  if (stage.category === 'sponge') return MASKED_FILTER_COMPOSE_MODE_SPONGE;
  if (stage.category === 'redEye') return MASKED_FILTER_COMPOSE_MODE_RED_EYE;
  return MASKED_FILTER_COMPOSE_MODE_BLUR;
}

/** True for the modes whose filtered stage is the windowed Gaussian. */
function stageUsesGaussian(mode: number): boolean {
  return (
    mode === MASKED_FILTER_COMPOSE_MODE_BLUR ||
    mode === MASKED_FILTER_COMPOSE_MODE_SHARPEN ||
    mode === MASKED_FILTER_COMPOSE_MODE_TEXTURE ||
    mode === MASKED_FILTER_COMPOSE_MODE_CLARITY
  );
}

/** Defensive numeric read with a fallback (translator params are normalized; this guards a degenerate payload). */
function stageParamNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * The mode-specific aux payload of one stage — the values packed into the
 * compose uniform's aux0..aux3 slots. The translator guarantees normalized
 * params, so the clamps here are defensive only. Units follow the blur
 * sigma convention: `motionBlur.distance` rides the pipeline in base-texel
 * units exactly like `blur.sigma` (raw dispatch, the preview path owns any
 * grid scaling).
 */
function stageAuxPayload(
  stage: MaskedFilterStageDesc,
  texW: number,
  texH: number,
  grainReferenceDims?: { readonly w: number; readonly h: number },
): Pick<
  MaskedFilterComposeUniformParams,
  'aux0' | 'aux1' | 'aux2' | 'aux3Seed' | 'vignetteOffsetX' | 'vignetteOffsetY' | 'vignetteRoundness'
> {
  if (stage.category === 'noise') {
    const raw = stage.params as {
      readonly amount?: number;
      readonly monochrome?: boolean;
      readonly distribution?: string;
      readonly seed?: number;
    };
    // User seed mixing: 0/AUTO keeps the instance-derived seed (the legacy
    // behaviour — the same instance regenerates the identical pattern every
    // frame); a non-zero user seed is hashed with the instance seed so two
    // instances sharing one user seed still differ, while each stays
    // deterministic.
    const userSeed = Math.floor(stageParamNumber(raw.seed, 0));
    const instanceSeed = filterNoiseSeedFromInstanceId(stage.instanceId);
    const aux3Seed =
      userSeed === 0
        ? instanceSeed
        : (Math.imul(userSeed, 0x9e3779b1) ^ instanceSeed) >>> 0;
    return {
      aux0: Math.min(1, Math.max(0, stageParamNumber(raw.amount, 0) / 100)),
      aux1: raw.monochrome === false ? 0 : 1,
      // Distribution selector (0 uniform / 1 gaussian) — the slot the
      // minimal set left empty.
      aux2: raw.distribution === 'gaussian' ? 1 : 0,
      aux3Seed,
    };
  }
  if (stage.category === 'filmGrain') {
    const raw = stage.params as {
      readonly amount?: number;
      readonly size?: number;
      readonly roughness?: number;
      readonly seed?: number;
    };
    // Same user-seed mixing as the noise filter (0 = AUTO keeps the
    // instance-derived seed; non-zero hashes in) so the two grain
    // categories stay deterministic in the identical way.
    const userSeed = Math.floor(stageParamNumber(raw.seed, 0));
    const instanceSeed = filterNoiseSeedFromInstanceId(stage.instanceId);
    const aux3Seed =
      userSeed === 0
        ? instanceSeed
        : (Math.imul(userSeed, 0x9e3779b1) ^ instanceSeed) >>> 0;
    return {
      aux0: Math.min(1, Math.max(0, stageParamNumber(raw.amount, 0) / 100)),
      // The grain's frame-relative size resolves against the caller-declared
      // reference frame when the target is a 1:1 CROP of the release render
      // (the filter preview window) — see filmGrainCellPx's reference-frame
      // contract. Undefined → the target's own dims (every existing path).
      aux1: filmGrainCellPx(
        stageParamNumber(raw.size, 2),
        texW,
        texH,
        grainReferenceDims?.w ?? texW,
        grainReferenceDims?.h ?? texH,
      ),
      aux2: Math.min(1, Math.max(0, stageParamNumber(raw.roughness, 50) / 100)),
      aux3Seed,
    };
  }
  if (stage.category === 'vignette') {
    const raw = stage.params as {
      readonly amount?: number;
      readonly midpoint?: number;
      readonly feather?: number;
      readonly offsetX?: number;
      readonly offsetY?: number;
      readonly roundness?: number;
    };
    return {
      aux0: Math.min(1, Math.max(-1, stageParamNumber(raw.amount, 0) / 100)),
      aux1: Math.min(1, Math.max(0, stageParamNumber(raw.midpoint, 50) / 100)),
      aux2: Math.min(1, Math.max(0, stageParamNumber(raw.feather, 50) / 100)),
      // Centre offset, percent -100..100 -> normalized -0.5..0.5 per axis;
      // shape roundness percent 0..100 -> normalized 0..1. Both ride the
      // dedicated named uniforms (the aux slots are full for this mode).
      vignetteOffsetX: Math.min(0.5, Math.max(-0.5, stageParamNumber(raw.offsetX, 0) / 200)),
      vignetteOffsetY: Math.min(0.5, Math.max(-0.5, stageParamNumber(raw.offsetY, 0) / 200)),
      vignetteRoundness: Math.min(1, Math.max(0, stageParamNumber(raw.roundness, 0) / 100)),
    };
  }
  if (stage.category === 'motionBlur') {
    const raw = stage.params as { readonly angle?: number; readonly distance?: number };
    const angleDeg = stageParamNumber(raw.angle, 0);
    const rad = (angleDeg * Math.PI) / 180;
    // PS alignment (2026-12-22 re-adjudication): the user-facing distance is
    // the TOTAL trail length (kernel length = distance + 1), so the kernel's
    // inner radius — what the shader samples around the center texel — is
    // HALF of it. The ROI reach pads (maskedFilterRoi) project the same
    // halved radius; this aux2 slot is the only other consumer.
    const radius = Math.min(120, Math.max(0, stageParamNumber(raw.distance, 0))) / 2;
    // Screen Y-down coordinates: the PS counterclockwise dial means the
    // direction's y component is -sin (45 degrees trails along the "/"
    // diagonal, up-right to down-left), NOT +sin (which would mirror the
    // streak into "\").
    return {
      aux0: Math.cos(rad),
      aux1: -Math.sin(rad),
      aux2: radius,
    };
  }
  if (stage.category === 'dehaze') {
    const raw = stage.params as { readonly amount?: number };
    // Normalized signed veil amount: positive DEHAZES, negative adds haze,
    // 0 is the shader's short-circuit identity.
    return {
      aux0: Math.min(1, Math.max(-1, stageParamNumber(raw.amount, 0) / 100)),
    };
  }
  if (stage.category === 'dodge' || stage.category === 'burn') {
    const raw = stage.params as {
      readonly exposure?: number;
      readonly range?: string;
      readonly protectTones?: boolean;
    };
    return {
      aux0: Math.min(1, Math.max(0, stageParamNumber(raw.exposure, 0) / 100)),
      aux1: tonalRangeToCode(raw.range),
      aux2: raw.protectTones === false ? 0 : 1,
    };
  }
  if (stage.category === 'sponge') {
    const raw = stage.params as {
      readonly flow?: number;
      readonly mode?: string;
      readonly vibrance?: boolean;
    };
    return {
      aux0: Math.min(1, Math.max(0, stageParamNumber(raw.flow, 0) / 100)),
      aux1: spongeModeToCode(raw.mode),
      aux2: raw.vibrance === false ? 0 : 1,
    };
  }
  if (stage.category === 'redEye') {
    const raw = stage.params as { readonly darken?: number; readonly sensitivity?: number };
    return {
      aux0: Math.min(1, Math.max(0, stageParamNumber(raw.darken, 0) / 100)),
      aux1: Math.min(1, Math.max(0, stageParamNumber(raw.sensitivity, 50) / 100)),
    };
  }
  return {};
}

/** Per-stage outcome (`undefined` = the stage passed through untouched). */
interface StageOutcome {
  readonly texture: LayerTexture;
  /** `sourceKey + maskKey` — everything that decides the stage's pixels. */
  readonly validityKey: string;
  /**
   * The stage texture's window relative to THIS stage's input `current`, in
   * its texels — stamped only by a maskless blur that took the gated
   * beyondSource expansion. `run` accumulates these across the chain.
   */
  readonly window?: FilterWindow;
}

/**
 * Lead-mode probe result: the stage MISSED its resident 1:1 slot (or IS the
 * dragged stage) — `run` must start the preview tail HERE. The stage itself
 * did not run; `run` re-invokes it in tail mode after the tail-start
 * reduction.
 */
interface EnterTailOutcome {
  readonly enterTail: true;
}

/** What one `runStage` invocation returns. */
type StageRunResult = StageOutcome | EnterTailOutcome | undefined;

/**
 * The per-stage cache discipline `run` threads through `runStage`:
 *   • `'exact'` — the legacy 1:1 semantics (no drag): the stage consults its
 *     resident slot, re-runs into it when invalid, and claims it.
 *   • `'lead'` — a stage-targeted drag BEFORE the tail: identical to 'exact'
 *     except a miss (or the dragged stage itself) returns the ENTER-TAIL
 *     sentinel instead of running — `run` transitions to 'tail' and re-runs.
 *   • `'tail'` — from the transition on: the legacy preview posture — no slot
 *     reads or writes, frame-transient stand-ins, full re-runs.
 */
type StageCacheMode = 'exact' | 'lead' | 'tail';

/**
 * Scale a texel rect DOWN by `factor` (the preview reduction) with OUTWARD
 * rounding — floor the origin, ceil the extent — so no content texel is
 * clipped by the integer rect maths. The same outward treatment the builder's
 * whole-chain preview applies to the content rects (prepareMaskedFilterSources'
 * `scaleRectDown`); duplicated here so the tail re-expression stays inside the
 * Pass. A `factor` of 1 round-trips integer rects bit-exactly.
 */
function scaleRectDown(
  rect: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
  factor: number,
): { x: number; y: number; w: number; h: number } {
  return {
    x: Math.floor(rect.x / factor),
    y: Math.floor(rect.y / factor),
    w: Math.max(1, Math.ceil(rect.w / factor)),
    h: Math.max(1, Math.ceil(rect.h / factor)),
  };
}

/**
 * Does this layer need the MASKED pixel-filter channel at all?
 *
 * This channel's gate, mirroring the retired whole-layer chain's
 * effectiveness gate: false when the translated stage
 * list is absent or empty, otherwise true when at least one stage is enabled.
 * The mask-presence filtering the business-side twin applies has already been
 * resolved away by the translator (`translators/filters` emits a stage only
 * for an enabled instance, scoped whole-image or to its live-override /
 * committed mask), so the remaining check is the stages' own enabled flags. Typed
 * structurally so any scene node carrying `maskedFilters` qualifies without
 * importing the scene node type here.
 */
export function hasMaskedFilters(layer: {
  readonly maskedFilters?: readonly MaskedFilterStageDesc[];
}): boolean {
  const stages = layer.maskedFilters;
  if (!stages || stages.length === 0) return false;
  return stages.some((stage) => stage.enabled);
}

/**
 * The MASKED pixel-filter Pass: one instance owns one cross-frame stage
 * cache. `run` walks a layer's stage chain over its prepared base, serving
 * every stage it can from its cache slot and dispatching only the rest.
 */
export class MaskedFilterPass {
  private readonly cache = new MaskedFilterCache();

  /**
   * The STAGE-TARGETED preview tail's cross-frame downsample cache (the plan's
   * G1 guarantee): one owned texture per (layer, chained upstream key, reduced
   * dims), reused across drag ticks so the tail-start box-filter DS runs ONCE
   * per gesture — per upstream-key or target-size change — never per tick.
   * Owned exact-size textures (the pool does not preserve content across
   * frames), swept on the builder's once-per-frame sweep like the stage
   * slots: the release frame touches none of them and the sweep empties the
   * namespace.
   */
  private readonly previewDownsamples = new Map<string, PreviewDownsampleEntry>();
  private previewDownsampleDevice: GPUDevice | null = null;
  private readonly previewDownsamplesTouched = new Set<string>();

  /**
   * The shared WEIGHT-ONE dummy mask for whole-image stages (B2): a 1x1
   * opaque-white r8unorm texture bound at the compose's existing mask slot.
   * Lazily created per device (a device change rebuilds it, the same
   * discipline as the stage cache); torn down by `clear` (engine destroy).
   */
  private weightOneDevice: GPUDevice | null = null;
  private weightOneTexture: GPUTexture | null = null;
  private weightOneView: GPUTextureView | null = null;

  constructor() {
    // Engine teardown seam — the same wiring every cross-frame pass cache
    // takes (`engineContentCache.clear()` destroys every registered cache).
    // Re-registration (fresh test instances) simply replaces the hook.
    engineContentCache.register('masked-filter', () => this.clear());
  }

  /**
   * Run the layer's masked-filter stage chain over `base`, dispatching only
   * what the per-stage caches cannot already serve, and return the final
   * texture with its domain flags. When a maskless blur stage took the gated
   * beyondSource expansion, the result also carries `window` — the final
   * texture's extent relative to the INPUT `base`, in base texels (the
   * accumulated origin of every expanding stage) — so the builder can
   * re-anchor the output's content geometry downstream. See the module header
   * for the path discipline and the cache key axes.
   */
  run(
    encoder: GPUCommandEncoder,
    ctx: MaskedFilterPassContext,
    params: MaskedFilterChainParams,
  ): MaskedFilterChainResult {
    let current = params.base;
    let currentIsLinear = params.baseIsLinear;
    // Chained invalidation: stage k's upstream key = the caller's upstream key
    // plus every earlier stage's output identity. An empty chain inherits the
    // caller's key verbatim (pure passthrough).
    let chainedSourceKey = params.upstreamSourceKey;
    // Accumulated beyondSource expansion, in CHAIN-BASE texels. After an
    // expanding stage the output texel (0,0) holds base coordinate window.x
    // (negative — the window grew past the base's top-left edge), so every
    // downstream stage's input texel (i, j) corresponds to chain-base texel
    // (i + accOffsetX, j + accOffsetY). The rect/texel quantities the stages
    // receive in the layer-local frame (texOrigin, contentRectInBase) are
    // therefore re-expressed per stage below; the caller's params object is
    // never mutated.
    let accOffsetX = 0;
    let accOffsetY = 0;

    // ── Stage-targeted preview state machine (Phase 1) ────────────────────
    // A drag WITHOUT a stage target (grade drags, gradient handles) starts
    // directly in 'tail': the builder has already reduced the base and every
    // stage reruns from scratch — the legacy batch-7c posture, byte-identical
    // to the pre-Phase-1 preview. A drag WITH a stage target starts in 'lead':
    // stages keep consulting and REUSING their resident 1:1 slots until the
    // first miss — or the dragged stage itself — starts the tail, at which
    // point the current 1:1 upstream is reduced ONCE (cross-frame cached, see
    // `acquireTailDownsample`) and every stage from there on runs the tail.
    // The tail's stages never write resident slots, so the release frame
    // (preview: false → 'exact') re-runs the changed stages 1:1 and the
    // untouched upstream keeps serving warm slots.
    let cacheMode: StageCacheMode = params.preview
      ? (params.liveStageInstanceId !== undefined ? 'lead' : 'tail')
      : params.previewTransientOnly
        ? 'tail'
        : 'exact';
    // The reduction the Pass applied at the tail start (1 = none). Reported on
    // the result so the builder stamps the preview density downstream; also
    // rescales the tail's window contributions back into chain-base texels.
    let tailPreviewScale = 1;
    // The chain params re-expressed at the tail's reduced density (the
    // caller's object verbatim until a tail with a reduction starts).
    let tailParams = params;

    for (let stageIndex = 0; stageIndex < params.stages.length; stageIndex++) {
      const stage = params.stages[stageIndex];
      if (!stage.enabled) continue;

      const slotKey = maskedFilterStageCacheKey(params.layerId, stage.instanceId, stageIndex);
      const entryMode = cacheMode;
      // After an expansion, shift the stage's frame inputs so its ROI and
      // mask-fetch coordinates stay in the layer-local frame: the stage's
      // input texel (0,0) now sits accOffset texels up-left of the chain
      // base's origin (texOrigin shrinks by the same amount), while a rect
      // stated in chain-base texels re-expresses in the current texels at
      // rect − accOffset (the visible content moved right/down INSIDE the
      // grown texture). In the tail the base params are the re-expressed
      // reduced-density ones and accOffset has been rescaled into tail texels
      // (see the transition below), so the same shift composes on top.
      const loopParams = entryMode === 'tail' ? tailParams : params;
      const stageParams =
        accOffsetX !== 0 || accOffsetY !== 0
          ? {
            ...loopParams,
            texOriginX: loopParams.texOriginX + accOffsetX,
            texOriginY: loopParams.texOriginY + accOffsetY,
            contentRectInBase: loopParams.contentRectInBase
              ? {
                x: loopParams.contentRectInBase.x - accOffsetX,
                y: loopParams.contentRectInBase.y - accOffsetY,
                w: loopParams.contentRectInBase.w,
                h: loopParams.contentRectInBase.h,
              }
              : undefined,
          }
          : loopParams;
      let outcome = this.runStage(
        encoder, ctx, stageParams, stage, stageIndex, slotKey, chainedSourceKey, current, currentIsLinear, entryMode,
      );
      // Whether THIS stage started the tail — decided from the PROBE outcome,
      // before the tail re-run below replaces `outcome` (the claim rule must
      // see the sentinel, not the tail run's transient result).
      const enteredTailHere =
        entryMode === 'lead' && outcome !== undefined && 'enterTail' in outcome;

      // ── The tail-start transition ────────────────────────────────────────
      // The lead probe missed (or hit the dragged stage itself): reduce the
      // CURRENT 1:1 upstream once — cross-frame cached per (upstream key,
      // reduced dims) so a stable drag never re-runs the reduction — then
      // re-run THIS stage in tail mode over the reduced texture.
      if (entryMode === 'lead' && outcome && 'enterTail' in outcome) {
        cacheMode = 'tail';
        const scale = this.resolveTailPreviewScale(
          current.width, current.height, params.previewTexelBudget,
        );
        if (scale > 1) {
          current = this.acquireTailDownsample(
            encoder, ctx, params, current, currentIsLinear, chainedSourceKey, scale,
          );
          // The DS output is straight LINEAR by construction (the shared DS
          // contract) — the tail's decode gates follow it.
          currentIsLinear = true;
          tailParams = this.tailChainParams(params, scale);
          tailPreviewScale = scale;
          // The accumulated expansion offset re-expresses in the tail's texel
          // grid so every later per-stage shift composes in ONE unit; the
          // rounding costs at most half a tail texel on the reported halo
          // extent (sub-visible, preview-only).
          accOffsetX = Math.round(accOffsetX / scale);
          accOffsetY = Math.round(accOffsetY / scale);
        }
        // The tail consumes the re-expressed descriptors (scaled spatial
        // params) — the stage object comes from the SAME array the tail
        // params carry, so the coverage ordinal enumeration stays aligned.
        const tailStage = tailParams.stages[stageIndex];
        const tailStageParams =
          accOffsetX !== 0 || accOffsetY !== 0
            ? {
              ...tailParams,
              texOriginX: tailParams.texOriginX + accOffsetX,
              texOriginY: tailParams.texOriginY + accOffsetY,
              contentRectInBase: tailParams.contentRectInBase
                ? {
                  x: tailParams.contentRectInBase.x - accOffsetX,
                  y: tailParams.contentRectInBase.y - accOffsetY,
                  w: tailParams.contentRectInBase.w,
                  h: tailParams.contentRectInBase.h,
                }
                : undefined,
            }
            : tailParams;
        outcome = this.runStage(
          encoder, ctx, tailStageParams, tailStage, stageIndex, slotKey, chainedSourceKey, current, currentIsLinear, 'tail',
        );
      }

      // Preview frames never claim a slot: the sweep must behave as if this
      // layer paused (its resident slots stay untouched-but-unseen and are
      // re-run FULL on the release frame, whose new stage params key misses).
      // The stage-targeted refinement: a lead stage that HIT (or passed
      // through) still claims its slot — the reuse is the point of Phase 1 —
      // while the stage where the tail started claims nothing (its tail run
      // wrote transients).
      if (entryMode !== 'tail' && !enteredTailHere) {
        params.touchedSlots?.add(slotKey);
      }
      if (outcome && !('enterTail' in outcome)) {
        current = outcome.texture;
        currentIsLinear = true;
        if (outcome.window) {
          accOffsetX += outcome.window.x;
          accOffsetY += outcome.window.y;
        }
        // The chained key binds the slot AND the stage's full validity: any
        // re-run of this stage (params, upstream, or mask) changes it, so
        // downstream stages take their FULL path next frame — conservative and
        // truthful, since a recomposed upstream rect may feed this stage's
        // kernel window.
        chainedSourceKey = `${chainedSourceKey}|${slotKey}@${outcome.validityKey}`;
      }
    }

    // The tail's window contributions accumulated in TAIL texels (the
    // transition rescaled the offset); report the window in CHAIN-BASE texels
    // by scaling back up, so the builder's logical conversion — which divides
    // by the FULL-resolution density a stage-targeted frame carries — stays
    // scale-agnostic. A scale of 1 is the identity (the legacy reporting).
    const windowRescale = tailPreviewScale;
    return {
      texture: current,
      outputIsLinear: currentIsLinear,
      chainOutputKey: chainedSourceKey,
      previewScale: tailPreviewScale,
      ...(accOffsetX !== 0 || accOffsetY !== 0
        ? {
          window: {
            x: accOffsetX * windowRescale,
            y: accOffsetY * windowRescale,
            w: current.width * windowRescale,
            h: current.height * windowRescale,
            beyondSource: true as const,
          },
        }
        : {}),
    };
  }

  /**
   * Sweep every cache slot the current frame did not touch. Called ONCE per
   * frame by the builder (a per-layer sweep would evict other layers' fresh
   * entries — same discipline as the confinement bake sweep). The tail-start
   * downsample cache sweeps on the same rhythm: entries the frame did not
   * reduce-into die, and a non-preview frame's empty touched set empties the
   * whole namespace.
   */
  sweep(seen: ReadonlySet<string>): void {
    this.cache.sweep(seen);
    for (const [key, entry] of this.previewDownsamples) {
      if (!this.previewDownsamplesTouched.has(key)) {
        entry.texture.destroy();
        this.previewDownsamples.delete(key);
      }
    }
    this.previewDownsamplesTouched.clear();
  }

  /** Teardown seam for engine destroy (wired through `engineContentCache`). */
  clear(): void {
    this.cache.clear();
    for (const entry of this.previewDownsamples.values()) entry.texture.destroy();
    this.previewDownsamples.clear();
    this.previewDownsamplesTouched.clear();
    if (this.weightOneTexture) this.weightOneTexture.destroy();
    this.weightOneTexture = null;
    this.weightOneView = null;
    this.weightOneDevice = null;
  }

  /**
   * The tail-start reduction factor for the current 1:1 upstream texture —
   * the SAME area-budget policy the whole-chain preview DS uses
   * (`downsampleForFilterPreview`): FAST_DOWNSAMPLING locks the legacy fixed
   * budget; otherwise the frame's visible-area budget rides the render hints
   * and falls back to the fixed budget without a UI context (tests, exports).
   */
  private resolveTailPreviewScale(width: number, height: number, budget: number | undefined): number {
    const effective = FAST_DOWNSAMPLING ? DEFAULT_TEXEL_BUDGET : (budget ?? DEFAULT_TEXEL_BUDGET);
    return resolveDownscaleFactor(width, height, effective);
  }

  /**
   * Re-express the chain params at the tail's reduced density (the tail-start
   * transition). The builder passed the 1:1 terms (it never reduces the base
   * for a stage-targeted drag); the tail stages consume the reduced grid, so
   * every density-bearing quantity scales by 1/previewScale — the SAME
   * transforms the builder's whole-chain preview applies upstream of the
   * chain:
   *   • texelsPerLogical ÷ scale (both the raster-density and the
   *     vector-transient-derived forms divide exactly);
   *   • contentRectInBase: outward-rounded {@link scaleRectDown};
   *   • coverage bounds: outward-rounded scaleRectDown (the bake's bitmap
   *     dims stay verbatim — the compose's mask fetch is normalized against
   *     the bounds rect, so texel density is free);
   *   • the stage descriptors' resolution-dependent params via the SHARED
   *     `scaleFilterParams` (blur σ, mosaic block size, motion-blur
   *     distance — the same helper the whole-chain preview path uses, so the
   *     two paths cannot drift).
   * texOrigin is NOT shifted here: the per-stage loop applies the accumulated
   * expansion offset on top (rescaled into the tail's texel grid by `run`).
   * A scale of 1 returns the params verbatim (no re-expression needed).
   */
  private tailChainParams(params: MaskedFilterChainParams, scale: number): MaskedFilterChainParams {
    if (!(scale > 1)) return params;
    return {
      ...params,
      texelsPerLogical: params.texelsPerLogical / scale,
      contentRectInBase: params.contentRectInBase
        ? scaleRectDown(params.contentRectInBase, scale)
        : undefined,
      coverageMask: params.coverageMask
        ? { ...params.coverageMask, bounds: scaleRectDown(params.coverageMask.bounds, scale) }
        : undefined,
      stages: params.stages.map((stage) => ({
        ...stage,
        params: scaleFilterParams(
          stage.category as FilterCategory,
          stage.params as LayerFilterParams,
          1 / scale,
        ) as unknown as typeof stage.params,
      })),
    };
  }

  /**
   * The tail-start upstream reduction with its cross-frame cache (the G1
   * guarantee): within a drag the tail's upstream identity — the chained key
   * of every reused 1:1 slot plus the base upstream key — is stable, and so
   * are the reduced dims, so the reduced texture is reused across ticks and
   * the box-filter DS dispatch runs ONCE per gesture (per upstream-key or
   * target-size change), never per tick. On a miss the reduction goes through
   * the SHARED whole-chain DS primitive into a frame transient (the exact
   * decode/premultiply/budget contract, zero policy duplication) and blits
   * into an owned exact-size slot; the blit rides the same key change as the
   * dispatch, so it costs once per gesture too.
   */
  private acquireTailDownsample(
    encoder: GPUCommandEncoder,
    ctx: MaskedFilterPassContext,
    params: MaskedFilterChainParams,
    src: LayerTexture,
    srcIsLinear: boolean,
    chainedUpstreamKey: string,
    scale: number,
  ): LayerTexture {
    const { device, workingFormat } = ctx;
    const width = Math.max(1, Math.ceil(src.width / scale));
    const height = Math.max(1, Math.ceil(src.height / scale));
    const key = `${params.layerId}|${chainedUpstreamKey}|${width}x${height}`;
    this.previewDownsamplesTouched.add(key);
    if (this.previewDownsampleDevice !== device) {
      // A device switch invalidates every cached texture (they belong to the
      // old device) — destroy before rebuilding, the stage-cache discipline.
      for (const entry of this.previewDownsamples.values()) entry.texture.destroy();
      this.previewDownsamples.clear();
      this.previewDownsampleDevice = device;
    }
    const cached = this.previewDownsamples.get(key);
    if (cached && cached.width === width && cached.height === height) {
      return new LayerTexture({
        texture: cached.texture,
        width,
        height,
        allocatedWidth: width,
        allocatedHeight: height,
        format: workingFormat,
      });
    }
    // MISS (same resolution, same budget policy, same premultiply/decode
    // flags as the whole-chain DS — one reduction implementation).
    const reduced = downsampleForFilterPreview(encoder, ctx, { id: params.layerId }, {
      src,
      srcIsLinear,
      slotName: 'filter-preview-tail',
      previewLayerId: params.layerId,
      texelBudget: params.previewTexelBudget,
    });
    const texture = device.createTexture({
      size: [width, height, 1],
      format: workingFormat,
      // Read back by the tail's stages (Gaussian H / compose) and written once
      // by the blit below — no compute write, no render attachment.
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      label: `Masked Filter Preview Tail DS (${params.layerId})`,
    });
    encoder.copyTextureToTexture(
      { texture: reduced.texture.texture },
      { texture, origin: [0, 0, 0] },
      [width, height, 1],
    );
    if (cached) cached.texture.destroy();
    this.previewDownsamples.set(key, {
      key,
      width,
      height,
      texture,
      view: texture.createView(),
    });
    return new LayerTexture({
      texture,
      width,
      height,
      allocatedWidth: width,
      allocatedHeight: height,
      format: workingFormat,
    });
  }

  /**
   * The weight-one dummy mask view (lazily created, one per device). The
   * single texel is opaque white, so the compose's grayscale `.r` fetch
   * reads exactly 1 — a whole-image stage's blend factor everywhere.
   */
  private acquireWeightOneView(device: GPUDevice): GPUTextureView {
    if (this.weightOneView && this.weightOneDevice === device) return this.weightOneView;
    // A device switch invalidates the old dummy (it belongs to the old
    // device) — destroy it before building the replacement.
    if (this.weightOneTexture) this.weightOneTexture.destroy();
    const texture = device.createTexture({
      size: [1, 1, 1],
      format: 'r8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      label: 'Masked Filter Weight-One Dummy Mask (1x1 white)',
    });
    device.queue.writeTexture(
      { texture },
      new Uint8Array([255]),
      { bytesPerRow: 1, rowsPerImage: 1 },
      [1, 1, 1],
    );
    this.weightOneTexture = texture;
    this.weightOneView = texture.createView({
      label: 'Masked Filter Weight-One Dummy Mask View',
    });
    this.weightOneDevice = device;
    return this.weightOneView;
  }

  /**
   * Run ONE masked filter stage against `base` (the previous stage's output or
   * the chain base), serving it from its cache slot when both validity axes are
   * unchanged. `cacheMode` threads the stage-targeted preview discipline (see
   * {@link StageCacheMode}): 'exact' is the legacy 1:1 semantics, 'lead' is
   * the same plus an ENTER-TAIL sentinel on the first miss (or the dragged
   * stage), 'tail' is the legacy preview posture (transients, no cache).
   */
  private runStage(
    encoder: GPUCommandEncoder,
    ctx: MaskedFilterPassContext,
    params: MaskedFilterChainParams,
    stage: MaskedFilterStageDesc,
    stageIndex: number,
    slotKey: string,
    upstreamStageKey: string,
    base: LayerTexture,
    baseIsLinear: boolean,
    cacheMode: StageCacheMode,
  ): StageRunResult {
    const { device, workingFormat } = ctx;
    const coverage = stage.coverage;

    // ── Maskless blur: the direct whole-layer output path ────────────────
    // No painted mask AND no scene coverage → no compose pass. The blurred
    // window IS the stage output (see the module header); the cache is
    // FULL-or-hit only. A COVERAGE-bearing blur is deliberately EXCLUDED: its
    // confinement lives in the baked coverage mask, so letting it fall
    // through here would blur the whole layer for one frame (the flash bug
    // the `!coverage` narrowing exists to prevent).
    if (stage.category === 'blur' && !stage.mask && !coverage) {
      return this.runUnmaskedBlur(
        encoder, ctx, params, stage, stageIndex, slotKey, upstreamStageKey, base, baseIsLinear, cacheMode,
      );
    }

    // ── Weight-source resolution ────────────────────────────────────────
    // Every COMPOSED stage needs a weight source; three exist:
    //   • a painted mask bitmap (`stage.mask`) — the compose fetches its
    //     grayscale `.r` channel;
    //   • a baked coverage mask (`stage.coverage` + `params.coverageMask`) —
    //     the compose fetches the bake's `.a` channel (the MASK_ALPHA flag);
    //   • NO mask at all — the B2 whole-image semantics: the compose binds the
    //     shared weight-one dummy mask (a 1x1 white bitmap staged to cover the
    //     whole texture), so the weight is exactly 1 for every composed texel.
    // A stage whose weight source is unavailable skips this frame
    // (correct-but-unfiltered — the same posture as an unresolved bmask
    // record; for a coverage blur it is NEVER a whole-layer blur fallback).
    let maskKey: string;
    // The ROI basis: the painted bounds rect, or undefined for a
    // coverage/whole-image stage (the write rect is then the whole content
    // window — the confinement lives in the WEIGHT, not the write rect).
    let maskRoiBounds: TexelRect | undefined;
    // The compose's mask FETCH phase (uniform slots mask_origin / mask_dims /
    // mask_bounds_dims), kept separate from the ROI basis above.
    let maskFetchOriginX: number;
    let maskFetchOriginY: number;
    let maskFetchTexW: number;
    let maskFetchTexH: number;
    let maskFetchBoundsW: number;
    let maskFetchBoundsH: number;
    let weightView: GPUTextureView;
    let maskAlphaWeight = false;
    if (coverage) {
      const binding = params.coverageMask;
      const view = binding?.views[coverageStageOrdinal(params.stages, stageIndex)];
      if (!binding || !view) return undefined;
      // The coverage bake key rides the mask freshness axis: a re-bake (shape
      // / feather / geometry change) is a mask-only change and takes the
      // INCREMENTAL union compose below, while an unchanged bake keeps
      // hitting the warm slot.
      maskKey = `${stageMaskKey(stage, 0)}|cov:${binding.bakeKey}`;
      // Already layer-local PHYSICAL texels — the caller did the scaling.
      maskRoiBounds = undefined;
      maskFetchOriginX = binding.bounds.x;
      maskFetchOriginY = binding.bounds.y;
      maskFetchTexW = binding.dims.w;
      maskFetchTexH = binding.dims.h;
      maskFetchBoundsW = binding.bounds.w;
      maskFetchBoundsH = binding.bounds.h;
      weightView = view;
      maskAlphaWeight = true;
    } else if (stage.mask) {
      const mask = stage.mask;
      const isLive = isFilterMaskLiveKey(mask.assetId);
      const epoch = isLive ? 0 : (params.getAssetEpoch?.(mask.assetId) ?? 0);
      maskKey = stageMaskKey(stage, epoch);
      // Painted bounds arrive layer-local LOGICAL; scale them into the
      // physical frame the base texels live in (rounded outward so no painted
      // texel is clipped by the rect maths). Pure maths — computed here with
      // the rest of the weight-source resolution.
      const scale = params.texelsPerLogical;
      const scaledBounds: TexelRect = {
        x: Math.floor(mask.bounds.x * scale),
        y: Math.floor(mask.bounds.y * scale),
        w: Math.max(1, Math.ceil(mask.bounds.w * scale)),
        h: Math.max(1, Math.ceil(mask.bounds.h * scale)),
      };
      maskRoiBounds = scaledBounds;
      maskFetchOriginX = scaledBounds.x;
      maskFetchOriginY = scaledBounds.y;
      maskFetchBoundsW = scaledBounds.w;
      maskFetchBoundsH = scaledBounds.h;
      const maskTexture = params.assets.get(mask.assetId);
      if (!maskTexture) return undefined;
      maskFetchTexW = maskTexture.width;
      maskFetchTexH = maskTexture.height;
      weightView = maskTexture.view;
    } else {
      // B2 whole-image stage (`mask === undefined`): the whole-image filter.
      // The ROI basis is undefined (write rect = whole content window) and
      // the fetch phase is staged so EVERY stage texel lands inside the
      // bounds and fetches the single white texel: origin = the texture's
      // layer-local top-left, bounds = the texture's extent, bitmap = 1x1.
      // The normalized fetch then maps every in-texture offset to texel
      // (0,0) — weight exactly 1 — and the fetch can never leave the bounds
      // (offsets run over the very rect the bounds describe).
      maskKey = stageMaskKey(stage, 0);
      maskRoiBounds = undefined;
      maskFetchOriginX = params.texOriginX;
      maskFetchOriginY = params.texOriginY;
      maskFetchTexW = 1;
      maskFetchTexH = 1;
      maskFetchBoundsW = base.width;
      maskFetchBoundsH = base.height;
      weightView = this.acquireWeightOneView(device);
    }

    // ── Validity keys + the FULL-vs-INCREMENTAL decision ────────────────
    // Decided ONCE from cache state, before any bookkeeping mutates. There is
    // deliberately NO mutable flag reused across the branch (the legacy chain's
    // pre-cleared `isFirst` made its guarded first-dispatch arguments dead —
    // this pass's first-miss handling must stay live and is pinned by tests).
    // TAIL frames never consult the cache at all: every stage reruns from
    // scratch against frame-transient stand-ins. LEAD frames (the
    // stage-targeted preview's pre-tail probe) consult it like an exact frame
    // — a hit REUSES the resident 1:1 slot, a miss (or the dragged stage
    // itself) hands the tail start back to `run`.
    const existing = cacheMode === 'tail' ? undefined : this.cache.get(slotKey, device);
    const sourceKey = `${upstreamStageKey}|${stageParamsKey(stage)}`;
    const dimsChanged =
      !!existing && (existing.width !== base.width || existing.height !== base.height);
    const fullRun = !existing || dimsChanged || existing.sourceKey !== sourceKey;

    // Both validity axes unchanged — the slot's pixels already ARE this stage's
    // output: serve it with ZERO dispatches (a static frame never re-filters).
    // The slot's recorded key binds sourceKey AND maskKey, so any mask move,
    // re-bake, or upstream change misses this branch and takes a compose path.
    // In lead mode the dragged stage NEVER serves on a hit (its dial is what
    // moved — the tail must start here even when the key happens to match).
    if (
      existing && !dimsChanged && existing.key === `${sourceKey}|${maskKey}` &&
      (cacheMode !== 'lead' || stage.instanceId !== params.liveStageInstanceId)
    ) {
      return { texture: stageTexture(existing, workingFormat), validityKey: existing.key };
    }
    // Lead probe miss: do NOT run the stage 1:1 — `run` reduces the current
    // upstream once (cross-frame cached) and re-invokes this stage in tail
    // mode. Returning without slot bookkeeping keeps the resident cache
    // untouched by preview frames.
    if (cacheMode === 'lead') return { enterTail: true };

    // ── ROI maths (base texels) ─────────────────────────────────────────
    // Painted stages confine through the ROI: the write rect is the mask
    // bounds ∩ content window. Coverage stages confine through the WEIGHT
    // instead (weight 0 outside the baked shape composes as pure
    // passthrough), so their write rect is the whole content window — the
    // same full-window derivation the maskless blur uses (`maskBounds:
    // undefined`) — while the mask FETCH is still normalized against the
    // coverage bounds rect.
    const roi = computeMaskedFilterRoi({
      stage,
      maskBounds: maskRoiBounds,
      contentWindow: params.contentRectInBase,
      texOriginX: params.texOriginX,
      texOriginY: params.texOriginY,
      texWidth: base.width,
      texHeight: base.height,
    });

    // ── Local dirty-rect eligibility (batch 7a) ─────────────────────────
    // The live stroke session publishes a per-frame transient dirty rect (the
    // stamps painted since the previous render consumed one). When EVERY gate
    // below holds, this frame composes ONLY that rect — per-frame work stays
    // O(brush), independent of how far the stroke has grown — instead of the
    // whole `union(lastWriteRoi, writeRoi)`. Every gate is pure safety: any
    // miss (and the record's plain absence) leaves the union path untouched.
    //
    // WHY THE LOCAL RECT IS EXACT: the compose is a pointwise per-texel op
    // (`filtered(t)` depends only on the base texels within the stage's
    // per-edge reach of `t`, and the mask fetch on the stage texel itself),
    // so composing exactly `dirtyRect` with a read window of
    // `expandTexelRectEdgesClamped(dirtyRect, reachX, reachY, ...)` produces
    // — texel for texel inside the rect — the same result
    // the union compose would have written there. Mosaic (and its per-texel
    // siblings noise / vignette) is the degenerate
    // case (reach 0): its block value is a deterministic function of the
    // stage texel alone, so no read expansion is needed at all. Texels
    // OUTSIDE the rect are
    // simply not rewritten: the slot's existing pixels there are already
    // exactly this stage's output (that is the invariant `lastWriteRoi`
    // tracks), and this frame's stamps cannot have changed their inputs (the
    // rect is the complete delta, proven by the version chain below).
    //
    // VERSION CHAIN (the skip-frame defense): `fromVersion` must be exactly
    // one past the version the slot last composed and `toVersion` must equal
    // the version this frame's scene carries. The facade's version counter is
    // GLOBAL, so a foreign override dispatch, a record the engine never
    // consumed, or any other gap breaks the chain — the frame silently falls
    // back to the union compose, costing performance, never correctness.
    let localComposeRoi: TexelRect | undefined;
    const dirty = params.strokeDirtyRect;
    if (
      !fullRun &&
      existing !== undefined &&
      dirty !== undefined &&
      dirty.instanceId === stage.instanceId &&
      stage.mask !== undefined &&
      isFilterMaskLiveKey(stage.mask.assetId) &&
      existing.lastLiveVersion !== undefined &&
      dirty.fromVersion === existing.lastLiveVersion + 1 &&
      dirty.toVersion === stage.mask.version
    ) {
      // Scale the logical rect into the physical frame exactly like the mask
      // bounds above (outward floor/ceil so no painted texel is clipped),
      // then run the SAME clipping pipeline as the mask write rect: dirty ∩
      // texture ∩ content window, outward-rounded, translated into stage
      // texels. Its read window is the reach expansion of the result — the
      // same identity the union path's read window satisfies.
      const scale = params.texelsPerLogical;
      const dirtyBounds: TexelRect = {
        x: Math.floor(dirty.bounds.x * scale),
        y: Math.floor(dirty.bounds.y * scale),
        w: Math.max(1, Math.ceil(dirty.bounds.w * scale)),
        h: Math.max(1, Math.ceil(dirty.bounds.h * scale)),
      };
      const dirtyRoi = computeMaskedFilterRoi({
        stage,
        maskBounds: dirtyBounds,
        contentWindow: params.contentRectInBase,
        texOriginX: params.texOriginX,
        texOriginY: params.texOriginY,
        texWidth: base.width,
        texHeight: base.height,
      });
      localComposeRoi = dirtyRoi?.writeRoi;
    }

    // Compose rect per path: FULL runs the stage's own write rect (the seed
    // already restored everything outside it); INCREMENTAL runs the local
    // dirty rect when eligible (above), else the union with what the slot
    // currently holds composed, so erasures restore the base and growth gets
    // its new weight.
    const composeRoi = fullRun
      ? roi?.writeRoi
      : (localComposeRoi ?? unionTexelRect(existing?.lastWriteRoi, roi?.writeRoi));

    if (!composeRoi || composeRoi.w <= 0 || composeRoi.h <= 0) {
      // Nothing to compose. Without a slot the stage's output IS the base — do
      // not materialize a cache slot for it (a later mask change takes the FULL
      // path because no entry exists).
      if (!existing || dimsChanged) return undefined;
      // A live slot exists: on the FULL path re-seed it (upstream changed — its
      // composed pixels are stale); on the INCREMENTAL path the slot holds
      // nothing composed (empty lastWriteRoi), so the record update suffices.
      if (fullRun) this.seedCache(encoder, ctx, params, base, baseIsLinear, existing);
      existing.key = `${sourceKey}|${maskKey}`;
      existing.sourceKey = sourceKey;
      if (fullRun) existing.lastWriteRoi = { x: 0, y: 0, w: 0, h: 0 };
      // The slot now claims this mask version (its write rect was empty, so
      // no pixel can have changed): record it so the NEXT frame's stroke
      // dirty-rect version chain stays contiguous with the slot.
      if (stage.mask !== undefined && stage.mask.version !== undefined && isFilterMaskLiveKey(stage.mask.assetId)) {
        existing.lastLiveVersion = stage.mask.version;
      }
      return { texture: stageTexture(existing, workingFormat), validityKey: existing.key };
    }

    // ── Slot acquisition (re-created on dims change) ────────────────────
    // Tail frames stand in a frame-transient for the slot — nothing here
    // touches the cross-frame cache.
    const entry = cacheMode === 'tail'
      ? this.previewSlot(slotKey, ctx, { width: base.width, height: base.height }, params.layerId)
      : (!existing || dimsChanged)
        ? this.ensureSlot(slotKey, device, ctx, { width: base.width, height: base.height }, params.layerId, stage.instanceId, stageIndex)
        : existing;

    // FULL path only: re-seed the whole slot with the base (the weight-0
    // full-surface compose; see the module header). Skipped when the compose
    // rect already covers the slot — the ROI copy rewrites every texel.
    const composeCoversSlot =
      composeRoi.x === 0 && composeRoi.y === 0 &&
      composeRoi.w === base.width && composeRoi.h === base.height;
    if (fullRun && !composeCoversSlot) {
      this.seedCache(encoder, ctx, params, base, baseIsLinear, entry);
    }

    // ── ① Filtered stage (windowed Gaussian) over the compose read window ──
    const mode = stageCategoryMode(stage);
    // Per-edge read window: blur pads by its kernel radius on every edge,
    // sharpen / texture / clarity by their FIXED band's radius (independent
    // of the strength slider), motionBlur by its angular projection
    // (r·|cos| horizontal, r·|sin| vertical), and mosaic/noise/vignette/
    // dehaze by zero (pointwise modes).
    const reachEdges = filterStageReachEdgesTexels(stage);
    const readRoi = expandTexelRectEdgesClamped(
      composeRoi, reachEdges.x, reachEdges.y, base.width, base.height,
    );
    let filteredView: GPUTextureView;
    if (!stageUsesGaussian(mode)) {
      // Mosaic / noise / vignette / motionBlur / dehaze never sample the
      // filtered texture; bind the base view as the (unread) placeholder so
      // the three-input layout is satisfied without a dummy texture. (Motion
      // blur's kernel taps read the UPSTREAM base directly — the compose
      // contract keeps every stage read on the true base.)
      filteredView = base.view;
    } else {
      // The fixed-band categories always run at their OWN band (the unsharp's
      // blurred input must not fork per setting); blur σ comes normalized from
      // the translator, and a defensive guard keeps a degenerate payload an
      // identity instead of NaN weights.
      let rawSigma: number | undefined;
      if (stage.category === 'sharpen') rawSigma = FILTER_SHARPEN_SIGMA;
      else if (stage.category === 'texture') rawSigma = FILTER_TEXTURE_SIGMA;
      else if (stage.category === 'clarity') rawSigma = FILTER_CLARITY_SIGMA;
      else rawSigma = (stage.params as { readonly sigma?: number }).sigma;
      const sigma = typeof rawSigma === 'number' && Number.isFinite(rawSigma) && rawSigma > 0
        ? rawSigma
        : 0;
      const pong = this.runWindowedGaussian(
        encoder, ctx, params, base, baseIsLinear, readRoi, sigma, stageIndex, slotKey,
      );
      filteredView = pong.view;
    }

    // ── ② Compose into an ROI-sized storage output ──────────────────────
    const dstRaw = device.createTexture({
      size: [composeRoi.w, composeRoi.h, 1],
      format: workingFormat,
      usage: MASKED_FILTER_ROI_USAGE,
      label: `Masked Filter Compose ROI (${params.layerId} #${stageIndex})`,
    });
    const dst = new LayerTexture({
      texture: dstRaw,
      width: composeRoi.w,
      height: composeRoi.h,
      allocatedWidth: composeRoi.w,
      allocatedHeight: composeRoi.h,
      format: workingFormat,
    });

    const uniform = packMaskedFilterComposeUniform({
      roiX: composeRoi.x,
      roiY: composeRoi.y,
      roiW: composeRoi.w,
      roiH: composeRoi.h,
      readX: readRoi.x,
      readY: readRoi.y,
      texOriginX: params.texOriginX,
      texOriginY: params.texOriginY,
      texW: base.width,
      texH: base.height,
      // Mask fetch phase: the fetch is NORMALIZED against the bounds rect
      // (offset / bounds size → floor(offset × bitmap dims / bounds size)),
      // so the bitmap's own dims may deviate from the bounds — density only
      // sets sharpness. For a coverage stage the bounds/dims come from the
      // bake binding (already physical, density-free by construction); for a
      // whole-image stage the bounds ARE the stage texture and the bitmap is
      // the 1x1 weight-one dummy (weight 1 for every in-texture offset).
      maskX: maskFetchOriginX,
      maskY: maskFetchOriginY,
      maskW: maskFetchTexW,
      maskH: maskFetchTexH,
      maskBoundsW: maskFetchBoundsW,
      maskBoundsH: maskFetchBoundsH,
      blockSize: stage.category === 'mosaic'
        ? (stage.params as { readonly blockSize?: number }).blockSize ?? 0
        : 0,
      strength: stage.category === 'sharpen' || stage.category === 'texture' || stage.category === 'clarity'
        ? (stage.params as { readonly strength?: number }).strength ?? 0
        : 0,
      mode,
      // Mode-specific payload slots (noise seed/amount/mono, vignette
      // geometry, motion blur direction/radius). The aux word is part of
      // what the stage's params sourceKey already covers, so a parameter
      // change still invalidates the slot upstream of this pack.
      ...stageAuxPayload(stage, base.width, base.height, params.grainReferenceDims),
      // The compose reads the UPSTREAM base (never the slot), so the decode
      // gate follows the base's actual domain.
      baseIsLinear,
      // Coverage stages fetch their weight from the bake's ALPHA channel
      // (vec4(1,1,1,coverage)); the painted path keeps its `.r` fetch and
      // packs a byte-identical flags word.
      maskAlphaWeight,
    });
    const uniformSlot = ctx.bufferRing.writeSlot(uniform);

    const bindGroup = device.createBindGroup({
      layout: ctx.pipelineCache.getMaskedFilterBindGroupLayout(workingFormat),
      label: `Masked Filter Compose BindGroup (${params.layerId} #${stageIndex})`,
      entries: [
        {
          binding: 0,
          resource: {
            buffer: ctx.bufferRing.getBuffer(),
            offset: 0,
            size: MASKED_FILTER_COMPOSE_UNIFORM_BUFFER_SIZE,
          },
        },
        { binding: 1, resource: base.view }, // base — READ
        { binding: 2, resource: filteredView }, // filtered window — READ (unread by mosaic)
        { binding: 3, resource: weightView }, // mask / coverage bake — READ
        { binding: 4, resource: dst.view }, // ROI output — WRITE (disjoint from every read)
      ],
    });

    const pass = encoder.beginComputePass({
      label: `Masked Filter Compose (${params.layerId} #${stageIndex}${fullRun ? ' full' : ' incr'})`,
    });
    pass.setPipeline(ctx.pipelineCache.getMaskedFilterPipeline(workingFormat));
    pass.setBindGroup(0, bindGroup, [uniformSlot.offset]);
    pass.dispatchWorkgroups(
      Math.ceil(composeRoi.w / MASKED_FILTER_COMPOSE_WORKGROUP),
      Math.ceil(composeRoi.h / MASKED_FILTER_COMPOSE_WORKGROUP),
      1,
    );
    pass.end();

    // ── ③ Blit the composed ROI into the cache slot ─────────────────────
    // `dst` is ours (COPY_SRC), the slot carries COPY_DST; the copy is
    // encoder-ordered after the compose pass that wrote `dst`.
    encoder.copyTextureToTexture(
      { texture: dstRaw },
      { texture: entry.output, origin: [composeRoi.x, composeRoi.y, 0] },
      [composeRoi.w, composeRoi.h, 1],
    );

    // ── Bookkeeping ─────────────────────────────────────────────────────
    entry.key = `${sourceKey}|${maskKey}`;
    entry.sourceKey = sourceKey;
    // `lastWriteRoi` ALWAYS tracks the FULL composed coverage — the union of
    // everything the slot has composed so far — even on a frame whose compose
    // rect was the shrunk local dirty rect. The local path only reduces THIS
    // frame's work, never the slot's remembered extent: any later frame that
    // falls back to the union path (missing record, broken version chain)
    // unions against the complete coverage and therefore stays exact.
    entry.lastWriteRoi = fullRun
      ? composeRoi
      : unionTexelRect(existing?.lastWriteRoi, roi?.writeRoi) ?? composeRoi;
    // The slot composed through this live version — record it so the NEXT
    // frame's stroke dirty-rect version chain can be checked contiguously.
    if (stage.mask !== undefined && stage.mask.version !== undefined && isFilterMaskLiveKey(stage.mask.assetId)) {
      entry.lastLiveVersion = stage.mask.version;
    }
    return { texture: stageTexture(entry, workingFormat), validityKey: entry.key };
  }

  /**
   * The MASKLESS blur stage's direct whole-layer output — the adjustment-blur
   * lane. Reached only by a blur with NEITHER a painted mask NOR a coverage
   * shape (the trigger in `runStage` excludes coverage-bearing blurs: their
   * confinement lives in the baked mask, and a direct-out here would flash
   * the whole layer). There is no compose pass to blend through a mask, so
   * the blurred window itself is the stage output:
   *
   *   seedCache (FULL path only, when the window does not cover the slot)
   *     → dispatchGaussian(H) → dispatchGaussian(V)
   *     → copyTextureToTexture pong → cache slot at the window offset.
   *
   * The window/ROI maths, transient acquisition and H/V flags are the SAME
   * primitives and the SAME clamped-window contract the masked compose path
   * uses (`computeMaskedFilterRoi` with no mask bounds + `runWindowedGaussian`),
   * and the recorded H/V uniforms are pinned by the orchestration test. The
   * copied rect is the window (not a write ROI): the whole blurred window
   * lands in the slot, and pixels outside it keep the seeded base content.
   *
   * CACHE POSTURE — deliberately FULL-or-hit only: without a compose pass
   * there is no INCREMENTAL union blend, and the mask axis is the constant
   * `'whole'`. A slot is therefore either exactly current (zero dispatches)
   * or fully re-run (seed + H/V + window copy); a σ edit changes the stage's
   * params key and invalidates it.
   *
   * SLOT GEOMETRY: legacy frames keep the fixed-size invariant — the slot is
   * the base's full (W, H), the window is clamped into it by the shared ROI
   * maths, and no out-of-bounds source flag is ever set. The ONE gated
   * exception is the vector beyondSource expansion (`allowBeyondSource`,
   * builder-set ONLY for a full-frame vector source): the window grows by the
   * kernel reach past every base edge and is NOT clamped, the output
   * slot/transient IS the expanded window (its size varies with σ, so a σ
   * edit recreates it through the dims check), and the first H dispatch
   * samples the base with transparent-zero OOB semantics
   * (`GAUSS_FLAG_SRC_ZERO_OOB`) so halo taps past the base edge read
   * transparency instead of clamp-repeating the edge texel. The stage result
   * stamps the expansion as `window`, which `run` accumulates across the
   * chain.
   */
  private runUnmaskedBlur(
    encoder: GPUCommandEncoder,
    ctx: MaskedFilterPassContext,
    params: MaskedFilterChainParams,
    stage: MaskedFilterStageDesc,
    stageIndex: number,
    slotKey: string,
    upstreamStageKey: string,
    base: LayerTexture,
    baseIsLinear: boolean,
    cacheMode: StageCacheMode,
  ): StageRunResult {
    const { device, workingFormat } = ctx;

    // ── σ resolution (ahead of the window decision) ─────────────────────
    // σ is dispatched RAW: the 1..20 normalization is the TRANSLATOR's job and
    // adjustment blur bypasses it; the defensive guard only turns a degenerate
    // payload into the identity σ of 0 instead of NaN weights. Resolved first
    // because the beyondSource window's extent is a function of σ alone.
    const rawSigma = (stage.params as { readonly sigma?: number }).sigma;
    const sigma = typeof rawSigma === 'number' && Number.isFinite(rawSigma) && rawSigma > 0
      ? rawSigma
      : 0;

    // ── Window geometry decision ────────────────────────────────────────
    // BeyondSource ONLY when the builder gated it on (vector + full-frame
    // crop — see `allowBeyondSource`) AND the blur actually reaches past the
    // base edges. The window is the base's full extent grown by the kernel
    // reach on all four sides, NEVER clamped: the halo must land on real
    // output texels outside the base bounds.
    const reach = Math.ceil(gaussianKernelRadius(sigma));
    const isBeyondSource = params.allowBeyondSource === true && sigma > 0 && reach > 0;
    // The output extent: the expanded window in the gated case, the base's
    // full extent in the legacy case (where the window is clamped INTO it).
    const outW = isBeyondSource ? base.width + reach * 2 : base.width;
    const outH = isBeyondSource ? base.height + reach * 2 : base.height;
    const beyondWindow: FilterWindow | undefined = isBeyondSource
      ? { x: -reach, y: -reach, w: outW, h: outH, beyondSource: true }
      : undefined;

    // ── Validity keys + the FULL-vs-hit decision (no INCREMENTAL path) ──
    // TAIL frames never consult the cache (the preview posture): every drag
    // frame reruns the blur against frame transients. LEAD frames probe the
    // resident slot like an exact frame — a hit reuses it, a miss (or the
    // dragged stage) hands the tail start to `run`.
    const existing = cacheMode === 'tail' ? undefined : this.cache.get(slotKey, device);
    const sourceKey = `${upstreamStageKey}|${stageParamsKey(stage)}`;
    const maskKey = stageMaskKey(stage, 0);
    // BeyondSource slots live at the EXPANDED dims (σ-dependent), legacy slots
    // at the base dims — the self-consistent stored dims make both paths' hit
    // logic identical.
    const dimsChanged =
      !!existing && (existing.width !== outW || existing.height !== outH);
    const fullRun = !existing || dimsChanged || existing.sourceKey !== sourceKey;
    if (
      existing && !dimsChanged && existing.key === `${sourceKey}|${maskKey}` &&
      (cacheMode !== 'lead' || stage.instanceId !== params.liveStageInstanceId)
    ) {
      // A warm beyondSource hit must still stamp its expansion: the slot IS
      // the expanded window, and the chain result / downstream geometry depend
      // on the stamp every frame, not only on re-runs.
      return {
        texture: stageTexture(existing, workingFormat),
        validityKey: existing.key,
        ...(beyondWindow ? { window: beyondWindow } : {}),
      };
    }
    // Lead probe miss: do NOT run the blur 1:1 — `run` reduces the current
    // upstream once (cross-frame cached) and re-invokes this stage in tail
    // mode. Returning before the window maths keeps the resident cache and
    // its slot acquisition untouched by preview frames.
    if (cacheMode === 'lead') return { enterTail: true };

    // ── Window maths (base texels) ──────────────────────────────────────
    let win: TexelRect;
    let winCoversBase: boolean;
    if (beyondWindow) {
      // The gated expansion: no ROI clip at all — the window IS the whole
      // expanded output, unclamped past every base edge.
      win = beyondWindow;
      winCoversBase = true;
    } else {
      // No mask bounds → the write extent is the whole content window; the
      // window the blur renders (and copies) is that rect expanded by the
      // kernel reach and clamped to the base, exactly the masked path's read
      // window.
      const roi = computeMaskedFilterRoi({
        stage,
        maskBounds: undefined,
        contentWindow: params.contentRectInBase,
        texOriginX: params.texOriginX,
        texOriginY: params.texOriginY,
        texWidth: base.width,
        texHeight: base.height,
      });
      if (!roi || roi.readRoi.w <= 0 || roi.readRoi.h <= 0) {
        // Nothing to filter. Without a slot the stage's output IS the base — do
        // not materialize a slot for it (a later content-window change takes the
        // FULL path because no entry exists). A live slot is re-seeded (its
        // blurred pixels are stale) and re-keyed.
        if (!existing || dimsChanged) return undefined;
        if (fullRun) this.seedCache(encoder, ctx, params, base, baseIsLinear, existing);
        existing.key = `${sourceKey}|${maskKey}`;
        existing.sourceKey = sourceKey;
        if (fullRun) existing.lastWriteRoi = { x: 0, y: 0, w: 0, h: 0 };
        return { texture: stageTexture(existing, workingFormat), validityKey: existing.key };
      }
      win = roi.readRoi;
      winCoversBase =
        win.x === 0 && win.y === 0 && win.w === base.width && win.h === base.height;
    }

    // ── Slot acquisition + the FULL seed ────────────────────────────────
    // The seed restores RAW base content across the whole slot before the
    // window copy overwrites the blurred rect, so pixels outside the window
    // are truthful base, never stale blur. Preview frames stand a
    // frame-transient in for the slot (nothing touches the cross-frame cache);
    // when the window covers the whole output the stand-in is SKIPPED entirely
    // — the pong itself becomes the stage output (the dominant adjustment-blur
    // drag geometry, and always true in the beyondSource case whose window IS
    // the whole output). The slot's target dims are the OUTPUT extent
    // (base-sized legacy, σ-expanded beyondSource).
    const entryDims = { width: outW, height: outH };
    const entry = (cacheMode === 'tail' && winCoversBase)
      ? undefined
      : cacheMode === 'tail'
        ? this.previewSlot(slotKey, ctx, entryDims, params.layerId)
        : (!existing || dimsChanged)
          ? this.ensureSlot(slotKey, device, ctx, entryDims, params.layerId, stage.instanceId, stageIndex)
          : existing;
    if (entry && fullRun && !winCoversBase) {
      this.seedCache(encoder, ctx, params, base, baseIsLinear, entry);
    }

    // ── The windowed H/V blur (same flags as the masked stage's) ────────
    const pong = this.runWindowedGaussian(
      encoder, ctx, params, base, baseIsLinear, win, sigma, stageIndex, slotKey, isBeyondSource,
    );

    // PREVIEW fast path: a window covering the whole output makes the pong
    // itself a stage-aligned full-extent texture — the transient is the stage
    // output verbatim (no stand-in, no blit).
    if (!entry) {
      return {
        texture: pong,
        validityKey: `${sourceKey}|${maskKey}`,
        ...(beyondWindow ? { window: beyondWindow } : {}),
      };
    }

    // ── Blit the blurred window into the cache slot ─────────────────────
    // `pong` is a filter transient (COPY_SRC), the slot carries COPY_DST; the
    // copy is encoder-ordered after the V dispatch that wrote `pong`.
    // BeyondSource: the window IS the whole slot, so the copy lands at origin
    // (0,0); legacy: at the window's clamped offset inside the base-sized slot.
    encoder.copyTextureToTexture(
      { texture: pong.texture },
      { texture: entry.output, origin: isBeyondSource ? [0, 0, 0] : [win.x, win.y, 0] },
      [win.w, win.h, 1],
    );

    // ── Bookkeeping ─────────────────────────────────────────────────────
    entry.key = `${sourceKey}|${maskKey}`;
    entry.sourceKey = sourceKey;
    entry.lastWriteRoi = win;
    return {
      texture: stageTexture(entry, workingFormat),
      validityKey: entry.key,
      ...(beyondWindow ? { window: beyondWindow } : {}),
    };
  }

  /**
   * The PREVIEW stand-in for a cache slot: a frame-transient at the stage's
   * output extent, wrapped in a cache-entry shape so the seed/compose/copy
   * mechanics run unchanged. Never stored in the cross-frame cache and never
   * registered in `touchedSlots` — the texture dies with the frame's scratch
   * release.
   */
  private previewSlot(
    slotKey: string,
    ctx: MaskedFilterPassContext,
    dims: { readonly width: number; readonly height: number },
    layerId: string,
  ): MaskedFilterCacheEntry {
    const transient = acquireFilterTransient(
      ctx, layerId, `${slotKey}:preview`, { width: dims.width, height: dims.height },
    );
    return {
      key: '',
      sourceKey: '',
      width: dims.width,
      height: dims.height,
      output: transient.texture,
      view: transient.view,
      lastWriteRoi: { x: 0, y: 0, w: 0, h: 0 },
      previewTexture: transient,
    };
  }

  /**
   * Get (or create) the cache slot texture at the stage's output extent. A
   * dims mismatch destroys and re-creates the slot — its pixels are
   * meaningless for a different extent.
   */
  private ensureSlot(
    slotKey: string,
    device: GPUDevice,
    ctx: MaskedFilterPassContext,
    dims: { readonly width: number; readonly height: number },
    layerId: string,
    instanceId: string,
    stageIndex: number,
  ): MaskedFilterCacheEntry {
    const existing = this.cache.get(slotKey, device);
    if (existing && existing.width === dims.width && existing.height === dims.height) {
      return existing;
    }
    const output = device.createTexture({
      size: [dims.width, dims.height, 1],
      format: ctx.workingFormat,
      usage: MASKED_FILTER_CACHE_USAGE,
      label: `Masked Filter Cache (${layerId} ${instanceId} #${stageIndex})`,
    });
    const entry: MaskedFilterCacheEntry = {
      key: '',
      sourceKey: '',
      width: dims.width,
      height: dims.height,
      output,
      view: output.createView(),
      lastWriteRoi: { x: 0, y: 0, w: 0, h: 0 },
    };
    this.cache.set(slotKey, entry);
    return entry;
  }

  /**
   * Seed a slot with the base's FULL extent: a weight-0 full-surface compose
   * whose store is the decoded base (see the module header — resident textures
   * carry no COPY_SRC, so the sanctioned full copy is the weight-0 compose).
   * Reads `base`, writes the slot; disjoint by construction.
   */
  private seedCache(
    encoder: GPUCommandEncoder,
    ctx: MaskedFilterPassContext,
    params: MaskedFilterChainParams,
    base: LayerTexture,
    baseIsLinear: boolean,
    entry: MaskedFilterCacheEntry,
  ): void {
    const { device, workingFormat } = ctx;
    // Mosaic mode never samples the filtered texture; the displaced mask origin
    // below drives the blend weight to exactly 0 for every dispatched texel.
    const uniform = packMaskedFilterComposeUniform({
      roiX: 0,
      roiY: 0,
      roiW: base.width,
      roiH: base.height,
      readX: 0,
      readY: 0,
      texOriginX: params.texOriginX,
      texOriginY: params.texOriginY,
      texW: base.width,
      texH: base.height,
      // Displaced past every possible fetch: for every stage texel,
      // mask offset x = stage_x − base.width − 1 < 0 → weight 0 (the
      // normalized fetch's inside-bounds gate, same semantics as before).
      maskX: params.texOriginX + base.width + 1,
      maskY: params.texOriginY,
      maskW: 1,
      maskH: 1,
      maskBoundsW: 1,
      maskBoundsH: 1,
      blockSize: 2,
      strength: 0,
      mode: MASKED_FILTER_COMPOSE_MODE_MOSAIC,
      baseIsLinear,
    });
    const uniformSlot = ctx.bufferRing.writeSlot(uniform);

    // The seed dispatch's dst IS the slot: the full-surface ROI maps 1:1 onto
    // the slot's texels (roi_origin (0,0), stores land where they belong), so
    // no intermediate texture or copy is needed.
    const bindGroup = device.createBindGroup({
      layout: ctx.pipelineCache.getMaskedFilterBindGroupLayout(workingFormat),
      label: `Masked Filter Seed BindGroup (${params.layerId})`,
      entries: [
        {
          binding: 0,
          resource: {
            buffer: ctx.bufferRing.getBuffer(),
            offset: 0,
            size: MASKED_FILTER_COMPOSE_UNIFORM_BUFFER_SIZE,
          },
        },
        { binding: 1, resource: base.view }, // base — READ
        { binding: 2, resource: base.view }, // filtered slot — unread by mosaic mode
        { binding: 3, resource: base.view }, // mask slot — fetch misses bounds
        { binding: 4, resource: entry.view }, // slot — WRITE (disjoint from the reads)
      ],
    });

    const pass = encoder.beginComputePass({ label: `Masked Filter Seed (${params.layerId})` });
    pass.setPipeline(ctx.pipelineCache.getMaskedFilterPipeline(workingFormat));
    pass.setBindGroup(0, bindGroup, [uniformSlot.offset]);
    pass.dispatchWorkgroups(
      Math.ceil(base.width / MASKED_FILTER_COMPOSE_WORKGROUP),
      Math.ceil(base.height / MASKED_FILTER_COMPOSE_WORKGROUP),
      1,
    );
    pass.end();
  }

  /**
   * The windowed separable Gaussian of one stage: H then V over `readRoi`
   * inside `base`, through the SHARED `dispatchGaussian` primitive from
   * `../support/filterDispatch` (identical premultiply/decode contract as the
   * whole-layer chain). Returns the read window sized result the compose
   * samples at `stage_xy − read_origin`.
   *
   * `beyondSource` (the gated vector blur expansion) marks the window as
   * legitimately extending past the base's bounds: the FIRST (H) dispatch
   * then samples the base with transparent-zero OOB semantics
   * (`GAUSS_FLAG_SRC_ZERO_OOB`) instead of clamp-to-edge — the halo taps past
   * the base edge must read the transparency that actually lives there, not
   * a repeated edge texel. The V pass reads the already window-sized ping
   * (whose outermost ring the H pass wrote), so it never carries the OOB bit
   * and never needs a source origin — the feather pass takes the identical
   * two-round contract.
   */
  private runWindowedGaussian(
    encoder: GPUCommandEncoder,
    ctx: MaskedFilterPassContext,
    params: MaskedFilterChainParams,
    base: LayerTexture,
    baseIsLinear: boolean,
    readRoi: TexelRect,
    sigma: number,
    stageIndex: number,
    slotKey: string,
    beyondSource = false,
  ): LayerTexture {
    const win = { x: readRoi.x, y: readRoi.y, w: readRoi.w, h: readRoi.h };
    const layerRef = { id: params.layerId };
    // Per-stage transient slots: two stages in one frame must not share one
    // resident slot's identity even though encoder order would keep the
    // records correct.
    const ping = acquireFilterTransient(ctx, params.layerId, `${slotKey}:h`, { width: win.w, height: win.h });
    const pong = acquireFilterTransient(ctx, params.layerId, `${slotKey}:v`, { width: win.w, height: win.h });

    // H: the source is the FULL base with the read window at win.xy; taps read
    // real texels beyond the window (full kernel support — the same windowed
    // contract as the whole-layer chain). A beyondSource window's negative
    // origin makes taps past the base edge OOB — transparent-zero addressing.
    dispatchGaussian(encoder, ctx, layerRef, {
      src: base,
      dst: ping,
      sigma,
      axis: GAUSS_AXIS_HORIZONTAL,
      flags:
        GAUSS_FLAG_PREMULTIPLY_ON_LOAD |
        (baseIsLinear ? GAUSS_FLAG_SRC_LINEAR : 0) |
        (beyondSource ? GAUSS_FLAG_SRC_ZERO_OOB : 0),
      label: `Masked Gaussian H #${stageIndex}`,
      win,
      srcOrigin: { x: win.x, y: win.y },
    });

    // V: input is ping (window-sized, linear premultiplied) — never decode
    // twice; restore straight alpha on store.
    dispatchGaussian(encoder, ctx, layerRef, {
      src: ping,
      dst: pong,
      sigma,
      axis: GAUSS_AXIS_VERTICAL,
      flags: GAUSS_FLAG_UNPREMULTIPLY_ON_STORE | GAUSS_FLAG_SRC_LINEAR,
      label: `Masked Gaussian V #${stageIndex}`,
      win,
    });

    return pong;
  }
}

/**
 * Wrap a slot as the LayerTexture the rest of the frame samples. A PREVIEW
 * stand-in returns its frame-transient verbatim (its POT-allocated metadata is
 * the truthful wrap); a resident slot is wrapped from its exact content dims.
 */
function stageTexture(entry: MaskedFilterCacheEntry, format: GPUTextureFormat): LayerTexture {
  if (entry.previewTexture) return entry.previewTexture;
  return wrapCacheEntry(entry, format);
}

/** Wrap a resident slot's raw output as the LayerTexture the frame samples. */
function wrapCacheEntry(entry: MaskedFilterCacheEntry, format: GPUTextureFormat): LayerTexture {
  // Exact-size owned texture ⇒ allocated == content ⇒ maxU = maxV = 1.
  return new LayerTexture({
    texture: entry.output,
    width: entry.width,
    height: entry.height,
    allocatedWidth: entry.width,
    allocatedHeight: entry.height,
    format,
  });
}

/**
 * The production instance — the cross-frame stage cache is per-instance state,
 * and the render pipeline runs through a single long-lived one (the same
 * module-singleton discipline the cache carried before this became a Pass
 * class). The builder imports THIS; tests construct their own instances.
 */
export const maskedFilterPass = new MaskedFilterPass();
