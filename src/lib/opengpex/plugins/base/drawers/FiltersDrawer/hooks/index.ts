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
 * FiltersDrawer hooks — barrel export.
 *
 * - useFiltersDrawer / useFilterGroupSwitch: the header group switcher's
 *   state + select seam (signal → config → default, the AdjustmentDrawer
 *   grading-tool precedent)
 * - useFilterPreviewCallback: the panel's preview-flag callback (own
 *   active-layer source, shared core policy)
 * The gesture hook itself is the neutral `widgets/hooks/useDragEditGesture`
 * (imported directly — several drawers share it).
 */

export { useFilterPreviewCallback } from './useFiltersDrawer';
export { useFiltersDrawer, useFilterGroupSwitch } from './useFiltersDrawer';
