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
 * MaskTintToggleButton — the shared "show the painted mask coverage" switch
 * (the Photoshop Rubylith semantics) for the layers drawer's mask-family
 * rows. Presentational by contract: the owning row reads the gate reactively
 * (through the volatile station hooks) and hands the boolean in, because the
 * row ALSO needs the same value for its cluster visibility / group indicator
 * decisions and two subscribers would just duplicate the work.
 *
 * The icon is PaintBucket: at the row's 11px it reads unambiguously as
 * "paint a color over an area", which is exactly what the overlay does —
 * the other candidates (Contrast reads as image adjustment, Sparkles as an
 * AI affordance) misdirect.
 *
 * Active styling uses the FilterMask rubylith pink family (the engine's
 * FilterMask tint constant, expressed as the closest Tailwind token); the
 * bitmap families reuse the same button with the same pink in 1B — per-family
 * icon hues arrive with their own batches and should be threaded through a
 * prop then, not hardcoded here.
 */

import React from 'react';
import { PaintBucket } from 'lucide-react';
import ActionButton from '@opengpex/editor/widgets/ActionButton';

export interface MaskTintToggleButtonProps {
  /** Reactive gate state, owned by the row (see useMaskTintActive). */
  tintActive: boolean;
  /**
   * Toggle handler — the owning row pre-binds it to
   * `actions.fast.togglePinnedMaskTint(layerId, maskId)` with its own
   * identity pair, so the gate identity (for filter rows the FILTER INSTANCE
   * id) never detaches from the row that displays it.
   */
  onToggle: () => void;
  /**
   * Renders the button unclickable without removing it: an instance whose
   * coverage mask has not been materialized yet has nothing to tint, but the
   * button stays in place so the action cluster's layout never shifts when
   * the first stroke lands (the eye/trash siblings are likewise always
   * present).
   */
  disabled?: boolean;
}

/**
 * The hover-reveal discipline for a mask-family row's trailing action
 * cluster, derived from whether any tint in the row is active:
 *
 *   - inactive: the cluster hides (`opacity-0`) until the row hovers — the
 *     established `group-hover/<scope>` reveal;
 *   - active: the cluster pins to `opacity-100` — CRITICAL UX rule, the user
 *     must always be able to find the switch to turn the glow OFF after the
 *     pointer leaves the row (the same force-visible posture MaskItem uses
 *     for its editing state).
 *
 * `hoverGroup` is the row's `group/<name>` scope token ('filter' for the
 * filter family rows, 'mask' for the mask family rows); pure so tests can
 * pin both branches without mounting React.
 */
export function actionClusterVisibilityClass(
  tintActive: boolean,
  hoverGroup: 'filter' | 'mask',
): string {
  return tintActive
    ? 'opacity-100'
    : `opacity-0 group-hover/${hoverGroup}:opacity-100`;
}

export function MaskTintToggleButton({
  tintActive,
  onToggle,
  disabled = false,
}: MaskTintToggleButtonProps): React.ReactElement {
  // No tooltip by deliberate sibling parity: the eye/trash buttons in these
  // dense rows carry none either, and the paint-bucket glyph plus the pink
  // active state carry the meaning.
  return (
    <ActionButton
      icon={<PaintBucket size={11} className={tintActive ? 'text-pink-500' : undefined} />}
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
      variant="glass"
      size="sm"
      className="w-5 h-5"
      disabled={disabled}
    />
  );
}
