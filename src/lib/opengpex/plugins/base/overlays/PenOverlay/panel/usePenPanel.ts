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

import { useCallback, useEffect, useMemo, useRef } from 'react';
import {
  useEditorState,
  useEditorServices,
  usePluginConfig,
} from '@opengpex/editor/core/context';
import { PenOverlayAPI, type PenOverlayConfig } from '../protocols';

// ─── Legacy Migration Keys ─────────────────────────────────────────────────────

/**
 * Legacy CraftDrawer pluginConfig slice key consulted read-only during the
 * one-time migration of pen preferences into PenOverlay's own slice.
 */
export const LEGACY_CRAFT_DRAWER_CONFIG_KEY = 'opengpex.drawers.craft_tools';

// ─── One-Time Legacy Config Migration Helpers ─────────────────────────────────

/** Legacy pen preference fields copied verbatim by the one-time migration. */
export interface LegacyPenFields {
  penFeather?: number;
  penAnchorBudget?: number;
  penFillHex?: string;
  penStrokeHex?: string;
  penStrokeWidth?: number;
}

/**
 * Returns true when a pen config slice already carries at least one pen
 * preference field.
 */
export function hasPenConfigValues(
  slice: Partial<PenOverlayConfig> | undefined,
): boolean {
  if (!slice) return false;
  return (
    slice.penFeather !== undefined ||
    slice.penAnchorBudget !== undefined ||
    slice.penFillHex !== undefined ||
    slice.penStrokeHex !== undefined ||
    slice.penStrokeWidth !== undefined
  );
}

/**
 * Computes a one-time migration patch mirroring pen preferences from the
 * legacy CraftDrawer config slice into PenOverlay's own config slice.
 * Returns null when the pen slice already holds values (never overwrite) or
 * when the legacy slice has no pen fields to copy.
 */
export function buildPenMigrationPatch(
  penSlice: Partial<PenOverlayConfig> | undefined,
  legacySlice: Partial<LegacyPenFields> | undefined,
): Partial<PenOverlayConfig> | null {
  if (hasPenConfigValues(penSlice)) return null;
  if (!legacySlice) return null;

  const patch: Partial<PenOverlayConfig> = {};
  if (legacySlice.penFeather !== undefined) patch.penFeather = legacySlice.penFeather;
  if (legacySlice.penAnchorBudget !== undefined) patch.penAnchorBudget = legacySlice.penAnchorBudget;
  if (legacySlice.penFillHex !== undefined) patch.penFillHex = legacySlice.penFillHex;
  if (legacySlice.penStrokeHex !== undefined) patch.penStrokeHex = legacySlice.penStrokeHex;
  if (legacySlice.penStrokeWidth !== undefined) patch.penStrokeWidth = legacySlice.penStrokeWidth;

  return Object.keys(patch).length > 0 ? patch : null;
}

// ─── usePenPanel ───────────────────────────────────────────────────────────────

/**
 * usePenPanel: Self-sufficient semantic hook for PenPanel.
 *
 * Reads and writes pen preferences through explicit plugin-id-keyed config
 * access (`PenOverlayAPI.configKey`) so the hook resolves to PenOverlay's own
 * config slice regardless of which container plugin mounts the panel.
 *
 * On the first hydrated render, one legacy migration mirrors the pen fields
 * from the legacy CraftDrawer slice (read-only, by literal key) into this
 * plugin's own slice.
 */
export function usePenPanel() {
  const { state } = useEditorState();
  const { actions } = useEditorServices();

  // Explicit plugin-id-keyed config access (never ambient usePluginSelfConfig,
  // which would resolve to whichever container plugin happens to mount us).
  const [penConfig] = usePluginConfig<PenOverlayConfig>(PenOverlayAPI.configKey);
  const setPenConfig = useCallback(
    (patch: Partial<PenOverlayConfig>) => {
      actions.updatePluginConfig(PenOverlayAPI.configKey, patch);
    },
    [actions],
  );

  // Raw persisted slices for the one-time legacy migration check.
  const rawPenSlice = state.pluginConfig[PenOverlayAPI.configKey] as
    | Partial<PenOverlayConfig>
    | undefined;
  const legacyCraftSlice = state.pluginConfig[LEGACY_CRAFT_DRAWER_CONFIG_KEY] as
    | Partial<LegacyPenFields>
    | undefined;

  // One-time config migration from the legacy CraftDrawer slice into
  // PenOverlay's own slice. Runs strictly inside an effect callback and waits
  // for persisted state hydration (`state.isLoaded`) before deciding, so
  // pre-hydration renders never skip migration or clobber persisted values.
  const migratedRef = useRef(false);
  useEffect(() => {
    if (!state.isLoaded || migratedRef.current) return;
    migratedRef.current = true;

    const patch = buildPenMigrationPatch(rawPenSlice, legacyCraftSlice);
    if (patch) {
      setPenConfig(patch);
    }
  }, [state.isLoaded, rawPenSlice, legacyCraftSlice, setPenConfig]);

  // Read view: prefer PenOverlay's own slice; if it is still empty on the
  // initial hydrated frame before the migration effect commits, fall back to
  // the legacy fields read-only so the panel avoids a default-value flicker.
  const effectiveConfig: PenOverlayConfig = useMemo(() => {
    if (hasPenConfigValues(penConfig)) return penConfig;
    const legacyPatch = buildPenMigrationPatch(rawPenSlice, legacyCraftSlice);
    return legacyPatch ? { ...penConfig, ...legacyPatch } : penConfig;
  }, [penConfig, rawPenSlice, legacyCraftSlice]);

  return useMemo(
    () => ({
      penConfig: effectiveConfig,
      setPenConfig,
    }),
    [effectiveConfig, setPenConfig],
  );
}
