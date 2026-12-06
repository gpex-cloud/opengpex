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

/**
 * useMaskTint.ts — the mask-tint station's REACTIVE UI readers.
 *
 * The layers drawer's rows need the tint gate as React state (button active
 * styling, always-visible action cluster, collapsed group-row indicator), but
 * the station's values live in the value-mirror `transient` bag that the
 * engine reads per frame — it has no store of its own. The seam is the same
 * per-key listener machinery the interaction hooks ride: the facade's tint
 * writers `notify()` the station key after every write, and the hooks here
 * subscribe to the relevant keys via `actions.fast.subscribeInteraction` and
 * snapshot through the station's shape-guarded readers.
 *
 * COST DISCIPLINE (the drawer is hover-frame-rate sensitive): both hooks
 * subscribe with a STABLE callback (module-constant key list) and return a
 * BOOLEAN snapshot from useSyncExternalStore, so a tint write anywhere in the
 * document wakes every subscriber's snapshot check but re-renders only the
 * rows whose own derived boolean actually flipped. No per-frame work, no
 * per-row object allocation: the snapshot is computed from the stored records
 * (read by reference through the station readers) and collapses to a boolean
 * before React ever sees it.
 *
 * Row components pass a mask-id LIST only to `useAnyMaskTintActive` (the
 * collapsed group row's "any member glows" read). The list rides the snapshot
 * reader's closure — a membership change re-reads it on the next render pass
 * without resubscribing — so callers should memo the mapped ids and pass the
 * boolean straight into the indicator render.
 */

import { useCallback, useSyncExternalStore } from 'react';
import { useEditorServices } from '@opengpex/editor/core/context';
import {
  MASK_TINT_PINNED_KEY,
  MASK_TINT_TRANSIENT_KEY,
  isAnyMaskTintActive,
  isMaskTintActive,
} from './stations/maskTint';

/**
 * Builds the station-keys subscription: both hooks listen to the pinned key
 * AND the transient key (the OR gate spans both sources), fanning one
 * onStoreChange out to both per-key listener sets. The factory takes the
 * actions object so each hook keeps its own memoized subscriber.
 */
function makeStationKeysSubscriber(
  subscribeInteraction: (key: string, listener: () => void) => () => void,
): (onStoreChange: () => void) => () => void {
  return (onStoreChange: () => void) => {
    const unsubPinned = subscribeInteraction(MASK_TINT_PINNED_KEY, onStoreChange);
    const unsubTransient = subscribeInteraction(MASK_TINT_TRANSIENT_KEY, onStoreChange);
    return () => {
      unsubPinned();
      unsubTransient();
    };
  };
}

/**
 * Reactive read of ONE mask's tint gate (pinned OR transient) as a boolean.
 * The layers drawer's member rows use this for the tint button's active
 * styling and the always-visible action-cluster decision.
 */
export function useMaskTintActive(layerId: string, maskId: string): boolean {
  const { actions, volatileRef } = useEditorServices();

  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      makeStationKeysSubscriber(actions.fast.subscribeInteraction)(onStoreChange),
    [actions],
  );

  const getSnapshot = useCallback(
    () => isMaskTintActive(volatileRef.current, layerId, maskId),
    [volatileRef, layerId, maskId],
  );

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Reactive read of the group-row indicator: true when ANY of `maskIds` is
 * tint-active on `layerId`. Selector-style — one subscription per GROUP ROW
 * (not per member row), one boolean snapshot. The id list belongs in the
 * snapshot reader's closure: a membership change swaps `getSnapshot` and
 * useSyncExternalStore re-reads it on the next render pass (no missed
 * newly-pinned member), while the SUBSCRIPTION stays keyed to the store seam
 * alone — a new array identity never resubscribes. Callers should still memo
 * the list (the group rows map it off their instances prop) so identity
 * churn per unrelated render stays free.
 */
export function useAnyMaskTintActive(layerId: string, maskIds: readonly string[]): boolean {
  const { actions, volatileRef } = useEditorServices();

  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      makeStationKeysSubscriber(actions.fast.subscribeInteraction)(onStoreChange),
    [actions],
  );

  const getSnapshot = useCallback(
    () => isAnyMaskTintActive(volatileRef.current, layerId, maskIds),
    [volatileRef, layerId, maskIds],
  );

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
