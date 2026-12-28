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

import { useRef, useEffect, useMemo, useCallback } from 'react';
import type { EditorState, EditorActions, BuiltPlugin } from '@opengpex/editor/core/types';
import {
  activeMemberUidOf,
  closeDrawerUid,
  instanceOfMember,
  openDrawerUid,
  ResolvedDrawerGroup,
} from '@opengpex/editor/core/helpers/drawer';

/**
 * useDrawerReveal — Declarative Drawer auto-reveal engine
 *
 * Design principles:
 * 1. Edge-triggered: only acts on condition transitions, not steady state.
 * 2. Three modes determined by `collapseWhenFalse`:
 *    - 'sticky' (default/undefined): Drawer auto-opens on false→true,
 *      but never auto-closes. User controls closing.
 *    - 'restore': Drawer auto-opens on false→true. On true→false, restores
 *      the pre-activation open state: closes if it was closed before,
 *      leaves open if it was already open.
 *    - 'collapse': Drawer follows condition lifecycle.
 *      Opens on false→true, always closes on true→false.
 * 3. First-render immunity: On mount, conditions are seeded without triggering edges.
 *    This prevents persisted state from causing spurious opens on page refresh.
 * 4. Group-aware writes: every activation/close goes through the drawer
 *    verb layer, so activating a group member evicts its active siblings
 *    (the group renders one panel at most). For 'restore' members the
 *    activation edge snapshots the sibling it evicted and the exit edge
 *    refills it when the user never engaged the panel — "return to where
 *    the group was" instead of collapsing the whole group.
 *
 * Performance:
 * - useMemo computes conditions from minimal state slices (not the full state object).
 * - useEffect only fires when the memo result reference changes.
 * - activeSidebarIds is read via ref to avoid snapshot overwrites in 'restore' mode.
 * - Single updateUI call per batch.
 */

/** Plain rule view of one plugin's auto-reveal config (pure-function input). */
export interface RevealRuleView {
  uid: string;
  collapseWhenFalse?: 'sticky' | 'restore' | 'collapse';
}

/** Mutable-across-edges bookkeeping owned by the hook (snapshots). */
export interface RevealEdgeState {
  prevConditions: Record<string, boolean>;
  /** For 'restore' mode: whether the drawer was open before activation. */
  preActivationOpen: Record<string, boolean>;
  /** For 'restore' group members: the sibling uid the activation clamp
   * evicted (0 or 1 members), refilled on an un-engaged exit. */
  preActivationSibling: Record<string, string | null>;
}

/**
 * Pure edge application for one batch of reveal rules. Reads the current
 * activation array, applies each false→true / true→false transition and
 * returns the next array plus the advanced snapshot state. No React, no
 * dispatch — the hook commits the result.
 */
export function applyRevealEdges(params: {
  rules: readonly RevealRuleView[];
  conditionResults: Record<string, boolean>;
  currentIds: readonly string[];
  instances: readonly ResolvedDrawerGroup[];
  /** uids actually rendered on this side; only visible siblings refill. */
  renderedUids: ReadonlySet<string>;
  state: RevealEdgeState;
}): { nextIds: string[]; changed: boolean; state: RevealEdgeState } {
  const prevConditions = { ...params.state.prevConditions };
  const preActivationOpen = { ...params.state.preActivationOpen };
  const preActivationSibling = { ...params.state.preActivationSibling };
  let nextIds = [...params.currentIds];
  let changed = false;

  for (const rule of params.rules) {
    const uid = rule.uid;
    const shouldShow = params.conditionResults[uid] ?? false;
    const wasShowing = prevConditions[uid] ?? false;
    // Read the working array so a previous iteration's group clamp (an
    // earlier member's activation evicting this one) is reflected.
    const isActive = nextIds.includes(uid);

    if (shouldShow && !wasShowing) {
      // Edge false→true: snapshot the sibling the open verb is about to
      // evict BEFORE rewriting the array (restore-mode refill source).
      const instance = instanceOfMember(uid, params.instances);
      let evictedSibling: string | null = null;
      if (instance && !isActive) {
        const siblings = instance.members.filter((m) => m.uid !== uid);
        evictedSibling = activeMemberUidOf(nextIds, siblings);
      }
      if (!isActive) {
        nextIds = openDrawerUid(nextIds, uid, params.instances);
        changed = true;
      }
      if (rule.collapseWhenFalse === 'restore') {
        preActivationOpen[uid] = isActive;
        preActivationSibling[uid] = evictedSibling;
      }
    } else if (!shouldShow && wasShowing) {
      // Edge true→false
      if (rule.collapseWhenFalse === 'collapse' && isActive) {
        // Always collapse
        nextIds = closeDrawerUid(nextIds, uid, params.instances);
        changed = true;
      } else if (rule.collapseWhenFalse === 'restore') {
        // Restore pre-activation state
        const wasOpenBefore = preActivationOpen[uid] ?? true;
        if (!wasOpenBefore && isActive) {
          // Close the transient member and refill the evicted sibling in
          // ONE committed result, so the group lands back on its original
          // member instead of collapsing. A sibling that has become
          // invisible (pruned/hidden since activation) is skipped — the
          // render layer degrades the group to its collapsed pill anyway.
          nextIds = closeDrawerUid(nextIds, uid, params.instances);
          const sibling = preActivationSibling[uid] ?? null;
          if (sibling !== null && params.renderedUids.has(sibling)) {
            nextIds = openDrawerUid(nextIds, sibling, params.instances);
          }
          changed = true;
        }
        delete preActivationOpen[uid];
        delete preActivationSibling[uid];
      }
      // 'sticky' (default/undefined): do nothing
    }

    prevConditions[uid] = shouldShow;
  }

  return {
    nextIds,
    changed,
    state: { prevConditions, preActivationOpen, preActivationSibling },
  };
}

export function useDrawerReveal(
  revealPlugins: BuiltPlugin[],
  state: EditorState,
  actions: EditorActions,
  /** uids rendered on this side (standalone entries + group members) —
   * bounds the sibling refill to drawers the user can actually see. */
  renderedUids: ReadonlySet<string>,
  /** Resolved drawer groups; every write goes through the group-aware
   * verb layer, so activations clamp to one member per group. */
  groupInstances: readonly ResolvedDrawerGroup[],
) {
  const prevConditions = useRef<Record<string, boolean>>({});
  /** Establish baseline on initial render before edge detection begins */
  const isInitialized = useRef(false);
  /** For 'restore' mode plugins: snapshot of whether drawer was open before activation */
  const preActivationOpen = useRef<Record<string, boolean>>({});
  /** For 'restore' mode group members: sibling uid evicted at activation */
  const preActivationSibling = useRef<Record<string, string | null>>({});

  // Keep a ref to activeSidebarIds so we can read the latest value without
  // adding it to the conditionResults memo (which would cause snapshot overwrites).
  // Updated via useEffect (not during render) to satisfy react-hooks/refs.
  const activeSidebarIdsRef = useRef(state.ui.activeSidebarIds);
  useEffect(() => {
    activeSidebarIdsRef.current = state.ui.activeSidebarIds;
  });

  // Compute all condition results — only re-evaluates when relevant state slices change
  const conditionResults = useMemo(() => {
    const results: Record<string, boolean> = {};
    for (const plugin of revealPlugins) {
      const rule = plugin.autoReveal;
      if (!rule?.when) continue;
      results[plugin.uid] = rule.when(state);
    }
    return results;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    revealPlugins,
    state.activeFrameId,
    state.frames,
    state.interaction.signals,
    state.ui.activeSidebarIds,
  ]);

  // Edge detection + dispatch
  useEffect(() => {
    // Initial render: establish baseline with current state, triggering no action.
    // Prevents persisted signals from localStorage causing accidental reveals on refresh.
    if (!isInitialized.current) {
      isInitialized.current = true;
      for (const plugin of revealPlugins) {
        prevConditions.current[plugin.uid] = conditionResults[plugin.uid] ?? false;
      }
      return;
    }

    const result = applyRevealEdges({
      rules: revealPlugins.map((p) => ({
        uid: p.uid,
        collapseWhenFalse: p.autoReveal?.collapseWhenFalse,
      })),
      conditionResults,
      currentIds: activeSidebarIdsRef.current || [],
      instances: groupInstances,
      renderedUids,
      state: {
        prevConditions: prevConditions.current,
        preActivationOpen: preActivationOpen.current,
        preActivationSibling: preActivationSibling.current,
      },
    });

    prevConditions.current = result.state.prevConditions;
    preActivationOpen.current = result.state.preActivationOpen;
    preActivationSibling.current = result.state.preActivationSibling;

    if (result.changed) {
      actions.updateUI({ activeSidebarIds: result.nextIds });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conditionResults]);

  /**
   * Mark a drawer as "user-opened" for the current activation cycle.
   *
   * Fixes the restore-snapshot flaw: `preActivationOpen` was snapshotted only
   * at the false→true reveal edge and never updated afterwards, so a drawer
   * the user was actively interacting with got closed by an edge the user
   * themselves caused (e.g. picking a different tool inside an auto-revealed
   * drawer flips the reveal condition). Called by the drawer container on
   * capture-phase pointer/key events, i.e. BEFORE the resulting state change
   * runs the edge detector.
   *
   * Guarded to mid-activation so stray calls can't seed a stale snapshot;
   * the reveal edge overwrites the snapshot on every new activation anyway.
   */
  const markUserEngaged = useCallback((uid: string) => {
    if (prevConditions.current[uid]) {
      preActivationOpen.current[uid] = true;
    }
  }, []);

  return { markUserEngaged };
}
