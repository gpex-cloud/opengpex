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
'use client';

/**
 * Manual grade-write policy — the hot-tail rules that land one gesture on the
 * chain. Editing follows the gesture-based Undo coalescing pattern: the panel
 * command layer opens the gesture (`begin*Edit` snapshot) and the writes here
 * collapse into that single history step. Provenance note: masks written here
 * carry NO `origin` tag — absence means user-owned, so preset applications
 * and presets-panel resets never delete hand-written grades.
 *
 * @module plugins/base/drawers/AdjustmentDrawer/grading/manual-apply
 */

import type {
  AdjustmentState,
  AdjustmentMask,
  GradientCoverage,
  GradeCategory,
  GradeState,
  Layer,
  Frame,
  CurvePoints,
  CurvesState,
  HslBandsState,
  LevelsState,
  ChannelMixState,
  ColorBalanceState,
} from '@opengpex/editor/core/types/models';
import { MAX_ADJUSTMENT_MASKS_PER_LAYER } from '@opengpex/editor/core/types/models';
import { GRADE_ARM_KEY, createAdjustMask } from '@opengpex/editor/core/layer/amask';
import { LayerFactory } from '@opengpex/editor/core/layer/factory';
import type { EditorContextValue } from '@opengpex/editor/core/types';
import type { CurveChannel } from '../protocols';
import { readActiveAdjustEdit } from '../utils';
import { resolveEditableTail, projectSelectionToLayer } from '../utils-hotTail';
import { isIdentityGrade } from '@opengpex/editor/core/helpers/adjustments';

/**
 * The mask the panels are CURRENTLY editing (the edit-target signal), when it
 * is valid for `layer`: same layer, entry still on the chain (ANY category —
 * callers match their own category). `undefined` = tail mode — writes then
 * fall through to the ordinary hot-tail rules. A stale signal (deleted mask,
 * other layer) is inert by construction, never wrong-wired.
 */
export function readEditTargetMask(
  ctx: EditorContextValue,
  layer: Layer,
): AdjustmentMask | undefined {
  // Optional chains: minimal test-harness contexts may carry no state store.
  const raw = readActiveAdjustEdit(ctx.state);
  if (!raw || raw.layerId !== layer.id) return undefined;
  return (layer.adjustMasks ?? []).find((m) => m.id === raw.maskId);
}

/**
 * The grade value a panel should read-modify-write against: the EDIT TARGET's
 * arm when one is active for this category (secondary editing), else the
 * EDITABLE hot tail's arm (same category, same layer, coverage matching the
 * current selection), otherwise `undefined` — the panel then starts from its
 * defaults. MUST mirror `useHotTailGrade`'s resolution order or read-modify-
 * write commands would build on a different baseline than the panel displays.
 */
export function readPanelArm(
  ctx: EditorContextValue,
  category: GradeCategory,
): GradeArm | undefined {
  const { activeFrame, activeLayer } = ctx;
  if (!activeFrame || !activeLayer) return undefined;
  const target = readEditTargetMask(ctx, activeLayer);
  const carrier =
    target && target.category === category
      ? target
      : resolveEditableTail(ctx.geometry, activeFrame, activeLayer, category);
  return carrier?.grade[GRADE_ARM_KEY[category]];
}

/** Any category's parameter arm (the panels narrow by their own category). */
export type GradeArm = AdjustmentState | CurvesState | LevelsState | ChannelMixState | ColorBalanceState | HslBandsState;

/** HUD message when the per-layer mask cap blocks a new commit. */
export function capBlocked(ctx: EditorContextValue): boolean {
  ctx.actions.setInteraction({
    hud: {
      message: `Adjustment limit reached: ${MAX_ADJUSTMENT_MASKS_PER_LAYER} masks per layer. Delete one in the Layers panel to add another.`,
      type: 'error',
    },
  });
  return true;
}

// ─── Hot-tail grade writes ────────────────────────────────────────────────────

/** HUD message when the per-layer mask cap blocks a new commit. */

/**
 * Compute the next `adjustMasks` array for a write of one category's arm:
 * the EDIT TARGET is patched in place when one is active (secondary editing
 * of a historical entry — PS adjustment-layer semantics); otherwise the
 * EDITABLE hot tail is patched; otherwise a NEW single-category mask is
 * appended, carrying the frozen selection snapshot when one is active.
 * A soft selection edge births a soft mask edge: the snapshot's `feather`
 * radius (px) is inherited onto the new mask's mask-level `feather` field.
 * Returns `undefined` (no write) when the append hits the per-layer cap.
 */
export function nextMasksForArm(
  ctx: EditorContextValue,
  frame: Frame,
  layer: Layer,
  category: GradeCategory,
  arm: GradeArm,
): AdjustmentMask[] | undefined {
  const masks = layer.adjustMasks ?? [];
  // The raw target is read CATEGORY-AGNOSTIC because the sweep exemption
  // below must protect the targeted entry even when this write belongs to a
  // different category's panel; the patch branch matches the category.
  const rawTarget = readEditTargetMask(ctx, layer);
  const target = rawTarget && rawTarget.category === category ? rawTarget : undefined;
  const tail = target ? undefined : resolveEditableTail(ctx.geometry, frame, layer, category);
  const key = GRADE_ARM_KEY[category];
  let next: AdjustmentMask[];
  if (target) {
    // Secondary editing: the write lands on the targeted chain entry IN
    // PLACE — chain order (render order), coverage, gradient and feather are
    // all preserved; only the grade arm is rewritten.
    next = masks.map((m) => (m.id === target.id ? { ...m, grade: { ...m.grade, [key]: arm } } : m));
  } else if (tail) {
    next = masks.map((m) => (m.id === tail.id ? { ...m, grade: { ...m.grade, [key]: arm } } : m));
  } else {
    if (masks.length >= MAX_ADJUSTMENT_MASKS_PER_LAYER) {
      capBlocked(ctx);
      return undefined;
    }
    const shape = projectSelectionToLayer(ctx.geometry, frame, layer);
    const mask = createAdjustMask(category, arm as GradeState);
    // Manual write path: no `origin` tag — absence means user-owned, so preset
    // applications and presets-panel resets never delete hand-written grades.
    mask.id = LayerFactory.newAdjustMaskId();
    if (shape) {
      mask.shape = shape;
      // Birth inheritance — "soft selection → soft mask": the selection
      // snapshot carries its feather radius (`Polygon.feather`, px), so a
      // feathered selection must not hard-freeze into an unfeathered mask
      // (the confined grade would seam exactly where the selection was soft).
      // Only >0 inherits, keeping an unfeathered birth mask field-free.
      if (shape.feather) mask.feather = shape.feather;
    }
    next = [...masks, mask];
  }
  // Identity sweep — the generic residue cleanup: ANY ENABLED mask whose
  // grade has become entirely identity is pruned, selection snapshot or not
  // (ruling 2026-12-06, superseding the v2.0.65 carve-out that kept
  // selection-scoped identity masks): an identity grade renders nothing, so
  // the entry is pure LayersDrawer noise, and a frozen selection shape under
  // an identity grade is inert region info — re-derivable while the
  // selection stays active, meaningless once it is dismissed. DISABLED
  // masks are kept unconditionally: disabling is an explicit user decision,
  // so a disabled entry is user state too — pruning it would silently undo
  // that decision (the renderer already skips disabled masks, so keeping
  // one is a pure visual no-op).
  //
  // TWO carve-outs (ruling 2026-12-25):
  //  - GRADIENT-bearing masks survive: a drawn gradient is user-authored
  //    geometry that is NOT re-derivable from any live selection — it is the
  //    panel session's entity (gradient-first workflow: draw the mask, then
  //    adjust into it), not residue.
  //  - The EDIT TARGET survives: an entry under active editing is session
  //    state — zeroing every slider records the zeros instead of deleting
  //    the entry out from under the user.
  const editTargetId = rawTarget?.id;
  const pruned = next.filter(
    (m) =>
      m.enabled === false ||
      !isIdentityGrade(m.grade) ||
      !!m.gradient ||
      m.id === editTargetId,
  );
  return pruned;
}

/**
 * Write one category's arm through the hot-tail rules (one Redux write, one
 * undo step with the gesture's checkpoint). A selection snapshot rides the
 * SAME write when a new mask is born, matching "draw selection → adjust".
 *
 * `clipFeather` optionally patches the hot tail's MASK-level `feather` field
 * in the same write (the Clip Feather slider — a coverage property of the
 * mask record, not a member of the grade arm). It targets the EDITABLE tail
 * only: without one there is no mask to feather (the panel hides the row in
 * that state, so skipping is a defensive no-op, never a dropped user value —
 * a feather-only mask over an identity grade is pruned by the identity sweep
 * by design).
 */
export function writeArm(
  ctx: EditorContextValue,
  category: GradeCategory,
  arm: GradeArm,
  clipFeather?: number,
): void {
  const { activeFrame, activeLayer, actions } = ctx;
  if (!activeFrame || !activeLayer) return;
  // Feather rides the EDIT TARGET when one is active for this category
  // (secondary editing patches that entry's coverage properties), else the
  // editable hot tail.
  const target = readEditTargetMask(ctx, activeLayer);
  const featherMask =
    target && target.category === category
      ? target
      : clipFeather === undefined
        ? undefined
        : resolveEditableTail(ctx.geometry, activeFrame, activeLayer, category);
  const masks = nextMasksForArm(ctx, activeFrame, activeLayer, category, arm);
  if (!masks) return;
  const next = featherMask
    ? masks.map((m) => (m.id === featherMask.id ? { ...m, feather: Math.max(0, clipFeather!) } : m))
    : masks;
  actions.updateLayer(activeFrame.id, activeLayer.id, {
    adjustMasks: next.length ? next : undefined,
  });
}

// ─── Gradient coverage writes (the carrier-entry semantic) ────────────────────────────────────────────

/**
 * Commit a gradient coverage term onto the adjustment chain — the write side
 * of the gradient-mask canvas gesture. The gradient term is a COVERAGE
 * property of the mask record (like the Clip Feather slider), never a grade
 * member, so this rides the same adjustMasks Redux channel. Write-target
 * resolution order:
 *
 *  • `maskId` present (handle re-edit) — patch THAT mask's `gradient` term
 *    in place; unknown id is a silent no-op (the row was deleted mid-drag).
 *  • otherwise the category's EDIT TARGET — secondary editing patches the
 *    targeted entry's gradient, keeping its grade arm untouched.
 *  • otherwise the EDITABLE hot tail: its grade arm stays exactly as the
 *    user built it and gains/replaces the `gradient` term ("this panel's
 *    current adjustment now applies along the gradient"). Drawing again on a
 *    gradient-bearing tail REPLACES its gradient (the re-scope model); to
 *    open a new same-category step, disable the entry first.
 *  • otherwise (cold arm) — GRADIENT-FIRST birth: a new mask with an
 *    identity grade and just the gradient term (ruling 2026-12-25; the ACR
 *    draw-mask-first workflow). The mask survives the identity sweep via its
 *    gradient carve-out, IS the editable tail afterwards (no selection →
 *    shape match trivially holds), so subsequent slider writes patch it.
 *
 * REMOVAL (`gradient: undefined`) — the arm rows' toggle-off: the same
 * carrier resolution strips the term instead of writing one, and the chain
 * then runs the SAME identity sweep a grade write runs (an entry left with
 * an identity grade and no gradient renders nothing and is pure
 * LayersDrawer noise; the edit target survives as always). A removal on a
 * cold arm has no carrier to strip — a no-op.
 *
 * The mask-level `feather` field is NOT touched: the gradient's own falloff
 * is the feather (contract on `AdjustmentMask`). The active selection is
 * never consulted on the gradient path — a tail carrying a frozen shape
 * keeps it, and the product coverage becomes shape ∩ gradient (the
 * selection-intersection composition); the HUD hint for that case is the
 * gesture's job, not this function's.
 *
 * @returns the id of the carrier entry the write landed on (the masked
 * entry for a maskId patch, the resolved target/tail, or the newborn
 * gradient-first mask); `null` = no-op (no active layer, unknown maskId,
 * nothing to remove on a cold removal).
 */
export function applyGradient(
  ctx: EditorContextValue,
  category: GradeCategory,
  gradient: GradientCoverage | undefined,
  maskId?: string,
): string | null {
  const { activeFrame, activeLayer, actions } = ctx;
  if (!activeFrame || !activeLayer) return null;
  const masks = activeLayer.adjustMasks ?? [];

  if (maskId) {
    let hit = false;
    let next = masks.map((m) => {
      if (m.id !== maskId) return m;
      hit = true;
      return { ...m, gradient };
    });
    if (!hit) return null;
    if (!gradient) next = sweepAfterGradientRemoval(ctx, activeLayer, next);
    actions.updateLayer(activeFrame.id, activeLayer.id, {
      adjustMasks: next.length ? next : undefined,
    });
    return maskId;
  }

  // Edit target first, then the hot tail — same carrier the grade writes use.
  const target = readEditTargetMask(ctx, activeLayer);
  const carrier =
    target && target.category === category
      ? target
      : resolveEditableTail(ctx.geometry, activeFrame, activeLayer, category);
  if (carrier) {
    let next = masks.map((m) => (m.id === carrier.id ? { ...m, gradient } : m));
    if (!gradient) next = sweepAfterGradientRemoval(ctx, activeLayer, next);
    actions.updateLayer(activeFrame.id, activeLayer.id, {
      adjustMasks: next.length ? next : undefined,
    });
    return carrier.id;
  }

  // A removal on a cold arm has no carrier to strip — nothing to write.
  if (!gradient) return null;

  // Gradient-first birth on a cold arm: identity grade + the gradient term.
  if (masks.length >= MAX_ADJUSTMENT_MASKS_PER_LAYER) {
    capBlocked(ctx);
    return null;
  }
  const mask = createAdjustMask(category, {} as GradeState);
  mask.id = LayerFactory.newAdjustMaskId();
  mask.gradient = gradient;
  actions.updateLayer(activeFrame.id, activeLayer.id, {
    adjustMasks: [...masks, mask],
  });
  return mask.id;
}

/**
 * The identity sweep for the gradient-REMOVAL path — the same predicate a
 * grade write runs (`nextMasksForArm`): disabled / non-identity /
 * gradient-bearing / edit-target entries survive; an entry whose only term
 * was the stripped gradient and whose grade is identity is pure residue and
 * is pruned.
 */
function sweepAfterGradientRemoval(
  ctx: EditorContextValue,
  layer: Layer,
  masks: AdjustmentMask[],
): AdjustmentMask[] {
  const rawTarget = readEditTargetMask(ctx, layer);
  const editTargetId = rawTarget?.id;
  return masks.filter(
    (m) =>
      m.enabled === false ||
      !isIdentityGrade(m.grade) ||
      !!m.gradient ||
      m.id === editTargetId,
  );
}

// ─── Curves helpers ────────────────────────────────────────────────────────────

/**
 * Merge a channel-scoped `points` patch into a curves arm while keeping the
 * other channels intact.
 */
export function mergeCurves(
  current: CurvesState | undefined,
  channel: CurveChannel,
  points: CurvePoints,
): CurvesState {
  return { ...(current ?? {}), [channel]: points };
}

/**
 * Insert a control point into a channel's points array while keeping the list
 * sorted by x and preventing exact-x duplicates (which would confuse the
 * cubic-spline evaluator downstream). Endpoints at x=0 / x=1 are kept because
 * they anchor the curve — new points can nudge in-between them.
 */
export function insertPointSorted(
  points: CurvePoints,
  x: number,
  y: number,
): CurvePoints {
  const clampedX = Math.max(0, Math.min(1, x));
  const clampedY = Math.max(0, Math.min(1, y));
  const next: CurvePoints = [];
  let inserted = false;
  for (const p of points) {
    if (!inserted && p[0] > clampedX) {
      next.push([clampedX, clampedY]);
      inserted = true;
    }
    // Skip duplicates on x — the new point wins (Photoshop-style).
    if (p[0] === clampedX) continue;
    next.push([p[0], p[1]]);
  }
  if (!inserted) next.push([clampedX, clampedY]);
  return next;
}
