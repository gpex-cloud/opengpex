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

import {
  CameraCenterOptions,
  CameraState,
  Dimensions,
  UIConfig,
} from '@opengpex/editor/core/types';
import { presets } from '@opengpex/editor/core/helpers/preferences';
import { geometry } from '@opengpex/editor/core/geometry';

const VIEWPORT_FIT_PADDING = presets.get('VIEWPORT_FIT_PADDING');

/**
 * Shared viewport-fit camera computation for frame creation, import, resize,
 * and viewport commands. Reads viewport dimensions and workspace insets from
 * `state.ui` so every entry point stays aligned (including bottom dock clearance).
 */
export function computeFitCamera(
  content: Dimensions,
  ui: Pick<UIConfig, 'viewportDim' | 'theme'>,
  options: Pick<CameraCenterOptions, 'fixedScale' | 'maxScale' | 'padding'> = {},
): CameraState {
  return geometry.camera.getFitCamera(ui.viewportDim, content, {
    ...(options.fixedScale !== undefined
      ? { fixedScale: options.fixedScale }
      : {
          padding: options.padding ?? VIEWPORT_FIT_PADDING,
          maxScale: options.maxScale ?? 1,
        }),
    offsetTop: ui.theme.config.insets.top,
    offsetBottom: ui.theme.config.insets.bottom,
    offsetLeft: ui.theme.config.insets.fixed.left,
    offsetRight: ui.theme.config.insets.fixed.right,
  });
}
