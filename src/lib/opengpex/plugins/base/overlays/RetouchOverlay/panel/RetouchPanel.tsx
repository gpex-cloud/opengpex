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

import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { ChevronDown, ChevronRight, X } from 'lucide-react';
import ActionButton from '@opengpex/editor/widgets/ActionButton';
import FancyConfirm from '@opengpex/editor/widgets/FancyConfirm';
import { useEditorServices, useEditorState, useVolatileInteraction } from '@opengpex/editor/core/context';
import { ParamSliderRow, ParamSwitchRow } from '@opengpex/editor/core/helpers/param-engine';
import { resolveBrushSpecs } from '@opengpex/editor/core/brush/paramSpecs';
import FunctionTabs from '@opengpex/editor/widgets/FunctionTabs';
import { CraftContainerAPI } from '../../../drawers/CraftContainer/protocols';
import { RETOUCH_MODE_DESCRIPTORS } from '../stroke/modes';
import { RETOUCH_MODE_ICONS } from '../icons';
import { RETOUCH_SIZE_PRESETS, resolveRetouchSpecs } from '../paramSpecs';
import type { RetouchSampleScope } from '../protocols';
import {
  clearCloneSourceFor,
  hasCloneSourceFor,
  subscribeCloneSource,
} from '../stroke/clone/cloneSource';
import { runFullFrameDustRemoval } from '../stroke/dust/dustRemoval';
import type { RetouchTipFlagDialKey, RetouchTipNumericDialKey } from './retouchKeyMap';
import { useRetouchPanel } from './useRetouchPanel';
import { RetouchTipPicker } from './RetouchTipPicker';

// ─── Constants ─────────────────────────────────────────────────────────────────

// Display order = 5-column grid rows: the five stamps/space-domain tools fill
// the first row and the four tonal/colour tools (Dodge / Burn / Sponge /
// Red Eye) sit on the second row. This is a display-only order — the Tab-cycle
// ring stays RETOUCH_SESSION_MODES.
const MODE_OPTIONS = ([
  { value: 'heal', label: 'Heal' },
  { value: 'clone', label: 'Clone' },
  { value: 'mosaic', label: 'Mosaic' },
  { value: 'blur', label: 'Blur' },
  { value: 'sharpen', label: 'Sharp' },
  { value: 'dodge', label: 'Dodge' },
  { value: 'burn', label: 'Burn' },
  { value: 'sponge', label: 'Sponge' },
  { value: 'redEye', label: 'Red Eye' },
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

const TONAL_RANGE_OPTIONS = [
  { value: 'shadows', label: 'Shadows' },
  { value: 'midtones', label: 'Midtones' },
  { value: 'highlights', label: 'Highlights' },
] as const;

const SPONGE_MODE_OPTIONS = [
  { value: 'desaturate', label: 'Desaturate' },
  { value: 'saturate', label: 'Saturate' },
] as const;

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

// The Brush Tip Parameters rows come from the CORE spec table's retouch
// posture — every spec but Spacing's is the verbatim brush-posture
// counterpart (the two texture rows and the two transfer rows carry their
// group's label prefix because this flat section has no group header), so
// the retouch dials can never drift from the brush panel's slider feel.
// Spacing is the one retouch-only row: the brush panel ships no Spacing
// dial, so the retouch posture owns its spec outright.
const TIP_SPECS = resolveBrushSpecs('retouch');
const TIP_NUM_SPECS = TIP_SPECS.numeric;
const TIP_SWITCH_SPECS = TIP_SPECS.switches;

// Per-row modified indicator: a tip dial sitting away from the definition's
// own defaults turns its slider accent amber — the brush panel's row-level
// signal (the section header dot only says "something changed") carried on
// the same accentColor lane that panel uses.
const MODIFIED_ACCENT = '#facc15';

// The greyed-row tone (the brush panel's Tip Shape convention): a disabled
// row dims its label alongside the control the widget dims itself.
const GREYED_ROW = 'flex items-center gap-1.5 px-1 opacity-40';

// ─── RetouchPanel ──────────────────────────────────────────────────────────────

/**
 * RetouchPanel: Self-sufficient, prop-less retouch tool attributes panel
 * (Heal / Clone / Mosaic / Blur / Sharpen) owned by RetouchOverlay.
 *
 * Mounted into `CraftContainerAPI.slots.panel` via `contributions.ui` under
 * `group: 'craft.mosaic'`. Reads and writes its own scoped config slice
 * (`RetouchOverlayAPI.configKey`) and listens to `CraftContainerAPI.events.resetPanel`
 * to restore current-mode parameters to defaults; the destructive `scope:
 * "all"` variant opens the reset-all confirm instead (the header SplitButton's
 * "Reset all to defaults" row).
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
    resetAllToDefaults,
    tipIsBitmap,
    tipDials,
    tipRowModified,
    tipSectionModified,
    isTipDialShown,
    isTipDialEnabled,
    updateTipParam,
    updateTipFlag,
    maskedRowKey,
    maskedSpecs,
    suggestedBlockSize,
    filterParamValue,
    filterParamChange,
    filterParamDragEnd,
    dodgeBurnRange,
    setDodgeBurnRange,
    dodgeBurnProtectTones,
    setDodgeBurnProtectTones,
    spongeMode,
    setSpongeMode,
    spongeVibrance,
    setSpongeVibrance,
    redEyeSensValue,
    redEyeSensChange,
    redEyeSensDragEnd,
  } = useRetouchPanel();

  // Live Alt channel for the masked-filter Action indicator (hold Alt =
  // transient Restore). Derived as a plain boolean so only actual channel
  // flips re-render — other spring traffic costs nothing here.
  const altHeld = useVolatileInteraction('springChannels', (c) => c.alt);

  // Clone tip-section collapse state (the brush panel's group model, one
  // group): default COLLAPSED, auto-expanded while any dial sits away from
  // the active definition's seed, explicit toggle wins for the session.
  const [tipSectionOverride, setTipSectionOverride] = useState<boolean | undefined>(undefined);
  const tipSectionOpen = tipSectionOverride ?? tipSectionModified;

  // The destructive reset-all gate: the header SplitButton's "Reset all to
  // defaults" row (scope: "all") wipes the ENTIRE retouch tuned account
  // (every definition's dialed snapshot in this posture) AND restores every
  // retouch mode's panel parameters to factory defaults — irreversible
  // without re-dialing — so the write is CONFIRM-gated (the brush panel's
  // reset-all convention). Scoped to the retouch posture only: the
  // brush/eraser accounts, the custom library, and the slot's pick are
  // untouched.
  const [confirmResetAll, setConfirmResetAll] = useState(false);

  // Header SplitButton reset listener: "Reset to defaults" restores the
  // current retouch mode's parameters and shared size preset back to factory
  // defaults. "Reset all to defaults" (scope: "all") opens the confirm dialog
  // above; the wipe itself runs only from the dialog's onConfirm.
  useEffect(() => {
    const handleReset = (e: Event) => {
      const detail = (e as CustomEvent<{ craft?: string; scope?: string }>).detail;
      if (detail?.craft !== 'retouch') return;
      if (detail.scope === 'all') {
        setConfirmResetAll(true);
      } else {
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
  // Clone / heal / blur / sharpen all consume the retouch slot's brush
  // coverage: the picker row and the Brush Tip Parameters section show for
  // every one of them; mosaic keeps its frozen square stamp and never shows
  // tip machinery.
  const usesBrushTip = descriptor.usesBrushTip;
  const samplesOtherLayers = descriptor.samplesOtherLayers;

  // Greyed-in-place rows (the brush panel's Tip Shape policy). A bitmap tip's
  // registered texture rules its own shape, so Roundness and Angle grey out;
  // Angle additionally greys at 100% Roundness (a circle has no axis to
  // rotate). Follow is not one of them: the shown gate renders it only for
  // bitmap tips (a texture-stamp-only capability), so an analytic tip never
  // sees the row at all — a permanently dead control is hidden, the panels'
  // own precedent. The stroke factory skips exactly these dials through the
  // same predicates, so a greyed row is a true no-op.
  const tipShapeGreyed = !isTipDialEnabled('retouchTipRoundness');
  const tipAngleGreyed = !isTipDialEnabled('retouchTipAngleDeg') || tipDials.retouchTipRoundness >= 100;

  // The section's two row renderers. Each row reads the resolver's dial view,
  // switches its accent lane on its own dialed-away flag (the brush panel's
  // per-row rule — the slider's thumb/track, the switch's KNOB, since the
  // switch's ON track stays indigo like every other switch), and writes
  // through the hook's single channel per row kind.
  const renderTipSlider = (
    key: RetouchTipNumericDialKey,
    disabled = false,
    rowClassName?: string,
  ) => (
    <ParamSliderRow
      spec={TIP_NUM_SPECS[key]}
      value={tipDials[key]}
      accentColor={tipRowModified[key] ? MODIFIED_ACCENT : undefined}
      disabled={disabled}
      rowClassName={rowClassName}
      onChange={(v, isLive) => updateTipParam(key, v, isLive)}
    />
  );
  const renderTipSwitch = (
    key: RetouchTipFlagDialKey,
    disabled = false,
    rowClassName?: string,
  ) => (
    <ParamSwitchRow
      spec={TIP_SWITCH_SPECS[key]}
      checked={tipDials[key] === true}
      disabled={disabled}
      size="default"
      activeColor="bg-indigo-500"
      knobColor={tipRowModified[key] ? 'bg-yellow-400' : undefined}
      rowClassName={rowClassName}
      onChange={(v) => updateTipFlag(key, v)}
    />
  );
  const { activeFrame } = useEditorState();
  const { actions, pixels, layers } = useEditorServices();
  const [dustRunning, setDustRunning] = React.useState(false);

  // Clone source pick state for the ACTIVE frame, subscribed through the
  // clone-source registry so an Alt+Click pick and every clear path (panel X,
  // Escape, frame switch) flip the row live. With no active frame nothing can
  // be picked, so the snapshot pins to false. The boolean primitive needs no
  // snapshot caching; only the activeFrame closure requires the stable getter.
  const cloneSourcePicked = useSyncExternalStore(
    subscribeCloneSource,
    React.useCallback(() => (activeFrame ? hasCloneSourceFor(activeFrame.id) : false), [activeFrame]),
  );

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
      {/* Top: Variant switch (nine retouch modes on a 5-column grid — the
          second row holds Dodge / Burn / Sponge / Red Eye) */}
      <div className="flex flex-col gap-1.5">
        <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight px-1">
          Tools (Tab to cycle)
        </span>
        <FunctionTabs
          options={MODE_OPTIONS as unknown as { value: string; label: string }[]}
          value={toolMode}
          onChange={(v) => setToolMode(v as typeof toolMode)}
          size="sm"
          columns={5}
        />
      </div>

      {/* Middle: Divider */}
      <div className="border-t border-[var(--border-subtle)] dark:border-white/10 my-1" />

      {/* Clone: pick-source row — clone's one pre-picker row (the read order
          is "arm the source, then the brush"). Without a pick the row is a
          pure amber instruction; once the frame holds a source it becomes a
          green status line whose X affordance clears THIS frame's registry
          entry. */}
      {isClone && (
        <div className="flex items-center gap-1.5 px-1">
          {cloneSourcePicked ? (
            <>
              <span className="text-[9px] font-black uppercase tracking-tight text-emerald-600 dark:text-emerald-400 shrink-0">
                Source Picked
              </span>
              <span className="text-[9px] font-medium text-[var(--text-muted)]">
                Alt+Click canvas to re-pick
              </span>
              <ActionButton
                size="sm"
                variant="glass"
                icon={<X size={12} />}
                tooltip="Clear the picked source"
                tooltipAlign="end"
                onClick={() => {
                  if (activeFrame) clearCloneSourceFor(activeFrame.id);
                }}
                className="ml-auto shrink-0"
              />
            </>
          ) : (
            <>
              {/* py-1.5 matches the ActionButton sm padding so both branches
                  share the same row height. */}
              <span className="text-[9px] font-black uppercase tracking-tight text-amber-600 dark:text-amber-400 shrink-0 py-1.5">
                Pick A Source
              </span>
              <span className="text-[9px] font-medium text-[var(--text-muted)] py-1.5">
                Alt+Click canvas to set the copy origin
              </span>
            </>
          )}
        </div>
      )}

      {/* Brush tip parameters (collapsible): the coverage producers of ALL
          four tip-consuming modes (clone / heal / blur / sharpen) render the
          retouch slot's stroke through the brush engine, so the section
          shows for EVERY tip-consuming mode whatever the engine route. Each
          row is gated on what the active definition's route actually
          consumes, so the section never renders a dead control: the dab
          dynamics (size/angle jitter, scatter, per-stamp flow), stamp
          spacing, the pressure-transfer pair (transfer flow, transfer
          opacity — the stroke's pen-pressure response) and the deposition
          modulations (wet edges, texture depth/scale, noise) show for
          dab-engine definitions only; the two taper ends show for vector
          definitions only; Roundness and Angle show for every definition
          with a bitmap tip's rows greyed in place (its registered texture
          rules its shape); Follow — a texture-stamp-only capability — shows
          for bitmap tips only and is HIDDEN for analytic tips (a permanently
          dead control is hidden, the panels' own precedent).
          Spec rows come from the core table's retouch posture, verbatim
          brush-posture values except Spacing (retouch-only: the brush panel
          ships no Spacing dial). Placement: ONE shared instance directly
          ABOVE the picker row — the same spot for all four modes (clone
          reads pick source -> dials -> picker; the others read dials ->
          picker). Row paddings mirror the panel's standard rows (header
          px-1, rows at the bare row inset) so the section's left/right
          edges line up with every other row. */}
      {usesBrushTip && (
        <>
          <button
            type="button"
            onClick={() => setTipSectionOverride(!tipSectionOpen)}
            className="flex items-center justify-between px-1 py-0.5 outline-none cursor-pointer"
          >
            <span className="flex items-center gap-1.5 min-w-0">
              {tipSectionModified && (
                <span
                  className="w-1.5 h-1.5 rounded-full bg-amber-500 shrink-0"
                  aria-label="Modified"
                />
              )}
              <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight whitespace-nowrap">
                Brush Tip Parameters
              </span>
            </span>
            {tipSectionOpen ? (
              <ChevronDown size={12} className="text-[var(--text-muted)]" />
            ) : (
              <ChevronRight size={12} className="text-[var(--text-muted)]" />
            )}
          </button>
          {tipSectionOpen && (
            <div className="flex flex-col gap-2">
              {/* Row order is FIXED — the core spec table's retouch posture
                  order, with the two switches interleaved between the tip
                  shape block and the pressure-transfer pair: Size Jitter,
                  Angle Jitter, Scatter, Flow, Spacing, Taper Start, Taper
                  End, Roundness, Angle, Follow, Wet Edges, Transfer Flow,
                  Transfer Opacity, Texture Depth, Texture Scale, Noise.
                  Every row sits behind its shown-predicate. */}
              {isTipDialShown('retouchSizeJitter') && renderTipSlider('retouchSizeJitter')}
              {isTipDialShown('retouchAngleJitter') && renderTipSlider('retouchAngleJitter')}
              {isTipDialShown('retouchScatter') && renderTipSlider('retouchScatter')}
              {isTipDialShown('retouchFlow') && renderTipSlider('retouchFlow')}
              {isTipDialShown('retouchSpacing') && renderTipSlider('retouchSpacing')}
              {isTipDialShown('retouchTaperStart') && renderTipSlider('retouchTaperStart')}
              {isTipDialShown('retouchTaperEnd') && renderTipSlider('retouchTaperEnd')}
              {isTipDialShown('retouchTipRoundness') && renderTipSlider('retouchTipRoundness', tipShapeGreyed)}
              {isTipDialShown('retouchTipAngleDeg') && renderTipSlider(
                'retouchTipAngleDeg',
                tipAngleGreyed,
                tipAngleGreyed ? GREYED_ROW : undefined,
              )}
              {isTipDialShown('retouchTipFollow') && renderTipSwitch('retouchTipFollow')}
              {isTipDialShown('retouchWetEdges') && renderTipSwitch('retouchWetEdges')}
              {isTipDialShown('retouchTransferFlow') && renderTipSlider('retouchTransferFlow')}
              {isTipDialShown('retouchTransferOpacity') && renderTipSlider('retouchTransferOpacity')}
              {isTipDialShown('retouchTextureDepth') && renderTipSlider('retouchTextureDepth')}
              {isTipDialShown('retouchTextureScale') && renderTipSlider('retouchTextureScale')}
              {isTipDialShown('retouchNoise') && renderTipSlider('retouchNoise')}
            </div>
          )}
        </>
      )}

      {/* Brush tip picker row (the RETOUCH slot's own library entry) — ONE
          shared instance for every tip-consuming mode (clone / heal / blur /
          sharpen); mosaic keeps its frozen square stamp and never mounts it. */}
      {usesBrushTip && <RetouchTipPicker />}

      {/* Clone's post-picker row: the Hardness dial. A bitmap tip's edge is
          the texture's own — the dial greys out (same in-place greying
          policy as the brush panel's tip-shape rows); an analytic tip keeps
          it authoritative. */}
      {isClone && usesHardness && (
        <ParamSliderRow
          spec={RETOUCH_SPECS.retouchHardness}
          value={hardness}
          onChange={setHardness}
          disabled={tipIsBitmap}
        />
      )}

      {/* Masked-filter post-picker rows (blur / sharpen / mosaic): the
          category's live tuning dial (Radius σ / Block Size), followed by
          the Action indicator. The picker row and the Brush Tip Parameters
          section above are the shared tip block; mosaic consumes neither
          (its frozen square stamp carries no tip machinery). The dial's
          ownership is resolved by the hook — an existing
          same-category instance on the host layer is edited live through the
          volatile draft and committed as ONE undo step per drag; without an
          instance the dial edits the tool config (a preference, no undo
          step) and the next stroke materializes it. The legacy blur Strength
          row is gone on purpose: blur degree is carried entirely by sigma. */}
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
          {(toolMode === 'dodge' || toolMode === 'burn') && (
            <>
              <div className="mt-0.5 flex flex-col gap-1.5">
                <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight px-1">
                  Range
                </span>
                <FunctionTabs
                  options={TONAL_RANGE_OPTIONS as unknown as { value: string; label: string }[]}
                  value={dodgeBurnRange}
                  onChange={(v) => setDodgeBurnRange(v as typeof dodgeBurnRange)}
                  size="sm"
                />
              </div>
              <ParamSwitchRow
                spec={{
                  kind: 'switch',
                  key: 'dodgeBurnProtectTones',
                  label: 'Protect Tones',
                  ariaLabel: 'Protect Tones',
                  defaultValue: true,
                  disabled: false,
                }}
                checked={dodgeBurnProtectTones}
                size="default"
                activeColor="bg-indigo-500"
                onChange={setDodgeBurnProtectTones}
              />
            </>
          )}
          {toolMode === 'sponge' && (
            <>
              <div className="mt-0.5 flex flex-col gap-1.5">
                <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight px-1">
                  Mode
                </span>
                <FunctionTabs
                  options={SPONGE_MODE_OPTIONS as unknown as { value: string; label: string }[]}
                  value={spongeMode}
                  onChange={(v) => setSpongeMode(v as typeof spongeMode)}
                  size="sm"
                />
              </div>
              <ParamSwitchRow
                spec={{
                  kind: 'switch',
                  key: 'spongeVibrance',
                  label: 'Vibrance',
                  ariaLabel: 'Vibrance protection',
                  defaultValue: true,
                  disabled: false,
                }}
                checked={spongeVibrance}
                size="default"
                activeColor="bg-indigo-500"
                onChange={setSpongeVibrance}
              />
            </>
          )}
          {toolMode === 'redEye' && maskedSpecs.maskSensitivity && (
            <ParamSliderRow
              spec={maskedSpecs.maskSensitivity}
              value={redEyeSensValue}
              onChange={redEyeSensChange}
              onDragEnd={redEyeSensDragEnd}
              liveBuffer={false}
            />
          )}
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

      {/* Heal post-picker rows: the full-frame Remove Dust automation (heal's
          own automated heal variant landing on the heal layer family); the
          coverage-driven stroke shape itself follows the shared picker row
          above. */}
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
        {/* Blur / sharpen route their mask weights through the retouch slot's
            brush, so a bitmap tip greys the Hardness dial here too (the tip
            texture owns the edge — the Batch 1 clone-row convention).
            Mosaic keeps the row untouched: its square stamp never reads
            hardness, and its block carries no tip machinery. */}
        {isMasked && usesHardness && (
          <ParamSliderRow
            spec={RETOUCH_SPECS.retouchHardness}
            value={hardness}
            onChange={setHardness}
            disabled={usesBrushTip && tipIsBitmap}
          />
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

      {/* Reset-all confirmation: one shot erases EVERY definition's dialed
          tuning AND restores EVERY retouch mode's panel parameters, so it
          must be confirmed explicitly before the destructive write happens
          (the header SplitButton's "Reset all to defaults" menu row is the
          only trigger; the brush panel's reset-all convention, scoped to
          this posture). */}
      <FancyConfirm
        isVisible={confirmResetAll}
        title="Reset All Retouch Parameters"
        message="Reset every retouch mode (Heal, Clone, Mosaic, Blur, Sharpen) and every brush to factory defaults? All panel dials and dialed brush tuning across the retouch tools are erased (saved custom brushes and picks are kept)."
        type="danger"
        variant="square"
        confirmText="Reset All"
        onConfirm={() => {
          setConfirmResetAll(false);
          resetAllToDefaults();
        }}
        onCancel={() => setConfirmResetAll(false)}
      />
    </div>
  );
});
