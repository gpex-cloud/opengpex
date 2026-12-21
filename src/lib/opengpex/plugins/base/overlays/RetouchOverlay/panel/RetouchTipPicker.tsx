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

'use client';

import React, { useCallback, useMemo, useSyncExternalStore } from 'react';
import { useEditorServices } from '@opengpex/editor/core/context';
import type { BrushDefinition } from '@opengpex/editor/core/types/brush';
import { BrushTipPicker } from '@opengpex/editor/core/brush/BrushTipPicker';
import { RetouchOverlayAPI } from '../protocols';
import {
  buildRetouchPickPatch,
  isRetouchDefinitionModified,
  resolveRetouchDialView,
} from './retouchKeyMap';

/**
 * RetouchTipPicker — the retouch panel's brush-tip row (clone section): a
 * thin posture shell over the shared core `BrushTipPicker` bound to the
 * RETOUCH tool slot (the shell resolves the slot's active definition and the
 * custom list; the shared component never reads or writes slots). The pick
 * writes the retouch slot ONLY — the brush and eraser slots are different
 * memories, so this never moves what the other tools paint or dial.
 *
 * It is a pure picker by design: no search, no custom-brush management —
 * the retouch posture only consumes what the definitions and its own tuned
 * account carry. The pick backfills the panel's tip dials (Hardness for
 * analytic tips, the Brush Tip Parameters dials from the retouch account
 * entry or the definition defaults) through `buildRetouchPickPatch`.
 */
export const RetouchTipPicker = React.memo(function RetouchTipPicker() {
  const { brushes, actions } = useEditorServices();

  // Slot snapshots (useSyncExternalStore contract: stable refs between
  // mutations — the registry hands back the STORED definition objects).
  const activeDef = useSyncExternalStore(
    brushes.subscribe,
    () => brushes.resolveActiveBrushForTool('retouch'),
  );
  const customs = useSyncExternalStore(brushes.subscribe, () => brushes.customs);
  // The retouch tool's OWN tuned account entry for the slot's active brush
  // (absent = this posture never dialed it): the modified-dot's effective
  // dial view is resolved from exactly this, through the same resolver the
  // panel's dial display and the stroke factory run (the config slice is
  // withheld — the dot compares the ACCOUNT view against the definition).
  const tuned = useSyncExternalStore(
    brushes.subscribe,
    () => brushes.getTunedParams('retouch', brushes.getActiveBrushId('retouch') ?? ''),
  );

  const pick = useCallback(
    (def: BrushDefinition) => {
      // The retouch slot is the ONLY slot this picker moves.
      brushes.setActiveBrushId('retouch', def.id);
      // Tip-dial backfill (the brush library's pick convention, scoped to the
      // retouch posture): dials seed from this tool's own tuned account entry
      // for the brush, falling back to its definition defaults; an analytic
      // tip also re-seeds the Hardness dial from the tip's authored hardness.
      actions.updatePluginConfig(
        RetouchOverlayAPI.configKey,
        buildRetouchPickPatch(def, brushes.getTunedParams('retouch', def.id)),
      );
    },
    [brushes, actions],
  );

  // The slot's resolved definition; an empty/stale slot still shows a real
  // brush (the registry's factory default) so the row never blanks.
  const display: BrushDefinition = activeDef ?? brushes.builtins[0]!;

  // The trigger's modified dot — the brush card's dot semantics on the
  // retouch posture's own key shape: true while the slot's effective dial
  // view (its own tuned account entry, falling back to the definition
  // defaults) sits away from the definition's defaults. A fresh pick whose
  // account is absent reads pristine by construction, and so does a
  // pre-expansion entry: the resolver's absent-field rule reads every dial
  // the entry never carried off the definition.
  const isModified = useMemo(
    () => isRetouchDefinitionModified(resolveRetouchDialView(display, undefined, tuned), display),
    [tuned, display],
  );

  return (
    <BrushTipPicker
      activeDef={display}
      customs={customs}
      onPick={pick}
      modified={isModified}
      triggerLabel="Open brush tip list"
    />
  );
});
