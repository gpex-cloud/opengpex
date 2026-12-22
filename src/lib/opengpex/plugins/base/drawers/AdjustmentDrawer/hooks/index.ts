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
 * AdjustmentDrawer hooks — barrel export.
 *
 * Split into focused modules:
 * - useAdjustmentDrawer: drawer state + tool switching
 * - useDragEditGesture: NEUTRAL gesture hook (widgets/hooks) — re-exported
 *   here for this drawer's panels; other drawers import it directly from
 *   its neutral home (no cross-drawer internals)
 * - useFilterPreviewCallback: drawer-side composition of the shared
 *   preview-flag policy (core/state/volatile/stations/filter), re-exported here too
 * - useLayerHistogram: lazy luminance histogram for Levels panel
 */

export { useAdjustmentDrawer, useGradingToolSwitch, useHotTailGrade } from './useAdjustmentDrawer';
export { useDragEditGesture } from '@opengpex/editor/widgets/hooks/useDragEditGesture';
export type { DragEditGestureCommand, DragEditGestureHandle } from '@opengpex/editor/widgets/hooks/useDragEditGesture';
export { useFilterPreviewCallback } from './useAdjustmentDrawer';
export { writeFilterPreviewFlag } from '@opengpex/editor/core/state/volatile/stations/filter';
export type { FilterPreviewFastActions } from '@opengpex/editor/core/state/volatile/stations/filter';
export { useLayerHistogram } from './useLayerHistogram';
export type { LayerHistogram } from './useLayerHistogram';
