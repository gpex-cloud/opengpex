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

import { useRef } from 'react';
import { useFastSync } from '@opengpex/editor/core/state/volatile';
import { VolatileState, Frame, CameraState } from '@opengpex/editor/core/types';
import { getStrokeBuffer, getStrokeVersion } from './interactions';
import { RETOUCH_MODE_DESCRIPTORS } from './stroke/modes';
import type { RetouchMode } from './stroke/types';

export interface HardnessInnerRingLayout {
  visible: boolean;
  radius: number;
  diameter: number;
  dashed: boolean;
}

/**
 * Pure geometry helper for the masked-filter cursor hardness inner ring.
 *
 * Shown only in the filter-mask family (blur / sharpen / mosaic, per the
 * mode descriptor table) as a dashed inner circle scaled by
 * `clamp(hardness / 100, 0, 1)` so it never exceeds the outer brush ring.
 * Pixel-stamp modes keep the single outer ring unchanged.
 */
export function computeHardnessInnerRing(
  screenDiameter: number,
  mode: RetouchMode,
  hardness: number,
): HardnessInnerRingLayout {
  if (RETOUCH_MODE_DESCRIPTORS[mode].family !== 'filter-mask' || mode === 'mosaic') {
    return { visible: false, radius: 0, diameter: 0, dashed: false };
  }
  const safeDiameter = Number.isFinite(screenDiameter) ? Math.max(0, screenDiameter) : 0;
  const hardnessFraction = Number.isFinite(hardness)
    ? Math.min(1, Math.max(0, hardness / 100))
    : 0;
  const radius = (safeDiameter / 2) * hardnessFraction;
  return {
    visible: true,
    radius,
    diameter: radius * 2,
    dashed: true,
  };
}

/**
 * useStrokePreviewFastSync: Stroke preview camera follow + dirty detection.
 *
 * Follows camera via CSS transform and detects strokeVersion changes to trigger
 * canvas drawImage only when the stroke buffer is actually dirty.
 * [Perf] Throttled to ~60Hz during interaction.
 */
export function useStrokePreviewFastSync(
  containerRef: React.RefObject<HTMLDivElement | null>,
  canvasRef: React.RefObject<HTMLCanvasElement | null>,
) {
  const lastVersionRef = useRef<number>(0);
  const lastCamRef = useRef<{ x: number; y: number; k: number } | null>(null);
  const isCleanRef = useRef<boolean>(true);
  const lastWidthRef = useRef<number>(0);
  const lastHeightRef = useRef<number>(0);

  useFastSync(containerRef, true, (_v: VolatileState, _f: Frame, cam: CameraState) => {
    const el = containerRef.current;
    const cvs = canvasRef.current;
    if (!el || !cvs) return;

    if (cvs.width !== lastWidthRef.current || cvs.height !== lastHeightRef.current) {
      lastWidthRef.current = cvs.width;
      lastHeightRef.current = cvs.height;
      isCleanRef.current = true;
    }

    // Positioning: canvas top-left corner (0,0) screen position
    const camChanged = !lastCamRef.current ||
      lastCamRef.current.x !== cam.x ||
      lastCamRef.current.y !== cam.y ||
      lastCamRef.current.k !== cam.k;

    if (camChanged) {
      lastCamRef.current = { x: cam.x, y: cam.y, k: cam.k };
      el.style.transform = `translate(${cam.x}px, ${cam.y}px) scale(${cam.k})`;
    }

    // Detect strokeVersion changes -> redraw preview
    const currentVersion = getStrokeVersion();
    const versionChanged = currentVersion !== lastVersionRef.current;
    if (versionChanged) {
      lastVersionRef.current = currentVersion;
    }

    const strokeCanvas = getStrokeBuffer();
    const hasStroke = !!strokeCanvas;

    if (versionChanged) {
      const ctx = cvs.getContext('2d');
      if (ctx) {
        ctx.clearRect(0, 0, cvs.width, cvs.height);
        if (hasStroke) {
          ctx.drawImage(strokeCanvas, 0, 0);
          isCleanRef.current = false;
        } else {
          isCleanRef.current = true;
        }
      }
    } else if (!hasStroke && !isCleanRef.current && cvs.width > 0) {
      const ctx = cvs.getContext('2d');
      if (ctx) {
        ctx.clearRect(0, 0, cvs.width, cvs.height);
        isCleanRef.current = true;
      }
    }
  }, { throttleHz: 60 });
}

/**
 * useRetouchCursorFastSync: Mosaic cursor size synchronization with camera.k.
 *
 * Resizes cursor DOM elements when camera zoom changes.
 * [Perf] Throttled to ~60Hz during interaction.
 */
export function useRetouchCursorFastSync(
  cursorRef: React.RefObject<HTMLDivElement | null>,
  isActive: boolean,
  brushDiameter: number,
  mode: RetouchMode,
  hardness: number,
) {
  const lastSyncRef = useRef<{
    cameraK: number;
    brushDiameter: number;
    mode: RetouchMode;
    hardness: number;
  } | null>(null);

  useFastSync(cursorRef, isActive, (_v: VolatileState, _f: Frame, cam: CameraState) => {
    const el = cursorRef.current;
    if (!el) return;

    const cameraK = cam.k;
    const prev = lastSyncRef.current;
    if (
      prev &&
      Math.abs(cameraK - prev.cameraK) < 0.001 &&
      prev.brushDiameter === brushDiameter &&
      prev.mode === mode &&
      prev.hardness === hardness
    ) {
      return;
    }
    lastSyncRef.current = { cameraK, brushDiameter, mode, hardness };

    // Calculate new screen diameter
    const screenDiameter = Math.max(brushDiameter * cameraK, 4);
    const halfSize = screenDiameter / 2;

    // Update margin (align cursor center with pointer position)
    el.style.marginLeft = `-${halfSize}px`;
    el.style.marginTop = `-${halfSize}px`;

    // Update dimensions of rings
    const children = el.children;
    // Outer ring
    if (children[0]) {
      (children[0] as HTMLElement).style.width = `${screenDiameter}px`;
      (children[0] as HTMLElement).style.height = `${screenDiameter}px`;
    }
    // Inner ring
    if (children[1]) {
      (children[1] as HTMLElement).style.width = `${screenDiameter - 2}px`;
      (children[1] as HTMLElement).style.height = `${screenDiameter - 2}px`;
    }

    // Masked-filter hardness inner ring
    const hardnessSvg = el.querySelector('[data-ring="hardness"]') as SVGSVGElement | null;
    if (hardnessSvg) {
      const innerRing = computeHardnessInnerRing(screenDiameter, mode, hardness);
      hardnessSvg.setAttribute('width', `${screenDiameter}`);
      hardnessSvg.setAttribute('height', `${screenDiameter}`);
      const circle = hardnessSvg.querySelector('circle');
      if (circle) {
        circle.setAttribute('cx', `${halfSize}`);
        circle.setAttribute('cy', `${halfSize}`);
        circle.setAttribute('r', `${innerRing.radius}`);
      }
    }

    // Crosshair
    const crossV = el.querySelector('[data-cross="v"]') as HTMLElement;
    const crossH = el.querySelector('[data-cross="h"]') as HTMLElement;
    if (crossV) {
      crossV.style.left = `${halfSize - 0.5}px`;
      crossV.style.top = `${halfSize - 3}px`;
    }
    if (crossH) {
      crossH.style.left = `${halfSize - 3}px`;
      crossH.style.top = `${halfSize - 0.5}px`;
    }

    // Tool identity badge (bottom-right of cursor circle)
    const toolBadge = el.querySelector('[data-badge="tool-id"]') as HTMLElement;
    if (toolBadge) {
      const badgeOffset = Math.max(screenDiameter - 1, halfSize + 2);
      toolBadge.style.left = `${badgeOffset}px`;
      toolBadge.style.top = `${badgeOffset}px`;
    }

    // Clone pick-source badge (right of tool badge; only rendered in clone mode)
    const cloneBadge = el.querySelector('[data-badge="clone-source"]') as HTMLElement;
    if (cloneBadge) {
      const badgeOffset = Math.max(screenDiameter - 1, halfSize + 2);
      cloneBadge.style.left = `${badgeOffset + 17}px`;
      cloneBadge.style.top = `${badgeOffset + 1}px`;
    }

    // Masked-filter Alt restore badge (right of tool badge; only rendered in
    // the mosaic / blur / sharpen modes)
    const maskRestoreBadge = el.querySelector('[data-badge="mask-restore"]') as HTMLElement;
    if (maskRestoreBadge) {
      const badgeOffset = Math.max(screenDiameter - 1, halfSize + 2);
      maskRestoreBadge.style.left = `${badgeOffset + 17}px`;
      maskRestoreBadge.style.top = `${badgeOffset + 1}px`;
    }
  }, { throttleHz: 60 });
}
