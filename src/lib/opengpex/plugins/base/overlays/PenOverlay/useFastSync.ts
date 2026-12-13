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

import { useEffect, useRef } from 'react';
import { useEditorServices } from '@opengpex/editor/core/context';
import { useFastSync } from '@opengpex/editor/core/state/volatile';
import { straightenPreviewPointMap, straightenPreviewPose, straightenPreviewRotation, straightenPreviewStamp } from '@opengpex/editor/core/state/volatile/stations/straighten';
import type { CameraState, Frame, Layer, VolatileState } from '@opengpex/editor/core/types';
import {
  composePenToolState,
  getEffectiveActiveTarget,
  getDraftAnchorSelection,
  getPenSelectionVersion,
  getPenWorkVersion,
  placePenRubberTip,
  refreshPenAnchorHover,
} from './interactions';
import { buildPenOverlaySvg, canvasToScreen, getPenRubberTip } from './pen/render';
import { mapPathAnchors } from './pen/bezier';

/**
 * usePenSurfaceSync: drives the pen tool's SVG surface.
 *
 * The surface is a viewport-sized, UNSCALED SVG: the fragment is rebuilt in
 * screen px whenever the draft work version, the selection version, the
 * frame identity OR the camera changes (points are projected through the
 * camera at build time, so camera moves must repaint — no CSS transform is
 * involved; see render.ts for why). The draft payload itself is read from
 * the frame's drafts channel (persisted) plus the gesture working copy
 * (module store) — useFastSync only lends its ticker beat. The rebuild is a
 * small string join (typical paths hold tens of anchors), safe at the 60Hz
 * ticker cadence.
 *
 * `outlineOnly` (pen tool INACTIVE) draws the persisted draft as a bare
 * outline — the Photoshop Work Path behavior: the draft stays visible in
 * every other tool so the user never loses track of it, but no anchors,
 * handles or committed-path edit affordances are drawn. The rubber band tip
 * and hover re-apply are skipped in this mode (both are edit affordances).
 */
export function usePenSurfaceSync(
  containerRef: React.RefObject<HTMLDivElement | null>,
  groupRef: React.RefObject<SVGGElement | null>,
  isActive: boolean,
  outlineOnly = false,
) {
  const { geometry } = useEditorServices();
  const lastWorkVersionRef = useRef<number>(-1);
  const lastSelectionRef = useRef<number>(-1);
  const lastFrameRef = useRef<Frame | null>(null);
  const lastCamRef = useRef<{ x: number; y: number; k: number } | null>(null);
  // The mode flag rides a ref (not the tick closure) so a tool enter/exit is
  // seen even if the ticker still holds the previous callback identity.
  const outlineRef = useRef<boolean>(outlineOnly);
  const lastOutlineRef = useRef<boolean>(outlineOnly);
  /** Last straighten-preview stamp seen by a rebuild (change key). */
  const lastStraightenStampRef = useRef<string>('');
  // Effect (not render) write: react-hooks/refs forbids mutating refs during
  // render, and the ticker reads this on the following frame anyway.
  useEffect(() => { outlineRef.current = outlineOnly; }, [outlineOnly]);

  useFastSync(containerRef, isActive, (v: VolatileState, f: Frame, cam: CameraState) => {
    const g = groupRef.current;
    if (!g) return;
    const outline = outlineRef.current;

    const camChanged = !lastCamRef.current ||
      lastCamRef.current.x !== cam.x ||
      lastCamRef.current.y !== cam.y ||
      lastCamRef.current.k !== cam.k;
    if (camChanged) lastCamRef.current = { x: cam.x, y: cam.y, k: cam.k };

    // A tool enter/exit flips the render mode (anchors vs bare outline) —
    // force one rebuild even when nothing else moved.
    const modeChanged = lastOutlineRef.current !== outline;
    lastOutlineRef.current = outline;

    const workVersion = getPenWorkVersion();
    const selectionVersion = getPenSelectionVersion();
    // A live canvas-straighten drag rotates committed layers through the
    // volatile transient without touching any committed record — the surface
    // must repaint on every preview step (the straighten stamp is part of
    // the change key below). The stamp comes from the straighten station so
    // it is byte-identical to the one the render bridge gates on; a missing
    // or malformed payload stamps '' (no repaint), never "NaN".
    const straightenStamp = straightenPreviewStamp(straightenPreviewRotation(v.transient));
    // The frame object changes identity whenever Redux commits anything on
    // it (a draft write, layer moves, visibility, penData patches) — all must
    // repaint the committed paths even though the module versions did not
    // move.
    const frameChanged = lastFrameRef.current !== f;
    lastFrameRef.current = f;
    if (!camChanged && !frameChanged && !modeChanged && workVersion === lastWorkVersionRef.current && selectionVersion === lastSelectionRef.current && straightenStamp === lastStraightenStampRef.current) return;
    lastWorkVersionRef.current = workVersion;
    lastSelectionRef.current = selectionVersion;
    lastStraightenStampRef.current = straightenStamp;

    // Only structural changes and camera moves reach this ticker: the
    // rubber band follows the pointer directly in the pointermove listener
    // (see movePenRubberTip), with NO clock dependency. Its start point is
    // re-placed here in screen px alongside the fragment.
    const toolState = composePenToolState(f);
    g.innerHTML = buildPenOverlaySvg(
      toolState,
      collectCommittedPenLayers(f),
      cam,
      f,
      (layer, frame) => geometry.transform.getLayerLocalMatrix(
        layer,
        frame,
        straightenPreviewPose(v.transient, layer, frame.canvas),
      ),
      outline ? null : getDraftAnchorSelection(),
      // The curve pointer repaints in BOTH modes (the outline read keeps the
      // solid/dashed distinction), so it is not gated on the outline flag.
      // The EFFECTIVE resolution includes the explicit pick of either scope
      // plus the draft working-focus defaults.
      getEffectiveActiveTarget(toolState.draft),
      (path, map) => mapPathAnchors(path, map),
      outline,
      straightenPreviewPointMap(v.transient),
    );
    if (outline) return;
    const tip = getPenRubberTip(toolState);
    const straightenMap = straightenPreviewPointMap(v.transient);
    placePenRubberTip(tip ? canvasToScreen(straightenMap ? straightenMap(tip) : tip, cam) : null);
    refreshPenAnchorHover();
  }, { throttleHz: 60 });
}

/**
 * The pen-editable layers of a frame. Only HOST (or role-less) layers count —
 * fragment-triplet sub-layers (`frag`/`exchange`) are engine bookkeeping
 * clones that may carry a stale penData copy and must never draw or hit
 * (same convention as the AI executor's layer listing). HIDDEN layers still
 * count: their paths stay on the overlay so a hidden layer's path remains
 * editable (the GPU render is hidden, the geometry is not gone). Locked
 * layers are excluded — locking means "do not touch".
 */
export function collectCommittedPenLayers(f: Frame): Layer[] {
  return f.layers.order
    .map((id) => f.layers.byId[id])
    .filter((l): l is Layer =>
      !!l && l.type === 'vector' && !!l.crafts?.penData && !l.locked && (!l.role || l.role === 'host'));
}
