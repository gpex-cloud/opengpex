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

/**
 * PresetsDrawer commands — the apply / re-tier / reset trio of the preset
 * library, migrated here from the AdjustmentDrawer (the look-library
 * ownership model: the grade KERNEL stays shared in
 * `PresetsDrawer/presets/`; the commands live with the drawer
 * that owns the custom list).
 *
 * Undo contract: `beginLookEdit` is the undoable empty checkpoint; the
 * three writers are NON-undoable inside it, so one click is exactly ONE
 * undo step no matter how many layers / filter entries a look touches.
 */

import { EditorCommand, type EditorContextValue } from '@opengpex/editor/core/types';
import {
  buildLookResetWrites,
  buildLookWrites,
} from '@opengpex/editor/plugins/base/drawers/PresetsDrawer/presets/preset-apply';
import { getGradePreset } from '@opengpex/editor/plugins/base/drawers/PresetsDrawer/presets/preset-data';
import * as P from './protocols';
import type { PresetsDrawerConfig } from './protocols';

/**
 * Resolve a preset id across BOTH sources: the built-in table first (shared
 * single source), then the user's saved customs in THIS drawer's plugin
 * config — never the legacy AdjustmentDrawer config (ownership migrated).
 */
function resolveLookForApply(ctx: EditorContextValue, presetId: string) {
  return (
    getGradePreset(presetId) ??
    (ctx.scoped?.selfConfig as PresetsDrawerConfig | undefined)?.customFilterPresets?.find(
      (p) => p.id === presetId,
    )
  );
}

/**
 * Drop the AdjustmentDrawer panels' edit-target when a look application
 * rebuilds the grade chain — a target pointing at a preset-owned mask would
 * reference a removed entry. Guarded to the legacy drawer's own ownership so
 * an edit session on a MANUAL mask (which the look never touches) survives.
 */
function clearAdjustmentEditTarget(ctx: EditorContextValue) {
  // Optional chain: minimal test-harness contexts may not carry the action API.
  if (ctx.state?.interaction?.activeEdit?.owner === P.ADJUSTMENTS_DRAWER_UID) {
    ctx.actions.setActiveEdit?.(null);
  }
}

export const PRESETS_COMMANDS = {
  beginLookEdit: {
    id: P.CMD_BEGIN_LOOK_EDIT,
    name: 'Begin Preset Edit',
    undoable: true,
    execute: () => {},
  } as EditorCommand<void, void>,

  applyLook: {
    id: P.CMD_APPLY_LOOK,
    name: 'Apply Preset Look',
    execute: (
      ctx: EditorContextValue,
      payload: { presetId: string; strength: number },
    ) => {
      const { activeFrame, activeLayer, actions } = ctx;
      if (!activeFrame || !activeLayer) return;
      const host = ctx.layers.factory.findHostOfLayer(activeLayer.id);
      if (payload.presetId === 'none') {
        // Second-click reset: the WHOLE look both sides. Hand-written work
        // survives; a no-op reset writes nothing.
        const writes = buildLookResetWrites(activeLayer, host?.layer ?? activeLayer, 'both');
        for (const w of writes) actions.updateLayer(activeFrame.id, w.layerId, w.patch);
        return;
      }
      const preset = resolveLookForApply(ctx, payload.presetId);
      if (!preset) return; // Silently ignore unknown ids.
      const writes = buildLookWrites(
        ctx,
        host?.frame ?? activeFrame,
        activeLayer,
        host?.layer ?? activeLayer,
        preset,
        payload.strength,
      );
      if (!writes) return;
      // Preset apply rebuilds the grade chain with fresh ids — a legacy
      // drawer edit target pointing at a preset-owned mask would dangle.
      clearAdjustmentEditTarget(ctx);
      // A host write targets its own frame; the grading write targets the
      // active frame. Both land inside the caller's single checkpoint.
      const writePatch = (w: { layerId: string; patch: Record<string, unknown> }) =>
        actions.updateLayer(
          host && w.layerId === host.layer.id ? host.frame.id : activeFrame.id,
          w.layerId,
          w.patch,
        );
      for (const w of writes) writePatch(w);
    },
  } as EditorCommand<{ presetId: string; strength: number }, void>,

  updateLook: {
    id: P.CMD_UPDATE_LOOK,
    name: 'Update Preset Look Strength',
    execute: (
      ctx: EditorContextValue,
      payload: { presetId: string; strength: number },
    ) => {
      const { activeFrame, activeLayer, actions } = ctx;
      if (!activeFrame || !activeLayer) return;
      const preset = resolveLookForApply(ctx, payload.presetId);
      if (!preset) return;
      const host = ctx.layers.factory.findHostOfLayer(activeLayer.id);
      const writes = buildLookWrites(
        ctx,
        host?.frame ?? activeFrame,
        activeLayer,
        host?.layer ?? activeLayer,
        preset,
        payload.strength,
      );
      if (!writes) return;
      clearAdjustmentEditTarget(ctx);
      const writePatch = (w: { layerId: string; patch: Record<string, unknown> }) =>
        actions.updateLayer(
          host && w.layerId === host.layer.id ? host.frame.id : activeFrame.id,
          w.layerId,
          w.patch,
        );
      for (const w of writes) writePatch(w);
    },
  } as EditorCommand<{ presetId: string; strength: number }, void>,

  resetLook: {
    id: P.CMD_RESET_LOOK,
    name: 'Reset Preset Look',
    execute: (ctx: EditorContextValue) => {
      const { activeFrame, activeLayer, actions } = ctx;
      if (!activeFrame || !activeLayer) return;
      // Whole-look reset, both sides. One-sided scopes have no UI on
      // purpose — per-instance deletion lives in the LayersDrawer rows —
      // but the kernel still speaks scopes (the tests and future surfaces
      // reuse `buildLookResetWrites` directly).
      const host = ctx.layers.factory.findHostOfLayer(activeLayer.id);
      const writes = buildLookResetWrites(
        activeLayer,
        host?.layer ?? activeLayer,
        'both',
      );
      for (const w of writes) actions.updateLayer(activeFrame.id, w.layerId, w.patch);
    },
  } as EditorCommand<void, void>,
};
