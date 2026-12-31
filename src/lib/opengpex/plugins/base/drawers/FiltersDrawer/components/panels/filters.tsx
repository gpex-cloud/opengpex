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
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 *
 * SPDX-License-Identifier: GPL-3.0-only
 */

"use client";

/**
 * FiltersPanel — the pixel-filter home: the categories of ONE display group
 * (picked by the drawer header's button row; the groups live in the
 * panel-owned `FILTER_GROUPS` table), each category block bound to that
 * category's OWN MASKLESS instance (the whole-image
 * `mask === undefined` entry on `Layer.filters`, enabled or not — a disabled
 * maskless instance stays the row's binding so its params stay editable while
 * it renders nothing). Per the stacked-application ruling the panel and the
 * retouch overlay share ZERO state: retouch strokes produce PAINTED
 * application instances, which never enter this binding — a panel drag can
 * never retune a stroked application, and a stroke can never retune the
 * panel's whole-image instance (each side resolves its own target through the
 * core chain vocabulary).
 *
 * Mirrors the grade panels' write mechanics (the begin/fastUpdate/commit
 * trio on the shared gesture hook), with one difference: the notation is a
 * `LayerFilterInstance` on `Layer.filters` born WITHOUT a mask (whole-image
 * coverage) instead of an adjustment arm on a chain mask.
 *
 * Lifecycle of one dial gesture (the begin/fastUpdate/commit trio, see
 * `commands.ts`):
 * - READ — the maskless binding's parameter, or the core vocabulary default
 *   when the category has no maskless instance yet (a painted retouch
 *   application alone leaves the dials on their unborn display).
 * - BIRTH — each category designates ONE birth dial (`FILTER_BIRTH_KEYS`,
 *   leading its row list): the only dial that can drag an unborn category
 *   into existence. Its first move past the displayed default fires
 *   `fastUpdateFilter`, which appends a maskless instance carrying the
 *   moved value; every further move in the SAME gesture patches that
 *   instance. Side dials (motionBlur Angle, vignette Midpoint/Feather) are
 *   disabled while unborn — they show the value a birth will carry them to,
 *   so unlocking them after a birth is jump-free — and both write channels
 *   refuse them (the command's birth gate + the typed-commit gate), since a
 *   side dial alone cannot keep an instance alive past the identity sweep.
 *   The gesture parks the whole chain on the volatile layer
 *   draft per move (no Redux write, no React re-render per move — the
 *   engine's every-frame evaluation of the draft IS the live preview) and
 *   `commitFilter` lands it as ONE batched Redux write at release, so one
 *   drag = exactly one Undo step (the `beginFilterEdit` checkpoint).
 * - IDENTITY FALLBACK — the `updateParams` write policy's identity sweep
 *   runs on every parked write: a dial dragged back to its exact identity
 *   point (sharpen / clarity / texture 0%, noise 0%, vignette and dehaze
 *   amount 0, motionBlur distance 0) prunes the enabled instance, so
 *   birthing then dragging back to zero nets out to "chain never grew"
 *   inside one Undo step. Disabled instances survive unconditionally.
 *
 * One-shot writes (typed numeric commits) dispatch the undoable core
 * commands (`adv.layer.filter.updateParams` / `add`) directly — each is its
 * own undo boundary. Enable-toggle and delete do NOT live here: they belong
 * to the layers drawer's filter rows (the chain's derived management
 * surface), which lists the same instances with no further wiring.
 */

/**
 * (Former monolith note) the dial spec/grouping DATA lives in
 * `./models`, and the row chrome in `./category` — this file is the panel
 * component only.
 */

import React, { useCallback, useEffect, useMemo, useRef } from "react";
import { useEditorServices, useEditorState, usePluginCommands } from "@opengpex/editor/core/context";
import type {
  FilterCategory,
  WorldShape,
} from "@opengpex/editor/core/types";
import {
  asWorldShape,
  isCanvasFilterCategory,
  type CanvasFilterCategory,
} from "@opengpex/editor/core/types";
import { geometry } from "@opengpex/editor/core/geometry";
import { resolveFrameDetailAnchor } from "@opengpex/editor/core/helpers/hotspot";
import { FILTER_PREVIEW_WINDOW_KEY } from "@opengpex/editor/core/state/volatile/stations/filter";
import {
  defaultFilterParamsFor,
  isIdentityFilterParams,
  normalizeFilterParams,
} from "@opengpex/editor/core/layer/filters";
import { selectionShapeToLayerLocal } from "@opengpex/editor/core/helpers/selection";
import {
} from "@opengpex/editor/core/helpers/param-engine";
import { useDragEditGesture } from "@opengpex/editor/widgets/hooks/useDragEditGesture";
import type { FiltersDrawerCommandsMap } from "../../commands.d";
import type { FilterGroupKey } from "../../protocols";
import {
  APPLY_FILTER_GRADIENT_UID,
  FILTER_PREVIEW_MAX_HEIGHT,
  FILTER_PREVIEW_TEXEL_BUDGET,
  FILTERS_DRAWER_UID,
  PREVIEW_FILTER_GRADIENT_UID,
} from "../../protocols";
import { GradientArmRow } from "@opengpex/editor/plugins/base/overlays/GradientOverlay/components/GradientArmRow";
import { GradientOverlayAPI, type GradientDrawState } from "@opengpex/editor/plugins/base/overlays/GradientOverlay/protocols";
import { useFilterPreviewCallback } from "../../hooks";
import {
  isBirthDialKey,
  resolveFilterGroupForCategory,
  resolveVisibleGroup,
  type FilterRowKey,
  filterRowPatch,
  resolveCategoryMasklessBindings,
  resolveExplicitFilterInstanceId,
} from "./models";
import { FilterCategoryBlock } from "./category";

// ─── Panel ────────────────────────────────────────────────────────────────────

/**
 * Monotonic nonce source for filter-owned gradient arm writes — kept at module
 * scope so render bodies stay pure while the projection effect stamps each
 * newly projected arm deterministically.
 */
let filterGradientArmNonceSeq = 0;
const nextFilterGradientArmNonce = () => ++filterGradientArmNonceSeq;

const GRADIENT_DRAW_UID = GradientOverlayAPI.signals.gradientDraw;

export function FiltersPanel({ group }: { group: FilterGroupKey }) {
  const { activeLayer, activeFrame, state } = useEditorState();
  const { actions, pixels } = useEditorServices();
  const { beginFilterEditCmd, fastUpdateFilterCmd, commitFilterCmd } =
    usePluginCommands<FiltersDrawerCommandsMap>();

  // ── Filter preview window session ──
  // The window is always mounted while an active host layer is present: a
  // GPU-direct aux surface showing the chain over a native document-aspect
  // crop, so the pane stays a permanent fixture rather than a drag-only
  // overlay. The crop stays anchored in document space and locks for a dial
  // drag (the anchor never follows the pointer mid-drag), while the main
  // canvas freezes for the gesture (the FILTER_PREVIEW_WINDOW_KEY volatile
  // mirror gates the render tick) and re-renders 1:1 on release. The window
  // renders per drag tick through `pixels.render.renderSidePreview`
  // (latest-wins inside the dispatcher), so feedback cost is O(crop window).
  const [previewSession, setPreviewSession] = React.useState<{
    roi: WorldShape;
    roiW: number;
    roiH: number;
  } | null>(null);
  const previewCanvasRef = React.useRef<HTMLCanvasElement | null>(null);
  const previewSessionRef = React.useRef(previewSession);
  React.useEffect(() => {
    previewSessionRef.current = previewSession;
  }, [previewSession]);



  // Drag-lifecycle preview seam (identical to the grade panels): the
  // gesture hook transports begin/end; the shared callback parks the layer id
  // on the volatile preview flag while a drag is in flight on a layer
  // carrying an expensive filter chain, and clears unconditionally on release.
  const setFilterPreview = useFilterPreviewCallback();
  const gesture = useDragEditGesture(beginFilterEditCmd, setFilterPreview);

  // Filters live on the HOST layer (a fragment inherits its host's chain) —
  // the same id every `adv.layer.filter.*` write resolves to.
  const hostId = activeLayer ? (activeLayer.hostId ?? activeLayer.id) : null;
  const hostLayer = activeFrame && hostId ? (activeFrame.layers.byId[hostId] ?? activeLayer) : activeLayer;
  const activeSelectionShape = useMemo(
    () => (activeFrame && hostLayer ? selectionShapeToLayerLocal(activeFrame, hostLayer) : undefined),
    [activeFrame, hostLayer],
  );

  // ── Automatic default anchor ──
  // On an open/load, the preview window's crop should sit on the most
  // DETAILED region of the document (foliage, architecture, texture), not
  // dead center over a sky. The pick runs ONCE per image on the frame's
  // registered ≤512px thumbnail (never the original — a small cached-blob
  // decode downscaled to ≤256px on a 2D canvas, pure CPU), memoized under
  // (frameId, thumbnailAssetId), and stays anchored in document/canvas space
  // regardless of viewport pan or zoom (falling back to the canvas center
  // when no thumbnail is available).
  const resolvePreviewAnchor = React.useCallback((): { x: number; y: number } | undefined => {
    const frame = activeFrame;
    const canvas = frame?.canvas;
    if (!frame || !canvas) return undefined;
    const thumbAssetId = frame.thumbnail?.assetId;
    if (!thumbAssetId) return { x: canvas.w / 2, y: canvas.h / 2 };
    const aspect = canvas.w / Math.max(1, canvas.h);
    // The preview window's doc-relative size (the budget window, uncropped)
    // — the pure anchor scan scores windows of exactly the shape the pane
    // will show.
    const winW = Math.min(canvas.w, Math.sqrt(FILTER_PREVIEW_TEXEL_BUDGET * aspect));
    const winH = Math.min(canvas.h, Math.sqrt(FILTER_PREVIEW_TEXEL_BUDGET / aspect));
    const { u, v } = resolveFrameDetailAnchor(
      `${frame.id}:${thumbAssetId}`,
      winW / canvas.w,
      winH / canvas.h,
      () => {
        const bitmap = pixels.image.ensureBitmap(thumbAssetId);
        if (!bitmap) return undefined;
        // Downscale the ≤512px thumbnail to ≤256px on a 2D canvas and read
        // the RGBA bytes — the ONLY pixel access, pure CPU, no GPU pass, no
        // original decode.
        const scale = Math.min(1, 256 / Math.max(bitmap.width, bitmap.height));
        const w = Math.max(1, Math.round(bitmap.width * scale));
        const h = Math.max(1, Math.round(bitmap.height * scale));
        const offscreen = new OffscreenCanvas(w, h);
        const ctx2d = offscreen.getContext('2d', { willReadFrequently: true });
        if (!ctx2d) return undefined;
        ctx2d.drawImage(bitmap, 0, 0, w, h);
        const image = ctx2d.getImageData(0, 0, w, h);
        return { data: image.data, width: w, height: h };
      },
    );
    return { x: u * canvas.w, y: v * canvas.h };
  }, [activeFrame, pixels]);

  // The shared session derivation: the crop window from the CURRENT viewport
  // facts + the auto anchor (when it applies). Both the idle effect and a
  // gesture's lock path run through it, so the locked window matches the one
  // the user was already seeing.
  const computePreviewSession = React.useCallback((): {
    roi: WorldShape;
    roiW: number;
    roiH: number;
  } | null => {
    const canvas = activeFrame?.canvas;
    if (!activeFrame || !hostId || !canvas) return null;
    const crop = geometry.space.computeAnchoredClipWindow(
      { w: canvas.w, h: canvas.h },
      FILTER_PREVIEW_TEXEL_BUDGET,
      canvas.w / Math.max(1, canvas.h),
      resolvePreviewAnchor(),
    );
    return {
      roi: asWorldShape(crop),
      roiW: Math.round(crop.w),
      roiH: Math.round(crop.h),
    };
  }, [activeFrame, hostId, resolvePreviewAnchor]);

  // The persistent session: derive the canvas-anchored crop whenever the
  // panel is idle (no dial drag — the effect yields to the gesture's locked
  // window). The integral crop stays stable across viewport pan/zoom, so
  // the effect only commits when the document-relative window actually moves
  // or the active frame/layer changes.
  React.useEffect(() => {
    if (!activeFrame || !hostId || dragRef.current) return;
    const host = actions.fast.latestLayer(activeFrame.id, hostId) ?? hostLayer;
    const next = host ? computePreviewSession() : null;
    const current = previewSessionRef.current;
    const unchanged =
      current !== null && next !== null &&
      current.roiW === next.roiW && current.roiH === next.roiH &&
      Math.round(current.roi.rect.x) === Math.round(next.roi.rect.x) &&
      Math.round(current.roi.rect.y) === Math.round(next.roi.rect.y);
    if (unchanged) return;
    setPreviewSession(next);
  }, [activeFrame, hostId, hostLayer, actions, computePreviewSession]);

  const explicitInstanceId = hostId ? resolveExplicitFilterInstanceId(state, hostId) : undefined;
  const bindings = useMemo(
    () => resolveCategoryMasklessBindings(hostLayer ?? {}, activeSelectionShape ?? null, explicitInstanceId),
    [hostLayer, activeSelectionShape, explicitInstanceId],
  );

  // Which category (if any) is currently being dragged. Guards against
  // re-entrant begin() calls so one interaction stays ONE undo checkpoint.
  const dragRef = useRef<CanvasFilterCategory | null>(null);

  // One preview-window render PER ANIMATION FRAME at most: a submit marks
  // the frame dirty and schedules a single rAF, so a pointermove burst
  // renders at the display's cadence (the same merge discipline the main
  // canvas's ticker applies) instead of per input event. The dispatcher's
  // latest-wins token stays as the second guard against a slow older frame
  // overpainting a newer one.
  const previewRafRef = React.useRef<number | null>(null);
  const previewSubmit = React.useCallback(() => {
    if (previewRafRef.current !== null) return;
    previewRafRef.current = requestAnimationFrame(() => {
      previewRafRef.current = null;
      const session = previewSessionRef.current;
      const canvas = previewCanvasRef.current;
      if (!session || !canvas || !activeFrame || !hostId) return;
      // The FRESHEST draft — the volatile draft replaces the chain wholesale,
      // so a stale baseline would render last tick's values (the same
      // discipline the fast-track commands follow).
      const latest = actions.fast.latestLayer(activeFrame.id, hostId) ?? hostLayer;
      if (!latest) return;
      // While dragging a dial on a selection-confined filter instance, ignore
      // only that active instance's frozen selection snapshot in the preview
      // window so the user always sees live filter feedback even when the
      // selection does not overlap the preview crop. Other historical filter
      // instances keep their selection cutouts, and the idle/release render
      // stays aligned with the main canvas.
      const draggedCategory = dragRef.current;
      const activeBindingId = draggedCategory
        ? resolveCategoryMasklessBindings(latest, activeSelectionShape ?? null, explicitInstanceId)[draggedCategory]?.id
        : undefined;
      const previewLayer =
        activeBindingId &&
        latest.filters?.some(
          (item) => item.id === activeBindingId && item.mask === undefined && item.shape !== undefined,
        )
          ? {
              ...latest,
              filters: latest.filters.map((item) => {
                if (item.id !== activeBindingId || item.mask !== undefined || item.shape === undefined) {
                  return item;
                }
                const copy = { ...item };
                delete copy.shape;
                return copy;
              }),
            }
          : latest;
      void pixels.render.renderSidePreview(activeFrame, {
        layers: [previewLayer],
        roi: session.roi,
        canvas,
      });
    });
  }, [actions, pixels, activeFrame, hostId, hostLayer, activeSelectionShape, explicitInstanceId]);

  // Fast-track drag display mirror: while a dial drags, its value rides the
  // volatile draft (no Redux write → no re-render from the store), so the
  // thumb is fed from THIS local state until the gesture's single commit
  // lands the final chain in Redux. Local state re-renders only this panel.
  const [fastDrag, setFastDrag] = React.useState<{
    category: CanvasFilterCategory;
    key: FilterRowKey;
    value: number;
  } | null>(null);

  // ── Session projection: the gradient overlay's lifecycle ────────────────
  // Mirrors the AdjustmentDrawer projection model: mutual exclusion lives in
  // `state.interaction.activeEdit`. When the active edit explicitly targets a
  // filter instance on the active host layer and that instance carries a
  // gradient, project the canvas overlay from it; otherwise withdraw any
  // filter-owned arm.
  React.useEffect(() => {
    const target =
      explicitInstanceId && hostLayer
        ? (hostLayer.filters ?? []).find((item) => item.id === explicitInstanceId)
        : undefined;
    const gradient = target?.gradient;
    const arm = state.getStateSignal<GradientDrawState | null>(GRADIENT_DRAW_UID, null);
    const ours = !!arm && arm.commit.cmdUid === APPLY_FILTER_GRADIENT_UID;
    if (target && gradient && activeLayer) {
      if (
        ours &&
        arm.layerId === activeLayer.id &&
        arm.armKey === target.id &&
        arm.editGradient === gradient
      ) {
        return;
      }
      actions.setStateSignal(GRADIENT_DRAW_UID, {
        kind: gradient.kind,
        mode: "edit",
        layerId: activeLayer.id,
        armKey: target.id,
        editGradient: gradient,
        preset: true,
        sticky: true,
        commit: {
          cmdUid: APPLY_FILTER_GRADIENT_UID,
          base: { instanceId: target.id, editing: true },
          previewCmdUid: PREVIEW_FILTER_GRADIENT_UID,
        },
        nonce: nextFilterGradientArmNonce(),
      } as unknown as Parameters<typeof actions.setStateSignal>[1]);
      return;
    }
    if (ours) {
      actions.setStateSignal(GRADIENT_DRAW_UID, null);
    }
  }, [explicitInstanceId, hostLayer, activeLayer, actions, state]);

  // Layer-switch / deleted-target / panel-switch / craft-mode guard: explicit
  // filter editing is bound to its live instance on the active host layer and
  // its owning display group. Clearing `activeEdit` withdraws any projected
  // gradient overlay via the effect above.
  React.useEffect(() => {
    const edit = state.interaction.activeEdit;
    if (!edit || edit.owner !== FILTERS_DRAWER_UID || !edit.target) return;
    const payload = edit.payload as { kind?: string; layerId?: string } | undefined;
    if (payload?.kind !== "filter-instance") return;
    const target = hostLayer
      ? (hostLayer.filters ?? []).find((item) => item.id === edit.target)
      : undefined;
    const valid =
      state.interaction.interactionMode !== "craft" &&
      !!hostId &&
      payload.layerId === hostId &&
      !!target &&
      isCanvasFilterCategory(target.category) &&
      resolveFilterGroupForCategory(target.category) === group;
    if (!valid) {
      actions.setActiveEdit(null);
    }
  }, [state.interaction.activeEdit, state.interaction.interactionMode, hostId, hostLayer, group, actions]);


  const handleDragStart = useCallback(
    (category: CanvasFilterCategory) => () => {
      if (!activeLayer || !activeFrame || !hostId) return;
      if (dragRef.current) return; // ignore re-entrant begins
      dragRef.current = category;
      gesture.begin();
      // ── Preview window LOCK ──
      // The drag locks the window's crop (the idle effect yields while
      // dragRef is set — the anchor never follows the pointer or the camera
      // mid-drag) and freezes the main canvas for the gesture. The window
      // engages UNCONDITIONALLY here — including the birth-dial case where
      // the layer carries no filter YET: the dial's first move births the
      // instance the window then previews (the former
      // hasActivePixelFilter gate missed exactly this sequence — the idle
      // effect disengaged for the filter-free layer and yields to the drag,
      // so dragStart is the only place a birth drag can gain its window).
      // A layer whose drag lands nothing simply previews the unfiltered
      // crop; the freeze clears at dragEnd either way.
      if (!previewSessionRef.current) {
        const session = computePreviewSession();
        if (session) {
          previewSessionRef.current = session;
          setPreviewSession(session);
        }
      }
      // Freeze only over an actually-mounted window; a frame without a
      // thumbnail or degenerate geometry simply keeps the main canvas live.
      if (previewSessionRef.current) {
        actions.fast.setTransient(FILTER_PREVIEW_WINDOW_KEY, true);
      }
    },
    [activeLayer, activeFrame, hostId, gesture, actions, computePreviewSession],
  );

  const handleChange = useCallback(
    (category: CanvasFilterCategory) => (key: FilterRowKey, value: number, isLive: boolean) => {
      // The trailing release emission (`isLive === false`) is a no-op here —
      // `onDragEnd` owns the commit; a typed numeric commit arrives through
      // `onFieldCommit` instead. Only live moves park drafts.
      if (!isLive) return;
      if (dragRef.current !== category) return;
      // Display lockstep with the command's birth gate: a side dial on an
      // unborn category must not even move its local thumb (the command
      // refuses the write — mirroring the refusal here keeps the mirrored
      // fast value honest if a disabled row ever emits).
      if (!bindings[category] && !isBirthDialKey(category, key)) return;
      const params = filterRowPatch(category, key, value);
      if (!params) return;
      fastUpdateFilterCmd?.execute({ category, params });
      setFastDrag({ category, key, value });
      previewSubmit();
    },
    [fastUpdateFilterCmd, bindings, previewSubmit],
  );

  const handleDragEnd = useCallback(
    (category: FilterCategory) => () => {
      if (dragRef.current !== category) return;
      dragRef.current = null;
      // Land the fast-tracked draft as ONE Redux write (the checkpoint from
      // gesture.begin owns the history step), then hand display back to the
      // store — the committed chain equals the last parked draft, so there is
      // no flicker at the handoff. No trailing exact write is needed: dial
      // motion is unquantized, so the last parked draft already holds the
      // exact final value.
      commitFilterCmd?.execute();
      setFastDrag(null);
      gesture.end();
      // ── Preview window release ──
      // Unfreeze the main canvas FIRST-ORDER: the gesture's committed chain
      // re-renders 1:1 on the very next tick (the release path). The window
      // STAYS (persistent) showing the locked crop; a later idle effect pass
      // re-derives it if the viewport facts moved mid-drag. A release can
      // never strand the canvas frozen — the same unconditional-clear
      // discipline the preview flag's release takes.
      if (previewSessionRef.current) {
        actions.fast.setTransient(FILTER_PREVIEW_WINDOW_KEY, null);
      }
    },
    [commitFilterCmd, gesture, actions],
  );

  // Typed numeric commit: a ONE-SHOT undoable core-command dispatch — its own
  // undo boundary, no gesture bookending. Birth (no maskless binding) never
  // creates an identity instance (the core `add` has no identity interception
  // by design): typing the identity point on an unbound category is a no-op,
  // the same "nothing to write" contract the drag path's sweep gives. The
  // birth-dial gate holds here too — typing into a side dial of an unborn
  // category is a no-op, so the numeric field cannot bypass the slider's
  // disabled state.
  const handleFieldCommit = useCallback(
    (category: CanvasFilterCategory) => (key: FilterRowKey, value: number) => {
      if (dragRef.current) return;
      if (!activeLayer || !hostId) return;
      const params = filterRowPatch(category, key, value);
      if (!params) return;
      const binding = bindings[category];
      if (!binding && !isBirthDialKey(category, key)) return;
      if (binding) {
        actions.adv.layer.filter.updateParams.execute({
          layerId: hostId,
          instanceId: binding.id,
          params,
        });
        return;
      }
      const merged = normalizeFilterParams(category, {
        ...defaultFilterParamsFor(category),
        ...params,
      });
      if (isIdentityFilterParams(category, merged)) return;
      actions.adv.layer.filter.add.execute({ layerId: hostId, category, params });
    },
    [activeLayer, hostId, bindings, actions],
  );

  // Boolean spec rows (noise monochrome / gaussian distribution): a ONE-SHOT
  // undoable updateParams per toggle — instant switches, no drag lifecycle.
  // Unborn categories render these rows disabled, so a stray event is a
  // no-op (same gate the numeric side dials enforce).
  const handleSwitchChange = useCallback(
    (category: CanvasFilterCategory) => (key: FilterRowKey, checked: boolean) => {
      if (!activeLayer || !hostId) return;
      const binding = bindings[category];
      if (!binding) return;
      const params =
        key === 'monochrome'
          ? { monochrome: checked }
          : key === 'distribution'
            ? { distribution: checked ? ('gaussian' as const) : ('uniform' as const) }
            : null;
      if (!params) return;
      actions.adv.layer.filter.updateParams.execute({
        layerId: hostId,
        instanceId: binding.id,
        params,
      });
    },
    [activeLayer, hostId, bindings, actions],
  );

  // Belt-and-suspenders: if the panel unmounts mid-drag (drawer close), close
  // the gesture cleanly and land the pending draft — the same guardrail the
  // grade panels use.
  useEffect(() => {
    return () => {
      if (previewRafRef.current !== null) {
        cancelAnimationFrame(previewRafRef.current);
        previewRafRef.current = null;
      }
      if (previewSessionRef.current) {
        actions.fast.setTransient(FILTER_PREVIEW_WINDOW_KEY, null);
        previewSessionRef.current = null;
      }
      if (!dragRef.current) return;
      dragRef.current = null;
      commitFilterCmd?.execute();
      setFastDrag(null);
      gesture.end();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Window content sync: the canvas mounts with the session (the post-commit
  // effect paints the current chain — the window never opens blank), and a
  // chain commit OUTSIDE a drag (undo/redo, preset apply, a typed field)
  // repaints the window once so it never shows a stale chain. On a fresh page
  // reload the panel can mount before the GPU device finishes booting, so
  // retry briefly if the initial render returns null.
  React.useEffect(() => {
    if (!previewSession || !previewCanvasRef.current || !activeFrame || !hostId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const attempt = (remaining: number) => {
      if (cancelled || dragRef.current) return;
      const canvas = previewCanvasRef.current;
      const session = previewSessionRef.current;
      if (!canvas || !session || !hostLayer) return;
      // Outside a drag, React's `hostLayer` prop is the authoritative post-commit
      // snapshot (filter remove / reset / undo); `actions.fast.latestLayer` reads
      // `stateRef.current`, which can lag behind by one commit in effect order.
      void pixels.render.renderSidePreview(activeFrame, {
        layers: [hostLayer],
        roi: session.roi,
        canvas,
      }).then((res) => {
        if (cancelled || res !== null || remaining <= 0) return;
        timer = setTimeout(() => attempt(remaining - 1), 150);
      });
    };
    attempt(10);
    // Event-driven repaint when cold bitmaps / high-depth masters finish
    // decoding (handles the case where renderSidePreview returned non-null
    // for a blank frame before the source arrived).
    const unsubReady = pixels.render.subscribeSidePreview(() => {
      if (cancelled || dragRef.current) return;
      attempt(0);
    });
    return () => {
      cancelled = true;
      unsubReady();
      if (timer !== null) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewSession, hostLayer, state.isLoaded]);

  return (
    <div className="flex flex-col min-w-0">
      {previewSession && (
        <div className="mb-2 flex justify-center min-w-0">
          <div
            className="relative w-full min-w-0 overflow-hidden rounded-[12px] border border-[var(--border-subtle)]/70 dark:border-white/[0.06] bg-black/20"
            style={{
              aspectRatio: `${previewSession.roiW} / ${previewSession.roiH}`,
              maxWidth: `${Math.round(FILTER_PREVIEW_MAX_HEIGHT * (previewSession.roiW / Math.max(1, previewSession.roiH)))}px`,
            }}
          >
            <canvas
              ref={previewCanvasRef}
              width={previewSession.roiW}
              height={previewSession.roiH}
              className="absolute inset-0 block w-full h-full"
            />
          </div>
        </div>
      )}
      {resolveVisibleGroup(group).categories.map((category, index) => (
        <React.Fragment key={category}>
          {index > 0 && (
            <div
              aria-hidden="true"
              className="my-3 border-t border-[var(--border-subtle)]/70 dark:border-white/[0.06]"
            />
          )}
          {/* The gradient arm cluster renders ALWAYS (non-vignette): gray
              and inert while the category is unborn (no carrier entry to
              write a gradient onto), live once the birth dial creates the
              instance. commitOnCreate mirrors AdjustmentDrawer: clicking a
              kind writes the preset and enters activeEdit, and the panel's
              projection effect owns showing/hiding the canvas overlay. */}
          <FilterCategoryBlock
            category={category}
            binding={bindings[category]}
            fastValue={fastDrag?.category === category ? fastDrag : null}
            gradientArm={
              category !== 'vignette' ? (
                <GradientArmRow
                  inline
                  disabled={!bindings[category]}
                  armKey={bindings[category]?.id ?? category}
                  resolveGradient={() => bindings[category]?.gradient}
                  commit={{
                    cmdUid: APPLY_FILTER_GRADIENT_UID,
                    base: { instanceId: bindings[category]?.id },
                    previewCmdUid: PREVIEW_FILTER_GRADIENT_UID,
                  }}
                  commitOnCreate
                />
              ) : undefined
            }
            onDragStart={handleDragStart(category)}
            onChange={handleChange(category)}
            onDragEnd={handleDragEnd(category)}
            onFieldCommit={handleFieldCommit(category)}
            onSwitchChange={handleSwitchChange(category)}
          />
        </React.Fragment>
      ))}
    </div>
  );
}
