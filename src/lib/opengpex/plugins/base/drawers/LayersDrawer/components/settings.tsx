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

import { usePluginSelfConfig } from '@opengpex/editor/core/context';
import { Layers } from 'lucide-react';
import FunctionTabs from '@opengpex/editor/widgets/FunctionTabs';
import * as P from '../protocols';

/**
 * LayersSettings: Settings panel contribution for the Layers drawer.
 *
 * Single preference: the maximum number of layer rows visible in the list
 * before it scrolls. Discrete steps rather than a free-form number so the
 * list height stays predictable across sessions; an absent config field
 * resolves to the documented default (15 rows).
 */
export function LayersSettings() {
  const [config, updateConfig] = usePluginSelfConfig<P.LayersDrawerConfig>();
  const limit = config.visibleRowLimit ?? P.DEFAULT_VISIBLE_ROW_LIMIT;

  return (
    <div className="flex flex-col gap-3">
      <h5 className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-widest pl-1">
        Layers
      </h5>

      <div className="flex flex-col gap-2 p-2.5 rounded-xl bg-[var(--bg-stage)] border border-[var(--border-subtle)]">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-3 flex-shrink-0">
            <div className="w-7 h-7 rounded-lg flex-shrink-0 flex items-center justify-center bg-[var(--bg-stage)] text-[var(--text-muted)]">
              <Layers size={13} />
            </div>
            <div className="flex flex-col items-start leading-tight text-left">
              <span className="text-[10px] font-black text-[var(--text-main)] uppercase tracking-tight">
                Visible Rows
              </span>
              <span className="text-[8px] text-[var(--text-muted)] font-bold uppercase">
                Max layer rows shown before scrolling
              </span>
            </div>
          </div>

          <div role="radiogroup" aria-label="Visible layer row limit">
            <FunctionTabs
              size="sm"
              className="w-48 shrink-0"
              options={P.VISIBLE_ROW_LIMIT_OPTIONS.map((n) => ({
                label: String(n),
                value: n,
                tooltip: `Show at most ${n} rows`,
              }))}
              value={limit}
              onChange={(next) => updateConfig({ visibleRowLimit: next })}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
