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
 * You should have received a copy of the GNU General Public License,
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 *
 * SPDX-License-Identifier: GPL-3.0-only
 */

/**
 * The paint-stroke bake commit moved to CORE (`core/layer/services/painting.ts`,
 * `layers.paint.commit`): it is a mechanism shared by every paint
 * producer (retouch stamps AND the dab brush), so it no longer lives as a
 * plugin command. This overlay now registers no custom command of its own.
 */

import type { EditorCommand } from '@opengpex/editor/core/types';

export const RETOUCH_OVERLAY_COMMANDS: EditorCommand[] = [];
