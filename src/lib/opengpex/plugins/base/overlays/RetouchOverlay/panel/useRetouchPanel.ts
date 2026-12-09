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

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import {
  useEditorServices,
  useEditorState,
  usePluginConfig,
} from '@opengpex/editor/core/context';
import { updateFilterParams } from '@opengpex/editor/core/layer/filters';
import type { LayerFilterParams } from '@opengpex/editor/core/types';
import {
  RETOUCH_SIZE_PRESETS,
  resolveMaskedFilterSpecs,
  type MaskedFilterRowKey,
} from '../paramSpecs';
import {
  RetouchOverlayAPI,
  type RetouchOverlayConfig,
  type RetouchSampleScope,
  type RetouchSizePreset,
} from '../protocols';
import {
  createMaskedFilterSliderChannel,
  maskedFilterCategoryForMode,
  readMaskedFilterRowValue,
  resolveMaskedFilterPanelTarget,
} from './maskedFilterParams';
import { normalizeRetouchMode, type RetouchMode } from '../stroke/types';
import { CraftContainerAPI } from '../../../drawers/CraftContainer/protocols';

/**
 * Normalizes a persisted retouch sampling scope value against the supported
 * whitelist. Defaults to `'up-to'` (Current & Below) when omitted or unknown.
 */
export function normalizeRetouchSampleScope(value: unknown): RetouchSampleScope {
  return value === 'only' ? 'only' : 'up-to';
}

// ─── Legacy Migration Keys & Helpers ──────────────────────────────────────────

/**
 * Legacy CraftDrawer pluginConfig slice key consulted read-only during the
 * one-time migration of retouch preferences into RetouchOverlay's own slice.
 */
export const LEGACY_CRAFT_DRAWER_CONFIG_KEY = 'opengpex.drawers.craft_tools';

/** Legacy retouch preference fields (includes pre-rename `mosaic*` keys for read-only fallback). */
export type LegacyRetouchFields = RetouchOverlayConfig & {
  mosaicSizePreset?: RetouchSizePreset;
  mosaicToolMode?: RetouchMode;
  mosaicBlurRadius?: number;
  mosaicBlurStrength?: number;
  mosaicStampDiameter?: number;
};

/** Mapping from current `retouch*` config keys to historical `mosaic*` aliases. */
const LEGACY_KEY_ALIAS: Partial<Record<keyof RetouchOverlayConfig, keyof LegacyRetouchFields>> = {
  retouchSizePreset: 'mosaicSizePreset',
  retouchToolMode: 'mosaicToolMode',
  retouchBlurRadius: 'mosaicBlurRadius',
  retouchBlurStrength: 'mosaicBlurStrength',
  retouchStampDiameter: 'mosaicStampDiameter',
};

/**
 * One-time unit migration of `retouchBlurRadius`: stored values written before
 * the sigma migration carry DIAMETER semantics (1..64 box radius px); the
 * slider now carries Gaussian SIGMA semantics (1..20, kernel reach ceil(3σ)).
 * σ = round(diameter / 2) preserves the effective blur width. `retouchRadiusUnit`
 * marks migrated slices so the conversion runs exactly once.
 */
export function migrateBlurRadiusToSigma(value: number): number {
  return Math.max(1, Math.min(20, Math.round(value / 2)));
}

/** Exhaustive list of the 11 retouch config keys owned by RetouchOverlay. */
export const RETOUCH_CONFIG_KEYS: readonly (keyof RetouchOverlayConfig)[] = [
  'retouchSizePreset',
  'retouchToolMode',
  'retouchBlurRadius',
  'retouchRadiusUnit',
  'retouchBlurStrength',
  'retouchBlockSize',
  'retouchHardness',
  'retouchDustSensitivity',
  'retouchStampDiameter',
  'retouchCloneSources',
  'retouchSampleScope',
] as const;

function readWithLegacyAlias<K extends keyof RetouchOverlayConfig>(
  slice: LegacyRetouchFields | undefined,
  key: K,
): RetouchOverlayConfig[K] | undefined {
  if (!slice) return undefined;
  const direct = slice[key];
  if (direct !== undefined) return direct;
  const alias = LEGACY_KEY_ALIAS[key];
  return alias ? (slice[alias] as RetouchOverlayConfig[K] | undefined) : undefined;
}

/**
 * Returns true when a retouch config slice already carries at least one defined
 * retouch preference key.
 */
export function hasRetouchConfigValues(
  slice: RetouchOverlayConfig | undefined,
): boolean {
  if (!slice) return false;
  for (const key of RETOUCH_CONFIG_KEYS) {
    if (slice[key] !== undefined) return true;
  }
  return false;
}

/**
 * Computes a one-time migration patch mirroring defined retouch keys from the
 * legacy CraftDrawer config slice (or pre-rename `mosaic*` keys in own slice)
 * into RetouchOverlay's canonical `retouch*` keys.
 * Returns null when the own slice already holds canonical keys or when neither
 * source carries any retouch keys.
 */
export function buildRetouchMigrationPatch(
  ownSlice: LegacyRetouchFields | undefined,
  legacySlice: LegacyRetouchFields | undefined,
): RetouchOverlayConfig | null {
  if (hasRetouchConfigValues(ownSlice)) return null;

  const patch: RetouchOverlayConfig = {};
  let hasAny = false;
  for (const key of RETOUCH_CONFIG_KEYS) {
    const val =
      readWithLegacyAlias(ownSlice, key) ??
      readWithLegacyAlias(legacySlice, key);
    if (val !== undefined) {
      (patch as Record<string, unknown>)[key] = val;
      hasAny = true;
    }
  }
  if (patch.retouchBlurRadius !== undefined) {
    patch.retouchBlurRadius = migrateBlurRadiusToSigma(patch.retouchBlurRadius);
    patch.retouchRadiusUnit = 'sigma';
  }
  return hasAny ? patch : null;
}

/**
 * Resolves the effective retouch configuration by merging defined legacy fields
 * (and pre-rename `mosaic*` keys) beneath RetouchOverlay's canonical slice.
 * The blur radius is returned in sigma semantics: slices written before the
 * sigma migration (no `retouchRadiusUnit` marker) are converted on read.
 */
export function resolveRetouchConfig(
  ownSlice: LegacyRetouchFields | undefined,
  legacySlice: LegacyRetouchFields | undefined,
): RetouchOverlayConfig {
  const resolved: RetouchOverlayConfig = {};
  for (const key of RETOUCH_CONFIG_KEYS) {
    const val =
      readWithLegacyAlias(ownSlice, key) ??
      readWithLegacyAlias(legacySlice, key);
    if (val !== undefined) {
      (resolved as Record<string, unknown>)[key] = val;
    }
  }
  if (resolved.retouchBlurRadius !== undefined && resolved.retouchRadiusUnit !== 'sigma') {
    resolved.retouchBlurRadius = migrateBlurRadiusToSigma(resolved.retouchBlurRadius);
    resolved.retouchRadiusUnit = 'sigma';
  }
  return resolved;
}

/**
 * Builds the parameter reset patch for the active retouch sub-mode, preserving
 * `retouchToolMode` while restoring shared size preset and mode-specific dials
 * to their factory defaults.
 */
export function buildRetouchModeDefaultsPatch(
  mode: RetouchMode,
): Partial<RetouchOverlayConfig> {
  const shared: Partial<RetouchOverlayConfig> = {
    retouchSizePreset: 'M',
    retouchStampDiameter: undefined,
    retouchSampleScope: 'up-to',
  };
  switch (mode) {
    case 'clone':
      return { ...shared, retouchHardness: 75 };
    case 'blur':
      // Blur's only dial is the Gaussian sigma (4 keeps the historical
      // default's effective blur width); there is no strength dial to reset
      // because blur renders none. Hardness is shared with clone so the
      // feather plateau resets consistently.
      return { ...shared, retouchBlurRadius: 4, retouchRadiusUnit: 'sigma', retouchHardness: 75 };
    case 'sharpen':
      return { ...shared, retouchBlurRadius: 4, retouchRadiusUnit: 'sigma', retouchBlurStrength: 60, retouchHardness: 75 };
    case 'heal':
      return { ...shared, retouchDustSensitivity: 25 };
    case 'mosaic':
    default:
      // Clearing the explicit block-size override re-derives it from the
      // active size preset (M → 16px, the factory default).
      return { ...shared, retouchBlockSize: undefined };
  }
}

// ─── useRetouchPanel ───────────────────────────────────────────────────────────

/**
 * useRetouchPanel: Self-sufficient semantic hook for RetouchPanel.
 *
 * Reads and writes retouch parameters through explicit plugin-id-keyed config
 * access (`RetouchOverlayAPI.configKey`) so the hook resolves to RetouchOverlay's
 * own config slice regardless of which container plugin mounts the panel.
 *
 * On the first hydrated render (`state.isLoaded`), one legacy migration mirrors
 * any defined retouch keys from the legacy CraftDrawer slice (read-only, by
 * literal key) into RetouchOverlay's own slice.
 */
export function useRetouchPanel() {
  const { state, activeFrame } = useEditorState();
  const { actions } = useEditorServices();

  const [rawOwnSlice] = usePluginConfig<RetouchOverlayConfig>(RetouchOverlayAPI.configKey);
  const [legacyCraftSlice] = usePluginConfig<LegacyRetouchFields>(LEGACY_CRAFT_DRAWER_CONFIG_KEY);
  const setOwnConfig = useCallback(
    (patch: Partial<RetouchOverlayConfig>) => {
      actions.updatePluginConfig(RetouchOverlayAPI.configKey, patch);
    },
    [actions],
  );

  // One-time config migration from the legacy CraftDrawer slice into
  // RetouchOverlay's own slice. Waits for persisted state hydration before
  // deciding so pre-hydration renders never skip migration or clobber values.
  const migratedRef = useRef(false);
  useEffect(() => {
    if (!state.isLoaded || migratedRef.current) return;
    migratedRef.current = true;
    const patch = buildRetouchMigrationPatch(rawOwnSlice, legacyCraftSlice);
    if (patch) {
      setOwnConfig(patch);
    }
  }, [state.isLoaded, rawOwnSlice, legacyCraftSlice, setOwnConfig]);

  const effectiveConfig = useMemo(
    () => resolveRetouchConfig(rawOwnSlice, legacyCraftSlice),
    [rawOwnSlice, legacyCraftSlice],
  );

  const sizePreset: RetouchSizePreset =
    effectiveConfig.retouchSizePreset && effectiveConfig.retouchSizePreset in RETOUCH_SIZE_PRESETS
      ? effectiveConfig.retouchSizePreset
      : 'M';
  const presetValues = RETOUCH_SIZE_PRESETS[sizePreset];
  // Custom diameter override (entered into the Diameter row): when set it wins
  // over the preset's brushDiameter and no preset tab is highlighted.
  const customDiameter = effectiveConfig.retouchStampDiameter;
  const isCustomDiameter = customDiameter != null && customDiameter > 0;
  const stampDiameter = isCustomDiameter ? customDiameter : presetValues.brushDiameter;
  // Mosaic block size derived from the diameter at the presets' ratio (d/2.5)
  // — the fallback when no explicit Block Size dial value is stored.
  const derivedBlockSize = isCustomDiameter
    ? Math.max(2, Math.round(stampDiameter / 2.5))
    : presetValues.blockSize;
  const toolMode = normalizeRetouchMode(effectiveConfig.retouchToolMode);
  const sampleScope = normalizeRetouchSampleScope(effectiveConfig.retouchSampleScope);
  const hardness = effectiveConfig.retouchHardness ?? 75;
  const dustSensitivity = effectiveConfig.retouchDustSensitivity ?? 25;
  // Mosaic block size: an explicit Block Size dial value wins; otherwise it
  // follows the diameter at the presets' ratio (d/2.5) so the pixelation
  // grid stays proportional (M preset → 16px, the chain's factory default).
  const explicitBlockSize =
    effectiveConfig.retouchBlockSize != null
      ? readMaskedFilterRowValue('mosaic', 'maskBlockSize', {
          instance: null,
          config: effectiveConfig,
        })
      : null;
  const effectiveBlockSize = explicitBlockSize ?? derivedBlockSize;

  const setSizePreset = useCallback(
    (preset: RetouchSizePreset) => {
      // A preset click also clears any custom diameter override.
      setOwnConfig({ retouchSizePreset: preset, retouchStampDiameter: undefined });
    },
    [setOwnConfig],
  );

  const setStampDiameter = useCallback(
    (diameter: number) => {
      setOwnConfig({
        retouchStampDiameter: Math.max(2, Math.min(400, Math.round(diameter) || 2)),
      });
    },
    [setOwnConfig],
  );

  const setToolMode = useCallback(
    (mode: RetouchMode) => {
      setOwnConfig({ retouchToolMode: mode });
      // A tool-row click must also ARM the retouch tool when it is not armed
      // yet (the O-key state). activateCraft is a TOGGLE: calling it while
      // retouch is already armed would deactivate, so only fire when the
      // craft signal says otherwise. The 'restore' sub-mode (eraser rescue)
      // also arms retouch through this same command.
      const activeCraft =
        (state.interaction.signals[CraftContainerAPI.signals.activeCraft] as
          | string
          | null
          | undefined) ?? null;
      if (activeCraft !== 'retouch') {
        actions.executeCommand(CraftContainerAPI.commands.activateRetouch.uid);
      }
    },
    [setOwnConfig, state, actions],
  );

  const setSampleScope = useCallback(
    (scope: RetouchSampleScope) => {
      setOwnConfig({ retouchSampleScope: normalizeRetouchSampleScope(scope) });
    },
    [setOwnConfig],
  );

  const setHardness = useCallback(
    (value: number) => {
      setOwnConfig({
        retouchHardness: Math.max(0, Math.min(100, Math.round(value) || 0)),
      });
    },
    [setOwnConfig],
  );

  const setDustSensitivity = useCallback(
    (value: number) => {
      setOwnConfig({
        retouchDustSensitivity: Math.max(0, Math.min(100, Math.round(value) || 0)),
      });
    },
    [setOwnConfig],
  );

  const resetCurrentModeParams = useCallback(() => {
    setOwnConfig(buildRetouchModeDefaultsPatch(toolMode));
  }, [setOwnConfig, toolMode]);

  // ─── Masked-filter dial ownership (blur / sharpen / mosaic) ──────────────

  const maskedCategory = maskedFilterCategoryForMode(toolMode);
  const maskedRowKey: MaskedFilterRowKey | null =
    maskedCategory === 'blur'
      ? 'maskRadius'
      : maskedCategory === 'sharpen'
        ? 'maskStrength'
        : maskedCategory === 'mosaic'
          ? 'maskBlockSize'
          : null;
  const maskedSpecs = useMemo(
    () => (maskedCategory ? resolveMaskedFilterSpecs(maskedCategory) : null),
    [maskedCategory],
  );

  // Which record owns the dial: the host layer's strategy-B tail instance of
  // the category when one exists, else the tool config. Pure read — this
  // never creates instances, so switching modes/layers cannot resurrect or
  // fabricate anything.
  const filterTarget = useMemo(
    () => (activeFrame && maskedCategory ? resolveMaskedFilterPanelTarget(activeFrame, maskedCategory) : null),
    [activeFrame, maskedCategory],
  );
  const filterInstanceId = filterTarget?.instance?.id ?? null;

  // Live drag mirror: while a gesture parks its value on the slider channel,
  // the controlled row feeds from this local value (the store stays frozen
  // until the gesture's single commit, and the config case never writes
  // per-move at all).
  const [fastFilterValue, setFastFilterValue] = useState<number | null>(null);

  // The config a cold stroke would seed: the stored slice with the mosaic
  // block size resolved to its effective value (explicit dial value, else
  // the preset/diameter derivation). The config-case dial must display and
  // commit against exactly this, or the row and the next stroke would
  // disagree.
  const seedingConfig = useMemo<RetouchOverlayConfig>(
    () => ({ ...effectiveConfig, retouchBlockSize: effectiveBlockSize }),
    [effectiveConfig, effectiveBlockSize],
  );

  const ownedFilterValue = useMemo(() => {
    if (!maskedCategory || !maskedRowKey) return null;
    return readMaskedFilterRowValue(maskedCategory, maskedRowKey, {
      instance: filterTarget?.instance ?? null,
      config: seedingConfig,
    });
  }, [maskedCategory, maskedRowKey, filterTarget, seedingConfig]);

  const filterParamValue =
    fastFilterValue ?? (ownedFilterValue != null ? ownedFilterValue : 0);

  // Live preview binding: patch the instance's params against the FRESHEST
  // layer draft (not the Redux baseline — the draft replaces the chain
  // wholesale, so a stale baseline would resurrect last frame's values
  // mid-gesture). The facade preserves the draft's `fmask` slot, so the
  // filter-mask preview channel is never clobbered by a params drag.
  const previewFilterParams = useCallback(
    (patch: Partial<LayerFilterParams>) => {
      if (!activeFrame || !filterTarget?.instance) return;
      const { hostLayerId, instance } = filterTarget;
      const latest =
        actions.fast.latestLayer(activeFrame.id, hostLayerId) ??
        activeFrame.layers.byId[hostLayerId];
      if (!latest) return;
      // An instance missing from the freshest chain (deleted mid-gesture)
      // yields a null patch — the preview silently stops instead of
      // resurrecting it.
      const filtersPatch = updateFilterParams(latest, instance.id, patch);
      if (filtersPatch) actions.fast.overrideLayer(activeFrame.id, hostLayerId, filtersPatch);
    },
    [activeFrame, filterTarget, actions],
  );

  // The gesture's ONE undoable dispatch, wrapped in flushSync so the landing
  // layer write and the render commit stay in the same React flush (the
  // masked-filter stroke commit's same discipline).
  const commitFilterParams = useCallback(
    (instanceId: string, params: Partial<LayerFilterParams>) => {
      if (!activeFrame || !filterTarget) return;
      const hostLayerId = filterTarget.hostLayerId;
      flushSync(() => {
        actions.adv.layer.filter.updateParams.execute({
          layerId: hostLayerId,
          instanceId,
          params,
        });
      });
    },
    [activeFrame, filterTarget, actions],
  );

  const discardFilterDraft = useCallback(() => {
    if (!filterTarget) return;
    actions.fast.discardLayerDraft(filterTarget.hostLayerId);
  }, [filterTarget, actions]);

  // The guarded slider channel: exactly ONE commit per drag gesture (one
  // undoable updateParams under instance ownership, one config write under
  // config ownership) with the trailing onChange(..., false) release
  // emission intercepted.
  const filterChannel = useMemo(() => {
    if (!maskedCategory || !maskedRowKey || !filterTarget) return null;
    return createMaskedFilterSliderChannel({
      instanceId: filterInstanceId,
      category: maskedCategory,
      rowKey: maskedRowKey,
      previewParams: previewFilterParams,
      commitUpdateParams: commitFilterParams,
      discardDraft: discardFilterDraft,
      writeConfig: setOwnConfig,
      onLiveValue: setFastFilterValue,
      onCommit: () => setFastFilterValue(null),
    });
  }, [
    maskedCategory,
    maskedRowKey,
    filterTarget,
    filterInstanceId,
    previewFilterParams,
    commitFilterParams,
    discardFilterDraft,
    setOwnConfig,
  ]);

  // A drag interrupted by unmount must still land its single commit (and its
  // draft discard) — the same cleanup contract the effects panels run.
  const filterChannelRef = useRef(filterChannel);
  useEffect(() => {
    filterChannelRef.current = filterChannel;
  }, [filterChannel]);
  useEffect(() => {
    return () => {
      // No-op unless a drag is actually parked on the channel.
      filterChannelRef.current?.onDragEnd();
    };
  }, []);

  const filterParamChange = useCallback(
    (value: number, isLive?: boolean) => {
      filterChannel?.onChange(value, isLive);
    },
    [filterChannel],
  );
  const filterParamDragEnd = useCallback(() => {
    filterChannel?.onDragEnd();
  }, [filterChannel]);

  return {
    sizePreset,
    presetValues,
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
    // Masked-filter tool rows (blur / sharpen / mosaic)
    maskedCategory,
    maskedRowKey,
    maskedSpecs,
    filterTarget,
    filterParamValue,
    filterParamChange,
    filterParamDragEnd,
  };
}
