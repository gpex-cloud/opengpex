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
 *
 * TWO CONSUMERS, ONE GATE: the decision core is the PURE
 * `gateMaskedFilterTarget` — the interaction press-routing claim check runs
 * it on EVERY qualifying press (including presses it ends up yielding to
 * the global layer-move fallback), so it must stay side-effect free (no
 * HUD, no logging). `resolveMaskedFilterTarget` is the thin verbose wrapper
 * around that gate and is owned by the stroke factory, the only place that
 * turns a failed target resolution into user-facing feedback.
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
 * Why the active layer cannot host a filter-mask stroke. `'ok'` means the
 * stroke may proceed; every other value is a classification the callers
 * render (HUD hint) or act on (yield the press) themselves.
 */
export type MaskedFilterGate = 'ok' | 'group' | 'color' | 'host-missing';

/**
 * Pure gate for whether `activeLayer` can host a filter-mask stroke — no
 * side effects, safe to run on every press-routing evaluation. The failure
 * gates and their order mirror `resolveMaskedFilterTarget`: group containers
 * and declarative solid fills have nothing to filter, and a hosted fragment
 * whose host record is missing has no owner layer to target.
 */
export function gateMaskedFilterTarget(frame: Frame, activeLayer: Layer): MaskedFilterGate {
  if (activeLayer.type === 'group') return 'group';
  if (activeLayer.type === 'color') return 'color';

  const hostLayerId = activeLayer.hostId ?? activeLayer.id;
  return frame.layers.byId[hostLayerId] ? 'ok' : 'host-missing';
}

/**
 * Resolves the stroke target for the active layer, or null (with a HUD
 * hint already shown) when the active layer cannot host a filter mask.
 * Thin wrapper over the pure gate — the hints live here so the
 * interaction layer's claim check can stay silent.
 */
export function resolveMaskedFilterTarget(
  e: InteractionEvent,
  frame: Frame,
  activeLayer: Layer,
): MaskedFilterTarget | null {
  switch (gateMaskedFilterTarget(frame, activeLayer)) {
    case 'group':
      e.actions.notifyHUD('Groups have no pixels to filter — select a content layer', 'error');
      return null;
    case 'color':
      e.actions.notifyHUD('Solid fill layers have no pixels to filter', 'error');
      return null;
    case 'host-missing':
      e.actions.notifyHUD('Filter target layer not found', 'error');
      return null;
    case 'ok': {
      const hostLayerId = activeLayer.hostId ?? activeLayer.id;
      const hostLayer = frame.layers.byId[hostLayerId];
      // The gate already ruled 'ok', so this guard only satisfies optional
      // index typing — it is unreachable with a consistent layer table.
      if (!hostLayer) return null;
      return {
        hostLayer,
        hostLayerId,
        isHostedFragment: hostLayerId !== activeLayer.id,
      };
    }
  }
}
