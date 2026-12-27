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

import { useRef, useCallback } from 'react';
import { useEditorServices, useEditorState } from '@opengpex/editor/core/context';
import { useFastSync } from '@opengpex/editor/core/state/volatile';
import { Motion } from '@opengpex/editor/core/motion';
import { straightenPreviewPose } from '@opengpex/editor/core/state/volatile/stations/straighten';
import { Frame, CameraState, VolatileState, asLocalShape } from '@opengpex/editor/core/types';
import { LayerUtils } from '@opengpex/editor/core/layer/utils';
import { compensateCenterX, compensateCenterY, reanchorCompensationBase } from '../geometry';
import { safeCornerArmRatio } from '../geometry';
import { normalizeBoxMode } from '@opengpex/editor/core/types/models';
import { measuredBoxesDiffer } from './measuring';
import { geometry } from '@opengpex/editor/core/geometry';

/**
 * useTextEditorFastSync: Text editor fast track synchronizer
 *
 * Solves two core problems:
 * 1. When canvas is panned/zoomed during editing, the editing area follows in real time (directly manipulating DOM via Ticker)
 * 2. bounding updates can be sensed in real time by gizmo (written to fast track buffer)
 */
export function useTextEditorFastSync(
  containerRef: React.RefObject<HTMLElement | null>,
  layerId: string,
  isActive: boolean
) {
  const { actions } = useEditorServices();
  const { activeFrame } = useEditorState();

  // Track cumulative bounding + position to correctly compensate cx/cy across rapid calls
  // (React state may be stale between batched updates, so we maintain our own source of truth)
  const lastStateRef = useRef<{ w: number; h: number; cx: number; cy: number } | null>(null);
  // Last cx/cy/w/h OBSERVED on the layer. Our own writes land here too (they
  // mirror lastStateRef), so only a value that differs from the previous
  // observation is a genuine EXTERNAL geometry change — a Cmd/Ctrl+Drag move
  // during editing — and must re-anchor the compensation base, otherwise the
  // next size change would write the pre-move cx/cy back (box jumps back).
  const lastLayerObservedRef = useRef<{ w: number; h: number; cx: number; cy: number } | null>(null);

  // [Perf] Throttle to ~30Hz during interaction — text box positioning
  useFastSync(containerRef, isActive, (v: VolatileState, f: Frame, cam: CameraState) => {
    const el = containerRef.current;
    if (!el) return;

    // Get the latest layer from merged frame data (useFastSync has completed fast/slow track merge internally)
    const layer = f.layers.byId[layerId];
    if (!layer) return;

    // Project the container through the layer's FULL world matrix (includes
    // layer.rotation/flip — after a canvas Rotate Left/Right, transformFrame
    // bumps rotation but NOT bounding.w/h) composed with the camera matrix, so
    // the editor box self-rotates to match the layer just like LayerOverlay.
    //
    // Unlike MarkerOverlay we deliberately DO NOT split the camera scale out of
    // the matrix: the contenteditable renders text at canvas-space fontSize and
    // relies on the uniform scale(cam.k) to look right on screen. Splitting scale
    // would force fontSize × k, whose glyph wrapping no longer matches the
    // rasterizer (painter2d wraps at the zoom-independent fontSize), breaking
    // WYSIWYG. So the combined matrix carries rotation + uniform scale together,
    // and the box origin (bounding top-left = local 0,0) lands at matrix.{tx,ty}.
    // Fold the live canvas-straighten preview pose in, so the editor box
    // tracks the GPU preview pixels exactly (same expressions as the engine
    // seam).
    const worldMatrix = geometry.transform.getLayerWorldMatrix(
      layer,
      straightenPreviewPose(v.transient, layer, f.canvas),
    );
    const viewMatrix = geometry.camera.getCameraMatrix(f, cam);
    const screenMatrix = viewMatrix.multiply(worldMatrix);

    // Directly manipulate DOM to achieve 60fps sync (bypassing React). Position
    // is baked into the matrix translation, so left/top are pinned to 0 and the
    // transform origin is the box top-left (0,0) — the rotation pivot is already
    // encoded in the world matrix (Translate(cx,cy) × O × Translate(-w/2,-h/2)).
    Motion.set(el, {
      left: 0,
      top: 0,
      transformOrigin: '0 0',
      transform: `matrix(${screenMatrix.a}, ${screenMatrix.b}, ${screenMatrix.c}, ${screenMatrix.d}, ${screenMatrix.tx}, ${screenMatrix.ty})`,
      overwrite: true,
    });

    const currentScale = Math.hypot(screenMatrix.a, screenMatrix.b) || 1;
    el.style.setProperty('--box-corner-scale', `${1 / currentScale}`);
    el.style.setProperty('--text-caret-scale', `${1 / currentScale}`);

    // Corner arms are screen-constant (sizing.ts) — the ratio stays neutral 1.
    el.style.setProperty('--box-corner-arm-ratio', `${safeCornerArmRatio()}`);

    // Sync width and height in fixed mode to editor DOM. These stay in canvas
    // space (px), unaffected by rotation — the matrix above handles rotation/scale.
    // The size belongs to the clip wrapper (which also owns vertical
    // alignment); the contenteditable inside stays auto-height.
    const mode = normalizeBoxMode(layer.crafts?.textData?.boxMode);
    if (mode === 'fixed') {
      const clipEl = el.querySelector('[data-text-clip]') as HTMLElement | null;
      if (clipEl) {
        clipEl.style.width = `${layer.bounding.w}px`;
        clipEl.style.height = `${layer.bounding.h}px`;
      }
    }
  }, { throttleHz: 60 });

  /**
   * notifyBoundingChange: When editor content size changes, synchronize writing to fast track buffer.
   * This allows LayerOverlay's gizmo to immediately perceive bounding changes via fast track.
   * Also synchronize updating visibleShape to ensure rendering pipeline doesn't crop text to old size.
   *
   * cx/cy compensation: when bounding width/height changes, cx/cy are adjusted
   * so the alignment-aware anchor stays fixed (left edge / centre / right edge
   * horizontally per textData.align; top edge vertically).
   */
  const notifyBoundingChange = useCallback((w: number, h: number) => {
    if (!activeFrame) return;
    const layer = activeFrame.layers.byId[layerId];
    if (!layer) return;

    // Initialize tracking state from current layer on first call
    if (!lastStateRef.current) {
      lastStateRef.current = { w: layer.bounding.w, h: layer.bounding.h, cx: layer.cx, cy: layer.cy };
    }

    // Re-anchor the compensation base when the layer moved/resized EXTERNALLY
    // since the last notify (Cmd/Ctrl+Drag move, gizmo resize during editing):
    // `lastStateRef` only tracks OUR compensations, so without this the next
    // size-changing input (e.g. Enter newline growing the box) computes cx/cy
    // from the stale pre-move base and visibly snaps the box back. See
    // `reanchorCompensationBase` for the staleness guard.
    reanchorCompensationBase(lastStateRef.current, lastLayerObservedRef.current, layer);
    lastLayerObservedRef.current = {
      w: layer.bounding.w,
      h: layer.bounding.h,
      cx: layer.cx,
      cy: layer.cy,
    };

    // Debounce: write only when size actually changes beyond measurement tolerance
    if (!measuredBoxesDiffer({ w, h }, { w: lastStateRef.current.w, h: lastStateRef.current.h })) return;

    // Compute cx/cy compensation. Horizontal: align-aware anchor (left edge
    // pinned for left-aligned text, centre for centred, right edge for right) —
    // the box grows in the direction the alignment pulls it, eliminating the
    // visual jump while typing. Vertical: the top edge stays pinned for every
    // alignment.
    const newCx = compensateCenterX(lastStateRef.current.cx, lastStateRef.current.w, w, layer.crafts?.textData?.align);
    const newCy = compensateCenterY(lastStateRef.current.cy, lastStateRef.current.h, h);

    lastStateRef.current = { w, h, cx: newCx, cy: newCy };

    // visibleShape must be expanded in sync with bounding, otherwise rendering engine will crop text to old visibleShape area
    const newVisibleShape = asLocalShape({ x: 0, y: 0, w, h });

    // Write to fast track buffer, enabling LayerOverlay gizmo to read new bounding on next frame Ticker
    const compositeKey = LayerUtils.getCompositeKey(activeFrame.id, layerId);
    actions.mutateVolatile((v: VolatileState) => {
      const draft = v.buffered.layers[compositeKey] ?? {};
      v.buffered.layers[compositeKey] = {
        ...draft,
        patch: {
          ...draft.patch,
          bounding: { w, h },
          visibleShape: newVisibleShape,
          cx: newCx,
          cy: newCy,
        },
      };
    });

    // The slow track is intentionally NOT written here: during an editing
    // session the fast-track draft is the only interim truth, and the slow
    // track is ledgered exclusively at the session bookends (commitEditing's
    // final updateLayer + the panel's undoable style commands). An unledgered
    // updateLayer here left the frame dirty above the session checkpoint and
    // forced undo-differsion / snapshot-restore compensations downstream.
  }, [activeFrame, layerId, actions]);

  return { notifyBoundingChange };
}

// ─── usePreEditFrameSync ───────────────────────────────────────────────────────

/**
 * usePreEditFrameSync: positions the pre-edit frame (corner brackets + edge
 * ticks + rotate handle) over the active text layer, following the camera and
 * any live move/resize at 60fps — the same job MarkerOverlay's
 * useMarkerSelectionFastSync does for markers.
 *
 * Scale handling follows LayerOverlayItem (NOT the inline editor): the camera
 * scale is split into width/height so the box's CSS pixels are screen pixels,
 * and the transform keeps only the pure rotation/flip. That constancy is what
 * lets the corner hit zones, edge ticks and rotate handle use fixed screen-px
 * sizes, and it keeps the rotated-pose handle-direction semantics identical to
 * the LayerOverlay gizmo this frame replaced (TextResizeHandler's
 * getOrientation math depends on it).
 *
 * The box lands in screen pixels (no counter-scale var needed by its
 * children — see the callback comment).
 */
export function usePreEditFrameSync(
  boxRef: React.RefObject<HTMLDivElement | null>,
  layerId: string | null,
) {

  useFastSync(boxRef, !!layerId, (v: VolatileState, f: Frame, cam: CameraState) => {
    const el = boxRef.current;
    if (!el || !layerId) return;

    const layer = f.layers.byId[layerId];
    if (!layer || layer.type !== 'text' || !layer.crafts?.textData || !layer.visible) {
      el.style.display = 'none';
      return;
    }

    // Project the bounding box through the layer's FULL world matrix (includes
    // layer.rotation/flip; canvas rotation is baked into the layer pose by
    // transformFrame without changing bounding.w/h) composed with the camera
    // matrix — same pipeline as LayerOverlay and MarkerOverlay. The live
    // canvas-straighten preview pose is folded in so the box tracks the GPU
    // preview pixels exactly.
    const worldMatrix = geometry.transform.getLayerWorldMatrix(
      layer,
      straightenPreviewPose(v.transient, layer, f.canvas),
    );
    const viewMatrix = geometry.camera.getCameraMatrix(f, cam);
    const screenMatrix = viewMatrix.multiply(worldMatrix);

    // Bounding is layer-local (top-left at 0,0) — no visibleShape offset.
    const w = layer.bounding.w;
    const h = layer.bounding.h;
    const matrix = { ...screenMatrix, w, h };
    const { scaleX, scaleY } = geometry.transform.decomposeMatrix(matrix);

    // Split scale (→ width/height) from pure rotation/flip (→ CSS matrix).
    const pureA = matrix.a / (scaleX || 0.001);
    const pureB = matrix.b / (scaleX || 0.001);
    const pureC = matrix.c / (scaleY || 0.001);
    const pureD = matrix.d / (scaleY || 0.001);

    el.style.display = 'block';
    el.style.width = `${w * scaleX}px`;
    el.style.height = `${h * scaleY}px`;
    el.style.transform = `matrix(${pureA}, ${pureB}, ${pureC}, ${pureD}, ${matrix.tx}, ${matrix.ty})`;

    // No --box-corner-scale here: the box above is already in SCREEN pixels
    // (scale split into width/height), so BoxCorners and the edge ticks render
    // at their natural px sizes (var defaults to 1). This differs from the
    // editing state, whose contenteditable box carries the camera scale in its
    // transform and therefore needs the 1/k counter-scale.
  }, { throttleHz: 60 });
}

