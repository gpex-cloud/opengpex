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

import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import {
  useEditorServices,
  useEditorState,
  usePluginConfig,
} from '@opengpex/editor/core/context';
import { ColorOptionsAPI } from '@opengpex/editor/plugins/base/options/ColorOptions/protocols';
import {
  fromHex,
  convertColorGamut,
  WORKING_GAMUT,
  type ColorValue,
} from '@opengpex/editor/core/color';
import { BUILTIN_BRUSHES } from '@opengpex/editor/core/brush/builtins';
import { effectiveTip, libraryToolForCraft } from '@opengpex/editor/core/brush/library';
import type { BrushDefinition } from '@opengpex/editor/core/types/brush';
import { CraftContainerAPI } from '../../../drawers/CraftContainer/protocols';
import { BrushOverlayAPI, type BrushOverlayConfig } from '../protocols';
import {
  tunedFromCraftKeys,
  craftKeysFromDefinition,
  craftKeysFromTuned,
  buildDefinitionFromCraftKeys,
  isDefinitionModified,
} from './brushKeyMap';

// ─── Legacy Migration Keys & Helpers ──────────────────────────────────────────

/**
 * The per-row "dialed away from the definition" set for ONE tool's account
 * view. `view` is that tool's own effective dial state — its tuned entry
 * projected through `craftKeysFromTuned`, or the definition defaults
 * themselves when the tool never dialed the brush — and a key counts only
 * when its view value is defined and differs from the definition's seed (an
 * undefined key reads as the seed; dialing back to the exact seed value
 * clears the flag).
 *
 * The input MUST be an account view, never the shared config slice: the
 * brush and eraser postures write the same slider keys, so the slice only
 * mirrors whichever posture wrote last. Diffing it would light a posture's
 * amber rows with another posture's dials. This is the row-level twin of the
 * picker card's dot rule (`useBrush`), on the same account view. Exported as
 * a pure function so the rule is unit-testable without the hook.
 */
export function modifiedKeysFromAccountView(
  view: Partial<BrushOverlayConfig>,
  def: BrushDefinition,
): ReadonlySet<string> {
  const seeded = craftKeysFromDefinition(def);
  const set = new Set<string>();
  for (const key of Object.keys(seeded) as (keyof BrushOverlayConfig)[]) {
    const current = view[key];
    if (current !== undefined && current !== seeded[key]) set.add(key);
  }
  return set;
}

/**
 * Legacy CraftDrawer pluginConfig slice key consulted read-only during the
 * one-time migration of brush/eraser preferences into BrushOverlay's own slice.
 */
export const LEGACY_CRAFT_DRAWER_CONFIG_KEY = 'opengpex.drawers.craft_tools';

/** Legacy brush/eraser preference fields copied verbatim by the one-time migration. */
export type LegacyBrushFields = BrushOverlayConfig;

/** Exhaustive list of the 27 brush/eraser config keys owned by BrushOverlay. */
export const BRUSH_CONFIG_KEYS: readonly (keyof BrushOverlayConfig)[] = [
  'brushSize',
  'brushOpacity',
  'brushFlow',
  'brushWetEdges',
  'brushHardness',
  'brushAntiAliased',
  'eraserAntiAliased',
  'brushStabilizer',
  'brushPressureOpacity',
  'brushTaper',
  'brushTaperStart',
  'brushTaperEnd',
  'brushVelocity',
  'brushTipRoundness',
  'brushTipAngleDeg',
  'brushTipFollow',
  'brushSizeJitter',
  'brushAngleJitter',
  'brushScatter',
  'brushTextureDepth',
  'brushTextureScale',
  'brushNoise',
  'brushTransferFlow',
  'brushTransferOpacity',
  'brushColorJitterHue',
  'brushColorJitterSat',
  'brushColorJitterBri',
] as const;

/**
 * Returns true when a brush config slice already carries at least one defined
 * brush/eraser preference key.
 */
export function hasBrushConfigValues(
  slice: BrushOverlayConfig | undefined,
): boolean {
  if (!slice) return false;
  for (const key of BRUSH_CONFIG_KEYS) {
    if (slice[key] !== undefined) return true;
  }
  return false;
}

/**
 * Computes a one-time migration patch mirroring defined brush/eraser keys from
 * the legacy CraftDrawer config slice into BrushOverlay's own config slice.
 * Returns null when the own slice already holds values (never overwrite) or
 * when the legacy slice carries none of the 17 brush/eraser keys.
 */
export function buildBrushMigrationPatch(
  ownSlice: BrushOverlayConfig | undefined,
  legacySlice: LegacyBrushFields | undefined,
): BrushOverlayConfig | null {
  if (hasBrushConfigValues(ownSlice)) return null;
  if (!legacySlice) return null;

  const patch: BrushOverlayConfig = {};
  let hasAny = false;
  for (const key of BRUSH_CONFIG_KEYS) {
    const val = legacySlice[key];
    if (val !== undefined) {
      (patch as Record<string, unknown>)[key] = val;
      hasAny = true;
    }
  }
  return hasAny ? patch : null;
}

/**
 * Resolves the effective brush/eraser configuration by merging defined legacy
 * fields beneath BrushOverlay's own slice. Own-slice keys always win per key;
 * legacy keys act strictly as read-only fallbacks while unmigrated.
 */
export function resolveBrushConfig(
  ownSlice: BrushOverlayConfig | undefined,
  legacySlice: LegacyBrushFields | undefined,
): BrushOverlayConfig {
  const resolved: BrushOverlayConfig = {};
  for (const key of BRUSH_CONFIG_KEYS) {
    const ownVal = ownSlice?.[key];
    if (ownVal !== undefined) {
      (resolved as Record<string, unknown>)[key] = ownVal;
    } else if (legacySlice?.[key] !== undefined) {
      (resolved as Record<string, unknown>)[key] = legacySlice[key];
    }
  }
  return resolved;
}

// ─── useBrushPanel ─────────────────────────────────────────────────────────────

/**
 * useBrushPanel: Self-sufficient semantic hook for BrushPanel.
 *
 * Reads and writes brush/eraser parameters through explicit plugin-id-keyed
 * config access (`BrushOverlayAPI.configKey`) so the hook resolves to
 * BrushOverlay's own config slice regardless of which container plugin mounts
 * the panel. Reads the active craft from `CraftContainerAPI.signals.activeCraft`.
 *
 * On the first hydrated render (`state.isLoaded`), one legacy migration mirrors
 * any defined brush/eraser keys from the legacy CraftDrawer slice (read-only,
 * by literal key) into BrushOverlay's own slice.
 */
export function useBrushPanel() {
  const { state } = useEditorState();
  const { actions, brushes } = useEditorServices();

  const [rawOwnSlice] = usePluginConfig<BrushOverlayConfig>(BrushOverlayAPI.configKey);
  const [legacyCraftSlice] = usePluginConfig<LegacyBrushFields>(LEGACY_CRAFT_DRAWER_CONFIG_KEY);
  const setOwnConfig = useCallback(
    (patch: Partial<BrushOverlayConfig>) => {
      actions.updatePluginConfig(BrushOverlayAPI.configKey, patch);
    },
    [actions],
  );

  // One-time config migration from the legacy CraftDrawer slice into
  // BrushOverlay's own slice. Waits for persisted state hydration before
  // deciding so pre-hydration renders never skip migration or clobber values.
  const migratedRef = useRef(false);
  useEffect(() => {
    if (!state.isLoaded || migratedRef.current) return;
    migratedRef.current = true;
    const patch = buildBrushMigrationPatch(rawOwnSlice, legacyCraftSlice);
    if (patch) {
      setOwnConfig(patch);
    }
  }, [state.isLoaded, rawOwnSlice, legacyCraftSlice, setOwnConfig]);

  const effectiveConfig = useMemo(
    () => resolveBrushConfig(rawOwnSlice, legacyCraftSlice),
    [rawOwnSlice, legacyCraftSlice],
  );

  const activeCraft =
    (state.interaction.signals[CraftContainerAPI.signals.activeCraft] as
      | string
      | null
      | undefined) ?? null;
  const isEraser = activeCraft === 'eraser' || activeCraft === 'restore';

  const brushSize = effectiveConfig.brushSize ?? 12;
  const brushOpacity = effectiveConfig.brushOpacity ?? 100;
  // Flow rides the opacity precedent exactly (slider 0..100, omitted = 100).
  const brushFlow = effectiveConfig.brushFlow ?? 100;
  const brushHardness = effectiveConfig.brushHardness ?? 80;
  // Eraser edge AA (panel keeps it two-way bound to hardness: AA off snaps to 100).
  const eraserAntiAliased = effectiveConfig.eraserAntiAliased ?? true;
  // Brush edge AA (mirror of eraserAntiAliased with identical hardness binding).
  const brushAntiAliased = effectiveConfig.brushAntiAliased ?? true;

  // Reads brush color (from pendingColor of ColorOptions).
  const [colorConfig] = usePluginConfig<{ pendingColor?: ColorValue }>(ColorOptionsAPI.configKey);
  const brushColor = colorConfig?.pendingColor?.hex || '#FFFFFF';

  // Engine mode of the active brush in this posture's memory slot: a bitmap
  // tip (dab engine) fixes the tip shape to the registered texture, so the
  // Tip Shape sliders grey out. Subscribed so boot hydration and brush picks
  // re-evaluate the tip kind immediately.
  const subscribeBrushes = useCallback(
    (listener: () => void) => brushes.subscribe(listener),
    [brushes],
  );
  const activeTool: 'brush' | 'eraser' = isEraser ? 'eraser' : 'brush';
  const activeBrushId = useSyncExternalStore(
    subscribeBrushes,
    () => brushes.getActiveBrushId(activeTool),
  );
  const activeResolvedBrush = brushes.resolveActiveBrush(activeBrushId);
  // The active definition's own dynamics — the same definition-seed fallback
  // the stroke-time read applies (`readPaintParams`), so a slider whose key is
  // absent from the config displays exactly what a stroke will draw. The
  // retired single-slider `brushTaper` key is never consulted for display:
  // letting it speak here would show a taper the preset does not ship.
  const activeDynamics = activeResolvedBrush?.defaults.dynamics;
  const activeBrushIsBitmapTip = activeResolvedBrush?.tip.kind === 'bitmap';
  // Rendering route of the ACTIVE brush ('vector' | 'dab'). The panel gates
  // engine-specific rows on this — e.g. the Flow slider is a dab-engine-only
  // dial (the vector extrude has no per-stamp ink), INDEPENDENT of the tip
  // kind (a dab brush with an analytic soft-round tip still consumes flow).
  const activeBrushEngineMode = activeResolvedBrush?.engineMode ?? 'vector';
  // The CURRENT tool's own tuned entry for the active brush — its account
  // view (never another posture's dials; an absent entry means "this tool
  // never dialed this brush", and callers fall back to the definition
  // defaults). Subscribed through the same store contract as the slot reads
  // above: the service hands back a stable ref between writes.
  const activeTuned = useSyncExternalStore(
    subscribeBrushes,
    () => brushes.getTunedParams(activeTool, activeBrushId ?? ''),
  );

  // Every slider/flag write flows through this single channel: it applies the
  // patch to BrushOverlay's scoped slice and upserts the tuned entry for the
  // active brush in the CURRENT posture's own service account — the eraser
  // and the brush dial the same brush into separate ledgers.
  const writeBrushKeys = useCallback(
    (patch: Partial<BrushOverlayConfig>) => {
      const tool = libraryToolForCraft(activeCraft);
      const activeId = brushes.getActiveBrushId(tool);
      setOwnConfig(patch);
      if (activeId) {
        brushes.setTunedEntry(tool, activeId, tunedFromCraftKeys({
          ...effectiveConfig,
          ...patch,
        }));
      }
    },
    [setOwnConfig, effectiveConfig, activeCraft, brushes],
  );

  const updateBrushParam = useCallback(
    (key: string, value: number, isLive?: boolean) => {
      // Live-drag gate: ParamSliderRow holds live moves in its local display
      // buffer and only calls back once at release, but any path that still
      // forwards isLive=true must not reach the store — a per-move global
      // config dispatch plus a tuned-ledger write was the drag-frame budget
      // this hook exists to keep off the hot path. Release emissions
      // (isLive falsy) land the whole patch exactly once.
      if (isLive) return;
      writeBrushKeys({ [key]: value } as Partial<BrushOverlayConfig>);
    },
    [writeBrushKeys],
  );

  const updateBrushColor = useCallback(
    (color: string) => {
      actions.updatePluginConfig(ColorOptionsAPI.configKey, {
        pendingColor: convertColorGamut(fromHex(color), WORKING_GAMUT),
      });
    },
    [actions],
  );

  // AA writes sync BOTH keys: pick seeds them together, the tuned snapshot
  // reads the brush key first, and the modified-dot diff watches the brush
  // key — writing just one key would strand the other posture's AA.
  const updateEraserAntiAliased = useCallback(
    (antiAliased: boolean) => {
      writeBrushKeys({ eraserAntiAliased: antiAliased, brushAntiAliased: antiAliased });
    },
    [writeBrushKeys],
  );

  const updateBrushAntiAliased = useCallback(
    (antiAliased: boolean) => {
      writeBrushKeys({ brushAntiAliased: antiAliased, eraserAntiAliased: antiAliased });
    },
    [writeBrushKeys],
  );

  const updateBrushFlag = useCallback(
    (key: 'brushPressureOpacity' | 'brushVelocity' | 'brushTipFollow' | 'brushWetEdges', value: boolean) => {
      writeBrushKeys({ [key]: value });
    },
    [writeBrushKeys],
  );

  // Per-row "dialed away from the definition" set — the slider-level twin of
  // the card's modified dot (isDefinitionModified), derived from the SAME
  // source the dot uses: the CURRENT tool's own account view (its tuned
  // entry, else the definition defaults). It deliberately ignores the shared
  // config slice: brush and eraser write the same slider keys, so the slice
  // mirrors whichever posture wrote last — diffing it lit a posture's amber
  // rows with another posture's dials. On the account view, a posture that
  // never dialed the active brush shows no amber rows, and dialing back to
  // the exact seed value clears the flag — consistent with the card dot.
  // NOTE: live slider drags no longer write the config per move (the row's
  // local buffer lands one commit at release), so these amber flags — and
  // the group-level modified dots — intentionally lag a drag by one gesture
  // and catch up on commit.
  const modifiedKeys = useMemo(() => {
    const def = activeResolvedBrush ?? BUILTIN_BRUSHES[0];
    return modifiedKeysFromAccountView(
      activeTuned ? craftKeysFromTuned(activeTuned) : craftKeysFromDefinition(def),
      def,
    );
  }, [activeTuned, activeResolvedBrush]);

  return useMemo(() => ({
    brushSize,
    brushOpacity,
    brushFlow,
    brushHardness,
    brushColor,
    isEraser,
    eraserAntiAliased,
    brushAntiAliased,
    updateBrushParam,
    updateBrushColor,
    updateEraserAntiAliased,
    updateBrushAntiAliased,
    // Dynamics display reads mirror `readPaintParams` exactly (dialed key,
    // then the definition's own dynamics, then neutral): a preset whose
    // dynamics ship 0 must SHOW 0 even when the retired legacy single-slider
    // key still holds a stale value in the persisted config.
    brushStabilizer: effectiveConfig.brushStabilizer ?? activeDynamics?.stabilizer ?? 0,
    brushPressureOpacity: (effectiveConfig.brushPressureOpacity ?? activeDynamics?.pressureOpacity) === true,
    brushTaper: effectiveConfig.brushTaper ?? 0,
    brushTaperStart: effectiveConfig.brushTaperStart !== undefined
      ? effectiveConfig.brushTaperStart
      : activeDynamics
        ? Math.round(activeDynamics.taperStart * 100)
        : 0,
    brushTaperEnd: effectiveConfig.brushTaperEnd !== undefined
      ? effectiveConfig.brushTaperEnd
      : activeDynamics
        ? Math.round(activeDynamics.taperEnd * 100)
        : 0,
    brushVelocity: (effectiveConfig.brushVelocity ?? activeDynamics?.velocity) === true,
    // Dab wet edges (absent/false both normalize to off — the boolean === true
    // convention, same as the other flag reads).
    brushWetEdges: effectiveConfig.brushWetEdges === true,
    activeBrushIsBitmapTip,
    activeBrushEngineMode,
    modifiedKeys,
    // Finite-checked (not just nullish): a NaN that slipped into the persisted
    // config must never reach the range inputs — React crashes on `value={NaN}`.
    brushTipRoundness: typeof effectiveConfig.brushTipRoundness === 'number' && Number.isFinite(effectiveConfig.brushTipRoundness)
      ? effectiveConfig.brushTipRoundness
      : 100,
    brushTipAngleDeg: typeof effectiveConfig.brushTipAngleDeg === 'number' && Number.isFinite(effectiveConfig.brushTipAngleDeg)
      ? effectiveConfig.brushTipAngleDeg
      : 0,
    brushTipFollow: effectiveConfig.brushTipFollow === true,
    brushSizeJitter: typeof effectiveConfig.brushSizeJitter === 'number' && Number.isFinite(effectiveConfig.brushSizeJitter)
      ? effectiveConfig.brushSizeJitter
      : 0,
    brushAngleJitter: typeof effectiveConfig.brushAngleJitter === 'number' && Number.isFinite(effectiveConfig.brushAngleJitter)
      ? effectiveConfig.brushAngleJitter
      : 0,
    brushScatter: typeof effectiveConfig.brushScatter === 'number' && Number.isFinite(effectiveConfig.brushScatter)
      ? effectiveConfig.brushScatter
      : 0,
    // Dab texture-combine dials (depth 0..100 percent, absent/NaN = 0 = off;
    // scale 10..400 percent, absent/NaN = 100 — one full pattern tile per
    // stamp). Finite-checked like the jitter reads above.
    brushTextureDepth: typeof effectiveConfig.brushTextureDepth === 'number' && Number.isFinite(effectiveConfig.brushTextureDepth)
      ? effectiveConfig.brushTextureDepth
      : 0,
    brushTextureScale: typeof effectiveConfig.brushTextureScale === 'number' && Number.isFinite(effectiveConfig.brushTextureScale)
      ? effectiveConfig.brushTextureScale
      : 100,
    // Dab noise-dissolve dial (0..100 percent, absent/NaN = 0 = off).
    // Finite-checked like the texture dials above.
    brushNoise: typeof effectiveConfig.brushNoise === 'number' && Number.isFinite(effectiveConfig.brushNoise)
      ? effectiveConfig.brushNoise
      : 0,
    // Dab pressure-transfer dials (0..100 percent, absent/NaN = 0 = off).
    // Finite-checked like the noise dial above.
    brushTransferFlow: typeof effectiveConfig.brushTransferFlow === 'number' && Number.isFinite(effectiveConfig.brushTransferFlow)
      ? effectiveConfig.brushTransferFlow
      : 0,
    brushTransferOpacity: typeof effectiveConfig.brushTransferOpacity === 'number' && Number.isFinite(effectiveConfig.brushTransferOpacity)
      ? effectiveConfig.brushTransferOpacity
      : 0,
    // Dab color-dynamics dials (0..100 percent, absent/NaN = 0 = off).
    // Finite-checked like the transfer dials above.
    brushColorJitterHue: typeof effectiveConfig.brushColorJitterHue === 'number' && Number.isFinite(effectiveConfig.brushColorJitterHue)
      ? effectiveConfig.brushColorJitterHue
      : 0,
    brushColorJitterSat: typeof effectiveConfig.brushColorJitterSat === 'number' && Number.isFinite(effectiveConfig.brushColorJitterSat)
      ? effectiveConfig.brushColorJitterSat
      : 0,
    brushColorJitterBri: typeof effectiveConfig.brushColorJitterBri === 'number' && Number.isFinite(effectiveConfig.brushColorJitterBri)
      ? effectiveConfig.brushColorJitterBri
      : 0,
    activeCraft,
    updateBrushFlag,
  }), [
    activeBrushIsBitmapTip,
    activeBrushEngineMode,
    activeDynamics,
    modifiedKeys,
    brushSize,
    brushOpacity,
    brushFlow,
    brushHardness,
    brushColor,
    isEraser,
    eraserAntiAliased,
    brushAntiAliased,
    updateBrushParam,
    updateBrushColor,
    updateEraserAntiAliased,
    updateBrushAntiAliased,
    effectiveConfig,
    updateBrushFlag,
    activeCraft,
  ]);
}

// ─── useBrush ──────────────────────────────────────────────────────────────────

/**
 * useBrush: semantic hook behind the brush picker card — the LIBRARY half of
 * the brush panel (BrushPicker consumer). Dial read/write lives in
 * `useBrushPanel` (same file, different consumer boundary).
 *
 * Resolves the active brush for the current tool, exposes library browsing
 * state, and the pick / update / save-as-new / delete / reset actions. Slider
 * values stay the single source of truth for what is dialed; the library only
 * seeds them on pick and snapshots them on Update / Save-as-New.
 */
export function useBrush(activeCraft: string | null) {
  const { actions, brushes } = useEditorServices();
  const [rawOwnSlice] = usePluginConfig<BrushOverlayConfig>(BrushOverlayAPI.configKey);
  const [legacyCraftSlice] = usePluginConfig<LegacyBrushFields>(LEGACY_CRAFT_DRAWER_CONFIG_KEY);
  const setOwnConfig = useCallback(
    (patch: Partial<BrushOverlayConfig>) => {
      actions.updatePluginConfig(BrushOverlayAPI.configKey, patch);
    },
    [actions],
  );
  const effectiveConfig = useMemo(
    () => resolveBrushConfig(rawOwnSlice, legacyCraftSlice),
    [rawOwnSlice, legacyCraftSlice],
  );

  const tool = libraryToolForCraft(activeCraft);
  // All three ledgers (library / per-tool memory / tuned snapshots) are
  // subscribed via useSyncExternalStore so boot hydration and external
  // mutations update both the card title and live tip thumbnail immediately.
  const subscribeBrushes = useCallback(
    (listener: () => void) => brushes.subscribe(listener),
    [brushes],
  );
  const customs = useSyncExternalStore(subscribeBrushes, () => brushes.customs);
  const memoryId = useSyncExternalStore(subscribeBrushes, () => brushes.getActiveBrushId(tool));
  // The CURRENT tool's own tuned entry for the active definition — the
  // per-tool account view, never another posture's dials (an absent entry
  // means "this tool never dialed this brush": callers fall back to the
  // definition defaults).
  const activeTuned = useSyncExternalStore(
    subscribeBrushes,
    () => brushes.getTunedParams(tool, memoryId ?? ''),
  );
  // Resolve with a hard fallback so a stale/deleted id can never blank the card.
  const activeDef = useMemo(
    () => brushes.resolveActiveBrush(memoryId) ?? BUILTIN_BRUSHES[0],
    [memoryId, brushes],
  );
  // The card's modified dot compares the CURRENT TOOL's effective dial state
  // (its own tuned account entry, falling back to the definition defaults)
  // against the definition — not the shared slider keys, which only mirror
  // whichever posture wrote them last.
  const isModified = useMemo(
    () => isDefinitionModified(activeTuned ? craftKeysFromTuned(activeTuned) : craftKeysFromDefinition(activeDef), activeDef),
    [activeTuned, activeDef],
  );
  // The card thumbnail draws the LIVE tip (dialed tip keys ride on the
  // definition's defaults) so it shows what the brush will actually draw
  // right now; the dropdown rows keep their definition defaults.
  const activeDisplayDef = useMemo(() => {
    const tip = effectiveTip(activeDef, activeTuned);
    if (activeDef.tip.kind !== 'analytic') return activeDef;
    return { ...activeDef, tip: { ...activeDef.tip, ...tip } };
  }, [activeDef, activeTuned]);

  const pick = useCallback(
    (brushId: string) => {
      const def = brushes.resolve(brushId);
      if (!def) return;
      // Restore THIS tool's own dialed values for the brush if the user
      // dialed it in this posture before; library defaults only seed a
      // brush this posture has never touched.
      const tuned = brushes.getTunedParams(tool, def.id);
      brushes.setActiveBrushId(tool, def.id);
      setOwnConfig(tuned ? craftKeysFromTuned(tuned) : craftKeysFromDefinition(def));
    },
    [setOwnConfig, tool, brushes],
  );

  /** Bake the current dialed values into the active CUSTOM definition and
   *  drop THIS tool's tuned entry (defaults now match what is dialed).
   *  Builtins stay immutable. */
  const updateActive = useCallback(() => {
    if (activeDef.builtin) return;
    const next = buildDefinitionFromCraftKeys(effectiveConfig, {
      id: activeDef.id,
      name: activeDef.name,
      category: activeDef.category,
    });
    brushes.upsert(next);
    brushes.setTunedEntry(tool, next.id, undefined);
  }, [effectiveConfig, activeDef, tool, brushes]);

  /** Save the current sliders as a NEW custom brush and pick it. */
  const saveAsNew = useCallback(
    (name: string) => {
      const next = buildDefinitionFromCraftKeys(effectiveConfig, {
        id: brushes.mintCustomId(),
        name,
      });
      brushes.upsert(next);
      brushes.setActiveBrushId(tool, next.id);
    },
    [tool, effectiveConfig, brushes],
  );

  const removeCustom = useCallback(
    (brushId: string) => {
      brushes.remove(brushId);
      // A deleted brush must not leave orphan ledgers behind: drop its tuned
      // snapshots from EVERY tool's account (the definition is gone, so each
      // posture's dialed copy is dead weight), and forget the slot when it
      // was this tool's last pick.
      brushes.setTunedEntry('brush', brushId, undefined);
      brushes.setTunedEntry('eraser', brushId, undefined);
      brushes.setTunedEntry('retouch', brushId, undefined);
      if (memoryId === brushId) {
        brushes.setActiveBrushId(tool, undefined);
      }
    },
    [memoryId, tool, brushes],
  );

  /** Clear the active brush's tuned entry in THIS tool's account and backfill
   *  its definition defaults — the explicit way back to factory state for the
   *  current posture (builtins included). Another posture's dials for the
   *  same brush stay theirs. */
  const resetActive = useCallback(() => {
    brushes.setTunedEntry(tool, activeDef.id, undefined);
    setOwnConfig(craftKeysFromDefinition(activeDef));
  }, [setOwnConfig, tool, activeDef, brushes]);

  /** Wipe the BRUSH FAMILY's tuned accounts — every brush's dialed snapshot
   *  in the BRUSH and ERASER accounts (builtin AND custom) — and backfill
   *  the ACTIVE brush's definition defaults (the same backfill the
   *  single-brush reset performs). The wipe names exactly the two postures
   *  this panel's crafts map to (brush / eraser / restore → brush + eraser):
   *  the retouch account's dialed copies stay theirs — per-tool isolation
   *  means this panel's reset-all must not reach another posture's ledger.
   *  Definitions (the custom-brush library) and the per-tool slot selections
   *  are untouched: resetting parameters is not deleting brushes or
   *  re-picking. */
  const resetAll = useCallback(() => {
    brushes.clearAllTunedEntries(['brush', 'eraser']);
    setOwnConfig(craftKeysFromDefinition(activeDef));
  }, [setOwnConfig, activeDef, brushes]);

  return {
    tool,
    customs,
    activeDef,
    activeDisplayDef,
    isModified,
    pick,
    updateActive,
    saveAsNew,
    removeCustom,
    resetActive,
    resetAll,
  };
}
