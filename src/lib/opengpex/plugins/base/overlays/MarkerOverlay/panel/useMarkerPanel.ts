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
import { MarkerOverlayAPI, resolveMarkerToolState } from '../protocols';
import { CraftContainerAPI } from '../../../drawers/CraftContainer/protocols';
import { LayerUtils } from '@opengpex/editor/core/layer/utils';
import { getDynamicMarkerStrokeMax } from '../marker/sizing';
import { MARKER_REGISTRY } from '../marker/registry';
// Side-effect import: ensures built-in markers are registered before the panel
// enumerates MARKER_REGISTRY.
import '../marker';
import type { MarkerData, MarkerDataBase, MarkerKind } from '../marker/types';
import {
  resolveNextMarkerData,
  resolvePendingMarkerStyle,
  mergePendingMarkerStyle,
  withPendingMarkerStyle,
} from '../marker/pending';

// ─── Signal & Legacy Migration Keys ───────────────────────────────────────────

/**
 * Public active-craft signal UID owned by CraftContainer (`SIGNAL_ACTIVE_CRAFT_2`).
 * MarkerOverlay reads tool activation state exclusively from this signal.
 */
export const ACTIVE_CRAFT_SIGNAL_KEY = CraftContainerAPI.signals.activeCraft;

/**
 * Legacy CraftDrawer pluginConfig slice key consulted read-only during the
 * one-time migration of marker preferences into MarkerOverlay's own slice.
 */
export const LEGACY_CRAFT_DRAWER_CONFIG_KEY = 'opengpex.drawers.craft_tools';

// ─── Narrow Local Config Types ────────────────────────────────────────────────

/**
 * Style subset a pending (not yet drawn) marker remembers per kind: stroke/fill
 * (all kinds) plus the kind-specific knobs exposed in the panel
 * (cornerRadius for rect/callout, sides for polygon, points for star).
 */
export type PendingMarkerStyle = Partial<MarkerDataBase> & {
  cornerRadius?: number;
  sides?: number;
  points?: number;
};

/**
 * Marker tool configuration slice stored in `state.pluginConfig` under
 * `MarkerOverlayAPI.configKey` (`opengpex.overlays.marker_overlay`).
 */
export interface MarkerPanelConfig {
  /** Armed marker sub-type (default resolves to the first registered kind). */
  activeMarkerKind?: MarkerKind;
  /**
   * Per-kind pending marker style, persisted across tool activations and reused
   * as the style of the next drawn marker of that kind.
   */
  pendingMarkerByKind?: Partial<Record<MarkerKind, PendingMarkerStyle>>;
  /**
   * Legacy single pending marker style. Read-only fallback for kinds without a
   * per-kind entry; never written by this hook.
   */
  pendingMarkerData?: PendingMarkerStyle;
}

// ─── One-Time Legacy Config Migration Helpers ─────────────────────────────────

/**
 * Returns true when a marker config slice already carries at least one marker
 * preference field.
 */
export function hasMarkerConfigValues(
  slice: Partial<MarkerPanelConfig> | undefined,
): boolean {
  if (!slice) return false;
  return (
    slice.activeMarkerKind !== undefined ||
    slice.pendingMarkerByKind !== undefined ||
    slice.pendingMarkerData !== undefined
  );
}

/**
 * Computes a one-time migration patch mirroring marker preferences from the
 * legacy CraftDrawer config slice into MarkerOverlay's own config slice.
 * Returns null when the marker slice already holds values or when the legacy
 * slice has no marker fields to copy.
 */
export function buildMarkerMigrationPatch(
  markerSlice: Partial<MarkerPanelConfig> | undefined,
  legacySlice: Partial<MarkerPanelConfig> | undefined,
): Partial<MarkerPanelConfig> | null {
  if (hasMarkerConfigValues(markerSlice)) return null;
  if (!legacySlice) return null;

  const patch: Partial<MarkerPanelConfig> = {};
  if (legacySlice.activeMarkerKind !== undefined) {
    patch.activeMarkerKind = legacySlice.activeMarkerKind;
  }
  if (legacySlice.pendingMarkerByKind !== undefined) {
    patch.pendingMarkerByKind = legacySlice.pendingMarkerByKind;
  }
  if (legacySlice.pendingMarkerData !== undefined) {
    patch.pendingMarkerData = legacySlice.pendingMarkerData;
  }

  return Object.keys(patch).length > 0 ? patch : null;
}

// ─── useMarkerPanel ───────────────────────────────────────────────────────────

/**
 * useMarkerPanel: Self-sufficient semantic hook for MarkerPanel.
 *
 * Reads and writes marker preferences through explicit plugin-id-keyed config
 * access (`MarkerOverlayAPI.configKey`) so the hook resolves to MarkerOverlay's
 * own config slice regardless of which container plugin mounts the panel.
 * Subscribes to the global active-craft signal read-only.
 *
 * Dual-mode style binding:
 * - When a marker layer (`type:'vector' + markerData`) whose kind matches the
 *   armed kind is selected, edits apply directly to that layer (undoable via
 *   MarkerOverlay's update command on commit, live updateLayer during slider
 *   drags) and commit also updates that kind's remembered preset.
 * - Otherwise, edits update `pendingMarkerByKind` in MarkerOverlay's config
 *   slice, which drives new-marker defaults and the draw preview.
 */
export function useMarkerPanel() {
  const { state, activeFrame, activeLayer } = useEditorState();
  const { actions } = useEditorServices();

  // Explicit plugin-id-keyed config access (never ambient usePluginSelfConfig,
  // which would resolve to whichever container plugin happens to mount us).
  const [markerConfig] = usePluginConfig<MarkerPanelConfig>(MarkerOverlayAPI.configKey);
  const setMarkerConfig = useCallback(
    (patch: Partial<MarkerPanelConfig>) => {
      actions.updatePluginConfig(MarkerOverlayAPI.configKey, patch);
    },
    [actions],
  );

  // Read-only subscription to the global active-craft signal.
  const activeCraft = state.getStateSignal<string | null>(ACTIVE_CRAFT_SIGNAL_KEY, null);
  const active = activeCraft === 'marker';

  // Raw persisted slices for the one-time legacy migration check.
  const rawMarkerSlice = state.pluginConfig[MarkerOverlayAPI.configKey] as
    | Partial<MarkerPanelConfig>
    | undefined;
  const legacyCraftSlice = state.pluginConfig[LEGACY_CRAFT_DRAWER_CONFIG_KEY] as
    | Partial<MarkerPanelConfig>
    | undefined;

  // One-time config migration from legacy CraftDrawer slice into MarkerOverlay's
  // own slice. Runs strictly inside an effect callback and waits for persisted
  // state hydration (`state.isLoaded`) before deciding, so pre-hydration renders
  // never skip migration or clobber persisted values.
  const migratedRef = useRef(false);
  useEffect(() => {
    if (!state.isLoaded || migratedRef.current) return;
    migratedRef.current = true;

    const patch = buildMarkerMigrationPatch(rawMarkerSlice, legacyCraftSlice);
    if (patch) {
      setMarkerConfig(patch);
    }
  }, [state.isLoaded, rawMarkerSlice, legacyCraftSlice, setMarkerConfig]);

  // Read view: prefer MarkerOverlay's own slice; if it is still empty on the
  // initial hydrated frame before the migration effect commits, fall back to
  // the legacy fields read-only so the panel avoids a default-value flicker.
  const effectiveConfig: MarkerPanelConfig = useMemo(() => {
    if (hasMarkerConfigValues(markerConfig)) return markerConfig;
    const legacyPatch = buildMarkerMigrationPatch(rawMarkerSlice, legacyCraftSlice);
    return legacyPatch ? { ...markerConfig, ...legacyPatch } : markerConfig;
  }, [markerConfig, rawMarkerSlice, legacyCraftSlice]);

  // Registered marker kinds (declaration order = selector order = Tab order).
  const kinds = MARKER_REGISTRY.kinds();
  const definitions = MARKER_REGISTRY.getAll();

  // Selected marker layer (only when it is a marker vector layer).
  const targetLayer =
    activeLayer && activeLayer.type === 'vector' && activeLayer.crafts?.markerData
      ? activeLayer
      : null;
  const layerMarkerData = targetLayer?.crafts?.markerData;

  // Inferred pan-mode selection: when no tool is active and the user selects a
  // marker layer, arm its kind once per layer selection change so the panel
  // lands in the ACTIVE phase for that layer instead of detached.
  const lastAutoArmedLayerIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (active) return;
    if (!targetLayer || !layerMarkerData) {
      lastAutoArmedLayerIdRef.current = null;
      return;
    }
    if (targetLayer.id === lastAutoArmedLayerIdRef.current) return;
    if (MARKER_REGISTRY.get(layerMarkerData.kind)) {
      lastAutoArmedLayerIdRef.current = targetLayer.id;
      setMarkerConfig({ activeMarkerKind: layerMarkerData.kind });
    }
  }, [active, targetLayer, layerMarkerData, setMarkerConfig]);

  // activeMarkerKind is the armed tool sub-type (what the next drag draws;
  // drives selector highlight and Tab cycling). Which data the style controls
  // bind to follows resolveMarkerToolState: ACTIVE edits the selected layer
  // and remembers commits as the kind's preset; INACTIVE/idle edits the armed
  // kind's next-marker preset.
  const activeMarkerKind: MarkerKind = (effectiveConfig.activeMarkerKind
    ?? kinds[0]
    ?? 'rect') as MarkerKind;
  const toolState = resolveMarkerToolState(targetLayer, activeMarkerKind);
  const isActive = toolState.phase === 'active';

  const activeDef = MARKER_REGISTRY.get(activeMarkerKind);

  // Synthesized markerData for the panel UI: the live layer when active, the
  // armed kind's next-marker preset otherwise.
  const markerData: MarkerData | undefined = useMemo(() => {
    if (isActive && layerMarkerData) return layerMarkerData;
    return resolveNextMarkerData(effectiveConfig, activeMarkerKind);
  }, [isActive, layerMarkerData, effectiveConfig, activeMarkerKind]);

  // Select a marker sub-type (panel click). Only arms the tool for the next
  // draw — the current layer selection stays untouched.
  const selectKind = useCallback(
    (kind: MarkerKind) => {
      setMarkerConfig({ activeMarkerKind: kind });
    },
    [setMarkerConfig],
  );

  /**
   * Update marker style properties (stroke/fill/cornerRadius/sides/points).
   *
   * Two modes, each keeping controlled sliders responsive during drags:
   * 1. ACTIVE (a marker layer whose kind matches the armed kind) -> edit the
   *    layer (undoable command on commit, or live updateLayer for continuous
   *    slider drags); commit also remembers the style as that kind's preset.
   * 2. INACTIVE / pending -> write the armed kind's preset on every call,
   *    including live drags, because the preset itself drives the slider value.
   */
  const updateMarkerData = useCallback(
    (patch: Partial<MarkerData>, live = false) => {
      // Mode 1: ACTIVE — selected marker layer matches the armed kind.
      if (isActive && targetLayer && activeFrame && layerMarkerData) {
        if (live) {
          // Member-level container change: merge through the single patchCraft
          // channel so sibling payloads in the container survive.
          actions.updateLayer(activeFrame.id, targetLayer.id, LayerUtils.patchCraft(targetLayer, {
            markerData: { ...layerMarkerData, ...patch } as MarkerData,
          }));
        } else {
          actions.executeCommand(MarkerOverlayAPI.commands.updateMarker.uid, {
            frameId: activeFrame.id,
            layerId: targetLayer.id,
            patch,
          });
        }
        // Remember as the kind's next-marker preset on commit only.
        if (!live) {
          const style = mergePendingMarkerStyle(
            resolvePendingMarkerStyle(effectiveConfig, activeMarkerKind),
            layerMarkerData,
            patch,
          );
          setMarkerConfig({
            pendingMarkerByKind: withPendingMarkerStyle(
              effectiveConfig,
              activeMarkerKind,
              style,
            ),
          });
        }
        return;
      }

      // Mode 2: INACTIVE / pending — write the armed kind's preset every call.
      const current = markerData;
      if (!current) return;
      const style = mergePendingMarkerStyle(
        resolvePendingMarkerStyle(effectiveConfig, activeMarkerKind),
        current,
        patch,
      );
      setMarkerConfig({
        pendingMarkerByKind: withPendingMarkerStyle(
          effectiveConfig,
          activeMarkerKind,
          style,
        ),
      });
    },
    [
      isActive,
      targetLayer,
      activeFrame,
      layerMarkerData,
      effectiveConfig,
      activeMarkerKind,
      markerData,
      actions,
      setMarkerConfig,
    ],
  );

  // Slider ceiling adapts to the active canvas dimensions.
  const strokeWidthMax = getDynamicMarkerStrokeMax(
    activeFrame?.canvas.w,
    activeFrame?.canvas.h,
  );

  /**
   * Regularize the selected marker layer's bounding box to the shape's natural
   * proportions (centre-anchored, one undo step) via MarkerOverlay's command.
   */
  const squareizeSelected = useCallback(() => {
    if (!isActive || !targetLayer || !activeFrame) return;
    actions.executeCommand(MarkerOverlayAPI.commands.squareizeMarker.uid, {
      frameId: activeFrame.id,
      layerId: targetLayer.id,
    });
  }, [isActive, targetLayer, activeFrame, actions]);

  return useMemo(
    () => ({
      active,
      activeCraft,
      kinds,
      definitions,
      activeMarkerKind,
      activeDef,
      markerData,
      strokeWidthMax,
      hasSelectedLayer: !!targetLayer,
      isActive,
      selectedKind: toolState.selectedKind,
      selectKind,
      updateMarkerData,
      squareizeSelected,
      canSquareize: isActive && !!targetLayer && !!layerMarkerData,
    }),
    [
      active,
      activeCraft,
      kinds,
      definitions,
      activeMarkerKind,
      activeDef,
      markerData,
      strokeWidthMax,
      targetLayer,
      isActive,
      toolState.selectedKind,
      selectKind,
      updateMarkerData,
      squareizeSelected,
      layerMarkerData,
    ],
  );
}
