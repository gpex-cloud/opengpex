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

import {EditorCommand, EditorContextValue} from '@opengpex/editor/core/types';
import type { PenPathData } from './pen/types';
import {writeFrameDraft} from '@opengpex/editor/core/state/drafts';
import {LayerFactory} from '@opengpex/editor/core/layer/factory';
import {LayerUtils} from '@opengpex/editor/core/layer/utils';
import {asLocalRect, asLocalPolygon, type LocalPolygon} from '@opengpex/editor/core/types';
import {getClipBox} from '@opengpex/editor/core/helpers/selection';
import {penBoundsPad, rebasePenDataToBounds} from './pen/transform';
import {CraftContainerAPI, resolveAutoGroupPlacement} from '../../drawers/CraftContainer/protocols';
import type { ColorValue } from '@opengpex/editor/core/color';
import * as P from './protocols';
import {committableSubpaths, deleteDraftPath, draftToPenPathData, isCommittableSubpath, type PenDraft, type PenDraftSubPath} from './pen/penState';
import {flattenDraftPath, penDataToFrameDraftPaths, ringsToPenSubPathsBudgeted} from './pen/geometry';
import {beginPenGesture, commitPenToolState, composePenToolState, endPenGesture, getActiveTarget, getEffectiveActiveTarget, getDraft, isUsablePenLayer, penPhaseFromDraft, publishActiveTargetScope, publishPenPhase, replaceDraft, setActiveTarget, setPenCommittedSelection, setDraftAnchorSelection, snapshotDraft, PEN_TOOL_ID} from './interactions';
import {srgbHexToColorValue, PEN_DEFAULT_FILL_HEX, type PenShapeStylePayload} from './contribution';
import { geometry } from '@opengpex/editor/core/geometry';

// ─── Shared helpers ────────────────────────────────────────────────────────────

/** Point ring in frame-local document pixels. */
type Ring = { x: number; y: number }[];

/**
 * The commit scope of the panel's three commit targets:
 * - 'all': every committable curve of the session (the historical behavior,
 *   also what a MISSING payload/scope field means — keyboard and API callers
 *   keep the old shape working unchanged).
 * - 'selected': only the curve holding the EFFECTIVE focus; every other
 *   curve stays in the draft for further editing.
 */
type PenCommitScope = 'all' | 'selected';

/**
 * Clears the frame's pen draft inside the CALLING command's undoable step:
 * the caller has already triggered (or will trigger) the step via its own
 * undoable command execution, and both writes land between the same
 * pre-execution checkpoint and the next commit — undo restores the mask /
 * selection / shape TOGETHER with the draft (the "undo brings the path
 * back" contract).
 */
function clearDraftInStep(ctx: EditorContextValue, frameId: string): void {
  const frame = ctx.state.frames.byId[frameId];
  if (!frame?.drafts?.[PEN_TOOL_ID]) return;
  ctx.actions.updateFrame(frameId, writeFrameDraft(frame, PEN_TOOL_ID, null));
  // The cleared draft invalidates a draft-scope pointer immediately (a
  // layer-scope pointer is untouched — the committed curve it names still
  // exists). The lifecycle resync would catch the stale pointer on the
  // frame change anyway; owning it here keeps the step self-contained.
  if (getActiveTarget()?.scope === 'draft') setActiveTarget(null);
}

/**
 * Consumes ONE draft curve (the 'selected' commit scope) inside the CALLING
 * command's undoable step — the same-step companion of
 * {@link clearDraftInStep}: the commit target (mask / selection / shape) and
 * this partial draft write land between the same pre-execution checkpoint,
 * so undo restores the committed result AND the full pre-commit draft.
 *
 * The curve is spliced out of the draft by index; every surviving curve
 * keeps its geometry untouched (indices shift down past the removal, exactly
 * like the whole-curve delete). When nothing with anchors survives the
 * removal, the entry is dropped entirely — the same lifetime rule the
 * whole-curve delete applies, so a husk-only draft never lingers as a
 * phantom "drawing" session. Both selection families clear here: the
 * consumed index is dead (it names nothing, or — for survivors — a DIFFERENT
 * curve), and a stale anchor pick on the consumed curve must not outlive it.
 * Returns the surviving draft (or null), so the caller can publish the
 * follow-up phase ('drawing' while curves remain, 'idle' otherwise).
 */
function removeDraftPathInStep(ctx: EditorContextValue, frameId: string, pathIdx: number): PenDraft | null {
  const frame = ctx.state.frames.byId[frameId];
  const draft = frame ? getDraft(frame) : null;
  if (!draft) return null;
  const remainingSubs = draft.subpaths.filter((_, i) => i !== pathIdx);
  const remaining = remainingSubs.some((s) => s.anchors.length > 0) ? { subpaths: remainingSubs } : null;
  ctx.actions.updateFrame(frameId, writeFrameDraft(frame, PEN_TOOL_ID, remaining));
  setDraftAnchorSelection(null);
  // The consumed index is dead for the unified pointer too — but only in
  // its draft scope (a layer-scope pointer names committed geometry the
  // splice never touches).
  if (getActiveTarget()?.scope === 'draft') setActiveTarget(null);
  return remaining;
}

/**
 * Resolves a commit scope into the subpaths the commit consumes:
 * - 'all' → every committable subpath of the session, `consumedIdx: null`
 *   (the whole draft clears in the same step).
 * - 'selected' → the single draft curve holding the EFFECTIVE pointer in its
 *   DRAFT scope, validated through the same committability predicate the
 *   whole-session commit uses (`consumedIdx` = its draft index, spliced out
 *   of the draft in the same step). Returns null when there is no effective
 *   pointer, the pointer sits on the LAYER scope (a committed curve must
 *   never be re-committed through the draft targets), or the focused curve
 *   carries no committable geometry — the caller HUD-errors and
 *   early-returns; the command self-guards here because keyboard and future
 *   callers bypass the panel's per-click scope check.
 */
function resolveScopeSubpaths(ctx: EditorContextValue, scope: PenCommitScope): { subs: PenDraftSubPath[]; consumedIdx: number | null } | null {
  const frame = ctx.activeFrame;
  if (!frame) return null;
  const state = composePenToolState(frame);
  if (scope !== 'selected') {
    return { subs: committableSubpaths(state), consumedIdx: null };
  }
  const target = getEffectiveActiveTarget(state.draft);
  if (!target || target.scope !== 'draft') return null;
  const sub = state.draft?.subpaths[target.pathIdx];
  if (!sub || !isCommittableSubpath(sub)) return null;
  return { subs: [sub], consumedIdx: target.pathIdx };
}

/**
 * Flattens the given draft subpaths (frame-local) to point rings. Closed
 * subpaths become closed rings; open subpaths become polylines (they still
 * mask fine as degenerate-thin rings — same as the lasso's open shape — but
 * the primary mask path is closed rings).
 */
function flattenSubpathsToRings(subs: PenDraftSubPath[]): { closed: Ring[]; open: Ring[] } {
  const closed: Ring[] = [];
  const open: Ring[] = [];
  for (const sub of subs) {
    const pts = flattenDraftPath(sub, P.PEN_FLATTEN_TOLERANCE_DOC_PX);
    if (!pts) continue;
    (sub.closed ? closed : open).push(pts);
  }
  return { closed, open };
}

/**
 * Orders rings OUTER-FIRST: containment-depth ascending, stable within a
 * depth. Downstream selection-slot consumers (boolean ops via `poly-clip`,
 * layer intersection) require every hole to appear AFTER its container; the
 * pen session yields rings in DRAW order, and a hole drawn before its
 * outline would otherwise be misread as an island. Depth (how many other
 * rings contain this one) increases monotonically into the nesting, so a
 * stable sort by depth satisfies the contract for any containment
 * structure. Even-odd consumers (ants, masks) are order-agnostic anyway.
 */
export function orderRingsOuterFirst(rings: { x: number; y: number }[][]): { x: number; y: number }[][] {
  const contains = (outer: { x: number; y: number }[], pt: { x: number; y: number }): boolean => {
    let inside = false;
    for (let i = 0, j = outer.length - 1; i < outer.length; j = i++) {
      const xi = outer[i].x, yi = outer[i].y;
      const xj = outer[j].x, yj = outer[j].y;
      if (((yi > pt.y) !== (yj > pt.y)) && (pt.x < (xj - xi) * (pt.y - yi) / (yj - yi) + xi)) inside = !inside;
    }
    return inside;
  };
  const depth = rings.map((r) => {
    if (r.length === 0) return 0;
    let count = 0;
    for (const other of rings) {
      if (other !== r && other.length >= 3 && contains(other, r[0])) count++;
    }
    return count;
  });
  return rings
    .map((r, i) => ({ r, d: depth[i], i }))
    .sort((a, b) => a.d - b.d || a.i - b.i)
    .map((e) => e.r);
}

function toLocalPolygon(rings: { x: number; y: number }[][]): LocalPolygon | null {
  const usable = orderRingsOuterFirst(rings.filter((r) => r.length >= 3));
  if (usable.length === 0) return null;
  const bounds = asLocalRect(ringsBounds(usable));
  return asLocalPolygon(usable as LocalPolygon['rings'], bounds);
}

function ringsBounds(rings: { x: number; y: number }[][]): { x: number; y: number; w: number; h: number } {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const ring of rings) {
    for (const p of ring) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

// ─── Commands ──────────────────────────────────────────────────────────────────

/**
 * cmd.pen_apply_mask — "Apply as Mask": flattens the committed curves' closed
 * rings (0.25 doc-px tolerance), converts them to an evenodd path shape,
 * projects frame-local → active-layer-local, and appends a feathered
 * VectorMask.
 *
 * Commit scope (payload `scope`): missing/absent = 'all' — every committable
 * curve of the session joins the mask and the whole draft clears (the
 * historical behavior, unchanged for keyboard/API callers). `scope:
 * 'selected'` — only the curve holding the EFFECTIVE focus joins the mask;
 * every other curve STAYS in the draft (phase re-published from the
 * surviving draft) and only that curve is removed from it. Both scopes run
 * inside ONE undoable step; the mask write, the draft write and the craft
 * deactivation are identical either way apart from the draft's fate.
 *
 * Deliberately commits LINEAR pathData, not cubics: the whole path-mask
 * ecosystem (parsePathDataToRings, boolean clipping, polygonToShape) speaks
 * M/L/Z only, and its parser silently drops C/Q commands — so curve data must
 * never enter the mask pipeline unflattened.
 *
 * undoable: true → one mask application is one undo step.
 */
const applyMaskCommand: EditorCommand<{ feather?: number; scope?: 'selected' }, void> = {
  id: P.CMD_APPLY_MASK,
  name: 'Apply Pen Path as Mask',
  undoable: true,
  execute: (ctx: EditorContextValue, payload?: { feather?: number; scope?: 'selected' }) => {
    const frame = ctx.activeFrame;
    const layer = ctx.activeLayer;
    if (!frame) return;
    if (!layer) {
      ctx.actions.setInteraction({ hud: { message: 'Select a layer first', type: 'error' } });
      return;
    }
    if (layer.locked) {
      ctx.actions.setInteraction({ hud: { message: 'Layer is locked', type: 'error' } });
      return;
    }

    const resolved = resolveScopeSubpaths(ctx, payload?.scope === 'selected' ? 'selected' : 'all');
    if (!resolved) {
      ctx.actions.setInteraction({ hud: { message: 'Selected path is not committable', type: 'error' } });
      return;
    }
    const { closed, open } = flattenSubpathsToRings(resolved.subs);
    const rings = [...closed, ...open];
    const poly = toLocalPolygon(rings);
    if (!poly) {
      ctx.actions.setInteraction({ hud: { message: 'No closed path to apply', type: 'error' } });
      return;
    }

    // Ring coordinates are frame-local; the mask must land in layer-local.
    const layerPoly = geometry.polygon.frameLocalToLayerLocal(poly, frame, layer);
    const shape = geometry.polygon.polygonToShape(layerPoly);
    const feather = payload?.feather ?? 0;

    ctx.layers.factory.updateLayer(frame.id, (tx) => {
      tx.edit(layer.id).applyMask(shape, { feather });
    });
    // Commit semantics: the draft write happens INSIDE this same undoable
    // step (undo restores the mask AND the path together — "undo brings the
    // path back"). The pen tool exits so the user lands on the canvas to
    // inspect the result. 'selected' scope removes only the consumed curve
    // and keeps the session alive on the surviving curves; 'all' clears the
    // draft and lands back on idle.
    if (resolved.consumedIdx !== null) {
      const remaining = removeDraftPathInStep(ctx, frame.id, resolved.consumedIdx);
      publishPenPhase(ctx.actions.setStateSignal, penPhaseFromDraft(remaining));
    } else {
      clearDraftInStep(ctx, frame.id);
      publishPenPhase(ctx.actions.setStateSignal, 'idle');
    }
    ctx.actions.executeCommand(CraftContainerAPI.commands.deactivate.uid);
  },
} as EditorCommand<{ feather?: number; scope?: 'selected' }, void>;

/**
 * cmd.pen_to_selection — "Convert to Selection": flattens the committed
 * curves' closed rings into a LocalPolygon and stores it as the frame's
 * selection (the lasso slot — an irregular polygon like any other), then
 * shows the marching ants by switching to clip mode with
 * latestClipTool='lasso'.
 *
 * Commit scope (payload `scope`): missing/absent = 'all' — every committable
 * curve joins the selection and the whole draft clears (the historical
 * behavior, unchanged for keyboard/API callers). `scope: 'selected'` — only
 * the curve holding the EFFECTIVE focus joins the selection; every other
 * curve STAYS in the draft (phase re-published from the surviving draft) and
 * only that curve is removed from it. Both scopes switch to clip mode and
 * run inside ONE undoable step.
 *
 * undoable: the selection write and the same-step draft write ride the
 * frame's undoable update path (undo restores selection AND draft).
 */
const toSelectionCommand: EditorCommand<{ scope?: 'selected' }, void> = {
  id: P.CMD_TO_SELECTION,
  name: 'Convert Pen Path to Selection',
  undoable: true,
  execute: (ctx: EditorContextValue, payload?: { scope?: 'selected' }) => {
    const frame = ctx.activeFrame;
    if (!frame) return;

    const resolved = resolveScopeSubpaths(ctx, payload?.scope === 'selected' ? 'selected' : 'all');
    if (!resolved) {
      ctx.actions.setInteraction({ hud: { message: 'Selected path is not committable', type: 'error' } });
      return;
    }
    // Open subpaths close implicitly (SVG fill semantics) — the same rule
    // the mask and shape-layer targets apply, so a frozen polyline is a
    // selectable region on every commit path.
    const { closed, open } = flattenSubpathsToRings(resolved.subs);
    const poly = toLocalPolygon([...closed, ...open]);
    if (!poly) {
      ctx.actions.setInteraction({ hud: { message: 'No path to select', type: 'error' } });
      return;
    }

    ctx.actions.setInteraction({ interactionMode: 'clip' });
    // The selection lands in the lasso slot — an irregular polygon like any
    // other, consumed by the existing selection machinery and re-importable
    // via Apply-as-Bezier. The draft write happens in this same undoable
    // step (undo restores the selection AND the path together): 'selected'
    // scope removes only the consumed curve and keeps the session alive on
    // the survivors; 'all' clears the draft and lands back on idle.
    ctx.actions.updateFrame(frame.id, { latestClipTool: 'lasso', confinement: poly });
    if (resolved.consumedIdx !== null) {
      const remaining = removeDraftPathInStep(ctx, frame.id, resolved.consumedIdx);
      publishPenPhase(ctx.actions.setStateSignal, penPhaseFromDraft(remaining));
    } else {
      clearDraftInStep(ctx, frame.id);
      publishPenPhase(ctx.actions.setStateSignal, 'idle');
    }
  },
} as EditorCommand<{ scope?: 'selected' }, void>;

/**
 * cmd.pen_apply_as_bezier — "Apply as Bezier": converts the frame's
 * current selection (`latestClipTool` slot) into an editable pen draft via
 * Schneider fitting (1.0 doc-px default). The draft replaces any existing
 * one — a non-empty draft requires a second press within the confirm
 * window (HUD-confirmed destructive swap).
 *
 * undoable: true → the conversion is one history step; undo restores the
 * previous draft (or no draft).
 */
const applyAsBezierCommand: EditorCommand<void, void> = {
  id: P.CMD_APPLY_AS_BEZIER,
  name: 'Apply Selection as Bezier',
  undoable: true,
  execute: (ctx: EditorContextValue) => {
    const frame = ctx.activeFrame;
    if (!frame) return;

    const box = getClipBox(frame);
    if (!box || box.rings.length === 0) {
      ctx.actions.setInteraction({ hud: { message: 'No selection to convert', type: 'error' } });
      return;
    }

    // HUD-confirmed swap: the first press while a draft is alive only arms
    // the confirm; the second press (however much later) performs the swap.
    if (getDraft(frame) !== null && !applyConfirmArmed) {
      applyConfirmArmed = true;
      ctx.actions.notifyHUD('Applying replaces the current pen draft — press again to confirm', 'error');
      return;
    }
    applyConfirmArmed = false;

    // Land the user in the pen tool first: the conversion's whole point is
    // anchor editing, and the phase signal the activation publishes is what
    // the panel keys off.
    ctx.actions.executeCommand(CraftContainerAPI.commands.activatePen.uid);

    // Anchor budget (pen panel slider, persisted in PenOverlay's scoped config
    // slice with read-only fallback to the legacy CraftDrawer slice when the
    // panel has not yet run its one-time migration): the fit tolerance adapts
    // until the draft fits within the budget, so a dense AI contour converts to
    // an editable anchor count instead of freezing the overlay.
    const penConfig = (ctx.state.pluginConfig[P.PenOverlayAPI.configKey] ?? {}) as P.PenOverlayConfig;
    const legacyConfig = (ctx.state.pluginConfig[CraftContainerAPI.legacyConfigKey] ?? {}) as { penAnchorBudget?: number };
    const budget =
      penConfig.penAnchorBudget ??
      legacyConfig.penAnchorBudget ??
      P.PEN_IMPORT_DEFAULT_ANCHOR_BUDGET;

    const fit = ringsToPenSubPathsBudgeted(box.rings, budget, P.PEN_IMPORT_FIT_TOLERANCE_DOC_PX);
    const subs = fit.subs;
    if (subs.length === 0) {
      ctx.actions.setInteraction({ hud: { message: 'Selection is too small to convert', type: 'error' } });
      return;
    }

    // Destructive swap: the replaced draft dies with this same undoable step
    // (the HUD confirm above owns the warning; undo restores the old draft).
    replaceDraft(ctx.actions, frame, { subpaths: subs });
    ctx.actions.notifyHUD(
      `Converted to ${fit.anchorCount} anchors (from ${fit.vertexCount} vertices)`,
      'info',
    );
  },
} as EditorCommand<void, void>;

/** Confirm latch for the destructive draft swap (armed by the first press). */
let applyConfirmArmed = false;

/**
 * cmd.pen_update_data — patches (or clears) a committed layer's `penData`.
 * Undoable; used by the edit-side Delete-key anchor deletion and any future
 * panel edits on committed paths.
 */
const updatePenDataCommand: EditorCommand<{ frameId: string; layerId: string; penData: PenPathData | null }, void> = {
  id: P.CMD_UPDATE_PEN_DATA,
  name: 'Update Pen Path Data',
  undoable: true,
  execute: (ctx: EditorContextValue, payload: { frameId: string; layerId: string; penData: PenPathData | null }) => {
    const frame = ctx.state.frames.byId[payload.frameId];
    const layer = frame?.layers.byId[payload.layerId];
    if (!frame || !layer || layer.type !== 'vector') return;
    // Member-level container change: merge through the single patchCraft
    // channel so sibling payloads in the container survive.
    ctx.actions.updateLayer(frame.id, layer.id, LayerUtils.patchCraft(layer, { penData: payload.penData ?? undefined }));
  },
};

/**
 * cmd.pen_cancel_draft — "Clear Draft": clears the frame's pen draft.
 * Undoable (undo restores the whole draft), so the press-and-hold
 * destructive confirmation the panel used to require is retired — a
 * mistake is one Cmd+Z away.
 */
const cancelDraftCommand: EditorCommand<void, void> = {
  id: P.CMD_CANCEL_DRAFT,
  name: 'Clear Pen Draft',
  undoable: true,
  execute: (ctx: EditorContextValue) => {
    const frame = ctx.activeFrame;
    if (!frame) return;
    if (!getDraft(frame)) return;
    replaceDraft(ctx.actions, frame, null);
    publishPenPhase(ctx.actions.setStateSignal, 'idle');
  },
} as EditorCommand<void, void>;

/**
 * cmd.pen_delete_path — deletes the WHOLE curve holding the EFFECTIVE
 * unified pointer (the explicit Cmd+click / release / dblclick / committed
 * pick, the receptive tail while drawing, or the lone-curve default). This
 * is the registered channel for the keyboard Delete key when no anchor is
 * picked (the keyboard branch only dispatches — the gesture grammar and the
 * undoable writes live here) and for the pen panel's "Clear Selected Path"
 * button.
 *
 * Pointer scope split:
 * - 'draft': the gesture grammar (begin → snapshot → splice → commit → end)
 *   splices the draft through the undoable draft command — one history step.
 * - 'layer': the named committed subpath is spliced from the layer's
 *   penData. With curves remaining, the padded-bounds rebase re-anchors the
 *   payload and re-derives the world centre (the same pose-preserving
 *   convention the stroke-width style path runs) inside the ONE undoable
 *   step; with none left, the emptied layer is removed through the standard
 *   layer-removal channel. The pointer and both anchor families clear
 *   either way, owned by the deletion (never deferred to the next resync
 *   pass). Undoable: removing a curve is one history step.
 *
 * No effective pointer → early return.
 */
const deletePathCommand: EditorCommand<void, void> = {
  id: P.CMD_DELETE_PATH,
  name: 'Delete Pen Curve',
  undoable: true,
  execute: (ctx: EditorContextValue) => {
    const frame = ctx.activeFrame;
    if (!frame) return;
    const target = getEffectiveActiveTarget(getDraft(frame));
    if (!target) return;

    if (target.scope === 'draft') {
      const draft = getDraft(frame);
      if (!draft) return;
      const st = beginPenGesture(frame);
      const before = snapshotDraft(st.draft);
      const next = deleteDraftPath({ draft: st.draft, selected: null, frozen: st.frozen }, target.pathIdx);
      commitPenToolState({ ...next, selected: null });
      // The consumed index invalidates the pointer and both anchor picks.
      // The publish passes the post-deletion draft explicitly: a
      // draft-emptying write has already dropped the gesture working copy,
      // and the frame object here still holds the pre-write payload.
      setActiveTarget(null);
      setDraftAnchorSelection(null);
      publishActiveTargetScope(ctx.actions.setStateSignal, frame, next.draft);
      endPenGesture(ctx.actions, frame, before, true);
      if (!next.draft) publishPenPhase(ctx.actions.setStateSignal, 'idle');
      return;
    }

    // Layer scope: splice the named subpath out of the layer's penData.
    const layer = frame.layers.byId[target.layerId];
    if (!isUsablePenLayer(layer)) return;
    const penData = layer.crafts?.penData;
    if (!penData || !penData.paths[target.pathIdx]) return;
    const remaining: PenPathData = { paths: penData.paths.filter((_, i) => i !== target.pathIdx) };

    // The removed index invalidates the pointer and both anchor picks inside
    // the same undoable step (surviving-index invalidation owned by the
    // deletion, never deferred to the next resync pass).
    setActiveTarget(null);
    setDraftAnchorSelection(null);

    if (remaining.paths.length >= 1) {
      // Remaining geometry re-anchors to the padded-bounds convention and
      // the world centre re-derives through the layer's world matrix, so
      // every surviving point stays exactly where it was on canvas — the
      // same pose-preserving rebaser the stroke-width style path runs.
      const rebase = rebasePenDataToBounds(remaining, penBoundsPad(layer.crafts?.penStyle));
      if (rebase) {
        const M = geometry.transform.getLayerWorldMatrix(layer);
        const growX = (rebase.bounding.w - layer.bounding.w) / 2;
        const growY = (rebase.bounding.h - layer.bounding.h) / 2;
        const dx = rebase.shift.x + growX;
        const dy = rebase.shift.y + growY;
        const newCx = layer.cx + M.a * dx + M.c * dy;
        const newCy = layer.cy + M.b * dx + M.d * dy;
        ctx.actions.updateLayer(frame.id, layer.id, {
          // Two container members change together (rebased anchors + shared
          // pose-preserving rebaser from the factory): ONE patchCraft
          // synthesis, per the multi-member update rule.
          ...LayerUtils.patchCraft(layer, { penData: rebase.penData }),
          ...ctx.layers.factory.rebaseToBounds({ x: newCx - rebase.bounding.w / 2, y: newCy - rebase.bounding.h / 2, w: rebase.bounding.w, h: rebase.bounding.h }),
        });
      } else {
        // No flattenable geometry survived (defensive — a non-empty payload
        // always flattens): plain splice keeps the payload container-safe.
        ctx.actions.updateLayer(frame.id, layer.id, LayerUtils.patchCraft(layer, { penData: remaining }));
      }
    } else {
      // The last curve died: the emptied layer leaves through the standard
      // removal channel, inside this same undoable step.
      ctx.layers.factory.removeLayers(frame.id, layer.id);
    }
    // The draft was untouched in this branch, so the stale-frame read here
    // resolves the same effective scope the live draft would.
    publishActiveTargetScope(ctx.actions.setStateSignal, frame);
  },
} as EditorCommand<void, void>;

/**
 * cmd.pen_create_shape — "Create Shape Layer": commits the session's paths as
 * a NEW `type:'vector'` layer carrying `penData` + `penStyle`, rendered by the
 * engine's face renderer (Phase 3). Open subpaths participate with SVG
 * auto-close semantics (a 2-anchor sliver has zero area and contributes
 * nothing visible). Anchors are shifted so the layer-local origin sits at the
 * flattened path bounds' top-left; `cx/cy` land at the box center in WORLD
 * space (marker `cmd.place` convention).
 *
 * Commit scope (payload `scope`): missing/absent = 'all' — every committable
 * curve lands on the new layer and the whole draft clears (the historical
 * behavior, unchanged for keyboard/API callers). `scope: 'selected'` — only
 * the curve holding the EFFECTIVE focus lands on the layer; every other
 * curve STAYS in the draft (phase re-published from the surviving draft) and
 * only that curve is removed from it. Both scopes use the same auto-group
 * placement and run inside ONE undoable step; the session ends (idle) only
 * when the 'all' draft clear empties it.
 *
 * undoable: true → one shape creation is one undo step.
 */
const createShapeCommand: EditorCommand<(PenShapeStylePayload & { scope?: 'selected' }) | undefined, void> = {
  id: P.CMD_CREATE_SHAPE,
  name: 'Create Pen Shape Layer',
  undoable: true,
  execute: (ctx: EditorContextValue, payload?: PenShapeStylePayload & { scope?: 'selected' }) => {
    const frame = ctx.activeFrame;
    if (!frame) return;

    const resolved = resolveScopeSubpaths(ctx, payload?.scope === 'selected' ? 'selected' : 'all');
    if (!resolved) {
      ctx.actions.setInteraction({ hud: { message: 'Selected path is not committable', type: 'error' } });
      return;
    }
    const subs = resolved.subs;
    if (subs.length === 0) {
      ctx.actions.setInteraction({ hud: { message: 'No path to commit', type: 'error' } });
      return;
    }

    // Flatten (frame-local == layer-local for the DRAFT) to measure bounds.
    const rings: Ring[] = [];
    for (const sub of subs) {
      const closedSub = { ...sub, closed: true };
      const pts = flattenDraftPath(closedSub, P.PEN_FLATTEN_TOLERANCE_DOC_PX);
      if (pts && pts.length >= 3) rings.push(pts);
    }
    if (rings.length === 0) {
      ctx.actions.setInteraction({ hud: { message: 'Path is too small for a shape layer', type: 'error' } });
      return;
    }
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const ring of rings) {
      for (const pt of ring) {
        if (pt.x < minX) minX = pt.x;
        if (pt.y < minY) minY = pt.y;
        if (pt.x > maxX) maxX = pt.x;
        if (pt.y > maxY) maxY = pt.y;
      }
    }
    const w = Math.max(1, maxX - minX);
    const h = Math.max(1, maxY - minY);

    const style: PenShapeStylePayload = {
      fill: payload?.fill ?? srgbHexToColorValue(PEN_DEFAULT_FILL_HEX),
      stroke: payload?.stroke ?? null,
    };
    // The boundary band extends HALF the stroke width beyond the path bounds
    // (round joins keep every band vertex within hw of the path; fill-only
    // faces keep a 0.75px AA hairline rim) — the layer's bounding must cover
    // it or the GPU transient (sized from the bounding) clips the outer band
    // on all four sides. The anchors shift by the same pad so the layer-local
    // origin stays the INFLATED bounds' top-left; symmetric padding keeps the
    // center (and therefore cx/cy) unchanged.
    const bandHalf = style.stroke ? style.stroke.width / 2 : 0.375;
    const pad = Math.ceil(bandHalf + 1); // +1px AA headroom

    // Shift anchors so the payload is layer-local (origin = inflated bounds top-left).
    const penData: PenPathData = {
      paths: subs.map((sub) => ({
        closed: sub.closed,
        anchors: sub.anchors.map((a) => ({ ...a, x: a.x - minX + pad, y: a.y - minY + pad })),
      })),
    };

    const worldCenter = geometry.space.localToWorld(minX + w / 2, minY + h / 2, frame.canvas);
    const layer = LayerFactory.createLayer('vector', {
      name: ctx.layers.factory.getNewLayerNameFor(frame, 'Pen Shape'),
      cx: worldCenter.x,
      cy: worldCenter.y,
      bounding: { w: w + pad * 2, h: h + pad * 2 },
      visible: true,
      crafts: {
        penData,
        penStyle: style,
      },
      metadata: { sourceTool: 'pen' },
    });

    // Craft auto grouping (may also create the group container for a second
    // consecutive member). All indices come precomputed from the same frame
    // snapshot — do NOT recompute against the frame after the first addLayer.
    const placement = resolveAutoGroupPlacement(frame);
    if (placement.group) {
      ctx.layers.factory.addLayer(frame.id, placement.group.layer, placement.group.insertAt);
    }
    if (placement.hostPatch) {
      ctx.layers.factory.patchLayer(frame.id, placement.hostPatch.layerId, { groupId: placement.hostPatch.groupId });
    }
    if (placement.groupId) layer.groupId = placement.groupId;
    ctx.layers.factory.addLayer(frame.id, layer, placement.insertAt);
    ctx.layers.factory.activate(frame.id, layer.id);

    // Same-step draft write: undo restores the shape layer AND the draft.
    // 'selected' scope removes only the consumed curve and keeps the session
    // alive on the surviving curves; 'all' clears the draft and lands on
    // idle.
    if (resolved.consumedIdx !== null) {
      const remaining = removeDraftPathInStep(ctx, frame.id, resolved.consumedIdx);
      publishPenPhase(ctx.actions.setStateSignal, penPhaseFromDraft(remaining));
    } else {
      clearDraftInStep(ctx, frame.id);
      publishPenPhase(ctx.actions.setStateSignal, 'idle');
    }
  },
} as EditorCommand<(PenShapeStylePayload & { scope?: 'selected' }) | undefined, void>;

/**
 * cmd.pen_release_to_draft — "Release Path to Draft" (LayerMenu on pen shape
 * layers): maps the layer's `penData` (layer-local) back into frame-local
 * draft subpaths and APPENDS them to the frame's existing draft as
 * independent new subpaths — never spliced onto an already-open tail — then
 * removes the layer. Because appending is lossless (the user's accumulated
 * draft survives), the old press-again destructive confirmation is retired;
 * a mistaken release is one undo away, and individual released curves can
 * be deleted one at a time afterwards (per-curve Delete, later batch).
 *
 * The selection focus moves to the FIRST released curve so the overlay
 * highlights what just landed. All writes ride this ONE undoable step:
 * undo re-adds the layer AND restores the previous draft in full.
 */
const releaseToDraftCommand: EditorCommand<{ frameId: string; layerId: string }, void> = {
  id: P.CMD_RELEASE_TO_DRAFT,
  name: 'Release Pen Path to Draft',
  undoable: true,
  execute: (ctx: EditorContextValue, payload: { frameId: string; layerId: string }) => {
    const frame = ctx.state.frames.byId[payload.frameId];
    const layer = frame?.layers.byId[payload.layerId];
    if (!frame || !layer || layer.type !== 'vector' || !layer.crafts?.penData) return;
    if (layer.role && layer.role !== 'host') return; // never release engine clones

    // Layer-local → frame-local with handle rebasing (handles are relative).
    const matrix = geometry.transform.getLayerLocalMatrix(layer, frame);
    const subs = penDataToFrameDraftPaths(layer.crafts.penData, (p) => matrix.apply(p));
    if (subs.length === 0) {
      ctx.actions.setInteraction({ hud: { message: 'Layer holds no path to release', type: 'error' } });
      return;
    }

    // Lossless append: existing subpaths stay untouched, the released ones
    // land after them as independent components. The draft write and the
    // layer removal land inside this command's single undoable step (the
    // replace channel also drops both anchor-level selections and settles
    // the freeze intent for the materialized draft).
    const existing = getDraft(frame);
    const newPathIdx = existing ? existing.subpaths.length : 0;
    const merged = existing ? { subpaths: [...existing.subpaths, ...subs] } : { subpaths: subs };
    replaceDraft(ctx.actions, frame, merged);
    publishPenPhase(ctx.actions.setStateSignal, 'drawing');

    // Focus handoff, explicit and ordered: the unified pointer lands on the
    // first released subpath (its draft-scope linkage drops any committed
    // pick), then both anchor-level selections drop explicitly. replaceDraft
    // already cleared the anchors; the null writes here keep the contract
    // local to this command so a future refactor of the replace channel
    // cannot silently strand a stale anchor selection.
    setActiveTarget({ scope: 'draft', pathIdx: newPathIdx });
    setPenCommittedSelection(null);
    setDraftAnchorSelection(null);
    // The release lands an explicit pointer; publishing keeps the panel
    // gates in step with the overlay highlight (the explicit pointer wins
    // over whatever the stale frame payload still holds).
    publishActiveTargetScope(ctx.actions.setStateSignal, frame);

    ctx.layers.factory.removeLayers(frame.id, layer.id);
    ctx.actions.notifyHUD(`Path released to the pen tool (${subs.length} subpath${subs.length > 1 ? 's' : ''})`, 'info');
  },
} as EditorCommand<{ frameId: string; layerId: string }, void>;

/**
 * cmd.pen_update_style — patches a committed shape layer's `penStyle`
 * (fill / stroke color / stroke width, used by the pen panel's dual-mode
 * binding). Undoable. A stroke WIDTH change re-runs the padded-bounds rebase:
 * the layer's extents key off the stroke width (penBoundsPad), so without the
 * rebase a thinner stroke would leave the shape clipped inside its old
 * visibleShape — same convention as anchor edits on the interaction side.
 */
const updatePenStyleCommand: EditorCommand<{
  frameId: string;
  layerId: string;
  patch: { fill?: ColorValue | null; strokeColor?: ColorValue; strokeWidth?: number };
}, void> = {
  id: P.CMD_UPDATE_PEN_STYLE,
  name: 'Update Pen Shape Style',
  undoable: true,
  execute: (ctx: EditorContextValue, payload: { frameId: string; layerId: string; patch: { fill?: ColorValue | null; strokeColor?: ColorValue; strokeWidth?: number } }) => {
    const frame = ctx.state.frames.byId[payload.frameId];
    const layer = frame?.layers.byId[payload.layerId];
    if (!frame || !layer || layer.type !== 'vector' || !layer.crafts?.penData) return;
    const current = layer.crafts.penStyle ?? {};
    const next = { ...current };
    if (payload.patch.fill !== undefined) next.fill = payload.patch.fill;
    if (payload.patch.strokeColor !== undefined || payload.patch.strokeWidth !== undefined) {
      const color = payload.patch.strokeColor ?? current.stroke?.color ?? null;
      const width = payload.patch.strokeWidth ?? current.stroke?.width ?? 0;
      next.stroke = color ? { color, width } : null;
    }
    const widthChanged =
      payload.patch.strokeWidth !== undefined && payload.patch.strokeWidth !== current.stroke?.width;
    if (!widthChanged) {
      // Member-level container change: merge through the single patchCraft
      // channel so sibling payloads in the container survive.
      ctx.actions.updateLayer(frame.id, layer.id, LayerUtils.patchCraft(layer, { penStyle: next }));
      return;
    }
    // Width changed: re-derive the padded bounds and re-anchor the payload so
    // every path point stays exactly where it was on canvas (single undoable
    // write carries geometry + style + frame together).
    const rebase = rebasePenDataToBounds(layer.crafts.penData, penBoundsPad(next));
    if (!rebase) {
      // Member-level container change: merge through the single patchCraft
      // channel so sibling payloads in the container survive.
      ctx.actions.updateLayer(frame.id, layer.id, LayerUtils.patchCraft(layer, { penStyle: next }));
      return;
    }
    const M = geometry.transform.getLayerWorldMatrix(layer);
    const growX = (rebase.bounding.w - layer.bounding.w) / 2;
    const growY = (rebase.bounding.h - layer.bounding.h) / 2;
    const dx = rebase.shift.x + growX;
    const dy = rebase.shift.y + growY;
    const newCx = layer.cx + M.a * dx + M.c * dy;
    const newCy = layer.cy + M.b * dx + M.d * dy;
    ctx.actions.updateLayer(frame.id, layer.id, {
      // Two container members change together (style + rebased anchors): ONE
      // patchCraft synthesis, per the multi-member update rule.
      ...LayerUtils.patchCraft(layer, { penStyle: next, penData: rebase.penData }),
      // Shared pose-preserving rebaser (factory).
      ...ctx.layers.factory.rebaseToBounds({ x: newCx - rebase.bounding.w / 2, y: newCy - rebase.bounding.h / 2, w: rebase.bounding.w, h: rebase.bounding.h }),
    });
  },
};


// ─── Export ────────────────────────────────────────────────────────────────────

export const PEN_OVERLAY_COMMANDS = [
  applyMaskCommand,
  toSelectionCommand,
  applyAsBezierCommand,
  cancelDraftCommand,
  deletePathCommand,
  updatePenDataCommand,
  updatePenStyleCommand,
  createShapeCommand,
  releaseToDraftCommand,
];

/** The frame's live draft as persistent PenPathData (empty when idle). */
export function sessionPenPathData(ctx: EditorContextValue): ReturnType<typeof draftToPenPathData> {
  const frame = ctx.activeFrame;
  if (!frame) return { paths: [] };
  return draftToPenPathData(composePenToolState(frame));
}
