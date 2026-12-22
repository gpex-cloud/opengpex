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

import { useCallback, useEffect, useMemo, useRef } from 'react';

// ─── useDragEditGesture ──────────────────────────────────────────────────────────

/**
 * useDragEditGesture — gesture bookending for filter/grade/effect panels.
 *
 * Panels invoke `begin()` on `pointerdown` to fire an undoable checkpoint
 * command (empty-body command whose sole purpose is to snapshot layer state
 * into TimeTravel history). During drag, panels call their update commands
 * with the live state (each write is non-undoable so the intermediate
 * mutations collapse). `end()` closes the gesture (nothing to commit — the
 * mutations are already durable on the layer; the checkpoint from `begin()`
 * bookends the diff).
 *
 * A short window between `begin` and `end` is tracked so back-to-back panels
 * (or the reset button) can query whether a drag is in progress via
 * `isDragging()`.
 *
 * ═══ CURRENT CONTRACT ═══
 *
 * Besides the undo checkpoint, the hook TRANSPORTS the drag lifecycle to an
 * optional `onPreviewChange(active)` callback: `begin()` reports `true`,
 * `end()` and a mid-drag unmount report `false`. The hook never reads the
 * store and holds no policy — the callback owner (each panel) decides what
 * the lifecycle means (e.g. engaging the reduced-resolution filter preview
 * only when the layer carries an expensive blur/filter chain).
 *
 * The callback travels through a latest-value ref so `end()`/cleanup always
 * invoke the freshest closure without re-subscribing (the handle identity
 * stays stable across renders even though panels rebuild the closure per
 * active layer).
 *
 * (History: a v1 variant throttled the Worker filter pipeline through a
 * global `setDragging` flag; adjustments moved to GPU uniforms and that
 * mechanism died. The unmount cleanup below is its descendant — it now
 * guards the preview callback against a stuck `true` instead. The hook
 * lives in the neutral widgets layer because several drawers share it
 * (Adjustments, Effects, Filters) and no drawer may import another
 * drawer's internals.)
 */
export interface DragEditGestureCommand {
  execute?: (payload?: never) => unknown;
}

export interface DragEditGestureHandle {
  /** Called on pointerdown. Idempotent within one gesture. */
  begin: () => void;
  /** Called on pointerup / cancel. Idempotent. */
  end: () => void;
  /** True while inside a begin/end pair. */
  isDragging: () => boolean;
}

export function useDragEditGesture(
  beginCommand: DragEditGestureCommand | undefined,
  onPreviewChange?: (active: boolean) => void,
): DragEditGestureHandle {
  const draggingRef = useRef(false);
  // Latest-callback ref: `end` and the unmount cleanup are stable closures,
  // so reading the callback through the ref keeps them independent of the
  // panel's per-render closure identity while still invoking the freshest one.
  const previewCbRef = useRef(onPreviewChange);
  useEffect(() => {
    previewCbRef.current = onPreviewChange;
  }, [onPreviewChange]);

  const begin = useCallback(() => {
    if (draggingRef.current) return;
    draggingRef.current = true;
    beginCommand?.execute?.();
    previewCbRef.current?.(true);
  }, [beginCommand]);

  const end = useCallback(() => {
    // No-op unless we're actively in a gesture; keeps double-firing safe.
    if (!draggingRef.current) return;
    draggingRef.current = false;
    previewCbRef.current?.(false);
  }, []);

  const isDragging = useCallback(() => draggingRef.current, []);

  // Reset the flag if the panel unmounts mid-drag (tab switch, drawer close) so
  // the next gesture starts from a known good state — and release the preview
  // with the LATEST callback, otherwise a stuck lifecycle would leave the
  // reduced-resolution preview engaged after the panel is gone.
  useEffect(() => {
    return () => {
      if (!draggingRef.current) return;
      draggingRef.current = false;
      previewCbRef.current?.(false);
    };
  }, []);

  return useMemo(
    () => ({ begin, end, isDragging }),
    [begin, end, isDragging],
  );
}
