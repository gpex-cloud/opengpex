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

"use client";

import { AlertTriangle, Layers, Frame as FrameIcon, Lasso } from "lucide-react";
import FunctionTabs from "@opengpex/editor/widgets/FunctionTabs";
import type { InputSource } from "../protocols";

/**
 * Segmented picker for WHICH document scope feeds this generation: the active
 * layer, the merged frame, or the active layer + selection as an inpainting
 * mask. AIBridge's OWN selector — shaped for this drawer alone (the Comfy
 * workflow's mask-node gate and hint live in ComfyBridgeDrawer's copy; the
 * two drawers share nothing): the Selection segment is always offered and is
 * disabled while no selection exists, and the provider capability warning
 * (an endpoint that cannot take a mask) renders as the amber line.
 */
export function InputSourceSelector({
  inputSource,
  disabled,
  hasSelection = false,
  providerLacksMaskWarning,
  onChangeSource,
}: {
  inputSource: InputSource;
  disabled?: boolean;
  /** Whether the active frame currently carries a non-empty selection. */
  hasSelection?: boolean;
  /**
   * The active endpoint's provider cannot accept an inpainting mask, so a
   * selection-mask run is doomed before it starts. Rendered as an amber line
   * while the Selection source is active.
   */
  providerLacksMaskWarning?: string;
  onChangeSource: (src: InputSource) => void;
}) {
  const options = [
    { value: 'active-layer' as InputSource, label: 'Layer', icon: <Layers size={10} />, tooltip: 'from active layer', tooltipAlign: 'start' as const, tooltipPosition: 'bottom' as const },
    { value: 'merged-frame' as InputSource, label: 'Frame', icon: <FrameIcon size={10} />, tooltip: 'from whole frame', tooltipAlign: 'center' as const, tooltipPosition: 'bottom' as const },
    // Disabled without a live selection: running with it would just fail
    // with the same "no selection" error the runtime raises.
    { value: 'selection-mask' as InputSource, label: 'Selection', icon: <Lasso size={10} />, tooltip: 'Active layer + selection as mask', tooltipAlign: 'end' as const, tooltipPosition: 'bottom' as const, disabled: !hasSelection },
  ];
  // Hint line 1 — a neutral "do this first" nudge while the Selection source
  // is chosen without a live selection.
  const hint =
    inputSource === 'selection-mask' && !hasSelection
      ? { text: 'Make a selection on the canvas first.' }
      : null;
  return (
    <div className="flex flex-col gap-1.5">
      <FunctionTabs
        options={options}
        value={inputSource}
        onChange={onChangeSource}
        disabled={disabled}
        size="sm"
        className="h-7"
      />
      {hint && (
        <div className="flex items-center gap-1">
          <span className="text-[8px] font-bold text-[var(--text-muted)] pl-1 leading-relaxed">
            {hint.text}
          </span>
        </div>
      )}
      {/* Provider capability warning: the Selection source is active but the
          endpoint's provider has no mask support, so the run would fail with
          the same message the runtime guard raises. Both lines can coexist
          (no selection yet + incapable provider), stacking compactly. */}
      {providerLacksMaskWarning && inputSource === 'selection-mask' && (
        <div className="flex items-center gap-1">
          <AlertTriangle size={10} className="text-amber-600 dark:text-amber-400 shrink-0" />
          <span className="text-[8px] font-bold text-amber-600 dark:text-amber-400 pl-1 leading-relaxed">
            {providerLacksMaskWarning}
          </span>
        </div>
      )}
    </div>
  );
}