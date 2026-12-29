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

import { AlertTriangle, Layers, Frame, Lasso } from 'lucide-react';
import FunctionTabs from '@opengpex/editor/widgets/FunctionTabs';
import type { InputSource } from '../protocols';

export interface InputSourceSelectorProps {
  inputSource: InputSource;
  disabled?: boolean;
  onChangeSource: (src: InputSource) => void;
  /** Whether the active frame currently carries a non-empty selection. */
  hasSelection?: boolean;
  /**
   * Whether the active workflow contains a mask node the selection can be
   * injected into. Defaults to true; false is honest — the runtime skips the
   * mask upload entirely when the workflow has no LoadImageMask node, so the
   * selection would silently do nothing.
   */
  workflowHasMaskNode?: boolean;
}

/** Hint line shown under the input-source selector, paired with a visual tone. */
export interface InputSourceHint {
  text: string;
  /** 'warning' renders amber with an alert icon; 'info' stays muted. */
  tone: 'warning' | 'info';
}

/**
 * Resolve the hint line shown under the input-source selector, or null when
 * no caveat applies. Kept pure and exported so the hint logic is pinned by
 * tests without rendering React. Tones carry severity: a missing selection is
 * a neutral "do this first" nudge, while a workflow without a mask node means
 * the selection will be silently ignored and must stand out as a warning.
 */
export function resolveInputSourceHint(inputSource: InputSource, hasSelection: boolean, workflowHasMaskNode: boolean): InputSourceHint | null {
  if (inputSource === 'selection-mask' && !hasSelection) {
    return { text: 'Make a selection on the canvas first.', tone: 'info' };
  }
  if (inputSource === 'selection-mask' && hasSelection && !workflowHasMaskNode) {
    return { text: 'This workflow has no mask node — the selection will be ignored.', tone: 'warning' };
  }
  return null;
}

/**
 * Segmented toggle for choosing img2img input: Active Layer vs Merged Frame,
 * plus an opt-in "Selection" third segment gated by `allowSelection`.
 * Uses FunctionTabs size="sm" for compact styling consistent with the design system.
 * What each source feeds the workflow is explained by a per-tab tooltip instead
 * of a status banner, which used to sit below the tabs and waste panel height.
 * A hint line still appears whenever the current selection-mask choice
 * carries a caveat the run would hit (no selection yet, or the workflow has
 * no mask node to receive it); the latter renders as an amber warning.
 */
export function InputSourceSelector({ inputSource, disabled, onChangeSource, hasSelection = false, workflowHasMaskNode = true }: InputSourceSelectorProps) {
  const options = [
    { value: 'active-layer' as InputSource, label: 'Layer', icon: <Layers size={10} />, tooltip: 'from active layer', tooltipAlign: 'start' as const, tooltipPosition: 'bottom' as const },
    { value: 'merged-frame' as InputSource, label: 'Frame', icon: <Frame size={10} />, tooltip: 'from whole frame', tooltipAlign: 'center' as const, tooltipPosition: 'bottom' as const },
    // Without a live selection the segment stays disabled, because running
    // with it would just fail with the same "no selection" error the runtime
    // raises.
    { value: 'selection-mask' as InputSource, label: 'Selection', icon: <Lasso size={10} />, tooltip: 'Active layer + selection as mask', tooltipAlign: 'end' as const, tooltipPosition: 'bottom' as const, disabled: !hasSelection },
  ];

  const hint = resolveInputSourceHint(inputSource, hasSelection, workflowHasMaskNode);

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-2">
        <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-widest shrink-0">
          From
        </span>
        <FunctionTabs
          options={options}
          value={inputSource}
          onChange={onChangeSource}
          disabled={disabled}
          size="sm"
          className="h-7 flex-1"
        />
      </div>

      {/* Hint line — spells out the reason for a disabled or ineffective
          selection-mask choice, which tooltips alone cannot surface. The
          warning tone (workflow has no mask node) renders amber with an alert
          icon because the selection would be silently ignored; the info tone
          (make a selection first) stays muted. */}
      {hint && (
        <div className="flex items-center gap-1">
          {hint.tone === 'warning' && <AlertTriangle size={10} className="text-amber-600 dark:text-amber-400 shrink-0" />}
          <span
            className={
              hint.tone === 'warning'
                ? 'text-[8px] font-bold text-amber-600 dark:text-amber-400 pl-1 leading-relaxed'
                : 'text-[8px] font-bold text-[var(--text-muted)] pl-1 leading-relaxed'
            }
          >
            {hint.text}
          </span>
        </div>
      )}

    </div>
  );
}
