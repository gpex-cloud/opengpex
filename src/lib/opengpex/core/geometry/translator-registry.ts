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
 * translator-registry.ts — THE incremental inventory of geometry↔pixel
 * translator implementations (pure data; zero imports, zero side effects).
 *
 * ── Why this file exists ─────────────────────────────────────────────────────
 *
 * The dual-path architecture decision froze two standing iron rules for the
 * whole 2.x line:
 *
 *   ① Every NEW pixel-affecting operator must land on the unified seam: one
 *      key, one contract, a CPU/GPU dual backend — or an explicit display-only
 *      exemption.
 *   ② New business logic and command state must not add direct React Hooks
 *      dependencies (stop-loss around the existing `core/` react coupling so
 *      the 3.0 headless split stays feasible).
 *
 * A rule that lives only in a document decays, so this module turns the
 * inventory into data that a static guard test
 * (`tests/lib/opengpex/core/geometry/translator-registry.guard.test.ts`)
 * can enforce mechanically:
 *
 *   - CONTRACT_GROUPS  — the G1–G7 duplicated-contract families (re-verified
 *     against the tree after the P0 / P2-a / G6 consolidations collapsed part
 *     of the original 32-site census) plus the shader operator families that
 *     make the WGSL coverage rule checkable.
 *   - DOCUMENTED_EXCEPTIONS — intentional second semantics / kept private
 *     copies. Deleting one is a semantic decision, not cleanup; the guard
 *     fails if the symbol disappears without editing this registry.
 *   - MANUAL_TWINS — exact WGSL↔TS mirror pairs. Changing one side without
 *     the other breaks pixel-level cross-backend agreement; the lockstep
 *     obligation is written down here.
 *   - DISPLAY_ONLY_EXEMPTIONS — translations that never touch document
 *     pixels (ants / overlays / present-time passes) and are therefore exempt
 *     from rule ①. Every file under `core/engine/gpu/shaders/` must appear in
 *     a CONTRACT_GROUPS site or here, so an unregistered new shader fails the
 *     guard — that failure IS the "new operator must land on the unified seam"
 *     obligation, expressed mechanically.
 *
 * ── Maintenance contract (incremental, not a periodic rescan) ────────────────
 *
 * Adding or moving a translator? Update the relevant entry in the same change
 * that adds/moves the code. The guard keeps every `file`/`symbol` honest, so a
 * stale entry fails loudly instead of rotting silently. Removing an entry is
 * only legitimate when the implementation is genuinely gone AND the contract
 * was collapsed (not merely renamed).
 *
 * ── Path convention ──────────────────────────────────────────────────────────
 *
 * Every `file` below is relative to `src/lib/opengpex/` (the editor root),
 * e.g. `'core/geometry/poly-bool.ts'`. The guard resolves them against that
 * same root. WGSL symbols name functions that live inside embedded WGSL
 * string constants; they are verified by plain substring presence, same as
 * every other symbol.
 *
 * Snapshot basis: tree at commit 5f682bfc (2026-12-15), sites verified by
 * direct grep, not transcribed from the historical census document.
 */

/** Which side(s) of the seam carry the implementation of a contract group. */
export type TranslatorBackend =
  | 'cpu'
  | 'gpu'
  | 'dual'
  | 'display-only-delegated';

/** The part a file plays in its contract group. */
export type TranslatorSiteRole =
  | 'contract-authority'
  | 'counterpart'
  | 'consumer'
  | 'documented-exception';

/** One implementation/consumption location of a translator contract. */
export interface TranslatorSite {
  /** Path relative to `src/lib/opengpex/`. */
  file: string;
  /**
   * Symbol expected to appear verbatim in the file. For WGSL-carrying modules
   * this is usually an embedded WGSL function name. Optional: omit only when
   * file existence is the meaningful pin.
   */
  symbol?: string;
  role: TranslatorSiteRole;
}

/** A family of implementations of one geometric↔pixel contract. */
export interface TranslatorContractGroup {
  /** Stable group id: `G1..G7` for the census families, `SH-*` for shader families. */
  id: string;
  /** Human-readable contract statement. */
  name: string;
  /** Operator domain (selection / brush / color / filter / …) for the registry ledger. */
  domain: string;
  /** Where implementations live. */
  backend: TranslatorBackend;
  /** GPU key/cache system name, or 'none' when computed per request/dispatch. */
  cache: string;
  sites: TranslatorSite[];
}

/** An intentional kept copy or second semantics, with the reason it exists. */
export interface DocumentedExceptionEntry {
  id: string;
  /** Path relative to `src/lib/opengpex/`. */
  file: string;
  /** Symbols whose disappearance fails the guard. */
  symbols: string[];
  /** One-paragraph why: what breaks if this copy is "deduplicated" away. */
  why: string;
}

/** An exact WGSL↔TS mirror pair with a written lockstep obligation. */
export interface ManualTwinPair {
  id: string;
  gpuSide: { file: string; symbol: string };
  tsSide: { file: string; symbol: string };
  /** What must be mirrored when either side changes. */
  lockstep: string;
}

/** A translator exempt from iron rule ① because it never touches document pixels. */
export interface DisplayOnlyExemption {
  /** Path relative to `src/lib/opengpex/`. */
  file: string;
  symbol?: string;
  /** Why this translation is presentation-only. */
  why: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Contract groups
// ─────────────────────────────────────────────────────────────────────────────

/**
 * G1–G7 come from the 2026-12-15 all-tree translator census, re-verified
 * against the current tree AFTER the P0 (offset.worker rasterizer collapsed
 * into the vmask contract), P2-a (DP/shoelace consolidation through the
 * `core/geometry/public` worker import seam) and G6 (CPU EDT ↔ GPU JFA parity
 * gate) work: wand.worker's private shoelace/DP copies and poly-clip.ts's
 * private shoelace copy are gone (they consume the shared primitives now), so
 * the registry records today's facts, not the historical census counts.
 *
 * SH-* groups exist to make iron rule ① mechanically checkable: each embeds
 * WGSL under `core/engine/gpu/shaders/`, and the guard asserts that every
 * `.ts` file in that directory is claimed by exactly this list or by the
 * display-only exemption list. A new shader file that appears without a
 * registry entry is an unregistered pixel operator — the guard failure is the
 * signal to either land it on the unified seam or justify a display-only
 * exemption.
 */
export const CONTRACT_GROUPS: TranslatorContractGroup[] = [
  {
    id: 'G1',
    name: 'Even-odd rings → pixel coverage fill (selection/mask rasterization)',
    domain: 'selection/mask',
    backend: 'dual',
    cache: 'getVmaskKey resident coverage cache (prepareVmaskSources)',
    sites: [
      {
        file: 'core/geometry/operators/polygon.ts',
        symbol: 'scanlinePixelRuns',
        role: 'contract-authority',
      },
      {
        file: 'core/geometry/operators/polygon.ts',
        symbol: 'rasterizeRingsToMask',
        role: 'contract-authority',
      },
      {
        file: 'core/engine/gpu/shaders/vmask.ts',
        symbol: 'cs_main',
        role: 'counterpart',
      },
      {
        file: 'core/engine/pipeline/graph/build/prepareVmaskSources.ts',
        symbol: 'getVmaskKey',
        role: 'consumer',
      },
      {
        file: 'plugins/base/options/ClipOptions/workers/offset.worker.ts',
        symbol: 'rasterizeRingsToMask',
        role: 'consumer',
      },
    ],
  },
  {
    id: 'G2',
    name: 'Coverage → ring boundary tracing (outline recovery)',
    domain: 'selection/mask',
    backend: 'cpu',
    cache: 'none',
    sites: [
      {
        file: 'core/geometry/operators/polygon.ts',
        symbol: 'traceStaircaseLoops',
        role: 'contract-authority',
      },
      {
        file: 'core/geometry/operators/alpha.ts',
        symbol: 'traceAlphaRings',
        role: 'contract-authority',
      },
      {
        file: 'plugins/base/drawers/AIToolsDrawer/_shared/maskRings.ts',
        symbol: 'traceMaskRings',
        role: 'contract-authority',
      },
      {
        file: 'plugins/base/overlays/ClipOverlay/workers/wand.worker.ts',
        symbol: 'traceBoundary',
        role: 'counterpart',
      },
      {
        file: 'plugins/base/options/ClipOptions/workers/offset.worker.ts',
        symbol: 'morphTraceBoundary',
        role: 'counterpart',
      },
    ],
  },
  {
    id: 'G3',
    name: 'Point-in-polygon membership (even-odd hit test)',
    domain: 'hit-test',
    backend: 'cpu',
    cache: 'none',
    sites: [
      {
        file: 'core/geometry/operators/polygon.ts',
        symbol: 'isPointInPolygon',
        role: 'contract-authority',
      },
      {
        file: 'core/geometry/operators/point2d.ts',
        symbol: 'isPointInPathRings',
        role: 'counterpart',
      },
      {
        file: 'plugins/base/overlays/ClipOverlay/interactions/hitTest.ts',
        symbol: 'isPointInPolygon',
        role: 'consumer',
      },
      {
        file: 'plugins/base/overlays/PenOverlay/contribution.ts',
        symbol: 'isPointInPolygon',
        role: 'consumer',
      },
      {
        file: 'plugins/base/overlays/PenOverlay/pen/voidProber.ts',
        symbol: 'isPointInPathRings',
        role: 'consumer',
      },
      {
        file: 'plugins/base/overlays/ClipOverlay/workers/wand.worker.ts',
        symbol: 'pointInPolygon',
        role: 'documented-exception',
      },
    ],
  },
  {
    id: 'G4',
    name: 'Douglas–Peucker ring/polyline simplification',
    domain: 'ring postprocess',
    backend: 'cpu',
    cache: 'none',
    sites: [
      {
        file: 'core/geometry/operators/polygon.ts',
        symbol: 'simplifyRing',
        role: 'contract-authority',
      },
      {
        file: 'core/geometry/operators/polygon.ts',
        symbol: 'simplifyOpen',
        role: 'contract-authority',
      },
      {
        file: 'plugins/base/overlays/ClipOverlay/workers/wand.worker.ts',
        symbol: 'simplifyRing',
        role: 'consumer',
      },
      {
        file: 'core/geometry/operators/alpha.ts',
        symbol: 'simplifyRing',
        role: 'consumer',
      },
      {
        file: 'plugins/base/overlays/ClipOverlay/ants/antsPath.ts',
        symbol: 'simplifyPolygonForAnts',
        role: 'consumer',
      },
      {
        file: 'plugins/base/options/ClipOptions/workers/offset.worker.ts',
        symbol: 'morphSimplifyRing',
        role: 'documented-exception',
      },
      {
        file: 'plugins/base/drawers/AIToolsDrawer/bgremover/worker.ts',
        symbol: 'simplifyRDP',
        role: 'documented-exception',
      },
      {
        file: 'plugins/base/drawers/AIToolsDrawer/segmentation/worker.ts',
        symbol: 'simplifyRDP',
        role: 'documented-exception',
      },
    ],
  },
  {
    id: 'G5',
    name: 'Shoelace ring area (unsigned, plus sanctioned signed variant)',
    domain: 'ring measurement',
    backend: 'cpu',
    cache: 'none',
    sites: [
      {
        file: 'core/geometry/operators/polygon.ts',
        symbol: 'computeRingArea',
        role: 'contract-authority',
      },
      {
        file: 'core/geometry/poly-bool.ts',
        symbol: 'ringAreaShoelace',
        role: 'documented-exception',
      },
      {
        file: 'core/geometry/tessellate.ts',
        symbol: 'signedRingArea',
        role: 'documented-exception',
      },
      {
        file: 'core/geometry/poly-clip.ts',
        symbol: 'ringAreaFromCoords',
        role: 'consumer',
      },
      {
        file: 'plugins/base/overlays/ClipOverlay/workers/wand.worker.ts',
        symbol: 'computeRingArea',
        role: 'consumer',
      },
      {
        file: 'core/geometry/operators/alpha.ts',
        symbol: 'computeRingArea',
        role: 'consumer',
      },
      {
        file: 'plugins/base/overlays/PenOverlay/contribution.ts',
        symbol: 'computeRingArea',
        role: 'consumer',
      },
      {
        file: 'plugins/base/options/ClipOptions/workers/offset.worker.ts',
        symbol: 'computeRingArea',
        role: 'documented-exception',
      },
      {
        file: 'core/helpers/selection.ts',
        symbol: 'computeRingArea',
        role: 'consumer',
      },
      {
        file: 'plugins/base/drawers/AIToolsDrawer/segmentation/worker.ts',
        symbol: 'computeRingsArea',
        role: 'documented-exception',
      },
      {
        file: 'core/engine/gpu/shaders/sdf.ts',
        symbol: 'poly_area',
        role: 'documented-exception',
      },
    ],
  },
  {
    id: 'G6',
    name: 'Euclidean distance field (CPU exact EDT ↔ GPU 1+JFA dual-field)',
    domain: 'distance field',
    backend: 'dual',
    cache: 'none',
    sites: [
      {
        file: 'core/geometry/operators/distanceField.ts',
        symbol: 'computeEdt',
        role: 'contract-authority',
      },
      {
        file: 'core/engine/gpu/shaders/edtJfa.ts',
        symbol: 'cs_edt_jfa',
        role: 'counterpart',
      },
      {
        file: 'plugins/base/options/ClipOptions/workers/offset.worker.ts',
        symbol: 'computeEdt',
        role: 'consumer',
      },
    ],
  },
  {
    id: 'G7',
    name: 'Rings → SVG path serialization (plain M/L/Z and display-mode aware)',
    domain: 'display serialization',
    backend: 'cpu',
    cache: 'none',
    sites: [
      {
        file: 'core/geometry/operators/point2d.ts',
        symbol: 'ringsToPathData',
        role: 'contract-authority',
      },
      {
        file: 'core/geometry/operators/polygon.ts',
        symbol: 'polygonToSvgPathD',
        role: 'counterpart',
      },
      {
        file: 'core/geometry/operators/shape.ts',
        symbol: 'getSmoothSvgPath',
        role: 'consumer',
      },
      {
        file: 'core/layer/services/baking.ts',
        symbol: 'ringsToPathData',
        role: 'consumer',
      },
      {
        file: 'core/layer/utils.ts',
        symbol: 'ringsToPathData',
        role: 'consumer',
      },
    ],
  },

  {
    id: 'G8',
    name: 'Parametric gradient coverage field (linear/radial falloff weights)',
    domain: 'grade/mask',
    backend: 'dual',
    cache: 'gradient coverage bake key (prepareAdjustCoverage per-stage key parts)',
    sites: [
      {
        file: 'core/geometry/operators/gradient.ts',
        symbol: 'gradientCoverageWeight',
        role: 'contract-authority',
      },
      {
        file: 'core/engine/gpu/shaders/gradientCoverage.ts',
        symbol: 'cs_main',
        role: 'counterpart',
      },
    ],
  },

  // ── SH-* shader operator families (WGSL coverage ledger) ──

  {
    id: 'SH-COLOR-TRC',
    name: 'sRGB ⇄ linear-light TRC conversion (WGSL single definition)',
    domain: 'color',
    backend: 'gpu',
    cache: 'none',
    sites: [
      { file: 'core/engine/gpu/shaders/colorspace.ts', symbol: 'srgb_to_linear', role: 'contract-authority' },
    ],
  },
  {
    id: 'SH-INGEST',
    name: 'Layer source normalization into working gamut (flags layout + RAW intent)',
    domain: 'ingest',
    backend: 'gpu',
    cache: 'none',
    sites: [
      { file: 'core/engine/gpu/shaders/sourceNorm.ts', symbol: 'normalize_layer_source', role: 'contract-authority' },
    ],
  },
  {
    id: 'SH-ADJUST',
    name: 'Per-layer color adjustment chain and tone curves',
    domain: 'color adjust',
    backend: 'gpu',
    cache: 'none',
    sites: [
      { file: 'core/engine/gpu/shaders/adjust.ts', symbol: 'apply_adjust_chain', role: 'contract-authority' },
      { file: 'core/engine/gpu/shaders/adjustPre.ts', symbol: 'ADJUST_PRE_WGSL', role: 'counterpart' },
    ],
  },
  {
    id: 'SH-BLEND',
    name: 'Layer blend modes (separable + non-separable math)',
    domain: 'blend',
    backend: 'gpu',
    cache: 'none',
    sites: [
      { file: 'core/engine/gpu/shaders/blend.ts', symbol: 'fs_main', role: 'contract-authority' },
      { file: 'core/engine/gpu/shaders/blendMath.ts', symbol: 'clip_color', role: 'counterpart' },
    ],
  },
  {
    id: 'SH-LAYER',
    name: 'Layer rendering base WGSL (concatenated module composition)',
    domain: 'composite',
    backend: 'gpu',
    cache: 'none',
    sites: [
      { file: 'core/engine/gpu/shaders/layer.ts', symbol: 'LAYER_WGSL', role: 'contract-authority' },
    ],
  },
  {
    id: 'SH-BMASK',
    name: 'Bitmap mask combine pass (eraser/restore records → one combined texture)',
    domain: 'mask',
    backend: 'gpu',
    cache: 'none',
    sites: [
      { file: 'core/engine/gpu/shaders/bmaskCombine.ts', symbol: 'BMASK_COMBINE_FLAG_HARD', role: 'contract-authority' },
    ],
  },
  {
    id: 'SH-BRUSH-DAB',
    name: 'Texture-stamp (dab) brush rasterization',
    domain: 'brush',
    backend: 'gpu',
    cache: 'none',
    sites: [
      { file: 'core/engine/gpu/shaders/dab.ts', symbol: 'fs_dab', role: 'contract-authority' },
    ],
  },
  {
    id: 'SH-BRUSH-WET',
    name: 'Stroke-level wet-edges contour modulation (blur / re-weight / apply passes over the accumulated dab alpha)',
    domain: 'brush',
    backend: 'gpu',
    cache: 'none',
    sites: [
      { file: 'core/engine/gpu/shaders/dabWet.ts', symbol: 'encodeDabWetPasses', role: 'contract-authority' },
    ],
  },
  {
    id: 'SH-BRUSH-CARVE',
    name: 'Stroke-level texture carve (canvas-anchored pattern multiply over the accumulated dab alpha)',
    domain: 'brush',
    backend: 'gpu',
    cache: 'none',
    sites: [
      { file: 'core/engine/gpu/shaders/dabTexture.ts', symbol: 'encodeDabTextureCarve', role: 'contract-authority' },
    ],
  },
  {
    id: 'SH-BRUSH-CAP',
    name: 'Transfer-Opacity accumulation ceiling (per-stroke cap-map stamp pass + flag-guarded clamp over the accumulated dab alpha)',
    domain: 'brush',
    backend: 'gpu',
    cache: 'none',
    sites: [
      { file: 'core/engine/gpu/shaders/dabCap.ts', symbol: 'encodeDabCapClampPass', role: 'contract-authority' },
    ],
  },
  {
    id: 'SH-CLONE-COMPOSITE',
    name: 'Clone stamp offset-sampling composite (whole-stroke coverage alpha x frozen-source texel copy into the volatile accumulator)',
    domain: 'retouch',
    backend: 'gpu',
    cache: 'none',
    sites: [
      { file: 'core/engine/gpu/shaders/cloneComposite.ts', symbol: 'buildCloneCompositeWgsl', role: 'contract-authority' },
    ],
  },
  {
    id: 'SH-BRUSH-STROKE',
    name: 'Stroke swept-disc capsule extrusion and paint',
    domain: 'brush',
    backend: 'gpu',
    cache: 'vectorRasterCache (staticVectorRasterKey fingerprint, committed layers only)',
    sites: [
      { file: 'core/engine/gpu/shaders/stroke.ts', symbol: 'cs_extrude', role: 'contract-authority' },
    ],
  },
  {
    id: 'SH-TEXT',
    name: 'Instanced glyph text rasterization (vector spine)',
    domain: 'text',
    backend: 'gpu',
    cache: 'none',
    sites: [
      { file: 'core/engine/gpu/shaders/text.ts', symbol: 'fs_text', role: 'contract-authority' },
    ],
  },
  {
    id: 'SH-VECTOR-FACE',
    name: 'Face vector render strategy (CPU-prebuilt fill/outline vertex stream)',
    domain: 'vector shape',
    backend: 'gpu',
    cache: 'none',
    sites: [
      { file: 'core/engine/gpu/shaders/face.ts', symbol: 'vs_face', role: 'contract-authority' },
    ],
  },
  {
    id: 'SH-VECTOR-SDF',
    name: 'SDF vector shape rendering (primitives + polygon clip solver)',
    domain: 'vector shape',
    backend: 'gpu',
    cache: 'vectorRasterCache (staticVectorRasterKey fingerprint, committed layers only)',
    sites: [
      { file: 'core/engine/gpu/shaders/sdf.ts', symbol: 'sdf_polygon', role: 'contract-authority' },
      { file: 'core/engine/gpu/shaders/sdfMath.ts', symbol: 'sdf_ellipse', role: 'counterpart' },
      {
        file: 'core/engine/pipeline/graph/build/vectorRenderers/sdfPolygonSolver.ts',
        symbol: 'sdfSolverOutline',
        role: 'consumer',
      },
    ],
  },
  {
    id: 'SH-FILTER-GAUSS',
    name: 'Separable Gaussian blur compute passes',
    domain: 'filter',
    backend: 'gpu',
    cache: 'none',
    sites: [
      { file: 'core/engine/gpu/shaders/gaussian.ts', symbol: 'cs_gaussian', role: 'contract-authority' },
    ],
  },
  {
    id: 'SH-FILTER-MASKED',
    name: 'Masked filter composition (filter result over fallback under mask)',
    domain: 'filter',
    backend: 'gpu',
    cache: 'none',
    sites: [
      { file: 'core/engine/gpu/shaders/maskedFilterCompose.ts', symbol: 'sharpen_rgb', role: 'contract-authority' },
    ],
  },
  {
    id: 'SH-RESAMPLE',
    name: 'Integer-factor box-filter downsample (interactive low-res preview)',
    domain: 'resample',
    backend: 'gpu',
    cache: 'none',
    sites: [
      { file: 'core/engine/gpu/shaders/resample.ts', symbol: 'cs_downsample', role: 'contract-authority' },
    ],
  },
  {
    id: 'SH-FX',
    name: 'Layer effect compose passes (shadow / inner / overlay / gradient / stroke / mask bake)',
    domain: 'layer effects',
    backend: 'gpu',
    cache: 'none',
    sites: [
      { file: 'core/engine/gpu/shaders/effectGradientCompose.ts', symbol: 'EFFECT_GRADIENT_WORKGROUP', role: 'contract-authority' },
      { file: 'core/engine/gpu/shaders/effectInnerCompose.ts', symbol: 'EFFECT_INNER_WORKGROUP', role: 'contract-authority' },
      { file: 'core/engine/gpu/shaders/effectMaskBake.ts', symbol: 'cs_effect_mask_bake', role: 'contract-authority' },
      { file: 'core/engine/gpu/shaders/effectOverlayCompose.ts', symbol: 'EFFECT_OVERLAY_WORKGROUP', role: 'contract-authority' },
      { file: 'core/engine/gpu/shaders/effectShadowCompose.ts', symbol: 'EFFECT_SHADOW_WORKGROUP', role: 'contract-authority' },
      { file: 'core/engine/gpu/shaders/effectShadowSpread.ts', symbol: 'cs_effect_shadow_spread', role: 'contract-authority' },
      { file: 'core/engine/gpu/shaders/effectStrokeCompose.ts', symbol: 'cs_stroke_compose', role: 'contract-authority' },
    ],
  },
  {
    id: 'SH-EDT',
    name: 'GPU jump-flooding distance field passes (see G6 for the contract)',
    domain: 'distance field',
    backend: 'gpu',
    cache: 'none',
    sites: [
      { file: 'core/engine/gpu/shaders/edtJfa.ts', symbol: 'cs_edt_seed', role: 'contract-authority' },
    ],
  },
];

// ─────────────────────────────────────────────────────────────────────────────
// Documented exceptions
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Intentional private copies and second semantics. Each entry exists so that
 * a future "this looks duplicated, delete it" cleanup hits a registry why
 * instead of silently breaking a contract. The guard fails when any pinned
 * symbol disappears from its file.
 */
export const DOCUMENTED_EXCEPTIONS: DocumentedExceptionEntry[] = [
  {
    id: 'EXC-POLY-BOOL-PRIMITIVES',
    file: 'core/geometry/poly-bool.ts',
    symbols: ['ringAreaShoelace', 'evenOddContains'],
    why:
      'poly-bool.ts is loaded by TWO entry points: invert.worker.ts pulls it in via ' +
      'importScripts as a classic worker (module workers cannot use importScripts), so the ' +
      'module must stay completely import-free and carry its own private ring-area and ' +
      'even-odd containment primitives. They are part of the zero-import contract, not ' +
      'drift from the shared geometry primitives.',
  },
  {
    id: 'EXC-G4-OFFSET-MORPH',
    file: 'plugins/base/options/ClipOptions/workers/offset.worker.ts',
    symbols: ['morphSimplifyRing', 'morphSimplifyOpen'],
    why:
      'The morphological offset path simplifies clamped offset rings under its own epsilon ' +
      'policy inside the offset worker bundle. It deliberately did not join the P2-a ' +
      'consolidation of the shared simplify pair; collapsing it requires reconciling the ' +
      'epsilon policy first, so the private copy is registered instead of being treated as ' +
      'drift from operators/polygon.ts.',
  },
  {
    id: 'EXC-G4-BGREMOVER-RDP',
    file: 'plugins/base/drawers/AIToolsDrawer/bgremover/worker.ts',
    symbols: ['simplifyRDP'],
    why:
      'AI inference worker bundle (model lifecycle via the shared inference layer): mask ' +
      'post-processing simplifies traced contours with a self-contained recursive RDP and ' +
      'local perpDist. The bundle is independent of the editor geometry module graph; the ' +
      'copy is a registered keep, not an unconsolidated accident.',
  },
  {
    id: 'EXC-G4-SEGMENTATION-RDP',
    file: 'plugins/base/drawers/AIToolsDrawer/segmentation/worker.ts',
    symbols: ['simplifyRDP'],
    why:
      'SAM segmentation worker bundle: mask → polygon post-processing runs its own ' +
      'recursive RDP (with per-point rescaling before simplification) inside the AI worker. ' +
      'Registered keep for the same bundle-independence reason as the bgremover worker.',
  },
  {
    id: 'EXC-G5-OFFSET-AREA',
    file: 'plugins/base/options/ClipOptions/workers/offset.worker.ts',
    symbols: ['computeRingArea'],
    why:
      'The offset worker keeps a private unsigned shoelace over Point2D rings for its ' +
      'area gates. It did not join the P2-a consolidation (which collapsed the wand worker ' +
      'copy); registered keep so the remaining duplication is a visible decision.',
  },
  {
    id: 'EXC-G5-SEGMENTATION-AREA',
    file: 'plugins/base/drawers/AIToolsDrawer/segmentation/worker.ts',
    symbols: ['computeRingsArea'],
    why:
      'Sorts SAM mask candidates by area (largest first) inside the AI worker bundle. ' +
      'Registered keep for bundle independence, same as the segmentation RDP copy.',
  },
  {
    id: 'EXC-G5-TESSELLATE-SIGNED',
    file: 'core/geometry/tessellate.ts',
    symbols: ['signedRingArea'],
    why:
      'SIGNATURE DIFFERENCE, not duplication: signedRingArea keeps the sign (positive = ' +
      'screen-forward winding in y-down document coords) because ear-clipping, cross3 and ' +
      'the convexity test must agree on orientation. The shared computeRingArea is ' +
      'unsigned and would silently destroy the winding signal.',
  },
  {
    id: 'EXC-G5-SDF-POLY-AREA',
    file: 'core/engine/gpu/shaders/sdf.ts',
    symbols: ['poly_area'],
    why:
      'WGSL-local shoelace inside the polygon SDF solver: it measures the Sutherland–' +
      'Hodgman clip buffer (fixed-size arrays written by the GPU clipping passes), not user ' +
      'rings, so the TS ring-area primitive cannot replace it.',
  },
  {
    id: 'EXC-G3-WAND-POINT-IN-POLY',
    file: 'plugins/base/overlays/ClipOverlay/workers/wand.worker.ts',
    symbols: ['pointInPolygon'],
    why:
      'wand.worker is protocol-isolated (no editor types, no geometry service, speaks only ' +
      'WandRequest/WandResponse). Its ray-cast containment stays file-private by design; ' +
      'the shared primitives it could adopt (shoelace, DP) already come through the ' +
      'geometry public whitelist, but containment was kept local in the G3 review.',
  },
  {
    id: 'EXC-G2-BGREMOVER-TRACE',
    file: 'plugins/base/drawers/AIToolsDrawer/bgremover/worker.ts',
    symbols: ['traceContour'],
    why:
      'Legacy single-boundary trace kept ONLY as the test export surface (delegates to the ' +
      'shared traceMaskRings and returns the first ring). Deleting it breaks the worker ' +
      'test contract instead of simplifying anything.',
  },
];

// ─────────────────────────────────────────────────────────────────────────────
// Manual twins (WGSL ↔ TS exact mirrors)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Pairs where the WGSL and TS implementations are exact mirrors of one math
 * contract. There is no mechanical sync: changing either side WITHOUT the
 * other breaks the pixel-level cross-backend agreement the architecture
 * demands for geometry/selection operators. Treat every edit to one side as
 * an edit to both.
 */
export const MANUAL_TWINS: ManualTwinPair[] = [
  {
    id: 'TWIN-SDF-ELLIPSE',
    gpuSide: { file: 'core/engine/gpu/shaders/sdfMath.ts', symbol: 'sdf_ellipse' },
    tsSide: { file: 'core/layer/void-probe.ts', symbol: 'signedDistanceToEllipse' },
    lockstep:
      'Same segment-count ellipse distance approximation. The WGSL side renders ink; the ' +
      'TS side is the void-probe hit test. A different approximation order or segment count ' +
      'moves the rendered edge and the hit edge apart.',
  },
  {
    id: 'TWIN-VMASK-TIEBREAK',
    gpuSide: { file: 'core/engine/gpu/shaders/vmask.ts', symbol: 'p_test' },
    tsSide: { file: 'core/geometry/operators/polygon.ts', symbol: 'CENTER_OFFSET_X' },
    lockstep:
      'The shared CPU/GPU pixel-center rule (single rule document lives in polygon.ts): ' +
      'sample point = pixel center nudged by (+1/64, +1/128) in ring space, exact in f32. ' +
      'Both sides must keep identical offsets or GPU-cut and CPU-rasterized boundaries ' +
      'disagree on tie pixels (the boundary-pixel verdict the offset worker now inherits).',
  },
  {
    id: 'TWIN-STROKE-SWEPT-DISC',
    gpuSide: { file: 'core/engine/gpu/shaders/stroke.ts', symbol: 'cs_extrude' },
    tsSide: { file: 'core/layer/void-probe.ts', symbol: 'isPointInStrokeLayer' },
    lockstep:
      'The probe mirrors the stroke extrude model (sweep of discs along the trajectory, ' +
      'same radius/alpha semantics) so hit-testing matches what renders. The PenOverlay ' +
      'plugin capsule probe rides the same on-edge generosity via pointSegmentDistanceSq ' +
      'and HIT_TOLERANCE_PX exported from void-probe.ts. Geometry changes on the GPU side ' +
      'must update the probe the same way.',
  },
  {
    id: 'TWIN-GRADIENT-FALLOFF',
    gpuSide: { file: 'core/engine/gpu/shaders/gradientCoverage.ts', symbol: 'gradient_falloff_weight' },
    tsSide: { file: 'core/geometry/operators/gradient.ts', symbol: 'gradientCoverageWeight' },
    lockstep:
      'The exact linear/radial falloff contract of the parametric gradient coverage ' +
      '(axis projection with the segment-length-squared denominator; rotated elliptical ' +
      'normalized distance with the plateau ramp and the plateau-near-1 hard step; the ' +
      '1e-3 minimum radius/length clamps; the inverted complement). The TS side is the ' +
      'CPU authority (golden oracle tests); the WGSL side bakes the texel weights the ' +
      'coverage compositors sample. Same clamps, same epsilon, same branch structure on ' +
      'both sides — a formula change on either side must land on both, or the baked ' +
      'weights and the CPU grid diverge.',
  },
];

// ─────────────────────────────────────────────────────────────────────────────
// Display-only exemptions
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Translations that never affect document pixels, so iron rule ① does not
 * apply. This list and the CONTRACT_GROUPS sites together must claim every
 * `.ts` file under `core/engine/gpu/shaders/` (guard-enforced): an unclaimed
 * new shader file means an unregistered pixel operator.
 */
export const DISPLAY_ONLY_EXEMPTIONS: DisplayOnlyExemption[] = [
  {
    file: 'core/engine/gpu/shaders/mipmap.ts',
    symbol: 'MIPMAP_WGSL',
    why:
      'Mip-chain generation pass for the COMPOSITED document texture (the ' +
      'compose-once/view-many product): a full-screen bilinear-4-tap binomial ' +
      'downsample building each level so the view pass can trilinear-sample ' +
      'minified views without moiré. The document pixels were already produced ' +
      'by the composite; this is a view-sampling pyramid over them, so no CPU ' +
      'canonical applies.',
  },
  {
    file: 'core/engine/gpu/shaders/view.ts',
    symbol: 'VIEW_WGSL',
    why:
      'VIEW pass ("compose-once, view-many"): presentation-time camera transform of the ' +
      'already-composited document into the swapchain. The document state is untouched, so ' +
      'no CPU canonical is required.',
  },
  {
    file: 'core/engine/gpu/shaders/maskTint.ts',
    symbol: 'MASK_TINT_FLAG_USE_ALPHA',
    why:
      'Mask-coverage tint overlay blended over the presented frame as a UI affordance for ' +
      'the active mask; no document pixel is produced or changed by it.',
  },
  {
    file: 'plugins/base/overlays/ClipOverlay/ants/antsPath.ts',
    symbol: 'resolveAntsPath',
    why:
      'Marching-ants SVG path derivation with the AntsPathCache (four-key invalidation + ' +
      'drag fast path). Pure display of the selection boundary; the aa/na staircase modes ' +
      'intentionally reuse the G1 contract shape but the output is presentation only.',
  },
  {
    file: 'plugins/base/overlays/ClipOverlay/ants/AntsLayer.tsx',
    symbol: 'fillRule',
    why:
      'SVG DOM writer for the dual-path marching ants (evenodd fillRule); presentation of ' +
      'the path derived in antsPath.ts.',
  },
  {
    file: 'plugins/base/overlays/ClipOverlay/useFastSync.ts',
    symbol: 'polygonToSvgPathD',
    why:
      'React hook wiring the ants cache and G7-serialized path to the DOM SVG elements ' +
      '(and the lasso drag preview); presentation only.',
  },
  {
    file: 'plugins/base/overlays/RetouchOverlay/stroke/heal/healSession.ts',
    symbol: 'ensureConfinementMask',
    why:
      'Stroke-session confinement: selection rings → shared polygonToCoverage scanline ' +
      'rasterizer (core/engine/utils/pixel-utils) produces the session mask that gates where ' +
      'retouch dabs land during the live gesture. No canvas, no per-stroke GPU work; ' +
      'committed pixels flow through the brush/GPU commit pipeline, not through this ' +
      'translation.',
  },
  {
    file: 'plugins/base/overlays/RetouchOverlay/stroke/maskedFilter/session.ts',
    symbol: 'rasterizeCoverageWithCanvas',
    why:
      'Browser-delegated rings → coverage for the masked-filter stroke session preview ' +
      'path; the commit path re-enters the GPU pipeline. Exempt as display-delegated ' +
      'session mechanics.',
  },
  {
    file: 'plugins/base/overlays/EraserOverlay/stroke/session.ts',
    symbol: 'clip',
    why:
      'canvas2d clip("evenodd") confines erase/restore stamping to the selection during ' +
      'the mask-editing session (browser rasterizer delegation for session mechanics; the ' +
      'bake pipeline owns committed mask pixels). Registered as the G1 canvas-delegation ' +
      'exemption so the delegation stays a visible decision.',
  },
  {
    file: 'plugins/base/overlays/PenOverlay/pen/render.ts',
    symbol: 'buildPenOverlaySvg',
    why:
      'Pen editing overlay SVG (anchors, handles, outline preview) built per frame for the ' +
      'editor UI; never part of the document raster.',
  },
];
