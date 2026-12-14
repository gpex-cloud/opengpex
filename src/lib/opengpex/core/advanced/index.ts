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

import { EditorContextValue, EditorCommand, BuiltCommand } from '@opengpex/editor/core/types';
import { FrameCreateCommands } from './commands/frame/create';
import { FramePackCommands } from './commands/frame/pack';
import { FrameRevertCommands } from './commands/frame/revert';
import { FrameRemoveCommands } from './commands/frame/remove';
import { FrameResizeCommands } from './commands/frame/resize';
import { FrameExportCommands } from './commands/frame/export';
import { LayerToggleCommands } from './commands/layer/toggle';
import { LayerMergeCommands } from './commands/layer/merge';
import { LayerClipCommands } from './commands/layer/clip';
import { LayerCmdJCommands } from './commands/layer/cmdj';
import { LayerMaskCommands } from './commands/layer/vmask';
import { LayerBitmapMaskCommands } from './commands/layer/bmask';
import { LayerClippingMaskCommands } from './commands/layer/cmask';
import { LayerAdjustMaskCommands } from './commands/layer/amask';
import { LayerEffectCommands } from './commands/layer/effects';
import { LayerFilterCommands } from './commands/layer/filters';
import { ViewportTranslateCommands } from './commands/viewport/translate';
import { SystemAssetCommands } from './commands/system/assets';
import { ViewportTransformCommands } from './commands/viewport/transform';
import { FrameDraftCommands } from './commands/frame/draft';

/**
 * Advanced command protocol definitions
 */
export * from './protocols';

/**
 * Export advanced command sets
 */
export * from './commands/frame/create';
export * from './commands/frame/pack';
export * from './commands/frame/revert';
export * from './commands/frame/remove';
export * from './commands/frame/resize';
export * from './commands/frame/export';
export * from './commands/layer/toggle';
export * from './commands/layer/merge';
export * from './commands/layer/clip';
export * from './commands/layer/cmdj';
export * from './commands/layer/vmask';
export * from './commands/layer/bmask';
export * from './commands/layer/cmask';
export * from './commands/layer/amask';
export * from './commands/layer/effects';
export * from './commands/layer/filters';
export * from './commands/viewport/translate';
export * from './commands/system/assets';
export * from './commands/viewport/transform';

/**
 * Register all built-in advanced commands to the command bus
 */
export function registerAdvancedCommands(ctx: EditorContextValue['actions']) {
  const allCommandSets = [
    FrameCreateCommands,
    FramePackCommands,
    FrameRevertCommands,
    FrameRemoveCommands,
    FrameResizeCommands,
    FrameExportCommands,
    LayerToggleCommands,
    LayerMergeCommands,

    LayerClipCommands,
    LayerCmdJCommands,
    LayerMaskCommands,
    LayerBitmapMaskCommands,
    LayerClippingMaskCommands,
    LayerAdjustMaskCommands,
    LayerEffectCommands,
    LayerFilterCommands,
    ViewportTranslateCommands,
    SystemAssetCommands,
    ViewportTransformCommands,
    FrameDraftCommands,
  ];

  allCommandSets.forEach(cmdSet => {
    Object.values(cmdSet).forEach((command: EditorCommand) => {
      const builtCommand: BuiltCommand = {
        ...command,
        uid: command.id
      };
      // 1. Register execution logic
      ctx.registerCommand(builtCommand);

      // 2. Bridge shortcut registration (maintain atomic separation, manually map shortcuts)
      const shortcuts = command.shortcuts || (command.shortcut ? [command.shortcut] : []);
      shortcuts.forEach((sc, index) => {
        ctx.registerShortcut({
          id: shortcuts.length > 1 ? `${command.id}-${index}` : command.id,
          name: command.name,
          category: 'General',
          ...sc,
          action: () => ctx.executeCommand(command.id, { _shortcutKey: sc.key }),
          description: command.name
        });
      });
    });
  });
}
