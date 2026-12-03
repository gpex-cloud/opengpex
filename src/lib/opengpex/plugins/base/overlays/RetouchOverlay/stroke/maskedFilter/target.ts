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
 * Filter-mask stroke target resolution.
 *
 * A non-destructive pixel filter paints COVERAGE MASK WEIGHTS against the
 * host layer's own coordinate frame — it never synthesizes pixels of its
 * own. Two layer classes therefore cannot host a stroke and are intercepted
 * with a HUD hint instead of silently painting into nothing:
 *
 *   - `group`    — a pure container; it has no pixel content to filter.
 *   - `color`    — a declarative solid fill; its pixels are mathematical,
 *                  so there is no raster texture to read or confine.
 *
 * Every other target resolves to its HOST layer (`hostId ?? id`): painting
 * on a hosted fragment (adjustment/solid-hosted logical layers) targets the
 * physical layer that owns the pixels, exactly like the filter commands do.
 */

import type { Frame, InteractionEvent, Layer } from '@opengpex/editor/core/types';

/** Resolved stroke target: the host layer that owns the pixels to filter. */
export interface MaskedFilterTarget {
  /** The host layer record (`hostId` owner when the active layer is hosted). */
  readonly hostLayer: Layer;
  /** The host layer's id — the id every command and override is keyed by. */
  readonly hostLayerId: string;
  /** True when the active layer was a hosted fragment (its id != host id). */
  readonly isHostedFragment: boolean;
}

/**
 * Resolves the stroke target for the active layer, or null (with a HUD
 * hint already shown) when the active layer cannot host a filter mask.
 */
export function resolveMaskedFilterTarget(
  e: InteractionEvent,
  frame: Frame,
  activeLayer: Layer,
): MaskedFilterTarget | null {
  if (activeLayer.type === 'group') {
    e.actions.notifyHUD('Groups have no pixels to filter — select a content layer', 'error');
    return null;
  }
  if (activeLayer.type === 'color') {
    e.actions.notifyHUD('Solid fill layers have no pixels to filter', 'error');
    return null;
  }

  const hostLayerId = activeLayer.hostId ?? activeLayer.id;
  const hostLayer = frame.layers.byId[hostLayerId];
  if (!hostLayer) {
    e.actions.notifyHUD('Filter target layer not found', 'error');
    return null;
  }

  return {
    hostLayer,
    hostLayerId,
    isHostedFragment: hostLayerId !== activeLayer.id,
  };
}
