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
 * migrators.ts — ALL legacy-document migrations on the load path, collected in
 * one module. `Hydrating.hydrate` runs the generic object recursion and calls
 * every migrator on each object it meets; each migrator gates itself on its
 * own precondition and is a no-op on already-migrated / modern records, so
 * they compose freely and undo-history snapshots migrate identically to live
 * frames (the recursion visits both).
 *
 * Contract shared by every migrator: mutate the record in place, never crash
 * on malformed legacy data (drop the low-value legacy artifact instead), and
 * delete the superseded keys so the in-memory tree carries only the modern
 * schema (saving then writes the new shape naturally — no format bump).
 *
 * @module core/storage/state/migrators
 */

import type {
  AdjustmentMask,
  AdjustmentState,
  ChannelMixState,
  ColorBalanceState,
  CurvesState,
  GradeState,
  LevelsState,
  LocalPolygon,
} from '@opengpex/editor/core/types';
import { isIdentityGrade } from '@opengpex/editor/core/helpers/adjustments';
import { LayerFactory } from '@opengpex/editor/core/layer/factory';

/**
 * Ordered category list — the fixed in-stage evaluation order (models.ts).
 * The trailing `'hsl'` entry is COMPLETENESS, not legacy reach: the pre-chain
 * flat layer fields this module migrates (see `LEGACY_GRADE_KEYS`) predate the
 * HSL arm entirely, so a legacy grade can never carry `hsl` and the entry is
 * unreachable below. It exists so a future reader does not mistake this list
 * for the category universe minus hsl — the lists here must mirror
 * `GRADE_CATEGORIES` / `GRADE_ARM_KEY` in `core/types/models.ts` /
 * `core/layer/amask.ts`.
 */
const GRADE_CATEGORIES = ['basic', 'levels', 'curves', 'channelMix', 'colorBalance', 'hsl'] as const;

const GRADE_ARM_KEY = {
  basic: 'adjustments',
  levels: 'levels',
  curves: 'curves',
  channelMix: 'channelMix',
  colorBalance: 'colorBalance',
  hsl: 'hsl',
} as const;

/** Categories whose arm is PRESENT in `g`, in evaluation order. */
function presentGradeCategories(g: GradeState) {
  return GRADE_CATEGORIES.filter((c) => g[GRADE_ARM_KEY[c]] !== undefined);
}

/** The discriminator for a grade bundle: FIRST present arm, 'basic' when empty. */
function gradeCategoryOf(g: GradeState) {
  const present = presentGradeCategories(g);
  return present.length ? present[0] : 'basic';
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

// ─── Vector brush: one stroke per layer → stroke collection ──────────────────

/**
 * Documents saved before the stroke-collection refactor stored the brush
 * payload as a single `strokeData`. It lifts verbatim into a one-element
 * `strokes` array — nothing is dropped. The stroke's box in that payload was
 * the layer's own bounding (points were layer-local), so the box is derived
 * from the layer bounding when missing.
 */
export function migrateLegacyStrokeCollection(result: Record<string, unknown>): void {
  if (!(result.strokeData && typeof result.strokeData === 'object' && !Array.isArray(result.strokes))) return;
  const sd = result.strokeData as { points?: unknown; box?: unknown };
  const bounding = (result.bounding ?? result.rect) as { w?: unknown; h?: unknown } | undefined;
  const legacyBox = {
    x: 0,
    y: 0,
    w: typeof bounding?.w === 'number' ? bounding.w : 0,
    h: typeof bounding?.h === 'number' ? bounding.h : 0,
  };
  const lifted = { ...(sd as Record<string, unknown>), box: sd.box ?? legacyBox };
  result.strokes = [lifted];
  delete result.strokeData;
}

// ─── Selection: per-tool clip slots → single confinement entity ─────────────

/**
 * Frames saved before the single-slot refactor stored selections in
 * `clipBoxes`, a record keyed by producing tool id. Under the old
 * mutually-exclusive-slot model only the slot referenced by `latestClipTool`
 * was ever visible on canvas — the other slots were unobservable hidden
 * state. So the load-time migration takes exactly that slot as the sole
 * selection and drops the rest, with no perceivable loss. A frame without
 * legacy slots but also without the new field (e.g. a hand-edited or
 * partially-persisted snapshot) normalizes to "no selection".
 */
export function migrateLegacyClipBoxes(result: Record<string, unknown>): void {
  if (result.clipBoxes && typeof result.clipBoxes === 'object') {
    const legacyBoxes = result.clipBoxes as Record<string, unknown>;
    const activeTool = (result.latestClipTool as string) || 'rect';
    if (result.confinement === undefined || result.confinement === null) {
      const slot = legacyBoxes[activeTool];
      // Only polygon selections migrate. Slots predating the polygon
      // unification carry plain rect shapes the ants/mask pipeline cannot
      // render — dropping the (ancient, low-value) selection beats
      // crashing the overlay.
      const isPolygon =
        !!slot && typeof slot === 'object' && Array.isArray((slot as { rings?: unknown }).rings);
      result.confinement = isPolygon ? slot : null;
    }
    delete result.clipBoxes;
  } else if (result.latestClipTool !== undefined && result.confinement === undefined) {
    result.confinement = null;
  }
}

// ─── Bitmap mask: defensive inverted-record reset ────────────────────────────

/**
 * Before the restore-family landed, v2 had NO producer of `inverted: true`
 * bmask records, but a hypothetical legacy import must not load one verbatim —
 * under the two-family combine semantics an inverted record would silently
 * change meaning (restore max instead of erase product). Restore-eraser
 * strokes are now a legitimate inverted producer and always stamp
 * `painted: true` on their records — so the bit is cleared ONLY on unpainted
 * records (a pre-restore legacy entry can never carry `painted`).
 * VectorMask has no assetId/bounds, so it never matches.
 */
export function migrateLegacyBmaskInverted(result: Record<string, unknown>): void {
  if (
    result.inverted === true &&
    result.painted !== true &&
    typeof result.assetId === 'string' &&
    result.bounds !== undefined
  ) {
    result.inverted = false;
  }
}

// ─── Grade: flat per-category fields → ONE adjustment mask ──────────────────

/** The pre-chain flat layer fields, read loosely off a hydrating record. */
interface LegacyGradeFields {
  adjustments?: unknown;
  curves?: unknown;
  levels?: unknown;
  channelMix?: unknown;
  colorBalance?: unknown;
  adjustmentConfinement?: unknown;
}

const LEGACY_GRADE_KEYS = [
  'adjustments', 'curves', 'levels', 'channelMix', 'colorBalance', 'adjustmentConfinement',
] as const;

/**
 * Fold the legacy flat grade fields of one LAYER record into a single
 * `AdjustmentMask`, deleting the six old keys and setting `adjustMasks` when
 * the fold yields a non-identity grade. Detected on the layer record itself
 * (a layer is the only object carrying `bounding` + numeric `cx`/`cy` +
 * `opacity`), so it runs wherever a layer lives — `layers.byId` of a live
 * frame, a history snapshot, a single-layer payload — without depending on
 * the container shape. Modern layers carry none of the legacy keys and pass
 * through untouched.
 *
 * Renders bit-identically to the old flat pipeline: all present arms go into
 * ONE mask, preserving the old single-stage fixed internal evaluation order.
 * A snapshot whose rings are not a non-empty array degrades to whole-layer
 * coverage; an all-identity grade yields NO mask even when a snapshot was
 * present (nothing to confine); a record that already carries `adjustMasks`
 * only has the legacy keys deleted (idempotent on re-hydration).
 */
/**
 * P5 kind merge: the dedicated `paint` layer kind was folded into `image`.
 * Persisted layers (live frames AND undo-history snapshots) carrying
 * `type:'paint'` rewrite to `image` verbatim — `metadata.sourceTool` stamps
 * ride forward untouched, so mosaic canvases and brush-provenance icons keep
 * working on the merged kind. Gates on its own precondition; no-op on modern
 * records (post-P5 writers never emit 'paint').
 */
/**
 * P2 review: fillColor was hoisted from `metadata.fillColor` to a top-level
 * Layer field. Persisted layers (frames AND undo-history snapshots) carrying
 * the old carrier rewrite verbatim; a metadata object left empty by the move
 * is dropped. Gates on its own precondition; no-op on modern records.
 */
export function migrateLegacyFillColorCarrier(result: Record<string, unknown>): void {
  const meta = result['metadata'] as Record<string, unknown> | undefined;
  if (meta && meta['fillColor'] !== undefined) {
    if (result['fillColor'] === undefined) result['fillColor'] = meta['fillColor'];
    delete meta['fillColor'];
    if (Object.keys(meta).length === 0) delete result['metadata'];
  }
}

export function migrateLegacyPaintType(result: Record<string, unknown>): void {
  if (result['type'] === 'paint') {
    result['type'] = 'image';
  }
}

export function migrateLegacyLayerGrade(result: Record<string, unknown>): void {
  // Layer-record signature gate (see doc above) — cheap and shape-independent.
  if (
    !(
      typeof result.id === 'string' &&
      result.bounding !== undefined &&
      typeof result.cx === 'number' &&
      typeof result.cy === 'number' &&
      typeof result.opacity === 'number'
    )
  ) {
    return;
  }

  const legacy = result as LegacyGradeFields;
  const hadLegacy = LEGACY_GRADE_KEYS.some((k) => k in result);
  if (!hadLegacy) return;

  const grade: GradeState = {};
  if (isPlainObject(legacy.adjustments)) grade.adjustments = legacy.adjustments as unknown as AdjustmentState;
  if (isPlainObject(legacy.levels)) grade.levels = legacy.levels as unknown as LevelsState;
  if (isPlainObject(legacy.curves)) grade.curves = legacy.curves as unknown as CurvesState;
  if (isPlainObject(legacy.channelMix)) grade.channelMix = legacy.channelMix as unknown as ChannelMixState;
  if (isPlainObject(legacy.colorBalance)) grade.colorBalance = legacy.colorBalance as unknown as ColorBalanceState;

  let shape: LocalPolygon | undefined;
  const conf = legacy.adjustmentConfinement;
  if (isPlainObject(conf) && Array.isArray(conf.rings) && conf.rings.length > 0) {
    shape = conf as unknown as LocalPolygon;
  }

  for (const k of LEGACY_GRADE_KEYS) delete result[k];

  if (Array.isArray(result.adjustMasks)) return;

  if (!isIdentityGrade(grade)) {
    const mask: AdjustmentMask = {
      id: LayerFactory.newAdjustMaskId(),
      category: gradeCategoryOf(grade),
      grade,
      enabled: true,
    };
    if (shape) mask.shape = shape;
    result.adjustMasks = [mask];
  }
}

// ─── Arrow marker: tail/head endpoints → a/b ─────────────────────────────────
/**
 * Documents saved before the marker plugin unified its straight-line family
 * (line / arrow / darrow) onto ONE endpoint model stored the arrow's endpoints
 * as `tail`/`head`. This migrator renames them to the family-standard `a`/`b`
 * so every reader downstream (tight bounds, containment, rescale, SDF
 * translation) sees the single shared shape. Gates on the markerData
 * discriminator and the legacy field names — a no-op on modern records; runs
 * on every object the hydration recursion meets (undo-history snapshots
 * migrate identically to live frames).
 */
export function migrateLegacyArrowEndpoints(result: Record<string, unknown>): void {
  const md = result['markerData'];
  if (!isPlainObject(md) || md['kind'] !== 'arrow') return;
  const tail = md['tail'];
  const head = md['head'];
  if (!isPlainObject(tail) || !isPlainObject(head)) return;
  md['a'] = { x: Number(tail['x']) || 0, y: Number(tail['y']) || 0 };
  md['b'] = { x: Number(head['x']) || 0, y: Number(head['y']) || 0 };
  delete md['tail'];
  delete md['head'];
}

// ─── Craft payloads: flat top-level fields → the `layer.crafts` container ────

/**
 * The flat top-level craft payload keys the pre-container v2 schema wrote
 * directly onto the layer record. The seven core `CraftPayloads` members plus
 * `markerData` (the plugin-merged member whose NAME is part of the persisted
 * contract; the migrator, like the payload gate, only needs the name).
 */
const CRAFT_TOP_LEVEL_KEYS = [
  'textData', 'strokes', 'dabData', 'strokeData', 'penData', 'penStyle', 'fillColor', 'markerData',
] as const;

/**
 * THE shared pure migrator for craft-payload containerization (single source,
 * wired into BOTH persistence entries):
 *   1. packed .gpex projects — called by v1t2 `sanitizeLayer` (its payload
 *      steps run on the unpacked records);
 *   2. local session replay — `migrateLegacyCraftContainer` below, called by
 *      `Hydrating.hydrate` on every record the recursion meets.
 *
 * Rule: when the layer record still carries ANY flat top-level payload and no
 * `crafts` container, aggregate every present payload into a fresh container
 * and DELETE the flat keys. Idempotent by construction — an already-migrated
 * record (container present, flat keys gone) passes through untouched, and a
 * record with neither container nor payloads is a no-op.
 *
 * ORDER CONTRACT: callers MUST run this AFTER their own legacy payload steps
 * (v1t2's color sanitation and the metadata.fillColor / strokeData→strokes
 * lifts; the Hydrating migrateLegacy* family). Those steps read and write the
 * FLAT top-level fields — running the aggregation first would make them read
 * empty and strand newly produced fields outside the container.
 */
export function migrateCraftsContainer(layer: Record<string, unknown>): void {
  // LAYER-RECORD GATE: the Hydrating recursion visits EVERY object — the
  // crafts container itself included. Folding inside a container record would
  // nest `crafts.crafts` (its members look exactly like flat top-level
  // payloads). A layer record always carries `id` + `bounding` (the same
  // signature gate `migrateLegacyLayerGrade` uses); a container record has
  // neither, so the fold only ever fires on genuine layer records.
  if (typeof layer['id'] !== 'string' || layer['bounding'] === undefined) return;
  if (layer['crafts'] !== undefined) return;
  let moved = false;
  const crafts: Record<string, unknown> = {};
  for (const key of CRAFT_TOP_LEVEL_KEYS) {
    if (layer[key] !== undefined) {
      crafts[key] = layer[key];
      delete layer[key];
      moved = true;
    }
  }
  if (moved) layer['crafts'] = crafts;
}

/**
 * Hydrating-side entry (local session replay and undo-snapshot hydration):
 * every layer the hydration recursion meets flows through here after the
 * other migrateLegacy* steps have run, so a legacy document lands on the
 * container schema in memory and the next save persists the new shape
 * naturally — no format bump. Pure delegation to the shared migrator.
 */
export function migrateLegacyCraftContainer(result: Record<string, unknown>): void {
  migrateCraftsContainer(result);
}
