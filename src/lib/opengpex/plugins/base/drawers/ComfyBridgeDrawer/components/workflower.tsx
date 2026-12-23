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

import React, { useMemo } from 'react';
import { AlertTriangle, ChevronDown, Layers, Frame, FileJson, Dices, Lasso } from 'lucide-react';
import ActionDropdown from '@opengpex/editor/widgets/ActionDropdown';
import ComfyNumberInput from '@opengpex/editor/widgets/ComfyNumberInput';
import FancyTextArea from '@opengpex/editor/widgets/FancyTextArea';
import FunctionTabs from '@opengpex/editor/widgets/FunctionTabs';
import Tooltip from '@opengpex/editor/widgets/Tooltip';
import type { ExposedParam, TextConfig, NumberConfig, PromptConfig, ComboConfig, UserWorkflow, InputSource } from '../protocols';

// ─── Object Info Types ─────────────────────────────────────────────────────────

/** Raw /object_info entry for a single node input */
// type ObjectInfoInputDef = [string | string[], Record<string, unknown>?];

// interface ObjectInfoNode {
//   input?: {
//     required?: Record<string, ObjectInfoInputDef>;
//     optional?: Record<string, ObjectInfoInputDef>;
//   };
// }

// ─── Workflow Selector ─────────────────────────────────────────────────────────

export interface WorkflowSelectorProps {
  workflows: UserWorkflow[];
  activeWorkflow: UserWorkflow | null;
  paramValues: Record<string, unknown>;
  randomSeedPaths: string[];
  /** Whether a frame currently exists (img2img workflows need this) */
  hasFrame: boolean;
  onSelectWorkflow: (wfId: string | null) => void;
  onParamChange: (path: string, value: unknown) => void;
  onToggleRandomSeed: (path: string, isRandom: boolean) => void;
}

export function WorkflowSelector({ workflows, activeWorkflow, paramValues, randomSeedPaths, hasFrame, onSelectWorkflow, onParamChange, onToggleRandomSeed }: WorkflowSelectorProps) {
  // Build dropdown options — disable img2img workflows when no frame exists
  const options = workflows.map(wf => ({
    value: wf.id,
    label: `${wf.name}`,
    description: wf.mode,
    disabled: wf.mode === 'img2img' && !hasFrame,
  }));

  const handleSelect = (value: string) => {
    onSelectWorkflow(value);
  };

  return (
    <div className="flex flex-col gap-2">
      {/* Full-width workflow dropdown */}
      <ActionDropdown
        options={options}
        onSelect={handleSelect}
        trigger={(isOpen) => (
          <div className="flex items-center justify-between w-full px-2.5 py-1.5 rounded-xl bg-[var(--bg-stage)] border border-[var(--border-subtle)] cursor-pointer hover:border-emerald-500/30 transition-colors">
            <div className="flex items-center gap-1.5 flex-1 min-w-0">
              <FileJson size={10} className="text-[var(--text-muted)] shrink-0" />
              <span className="text-[10px] font-bold text-[var(--text-main)] truncate">
                {activeWorkflow?.name || 'Select workflow…'}
              </span>
              {activeWorkflow && (
                <span className={`text-[8px] font-black uppercase tracking-wider px-1.5 py-0.5 rounded-full border shrink-0 ${
                  activeWorkflow.mode === 'img2img'
                    ? 'text-cyan-600 border-cyan-500/30 bg-cyan-500/10'
                    : 'text-amber-600 border-amber-500/30 bg-amber-500/10'
                }`}>
                  {activeWorkflow.mode}
                </span>
              )}
            </div>
            <ChevronDown
              size={10}
              className={`text-[var(--text-muted)] transition-transform duration-200 shrink-0 ${isOpen ? 'rotate-180' : ''}`}
            />
          </div>
        )}
      />

      {/* Exposed params — flat layout, sorted: positive prompt → negative prompt → others */}
      {activeWorkflow && activeWorkflow.exposedParams.length > 0 && (
        <SortedParams
          params={activeWorkflow.exposedParams}
          paramValues={paramValues}
          randomSeedPaths={randomSeedPaths}
          onParamChange={onParamChange}
          onToggleRandomSeed={onToggleRandomSeed}
        />
      )}
    </div>
  );
}

// ─── Sorted Params ─────────────────────────────────────────────────────────────

/**
 * Renders params in sorted order: positive prompt first, negative prompt second, then others.
 */
function SortedParams({ params, paramValues, randomSeedPaths, onParamChange, onToggleRandomSeed }: { params: ExposedParam[]; paramValues: Record<string, unknown>; randomSeedPaths: string[]; onParamChange: (path: string, val: unknown) => void; onToggleRandomSeed: (path: string, isRandom: boolean) => void }) {
  const sorted = useMemo(() => {
    const positivePrompts: ExposedParam[] = [];
    const negativePrompts: ExposedParam[] = [];
    const others: ExposedParam[] = [];

    for (const p of params) {
      if (p.type === 'prompt') {
        const cfg = p.config as PromptConfig;
        if (cfg.sentiment === 'negative') {
          negativePrompts.push(p);
        } else {
          positivePrompts.push(p);
        }
      } else {
        others.push(p);
      }
    }

    return [...positivePrompts, ...negativePrompts, ...others];
  }, [params]);

  return (
    <div className="flex flex-col gap-2">
      {sorted.map(param => {
        const paramPath = `${param.nodeId}.${param.paramName}`;
        return (
          <ExposedParamControl
            key={paramPath}
            param={param}
            value={paramValues[paramPath]}
            isRandomSeed={randomSeedPaths.includes(paramPath)}
            onChange={(val) => onParamChange(paramPath, val)}
            onToggleRandom={(isRandom) => onToggleRandomSeed(paramPath, isRandom)}
          />
        );
      })}
    </div>
  );
}


// ─── Exposed Parameter Control ─────────────────────────────────────────────────

/** Helper: detect if a param represents a seed value */
function isSeedParam(param: ExposedParam): boolean {
  if (param.type !== 'number') return false;
  const inputName = param.paramName.toLowerCase();
  return inputName === 'seed' || inputName.includes('seed');
}

function ExposedParamControl({ param, value, isRandomSeed, onChange, onToggleRandom }: { param: ExposedParam; value: unknown; isRandomSeed: boolean; onChange: (val: unknown) => void; onToggleRandom: (isRandom: boolean) => void }) {
  const displayLabel = param.paramName;

  // Prompt textarea with collapsible behavior
  if (param.type === 'prompt') {
    const cfg = param.config as PromptConfig;
    const strVal = typeof value === 'string' ? value : cfg.default;
    const isNeg = cfg.sentiment === 'negative';
    const promptLabel = param.nodeTitle || (isNeg ? 'Negative Prompt' : 'Positive Prompt');

    return (
      <FancyTextArea
        value={strVal}
        onChange={(v) => onChange(v)}
        label={promptLabel}
        labelClassName={isNeg ? '!text-rose-500/80' : '!text-emerald-500/80'}
        placeholder={cfg.placeholder || 'Describe what you want...'}
        height={isNeg ? 'h-[104px]' : 'h-40'}
        actions={{ collapsible: true, copy: true, delete: true }}
        defaultCollapsed={isNeg}
      />
    );
  }

  // Number input (ComfyNumberInput with +/- buttons)
  if (param.type === 'number') {
    const cfg = param.config as NumberConfig;
    const numVal = typeof value === 'number' ? value : cfg.default;
    const isSeed = isSeedParam(param);

    return (
      <div className="flex flex-col gap-0.5">
        <div className="flex items-center gap-1.5 w-full">
          <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight w-[72px] shrink-0 truncate" title={`${param.nodeClass}.${param.paramName}`}>
            {displayLabel}
          </span>
          <div className="flex-1 min-w-0">
            <ComfyNumberInput
              value={numVal}
              onChange={(v: number) => onChange(v)}
              decimals={cfg.decimals}
            />
          </div>
          {isSeed && (
            <Tooltip align="end" content={isRandomSeed ? 'Random seed (click to fix)' : 'Fixed seed (click to randomize)'} position="bottom">
              <button
                onClick={() => onToggleRandom(!isRandomSeed)}
                className={`flex items-center justify-center w-[26px] h-[26px] rounded-lg border transition-all focus:outline-none shrink-0 ${
                  isRandomSeed
                    ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-600 dark:text-emerald-400'
                    : 'bg-[var(--bg-stage)] border-[var(--border-subtle)] text-[var(--text-muted)] hover:border-emerald-500/30 hover:text-emerald-500'
                }`}
              >
                <Dices size={10} />
              </button>
            </Tooltip>
          )}
        </div>
        {isSeed && isRandomSeed && (
          <span className="text-[8px] font-bold text-emerald-600 dark:text-emerald-400 text-right pr-1 mt-1 -mb-1">
            New random seed on each run
          </span>
        )}
      </div>
    );
  }

  // Combo dropdown (select with options, fallback to text when options empty)
  if (param.type === 'combo') {
    const cfg = param.config as ComboConfig;
    const strVal = typeof value === 'string' ? value : cfg.default;

    // Fallback to text input when options not yet synced
    if (cfg.options.length === 0) {
      return (
        <div className="flex items-center gap-1.5 w-full">
          <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight w-[72px] shrink-0 truncate" title={`${param.nodeClass}.${param.paramName}`}>
            {displayLabel}
          </span>
          <input
            type="text"
            value={strVal}
            onChange={(e) => onChange(e.target.value)}
            placeholder={`Enter ${param.paramName}`}
            className="flex-1 h-[26px] bg-[var(--bg-stage)] border border-[var(--border-subtle)] rounded-lg px-2 text-[10px] font-black text-[var(--text-main)] tabular-nums focus:outline-none focus:border-emerald-500/50"
          />
        </div>
      );
    }

    const comboOptions = cfg.options.map(opt => ({
      value: opt,
      label: opt,
      highlighted: opt === strVal,
    }));

    return (
      <div className="flex items-center gap-1.5 w-full">
        <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight w-[72px] shrink-0 truncate" title={`${param.nodeClass}.${param.paramName}`}>
          {displayLabel}
        </span>
        <div className="flex-1 min-w-0 overflow-hidden">
          <ActionDropdown
            className="w-full"
            direction="up"
            options={comboOptions}
            onSelect={(val) => onChange(val)}
            matchTriggerWidth
            maxVisibleItems={15}
            maxListHeight="180px"
            trigger={(isOpen) => (
              <div className="flex items-center justify-between w-full h-[26px] bg-[var(--bg-stage)] border border-[var(--border-subtle)] rounded-lg px-2 cursor-pointer hover:border-emerald-500/30 transition-colors">
                <span className="text-[10px] font-black text-[var(--text-main)] truncate flex-1 min-w-0">
                  {strVal}
                </span>
                <ChevronDown
                  size={10}
                  className={`text-[var(--text-muted)] transition-transform duration-200 shrink-0 ml-1 ${isOpen ? 'rotate-180' : ''}`}
                />
              </div>
            )}
          />
        </div>
      </div>
    );
  }

  // Text input (full-width)
  if (param.type === 'text') {
    const cfg = param.config as TextConfig;
    const strVal = typeof value === 'string' ? value : cfg.default;

    if (cfg.multiline) {
      return (
        <FancyTextArea
          value={strVal}
          onChange={(v) => onChange(v)}
          label={displayLabel}
          placeholder={cfg.placeholder || ''}
          height="h-24"
        />
      );
    }

    return (
      <div className="flex items-center gap-1.5 w-full">
        <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight w-[72px] shrink-0 truncate" title={`${param.nodeClass}.${param.paramName}`}>
          {displayLabel}
        </span>
        <input
          type="text"
          value={strVal}
          onChange={(e) => onChange(e.target.value)}
          placeholder={cfg.placeholder || ''}
          className="flex-1 h-[26px] bg-[var(--bg-stage)] border border-[var(--border-subtle)] rounded-lg px-2 text-[10px] font-black text-[var(--text-main)] tabular-nums focus:outline-none focus:border-emerald-500/50"
        />
      </div>
    );
  }

  return null;
}

// ─── Input Source Selector ─────────────────────────────────────────────────────

export interface InputSourceSelectorProps {
  inputSource: InputSource;
  /**
   * Whether a frame currently exists. Kept in the props contract because both
   * hosts pass it, but no longer consumed by the renderer: the readiness
   * status banner it used to feed was removed in favor of per-tab tooltips.
   */
  hasFrame: boolean;
  disabled?: boolean;
  onChangeSource: (src: InputSource) => void;
  /**
   * Whether the host drawer can actually consume the 'selection-mask' source.
   * Defaults to false so a host that has no mask-upload wiring (AIBridge's
   * edit API) never sees the option at all; only hosts whose runtime uploads
   * a selection mask and injects it into the workflow's mask node opt in.
   */
  allowSelection?: boolean;
  /** Whether the active frame currently carries a non-empty selection. */
  hasSelection?: boolean;
  /**
   * Whether the active workflow contains a mask node the selection can be
   * injected into. Defaults to true; false is honest — the runtime skips the
   * mask upload entirely when the workflow has no LoadImageMask node, so the
   * selection would silently do nothing.
   */
  workflowHasMaskNode?: boolean;
  /**
   * AIBridge-side capability warning: the active endpoint's provider cannot
   * accept an inpainting mask, so a selection-mask run is doomed before it
   * starts. Rendered as a second amber line while the Selection source is
   * active; ComfyBridge callers omit it and keep the hint behavior untouched.
   */
  providerLacksMaskWarning?: string;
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
export function InputSourceSelector({ inputSource, disabled, onChangeSource, allowSelection = false, hasSelection = false, workflowHasMaskNode = true, providerLacksMaskWarning }: InputSourceSelectorProps) {
  const options = [
    { value: 'active-layer' as InputSource, label: 'Layer', icon: <Layers size={10} />, tooltip: 'from active layer', tooltipAlign: 'start' as const, tooltipPosition: 'bottom' as const },
    { value: 'merged-frame' as InputSource, label: 'Frame', icon: <Frame size={10} />, tooltip: 'from whole frame', tooltipAlign: 'center' as const, tooltipPosition: 'bottom' as const },
    // The selection segment is capability-gated: only hosts whose runtime
    // uploads a selection mask into the workflow's mask node may show it.
    // Without a live selection it stays disabled, because running with it
    // would just fail with the same "no selection" error the runtime raises.
    ...(allowSelection
      ? [{ value: 'selection-mask' as InputSource, label: 'Selection', icon: <Lasso size={10} />, tooltip: 'Active layer + selection as mask', tooltipAlign: 'end' as const, tooltipPosition: 'bottom' as const, disabled: !hasSelection }]
      : []),
  ];

  const hint = resolveInputSourceHint(inputSource, hasSelection, workflowHasMaskNode);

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

      {/* Host capability warning (AIBridge only): the Selection source is
          active but the endpoint's provider has no mask support, so the run
          would fail with the same message the runtime guard raises. Rendered
          with the hint's warning styling; both lines can coexist (no
          selection yet + incapable provider), stacking compactly. */}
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
