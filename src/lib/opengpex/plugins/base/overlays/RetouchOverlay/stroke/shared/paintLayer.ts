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

import type { Frame, Layer } from '@opengpex/editor/core/types';
import { LayerFactory } from '@opengpex/editor/core/layer';
import type { LayerService } from '@opengpex/editor/core/layer/types';
import { RETOUCH_MODE_DESCRIPTORS } from '../modes';
import type { RetouchMode } from '../types';

/**
 * Finds an existing paint layer to write to, or creates a new one.
 *
 * Strategy:
 * 1. Active layer is image type, stamped with the mode's own `sourceTool`,
 *    unlocked, visible, AND has no bitmap masks -> reuse.
 * 2. Otherwise -> create a new layer named after the mode's family.
 *
 * Layers with bitmapMasks are never reused because the mask was authored for
 * an earlier layer state and would clip newly painted content.
 */
export function findOrCreateRetouchPaintLayer(
  layers: LayerService,
  frame: Frame,
  mode: RetouchMode,
): { layer: Layer; isNew: boolean } {
  const activeLayerId = frame.activeLayerId;
  const activeLayer = activeLayerId ? frame.layers.byId[activeLayerId] : null;

  const expectedSourceTool = RETOUCH_MODE_DESCRIPTORS[mode].sourceTool;
  const layerNameBase = RETOUCH_MODE_DESCRIPTORS[mode].layerName;

  const hasMasks = activeLayer?.bitmapMasks && activeLayer.bitmapMasks.length > 0;
  if (
    !hasMasks &&
    activeLayer &&
    activeLayer.type === 'image' &&
    activeLayer.metadata?.sourceTool === expectedSourceTool &&
    !activeLayer.locked &&
    activeLayer.visible
  ) {
    return { layer: activeLayer, isNew: false };
  }

  const smartName = layers.factory.getNewLayerNameFor(frame, layerNameBase);
  const newLayer = LayerFactory.createLayer('blank', {
    name: smartName,
    cx: 0,
    cy: 0,
    bounding: { w: frame.canvas.w, h: frame.canvas.h },
    visible: true,
    metadata: { sourceTool: expectedSourceTool },
  });

  return { layer: newLayer, isNew: true };
}
