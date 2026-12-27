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

import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { useEditorState, useEditorServices } from '@opengpex/editor/core/context';
import type { Frame, Layer } from '@opengpex/editor/core/types';
import { CraftContainerAPI } from '../../drawers/CraftContainer/protocols';
import { LayersDrawerAPI, type LayerRowSelectedDetail } from '../../drawers/LayersDrawer/protocols';
import { PenOverlayAPI, PEN_HIT_TOLERANCE_SCREEN_PX } from './protocols';
import { deleteDraftAnchor, deleteCommittedAnchor, endActiveSubpath } from './pen/penState';
import { hitTestDraftSegment } from './pen/hitTest';
import { nearestPathAnchor } from './pen/bezier';
import { resolveDraftHoverIntent } from './pen/hoverIntent';
import { PEN_CURSOR_ADD_POINT, PEN_CURSOR_BASE, PEN_CURSOR_CONVERT, PEN_CURSOR_DIRECT_SELECT, PEN_CURSOR_NEW_PATH, PEN_CURSOR_REMOVE_POINT, PEN_INTENT_CURSORS } from './pen/cursors';
import { makeLayerPointMapping } from './pen/geometry';
import { canvasToScreen, getPenRubberTip } from './pen/render';
import {
  aimTargetAtPenLayer,
  beginPenGesture,
  clearPenFreezeIntent,
  commitPenToolState,
  composePenToolState,
  discardPenWork,
  endPenGesture,
  findCommittedPenLayerAt,
  findSegmentHitAt,
  getActiveTarget,
  getEffectiveActiveTarget,
  getPenCommittedSelection,
  getDraft,
  getDraftAnchorSelection,
  isDraftUnderMetaPress,
  isOwnDraftWrite,
  isUsablePenLayer,
  settlePenFreezeIntent,
  movePenRubberTip,
  penCommittedAnchorKey,
  penCommittedHandleKey,
  draftAnchorKey,
  draftHandleKey,
  draftEquals,
  penPhaseFromDraft,
  persistDraft,
  placePenRubberTip,
  publishActiveTargetScope,
  publishPenPhase,
  resolvePenSurfaceClaim,
  setPenAnchorHover,
  setPenCommittedSelection,
  setActiveTarget,
  setDraftAnchorSelection,
  snapshotDraft,
} from './interactions';
import { geometry } from '@opengpex/editor/core/geometry';

/**
 * usePenToolLifecycle: cursor feedback + keyboard grammar + lifecycle for
 * the pen tool.
 *
 * Cursor: the pen nib carries a badge announcing what the next plain press
 * does (see pen/cursors.ts): nothing = continue the open subpath, `*` = new
 * subpath, `o` = close, `/` = resume a frozen end, `+` = insert on segment,
 * `-` = delete anchor, `^` = Alt convert / retract the just-placed anchor's
 * out-handle, hollow arrow = drag a handle. The decision is the pure
 * `resolveDraftHoverIntent`, shared with the draw handler's press routing so
 * the badge can never promise something the press will not do. Committed
 * geometry (no session): `move` over anchors/handles (pen-edit drags them),
 * `+` over a committed segment, `*` elsewhere. Cmd/Ctrl held: the cursor
 * service's spring rule shows `move`. During a drag the owning handler owns
 * the cursor (same guard as the marker lifecycle).
 *
 * Keyboard (mirrors the pen operation grammar):
 * - Enter freezes the receptive subpath. A PURE freeze (2+ anchors) is zero
 *   write — only the session's freeze intent moves, so undoing afterwards
 *   hits the last real anchor placement, never an invisible step. Dropping a
 *   lone dangling anchor is a real geometry change and persists undoably.
 * - Esc ladder: BOTH anchor-level selections (draft + committed) → the
 *   unified curve pointer → freeze (Enter-equivalent) → leave the tool with
 *   the draft PRESERVED (PS-style work path). Mid-gesture lets the viewport
 *   handler cancel first.
 * - Delete/Backspace deletes the selected anchor — draft anchor (undoable
 *   draft write) or committed anchor (undoable command) — or, with no
 *   anchor picked, the whole curve holding the effective pointer through the
 *   registered command (draft scope splices the draft; layer scope splices
 *   the active layer's penData).
 * - Undo/redo need no interception here: the draft IS document state on
 *   `frame.drafts.pen`, so the plain per-frame history serves undo/redo and
 *   the resync pass below re-aligns session memory with the restored frame.
 *
 * Resync (single-point rule): whenever the active frame object is replaced
 * by something OTHER than this tool's own write (undo/redo, frame switch,
 * another tool's commit), session memory that references draft geometry by
 * index must be invalidated or it goes stale: the freeze intent clears, the
 * draft-anchor selection and the unified pointer are validated against the
 * restored payload (and dropped when their target is gone — a stale pick
 * would delete the wrong anchor), and the phase signal re-publishes. The
 * tool's own writes are recognized by payload reference and pass through
 * untouched.
 *
 * Layer linkage: the selectable curve set is `draft ∪ active pen layer`, so
 * the pointer's layer half must track the ACTIVE layer's real state as an
 * object (id + usability), acting only on genuine transitions — a style
 * patch replaces the layer record without touching any fact the set depends
 * on and must never move the pointer.
 */
export function usePenToolLifecycle(isPenMode: boolean) {
  const { state, activeFrame, activeLayer } = useEditorState();
  const { actions } = useEditorServices();
  const frameRef = useRef<Frame | null>(activeFrame);
  useLayoutEffect(() => { frameRef.current = activeFrame; });

  const isInteractingRef = useRef(false);
  useLayoutEffect(() => { isInteractingRef.current = !!state.interaction.isInteracting; });

  // Whether the last pointer position sat on a gizmo hit zone. The gizmo's
  // internal CursorService sync owns the hover channel there; the pen cursor
  // write must yield or it would paint the pen cursor over the handle (the
  // same yield rule ClipOverlay's hover pass runs). Tracked so modifier
  // key-ups re-evaluating at the last position also stay silent.
  const overGizmoRef = useRef(false);

  // ─── Resync: external frame identity changes invalidate session memory ─────
  // Where the draft came from decides whether its open tail is receptive:
  // a draft that MATERIALIZED (appeared from null, arrived with a frame
  // switch, or was already there when the tool was entered) starts frozen;
  // a draft that merely changed while drawing (undo of one anchor) stays
  // receptive. The three "materialized" signals are tracked here as the
  // previous run's facts.
  const hadDraftRef = useRef(false);
  const wasPenModeRef = useRef(false);
  const lastFrameIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activeFrame) return;
    const draft = getDraft(activeFrame);
    const hadDraft = hadDraftRef.current;
    const wasPenMode = wasPenModeRef.current;
    const frameSwitched = lastFrameIdRef.current !== activeFrame.id;
    hadDraftRef.current = draft !== null;
    wasPenModeRef.current = isPenMode;
    lastFrameIdRef.current = activeFrame.id;
    const contextChanged = frameSwitched || (isPenMode && !wasPenMode);
    // The tool's own write: memory stays coherent (the payload it just wrote
    // is exactly what the frame now holds). The shortcut only applies while
    // the session context is unchanged — after a frame switch or a tool
    // re-entry the payload identity may still match (nothing else touched
    // the draft) yet the receptiveness and phase below must be re-derived.
    if (!contextChanged && isOwnDraftWrite(activeFrame)) return;
    // A draft that appeared from null here is an EXTERNAL materialization
    // (undo of a commit, another tool's write) — the tool's own first-anchor
    // write never reaches this line.
    const materialized = draft !== null && (!hadDraft || contextChanged);
    settlePenFreezeIntent(draft, materialized);
    const sel = getDraftAnchorSelection();
    if (sel && (!draft
      || !draft.subpaths[sel.pathIdx]
      || !draft.subpaths[sel.pathIdx].anchors[sel.anchorIdx])) {
      setDraftAnchorSelection(null);
    }
    // The unified pointer validates the same way: a draft-scope index
    // restored past the payload (e.g. undo of a whole-subpath delete) must
    // not silently land on a DIFFERENT curve, and a layer-scope pointer
    // naming a layer that is gone, lost its pen data, got locked or hidden
    // — or a subpath index past that layer's payload — must not keep the
    // focus. An invalid pointer drops (the effective default re-derives).
    const target = getActiveTarget();
    if (target?.scope === 'draft' && (!draft || target.pathIdx >= draft.subpaths.length)) {
      setActiveTarget(null);
    } else if (target?.scope === 'layer') {
      const layer = activeFrame.layers.byId[target.layerId];
      if (!isUsablePenLayer(layer) || target.pathIdx >= (layer.crafts?.penData?.paths.length ?? 0)) {
        setActiveTarget(null);
      }
    }
    if (isPenMode) {
      publishPenPhase(actions.setStateSignal, penPhaseFromDraft(draft));
      // The resync pass also covers undo/redo, frame switches and tool
      // re-entry — every path that can invalidate the pointer — so the
      // panel's gates re-derive here alongside the phase.
      publishActiveTargetScope(actions.setStateSignal, activeFrame);
    }
  }, [activeFrame, isPenMode, actions]);

  // ─── Layer linkage: the pointer follows the ACTIVE layer's real state ──────
  // The selectable curve set is `draft ∪ active pen layer`. The active layer
  // is compared by FACTS (id + usability), not by object identity: a style
  // patch replaces the layer record without changing any fact the set
  // depends on, and re-aiming the pointer on every patch would silently
  // reset the user's focused subpath. Only genuine transitions act:
  // - the active layer CHANGED to another usable pen layer → the pointer
  //   re-aims at that layer's first subpath (none → no pointer); the draft
  //   anchor selection drops through setActiveTarget's own linkage;
  // - the active layer left the usable set (deleted / not a pen vector /
  //   lost penData / locked / hidden), or a NEW non-usable layer took the
  //   slot → any 'layer'-scope pointer clears (the committed curves left the
  //   selectable set; the set is draft-only again);
  // - a same-layer usability loss acts only when the pointer names THAT
  //   layer. Everything else (unlock re-entry, style patches) keeps the
  //   pointer exactly where the user put it.
  // Runs in BOTH tool modes — the set semantics do not depend on the pen
  // craft being active. The first run only records the baseline: a mount
  // must not invent a transition.
  const lastLayerFactsRef = useRef<{ id: string | null; usable: boolean } | null>(null);
  useEffect(() => {
    const usable = !!activeFrame && isUsablePenLayer(activeLayer);
    const facts = {
      id: activeFrame && activeLayer ? activeLayer.id : null,
      usable,
    };
    const prev = lastLayerFactsRef.current;
    lastLayerFactsRef.current = facts;
    if (!prev) return;
    if (prev.id === facts.id && prev.usable === facts.usable) return;

    if (facts.id !== prev.id) {
      if (usable && activeLayer) {
        aimTargetAtPenLayer(actions.setStateSignal, activeFrame, activeLayer);
      } else if (getActiveTarget()?.scope === 'layer') {
        setActiveTarget(null);
        publishActiveTargetScope(actions.setStateSignal, activeFrame);
      }
    } else if (prev.usable && !usable) {
      const target = getActiveTarget();
      if (target?.scope === 'layer' && target.layerId === facts.id) {
        setActiveTarget(null);
        publishActiveTargetScope(actions.setStateSignal, activeFrame);
      }
    }
  }, [activeFrame, activeLayer, actions]);

  // Re-selecting an ALREADY-active pen layer in the Layers panel does not
  // change `activeLayer.id`, so the transition effect above skips it; listen
  // for the explicit row click so the unified pointer still switches back
  // from a draft curve onto that pen layer.
  useEffect(() => {
    const onRowSelected = (e: Event) => {
      const detail = (e as CustomEvent<LayerRowSelectedDetail>).detail;
      if (!activeFrame || !activeLayer || !detail) return;
      if (detail.frameId !== activeFrame.id || detail.layerId !== activeLayer.id) return;
      if (!isUsablePenLayer(activeLayer)) return;
      const cur = getActiveTarget();
      if (cur?.scope === 'layer' && cur.layerId === activeLayer.id) return;
      aimTargetAtPenLayer(actions.setStateSignal, activeFrame, activeLayer);
    };
    window.addEventListener(LayersDrawerAPI.events.layerRowSelected, onRowSelected);
    return () => window.removeEventListener(LayersDrawerAPI.events.layerRowSelected, onRowSelected);
  }, [activeFrame, activeLayer, actions]);

  // ─── Cursor: crosshair base; move over committed anchors (draft idle) ──────
  useEffect(() => {
    if (!isPenMode) {
      // Pen craft deactivated: the draft SURVIVES (PS-style work path — it
      // lives on the frame and re-activating the tool resumes it via the
      // phase re-publish below). Only Clear Draft / commits end the session.
      // Lone anchors are pruned: they carry no committable geometry and kept
      // receptive would hijack the next session's first click.
      pruneLoneAnchors(actions, frameRef.current);
      clearPenFreezeIntent();
      discardPenWork();
      return;
    }
    // Base cursor = crosshair + nib (the same read as the pen selection
    // slot); the hover rule below swaps in the badged variants (*, o, /, +,
    // -, ^, direct-select arrow) that announce what the next press will do.
    actions.fast.cursor.register('pen', PEN_CURSOR_BASE);

    // Last known pointer position in viewport px — kept so a Cmd/Ctrl/Alt
    // keydown/keyup can re-evaluate the cursor WITHOUT a pointer move
    // (pressing the modifier is a keyboard event; the hover decision depends
    // on it, so the cursor must react in place, not on the next mouse move).
    let lastPos: { vx: number; vy: number } | null = null;

    /** Hover highlight + cursor for one pointer position. Idempotent. */
    const applyHoverAndCursor = (vx: number, vy: number, frame: Frame, metaHeld: boolean, altHeld: boolean) => {
      const cam = actions.fast.latestCamera(frame.id);
      const canvasPt = geometry.space.screenToLocal(vx, vy, cam);
      const tol = PEN_HIT_TOLERANCE_SCREEN_PX / (cam?.k ?? 1);

      const zoom = cam?.k ?? 1;
      const draft = getDraft(frame);
      const activeId = frame.activeLayerId;
      const activeLayerCandidate = activeId ? frame.layers.byId[activeId] : undefined;
      const activePenLayer = isUsablePenLayer(activeLayerCandidate) ? activeLayerCandidate : null;

      // Helper: nearest committed anchor/handle on `layer`.
      const hitCommittedAnchorOn = (layer: Layer) => {
        const mapping = makeLayerPointMapping(geometry.transform.getLayerLocalMatrix(layer, frame));
        const layerTol = tol / mapping.scale;
        const hit = nearestPathAnchor(layer.crafts!.penData!, mapping.toLayer(canvasPt), layerTol);
        if (!hit) return null;
        return {
          kind: hit.kind,
          key: hit.kind === 'anchor'
            ? penCommittedAnchorKey(layer.id, hit.pathIdx, hit.anchorIdx)
            : penCommittedHandleKey(layer.id, hit.pathIdx, hit.anchorIdx, hit.kind),
        };
      };

      const committedElementCursor = (kind: 'anchor' | 'handleIn' | 'handleOut') =>
        altHeld ? PEN_CURSOR_CONVERT : kind !== 'anchor' ? PEN_CURSOR_DIRECT_SELECT : PEN_CURSOR_REMOVE_POINT;

      if (draft !== null) {
        if (metaHeld) {
          if (isDraftUnderMetaPress(frame, canvasPt, zoom)) {
            const draftHit = nearestPathAnchor({ paths: draft.subpaths }, canvasPt, tol);
            setPenAnchorHover(!draftHit ? null
              : draftHit.kind === 'anchor'
                ? draftAnchorKey(draftHit.pathIdx, draftHit.anchorIdx)
                : draftHandleKey(draftHit.pathIdx, draftHit.anchorIdx, draftHit.kind));
            actions.fast.cursor.notifyHover('move');
            return;
          }
          const committedHit = activePenLayer ? hitCommittedAnchorOn(activePenLayer) : null;
          const onActiveLayer = !!committedHit
            || (activePenLayer && findCommittedPenLayerAt(geometry, frame, canvasPt, zoom) === activePenLayer.id);
          setPenAnchorHover(committedHit ? committedHit.key : null);
          actions.fast.cursor.notifyHover(onActiveLayer ? 'move' : null);
          return;
        }

        // Plain / Alt hover: share resolvePenSurfaceClaim with pen-edit so
        // hover highlight + cursor always match press arbitration.
        const claim = resolvePenSurfaceClaim(geometry, frame, canvasPt, zoom);
        if (claim.scope === 'committed') {
          if (claim.anchor) {
            setPenAnchorHover(claim.anchor.kind === 'anchor'
              ? penCommittedAnchorKey(claim.anchor.layerId, claim.anchor.pathIdx, claim.anchor.anchorIdx)
              : penCommittedHandleKey(claim.anchor.layerId, claim.anchor.pathIdx, claim.anchor.anchorIdx, claim.anchor.kind));
            actions.fast.cursor.notifyHover(committedElementCursor(claim.anchor.kind));
          } else {
            setPenAnchorHover(null);
            actions.fast.cursor.notifyHover(PEN_CURSOR_ADD_POINT);
          }
          return;
        }

        const draftHit = claim.anchor;
        setPenAnchorHover(!draftHit ? null
          : draftHit.kind === 'anchor'
            ? draftAnchorKey(draftHit.pathIdx, draftHit.anchorIdx)
            : draftHandleKey(draftHit.pathIdx, draftHit.anchorIdx, draftHit.kind));
        const segmentHit = !draftHit && hitTestDraftSegment(draft, canvasPt, tol * 2);
        const intent = resolveDraftHoverIntent(composePenToolState(frame), canvasPt, tol, draftHit, segmentHit, altHeld);
        actions.fast.cursor.notifyHover(PEN_INTENT_CURSORS[intent]);
        return;
      }

      // Idle (no session): hover a committed anchor/handle → enlarge it +
      // pen element cursor (mirrors draft hoverIntent); a committed SEGMENT
      // previews the insert; anything else is the "new path" read.
      setPenAnchorHover(null);
      let overKind: 'anchor' | 'handleIn' | 'handleOut' | null = null;
      const ordered = frame.layers.order.map((id) => frame.layers.byId[id]).reverse();
      for (const layer of ordered) {
        if (!layer || layer.type !== 'vector' || !layer.crafts?.penData || layer.locked || (layer.role && layer.role !== 'host')) continue;
        const hit = hitCommittedAnchorOn(layer);
        if (hit) {
          overKind = hit.kind;
          setPenAnchorHover(hit.key);
          break;
        }
      }
      if (overKind) {
        actions.fast.cursor.notifyHover(committedElementCursor(overKind));
        return;
      }
      const overSegment = !metaHeld && findSegmentHitAt(geometry, frame, canvasPt, cam?.k ?? 1) !== null;
      actions.fast.cursor.notifyHover(overSegment ? PEN_CURSOR_ADD_POINT : metaHeld ? null : PEN_CURSOR_NEW_PATH);
    };

    const toViewport = (ev: PointerEvent) => {
      const container = document.querySelector('.editor-viewport-container');
      if (!container) return null;
      const rect = container.getBoundingClientRect();
      return { vx: ev.clientX - rect.left, vy: ev.clientY - rect.top };
    };

    const onPointerMove = (ev: PointerEvent) => {
      if (isInteractingRef.current) return;
      const frame = frameRef.current;
      if (!frame) return;
      const pos = toViewport(ev);
      if (!pos) return;
      lastPos = pos;
      overGizmoRef.current = !!(ev.target as HTMLElement | null)?.closest?.('[data-gizmo-cursor]');

      // Drawing session: the rubber band is driven ENTIRELY from here, in
      // viewport screen px (the band lives in an unscaled SVG). Its start
      // point is re-derived from the live state on every move — the same
      // receptiveness read the cursor uses — so a zero-write transition
      // (resume, freeze) shows or hides the band immediately without
      // waiting for a ticker pass that an idle session may never get; its
      // tip follows the pointer with a synchronous DOM write that has no
      // clock dependency (the idle ticker throttles to 4fps after 2s without
      // button-held input, which would stall any ticker-driven follow).
      if (getDraft(frame) !== null) {
        const tip = getPenRubberTip(composePenToolState(frame));
        if (tip) {
          placePenRubberTip(canvasToScreen(tip, actions.fast.latestCamera(frame.id)));
          movePenRubberTip({ x: pos.vx, y: pos.vy });
        } else {
          placePenRubberTip(null);
        }
      }
      if (!overGizmoRef.current) {
        applyHoverAndCursor(pos.vx, pos.vy, frame, ev.metaKey || ev.ctrlKey, ev.altKey);
      }
    };

    // Cmd/Ctrl/Alt press/release re-evaluates the hover + cursor at the last
    // known pointer position — the modifier flips which gesture a press
    // claims (transform vs edit, convert vs delete), so the affordance must
    // update in place, not on the next mouse move. Typing targets are
    // skipped (same guard as the keyboard grammar below).
    const onModifierKey = (ev: KeyboardEvent) => {
      if (ev.key !== 'Meta' && ev.key !== 'Control' && ev.key !== 'Alt') return;
      const target = ev.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
      if (isInteractingRef.current) return;
      const frame = frameRef.current;
      if (!frame || !lastPos) return;
      applyHoverAndCursor(lastPos.vx, lastPos.vy, frame, ev.metaKey || ev.ctrlKey, ev.altKey);
    };

    document.addEventListener('pointermove', onPointerMove, { passive: true });
    document.addEventListener('keydown', onModifierKey);
    document.addEventListener('keyup', onModifierKey);
    return () => {
      document.removeEventListener('pointermove', onPointerMove);
      document.removeEventListener('keydown', onModifierKey);
      document.removeEventListener('keyup', onModifierKey);
      actions.fast.cursor.register('pen', null);
      actions.fast.cursor.notifyHover(null);
    };
  }, [isPenMode, actions]);

  // ─── Escape ladder: BOTH anchor-level selections → the unified curve
  // pointer → freeze the receptive subpath (lone anchor dropped) → exit the
  // tool (draft PRESERVED — re-activating pen resumes it; discard lives only
  // in the panel's Clear Draft button). ONE implementation, two triggers:
  // this keyboard leg and the gizmo HUD's Exit button. Returns whether the
  // press was consumed.
  const runEscape = useCallback((): boolean => {
    if (isInteractingRef.current) return false;
    const frame = frameRef.current;
    if (!frame) return false;
    const draft = getDraft(frame);
    const subs = draft?.subpaths;
    const receptive = subs?.[subs.length - 1];
    const frozenPending = composePenToolState(frame).frozen;
    const canFreeze = !!receptive && !receptive.closed && receptive.anchors.length >= 1 && !frozenPending;
    // Rung 1 — anchor-level picks of BOTH families. Either pick means the
    // user first wants the anchor highlight gone; both drop together so no
    // half-deselected state survives the press.
    if (getDraftAnchorSelection() || getPenCommittedSelection()) {
      setDraftAnchorSelection(null);
      setPenCommittedSelection(null);
      return true;
    }
    if (canFreeze) {
      freezeActiveSubpath(actions, frame);
      return true;
    }
    // Exit rung: prune lone anchors first — a 1-anchor subpath can never be
    // committed and, left receptive, would silently connect the next
    // session's first click to the stale point. Dropping it is lossless.
    pruneLoneAnchors(actions, frame);
    actions.executeCommand(CraftContainerAPI.commands.deactivate.uid);
    actions.fast.cursor.notifyHover(null);
    return true;
  }, [actions]);

  // ─── Keyboard grammar ───────────────────────────────────────────────────────
  useEffect(() => {
    if (!isPenMode) return;

    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;

      const frame = frameRef.current;
      if (!frame) return;
      const draft = getDraft(frame);

      // Enter — freeze the receptive subpath; the session continues.
      if (e.key === 'Enter') {
        if (draft) {
          e.preventDefault();
          freezeActiveSubpath(actions, frame);
        }
        return;
      }

      // Esc ladder — THE shared ladder lives in runEscape (returned by the
      // hook; the gizmo's Exit button is the second trigger). Keyboard leg:
      // consumed press → the standard preventDefault/stopPropagation.
      if (e.key === 'Escape') {
        if (isInteractingRef.current) return;
        if (!runEscape()) return;
        e.preventDefault();
        e.stopPropagation();
        return;
      }

      // Delete / Backspace — remove the selected anchor (draft or committed),
      // or, with no anchor picked, the whole curve holding the effective
      // pointer (draft scope → draft curve; layer scope → the active layer's
      // committed curve), through the registered command.
      if (e.key === 'Delete' || e.key === 'Backspace') {
        const draftSel = getDraftAnchorSelection();
        if (draftSel && draft) {
          e.preventDefault();
          const st = beginPenGesture(frame);
          const before = snapshotDraft(st.draft);
          const next = deleteDraftAnchor({ draft: st.draft, selected: null, frozen: st.frozen }, draftSel.pathIdx, draftSel.anchorIdx);
          // The deleted anchor's curve may have been spliced out (it fell
          // below the anchor minimum), which shifts every surviving index:
          // the pointer cannot keep naming the old index, so it drops and
          // the effective default re-derives the working focus.
          setActiveTarget(null);
          setDraftAnchorSelection(null);
          commitPenToolState({ ...next, selected: null });
          endPenGesture(actions, frame, before, true);
          if (!next.draft) publishPenPhase(actions.setStateSignal, 'idle');
          return;
        }
        const committed = getPenCommittedSelection();
        if (committed) {
          e.preventDefault();
          const layer = frame.layers.byId[committed.layerId];
          if (layer?.crafts?.penData) {
            const next = deleteCommittedAnchor(layer.crafts.penData, committed);
            actions.executeCommand(PenOverlayAPI.commands.updatePenData.uid, {
              frameId: frame.id,
              layerId: layer.id,
              penData: next,
            });
            setPenCommittedSelection(null);
          }
          return;
        }
        // No anchor selection: a whole-curve pointer deletes that path
        // through the REGISTERED command — the gesture grammar and the
        // undoable write live there, shared with the panel's Clear Selected
        // Path button, and the command resolves BOTH pointer scopes (a draft
        // curve splices from the draft; the active layer's curve splices
        // from its penData, re-basing the bounds or removing the emptied
        // layer). The effective check here only guards against dispatching
        // the command for a keypress with no focus at all; the command
        // re-derives the target through the same EFFECTIVE reader and
        // re-guards internally.
        if (getEffectiveActiveTarget(draft) !== null) {
          e.preventDefault();
          actions.executeCommand(PenOverlayAPI.commands.deleteDraftPath.uid);
        }
        return;
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [isPenMode, actions, runEscape]);

  // Safety net: drop this tool's cursor registration on unmount.
  useEffect(() => {
    return () => {
      actions.fast.cursor.register('pen', null);
      actions.fast.cursor.notifyHover(null);
    };
  }, [actions]);

  return runEscape;
}

// ─── Local helpers ─────────────────────────────────────────────────────────────

/**
 * Enter-equivalent freeze of the receptive subpath, shared by the Enter key
 * and the Esc ladder's freeze rung. Only a GEOMETRY change persists: the
 * pure freeze (an intent flag move that draws nothing) is zero write, so it
 * never costs the user one invisible Cmd+Z — undoing after a pure freeze
 * removes the last real anchor. Dropping a dangling anchor (the lone-anchor
 * rung inside endActiveSubpath) IS a geometry change and persists undoably.
 */
function freezeActiveSubpath(
  actions: ReturnType<typeof useEditorServices>['actions'],
  frame: Frame,
): boolean {
  const st = beginPenGesture(frame);
  if (!st.draft) return false;
  const before = snapshotDraft(st.draft);
  const next = endActiveSubpath(st);
  commitPenToolState(next);
  setDraftAnchorSelection(null);
  // Freezing yields the working focus (Enter/Esc = the user stepping away
  // from drawing): the effective pointer may disappear, so the panel gates
  // must follow. The publish passes the post-freeze draft explicitly — a
  // lone-anchor drop already emptied the gesture working copy, and
  // endPenGesture below may stale the frame — and the frozen-default rule
  // reads the module freeze flag directly.
  publishActiveTargetScope(actions.setStateSignal, frame, next.draft);
  const changed = !draftEquals(before, next.draft);
  endPenGesture(actions, frame, before, changed);
  if (!next.draft) publishPenPhase(actions.setStateSignal, 'idle');
  return true;
}

/**
 * Drops every 1-anchor subpath from the frame's draft before leaving the
 * tool (and clears the draft entirely when nothing survives): a lone anchor
 * carries no committable geometry, and kept receptive it would connect the
 * next session's first click to the stale point. Subpaths with 2+ anchors
 * stay — a straight polyline is real (drawable/resumable) geometry even
 * though it needs a handle or a third anchor to commit. The prune is a real
 * geometry change when it fires, so it persists as an undoable step.
 */
function pruneLoneAnchors(
  actions: ReturnType<typeof useEditorServices>['actions'],
  frame: Frame | null,
): void {
  if (!frame) return;
  const draft = getDraft(frame);
  if (!draft) return;
  const kept = draft.subpaths.filter((s) => s.anchors.length >= 2 || s.closed);
  if (kept.length === draft.subpaths.length) return;
  persistDraft(actions, frame.id, kept.length > 0 ? { subpaths: kept } : null);
  if (kept.length === 0) publishPenPhase(actions.setStateSignal, 'idle');
}
