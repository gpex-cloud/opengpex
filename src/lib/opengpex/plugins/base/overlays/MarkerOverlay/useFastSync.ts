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

import { useEditorServices } from '@opengpex/editor/core/context';
import { useFastSync } from '@opengpex/editor/core/state/volatile';
import { straightenPreviewPose } from '@opengpex/editor/core/state/volatile/stations/straighten';
import { VolatileState, Frame, CameraState } from '@opengpex/editor/core/types';

// ─── useMarkerSelectionFastSync ────────────────────────────────────────────────

/**
 * useMarkerSelectionFastSync: positions the selection box (outline + resize
 * handles) over the active marker layer, following the camera and any live
 * move/resize at 60fps.
 *
 * Mirrors TextOverlay's editor fast-sync: reads the fast-track-merged frame so
 * bounding/cx/cy written by the resize transaction are reflected on the next
 * ticker frame without a React re-render. The box is a screen-space div (its
 * children counter-scale to a constant screen size via the returned camera k).
 *
 * Returns the active marker layer id (or null) so the component can mount/unmount
 * the handles, and a ref to publish the current camera scale for the handles.
 */
export function useMarkerSelectionFastSync(
  boxRef: React.RefObject<HTMLDivElement | null>,
  layerId: string | null,
) {
  const { geometry } = useEditorServices();

  useFastSync(boxRef, !!layerId, (v: VolatileState, f: Frame, cam: CameraState) => {
    const el = boxRef.current;
    if (!el || !layerId) return;

    const layer = f.layers.byId[layerId];
    if (!layer || layer.type !== 'vector' || !layer.crafts?.markerData) {
      el.style.display = 'none';
      return;
    }

    // Project the bounding box through the layer's FULL world matrix (includes
    // layer.rotation/flip — canvas rotation is baked into the layer pose by
    // transformFrame, which changes rotation but NOT bounding.w/h) composed with
    // the camera matrix. Same pipeline as LayerOverlay, so the box self-rotates
    // to match the marker. The parent container's useOverlayRotationSync adds the
    // smooth rotation TWEEN on top (LayerOverlay uses both together).
    // Fold the live canvas-straighten preview pose in, so the box tracks the
    // GPU preview pixels exactly (same expressions as the engine seam).
    const worldMatrix = geometry.transform.getLayerWorldMatrix(
      layer,
      straightenPreviewPose(v.transient, layer, f.canvas),
    );
    const viewMatrix = geometry.camera.getCameraMatrix(f, cam);
    const screenMatrix = viewMatrix.multiply(worldMatrix);

    // Bounding box is layer-local (top-left at 0,0), so no visibleShape offset.
    const w = layer.bounding.w;
    const h = layer.bounding.h;
    const matrix = { ...screenMatrix, w, h };
    const { scaleX, scaleY } = geometry.transform.decomposeMatrix(matrix);

    // Split scale (→ width/height) from pure rotation/flip (→ CSS matrix), so the
    // 1px outline and handle dots keep constant screen size regardless of zoom.
    const pureA = matrix.a / (scaleX || 0.001);
    const pureB = matrix.b / (scaleX || 0.001);
    const pureC = matrix.c / (scaleY || 0.001);
    const pureD = matrix.d / (scaleY || 0.001);

    el.style.display = 'block';
    el.style.width = `${w * scaleX}px`;
    el.style.height = `${h * scaleY}px`;
    el.style.transform = `matrix(${pureA}, ${pureB}, ${pureC}, ${pureD}, ${matrix.tx}, ${matrix.ty})`;
  }, { throttleHz: 60 });
}
