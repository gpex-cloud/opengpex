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
 * policy.ts — the COLOR-JUDGEMENT CONSOLIDATION LAYER: every pure colour
 * decision that multiple domains need, stated exactly once, with zero
 * dependencies beyond colour vocabulary.
 *
 * NAMING CONVENTION: the judgement primitives in this module follow a
 * TWO-FAMILY convention — `tell*` functions are query/adjudication
 * primitives, INCLUDING boolean predicates (each TELLs you an adjudication
 * answer: a pure, stateless verdict over its colour inputs; a boolean
 * adjudication stays in the `tell` family and keeps the `Is` word root for
 * its yes/no semantics — e.g. {@link tellIsHighDepth} and
 * {@link hasHighDepthTruth}), and `normalize*` functions are
 * normalization/completion primitives (each folds partial or loose input up
 * to its canonical form — e.g. {@link normalizeIdentity} and
 * {@link normalizeGamutId}). New policy functions must pick the family that
 * matches their role so a policy primitive's contract is recognizable by
 * its name.
 *
 * WHAT LIVES HERE (the four question families this layer owns):
 *   - Q1 Expression folding — which canvas-representable space a gamut folds
 *     onto: {@link tellDisplayProxyGamut} (the 8-bit display/bake proxy) and
 *     {@link tellCanvas2dGamut} (the egest/export tagging fold).
 *   - Q2 Precision gates — whether a high-depth truth exists / may register:
 *     {@link tellIsHighDepth} (the document depth predicate) +
 *     {@link HIGH_DEPTH_WORKING_IDENTITY} (the registration identity) and
 *     {@link hasHighDepthTruth} (the per-identity truth predicate).
 *   - Q3 Identity defaults — what an untagged/weak identity IS:
 *     {@link DEFAULT_COLOR_IDENTITY} and {@link normalizeIdentity}.
 *   - Q4 Vocabulary folding — source-tag → gamut:
 *     {@link colorSpaceToGamut} (the exhaustive fold over the sniffed
 *     `ColorSpaceId` tag) and {@link normalizeGamutId} (the lenient
 *     alias-string resolver for raw ICC color-space names).
 *
 * WHAT DELIBERATELY DOES NOT LIVE HERE: the render-domain resolvers and the
 * ingest/egest decision matrices stay in their own domains —
 * `files/strategy/ingest.ts::resolveIngestDecision` and
 * `files/strategy/egest.ts::resolveEgestDecision` orchestrate decode channels,
 * retention and container routing (they CALL the primitives here); the
 * render-graph's shader-side gamut id mapping stays with the shaders. This
 * module only holds the stateless judgement primitives both sides share.
 *
 * IMPORT WHITELIST (a hard architectural rule, guarded by a source-scan test):
 * this module may import ONLY
 *   - `@opengpex/editor/core/types` — colour vocabulary (GamutId,
 *     TRC via ColorIdentity, and ColorIdentity itself,
 *     which moved to `core/types/primitives.ts` in the same batch), and
 *   - `import type { ColorSpaceId } from '@opengpex/editor/core/files/types'`
 *     — the single licensed UPWARD edge, type-only, user-adjudicated:
 *     `colorSpaceToGamut` folds the file layer's source-tag vocabulary, so the
 *     type must be nameable here, but the edge stays type-only so no runtime
 *     dependency from colour up into files can ever form.
 * Everything else is forbidden: NO imports from pipeline / dispatcher /
 * storage / layer / handler modules (those import THIS layer, one way), and
 * NO import of `./gamut` — `gamut.ts` re-exports {@link tellCanvas2dGamut}
 * FROM here, so a reverse edge would close a gamut ↔ policy cycle. The price
 * of that rule is paid once, in {@link HIGH_DEPTH_WORKING_IDENTITY}, whose
 * `gamut` pins the literal `'prophoto-rgb'` instead of reading `WORKING_GAMUT`;
 * a golden test pins the literal against `WORKING_GAMUT` so the two can never
 * silently drift.
 *
 * @module core/color/policy
 */

import type { ColorIdentity, GamutId } from '@opengpex/editor/core/types';
import type { ColorSpaceId } from '@opengpex/editor/core/files/types';

// ════════════════════════════════════════════════════════════════════════════════
// Q1 · Expression folding — gamut → canvas-representable space
// ════════════════════════════════════════════════════════════════════════════════

/**
 * TELLs you the gamut an 8-bit display bitmap is ACTUALLY encoded in — the
 * DISPLAY-PROXY fold, shared by every 8-bit OffscreenCanvas producer in the app (composite
 * bake, the linear paint-commit track, Worker resample, sampler readout) and
 * by the raster translator's per-pixel-form identity adjudication.
 *
 * THE PHYSICAL FACT (the DNG proxy-cast lesson): browser canvases can only
 * encode sRGB or Display P3, so every decoder writes its 8-bit proxy as sRGB
 * for sRGB assets and as Display P3 for everything wider (Adobe RGB, ProPhoto,
 * BT.2020 masters fold to P3 — the widest canvas-representable gamut). The
 * asset's own gamut describes its HIGH-DEPTH MASTER; tagging the bitmap with
 * it would read P3 bytes as e.g. ProPhoto and massively oversaturate the frame
 * shown before the master is resident. The label must match the bytes.
 *
 * WHY IT IS DISTINCT FROM {@link tellCanvas2dGamut}: that function serves
 * export (egest) scenarios where wide-gamut documents are routed to the 16-bit
 * vips raw-pixel channel by `resolveEgestDecision`, never reaching canvas
 * tagging, so it clamps adobe-rgb / prophoto-rgb / rec2020 down to 'srgb'. Any
 * 8-bit OffscreenCanvas display proxy (composite readback, Worker resample)
 * has no such detour — it unconditionally emits a canvas bitmap for every
 * source gamut. Reusing the egest fallback there would silently clamp
 * wide-gamut sources to sRGB, forfeiting the 'display-p3' option 8-bit canvas
 * already supports. Hence the separate mapping: only exact 'srgb' stays
 * 'srgb'; every other gamut (including adobe-rgb / prophoto-rgb / rec2020,
 * which have no native `PredefinedColorSpace`) maps to 'display-p3' as the
 * closest canvas-representable superset.
 *
 * ON THE NAME: "proxy" here means the 8-bit DISPLAY-BITMAP ARTIFACT — it covers
 * import proxy bitmaps, baked displayBlobs, and Worker-resample bitmaps alike
 * (every 8-bit pixel form derived from a wider master). The byte-encoding gamut
 * folding rule is unchanged by the rename.
 *
 * SYNC ⚠️ — TWO CHANNELS, ONE FUNCTION: the upload-time `UploadSource.gamut`
 * the assembler stamps on the bitmap upload and the render-time shader
 * `gamut_id` (the `gamut_to_working` selector inside the built LayerSource)
 * are two INDEPENDENT channels; both must be produced by THIS function.
 * Diverging them double-converts the frame or fails to align the sampling
 * matrix with the bytes.
 *
 * The optional parameter keeps the untagged-raster default ('srgb') inside the
 * primitive: `undefined` (unregistered asset / blank host record) IS an
 * untagged raster, and an untagged raster is sRGB by definition.
 *
 * @returns `'srgb' | 'display-p3'` — structurally compatible both with
 * `PredefinedColorSpace` (canvas tagging consumers) and with `GamutId`
 * (identity/supplier consumers), so both call shapes type-check unchanged.
 */
export function tellDisplayProxyGamut(gamut?: GamutId): 'srgb' | 'display-p3' {
  if (!gamut || gamut === 'srgb') return 'srgb';
  return 'display-p3';
}

/**
 * TELLs you the browser `PredefinedColorSpace`
 * ('srgb' | 'display-p3') a gamut folds onto for the Canvas2D drawing surface —
 * i.e. what an `OffscreenCanvas`/`ImageData` can actually be tagged with. This
 * is the EGEST/export-tagging fold.
 *
 * Accepts the full `GamutId` vocabulary: adobe-rgb / prophoto-rgb / rec2020 have no browser
 * `PredefinedColorSpace`, so they fall back to 'srgb' — but a canvas-tagging encoder
 * never actually receives one of those as its egest `targetGamut`
 * (`resolveEgestDecision`'s container clamp routes them onto the 16-bit raw-pixel
 * lane, or clamps them first), so this fallback is defensive only.
 *
 * ON THE NAME: the name follows the policy-layer `tell` convention (see the
 * module docstring); the `canvas2d` qualifier names the actual served surface
 * — the browser 2D drawing context — so the name no longer reads as a generic
 * "canvas" fold. The semantic split from the display-proxy fold is carried by
 * the docstrings: THIS function is the egest clamp, {@link tellDisplayProxyGamut}
 * is the display-proxy P3 fold — they disagree on every non-sRGB, non-P3 gamut.
 *
 * Sunk as a policy primitive (not `core/files`) because it is pure
 * gamut→canvas-space colorimetry, not a file/format concern — the egest matrix
 * (`strategy/egest.ts`) and the display/bake proxy (its sibling
 * {@link tellDisplayProxyGamut} above) both need it without depending on each
 * other. `gamut.ts` re-exports this function so the gamut authority keeps
 * exposing the fold (the dependency is strictly one-way: gamut → policy,
 * never back).
 */
export function tellCanvas2dGamut(space: GamutId): PredefinedColorSpace {
  return space === 'display-p3' ? 'display-p3' : 'srgb';
}

// ════════════════════════════════════════════════════════════════════════════════
// Q4 · Vocabulary folding — file-layer source tag → engine gamut
// ════════════════════════════════════════════════════════════════════════════════

/**
 * ColorSpaceId → GamutId, the ONLY mapping point.
 *
 * No `default` branch: when `ColorSpaceId` gains a member, this `switch` fails
 * to compile instead of silently returning a wrong gamut — the guarantee that
 * an inline `cs as GamutId` assertion could never give (the two are distinct
 * semantic axes, not a subset relation).
 *
 * `rec2020` maps to itself (D4, gap #8 closure): the primaries were already a
 * `GamutId` the render graph has a matrix for (shader `case 4u`); the SDR
 * transfer travels on `IngestDecision.transfer` ('bt709' for SDR BT.2020
 * containers), so the two axes stay orthogonal here.
 *
 * `cmyk`/`grayscale`/`unknown` are not gamuts. `cmyk` folds to 8-bit sRGB on
 * the vips-icc path; `unknown` routes to 'unsupported' (its identity is still
 * computed here but not consumed); `grayscale` takes the default path. All
 * three converge to 'srgb', and this function is the single place that lands.
 *
 * WHY THIS FOLD EXISTS, AND WHY IT IS A TEMPORARY SHAPE: `ColorSpaceId` is a
 * flat union mixing three semantic categories — real gamut tags, colour
 * MODELS ('cmyk': a four-ink print model with no RGB primary triangle),
 * CHANNEL ORGANISATIONS ('grayscale') — plus an epistemic state ('unknown'
 * means identification failed, not a colour fact). GamutId cannot express
 * the non-gamut members, so this switch is the single licensed place where
 * they are collapsed into a colour-true RGB gamut. Known costs of keeping
 * this shape:
 *   1. The vocabulary is CLOSED against an open ICC world — Lab, XYZ,
 *      DCI-P3 (D56 white point), ACEScg and N-channel profiles all land in
 *      'unknown' and are honestly rejected today.
 *   2. The CMYK fold is ONE-WAY and irreversible at the identity level: the
 *      asset registers as sRGB and loses its CMYK semantics (the retained
 *      raw source can re-derive them, but nothing downstream reads CMYK).
 *      Any future print-colour-management work (soft proofing, CMYK export)
 *      must reopen the ingest identity model FIRST.
 *   3. ONE TAG cannot carry multi-fact metadata: AVIF ships `colr(prof)` +
 *      `colr(nclx)` together and the sniffer picks one by precedence; the
 *      transfer axis already had to escape this enum via the
 *      `metadata.raw.transfer` side channel — white-point variants
 *      (DCI-P3 vs Display-P3) would repeat that escape.
 *
 * THE FUTURE REFACTOR, in two steps, only when actually triggered (print
 * colour management or multi-model support — do NOT start speculatively):
 *   Step 1 — replace the flat union with a discriminated union produced by
 *     the sniffers: `{kind:'gamut', gamut} | {kind:'model', model} |
 *     {kind:'unknown'}`. This function then NARROWS instead of folds: the
 *     'gamut' arm maps 1:1, and model/unknown become explicit non-gamut
 *     outcomes the decision matrix routes deliberately (CMYK stops being
 *     silently folded at the identity level). The blast radius stays inside
 *     the ingest pipeline (~15-20 files: sniffers, decision matrix, this
 *     fold, the oracle) — render/storage/egest never touch this type.
 *   Step 2 — with print CM, replace the tag with structured colour facts
 *     `{primaries, transfer, profile}` so CMYK identity survives end to end
 *     and this switch dissolves into a trivially-total primaries mapping.
 * Until then, adding a member means syncing FOUR places (this vocabulary,
 * GamutId, this switch, the shader matrix) — the missing-default compile
 * error above is the guard that turns that tax into a checklist.
 *
 * Lives in the policy layer (moved verbatim from `files/strategy/ingest.ts`,
 * which re-exports it): a pure vocabulary fold between the two colour
 * vocabularies is a judgement primitive, not an ingest-orchestration concern,
 * and both the file layer and colour-adjacent consumers share it. The
 * `ColorSpaceId` import is the whitelist's one licensed type-only upward edge
 * (see the module docstring).
 */
export function colorSpaceToGamut(cs: ColorSpaceId): GamutId {
  switch (cs) {
    case 'srgb':
    case 'cmyk':
    case 'grayscale':
    case 'unknown':
      return 'srgb';
    case 'display-p3':
      return 'display-p3';
    case 'adobe-rgb':
      return 'adobe-rgb';
    case 'prophoto-rgb':
      return 'prophoto-rgb';
    case 'rec2020':
      return 'rec2020';
  }
}

/**
 * Defensive type guard & mapper for loose color-space STRINGS — the lenient
 * sibling of {@link colorSpaceToGamut}.
 *
 * DIVISION OF LABOR between the two Q4 folds:
 *   - {@link colorSpaceToGamut} takes the STRICT, sniffed `ColorSpaceId`
 *     vocabulary tag and folds it EXHAUSTIVELY (compile fails when the tag
 *     vocabulary grows).
 *   - THIS function takes an arbitrary raw string (a free-form ICC profile
 *     color-space name, possibly nullish) and resolves the known ICC aliases
 *     ('p3', 'adobergb', 'romm-rgb', 'bt2020', ...) to their canonical
 *     `GamutId`, falling back to 'srgb' for anything unrecognized or non-RGB
 *     (CMYK / grayscale / unknown). It names no `ColorSpaceId` — it runs one
 *     step BEFORE that vocabulary exists.
 *
 * Lives here (moved verbatim from `core/types/primitives.ts`): an alias
 * resolution judgement, not vocabulary — the types file must stay a pure
 * leaf word list, and this is exactly the kind of shared colour decision
 * this layer consolidates.
 *
 * ON THE NAME: it follows the policy-layer `normalize` convention (see the
 * module docstring) — a completion primitive that folds a loose alias string
 * up to the canonical `GamutId`, same family as {@link normalizeIdentity}.
 */
export function normalizeGamutId(val: string | null | undefined): GamutId {
  switch (val) {
    case 'display-p3':
    case 'p3':
      return 'display-p3';
    case 'adobe-rgb':
    case 'adobergb':
      return 'adobe-rgb';
    case 'prophoto-rgb':
    case 'prophoto':
    case 'romm-rgb':
      return 'prophoto-rgb';
    case 'rec2020':
    case 'bt2020':
      return 'rec2020';
    case 'srgb':
    default:
      return 'srgb';
  }
}

// ════════════════════════════════════════════════════════════════════════════════
// Q3 · Identity defaults — the weak-identity baseline and its normalizer
// ════════════════════════════════════════════════════════════════════════════════

/**
 * THE shared 8-bit sRGB colour-identity baseline — every weak caller that
 * omits identity axes falls back to these exact values (register, and any
 * consumer importing the constant). An ordinary 8-bit display asset genuinely
 * IS sRGB / srgb-trc, so this is the correct identity, not a lossy fallback.
 *
 * Lives in the policy layer (moved from `storage/asset/AssetService.ts`, which
 * re-exports it): the default is a colour judgement, and the ingest/dispatch
 * side needs the same default without importing the storage service. Every
 * axis is enumerated EXPLICITLY (including the two optional ones as
 * `undefined`) so the baseline always mirrors the full `ColorIdentity` shape —
 * an axis that silently appears on the type but not on the baseline would
 * smuggle a default rendering intent into every weak ingest.
 */
export const DEFAULT_COLOR_IDENTITY: ColorIdentity = {
  gamut: 'srgb',
  trc: 'srgb-trc',
  bitDepth: 8,
  dataFormat: undefined,
  // Absent filmic-white intent = SDR passthrough. Explicit (not omitted) so
  // the baseline enumerates EVERY ColorIdentity axis — its presence would be
  // a rendering intent this baseline never carries.
  rawWhiteDomain: undefined,
};

/**
 * Fill a partial colour identity up to a FULL one, per axis, against
 * {@link DEFAULT_COLOR_IDENTITY}: the three REQUIRED axes (`gamut` / `trc` /
 * `bitDepth`) take `partial.x ?? default.x`; the two OPTIONAL axes
 * (`dataFormat` / `rawWhiteDomain`) pass through verbatim — their `undefined`
 * is meaningful (no high-depth truth / no filmic intent), never a gap to fill.
 *
 * The single source of the weak-identity default, extracted verbatim from
 * `AssetService.register`'s per-axis fallback and shared with
 * `ImageDispatcher.resample`'s worker-result fallback, so the two can never
 * disagree about what an untagged identity IS.
 *
 * Pure: never mutates `partial`; the result always enumerates every axis
 * (the same explicit-axis discipline as the baseline itself).
 */
export function normalizeIdentity(partial?: Partial<ColorIdentity>): ColorIdentity {
  return {
    gamut: partial?.gamut ?? DEFAULT_COLOR_IDENTITY.gamut,
    trc: partial?.trc ?? DEFAULT_COLOR_IDENTITY.trc,
    bitDepth: partial?.bitDepth ?? DEFAULT_COLOR_IDENTITY.bitDepth,
    dataFormat: partial?.dataFormat,
    rawWhiteDomain: partial?.rawWhiteDomain,
  };
}

// ════════════════════════════════════════════════════════════════════════════════
// Q2 · Precision gates — the document depth predicate and the truth predicate
// ════════════════════════════════════════════════════════════════════════════════

/**
 * IS this document allowed to land a 16-bit master as its internal product —
 * the single authority deciding whether an internal composite / stamp session
 * / paint commit may register the f16 working container.
 *
 * ON THE NAME: a boolean predicate per the policy-layer `tell` convention
 * (see the module docstring) — boolean adjudications belong to the `tell`
 * family, the `Is` word root keeping the yes/no semantics while the `tell`
 * prefix marks the adjudication-primitive role. It answers exactly one
 * yes/no question about the document's declared bit depth. The former
 * gate-object API (a resolver
 * returning a struct with a boolean allowance plus derived fields) was
 * collapsed into this predicate: every field that struct carried was either
 * derivable from the single boolean (container = allowed ? 'rgba16float' :
 * undefined, trc = allowed ? 'linear' : 'srgb-trc') or a pass-through echo
 * of the input (the depth itself), so the callers that consumed only the
 * boolean field — which was all of them — now read the boolean directly.
 *
 * THE JUDGEMENT: read the DOCUMENT's own asset bit depth (`frame.assetId` ->
 * `assets.getPooled().bitDepth`), exactly the authority the export path uses; a
 * participating layer's format never inflates the product. Documents deeper
 * than 8-bit (`> 8`, so 16-bit AND 32-bit) may register the f16 master;
 * 8-bit documents fall 8-bit only (registering a 16-bit master an 8-bit codec
 * chain cannot honor was the prior refactor's regression).
 *
 * WHY `> 8` AND NOT `=== 16`: the criterion aligns this predicate with the
 * composite-side truth predicate {@link hasHighDepthTruth}, which reads the
 * same `> 8`. The previous `=== 16` whitelist split ONE document into two
 * treatments: a 32-bit document's paint commits cut its product to 8-bit
 * (gate closed) while the same document's composite bakes landed a 16-bit
 * master (truth predicate open). This change closes that gap — and is a
 * deliberate BEHAVIOR CHANGE for 32-bit documents: their paint products now
 * register the f16 master instead of an 8-bit WebP product. f16 is the
 * already-adjudicated editing container ("true 16-bit master" adjudication);
 * whether a 32-bit document should keep full f32 editing state is a separate
 * question outside this predicate's job (a future project, not a gate here).
 *
 * FAIL-CLOSED: missing asset, `undefined`, or any corrupt depth value is NOT
 * high depth — the predicate answers false toward the cheaper,
 * always-honorable 8-bit track, never inflates.
 *
 * It lives in the dependency-free policy layer so CORE services (painting.ts)
 * and worker code import it without the render-graph module graph. Pure so
 * the unit tests pin it without any service wiring.
 */
export function tellIsHighDepth(docBitDepth?: number): boolean {
  // `?? 0` is the fail-closed guard: a missing depth reads as 0 (never high
  // depth); a corrupt NaN already fails `> 8` on its own.
  return (docBitDepth ?? 0) > 8;
}

/**
 * The ColorIdentity a gated commit registers for its 16-bit master: the
 * working gamut, linear TRC, 16-bit, f16 container. Kept next to the depth
 * predicate so every registration site (paint commit) and the tests that pin
 * them share one literal source of truth — a repeated-overwrite commit must
 * land here on every stroke.
 *
 * ON THE NAME: WORKING states what the identity IS — the identity of the
 * working-space editing container a commit produces (working gamut, linear
 * TRC, f16 storage). The former MASTER name overloaded "master" (which
 * elsewhere means the original file's untouched high-depth source), so the
 * name now points at the actual referent.
 *
 * `gamut` pins the LITERAL `'prophoto-rgb'` instead of reading `WORKING_GAMUT`
 * from `gamut.ts`: policy.ts must not import `./gamut` (gamut re-exports
 * {@link tellCanvas2dGamut} FROM this module; the reverse edge would close a
 * cycle). Pinning the literal is the accepted price of breaking that cycle,
 * and a golden test asserts the literal === `WORKING_GAMUT` so the two can
 * never silently drift.
 */
export const HIGH_DEPTH_WORKING_IDENTITY = {
  gamut: 'prophoto-rgb',
  trc: 'linear',
  bitDepth: 16,
  dataFormat: 'rgba16float',
} as const;

/**
 * Whether an identity CARRIES high-depth truth right now: `bitDepth > 8` (a
 * master deeper than 8-bit) or a `dataFormat` container is present (the
 * naked-pixel predicate — its presence ⟺ `dec:${id}` holds the float truth).
 * `undefined` (no identity at all — unregistered asset) carries nothing.
 *
 * TWO DIFFERENT QUESTIONS, TWO DIFFERENT PRIMITIVES — do not conflate them,
 * even though they now share the same `> 8` criterion:
 *   - THIS predicate answers "does THIS identity hold high-depth truth?" —
 *     a property of the identity's own axes (composite bake's dual-track
 *     arbitration uses it).
 *   - {@link tellIsHighDepth} answers "MAY this DOCUMENT register a 16-bit
 *     master?" — a predicate over the document's declared baseline depth.
 * Both read `> 8`, so for every document depth the two answers agree (the
 * former `=== 16` gate that disagreed on 32-bit documents — ledger C4 — was
 * collapsed into {@link tellIsHighDepth}); the two primitives stay distinct
 * because their INPUTS stay distinct: an identity's own axes vs the
 * document's declared baseline.
 */
export function hasHighDepthTruth(
  id: Pick<ColorIdentity, 'bitDepth' | 'dataFormat'> | undefined,
): boolean {
  return !!id && (id.bitDepth > 8 || !!id.dataFormat);
}
