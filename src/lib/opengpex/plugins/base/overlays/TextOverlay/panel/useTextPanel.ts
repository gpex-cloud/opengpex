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

import { useCallback, useMemo, useEffect, useRef } from 'react';
import {
  useEditorState,
  useEditorServices,
  usePluginConfig,
} from '@opengpex/editor/core/context';
import {
  TextOverlayAPI,
  TEXT_SESSION_RAW_EDITS,
  type PendingTextData,
  type TextOverlayConfig,
} from '../protocols';
import { DEFAULT_TEXT_STYLE, pickStyleFields } from '../hooks/styling';
import { getReferenceFontSize } from '../sizing';
import {
  ColorOptionsAPI,
  type ColorOptionsApplyEventDetail,
} from '@opengpex/editor/plugins/base/options/ColorOptions/protocols';
import type { TextLayerData } from '@opengpex/editor/core/types';
import {
  fromHex,
  convertColorGamut,
  WORKING_GAMUT,
  type ColorValue,
} from '@opengpex/editor/core/color';

// ─── Legacy Migration Keys ─────────────────────────────────────────────────────

/**
 * Legacy CraftDrawer pluginConfig slice key consulted read-only during the
 * one-time migration of text preferences into TextOverlay's own slice.
 */
export const LEGACY_CRAFT_DRAWER_CONFIG_KEY = 'opengpex.drawers.craft_tools';

// ─── One-Time Legacy Config Migration Helpers ─────────────────────────────────

/** Legacy text preference fields copied by the one-time migration. */
export interface LegacyTextFields {
  pendingTextData?: PendingTextData;
}

/**
 * Returns true when a text config slice carries a `pendingTextData` object
 * with at least one defined field.
 */
export function hasTextConfigValues(
  slice: Partial<TextOverlayConfig> | undefined,
): boolean {
  const pending = slice?.pendingTextData;
  if (!pending) return false;
  return Object.values(pending).some((value) => value !== undefined);
}

/**
 * Computes a one-time migration patch mirroring `pendingTextData` from the
 * legacy CraftDrawer config slice into TextOverlay's own config slice.
 * Returns null when the text slice already holds values (never overwrite) or
 * when the legacy slice has no usable `pendingTextData` fields to copy.
 */
export function buildTextMigrationPatch(
  textSlice: Partial<TextOverlayConfig> | undefined,
  legacySlice: Partial<LegacyTextFields> | undefined,
): Partial<TextOverlayConfig> | null {
  if (hasTextConfigValues(textSlice)) return null;
  const legacyPending = legacySlice?.pendingTextData;
  if (!legacyPending) return null;

  const copied: PendingTextData = {};
  if (legacyPending.fontFamily !== undefined) copied.fontFamily = legacyPending.fontFamily;
  if (legacyPending.fontSize !== undefined) copied.fontSize = legacyPending.fontSize;
  if (legacyPending.fontWeight !== undefined) copied.fontWeight = legacyPending.fontWeight;
  if (legacyPending.align !== undefined) copied.align = legacyPending.align;
  if (legacyPending.lineHeight !== undefined) copied.lineHeight = legacyPending.lineHeight;
  if (legacyPending.letterSpacing !== undefined) copied.letterSpacing = legacyPending.letterSpacing;
  if (legacyPending.verticalAlign !== undefined) copied.verticalAlign = legacyPending.verticalAlign;
  if (legacyPending.italic !== undefined) copied.italic = legacyPending.italic;
  if (legacyPending.underline !== undefined) copied.underline = legacyPending.underline;
  if (legacyPending.strikethrough !== undefined) copied.strikethrough = legacyPending.strikethrough;

  return Object.keys(copied).length > 0 ? { pendingTextData: copied } : null;
}

// ─── Default text style constants ──────────────────────────────────────────────

/**
 * Stable fallback ColorValue when no `pendingColor` exists yet (module-scoped
 * so identity is stable across renders). Seeded in WORKING_GAMUT form —
 * `pendingColor`'s canonical storage representation.
 */
const DEFAULT_TEXT_COLOR: ColorValue = convertColorGamut(fromHex('#FFFFFF'), WORKING_GAMUT);

// ─── useTextPanel ──────────────────────────────────────────────────────────────

/**
 * useTextPanel: Self-sufficient semantic hook for TextPanel.
 *
 * Reads and writes text preferences through explicit plugin-id-keyed config
 * access (`TextOverlayAPI.configKey`) so the hook resolves to TextOverlay's
 * own config slice regardless of which container plugin mounts the panel.
 *
 * Provides currently editing or selected text layer data and attribute update
 * methods. When no target layer exists (pre-edit state), reads/writes from
 * `pendingTextData` in TextOverlay's scoped config slice to persist the user's
 * text style choices across layer creation.
 *
 * On the first hydrated render, one legacy migration mirrors `pendingTextData`
 * from the legacy CraftDrawer slice (read-only, by literal key) into this
 * plugin's own slice.
 */
export function useTextPanel() {
  const { state, activeFrame, activeLayer } = useEditorState();
  const { actions } = useEditorServices();

  // Explicit plugin-id-keyed config access (never ambient usePluginSelfConfig,
  // which would resolve to whichever container plugin happens to mount us).
  const [textConfig] = usePluginConfig<TextOverlayConfig>(TextOverlayAPI.configKey);
  const setTextConfig = useCallback(
    (patch: Partial<TextOverlayConfig>) => {
      actions.updatePluginConfig(TextOverlayAPI.configKey, patch);
    },
    [actions],
  );

  // Raw persisted slices for the one-time legacy migration check.
  const rawTextSlice = state.pluginConfig[TextOverlayAPI.configKey] as
    | Partial<TextOverlayConfig>
    | undefined;
  const legacyCraftSlice = state.pluginConfig[LEGACY_CRAFT_DRAWER_CONFIG_KEY] as
    | Partial<LegacyTextFields>
    | undefined;

  // One-time config migration from the legacy CraftDrawer slice into
  // TextOverlay's own slice. Runs strictly inside an effect callback and waits
  // for persisted state hydration (`state.isLoaded`) before deciding, so
  // pre-hydration renders never skip migration or clobber persisted values.
  const migratedRef = useRef(false);
  useEffect(() => {
    if (!state.isLoaded || migratedRef.current) return;
    migratedRef.current = true;

    const patch = buildTextMigrationPatch(rawTextSlice, legacyCraftSlice);
    if (patch) {
      setTextConfig(patch);
    }
  }, [state.isLoaded, rawTextSlice, legacyCraftSlice, setTextConfig]);

  // Read view: prefer TextOverlay's own slice; if it is still empty on the
  // initial hydrated frame before the migration effect commits, fall back to
  // the legacy fields read-only so the panel avoids a default-value flicker.
  const effectiveConfig: TextOverlayConfig = useMemo(() => {
    if (hasTextConfigValues(textConfig)) return textConfig;
    const legacyPatch = buildTextMigrationPatch(rawTextSlice, legacyCraftSlice);
    return legacyPatch ? { ...textConfig, ...legacyPatch } : textConfig;
  }, [textConfig, rawTextSlice, legacyCraftSlice]);

  const editingLayerId = state.interaction.signals[TextOverlayAPI.signals.editingTextLayerId] as string | null;
  const editingLayerExists = !!(editingLayerId && activeFrame?.layers.byId[editingLayerId]);

  // Gets text layer currently editing (prioritizes editing signal, followed by activeLayer)
  const targetLayerId = (editingLayerExists ? editingLayerId : null) || (activeLayer?.type === 'text' ? activeLayer.id : null);
  const targetLayer = targetLayerId && activeFrame ? activeFrame.layers.byId[targetLayerId] : null;
  // Read the MERGED layer (fast-track draft + slow track), not the raw Redux
  // layer: while an inline text editing session is live, typed content and
  // live box geometry live only in the volatile draft — the slow track is
  // frozen until the session's commit exit. A direct read per render keeps
  // the panel's control values on the live truth; no reactive subscription is
  // needed (style writes land in the slow track through ledgered commands and
  // re-render this hook anyway). Outside a session this degenerates to the
  // plain Redux layer.
  const liveTargetLayer = targetLayerId && activeFrame ? actions.fast.latestLayer(activeFrame.id, targetLayerId) : null;
  const layerTextData = liveTargetLayer?.crafts?.textData ?? targetLayer?.crafts?.textData;

  // ─── Pending Text Data (pre-edit state persistence) ─────────────────────────
  const pendingTextData = effectiveConfig.pendingTextData || DEFAULT_TEXT_STYLE;

  // Resolution-adaptive reference font size (used as fallback when user hasn't explicitly set a preference)
  const referenceFontSize = activeFrame
    ? getReferenceFontSize(activeFrame.canvas.w, activeFrame.canvas.h)
    : 24;

  // Read fontSize directly from raw effective config (bypasses DEFAULT_TEXT_STYLE fallback).
  // Only truthy when user has explicitly changed font size in the panel.
  const userExplicitFontSize = effectiveConfig.pendingTextData?.fontSize;

  /**
   * Synthesized textData: When a target layer exists, use layer's textData;
   * otherwise use pendingTextData to drive the panel UI.
   *
   * For fontSize: uses explicit user preference if set,
   * otherwise falls back to resolution-adaptive reference size.
   */
  const textData: TextLayerData | undefined = useMemo(() => {
    if (layerTextData) return layerTextData;
    return {
      content: '',
      fontFamily: pendingTextData.fontFamily ?? DEFAULT_TEXT_STYLE.fontFamily,
      fontSize: userExplicitFontSize ?? referenceFontSize,
      fontWeight: pendingTextData.fontWeight ?? DEFAULT_TEXT_STYLE.fontWeight,
      align: pendingTextData.align ?? DEFAULT_TEXT_STYLE.align,
      lineHeight: pendingTextData.lineHeight ?? DEFAULT_TEXT_STYLE.lineHeight,
      letterSpacing: pendingTextData.letterSpacing ?? DEFAULT_TEXT_STYLE.letterSpacing,
      verticalAlign: pendingTextData.verticalAlign ?? DEFAULT_TEXT_STYLE.verticalAlign,
      italic: pendingTextData.italic ?? DEFAULT_TEXT_STYLE.italic,
      underline: pendingTextData.underline ?? DEFAULT_TEXT_STYLE.underline,
      strikethrough: pendingTextData.strikethrough ?? DEFAULT_TEXT_STYLE.strikethrough,
      color: DEFAULT_TEXT_COLOR, // placeholder, actual color managed by ColorOptions
      boxMode: 'auto',
    } as TextLayerData;
  }, [layerTextData, pendingTextData, userExplicitFontSize, referenceFontSize]);

  const updateTextData = useCallback(
    (patch: Partial<TextLayerData>) => {
      if (!targetLayerId || !layerTextData) {
        // Pre-edit state: persist to pendingTextData in TextOverlay's scoped config
        const pendingPatch = pickStyleFields(patch);

        if (Object.keys(pendingPatch).length > 0) {
          setTextConfig({
            pendingTextData: { ...pendingTextData, ...pendingPatch },
          });
        }
        return;
      }

      if (!activeFrame) return;

      // Editing and pre-edit states share ONE ledgered path: session-start
      // rebased the history checkpoint, so the undoable style command works
      // identically in both — the in-session adjustment becomes its own undo
      // step instead of being folded into the session. The raw-edit flush
      // first gives typing its own step (otherwise the command's baseline
      // diff would swallow the un-ledgered keystrokes above the checkpoint).
      if (TEXT_SESSION_RAW_EDITS.pending) {
        actions.history.commitCheckpoint(activeFrame.id);
        TEXT_SESSION_RAW_EDITS.pending = false;
      }
      actions.executeCommand(TextOverlayAPI.commands.updateProperties.uid, {
        frameId: activeFrame.id,
        layerId: targetLayerId,
        patch,
      });

      // Also sync to pendingTextData so next layer creation uses latest settings
      const pendingSync = pickStyleFields(patch);

      if (Object.keys(pendingSync).length > 0) {
        setTextConfig({
          pendingTextData: { ...pendingTextData, ...pendingSync },
        });
      }
    },
    [actions, activeFrame, targetLayerId, layerTextData, pendingTextData, setTextConfig],
  );

  /**
   * updateTextDataLive: non-undoable write for continuous input (slider drag).
   * Both states route through the live twin of cmd.update_properties so the
   * box re-measures per step. In the editing session the command is ledgered
   * against the checkpoint rebased at session start; the pending-typing flush
   * runs at most once per gesture (the first live step), so the keystrokes
   * before the drag get their own step and the release's undoable command
   * records just the drag.
   */
  const updateTextDataLive = useCallback(
    (patch: Partial<TextLayerData>) => {
      if (!targetLayerId || !layerTextData) {
        // Pre-edit state: same as updateTextData (write to pendingTextData)
        const pendingPatch = pickStyleFields(patch);

        if (Object.keys(pendingPatch).length > 0) {
          setTextConfig({
            pendingTextData: { ...pendingTextData, ...pendingPatch },
          });
        }
        return;
      }

      if (!activeFrame) return;
      if (TEXT_SESSION_RAW_EDITS.pending) {
        actions.history.commitCheckpoint(activeFrame.id);
        TEXT_SESSION_RAW_EDITS.pending = false;
      }
      actions.executeCommand(TextOverlayAPI.commands.updatePropertiesLive.uid, {
        frameId: activeFrame.id,
        layerId: targetLayerId,
        patch,
      });
    },
    [actions, activeFrame, targetLayerId, layerTextData, pendingTextData, setTextConfig],
  );

  // ─── Color Synchronization ──────────────────────────────────────────────────
  const [colorConfig] = usePluginConfig<{ pendingColor?: ColorValue }>(ColorOptionsAPI.configKey);
  const globalColor: ColorValue = colorConfig?.pendingColor ?? DEFAULT_TEXT_COLOR;
  const textColor: ColorValue = layerTextData?.color || globalColor;

  const updateTextColor = useCallback(
    (color: ColorValue) => {
      // `pendingColor` / `textData.color` persist in WORKING_GAMUT form — the
      // picker hands in a view-gamut value. The chip is mirrored directly
      // (plain config write, not the chip's own apply path) so this panel
      // control never announces itself back to the subscription below.
      const stored = convertColorGamut(color, WORKING_GAMUT);
      actions.updatePluginConfig(ColorOptionsAPI.configKey, { pendingColor: stored });
      if (targetLayerId && layerTextData) {
        updateTextData({ color: stored });
      }
    },
    [actions, targetLayerId, layerTextData, updateTextData],
  );

  const updateTextColorLive = useCallback(
    (color: ColorValue) => {
      const stored = convertColorGamut(color, WORKING_GAMUT);
      actions.updatePluginConfig(ColorOptionsAPI.configKey, { pendingColor: stored });
      if (targetLayerId && layerTextData) {
        updateTextDataLive({ color: stored });
      }
    },
    [actions, targetLayerId, layerTextData, updateTextDataLive],
  );

  // ─── Mount-time cleanup: clear stale fontSize from legacy sync behavior ─────
  // Older persisted configs always synced fontSize to pendingTextData; adaptive
  // sizing requires fontSize to only be present when the user explicitly sets
  // it via the panel. Waits for `state.isLoaded` so it never runs pre-hydration.
  const didCleanupRef = useRef(false);
  useEffect(() => {
    if (!state.isLoaded || didCleanupRef.current) return;
    didCleanupRef.current = true;
    if (effectiveConfig.pendingTextData?.fontSize !== undefined && !targetLayerId) {
      setTextConfig({
        pendingTextData: { ...effectiveConfig.pendingTextData, fontSize: undefined },
      });
    }
  }, [state.isLoaded, effectiveConfig.pendingTextData, targetLayerId, setTextConfig]);

  // ─── Layer Selection Change: mirror the layer into the global chip + pending style ─
  // One-way, selection-driven only. The reverse direction (global chip ->
  // layer) is NOT derived by diffing `pendingColor` against the layer color:
  // a diff cannot tell a user edit from a history restore, so an undo that put
  // the layer color back would get overwritten with the stale chip color. The
  // chip announces user applications explicitly instead (see below).
  const lastTargetLayerIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (targetLayerId === lastTargetLayerIdRef.current) return;
    lastTargetLayerIdRef.current = targetLayerId;
    if (!targetLayerId || !layerTextData) return;

    // Synchronize color of selected layer to global Color Options,
    // normalized to the WORKING_GAMUT storage form.
    if (layerTextData.color) {
      actions.updatePluginConfig(ColorOptionsAPI.configKey, {
        pendingColor: convertColorGamut(layerTextData.color, WORKING_GAMUT),
      });
    }
    // Sync selected layer's text style to pendingTextData.
    // fontSize is intentionally CLEARED on layer selection change:
    // - Only persisted when user explicitly changes it in the panel (updateTextData)
    // - Allows getReferenceFontSize() to serve as the adaptive default for new
    //   layer creation on different canvas sizes
    setTextConfig({
      pendingTextData: {
        fontSize: undefined, // Clear: adaptive default will be used for new layers
        fontFamily: layerTextData.fontFamily || DEFAULT_TEXT_STYLE.fontFamily,
        fontWeight: layerTextData.fontWeight || DEFAULT_TEXT_STYLE.fontWeight,
        align: layerTextData.align || DEFAULT_TEXT_STYLE.align,
        lineHeight: layerTextData.lineHeight || DEFAULT_TEXT_STYLE.lineHeight,
        letterSpacing: layerTextData.letterSpacing ?? DEFAULT_TEXT_STYLE.letterSpacing,
        verticalAlign: layerTextData.verticalAlign ?? DEFAULT_TEXT_STYLE.verticalAlign,
        italic: layerTextData.italic ?? DEFAULT_TEXT_STYLE.italic,
        underline: layerTextData.underline ?? DEFAULT_TEXT_STYLE.underline,
        strikethrough: layerTextData.strikethrough ?? DEFAULT_TEXT_STYLE.strikethrough,
      },
    });
  }, [targetLayerId, layerTextData, actions, setTextConfig]);

  // ─── Global chip -> selected text layer: explicit user action only ──────────
  // The global color chip announces every USER application (picker drag step,
  // release, sampler pick). With a text layer targeted, a live step writes
  // through the live path and the commit writes through the undoable command —
  // the same two-phase contract the panel's own color control uses. The event
  // carries a WORKING_GAMUT value, so no conversion here.
  useEffect(() => {
    if (!targetLayerId || !layerTextData) return;
    const onApply = (e: Event) => {
      const { color, phase } = (e as CustomEvent<ColorOptionsApplyEventDetail>).detail;
      if (phase === 'commit') updateTextData({ color });
      else updateTextDataLive({ color });
    };
    window.addEventListener(ColorOptionsAPI.events.apply, onApply);
    return () => window.removeEventListener(ColorOptionsAPI.events.apply, onApply);
  }, [targetLayerId, layerTextData, updateTextData, updateTextDataLive]);

  return useMemo(
    () => ({
      targetLayer,
      textData,
      updateTextData,
      updateTextDataLive,
      textColor,
      updateTextColor,
      updateTextColorLive,
    }),
    [
      targetLayer,
      textData,
      updateTextData,
      updateTextDataLive,
      textColor,
      updateTextColor,
      updateTextColorLive,
    ],
  );
}
