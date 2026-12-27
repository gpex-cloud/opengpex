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

export const PLUGIN_ID = 'xtends.cloud_menu';
export const PLUGIN_AUTHOR = 'opengpex';

export const CMD_SAVE_TO_CLOUD = 'cmd.save_to_cloud';
export const CMD_OPEN_FROM_CLOUD = 'cmd.open_from_cloud';
export const CMD_DELETE_FROM_CLOUD = 'cmd.delete_from_cloud';

/** Default cloud API endpoint */
export const DEFAULT_CLOUD_URL = process.env.NEXT_PUBLIC_GPEX_CLOUD_URL || 'https://gpex.cloud';

/** Cloud documentation URL */
export const DOCUMENTATION_URL = `${DEFAULT_CLOUD_URL}/docs`;

/** Plugin config shape */
export interface CloudMenuConfig {
  cloudUrl: string;
}

export type SavePhase = 'IDLE' | 'PACKING' | 'UPLOADING' | 'DONE' | 'ERROR';

export interface SaveResult {
  fileId: string;
  version: number;
}

export interface SyncRecord {
  version: number;
  savedAt: string;
  /**
   * The frame's `editCounter[frameId]` value at the moment the cloud
   * copy was written (save or download). The counter is a monotonically
   * increasing physical-edit counter maintained by the core reducer, so
   * dirty detection is `currentCounter !== savedCounter` — it never rides the
   * undo stack, whose length lags/absorbs edits depending on checkpoint and
   * gesture-coalescing state.
   *
   * Records written before this field existed carry only the retired
   * `savedHistoryLength`; readers treat a missing `savedCounter` as "unknown
   * baseline" and report dirty (the safe direction — re-saving is
   * idempotent and rewrites the record with a real counter value).
   */
  savedCounter: number;
}

export { CORE_VERSION as APP_VERSION } from '@opengpex/editor/core/plugin/version';
export { MAX_SINGLE_FILE_BYTES, DEFAULT_STORAGE_QUOTA_BYTES } from '@opengpex/editor/core/cloud';
export const SYNC_STORAGE_PREFIX = 'gpex_sync_';

