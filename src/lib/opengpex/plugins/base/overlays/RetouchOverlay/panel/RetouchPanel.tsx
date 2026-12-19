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

import React, { useEffect } from 'react';
import { useEditorServices, useEditorState, useVolatileInteraction } from '@opengpex/editor/core/context';
import { ParamSliderRow } from '@opengpex/editor/core/helpers/param-engine';
import FunctionTabs from '@opengpex/editor/widgets/FunctionTabs';
import { CraftContainerAPI } from '../../../drawers/CraftContainer/protocols';
import { RETOUCH_MODE_DESCRIPTORS } from '../stroke/modes';
import { RETOUCH_MODE_ICONS } from '../icons';
import { RETOUCH_SIZE_PRESETS, resolveRetouchSpecs } from '../paramSpecs';
import type { RetouchSampleScope } from '../protocols';
import { clearCloneSourceFor } from '../stroke/clone/cloneSource';
import { runFullFrameDustRemoval } from '../stroke/dust/dustRemoval';
import { useRetouchPanel } from './useRetouchPanel';

// ─── Constants ─────────────────────────────────────────────────────────────────

const MODE_OPTIONS = ([
  { value: 'heal', label: 'Heal' },
  { value: 'clone', label: 'Clone' },
  { value: 'mosaic', label: 'Mosaic' },
  { value: 'blur', label: 'Blur' },
  { value: 'sharpen', label: 'Sharp' },
] as const).map(({ value, label }) => {
  const Icon = RETOUCH_MODE_ICONS[value];
  // Stacked layout (glyph above, caption below) — matches the size-preset tabs below.
  return {
    value,
    label: '',
    icon: (
      <span className="flex flex-col items-center gap-1 py-0.5">
        <Icon size={18} />
        <span className="text-[9px] font-black uppercase tracking-wider">{label}</span>
      </span>
    ),
  };
});

const PRESET_OPTIONS = (['XS', 'S', 'M', 'L', 'XL'] as const).map((key) => {
  const data = RETOUCH_SIZE_PRESETS[key];
  return {
    value: key,
    label: '',
    icon: (
      <span className="flex flex-col items-center gap-1 py-0.5">
        <span className="text-[12px] font-black">{key}</span>
        {/* Caption = stamp diameter (what the Diameter row edits). Mosaic's
            block size has its own dial in the masked-filter section above. */}
        <span className="text-[9px] font-medium opacity-60">{data.brushDiameter}px</span>
      </span>
    ),
  };
});

const SAMPLE_SCOPE_OPTIONS: { value: RetouchSampleScope; label: string }[] = [
  { value: 'up-to', label: 'Current & Below' },
  { value: 'only', label: 'Current Layer' },
];

/**
 * Labels for the two masked-filter stroke ops. The switch itself is display-
 * only: the live op is the Alt spring channel (hold = Restore, release =
 * Paint), so these only name the state the indicator mirrors.
 */
const MASK_ACTION_OPTIONS: { value: 'add' | 'remove'; label: string }[] = [
  { value: 'add', label: 'Paint' },
  { value: 'remove', label: 'Restore' },
];

const RETOUCH_SPECS = resolveRetouchSpecs();

// ─── RetouchPanel ──────────────────────────────────────────────────────────────

/**
 * RetouchPanel: Self-sufficient, prop-less retouch tool attributes panel
 * (Heal / Clone / Mosaic / Blur / Sharpen) owned by RetouchOverlay.
 *
 * Mounted into `CraftContainerAPI.slots.panel` via `contributions.ui` under
 * `group: 'craft.mosaic'`. Reads and writes its own scoped config slice
 * (`RetouchOverlayAPI.configKey`) and listens to `CraftContainerAPI.events.resetPanel`
 * to restore current-mode parameters to defaults.
 */
export const RetouchPanel = React.memo(function RetouchPanel() {
  const {
    sizePreset,
    setSizePreset,
    toolMode,
    setToolMode,
    sampleScope,
    setSampleScope,
    hardness,
    setHardness,
    dustSensitivity,
    setDustSensitivity,
    stampDiameter,
    isCustomDiameter,
    setStampDiameter,
    resetCurrentModeParams,
    maskedRowKey,
    maskedSpecs,
    suggestedBlockSize,
    filterParamValue,
    filterParamChange,
    filterParamDragEnd,
  } = useRetouchPanel();

  // Live Alt channel for the masked-filter Action indicator (hold Alt =
  // transient Restore). Derived as a plain boolean so only actual channel
  // flips re-render — other spring traffic costs nothing here.
  const altHeld = useVolatileInteraction('springChannels', (c) => c.alt);

  // Header SplitButton "Reset to defaults" listener: restores the current
  // retouch mode's parameters and shared size preset back to factory defaults.
  useEffect(() => {
    const handleReset = (e: Event) => {
      const craft = (e as CustomEvent<{ craft?: string }>).detail?.craft;
      if (craft === 'retouch') {
        resetCurrentModeParams();
      }
    };
    window.addEventListener(CraftContainerAPI.events.resetPanel, handleReset);
    return () => {
      window.removeEventListener(CraftContainerAPI.events.resetPanel, handleReset);
    };
  }, [resetCurrentModeParams]);

  // Section gating reads the mode descriptor — the semantic single source of
  // truth — instead of hand-rolled per-mode string compares. Layout and
  // section order are unchanged; only the predicates moved to the table.
  const descriptor = RETOUCH_MODE_DESCRIPTORS[toolMode];
  const isMasked = descriptor.family === 'filter-mask';
  const isClone = descriptor.usesPickSource;
  const isHeal = descriptor.hasFullFrameAutomation;
  const usesHardness = descriptor.usesHardness;
  const samplesOtherLayers = descriptor.samplesOtherLayers;
  const { activeFrame } = useEditorState();
  const { actions, pixels, layers } = useEditorServices();
  const [dustRunning, setDustRunning] = React.useState(false);

  const runDustRemoval = React.useCallback(async () => {
    if (!activeFrame || dustRunning) return;
    setDustRunning(true);
    try {
      // Baseline anchor: seed a fresh frame's null checkpoint before raw paint writes
      // so the post-commit diff captures the first dust removal as an undoable step.
      actions.history.commitCheckpoint(activeFrame.id);
      const result = await runFullFrameDustRemoval(
        { layers, pixels, activeFrame },
        dustSensitivity,
      );
      // Diff step: close one undoable checkpoint over the baked dust-removal layer.
      actions.history.commitCheckpoint(activeFrame.id);
      if (result.healed > 0) return;
      // Nothing changed — pick the message from the skip reason so a blank
      // layer, a wrong layer kind, and a clean scan read differently.
      const messages: Record<NonNullable<typeof result.skipReason>, string> = {
        'no-pixel-layer': 'Remove Dust needs a pixel (image) layer selected.',
        'empty-layer': 'The selected layer has no pixels to scan.',
        'transformed-layer': 'Remove Dust skips rotated/flipped layers — heal those spots manually.',
        'no-specks': 'No dust specks detected at this sensitivity.',
      };
      const reason = result.skipReason ?? 'no-specks';
      actions.notifyHUD(messages[reason], reason === 'no-specks' ? 'info' : 'error');
    } finally {
      setDustRunning(false);
    }
  }, [activeFrame, dustRunning, dustSensitivity, layers, pixels, actions]);

  return (
    <div className="flex flex-col gap-2 p-1">
      {/* Top: Variant switch (five retouch modes) */}
      <div className="flex flex-col gap-1.5">
        <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight px-1">
          Tools (Tab to cycle)
        </span>
        <FunctionTabs
          options={MODE_OPTIONS as unknown as { value: string; label: string }[]}
          value={toolMode}
          onChange={(v) => setToolMode(v as typeof toolMode)}
          size="sm"
        />
      </div>

      {/* Middle: Divider */}
      <div className="border-t border-[var(--border-subtle)] dark:border-white/10 my-1" />

      {/* Clone: constant pick-source hint row (explicit-arm affordance) */}
      {isClone && (
        <>
          <div className="flex items-center gap-1.5 px-1">
            <span className="text-[9px] font-black uppercase tracking-tight text-amber-600 dark:text-amber-400 shrink-0">
              Pick Source
            </span>
            <span className="text-[9px] font-medium text-[var(--text-muted)]">
              Alt+Click canvas to set the copy origin
            </span>
            <button
              title="Clear this frame's clone source"
              onClick={() => {
                if (activeFrame) clearCloneSourceFor(activeFrame.id);
              }}
              className="ml-auto shrink-0 w-4 h-4 flex items-center justify-center rounded text-[var(--text-muted)] hover:text-[var(--text-main)] hover:bg-[var(--bg-stage)] transition-all outline-none"
            >
              ✕
            </button>
          </div>
          {usesHardness && (
            <ParamSliderRow spec={RETOUCH_SPECS.retouchHardness} value={hardness} onChange={setHardness} />
          )}
        </>
      )}

      {/* Masked-filter modes (blur / sharpen / mosaic): the category's live
          tuning dial (Radius σ / Strength / Block Size), followed by the
          Action indicator. The dial's ownership is resolved by the hook — an
          existing same-category instance on the host layer is edited live
          through the volatile draft and committed as ONE undo step per drag;
          without an instance the dial edits the tool config (a preference, no
          undo step) and the next stroke materializes it. The legacy blur
          Strength row is gone on purpose: blur degree is carried entirely by
          sigma. */}
      {isMasked && maskedSpecs && maskedRowKey && (
        <>
          <ParamSliderRow
            spec={maskedSpecs[maskedRowKey]}
            value={filterParamValue}
            ghostValue={maskedRowKey === 'maskBlockSize' ? suggestedBlockSize : undefined}
            onChange={filterParamChange}
            onDragEnd={filterParamDragEnd}
            // This row runs its own guarded channel (one undoable commit per
            // drag + a per-move volatile GPU preview), so it must keep
            // receiving every live emission verbatim — no local buffering.
            liveBuffer={false}
          />
          {/* Action indicator (display-only): the stroke op is switched live
              by HOLDING Alt on the canvas (hold = Restore, release = Paint),
              so this row only mirrors the channel's current state and must
              not accept clicks — pointer events are disabled and the change
              handler is a no-op. */}
          <div className="mt-0.5 flex flex-col gap-1.5">
            <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight px-1">
              Action (Hold Alt = Restore)
            </span>
            <div className="pointer-events-none">
              <FunctionTabs
                options={MASK_ACTION_OPTIONS}
                value={altHeld ? 'remove' : 'add'}
                onChange={() => {}}
                size="sm"
              />
            </div>
          </div>
        </>
      )}

      {/* Heal: full-frame Remove Dust (automated heal variant landing on the heal layer family) */}
      {isHeal && (
        <>
          <button
            onClick={runDustRemoval}
            disabled={dustRunning || !activeFrame}
            title="Detect dust specks across the entire active layer and heal them automatically (manual dabbing stays available)"
            className="mt-1.5 w-full h-7 rounded-md text-[10px] font-black uppercase tracking-wider text-[var(--text-main)] bg-[var(--bg-stage)] border border-[var(--border-subtle)] hover:bg-[var(--bg-stage)]/70 hover:border-[var(--text-muted)] transition-all outline-none disabled:opacity-50 disabled:cursor-wait"
          >
            {dustRunning ? 'Removing…' : 'Remove All Dust'}
          </button>
          <ParamSliderRow spec={RETOUCH_SPECS.retouchDustSensitivity} value={dustSensitivity} onChange={setDustSensitivity} />
        </>
      )}

      {/* Lower: Size preset + free-entry stamp diameter (+ masked-filter Hardness).
          Mosaic's Block Size dial lives in the masked-filter section above. */}
      <div className="flex flex-col gap-1.5 mt-1.5">
        <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight px-1">
          Brush / Stamp Size
        </span>
        <FunctionTabs
          options={PRESET_OPTIONS}
          value={isCustomDiameter ? ('' as typeof sizePreset) : sizePreset}
          onChange={setSizePreset}
          size="sm"
        />
        {/* Free-entry diameter: editing switches to a custom stamp size
            (no preset tab highlighted); clicking a preset tab reverts. */}
        <div className="mt-0.5">
          <ParamSliderRow spec={RETOUCH_SPECS.retouchStampDiameter} value={stampDiameter} onChange={setStampDiameter} />
        </div>
        {isMasked && usesHardness && (
          <ParamSliderRow spec={RETOUCH_SPECS.retouchHardness} value={hardness} onChange={setHardness} />
        )}
      </div>

      {/* Sampling range: a paint-capture concern — modes that composite from
          other layers (descriptor `samplesOtherLayers`) show the switch,
          while the masked-filter modes always filter the host layer's own
          content, so the control is hidden there. */}
      {samplesOtherLayers && (
        <div className="flex flex-col gap-1.5 mt-1.5">
          <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight px-1">
            Sample
          </span>
          <FunctionTabs
            options={SAMPLE_SCOPE_OPTIONS}
            value={sampleScope}
            onChange={setSampleScope}
            size="sm"
          />
        </div>
      )}
    </div>
  );
});
