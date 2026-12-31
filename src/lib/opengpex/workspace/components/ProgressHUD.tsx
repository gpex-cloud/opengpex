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

import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import EditorHUD from '@opengpex/editor/widgets/EditorHUD';
import { EDITOR_Z_INDEX } from '@opengpex/editor/core/helpers/config';
import {
  subscribeProgressHud,
  type ProgressHudSnapshot,
} from '@opengpex/editor/core/helpers/progress-hud';

/**
 * Generic shell renderer for persistent progress HUD channels registered via
 * `core/helpers/progress-hud`. Anti-flicker timing is owned by the registry so
 * this component and yielding HUDs always agree on visibility.
 */
export function ProgressHUD() {
  const [entry, setEntry] = useState<ProgressHudSnapshot | null>(null);

  useEffect(() => subscribeProgressHud(setEntry), []);

  if (!entry) return null;

  return (
    <div
      className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 pointer-events-none"
      style={{ zIndex: EDITOR_Z_INDEX.MODAL.NOTIFICATION }}
    >
      <EditorHUD
        isVisible
        deferToPrompt={entry.deferToPrompt}
        type="info"
        icon={<Loader2 size={16} className="animate-spin" />}
        title={entry.title}
        subtitle={entry.subtitle}
      />
    </div>
  );
}

export default ProgressHUD;
