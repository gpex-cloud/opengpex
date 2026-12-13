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

import React, { useCallback, useEffect } from 'react';
import { useEditorState, useEditorServices } from '@opengpex/editor/core/context';
import { useFrameDraft } from '@opengpex/editor/core/state/drafts';
import { toHex, type ColorValue } from '@opengpex/editor/core/color';
import { FancyButton } from '@opengpex/editor/widgets/FancyButton';
import FancySvgSlider from '@opengpex/editor/widgets/FancySvgSlider';
import ColorSwatchRow from '@opengpex/editor/widgets/ColorSwatchRow';
import ComboInput from '@opengpex/editor/widgets/ComboInput';
import { CraftContainerAPI } from '../../../drawers/CraftContainer/protocols';
import {
  PenOverlayAPI,
  PEN_IMPORT_DEFAULT_ANCHOR_BUDGET,
  type PenOverlayConfig,
} from '../protocols';
import { srgbHexToColorValue, PEN_DEFAULT_FILL_HEX } from '../contribution';
import { hasCommittableGeometry, type PenDraft } from '../pen/penState';
import { usePenPanel } from './usePenPanel';

const ANCHOR_BUDGET_DETENTS = [100, 200, 300, 400] as const;
const PEN_DEFAULT_STROKE_HEX = '#0f172a';
const ROW_LABEL =
  'text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight w-16 shrink-0';

// ─── PenPanel ──────────────────────────────────────────────────────────────────

/**
 * PenPanel: self-sufficient, prop-less pen tool panel owned by PenOverlay.
 *
 * Mounted into `CraftContainerAPI.slots.panel` via `contributions.ui` with zero
 * props. Reads and writes its own scoped config (`PenOverlayAPI.configKey`) and
 * manages its fixed layout directly:
 * - Anchor budget detent slider (100/200/300/400) for "Apply as Bezier"
 * - Feather slider (0-100px) for "Apply as Mask"
 * - Dual-mode shape style controls (Fill, Stroke, Stroke Width)
 * - Commit targets (Apply as Mask, Convert to Selection, Create Shape Layer)
 *   as FancyButton dropdowns — the primary click commits the focused curve
 *   (`scope: 'selected'`), the attached chevron menu commits every committable
 *   curve (`scope` omitted = 'all'); plus the clear actions (delete the
 *   focused curve, or clear every draft) — all through undoable commands, no
 *   hold-to-confirm gate
 */
export const PenPanel = React.memo(function PenPanel() {
  const { state, activeFrame, activeLayer } = useEditorState();
  const { actions } = useEditorServices();
  const { penConfig, setPenConfig } = usePenPanel();

  const feather = penConfig.penFeather ?? 0;
  // Cross-plugin/public signal: read straight from interaction state.
  const phase = state.interaction.signals[PenOverlayAPI.signals.phase] as string | undefined;
  // The draft payload is document state on frame.drafts.pen; a draft write
  // replaces the frame object, so this component re-renders through the
  // normal state subscription — no dedicated revision signal needed.
  const draft = useFrameDraft<PenDraft>(activeFrame, 'pen');

  // Committable = the tool is in its drawing phase AND the draft holds any
  // committable geometry: a closed ring, or an open polyline of 2+ anchors
  // (open subpaths close implicitly on every commit target — SVG fill
  // semantics — so they light the buttons just like closed rings).
  const canCommit =
    phase === 'drawing' &&
    hasCommittableGeometry({ draft, selected: null, frozen: false }) &&
    state.interaction.interactionMode === 'craft';

  // The unified curve pointer's EFFECTIVE scope ('draft' | 'layer' | null),
  // published by the tool after every pointer or freeze mutation. Gates the
  // per-curve clear button, the three commit buttons' 'selected'-scope
  // guard, and the Fill/Stroke binding target below.
  const activeTargetScope = state.interaction.signals[
    PenOverlayAPI.signals.activeTargetScope
  ] as 'draft' | 'layer' | null | undefined;
  const hasSelectedPath = activeTargetScope === 'draft' || activeTargetScope === 'layer';

  const updateFeather = useCallback(
    (value: number) => {
      setPenConfig({ penFeather: Math.max(0, Math.min(100, Math.round(value))) });
    },
    [setPenConfig],
  );

  // Anchor budget for "Apply as Bezier": a 4-detent slider (100/200/300/400).
  const anchorBudget = penConfig.penAnchorBudget ?? PEN_IMPORT_DEFAULT_ANCHOR_BUDGET;
  const budgetIdx = Math.max(
    0,
    ANCHOR_BUDGET_DETENTS.indexOf(anchorBudget as (typeof ANCHOR_BUDGET_DETENTS)[number]),
  );
  const updateAnchorBudget = useCallback(
    (idx: number) => {
      const clamped = Math.max(0, Math.min(ANCHOR_BUDGET_DETENTS.length - 1, idx));
      setPenConfig({ penAnchorBudget: ANCHOR_BUDGET_DETENTS[clamped] });
    },
    [setPenConfig],
  );

  // Shape layer style, DUAL-MODE keyed on the unified pointer's scope (not
  // on the live drawing phase — Create Shape Layer keeps its draft on
  // purpose, so a kept draft must not lock the user out of editing the
  // committed shape, and a draft existing must not either):
  // - LAYER mode (the pointer's effective target is a committed curve of the
  //   ACTIVE layer): the style controls edit that layer's penStyle through
  //   the undoable updatePenStyle command (colors AND stroke width — the
  //   command re-runs the padded-bounds rebase for width changes), and
  //   remember the values as the pending preset for the next session.
  // - PRESET mode (the pointer is on a draft curve, or nothing holds the
  //   focus): the style controls write the pending preset consumed by
  //   "Create Shape Layer".
  const styleTargetLayer =
    activeTargetScope === 'layer' &&
    activeLayer &&
    activeLayer.type === 'vector' &&
    activeLayer.crafts?.penData
      ? activeLayer
      : null;
  const layerPenStyle = styleTargetLayer?.crafts?.penStyle;
  const pendingFillHex = penConfig.penFillHex ?? PEN_DEFAULT_FILL_HEX;
  const pendingStrokeHex = penConfig.penStrokeHex ?? PEN_DEFAULT_STROKE_HEX;
  const fillHex = layerPenStyle?.fill ? toHex(layerPenStyle.fill) : pendingFillHex;
  const strokeHex = layerPenStyle?.stroke ? toHex(layerPenStyle.stroke.color) : pendingStrokeHex;
  const strokeWidth = layerPenStyle?.stroke
    ? layerPenStyle.stroke.width
    : (penConfig.penStrokeWidth ?? 0);

  const updateStyle = useCallback(
    (patch: Partial<Pick<PenOverlayConfig, 'penFillHex' | 'penStrokeHex' | 'penStrokeWidth'>>) => {
      if (styleTargetLayer && activeFrame) {
        const commandPatch: {
          fill?: ColorValue | null;
          strokeColor?: ColorValue;
          strokeWidth?: number;
        } = {};
        if (patch.penFillHex !== undefined) {
          commandPatch.fill = srgbHexToColorValue(patch.penFillHex);
        }
        if (patch.penStrokeHex !== undefined) {
          commandPatch.strokeColor = srgbHexToColorValue(patch.penStrokeHex);
        }
        if (patch.penStrokeWidth !== undefined) {
          commandPatch.strokeWidth = patch.penStrokeWidth;
        }
        actions.executeCommand(PenOverlayAPI.commands.updatePenStyle.uid, {
          frameId: activeFrame.id,
          layerId: styleTargetLayer.id,
          patch: commandPatch,
        });
      }
      if (
        patch.penFillHex !== undefined ||
        patch.penStrokeHex !== undefined ||
        patch.penStrokeWidth !== undefined
      ) {
        setPenConfig(patch);
      }
    },
    [styleTargetLayer, activeFrame, actions, setPenConfig],
  );

  // CraftContainer header "Reset to defaults" event listener.
  const resetToDefaults = useCallback(() => {
    setPenConfig({
      penFeather: 0,
      penAnchorBudget: PEN_IMPORT_DEFAULT_ANCHOR_BUDGET,
    });
    updateStyle({
      penFillHex: PEN_DEFAULT_FILL_HEX,
      penStrokeHex: PEN_DEFAULT_STROKE_HEX,
      penStrokeWidth: 0,
    });
  }, [setPenConfig, updateStyle]);

  useEffect(() => {
    const onReset = (e: Event) => {
      const detail = (e as CustomEvent<{ craft?: string }>).detail;
      if (detail?.craft === 'pen') {
        resetToDefaults();
      }
    };
    window.addEventListener(CraftContainerAPI.events.resetPanel, onReset);
    return () => {
      window.removeEventListener(CraftContainerAPI.events.resetPanel, onReset);
    };
  }, [resetToDefaults]);

  return (
    <div className="flex flex-col gap-2">
      {/* Anchor budget for Apply as Bezier (4 fixed detents) */}
      <div className="flex items-center gap-2 px-1">
        <span className={ROW_LABEL}>Anchors</span>
        <FancySvgSlider
          className="flex-1 min-w-0"
          value={budgetIdx}
          min={0}
          max={ANCHOR_BUDGET_DETENTS.length - 1}
          step={1}
          slim
          accentColor="#6366f1"
          ariaLabel="Anchor budget"
          onChange={updateAnchorBudget}
        />
        <div className="text-right w-12 justify-end text-indigo-600 dark:text-indigo-400 font-black text-[10px] tabular-nums flex items-center gap-0.5 shrink-0">
          <span className="text-[10px]">{ANCHOR_BUDGET_DETENTS[budgetIdx]}</span>
          <span className="text-[8px] font-bold text-[var(--text-muted)] shrink-0">max</span>
        </div>
      </div>

      {/* Feather (applies to "Apply as Mask" only) */}
      <div className="flex items-center gap-2 px-1">
        <span className={ROW_LABEL}>Feather</span>
        <div className="flex items-center gap-1 flex-1 min-w-0">
          <FancySvgSlider
            className="flex-1 min-w-0"
            value={feather}
            min={0}
            max={100}
            step={1}
            slim
            withInput
            inputWidthClassName="w-10"
            accentColor="#6366f1"
            ariaLabel="Feather"
            onChange={updateFeather}
            onFieldCommit={updateFeather}
          />
          <span className="text-[8px] font-bold text-[var(--text-muted)] shrink-0">px</span>
        </div>
      </div>

      {/* Shape layer style (consumed by Create Shape Layer / live committed shape) */}
      <div className="flex flex-col gap-1.5 px-1 pt-1">
        <ColorSwatchRow
          label="Fill"
          labelClassName={ROW_LABEL}
          color={fillHex}
          onChange={(c) => updateStyle({ penFillHex: c })}
        />
        <div className="flex items-center gap-2">
          <ColorSwatchRow
            label="Stroke"
            labelClassName={ROW_LABEL}
            color={strokeHex}
            onChange={(c) => updateStyle({ penStrokeHex: c })}
          />
          <ComboInput
            value={strokeWidth}
            type="number"
            suffix="px"
            className="w-16"
            inputTestId="pen-stroke-width"
            onChange={() => {}}
            onCommit={(val) => updateStyle({ penStrokeWidth: Math.max(0, Number(val) || 0) })}
          />
        </div>
      </div>

      {/* Commit targets (FancyButton built-in dropdowns, the same pattern as
          the ImageInfoDrawer Save button): the primary click commits ONLY the
          curve holding the effective focus (scope: 'selected') — the same
          target the overlay highlights — while the attached chevron menu
          commits every committable curve (scope omitted = 'all', the whole
          session). The whole-key `disabled` stays on canCommit (any
          committable geometry + drawing phase + craft mode), which is the
          union both scopes need; the per-curve primary click re-guards on the
          published effective-focus signal, and the command self-guards the
          focused curve's committability (keyboard and future callers bypass
          the panel check). All targets run undoable commands, so no
          hold-to-confirm gate: a mistake is one Cmd+Z away. */}
      <div className="flex flex-col gap-1.5 p-1">
        <FancyButton
          variant="indigo"
          subtle
          size="sm"
          shape="pill"
          className="w-full"
          onClick={() => {
            // 'selected' scope commits the DRAFT curve holding the pointer:
            // a layer-scope pointer must not re-commit an already-committed
            // curve, so the primary click guards on the draft scope (the
            // All dropdown below stays available).
            if (activeTargetScope !== 'draft') return;
            actions.executeCommand(PenOverlayAPI.commands.applyMask.uid, { feather, scope: 'selected' });
          }}
          disabled={!canCommit}
          dropdownOptions={[
            {
              label: 'Apply All as Mask',
              value: 'all',
            },
          ]}
          onDropdownSelect={(value) => {
            if (value === 'all') actions.executeCommand(PenOverlayAPI.commands.applyMask.uid, { feather });
          }}
        >
          Apply Selected as Mask
        </FancyButton>
        <FancyButton
          variant="cyan"
          subtle
          size="sm"
          shape="pill"
          className="w-full"
          onClick={() => {
            // Same draft-scope guard as the mask target above.
            if (activeTargetScope !== 'draft') return;
            actions.executeCommand(PenOverlayAPI.commands.toSelection.uid, { scope: 'selected' });
          }}
          disabled={!canCommit}
          dropdownOptions={[
            {
              label: 'Convert All to Selection',
              value: 'all',
            },
          ]}
          onDropdownSelect={(value) => {
            if (value === 'all') actions.executeCommand(PenOverlayAPI.commands.toSelection.uid);
          }}
        >
          Convert Selected to Selection
        </FancyButton>
        <FancyButton
          variant="green"
          subtle
          size="sm"
          shape="pill"
          className="w-full"
          onClick={() => {
            // Same draft-scope guard as the mask target above.
            if (activeTargetScope !== 'draft') return;
            actions.executeCommand(PenOverlayAPI.commands.createShape.uid, {
              fill: srgbHexToColorValue(fillHex),
              stroke:
                strokeWidth > 0
                  ? { color: srgbHexToColorValue(strokeHex), width: strokeWidth }
                  : null,
              scope: 'selected',
            });
          }}
          disabled={!canCommit}
          dropdownOptions={[
            {
              label: 'Create Shape From All',
              value: 'all',
            },
          ]}
          onDropdownSelect={(value) => {
            if (value !== 'all') return;
            actions.executeCommand(PenOverlayAPI.commands.createShape.uid, {
              fill: srgbHexToColorValue(fillHex),
              stroke:
                strokeWidth > 0
                  ? { color: srgbHexToColorValue(strokeHex), width: strokeWidth }
                  : null,
            });
          }}
        >
          Create Shape From Selected
        </FancyButton>
        {/* Curve-level clear (FancyButton built-in dropdown, the same pattern
            as the ImageInfoDrawer Save button): the primary click deletes the
            curve holding the effective focus — the same target the overlay
            highlights and keyboard Delete removes — while the attached chevron
            menu clears the whole session. FancyButton has a single whole-key
            `disabled`, so the key gates on the drawing phase only (keeping
            "Clear All Drafts" reachable mid-drawing) and the per-curve click
            re-guards on the published effective-focus signal; the frozen-focus
            edge (effective focus null) is also covered by the command's own
            early return. Both run undoable commands, so no hold-to-confirm
            gate: a mistake is one Cmd+Z away. The pill spans the column like
            the FancyButton rows above it. */}
        <div className="pt-0.5">
          <FancyButton
            variant="red"
            subtle
            size="sm"
            shape="pill"
            className="w-full"
            onClick={() => {
              // The pointer may sit on EITHER family: the command resolves a
              // draft-scope pointer to the draft curve and a layer-scope
              // pointer to the active layer's committed curve.
              if (!hasSelectedPath) return;
              actions.executeCommand(PenOverlayAPI.commands.deleteDraftPath.uid);
            }}
            disabled={phase !== 'drawing'}
            dropdownOptions={[
              {
                label: 'Clear All Drafts',
                value: 'clear-all',
              },
            ]}
            onDropdownSelect={(value) => {
              if (value === 'clear-all') actions.executeCommand(PenOverlayAPI.commands.cancelDraft.uid);
            }}
          >
            Clear Selected Path
          </FancyButton>
        </div>
      </div>

      {/* Session hint (mirrors the on-canvas grammar) */}
      <p className="px-1 pb-0.5 text-[8px] text-[var(--text-muted)] leading-relaxed">
        Click: corner anchor · drag: smooth anchor · click first anchor / Enter: finish · Esc: finish / leave (draft kept) · Delete: remove selected anchor / curve · dropdown: clear all drafts
      </p>
    </div>
  );
});
