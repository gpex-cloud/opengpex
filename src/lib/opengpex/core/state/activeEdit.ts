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

import type { EditorState } from '@opengpex/editor/core/types';

/**
 * Generic reader for the shared single-slot `interaction.activeEdit` focus.
 * Returns `{ target, payload }` when the current focus belongs to `owner`,
 * or `null` otherwise. Core holds no plugin types or owner literals.
 */
export function readActiveEdit<TPayload = unknown>(
  state: Pick<EditorState, 'interaction'> | undefined | null,
  owner: string,
): { target?: string; payload?: TPayload } | null {
  const focus = state?.interaction?.activeEdit;
  if (!focus || focus.owner !== owner) return null;
  return {
    target: focus.target,
    payload: focus.payload as TPayload | undefined,
  };
}
