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

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  useEditorServices,
  useEditorState,
  usePluginCommands,
  usePluginConfig,
  usePluginSelfConfig,
} from "@opengpex/editor/core/context";
import { isPresetOwned } from "@opengpex/editor/core/layer/amask";
import {
  getFilterChain,
  isPresetOwnedFilter,
} from "@opengpex/editor/core/layer/filters";
import { useDragEditGesture } from "@opengpex/editor/widgets/hooks/useDragEditGesture";
import {
  appendCustomGradePreset,
  DEFAULT_PRESET_TIER,
  extractLookFiltersFromChain,
  extractPresetChainFromMasks,
  findSelectedPresetId,
  presetApplyStrength,
  resolvePresetChain,
  tierToStrength,
  type GradePreset,
  type PresetChainEntry,
  type PresetFilterEntry,
  type PresetStrengthTier,
} from "@opengpex/editor/plugins/base/drawers/PresetsDrawer/presets/preset-chain";
import {
  buildPresetEnvelope,
  parseImportedPresetEnvelope,
  presetFileName,
} from "@opengpex/editor/plugins/base/drawers/PresetsDrawer/presets/preset-io";
import { GRADE_PRESETS } from "@opengpex/editor/plugins/base/drawers/PresetsDrawer/presets/preset-data";
import {
  baselineCaptureLayers,
  captureThumbSource,
  renderPresetLookThumb,
  thumbCaptureScale,
  type ThumbSource,
} from "@opengpex/editor/plugins/base/drawers/PresetsDrawer/presets/preview";
import type { PresetsDrawerCommandsMap } from "./commands.d";
import type { LegacyAdjustmentsConfig, PresetsDrawerConfig } from "./protocols";
import * as P from "./protocols";
import { mergeMigratedCustomPresets } from "./migration";
import {
  summarizeFilterInstance,
  summarizeMask,
  type AdjustmentDetailRow,
  type FilterDetailRow,
} from "./panels/details-rows";

/**
 * Capture readiness retries: the engine's WebGPU surface comes up shortly
 * after a page reload, so a failed first capture is retried on a short fixed
 * backoff instead of failing silently for the session.
 */
const CAPTURE_RETRY_ATTEMPTS = 10;
const CAPTURE_RETRY_DELAY_MS = 250;

/** Base name for freshly saved custom looks. */
const CUSTOM_PRESET_BASE_NAME = "Custom Look";

export type PresetsDrawerTab = "presets" | "details";

/**
 * Collision-aware default name for a new custom look, mirroring the layer
 * factory's copy-naming convention: the bare base name when free, otherwise
 * `"<base> N+1"` where N is the highest existing suffix.
 */
function nextCustomPresetName(existing: GradePreset[]): string {
  const names = existing.map((p) => p.name);
  if (!names.includes(CUSTOM_PRESET_BASE_NAME)) return CUSTOM_PRESET_BASE_NAME;
  const escapedBase = CUSTOM_PRESET_BASE_NAME.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`^${escapedBase}\\s+(\\d+)$`);
  let maxNumber = 1;
  for (const name of names) {
    const match = name.match(pattern);
    if (match) {
      const num = parseInt(match[1], 10);
      if (num > maxNumber) maxNumber = num;
    }
  }
  return `${CUSTOM_PRESET_BASE_NAME} ${maxNumber + 1}`;
}

/**
 * State, side effects, and handlers for `PresetsDrawerComponent`.
 * Keeps the component file focused purely on layout and rendering.
 */
export function usePresetsDrawer() {
  const {
    beginLookEditCmd,
    applyLookCmd,
    updateLookCmd,
    resetLookCmd,
  } = usePluginCommands<PresetsDrawerCommandsMap>();
  const { activeLayer, activeFrame } = useEditorState();
  const { pixels, actions } = useEditorServices();
  const gesture = useDragEditGesture(beginLookEditCmd);
  const [selfConfig, setSelfConfig] = usePluginSelfConfig<PresetsDrawerConfig>();
  const [legacyAdjustmentsConfig] = usePluginConfig<LegacyAdjustmentsConfig>(P.ADJUSTMENTS_DRAWER_UID);

  const customPresets = useMemo(
    () => selfConfig?.customFilterPresets ?? [],
    [selfConfig?.customFilterPresets],
  );

  // One-shot custom-preset ownership migration from the legacy AdjustmentDrawer
  // config. Writes the merged list first, then marks migration done.
  const migrationDone = selfConfig?.migratedCustomPresets === true;
  useEffect(() => {
    if (migrationDone) return;
    const legacy = legacyAdjustmentsConfig?.customFilterPresets ?? [];
    const merged = mergeMigratedCustomPresets(customPresets, legacy);
    if (merged !== customPresets) {
      setSelfConfig({ customFilterPresets: merged });
    }
    setSelfConfig({ migratedCustomPresets: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [migrationDone]);

  const [tab, setTab] = useState<PresetsDrawerTab>("presets");
  const [tier, setTier] = useState<PresetStrengthTier>(DEFAULT_PRESET_TIER);
  const [activePresetId, setActivePresetId] = useState<string | null>(null);
  const [thumbSource, setThumbSource] = useState<ThumbSource | null>(null);
  const canvasesRef = useRef<Map<string, HTMLCanvasElement>>(new Map());

  const registerCanvas = useCallback((id: string, el: HTMLCanvasElement | null) => {
    if (el) canvasesRef.current.set(id, el);
    else canvasesRef.current.delete(id);
  }, []);

  const hostLayer = useMemo(() => {
    if (!activeFrame || !activeLayer) return undefined;
    return activeFrame.layers.byId[activeLayer.hostId ?? activeLayer.id] ?? activeLayer;
  }, [activeFrame, activeLayer]);

  const [saveDraft, setSaveDraft] = useState<string | null>(null);

  const extractCurrentLook = useCallback(() => {
    const chain = extractPresetChainFromMasks(activeLayer?.adjustMasks);
    const filters = hostLayer ? extractLookFiltersFromChain(getFilterChain(hostLayer)) : null;
    if (!chain && !filters) return null;
    return { chain: chain ?? [], filters: filters ?? [] };
  }, [activeLayer, hostLayer]);

  const saveDisabled = extractCurrentLook() === null;

  const openSaveInput = useCallback(() => {
    if (saveDisabled) return;
    setSaveDraft(nextCustomPresetName(customPresets));
  }, [saveDisabled, customPresets]);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [importDraft, setImportDraft] = useState<{
    chain: PresetChainEntry[];
    filters?: PresetFilterEntry[];
  } | null>(null);
  const [importError, setImportError] = useState<string | null>(null);

  const commitSaveInput = useCallback(() => {
    if (saveDraft === null) return;
    const name = saveDraft.trim();
    setSaveDraft(null);
    if (!name) return;
    const extracted = extractCurrentLook();
    const wasImported = importDraft !== null;
    const look = importDraft ?? (extracted ? { chain: extracted.chain, filters: extracted.filters } : null);
    setImportDraft(null);
    setImportError(null);
    if (!look) return;
    if (wasImported) actions.notifyHUD("Preset imported", "success");
    const id = `fp_${Date.now().toString(36)}`;
    const preset: GradePreset = {
      id,
      nameKey: `presets.custom.${id}`,
      name,
      group: "custom",
      origin: look.filters && look.filters.length > 0 ? "look" : "grading",
      chain: look.chain,
      ...(look.filters && look.filters.length > 0 ? { filters: look.filters } : {}),
    };
    setSelfConfig({ customFilterPresets: appendCustomGradePreset(customPresets, preset) });
  }, [saveDraft, extractCurrentLook, customPresets, setSelfConfig, importDraft, actions]);

  const cancelSaveInput = useCallback(() => {
    setSaveDraft(null);
    setImportDraft(null);
    setImportError(null);
  }, []);

  const exportCurrentLook = useCallback(() => {
    const look = extractCurrentLook();
    if (!look) return;
    const name = nextCustomPresetName(customPresets);
    const json = buildPresetEnvelope(name, look.chain, look.filters.length ? look.filters : undefined);
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = presetFileName(name);
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  }, [extractCurrentLook, customPresets]);

  const openImportPicker = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const handleImportFile = useCallback(
    async (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      event.target.value = "";
      if (!file) return;
      let parsed: ReturnType<typeof parseImportedPresetEnvelope>;
      try {
        parsed = parseImportedPresetEnvelope(await file.text());
      } catch {
        setImportError("Could not read the selected file");
        actions.notifyHUD("Could not read the selected file", "error");
        return;
      }
      if (!parsed.ok) {
        setImportError(parsed.error);
        actions.notifyHUD(parsed.error, "error");
        return;
      }
      setImportError(null);
      setImportDraft({ chain: parsed.chain, filters: parsed.filters });
      setSaveDraft(parsed.name || nextCustomPresetName(customPresets));
    },
    [customPresets, actions],
  );

  const deleteCustomPreset = useCallback(
    (id: string) => {
      setSelfConfig({ customFilterPresets: customPresets.filter((p) => p.id !== id) });
    },
    [customPresets, setSelfConfig],
  );

  const renameCustomPreset = useCallback(
    (id: string, name: string) => {
      setSelfConfig({
        customFilterPresets: customPresets.map((p) => (p.id === id ? { ...p, name } : p)),
      });
    },
    [customPresets, setSelfConfig],
  );

  const masks = activeLayer?.adjustMasks;
  const hostFilters = useMemo(
    () => (hostLayer ? getFilterChain(hostLayer) : []),
    [hostLayer],
  );
  const allPresets = useMemo(() => [...GRADE_PRESETS, ...customPresets], [customPresets]);
  const selectedId = useMemo(() => {
    const id =
      findSelectedPresetId(masks) ??
      hostFilters.find((f) => f.origin === "preset")?.fromPreset ??
      null;
    return id !== null && allPresets.some((p) => p.id === id) ? id : null;
  }, [masks, hostFilters, allPresets]);

  const hasPresetLook = (masks ?? []).some(isPresetOwned) || hostFilters.some(isPresetOwnedFilter);
  const appliedPresetName = useMemo(
    () => allPresets.find((p) => p.id === selectedId)?.name ?? "Look",
    [allPresets, selectedId],
  );

  const handleResetLook = useCallback(() => {
    if (!activeLayer) return;
    gesture.begin();
    resetLookCmd?.execute();
    gesture.end();
  }, [activeLayer, gesture, resetLookCmd]);

  const activeFrameId = activeFrame?.id;
  const activeFrameW = activeFrame?.canvas.w ?? 0;
  const activeFrameH = activeFrame?.canvas.h ?? 0;
  const grainScale = activeFrame ? thumbCaptureScale(activeFrame) : 1;
  const activeFrameRef = useRef(activeFrame);
  useEffect(() => {
    activeFrameRef.current = activeFrame;
  }, [activeFrame]);

  // One baseline-locked capture keyed on primitive identities so zoom/pan
  // object-reference churn never re-captures or re-grades the preset wall.
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const frame = activeFrameRef.current;
    if (!frame || !activeFrameId) return;
    const layers = baselineCaptureLayers(frame, activeLayer?.id);
    const attempt = (remaining: number) => {
      const current = activeFrameRef.current;
      if (!current) return;
      captureThumbSource(current, (f, opts) => pixels.render.capture(f, opts), layers)
        .then((source) => {
          if (cancelled) return;
          if (source) {
            setThumbSource(source);
          } else if (remaining > 0) {
            timer = setTimeout(() => attempt(remaining - 1), CAPTURE_RETRY_DELAY_MS);
          }
        })
        .catch(() => {
          if (cancelled) return;
          if (remaining > 0) {
            timer = setTimeout(() => attempt(remaining - 1), CAPTURE_RETRY_DELAY_MS);
          }
        });
    };
    attempt(CAPTURE_RETRY_ATTEMPTS);
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [activeFrameId, activeFrameW, activeFrameH, pixels, activeLayer?.id]);

  // Grade every card canvas from the shared base at full authored strength.
  useEffect(() => {
    if (!thumbSource) return;
    for (const preset of allPresets) {
      const el = canvasesRef.current.get(preset.id);
      if (!el) continue;
      renderPresetLookThumb(
        thumbSource.canvas,
        el,
        resolvePresetChain(preset),
        preset.filters,
        thumbSource.colorSpace,
        grainScale,
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [thumbSource, customPresets, grainScale]);

  const handleSelect = useCallback(
    (preset: GradePreset) => {
      if (!activeLayer) return;
      const isReset = selectedId === preset.id;
      gesture.begin();
      if (isReset) {
        applyLookCmd?.execute({ presetId: "none", strength: 1 });
        setActivePresetId(null);
      } else {
        const strength = presetApplyStrength(preset, tier);
        applyLookCmd?.execute({ presetId: preset.id, strength });
        setActivePresetId(preset.id);
      }
      gesture.end();
    },
    [activeLayer, selectedId, tier, gesture, applyLookCmd],
  );

  const handleTierChange = useCallback(
    (next: PresetStrengthTier) => {
      setTier(next);
      if (!activeLayer || !activePresetId) return;
      const activeIsCustom = allPresets.find((p) => p.id === activePresetId)?.group === "custom";
      if (activeIsCustom) return;
      updateLookCmd?.execute({ presetId: activePresetId, strength: tierToStrength(next) });
    },
    [activeLayer, activePresetId, allPresets, updateLookCmd],
  );

  const detailRows: AdjustmentDetailRow[] = (masks ?? []).map((mask) => {
    const { categoryLabel, summary } = summarizeMask(mask);
    return {
      maskId: mask.id,
      categoryLabel,
      summary,
      disabled: mask.enabled === false,
    };
  });

  const filterDetailRows: FilterDetailRow[] = hostFilters.map((instance) => {
    const { categoryLabel, summary } = summarizeFilterInstance(instance);
    return {
      instanceId: instance.id,
      categoryLabel,
      summary,
      disabled: instance.enabled === false,
    };
  });

  const lookPresets = useMemo(
    () => GRADE_PRESETS.filter((p) => p.origin === "look"),
    [],
  );

  return {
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
  };
}
