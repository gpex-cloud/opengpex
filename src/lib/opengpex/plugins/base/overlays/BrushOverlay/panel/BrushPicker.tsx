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

import React, { useState } from 'react';
import { useBrush } from './useBrushPanel';
import { BrushTipPicker } from '@opengpex/editor/core/brush/BrushTipPicker';

/**
 * BrushPicker: the shared brush library entry at the top of every
 * stroke-semantics panel. A thin posture shell over the shared core
 * `BrushTipPicker` (library browsing, thumbnails, selection, dropdown): the
 * shell contributes the BRUSH/ERASER posture semantics only — which tool
 * slot is displayed (via `useBrush`, resolved from the active craft), the
 * live-tip trigger thumbnail, the modified dot, the delete affordance for
 * custom brushes, and the management footer (Update / Save as New / Reset).
 *
 * The pick backfill semantics live in `useBrush.pick` (this tool's own tuned
 * entry, falling back to the definition defaults — library state flows into
 * the slider keys only on pick); the shell never touches slots itself.
 */
export const BrushPicker = React.memo(function BrushPicker({
  activeCraft,
}: {
  activeCraft: string | null;
}) {
  const { customs, activeDef, activeDisplayDef, isModified, pick, updateActive, saveAsNew, removeCustom, resetActive } =
    useBrush(activeCraft);

  const [naming, setNaming] = useState<string | null>(null);

  const commitName = () => {
    if (naming && naming.trim()) saveAsNew(naming.trim());
    setNaming(null);
  };

  return (
    <BrushTipPicker
      activeDef={activeDef}
      customs={customs}
      onPick={(def) => pick(def.id)}
      onClose={() => setNaming(null)}
      // The card thumbnail draws the LIVE tip (dialed tip keys ride on the
      // definition's defaults) so it shows what the brush will actually draw
      // right now; dropdown rows keep their definition defaults.
      displayDef={activeDisplayDef}
      modified={isModified}
      searchable
      onDeleteCustom={(id) => removeCustom(id)}
      triggerLabel="Open brush library"
      footer={
        naming === null ? (
          <>
            <span className="flex-1 text-[8px] text-[var(--text-muted)] truncate">
              {isModified ? 'Modified — update or reset' : ''}
            </span>
            {isModified && (
              <button
                type="button"
                onClick={resetActive}
                className="px-2 py-1 rounded-md text-[9px] font-black uppercase tracking-tight text-indigo-600 dark:text-indigo-400 hover:bg-indigo-500/10 outline-none transition-colors cursor-pointer"
              >
                Reset
              </button>
            )}
            <button
              type="button"
              onClick={updateActive}
              disabled={activeDef.builtin || !isModified}
              className="px-2 py-1 rounded-md text-[9px] font-black uppercase tracking-tight text-indigo-600 dark:text-indigo-400 hover:bg-indigo-500/10 disabled:opacity-40 disabled:hover:bg-transparent outline-none transition-colors cursor-pointer disabled:cursor-default"
            >
              Update
            </button>
          </>
        ) : (
          <input
            type="text"
            autoFocus
            value={naming}
            onChange={(e) => setNaming(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitName();
              if (e.key === 'Escape') setNaming(null);
            }}
            onBlur={commitName}
            placeholder="Brush name"
            className="flex-1 h-6 px-1.5 text-[10px] font-bold bg-[var(--bg-stage)] border border-zinc-200/80 dark:border-white/10 rounded-md outline-none focus:border-indigo-500/50 text-[var(--text-main)]"
          />
        )
      }
    />
  );
});
