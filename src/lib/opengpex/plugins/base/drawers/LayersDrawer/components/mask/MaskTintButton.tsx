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
 * MaskTintButton — the shared "show the painted mask coverage" switch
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
 * Active styling mirrors the ENGINE's per-family tint constants (Scene.ts's
 * mask-coverage-tint colour table), expressed as the closest Tailwind token
 * of each family hue at the same shade: the FilterMask rubylith pink is the
 * default (filter rows never pass a prop), while bitmap rows thread their own
 * sub-family hue through `activeColor` — erase blue, restore green — via the
 * pure {@link maskFamilyTintActiveColor} helper. The UI never redefines a
 * render colour; it only picks the token that reads as the same hue.
 */

import React from 'react';
import { PaintBucket } from 'lucide-react';
import ActionButton from '@opengpex/editor/widgets/ActionButton';

/**
 * The active-icon hue, one token per engine tint family. `pink` is the
 * rubylith red shared by the FilterMask default AND the bitmap erase family;
 * `green` is the bitmap restore family, the one hue that stays exclusive.
 */
export type MaskTintActiveColor = 'pink' | 'green';

/** Active-state icon class per hue (the closest token of the engine colour). */
const ACTIVE_COLOR_CLASS: Record<MaskTintActiveColor, string> = {
  pink: 'text-pink-500',
  green: 'text-emerald-500',
};

/**
 * The bitmap sub-family's tint hue from the record's polarity: restore
 * (`inverted: true`) glows emerald green — the exclusive restore hue — while
 * erase (`inverted: false`) joins the rubylith red, the same family semantics
 * the engine's tint constants encode.
 */
export function maskFamilyTintActiveColor(inverted: boolean): MaskTintActiveColor {
  return inverted ? 'green' : 'pink';
}

export interface MaskTintButtonProps {
  /** Reactive gate state, owned by the row (see useMaskTintActive). */
  tintActive: boolean;
  /**
   * Toggle handler — the owning row pre-binds it to
   * `actions.fast.togglePinnedMaskTint(layerId, maskId)` with its own
   * identity pair, so the gate identity (for filter rows the FILTER INSTANCE
   * id, for bitmap rows the record id) never detaches from the row that
   * displays it.
   */
  onToggle: () => void;
  /**
   * Active-icon hue; defaults to the FilterMask pink so the filter rows keep
   * their established look without passing anything. Bitmap rows pass their
   * sub-family hue through {@link maskFamilyTintActiveColor}.
   */
  activeColor?: MaskTintActiveColor;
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
 * filter family rows, 'mask' for the mask family rows). The reveal strings
 * are a LITERAL TABLE, never interpolated: Tailwind's source scanner only
 * generates CSS for utility names it can see verbatim, so a template-built
 * `group-hover/${scope}:opacity-100` would compile to nothing and the hover
 * reveal would silently die (this exact failure shipped once). Pure so tests
 * can pin every branch without mounting React.
 */
const CLUSTER_REVEAL_CLASS: Record<'filter' | 'mask', string> = {
  filter: 'opacity-0 group-hover/filter:opacity-100',
  mask: 'opacity-0 group-hover/mask:opacity-100',
};

export function actionClusterVisibilityClass(
  tintActive: boolean,
  hoverGroup: 'filter' | 'mask',
): string {
  return tintActive ? 'opacity-100' : CLUSTER_REVEAL_CLASS[hoverGroup];
}

export function MaskTintButton({
  tintActive,
  onToggle,
  activeColor = 'pink',
  disabled = false,
}: MaskTintButtonProps): React.ReactElement {
  // No tooltip by deliberate sibling parity: the eye/trash buttons in these
  // dense rows carry none either, and the paint-bucket glyph plus the
  // family-coloured active state carry the meaning.
  return (
    <ActionButton
      icon={
        <PaintBucket
          size={11}
          className={tintActive ? ACTIVE_COLOR_CLASS[activeColor] : undefined}
        />
      }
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
