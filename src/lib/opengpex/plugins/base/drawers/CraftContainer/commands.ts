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

import type { EditorCommand, EditorContextValue } from '@opengpex/editor/core/types';
import { BrushOverlayAPI, type BrushOverlayConfig } from '../../overlays/BrushOverlay/protocols';
import {
  LEGACY_CRAFT_DRAWER_CONFIG_KEY,
  buildBrushMigrationPatch,
  resolveBrushConfig,
  type LegacyBrushFields,
} from '../../overlays/BrushOverlay/panel/useBrushPanel';
import { TextOverlayAPI } from '../../overlays/TextOverlay/protocols';
import { LayerUtils } from '@opengpex/editor/core/layer/utils';
import { getDynamicTextSizeMax } from '../../overlays/TextOverlay/sizing';
import * as P from './protocols';
import type { CraftType } from './protocols';

// ─── Craft Activation Helpers ──────────────────────────────────────────────────

function activateCraft(ctx: EditorContextValue, craft: CraftType) {
  const signalKey = P.CraftContainerAPI.signals.activeCraft;
  const current = ctx.scoped!.getSignal<P.ActiveCraft>(P.SIGNAL_ACTIVE_CRAFT, null);

  // Restore is a sub-mode of eraser, so clicking eraser while in restore also deactivates.
  if (current === craft || (craft === 'eraser' && current === 'restore')) {
    ctx.actions.setInteraction({
      interactionMode: 'pan',
      activeTool: null,
      signals: { [signalKey]: null },
    });
    return;
  }

  ctx.actions.setInteraction({
    interactionMode: 'craft',
    activeTool: { mode: 'craft', signalKey, signalValue: craft },
    signals: { [signalKey]: craft },
  });
}

function deactivate(ctx: EditorContextValue) {
  const signalKey = P.CraftContainerAPI.signals.activeCraft;
  ctx.actions.setInteraction({
    interactionMode: 'pan',
    activeTool: null,
    signals: { [signalKey]: null },
  });
}

// ─── Cross-Tool Parameter & Activation Commands ────────────────────────────────

/**
 * CRAFT_CONTAINER_COMMANDS: Craft tool activation, deactivation, and cross-tool
 * keyboard shortcuts (`T`/`B`/`E`/`O`/`U`/`P`/`V`, `[`/`]`, `Alt+[`/`]`, `{`/`}`).
 */
export const CRAFT_CONTAINER_COMMANDS = {
  setCraft: {
    id: P.CMD_SET_CRAFT,
    name: 'Activate Craft Tool',
    execute: (ctx: EditorContextValue, payload: { craft: CraftType }) => {
      activateCraft(ctx, payload.craft);
    },
  } as EditorCommand<{ craft: CraftType }, void>,

  setCraftText: {
    id: P.CMD_SET_CRAFT_TEXT,
    name: 'Text Tool',
    category: 'Drawing',
    execute: (ctx: EditorContextValue) => {
      activateCraft(ctx, 'text');
    },
    shortcut: { key: 't' },
  } as EditorCommand<void, void>,

  setCraftBrush: {
    id: P.CMD_SET_CRAFT_BRUSH,
    name: 'Brush Tool',
    category: 'Drawing',
    execute: (ctx: EditorContextValue) => {
      activateCraft(ctx, 'brush');
    },
    shortcut: { key: 'b' },
  } as EditorCommand<void, void>,

  setCraftEraser: {
    id: P.CMD_SET_CRAFT_ERASER,
    name: 'Eraser Tool',
    category: 'Drawing',
    execute: (ctx: EditorContextValue) => {
      activateCraft(ctx, 'eraser');
    },
    shortcut: { key: 'e' },
  } as EditorCommand<void, void>,

  setCraftRetouch: {
    id: P.CMD_SET_CRAFT_RETOUCH,
    name: 'Retouch Tool',
    category: 'Drawing',
    execute: (ctx: EditorContextValue) => {
      activateCraft(ctx, 'retouch');
    },
    shortcut: { key: 'o' },
  } as EditorCommand<void, void>,

  setCraftMarker: {
    id: P.CMD_SET_CRAFT_MARKER,
    name: 'Marker Tool',
    category: 'Drawing',
    execute: (ctx: EditorContextValue) => {
      activateCraft(ctx, 'marker');
    },
    shortcut: { key: 'u' },
  } as EditorCommand<void, void>,

  setCraftPen: {
    id: P.CMD_SET_CRAFT_PEN,
    name: 'Pen Tool',
    category: 'Drawing',
    execute: (ctx: EditorContextValue) => {
      activateCraft(ctx, 'pen');
    },
    shortcut: { key: 'p' },
  } as EditorCommand<void, void>,

  deactivateCraft: {
    id: P.CMD_DEACTIVATE_CRAFT,
    name: 'Deactivate Craft Tool',
    category: 'Drawing',
    execute: (ctx: EditorContextValue) => {
      deactivate(ctx);
    },
    shortcut: { key: 'v' },
  } as EditorCommand<void, void>,

  brushSizeUp: {
    id: P.CMD_BRUSH_SIZE_UP,
    name: 'Increase Brush Size',
    category: 'Drawing',
    execute: (ctx: EditorContextValue) => {
      adjustCraftSize(ctx, 1);
    },
    shortcuts: [{ key: ']' }],
  } as EditorCommand<void, void>,

  brushSizeDown: {
    id: P.CMD_BRUSH_SIZE_DOWN,
    name: 'Decrease Brush Size',
    category: 'Drawing',
    execute: (ctx: EditorContextValue) => {
      adjustCraftSize(ctx, -1);
    },
    shortcuts: [{ key: '[' }],
  } as EditorCommand<void, void>,

  brushOpacityUp: {
    id: P.CMD_BRUSH_OPACITY_UP,
    name: 'Increase Brush Opacity',
    category: 'Drawing',
    execute: (ctx: EditorContextValue) => {
      adjustBrushOpacity(ctx, 10);
    },
    // Alt+] increases brush opacity by 10%
    shortcuts: [{ key: ']', alt: true }],
  } as EditorCommand<void, void>,

  brushOpacityDown: {
    id: P.CMD_BRUSH_OPACITY_DOWN,
    name: 'Decrease Brush Opacity',
    category: 'Drawing',
    execute: (ctx: EditorContextValue) => {
      adjustBrushOpacity(ctx, -10);
    },
    // Alt+[ decreases brush opacity by 10%
    shortcuts: [{ key: '[', alt: true }],
  } as EditorCommand<void, void>,

  brushHardnessUp: {
    id: P.CMD_BRUSH_HARDNESS_UP,
    name: 'Increase Brush Hardness',
    category: 'Drawing',
    execute: (ctx: EditorContextValue) => {
      adjustBrushHardness(ctx, 10);
    },
    // Shift+] (}) increases brush hardness by 10%
    shortcuts: [{ key: '}', shift: true }],
  } as EditorCommand<void, void>,

  brushHardnessDown: {
    id: P.CMD_BRUSH_HARDNESS_DOWN,
    name: 'Decrease Brush Hardness',
    category: 'Drawing',
    execute: (ctx: EditorContextValue) => {
      adjustBrushHardness(ctx, -10);
    },
    // Shift+[ ({) decreases brush hardness by 10%
    shortcuts: [{ key: '{', shift: true }],
  } as EditorCommand<void, void>,
};

// ─── Shortcut Helpers ──────────────────────────────────────────────────────────

function isBrushFamilyCraft(craft: string | null): boolean {
  return craft === 'brush' || craft === 'eraser' || craft === 'restore';
}

function readBrushSlices(ctx: EditorContextValue): {
  ownSlice: BrushOverlayConfig | undefined;
  legacySlice: LegacyBrushFields | undefined;
  effective: BrushOverlayConfig;
} {
  const pluginConfig = ctx.state.pluginConfig;
  const ownSlice = pluginConfig?.[BrushOverlayAPI.configKey] as BrushOverlayConfig | undefined;
  const legacySlice = pluginConfig?.[LEGACY_CRAFT_DRAWER_CONFIG_KEY] as LegacyBrushFields | undefined;
  return {
    ownSlice,
    legacySlice,
    effective: resolveBrushConfig(ownSlice, legacySlice),
  };
}

function adjustCraftSize(ctx: EditorContextValue, direction: 1 | -1): void {
  const containerCraft =
    (ctx.state.interaction.signals[P.CraftContainerAPI.signals.activeCraft] as
      | string
      | null
      | undefined) ?? null;

  const frameId = ctx.state.activeFrameId;
  const activeFrame = frameId ? ctx.state.frames.byId[frameId] : null;
  const activeLayer = activeFrame?.activeLayerId
    ? activeFrame.layers.byId[activeFrame.activeLayerId]
    : null;

  // Support adjusting text size with the same hotkeys when in text tool or
  // when a text layer is selected in pan mode.
  if (
    containerCraft === 'text' ||
    (containerCraft === null && activeLayer?.type === 'text')
  ) {
    if (activeLayer && activeLayer.type === 'text' && activeLayer.crafts?.textData) {
      const currentSize = activeLayer.crafts.textData.fontSize || 24;
      // Dynamic step: finer control at small sizes, coarser at large sizes.
      const step = currentSize < 50 ? 1 : currentSize < 200 ? 2 : 4;
      const targetSize = currentSize + step * direction;
      const dynamicMax = getDynamicTextSizeMax(activeFrame?.canvas.w, activeFrame?.canvas.h);
      const newSize = Math.max(6, Math.min(dynamicMax, targetSize));

      const editingLayerId = ctx.state.interaction.signals[
        TextOverlayAPI.signals.editingTextLayerId
      ] as string | null;
      if (editingLayerId) {
        // Member-level container change: merge through the single patchCraft
        // channel so sibling payloads in the container survive.
        ctx.actions.updateLayer(frameId!, activeLayer.id, LayerUtils.patchCraft(activeLayer, {
          textData: { ...activeLayer.crafts.textData, fontSize: newSize },
        }));
      } else {
        ctx.actions.executeCommand(TextOverlayAPI.commands.updateProperties.uid, {
          frameId: frameId!,
          layerId: activeLayer.id,
          patch: { fontSize: newSize },
        });
      }
      ctx.actions.notifyHUD(`Text Size: ${newSize}px`, 'info');
    }
    return;
  }

  if (!isBrushFamilyCraft(containerCraft)) return;

  const { ownSlice, legacySlice, effective } = readBrushSlices(ctx);
  const currentSize = effective.brushSize || 12;

  // Round to nearest multiple of 5 first, then adjust by 5.
  const rounded = Math.round(currentSize / 5) * 5;
  const newSize = Math.max(1, Math.min(500, rounded + 5 * direction));

  const patch: Partial<BrushOverlayConfig> = {
    ...(buildBrushMigrationPatch(ownSlice, legacySlice) ?? {}),
    brushSize: newSize,
  };
  ctx.actions.updatePluginConfig(BrushOverlayAPI.configKey, patch);
  ctx.actions.notifyHUD(`Size: ${newSize}px`, 'info');
}

function adjustBrushOpacity(ctx: EditorContextValue, delta: number): void {
  const containerCraft =
    (ctx.state.interaction.signals[P.CraftContainerAPI.signals.activeCraft] as
      | string
      | null
      | undefined) ?? null;
  if (!isBrushFamilyCraft(containerCraft)) return;

  const { ownSlice, legacySlice, effective } = readBrushSlices(ctx);
  const currentOpacity = effective.brushOpacity ?? 100;
  const newOpacity = Math.max(10, Math.min(100, currentOpacity + delta));

  const patch: Partial<BrushOverlayConfig> = {
    ...(buildBrushMigrationPatch(ownSlice, legacySlice) ?? {}),
    brushOpacity: newOpacity,
  };
  ctx.actions.updatePluginConfig(BrushOverlayAPI.configKey, patch);
  ctx.actions.notifyHUD(`Opacity: ${newOpacity}%`, 'info');
}

function adjustBrushHardness(ctx: EditorContextValue, delta: number): void {
  const containerCraft =
    (ctx.state.interaction.signals[P.CraftContainerAPI.signals.activeCraft] as
      | string
      | null
      | undefined) ?? null;
  if (!isBrushFamilyCraft(containerCraft)) return;

  const { ownSlice, legacySlice, effective } = readBrushSlices(ctx);
  const currentHardness = effective.brushHardness ?? 80;
  const newHardness = Math.max(0, Math.min(100, currentHardness + delta));

  const patch: Partial<BrushOverlayConfig> = {
    ...(buildBrushMigrationPatch(ownSlice, legacySlice) ?? {}),
    brushHardness: newHardness,
  };
  ctx.actions.updatePluginConfig(BrushOverlayAPI.configKey, patch);
  ctx.actions.notifyHUD(`Hardness: ${newHardness}%`, 'info');
}
