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

import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import { useEditorServices, usePluginConfig, usePluginSelfConfig, usePluginSignals } from '@opengpex/editor/core/context';
import { ColorOptionsAPI } from '@opengpex/editor/plugins/base/options/ColorOptions/protocols';
import { ActiveCraft, CraftDrawerConfig } from '../../protocols';
import { fromHex, convertColorGamut, WORKING_GAMUT, type ColorValue } from '@opengpex/editor/core/engine/color';
import { CraftDrawerSignalsMap } from '../../commands.d';
import { migrateLegacyPresets } from '@opengpex/editor/core/brush/library';
import { BUILTIN_BRUSHES } from '@opengpex/editor/core/brush/builtins';
import {
  effectiveTip,
  libraryToolForCraft,
  tunedFromCraftKeys,
  craftKeysFromDefinition,
  craftKeysFromTuned,
  buildDefinitionFromCraftKeys,
  isDefinitionModified,
} from '../../utils/brushKeyMap';

type SetSelfConfig = (patch: Partial<CraftDrawerConfig>) => void;

// ─── useBrushPanel ─────────────────────────────────────────────────────────────

/**
 * useBrushPanel: Semantic Hook for BrushPanel brush attribute panel
 *
 * Provides ability to read and write brush parameters.
 * Parameters are stored in pluginConfig['opengpex.drawers.craft_drawer'].
 */
export function useBrushPanel() {
  const { activeCraftSignal } = usePluginSignals<CraftDrawerSignalsMap>();
  const { actions, brushes } = useEditorServices();
  const [selfConfig, setSelfConfig] = usePluginSelfConfig<CraftDrawerConfig>();

  // One-time legacy preset → brush library migration (idempotent, flag-guarded).
  useBrushMigration(selfConfig, setSelfConfig);

  const activeCraft = (activeCraftSignal?.value ?? null) as ActiveCraft;
  const isEraser = activeCraft === 'eraser' || activeCraft === 'restore';

  const brushSize = selfConfig.brushSize ?? 12;
  const brushOpacity = selfConfig.brushOpacity ?? 100;
  const brushHardness = selfConfig.brushHardness ?? 80;
  // Eraser edge AA (panel keeps it two-way bound to hardness: AA on ⇒ 100).
  const eraserAntiAliased = selfConfig.eraserAntiAliased ?? true;
  // Brush edge AA (mirror of eraserAntiAliased; opposite hardness binding — see
  // CraftDrawerConfig.brushAntiAliased).
  const brushAntiAliased = selfConfig.brushAntiAliased ?? true;

  // Reads brush color (from pendingColor of ColorOptions).
  // PHASE 1 BRIDGE: brush colour stays a hex string (brush wide-gamut is out of
  // scope), so read `.hex` and wrap writes in fromHex.
  const [colorConfig] = usePluginConfig<{ pendingColor?: ColorValue }>(ColorOptionsAPI.configKey);
  const brushColor = colorConfig?.pendingColor?.hex || '#FFFFFF';

  // Engine mode of the ACTIVE brush in THIS posture's memory slot: a bitmap
  // tip (dab engine) fixes the tip shape to the registered texture, so the
  // Tip Shape sliders grey out (Batch 3b).
  const activeBrushIsBitmapTip = brushes.resolveActiveBrushForTool(
    isEraser ? 'eraser' : 'brush',
  )?.tip.kind === 'bitmap';

  // Every slider/flag write flows through this single channel: it applies the
  // patch AND upserts the tuned entry for the active brush in the SAME
  // setSelfConfig (atomic). The tuned entry is the brush's own memory —
  // picking it again later restores these values (LayerEffects "params live
  // on the instance" semantics).
  const writeBrushKeys = useCallback(
    (patch: Partial<CraftDrawerConfig>) => {
      // Sliders stay in the craft config (UI dial state); the tuned snapshot
      // (the active brush's own memory) is a service ledger entry.
      const activeId = brushes.getActiveBrushId(libraryToolForCraft(activeCraft));
      setSelfConfig(patch);
      if (activeId) {
        brushes.setTunedEntry(activeId, tunedFromCraftKeys({
          ...selfConfig,
          ...patch,
        } as CraftDrawerConfig));
      }
    },
    [setSelfConfig, selfConfig, activeCraft, brushes],
  );

  const updateBrushParam = useCallback(
    (key: string, value: number) => {
      writeBrushKeys({ [key]: value } as Partial<CraftDrawerConfig>);
    },
    [writeBrushKeys]
  );

  const updateBrushColor = useCallback(
    (color: string) => {
      // The string-API bridge enters as sRGB; persist the WORKING_GAMUT storage
      // form like every other `pendingColor` writer.
      actions.updatePluginConfig(ColorOptionsAPI.configKey, {
        pendingColor: convertColorGamut(fromHex(color), WORKING_GAMUT),
      });
    },
    [actions]
  );

  // AA writes sync BOTH keys: pick seeds them together, the tuned snapshot
  // reads the brush key first, and the modified-dot diff only watches the
  // brush key — writing just one key would strand the other posture's AA
  // (and silently drop the tuned capture for eraser toggles).
  const updateEraserAntiAliased = useCallback(
    (antiAliased: boolean) => {
      writeBrushKeys({ eraserAntiAliased: antiAliased, brushAntiAliased: antiAliased });
    },
    [writeBrushKeys]
  );

  const updateBrushAntiAliased = useCallback(
    (antiAliased: boolean) => {
      writeBrushKeys({ brushAntiAliased: antiAliased, eraserAntiAliased: antiAliased });
    },
    [writeBrushKeys]
  );

  const updateBrushFlag = useCallback(
    (key: 'brushPressureOpacity' | 'brushVelocity' | 'brushTipFollow', value: boolean) => {
      writeBrushKeys({ [key]: value });
    },
    [writeBrushKeys]
  );

  return useMemo(() => ({
    brushSize,
    brushOpacity,
    brushHardness,
    brushColor,
    isEraser,
    eraserAntiAliased,
    brushAntiAliased,
    updateBrushParam,
    updateBrushColor,
    updateEraserAntiAliased,
    updateBrushAntiAliased,
    brushStabilizer: selfConfig.brushStabilizer ?? 0,
    brushPressureOpacity: selfConfig.brushPressureOpacity === true,
    brushTaper: selfConfig.brushTaper ?? 0,
    brushTaperStart: selfConfig.brushTaperStart ?? selfConfig.brushTaper ?? 0,
    brushTaperEnd: selfConfig.brushTaperEnd ?? selfConfig.brushTaper ?? 0,
    brushVelocity: selfConfig.brushVelocity === true,
    activeBrushIsBitmapTip,
    // Finite-checked (not just nullish): a NaN that slipped into the persisted
    // config must never reach the range inputs — React crashes on
    // `value={NaN}`, and `?? fallback` passes NaN through untouched.
    brushTipRoundness: typeof selfConfig.brushTipRoundness === 'number' && Number.isFinite(selfConfig.brushTipRoundness)
      ? selfConfig.brushTipRoundness
      : 100,
    brushTipAngleDeg: typeof selfConfig.brushTipAngleDeg === 'number' && Number.isFinite(selfConfig.brushTipAngleDeg)
      ? selfConfig.brushTipAngleDeg
      : 0,
    brushTipFollow: selfConfig.brushTipFollow === true,
    activeCraft,
    updateBrushFlag,
  }), [activeBrushIsBitmapTip, brushSize, brushOpacity, brushHardness, brushColor, isEraser, eraserAntiAliased, brushAntiAliased, updateBrushParam, updateBrushColor, updateEraserAntiAliased, updateBrushAntiAliased, selfConfig, updateBrushFlag, activeCraft]);
}

// ─── useBrush ──────────────────────────────────────────────────────────

/**
 * useBrush: semantic hook behind the brush picker card — the LIBRARY half of
 * the brush panel (BrushPicker consumer). Dial read/write lives in
 * `useBrushPanel` (same file, different consumer boundary).
 *
 * Original doc: resolves the active brush for
 * the current tool, exposes library browsing state, and the pick / update /
 * save-as-new / delete actions. Slider values stay the single source of truth
 * for what is dialed; the library only seeds them on pick and snapshots them
 * on Update / Save-as-New.
 */
export function useBrush(activeCraft: ActiveCraft) {
  const { brushes } = useEditorServices();
  const [selfConfig, setSelfConfig] = usePluginSelfConfig<CraftDrawerConfig>();

  const tool = libraryToolForCraft(activeCraft);
  // ALL THREE ledgers (library / per-tool memory / tuned snapshots) are
  // the per-tool selection memory and the tuned-params snapshots.
  const customs = useSyncExternalStore(brushes.subscribe.bind(brushes), () => brushes.customs);
  const memoryId = brushes.getActiveBrushId(tool);
  // Resolve with a hard fallback so a stale/deleted id can never blank the card.
  const activeDef = useMemo(
    () => brushes.resolveActiveBrush(memoryId) ?? BUILTIN_BRUSHES[0],
    [memoryId, brushes],
  );
  const isModified = useMemo(() => isDefinitionModified(selfConfig, activeDef), [selfConfig, activeDef]);
  // The card thumbnail draws the LIVE tip (dialed tip keys ride on the
  // definition's defaults) so it shows what the brush will actually draw
  // right now; the dropdown rows keep their definition defaults.
  const activeDisplayDef = useMemo(() => {
    const tip = effectiveTip(activeDef, brushes.getTunedParams(activeDef.id));
    if (activeDef.tip.kind !== 'analytic') return activeDef;
    return { ...activeDef, tip: { ...activeDef.tip, ...tip } };
  }, [activeDef, brushes]);

  const pick = useCallback(
    (brushId: string) => {
      const def = brushes.resolve(brushId);
      if (!def) return;
      // Restore THIS brush's own dialed values if the user edited it before
      // (LayerEffects "params live on the instance" semantics); library
      // defaults only seed a never-edited brush.
      const tuned = brushes.getTunedParams(def.id);
      brushes.setActiveBrushId(tool, def.id);
      // Slider seeds stay in the craft config (UI dial state); the memory
      // slot and tuned snapshots are the service's global ledgers.
      setSelfConfig(tuned ? craftKeysFromTuned(tuned) : craftKeysFromDefinition(def));
    },
    [setSelfConfig, tool, brushes],
  );

  /** Bake the current dialed values into the active CUSTOM definition and
   *  drop its tuned entry (defaults now match what is dialed — the entry has
   *  nothing left to remember). Builtins stay immutable. */
  const updateActive = useCallback(() => {
    if (activeDef.builtin) return;
    const next = buildDefinitionFromCraftKeys(selfConfig, {
      id: activeDef.id,
      name: activeDef.name,
      category: activeDef.category,
    });
    brushes.upsert(next);
    // Defaults now match what is dialed — the tuned entry has nothing left
    // to remember.
    brushes.setTunedEntry(next.id, undefined);
  }, [selfConfig, activeDef, brushes]);

  /** Save the current sliders as a NEW custom brush and pick it. */
  const saveAsNew = useCallback(
    (name: string) => {
      const next = buildDefinitionFromCraftKeys(selfConfig, {
        id: brushes.mintCustomId(),
        name,
      });
      brushes.upsert(next);
      brushes.setActiveBrushId(tool, next.id);
    },
    [tool, selfConfig, brushes],
  );

  const removeCustom = useCallback(
    (brushId: string) => {
      brushes.remove(brushId);
      // A deleted brush must not leave orphan ledgers behind: drop its tuned
      // snapshot, and forget the slot when it was a tool's last pick.
      brushes.setTunedEntry(brushId, undefined);
      if (memoryId === brushId) {
        brushes.setActiveBrushId(tool, undefined);
      }
    },
    [memoryId, tool, brushes],
  );

  /** Clear the active brush's tuned entry and backfill its definition
   *  defaults — the explicit way back to factory state (builtins included). */
  const resetActive = useCallback(() => {
    brushes.setTunedEntry(activeDef.id, undefined);
    setSelfConfig(craftKeysFromDefinition(activeDef));
  }, [setSelfConfig, activeDef, brushes]);

  return { tool, customs, activeDef, activeDisplayDef, isModified, pick, updateActive, saveAsNew, removeCustom, resetActive };
}

/**
 * One-time lazy migration of the legacy `brushPresets` list into the shared
 * brush library. Internal: wired by `useBrushPanel` on BrushPanel mount.
 *
 * 1. Skips entirely when the one-shot `brushLibraryMigrated` flag is set.
 * 2. Computes the migrated definitions FIRST (pure function); if it throws,
 *    nothing is written and the legacy list stays intact, so the next mount
 *    retries.
 * 3. Loads the migrated entries into the CORE brush registry (replaceAll —
 *    no notify: persistence mirrors registry state) and writes the flag plus
 *    the emptied legacy list in a single `setSelfConfig` patch. The legacy
 *    key is emptied (not deleted) so any stale reader sees an empty list
 *    rather than `undefined`.
 */
export function useBrushMigration(
  config: CraftDrawerConfig,
  setSelfConfig: SetSelfConfig,
): void {
  const { brushes } = useEditorServices();
  useEffect(() => {
    if (config.brushLibraryMigrated === true) return;
    // Nothing to migrate: mark done immediately so we stop re-evaluating on
    // every config change (and so a fresh install never carries a pending flag).
    const legacy = config.brushPresets ?? [];
    if (legacy.length === 0) {
      if (config.brushLibraryMigrated !== false) {
        setSelfConfig({ brushLibraryMigrated: true });
      }
      return;
    }
    try {
      const migrated = migrateLegacyPresets(legacy);
      const existing = brushes.customs;
      // Never duplicate: keep customs whose id was not produced by the legacy list.
      const legacyIds = new Set(migrated.map((b) => b.id));
      const merged = [...migrated, ...existing.filter((b) => !legacyIds.has(b.id))];
      brushes.replaceAll(merged);
      setSelfConfig({
        brushLibraryMigrated: true,
        brushPresets: [],
      });
    } catch (error) {
      // Migration failure must never break the panel: leave the legacy list
      // and the flag untouched so the next mount retries from scratch.
      console.error('[CraftDrawer] brush preset migration failed; will retry on next mount', error);
    }
  }, [config, setSelfConfig, brushes]);
}
