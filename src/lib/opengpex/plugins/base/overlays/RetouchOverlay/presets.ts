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
 * SPDX-License-Identifier: GPL-3.0-only
 */

// ─── Retouch Size Presets ──────────────────────────────────────────────────────
//
// Preset sizes for the retouch tool family (the single Mosaic craft button and
// its five sub-modes: mosaic / heal / blur / sharpen / clone). The table lives
// here (the retouch tool's own domain) rather than in any UI drawer: both the
// CraftDrawer retouch panel and the RetouchOverlay session consume it, and
// domain data must not be owned by a UI module.
//
// `brushDiameter` is the stamp diameter shared by every sub-mode; `blockSize`
// is only meaningful to the mosaic kernel's pixelation grid.

/** Preset sizes for retouch tool family (brushDiameter, blockSize) */
export const RETOUCH_SIZE_PRESETS = {
  XS: { brushDiameter: 10, blockSize: 4 },
  S: { brushDiameter: 20, blockSize: 8 },
  M: { brushDiameter: 40, blockSize: 16 },
  L: { brushDiameter: 80, blockSize: 32 },
  XL: { brushDiameter: 160, blockSize: 64 },
} as const;
