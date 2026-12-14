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

import type { Frame, NormalizedState } from '@opengpex/editor/core/types';

/**
 * Frame/branch naming — helpers scoped to frame commands.
 */

/**
 * Compute a branch frame's `seqNum` + display name.
 *
 * Uses `max(existing sibling index) + 1` rather than `siblingCount + 1` so
 * deleting an earlier branch (e.g. removing `Branch#1` while `Branch#2` and
 * `Branch#3` remain) never causes the next branch to collide with `Branch#3`.
 *
 * @param activeFrame - The frame being branched from.
 * @param frames - Full frame store, used to scan `activeFrame`'s existing branches.
 */
export function newBranchName(activeFrame: Frame, frames: NormalizedState<Frame>): { seqNum: string; fullName: string } {
  const prefix = !activeFrame.parentId
    ? 'Branch#'
    : `${activeFrame.seqNum || 'Branch#?'}.`;

  let maxIdx = 0;
  for (const id of frames.order) {
    const f = frames.byId[id];
    if (!f || f.parentId !== activeFrame.id) continue;
    const candidate = f.seqNum ?? f.name.split('__')[1];
    if (!candidate || !candidate.startsWith(prefix)) continue;
    const suffix = candidate.slice(prefix.length);
    if (/^\d+$/.test(suffix)) {
      maxIdx = Math.max(maxIdx, Number.parseInt(suffix, 10));
    }
  }

  const nextIdx = maxIdx + 1;
  const seqNum = `${prefix}${nextIdx}`;

  const rootName = activeFrame.name.split('__')[0];
  const fullName = `${rootName}__${seqNum}`;

  return { seqNum, fullName };
}

/**
 * Synthesize a `sourceFileName` for a derived (non-imported) frame, e.g.
 * `branchFromSelection`'s composite bake: `storeBundle` never writes a `raw:`
 * blob for it (there is no original file), so leaving `sourceFileName`
 * undefined would silently depend on `ImageInfoDrawer`'s
 * `sourceFileName || activeFrame.name` fallback instead of stating a name.
 *
 * Reuses the parent's original file base name (extension stripped) when known,
 * so a rename lineage stays readable across branches; falls back to the
 * branch's own `fullName` (`newBranchName`'s result) otherwise. The extension
 * is always `.png` — the composite's `displayBlob` really is PNG-encoded
 * (`core/engine/utils/pixel-utils.ts::canvasToBlob`'s default), independent of
 * `sourceFormat`'s inherited lineage tag.
 *
 * @param fullName - The branch's own display name, used when the parent has no file name.
 * @param parentSourceFileName - The parent frame's `metadata.sourceFileName`, if any.
 */
export function newBranchSourceFileName(fullName: string, parentSourceFileName?: string): string {
  const base = parentSourceFileName ? parentSourceFileName.replace(/\.[^./]+$/, '') : fullName;
  return `${base}.png`;
}

/**
 * Generate a new frame id: `f-<base36 timestamp>-<random>-<trunk|branch>`.
 *
 * The random suffix is mandatory: batch importers create many frames in one
 * synchronous loop, so a millisecond timestamp alone collides — duplicate ids
 * corrupt id-keyed state (layer maps, frame routing) and trip React's
 * duplicate-key warning. Same discipline as the group/amask/layer generators.
 *
 * @param hasParent - Whether this frame branches off another frame (vs. a fresh trunk import).
 */
export function newFrameId(hasParent: boolean): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `f-${Date.now().toString(36)}-${rand}-${hasParent ? 'branch' : 'trunk'}`;
}

/**
 * Generate a unique group id shared by every frame of a multi-page import
 * (multi-page TIFF trunk+branch group, tagged into `frame.extra`). Mirrors the
 * `gifSequenceId` generation in `multi-gif.ts`.
 *
 * @param prefix - Group kind prefix, e.g. "tiff" → `tiff-grp-<base36 ts>-<rand>`.
 */
export function newMultiPageGroupId(prefix: string): string {
  return `${prefix}-grp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
