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

import { RefObject } from 'react';
import {
  VolatileState, EditorData, EditorAction, Layer, Frame, CameraState,
} from '@opengpex/editor/core/types';
import { getCompositeKey, mergeLayerDraft } from './merge';
import { createCursorService } from './cursors';
import {
  publishStrokeRect,
  consumedThrough,
} from './stations/filter';
import {
  togglePinnedMaskTint as togglePinnedMaskTintIn,
  setTransientMaskTintTarget as setTransientMaskTintTargetIn,
  MASK_TINT_PINNED_KEY,
  MASK_TINT_TRANSIENT_KEY,
} from './stations/maskTint';
import { SMART_GUIDES_TRANSIENT_KEY } from './stations/smartGuides';
import type { SpringChannel, BitmapMaskOverrideMap, FilterMaskOverrideMap, FilterStrokeRect, MaskTintTransientTarget } from '@opengpex/editor/core/types';

/**
 * Sole issuer of volatile mask-override versions for both bitmap masks
 * (`overrideBitmapMask`) and pixel-filter masks (`overrideFilterMask`).
 * Strictly monotonic for the lifetime of the application so resident-texture
 * upload deduplication can never observe a stale-equal version across
 * sessions, tools, or canvas rebuilds.
 */
let nextMaskOverrideVersion = 1;

/**
 * Dependencies injected into the fast-track facade factory.
 *
 * Everything the facade needs is passed in explicitly so the facade itself is a
 * pure factory with no direct dependency on `useEditorStore` internals.
 */
export interface FastFacadeDeps {
  /** The owned volatile fast-track ref (from useVolatileState). */
  volatileRef: RefObject<VolatileState>;
  /** Live ref to the latest reducer state. */
  stateRef: RefObject<EditorData>;
  /** Atomic volatile mutate handle (flag-neutral: gesture lifetime is owned by the transactions). */
  mutateVolatile: (mutator: (v: VolatileState) => void) => void;
  /** Atomic volatile reset handle. */
  resetVolatile: () => void;
  /** Enhanced reducer dispatch. */
  dispatch: (action: EditorAction) => void;
  /** Volatile Interaction per-field listener notifier. */
  notify: (key: string) => void;
  /** Volatile Interaction per-field listener map ref (for subscribeInteraction). */
  listenersRef: RefObject<Map<string, Set<() => void>>>;
}

/**
 * createFastFacade: builds the `actions.fast.*` command-imperative API.
 *
 * This is the Facade layer of the Volatile fast-track:
 *   - write overrides (`override`), commit to Redux (`commit`), transaction signal (`signal`)
 *   - read fused "latest" values (`latestLayer` / `latestFrame` / `latestCamera`)
 *   - read/write high-frequency interaction fields (`setHover` / cursor
 *     service notifications / ...)
 *
 * Behaviour is identical to the previous inline `fast: { ... }` object in
 * `useEditorStore`; this is a pure code-organization extraction.
 */
export function createFastFacade(deps: FastFacadeDeps) {
  const { volatileRef, stateRef, mutateVolatile, resetVolatile, dispatch, notify, listenersRef } = deps;

  const cursorService = createCursorService({ volatileRef, notify });

  return {
    latestLayer: (frameId: string, id: string): Layer | null => {
      const v = volatileRef.current;
      const frame = stateRef.current.frames.byId[frameId];
      const layer = frame?.layers.byId[id];
      if (!layer) return null;

      const compositeKey = getCompositeKey(frameId, id);
      const draft = v.buffered.layers[compositeKey];
      // Merge whenever a draft exists — no `interacting` gate. The flag means
      // "a dispatcher gesture is open", not "the buffer is fresh": non-gesture
      // long-lived writers (the inline text session) must be readable during
      // their commit without any gesture being live. Same canonical rule as
      // mergeFrameSnapshot ("do NOT gate on interacting").
      return draft?.patch ? mergeLayerDraft(layer, draft.patch) : layer;
    },
    latestFrame: (id: string): Frame | null => {
      const v = volatileRef.current;
      const frame = stateRef.current.frames.byId[id];
      if (!frame) return null;
      const draft = v.buffered.frames[id];
      return (v.activeState.interacting && draft) ? { ...frame, ...draft } : frame;
    },
    latestCamera: (id: string): CameraState => {
      const v = volatileRef.current;
      const frame = stateRef.current.frames.byId[id];
      if (!frame) return { x: 0, y: 0, k: 1 };
      // [Fix] Do not gate on interacting flag.
      // fast.commit() sets interacting=false synchronously but dispatches UPDATE_FRAME via rAF.
      // In the window between commit and rAF execution, interacting=false but frame.camera is
      // still the old Redux value. If a new session starts in this window, latestCamera would
      // return the stale frame.camera as the baseline, causing the new session's camera
      // calculations to start from the wrong position — producing the visible "snap-back".
      // Fix: always prefer buffered.camera if it exists, regardless of interacting state.
      const bufferedCamera = v.buffered.frames[id]?.camera;
      return bufferedCamera ?? frame.camera;
    },
    isInteracting: () => volatileRef.current.activeState.interacting,
    getTransient: (key: string) => volatileRef.current.transient[key],
    // Transient writes go straight to the ref, NOT through mutate: transient
    // never enters the merge snapshot, and these fire at pointermove rate
    // (marquee, smartguides, gesture scratch data) — routing them through any
    // buffer-mutating primitive would bump `_bufferVersion` per move and
    // invalidate the shared merge snapshot every frame. Unlike the old
    // mutateVolatile path this also does not flip `interacting`: every caller
    // runs inside an active gesture that already opened the fast track; a
    // future caller that needs fast-track participation must open its own
    // interaction channel.
    setTransient: (key: string, data: unknown) => {
      volatileRef.current.transient[key] = data as Record<string, unknown>;
    },
    overrideLayer: (frameId: string, id: string, props: Partial<Layer>, decl?: { useIncreComp?: boolean }) => {
      mutateVolatile(v => {
        const compositeKey = getCompositeKey(frameId, id);
        const draft = v.buffered.layers[compositeKey];
        // Slot split by landing semantics: gesture Layer fields land via
        // `patch`; the writer declaration rides along (a gesture-level fact,
        // declared once at transaction open, stable for the whole gesture).
        v.buffered.layers[compositeKey] = {
          patch: { ...draft?.patch, ...props },
          useIncreComp: decl?.useIncreComp || draft?.useIncreComp,
          bmask: draft?.bmask,
          fmask: draft?.fmask,
        };
      });
    },

    overrideFrame: (frameId: string, props: Partial<Frame>) => {
      mutateVolatile(v => {
        v.buffered.frames[frameId] = { ...v.buffered.frames[frameId], ...props };
      });
    },

    overrideBitmapMask: (frameId: string, id: string, map: BitmapMaskOverrideMap) => {
      mutateVolatile(v => {
        const compositeKey = getCompositeKey(frameId, id);
        const draft = v.buffered.layers[compositeKey];
        // The eraser streams the FULL live map each frame — replace, don't merge.
        // Persisted entry versions are always facade-issued (monotonic across the
        // app lifetime); any caller-supplied version is ignored.
        const versionedMap: BitmapMaskOverrideMap = {};
        for (const [maskId, entry] of Object.entries(map)) {
          versionedMap[maskId] = { ...entry, version: nextMaskOverrideVersion++ };
        }
        v.buffered.layers[compositeKey] = {
          patch: draft?.patch,
          useIncreComp: draft?.useIncreComp,
          bmask: versionedMap,
          fmask: draft?.fmask,
        };
      });
    },

    overrideFilterMask: (frameId: string, id: string, map: FilterMaskOverrideMap) => {
      // Versions are minted BEFORE the mutate so the return value is exact even
      // though the mutator itself runs synchronously: stroke sessions stamp
      // their volatile dirty-rect records with the same versions the engine
      // will read back on the override entries.
      const issued: Record<string, number> = {};
      for (const instanceId of Object.keys(map)) {
        issued[instanceId] = nextMaskOverrideVersion++;
      }
      mutateVolatile(v => {
        const compositeKey = getCompositeKey(frameId, id);
        const draft = v.buffered.layers[compositeKey];
        // Persisted entry versions are always facade-issued (monotonic across the
        // app lifetime); any caller-supplied version is ignored.
        const versionedMap: FilterMaskOverrideMap = {};
        for (const [instanceId, entry] of Object.entries(map)) {
          versionedMap[instanceId] = { ...entry, version: issued[instanceId] };
        }
        v.buffered.layers[compositeKey] = {
          patch: draft?.patch,
          useIncreComp: draft?.useIncreComp,
          bmask: draft?.bmask,
          fmask: versionedMap,
        };
      });
      return issued;
    },

    // Filter-station transient writes follow the same discipline as
    // setTransient above: straight to the volatile ref, never through mutate
    // (they fire at pointermove rate, never enter the merge snapshot, and
    // must not flip `interacting` — every caller already runs inside an open
    // gesture that owns the flag). The filter-preview mirror has no dedicated
    // method here: its writer uses the generic setTransient channel with the
    // station-owned key, exactly like straighten/vector.
    publishFilterStrokeRect: (layerId: string, record: FilterStrokeRect): void => { publishStrokeRect(volatileRef.current, layerId, record); },
    filterConsumedThrough: (layerId: string): number => consumedThrough(volatileRef.current, layerId),

    // Mask-tint station writes follow the same generic transient discipline as
    // the filter-station writes above: straight to the volatile ref, never
    // through mutate (no merge-snapshot churn, no `interacting` flip — a tint
    // toggle is not a gesture). Repaint scheduling is the render bridge's
    // per-tick snapshot diff over the station readers (the station's
    // reference-identity discipline makes every write read as a change). The
    // drawer UI additionally subscribes per station key through the generic
    // per-key listener machinery (`subscribeInteraction` + `notify` — the same
    // channel `useVolatileInteraction` rides), so each write also wakes the
    // subscribed rows; they re-read the keys via `getTransient` and re-render
    // only when their derived boolean actually flipped.
    /** Toggle the layer's mask's pinned mask-coverage-tint switch. */
    togglePinnedMaskTint: (layerId: string, maskId: string): void => {
      togglePinnedMaskTintIn(volatileRef.current, layerId, maskId);
      notify(MASK_TINT_PINNED_KEY);
    },
    /** Set (or clear with null) the transient mask-coverage-tint preview target. */
    setTransientMaskTint: (target: MaskTintTransientTarget | null): void => {
      setTransientMaskTintTargetIn(volatileRef.current, target);
      notify(MASK_TINT_TRANSIENT_KEY);
    },

    commit: (id?: string | null, type: 'layer' | 'layers' | 'frame' | 'frames' | 'project' = 'layer') => {
      const v = volatileRef.current;
      if (type === 'layers') {
        // Group patches of composite keys (frameId:layerId) by frame for submission
        const frameGroups: Record<string, Record<string, Partial<Layer>>> = {};

        Object.entries(v.buffered.layers).forEach(([compositeKey, patch]) => {
          const [fId, lId] = compositeKey.split(':');
          if (!frameGroups[fId]) frameGroups[fId] = {};
          // Only the landing patch enters the Redux Store — the mask preview
          // never lands here (the eraser bakes through its own commit path),
          // and the useIncreComp declaration is a gesture fact, not layer data.
          if (patch.patch && Object.keys(patch.patch).length > 0) {
            frameGroups[fId][lId] = patch.patch;
          }
        });

        Object.entries(frameGroups).forEach(([fId, patches]) => {
          if (Object.keys(patches).length > 0) {
            dispatch({ type: 'BATCH_UPDATE_LAYER', payload: { frameId: fId, patches } });
          }
        });
      } else if (type === 'frames') {
        const patches = { ...v.buffered.frames };
        if (Object.keys(patches).length > 0) dispatch({ type: 'BATCH_UPDATE_FRAME', payload: { patches } });
      } else if (type === 'layer' || type === 'frame') {
        if (!id) return;

        if (type === 'layer') {
          // Note: When submitting a single layer, we need to find which frame it belongs to
          // Simplified handling here: find the first composite key matching the layerId
          const compositeEntry = Object.entries(v.buffered.layers).find(([key]) => key.endsWith(`:${id}`));
          if (compositeEntry) {
            const [fId] = compositeEntry[0].split(':');
            const landingPatch = compositeEntry[1].patch;
            if (landingPatch && Object.keys(landingPatch).length > 0) {
              dispatch({ type: 'UPDATE_LAYER', payload: { frameId: fId, layerId: id, patch: landingPatch } });
            }
          }
        } else {
          const patch = v.buffered.frames[id];
          if (patch) dispatch({ type: 'UPDATE_FRAME', payload: { id, patch } });
        }
      }
      // [Critical Fix] Delay clearing buffered to prevent fast-track/slow-track tearing.
      // dispatch is asynchronous (React batches it), but delete is synchronous.
      // If cleared synchronously, the Ticker might read an empty draft + old State before React updates -> flash.
      // Delay clearing by one frame to ensure React has consumed the draft before removal.
      // Flag-neutral: the gesture lifetime (`interacting`) is owned by the
      // transactions; this landing primitive must not close a gesture that a
      // concurrent transaction (e.g. a pointer drag during a debounced camera
      // commit) still has open.
      requestAnimationFrame(() => {
        const vRef = volatileRef.current;
        if (type === 'layers') vRef.buffered.layers = {};
        else if (type === 'frames') vRef.buffered.frames = {};
        else if (type === 'project') vRef.buffered.project = {};
        else if (id) {
          if (type === 'layer') {
            const keys = Object.keys(vRef.buffered.layers).filter(k => k.endsWith(`:${id}`));
            keys.forEach(k => delete vRef.buffered.layers[k]);
          }
          else if (type === 'frame') delete vRef.buffered.frames[id];
        }
        // After the interaction is completely committed, clear transient reference data like alignment guides to prevent erroneous activation during two-finger panning
        if (vRef.transient[SMART_GUIDES_TRANSIENT_KEY] !== undefined) {
          delete vRef.transient[SMART_GUIDES_TRANSIENT_KEY];
        }
        // BUFFER-CLEAR INVALIDATION: the per-tick snapshot cache keys on
        // `_bufferVersion` + the committed frame reference, and this deferred
        // clear changes the MERGED result (override scratch sources revert to
        // baked records) without touching either key. Without this bump the
        // snapshot keeps serving the draft-merged frame forever — CanvasStage's
        // `f === lastFrame` skip then freezes the composite at the last live
        // preview, and the baked record's pixels never upload (their engine
        // epoch never bumps) until some unrelated version change (pan, next
        // stroke) forces a re-merge. Bump so the next tick re-merges from the
        // committed state.
        vRef._bufferVersion++;
      });
    },
    signal: (frameId: string) => {
      mutateVolatile(v => { v.activeState.interacting = true; });
      dispatch({ type: 'SIGNAL_COMMIT', payload: { frameId } });
    },
    /**
     * discardLayerDraft: end a long-lived writer's fast-track participation by
     * DROPPING its buffered layer draft — never landing it.
     *
     * The fast-track contract is gesture-scoped: `override*` opens a draft,
     * `commit` lands it to Redux and clears it. The inline text editing session
     * is the one non-gesture long-lived writer: its live box measurements write
     * layer drafts purely as visibility aids (bridging the Ticker over React's
     * async dispatch), while the real truth lands to Redux on every write and
     * again at session commit/cancel. At session end the draft is therefore
     * redundant-or-stale by definition, and landing it (commit) could REGRESS
     * Redux — the session's final DOM measurement is newer than the last draft.
     * The only correct teardown is a discard, which is the bookend leg the
     * contract was missing for this writer class.
     *
     * Tearing mirrors `commit`: the draft clears one frame later so the Ticker
     * never reads an empty buffer against not-yet-applied Redux dispatches,
     * and `_bufferVersion` bumps so the per-tick merge snapshot re-fuses from
     * Redux truth after the clear. Flag-neutral: the gesture lifetime
     * (`interacting`) is owned by the transactions, not by this buffer-GC
     * primitive.
     */
    discardLayerDraft: (id: string) => {
      requestAnimationFrame(() => {
        const vRef = volatileRef.current;
        const keys = Object.keys(vRef.buffered.layers).filter(k => k.endsWith(`:${id}`));
        keys.forEach(k => delete vRef.buffered.layers[k]);
        vRef._bufferVersion++;
      });
    },
    reset: resetVolatile,

    // ─── Volatile Interaction (high-frequency transient state) ─────────
    // Cursor writes all funnel through the cursor service: plugins feed
    // inputs (hover / gesture / tool registration) and the service computes
    // the single `resolvedCursor` the viewport displays.
    cursor: {
      notifyHover: (cursor: string | null) => cursorService.notifyHover(cursor),
      notifyDragging: (cursor: string | null) => cursorService.notifyDragging(cursor),
      notifyContext: () => cursorService.notifyContext(),
      register: (owner: string, cursor: string | null) => cursorService.register(owner, cursor),
    },
    spring: {
      setChannel: (channel: SpringChannel, active: boolean) => {
        const vi = volatileRef.current.interaction;
        if (vi.springChannels[channel] === active) return;
        vi.springChannels = { ...vi.springChannels, [channel]: active };
        notify('springChannels');
      },
      setSuppressed: (suppressed: boolean) => {
        const vi = volatileRef.current.interaction;
        if (vi.springSuppressed === suppressed) return;
        vi.springSuppressed = suppressed;
        // Suppression changes whether spring channels win cursor priority,
        // so the resolved value must be recomputed immediately (e.g. Cmd
        // held while a modal engages must drop the move cursor in place).
        cursorService.notifyContext();
      },
      isSuppressed: () => volatileRef.current.interaction.springSuppressed,
    },
    setHover: (layerId: string | null, isHoveringActive = false) => {
      const vi = volatileRef.current.interaction;
      const hoverChanged = vi.hoveredLayerId !== layerId;
      const activeChanged = vi.isHoveringActiveLayer !== isHoveringActive;
      if (!hoverChanged && !activeChanged) return;
      if (hoverChanged) {
        vi.hoveredLayerId = layerId;
        notify('hoveredLayerId');
      }
      if (activeChanged) {
        vi.isHoveringActiveLayer = isHoveringActive;
        notify('isHoveringActiveLayer');
      }
    },
    subscribeInteraction: (key: string, listener: () => void) => {
      const map = listenersRef.current;
      if (!map.has(key)) map.set(key, new Set());
      map.get(key)!.add(listener);
      return () => { map.get(key)?.delete(listener); };
    },
  };
}

