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

/**
 * PresetsDrawer — the ONE preset library of the editor.
 *
 * Pure presentation shell backed by `usePresetsDrawer` (`./hooks.ts`):
 * - "Presets": cross-domain Looks, built-in grade groups, and custom looks
 *   with a 3-tier strength strip.
 * - "Details": active layer adjustment masks + host filter instances, plus
 *   Save as Preset / Export / Import.
 */

import React from "react";
import { Download, RotateCcw as ResetIcon, Upload } from "lucide-react";
import {
  PRESET_STRENGTH_TIERS,
  type GradePreset,
  type GradePresetGroup,
} from "@opengpex/editor/plugins/base/drawers/PresetsDrawer/presets/preset-chain";
import {
  GRADE_PRESETS,
  GRADE_PRESET_GROUP_LABELS,
  GRADE_PRESET_GROUP_ORDER,
} from "@opengpex/editor/plugins/base/drawers/PresetsDrawer/presets/preset-data";
import FunctionTabs from "@opengpex/editor/widgets/FunctionTabs";
import FancyButton from "@opengpex/editor/widgets/FancyButton";
import ActionButton from "@opengpex/editor/widgets/ActionButton";
import { DrawerHeader } from "@opengpex/editor/workspace/components/drawer/DrawerPanel";
import { usePresetsDrawer, type PresetsDrawerTab } from "./hooks";
import { LookLibraryIcon } from "./icon";
import { SavePreset } from "./panels/SavePreset";
import { PresetCard } from "./panels/PresetCard";

/** Section label above the cross-domain look cards. */
const LOOKS_SECTION_LABEL = "Looks";

/** Fixed height both tab bodies share so switching tabs never resizes the panel. */
const TAB_BODY_HEIGHT_CLASS = "h-[360px]";

export function PresetsDrawerComponent() {
  const {
    tab,
    setTab,
    tier,
    handleTierChange,
    customPresets,
    lookPresets,
    thumbSource,
    selectedId,
    hasPresetLook,
    appliedPresetName,
    registerCanvas,
    handleSelect,
    handleResetLook,
    detailRows,
    filterDetailRows,
    saveDraft,
    setSaveDraft,
    saveDisabled,
    openSaveInput,
    commitSaveInput,
    cancelSaveInput,
    exportCurrentLook,
    fileInputRef,
    openImportPicker,
    handleImportFile,
    importError,
    deleteCustomPreset,
    renameCustomPreset,
  } = usePresetsDrawer();

  const renderGrid = (presets: GradePreset[], isCustom: boolean) => (
    <div className="grid grid-cols-2 gap-1">
      {presets.map((preset) => (
        <PresetCard
          key={preset.id}
          preset={preset}
          selected={selectedId === preset.id}
          pending={!thumbSource}
          onSelect={handleSelect}
          registerCanvas={registerCanvas}
          onDelete={isCustom ? deleteCustomPreset : undefined}
          onRename={isCustom ? renameCustomPreset : undefined}
        />
      ))}
    </div>
  );

  const tabOptions = [
    { label: "Presets", value: "presets" as PresetsDrawerTab },
    { label: "Details", value: "details" as PresetsDrawerTab },
  ];

  return (
    <div className="flex flex-col gap-2 px-2 pt-1 pb-1 min-h-0">
      <DrawerHeader
        icon={<LookLibraryIcon size={18} className="text-indigo-600 dark:text-indigo-400" />}
        title={
          <span className="text-[10px] font-black uppercase tracking-[0.15em] text-[var(--text-muted)]">
            {`Presets (${GRADE_PRESETS.length + customPresets.length})`}
          </span>
        }
        actions={
          <ActionButton
            icon={<ResetIcon size={12} />}
            tooltip={`Reset ${appliedPresetName}`}
            tooltipPosition="bottom"
            tooltipAlign="end"
            onClick={handleResetLook}
            disabled={!hasPresetLook}
            variant="glass"
            size="sm"
          />
        }
      />

      <FunctionTabs
        options={tabOptions}
        value={tab}
        onChange={(next) => setTab(next)}
        size="sm"
      />

      {/* Both tab bodies stay mounted so tab switches preserve graded canvases. */}
      <div className={`${TAB_BODY_HEIGHT_CLASS} ${tab === "presets" ? "flex flex-col gap-1.5 min-h-0" : "hidden"}`}>
        <div className="flex flex-col gap-1.5 min-h-0 flex-1 overflow-y-auto overflow-x-hidden custom-scrollbar">
          {lookPresets.length > 0 && (
            <div className="flex flex-col gap-1">
              <span className="text-[8px] font-black tracking-widest uppercase text-[var(--text-muted)]">
                {LOOKS_SECTION_LABEL}
              </span>
              {renderGrid(lookPresets, false)}
            </div>
          )}
          {GRADE_PRESET_GROUP_ORDER.map((group: GradePresetGroup) => {
            const presets = GRADE_PRESETS.filter((p) => p.group === group && p.origin !== "look");
            if (presets.length === 0) return null;
            return (
              <div key={group} className="flex flex-col gap-1">
                <span className="text-[8px] font-black tracking-widest uppercase text-[var(--text-muted)]">
                  {GRADE_PRESET_GROUP_LABELS[group]}
                </span>
                {renderGrid(presets, false)}
              </div>
            );
          })}
          {customPresets.length > 0 && (
            <div className="flex flex-col gap-1">
              <span className="text-[8px] font-black tracking-widest uppercase text-[var(--text-muted)]">
                {GRADE_PRESET_GROUP_LABELS.custom}
              </span>
              {renderGrid(customPresets, true)}
            </div>
          )}
        </div>

        <div className="flex items-center gap-1 pt-0.5 shrink-0">
          <div
            role="radiogroup"
            aria-label="Preset strength"
            className="flex flex-1 p-0.5 gap-0.5 rounded-lg border border-zinc-200 dark:border-white/5 bg-zinc-100/80 dark:bg-black/20 shadow-inner"
          >
            {PRESET_STRENGTH_TIERS.map((def) => {
              const active = def.key === tier;
              return (
                <button
                  key={def.key}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => handleTierChange(def.key)}
                  title={`${def.label} strength`}
                  className={`flex-1 h-5 rounded-md text-[9px] font-black tracking-tight transition-colors outline-none focus:outline-none focus-visible:outline-none ${
                    active
                      ? "bg-white dark:bg-zinc-700 shadow-sm text-[var(--text-main)]"
                      : "hover:bg-white/40 dark:hover:bg-white/5 text-[var(--text-muted)] hover:text-[var(--text-main)]"
                  }`}
                >
                  {def.label}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Details tab: applied adjustment masks + host filters + save/IO controls. */}
      <div className={`${TAB_BODY_HEIGHT_CLASS} ${tab === "details" ? "flex flex-col gap-1.5 min-h-0" : "hidden"}`}>
        <div className="flex flex-col gap-1.5 min-h-0 flex-1 overflow-y-auto custom-scrollbar">
          {detailRows.length === 0 && filterDetailRows.length === 0 ? (
            <span className="py-3 text-center text-[9px] font-bold tracking-tight text-[var(--text-muted)] select-none">
              No adjustments
            </span>
          ) : (
            <ol className="flex flex-col gap-0.5">
              {detailRows.length > 0 && (
                <li className="pt-0.5">
                  <span className="text-[8px] font-black tracking-widest uppercase text-[var(--text-muted)] select-none">
                    Adjustments
                  </span>
                </li>
              )}
              {detailRows.map((row) => (
                <li
                  key={row.maskId}
                  className="flex items-baseline gap-1.5 px-1.5 py-1 rounded-md bg-zinc-100/60 dark:bg-white/[0.03]"
                >
                  <span className="text-[9px] font-black tracking-tight text-[var(--text-main)] shrink-0">
                    {row.categoryLabel}
                    {row.disabled ? " (off)" : ""}
                  </span>
                  {row.summary && (
                    <span className="text-[9px] font-bold tracking-tight text-[var(--text-muted)] truncate">
                      {row.summary}
                    </span>
                  )}
                </li>
              ))}
              {filterDetailRows.length > 0 && (
                <li className="pt-1">
                  <span className="text-[8px] font-black tracking-widest uppercase text-[var(--text-muted)] select-none">
                    Filters
                  </span>
                </li>
              )}
              {filterDetailRows.map((row) => (
                <li
                  key={row.instanceId}
                  className="flex items-baseline gap-1.5 px-1.5 py-1 rounded-md bg-zinc-100/60 dark:bg-white/[0.03]"
                >
                  <span className="text-[9px] font-black tracking-tight text-[var(--text-main)] shrink-0">
                    {row.categoryLabel}
                    {row.disabled ? " (off)" : ""}
                  </span>
                  {row.summary && (
                    <span className="text-[9px] font-bold tracking-tight text-[var(--text-muted)] truncate">
                      {row.summary}
                    </span>
                  )}
                </li>
              ))}
            </ol>
          )}

          {saveDraft === null ? (
            <>
              <div className="flex items-center gap-1 w-full mt-auto pt-1.5 shrink-0">
                <FancyButton
                  variant="indigo"
                  subtle
                  shape="rect"
                  size="xs"
                  onClick={openSaveInput}
                  disabled={saveDisabled}
                  className="h-5 flex-1 min-w-0"
                >
                  Save as Preset
                </FancyButton>
                <FancyButton
                  variant="indigo"
                  subtle
                  shape="rect"
                  size="xs"
                  onClick={exportCurrentLook}
                  disabled={saveDisabled}
                  className="h-5 shrink-0"
                >
                  <span className="flex items-center gap-0.5">
                    <Download size={9} strokeWidth={2.5} />
                    Export
                  </span>
                </FancyButton>
                <FancyButton
                  variant="indigo"
                  subtle
                  shape="rect"
                  size="xs"
                  onClick={openImportPicker}
                  className="h-5 shrink-0"
                >
                  <span className="flex items-center gap-0.5">
                    <Upload size={9} strokeWidth={2.5} />
                    Import
                  </span>
                </FancyButton>
              </div>
              {importError && (
                <span className="text-[9px] font-bold tracking-tight text-red-600 dark:text-red-400 shrink-0 select-none">
                  {importError}
                </span>
              )}
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,application/json"
                onChange={handleImportFile}
                className="hidden"
                aria-hidden="true"
                tabIndex={-1}
              />
            </>
          ) : (
            <SavePreset
              value={saveDraft}
              onChange={setSaveDraft}
              onCommit={commitSaveInput}
              onCancel={cancelSaveInput}
            />
          )}
        </div>
      </div>
    </div>
  );
}
