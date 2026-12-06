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

/**
 * useFilterPreviewCallback — the shared preview-flag seam for every
 * adjustment panel's `useFilterGesture` second argument.
 *
 * The gesture hook only TRANSPORTS the drag lifecycle (`begin → callback(true)`,
 * `end`/unmount → `callback(false)`) and deliberately holds no policy. The
 * policy — whether a drag on the current layer is expensive enough to park the
 * volatile filter-preview flag (`FILTER_PREVIEW_TRANSIENT_KEY`) so the render
 * graph drops resolution — lives in the pure `writeFilterPreviewFlag` function
 * below and is identical for all five panels (basic / curves / levels / mixer /
 * balance), which is exactly why it is extracted here instead of being
 * re-declared per panel.
 */

import { useCallback } from 'react';
import type { Layer } from '@opengpex/editor/core/types';
import { useEditorServices } from '@opengpex/editor/core/context';
import { FILTER_PREVIEW_TRANSIENT_KEY } from '@opengpex/editor/core/state/volatile/stations/filter';
import { useAdjustmentDrawer } from './useAdjustmentDrawer';
import { hasActivePixelFilter } from '../utils-hotTail';

/**
 * Minimal fast-actions surface the preview policy needs. Typed structurally
 * (a bare `{ setTransient }` shape rather than the full services type) so the
 * unit test can drive the policy with a plain mock object, no store context.
 * The real `actions.fast` from `useEditorServices` is assignable to it.
 */
export interface FilterPreviewFastActions {
  setTransient: (key: string, value: string | null) => void;
}

/**
 * The whole preview policy, pure and store-free.
 *
 * - `active === false` (gesture end / panel unmount): clear the flag
 *   unconditionally — a release must always restore exact 1:1 rendering,
 *   whatever happened during the drag.
 * - `active === true` (drag started): engage the flag ONLY when the active
 *   layer answers `hasActivePixelFilter` (an enabled whole-layer filter
 *   instance, or an enabled adjustment mask with non-zero basic blur). The
 *   pipeline evaluates grade BEFORE blur, so on such a layer every grade
 *   tweak invalidates the downstream blur/filter pass; a pure-grade layer
 *   never engages the flag and keeps its exact 1:1 drag behavior.
 * - No active layer: `true` is a no-op (nothing to preview); `false` still
 *   clears, so a layer switch mid-gesture can never strand the flag.
 */
export function writeFilterPreviewFlag(
  activeLayer: Layer | undefined,
  actions: FilterPreviewFastActions,
  active: boolean,
): void {
  if (!active) {
    actions.setTransient(FILTER_PREVIEW_TRANSIENT_KEY, null);
    return;
  }
  if (!activeLayer) return;
  if (!hasActivePixelFilter(activeLayer)) return;
  actions.setTransient(FILTER_PREVIEW_TRANSIENT_KEY, activeLayer.id);
}

/**
 * Shared drag-lifecycle preview callback for the adjustment panels. Reads the
 * drawer's active layer and the editor fast actions, and returns a stable-ish
 * `(active) => void` closure to pass as the second argument of
 * `useFilterGesture`; the decision itself is fully delegated to
 * `writeFilterPreviewFlag`.
 */
export function useFilterPreviewCallback(): (active: boolean) => void {
  const { activeLayer } = useAdjustmentDrawer();
  const { actions } = useEditorServices();
  return useCallback(
    // `useAdjustmentDrawer` models "no layer" as `null`; the policy treats
    // `null` and `undefined` identically (nothing to preview), so normalize.
    (active: boolean) => writeFilterPreviewFlag(activeLayer ?? undefined, actions.fast, active),
    [activeLayer, actions],
  );
}
