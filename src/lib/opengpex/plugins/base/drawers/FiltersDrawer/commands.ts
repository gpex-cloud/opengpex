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
 * FiltersDrawer commands.
 *
 * TWO WRITE CHANNELS, the same shape every dial panel runs:
 *
 *   • FAST GESTURE PAIR — `fastUpdateFilter` parks each pointermove on the
 *     volatile buffer (`actions.fast.overrideLayer`, folded into the
 *     rendered frame per ticker tick — live canvas, zero Redux/React
 *     traffic) and `commitFilter` lands ONE Redux write at gesture end. The
 *     undo step is owned by the `beginFilterEdit` checkpoint (undoable,
 *     empty body) fired at pointerdown. The writes target each pixel-filter
 *     category's OWN MASKLESS instance on `Layer.filters` (the whole-image
 *     `mask === undefined` binding — at most one per category) and the whole
 *     chain parks on the volatile layer draft per move. Per the
 *     stacked-application ruling this binding is panel-PRIVATE: painted
 *     retouch application instances never enter the resolution, so a panel
 *     drag can never retune a stroked application (and retouch strokes never
 *     touch the panel's whole-image instance).
 *
 *   • UNDOABLE STRUCTURAL — `resetFilters` clears the whole chain in one
 *     undoable step by delegating to the core `adv.layer.filter.removeAll`
 *     command. One-shot writes (typed numeric commits, the LayersDrawer
 *     rows' eye/trash) dispatch the undoable core commands
 *     (`adv.layer.filter.updateParams` / `add` / `toggle` / `remove`)
 *     directly — each is its own undo boundary and never needs a
 *     checkpoint, so they are not re-declared here.
 */

import { EditorContextValue, EditorCommand } from '@opengpex/editor/core/types';
import { isCanvasFilterCategory } from '@opengpex/editor/core/types';
import type { LayerFilterInstance, FilterCategory } from '@opengpex/editor/core/types';
import {
  appendFilterInstance,
  getFilterChain,
  pruneIdentityFilterInstances,
  resolveEditableTail,
  updateFilterParams,
} from '@opengpex/editor/core/layer/filters';
import { selectionShapeToLayerLocal } from '@opengpex/editor/core/helpers/selection';
import { LayerUtils } from '@opengpex/editor/core/layer/utils';
import { FILTER_PREVIEW_TRANSIENT_KEY } from '@opengpex/editor/core/state/volatile/stations/filter';
import { FILTER_BIRTH_KEYS, resolveExplicitFilterInstanceId } from './components/panels/models';
import * as P from './protocols';
import type { FilterParamsPatch, FilterGroupKey } from './protocols';

export const FILTER_COMMANDS = {
  // ─── Header group switch (pure UI preference, no layer state) ────────────
  //
  // Sets the active display group on the shared signal (for synchronous UI
  // updates) and persists `lastFilterGroup` in `pluginConfig` so reloads land
  // back on the last-selected group — the AdjustmentDrawer `setTool` pair,
  // mirrored key-for-key. NOT undoable: a navigation choice is not editor
  // state.

  setFilterGroup: {
    id: P.CMD_SET_FILTER_GROUP,
    name: 'Switch Filter Group',
    execute: (ctx: EditorContextValue, payload: { group: FilterGroupKey }) => {
      ctx.scoped!.setSignal(P.SIGNAL_ACTIVE_FILTER_GROUP, payload.group);
      ctx.actions.updatePluginConfig(`${P.PLUGIN_AUTHOR}.${P.PLUGIN_ID}`, {
        lastFilterGroup: payload.group,
      });
    },
  } as EditorCommand<{ group: FilterGroupKey }, void>,

  // ─── Gesture checkpoint (owns the undo step for one drag) ────────────────

  beginFilterEdit: {
    id: P.CMD_BEGIN_FILTER_EDIT,
    name: 'Begin Filter Edit',
    undoable: true,
    execute: () => {},
  } as EditorCommand<void, void>,

  // ─── Fast gesture pair (volatile per-move, ONE commit at gesture end) ────
  //
  // - `fastUpdateFilter` resolves the maskless binding on the FRESHEST draft
  //   (`fast.latestLayer` — the draft replaces the chain wholesale, so a
  //   stale Redux baseline would resurrect last frame's values mid-gesture),
  //   births a MASKLESS whole-image instance when the category has none and
  //   the move comes from the category's BIRTH dial (the birth-dial gate —
  //   side dials of an unborn category are refused outright), patches the
  //   binding otherwise, prunes identity instances (the same sweep
  //   `adv.layer.filter.updateParams` applies), and parks the resulting
  //   chain via `fast.overrideLayer`. NON-undoable: no SIGNAL_COMMIT, so the
  //   per-move writes collapse into the gesture's checkpoint.
  // - `commitFilter` lands the draft as ONE batched Redux write
  //   (`fast.commit`) and clears the preview flag.

  fastUpdateFilter: {
    id: P.CMD_FAST_UPDATE_FILTER,
    name: 'Fast-Track Filter Dial',
    execute: (
      ctx: EditorContextValue,
      payload: { category: FilterCategory; params: FilterParamsPatch },
    ) => {
      const { activeFrame, activeLayer, actions } = ctx;
      if (!activeFrame || !activeLayer) return;
      // Filters always live on the HOST layer (a fragment inherits its
      // host's chain), matching where `adv.layer.filter.*` lands writes.
      const hostId = activeLayer.hostId ?? activeLayer.id;
      const host = activeFrame.layers.byId[hostId] ?? activeLayer;
      // Baseline on the FRESHEST draft, not Redux — the draft replaces the
      // chain wholesale, so a Redux baseline would resurrect last frame's
      // values mid-gesture.
      const latest = actions.fast.latestLayer(activeFrame.id, hostId) ?? host;
      const chain = getFilterChain(latest);

      // The panel's own binding: the category's maskless (whole-image)
      // instance, enabled or not — a disabled maskless instance stays the
      // row's binding so its params remain editable (and the eye state
      // honest) while it renders nothing. Painted retouch application
      // instances NEVER satisfy this lookup (zero coupling): a category
      // carrying only stroked local applications births a fresh maskless
      // instance on the panel's first dial move.
      // Priority: explicit Pencil / gradient edit focus -> hot tail (last
      // entry in the chain when enabled, maskless, same category, and matching
      // the active selection shape).
      const explicitInstanceId = resolveExplicitFilterInstanceId(ctx.state, hostId);
      const explicitBinding = explicitInstanceId
        ? chain.find(
            (item) =>
              item.id === explicitInstanceId &&
              item.category === payload.category &&
              item.mask === undefined,
          )
        : undefined;
      const selectionShape = selectionShapeToLayerLocal(activeFrame, host);
      const binding =
        explicitBinding ??
        resolveEditableTail(latest, payload.category, selectionShape);

      // Birth-dial gate (the panel's `FILTER_BIRTH_KEYS` ruling): an unborn
      // category may only be pulled into existence by its BIRTH dial's move.
      // A side-dial move (motionBlur angle, vignette midpoint/feather) on an
      // unborn category is refused outright — no instance, no parked draft.
      // A side dial alone cannot keep an instance alive anyway (angle alone
      // is distance 0, the exact identity, and the sweep below would prune
      // the just-born instance), while the birth it would trigger drops the
      // OTHER dials onto their core defaults — the "Angle drag makes
      // Distance jump 0 → 20" display jump this gate exists to kill.
      if (!binding) {
        // Brush-only retouch tools (dodge / burn / sponge / redEye) carry no
        // drawer birth dial at all — refuse them here so the birth-key lookup
        // below only ever sees categories the drawer actually owns.
        if (!isCanvasFilterCategory(payload.category)) return;
        const movedKeys = Object.keys(payload.params);
        if (!movedKeys.includes(FILTER_BIRTH_KEYS[payload.category])) return;
      }

      let nextFilters: LayerFilterInstance[];
      if (!binding) {
        // Birth: a brand-new maskless instance carrying the moved value. No
        // identity interception here ON PURPOSE (the `add` command's own
        // contract) — an identity-valued move sweeps to a no-op below.
        // Whole-image birth WITH selection confinement: an active selection
        // freezes into the born instance's `shape` snapshot (layer-local
        // rings) — the same ruling the core `add` command applies, so both
        // dial-driven birth paths confine identically.
        nextFilters = appendFilterInstance(latest, payload.category, {
          params: payload.params,
          ...(selectionShape ? { shape: selectionShape } : {}),
        }).filters as LayerFilterInstance[];
      } else {
        const patched = updateFilterParams(latest, binding.id, payload.params);
        if (!patched) return;
        nextFilters = patched.filters as LayerFilterInstance[];
      }

      // Byte-stable parked guard: a slow drag between slider steps re-emits
      // the same value; skip when the patch changed nothing (the birth case
      // always changes the chain by construction).
      if (binding) {
        const stored = binding.params as unknown as Record<string, number>;
        const changed = Object.entries(payload.params).some(
          ([key, value]) => stored[key] !== value,
        );
        if (!changed) return;
      }

      // Identity sweep (the `updateParams` write policy): every ENABLED
      // instance parked on its exact identity point prunes, DISABLED
      // instances stay — dragging a dial back to its identity point
      // unlinks the chain inside the same gesture.
      const pruned = pruneIdentityFilterInstances(nextFilters);

      // No-change guard: an identity-valued birth sweeps to the chain it
      // started from (same member references, same length) — park nothing,
      // engage nothing. The value-level guard above cannot catch it because
      // a birth always builds a fresh member object first.
      const unchanged =
        (pruned === undefined && chain.length === 0) ||
        (pruned !== undefined &&
          pruned.length === chain.length &&
          pruned.every((item, i) => item === chain[i]));
      if (unchanged) return;

      // ── Interactive filter-chain preview flag (volatile station) ──
      // A filter dial drag IS the filter pass being edited, so the flag
      // engages whenever the post-write chain carries an enabled instance
      // (or the layer already answered `LayerUtils.hasActivePixelFilter` — an
      // adjustment blur re-runs downstream of this pass either way). The
      // gesture's end callback and `commitFilter` clear it, so a release
      // always restores exact 1:1 rendering.
      //
      // STAGE-TARGETED PAYLOAD: the payload names the filter instance
      // CURRENTLY BEING EDITED (the panel's bound instance, or the just-born
      // one — a birth appends it last), so the render graph reuses the
      // upstream 1:1 cache slots and only re-runs the chain tail from that
      // stage. Without a resolvable instance the object form degrades to the
      // whole-chain preview (the station's parse helper treats a missing
      // liveInstanceId exactly like the legacy string payload).
      const draggedInstanceId = binding?.id ?? nextFilters[nextFilters.length - 1]?.id;
      const engages =
        LayerUtils.hasActivePixelFilter(latest) || (pruned ?? []).some((item) => item.enabled);
      if (engages) {
        actions.fast.setTransient(FILTER_PREVIEW_TRANSIENT_KEY, {
          layerId: hostId,
          ...(draggedInstanceId !== undefined ? { liveInstanceId: draggedInstanceId } : {}),
        });
      }

      actions.fast.overrideLayer(activeFrame.id, hostId, { filters: pruned });
    },
  } as EditorCommand<{ category: FilterCategory; params: FilterParamsPatch }, void>,

  commitFilter: {
    id: P.CMD_COMMIT_FILTER,
    name: 'Commit Filter Dial Gesture',
    execute: (ctx: EditorContextValue) => {
      const { activeLayer, actions } = ctx;
      if (!activeLayer) return;
      // Gesture-end safety net: the reader's typeof guard treats `null` as
      // "no drag", so a commit path that skipped the gesture-end callback
      // can never strand the layer in preview mode. The draft lands as ONE
      // UPDATE_LAYER — the gesture's `beginFilterEdit` checkpoint owns the
      // history step.
      actions.fast.setTransient(FILTER_PREVIEW_TRANSIENT_KEY, null);
      actions.fast.commit(activeLayer.hostId ?? activeLayer.id);
    },
  } as EditorCommand<void, void>,

  // ─── Undoable structural write (reset) ───────────────────────────────────

  resetFilters: {
    id: P.CMD_RESET_FILTERS,
    name: 'Reset Filters',
    undoable: true,
    execute: (ctx: EditorContextValue) => {
      const { activeLayer, actions } = ctx;
      if (!activeLayer) return;
      // The whole chain goes in one undoable step (the per-category maskless
      // bindings are this panel's only targets, and the LayersDrawer filter
      // rows already offer per-instance deletion). The CORE command resolves
      // the host layer and is a no-op without a history entry on a
      // filter-free layer.
      actions.adv.layer.filter.removeAll.execute({
        layerId: activeLayer.hostId ?? activeLayer.id,
      });
    },
  } as EditorCommand<void, void>,

  // ─── Undoable per-group reset ────────────────────────────────────────────

  resetFilterGroup: {
    id: P.CMD_RESET_FILTER_GROUP,
    name: 'Reset Filter Group',
    undoable: true,
    execute: (
      ctx: EditorContextValue,
      payload: { layerId: string; categories: FilterCategory[] },
    ): void => {
      const { activeFrame, activeLayer, actions } = ctx;
      if (!activeFrame || !activeLayer) return;
      // Drop the panel-bound MASKLESS instance of each selected category in
      // ONE undoable write. Retouch's painted applications of the same
      // categories stay (zero coupling); per-instance deletion remains
      // available on the LayersDrawer rows. The component passes the ACTIVE
      // group's categories from the panel-owned FILTER_GROUPS table.
      // Drop the hot-tail instance (or explicit activeEdit target) when it
      // belongs to the active group's categories, matching the hot-tail
      // binding model so resetting a group never reaches past the tail to
      // delete an earlier step.
      const hostId = activeLayer.hostId ?? activeLayer.id;
      const explicitInstanceId = resolveExplicitFilterInstanceId(ctx.state, hostId);
      const selectionShape = selectionShapeToLayerLocal(activeFrame, activeLayer);
      const chain = getFilterChain(activeLayer);
      const explicitTarget = explicitInstanceId
        ? chain.find((item) => item.id === explicitInstanceId && item.mask === undefined)
        : undefined;
      const boundIds = new Set<string>();
      for (const category of payload.categories) {
        const target =
          explicitTarget?.category === category
            ? explicitTarget
            : resolveEditableTail(activeLayer, category, selectionShape);
        if (target) boundIds.add(target.id);
      }
      if (!boundIds.size) return;
      if (explicitTarget && boundIds.has(explicitTarget.id)) {
        actions.setActiveEdit(null);
      }
      const next = chain.filter((item) => !boundIds.has(item.id));
      actions.updateLayer(activeFrame.id, hostId, { filters: next.length > 0 ? next : undefined });
    },
  } as EditorCommand<{ layerId: string; categories: FilterCategory[] }, void>,

  // ─── Gradient coverage (the shared GradientOverlay gesture's write) ─────
  //
  // Patches ONE filter instance's `gradient` term in place — the same
  // carrier-entry semantic the adjustment entries carry (a coverage field on
  // the record, never a mask-family member). Unknown instance id = silent
  // no-op (the row was deleted mid-gesture).
  applyFilterGradientCmd: {
    id: P.CMD_APPLY_FILTER_GRADIENT,
    name: 'Apply Filter Gradient',
    undoable: true,
    execute: (ctx: EditorContextValue, payload: P.ApplyFilterGradientPayload) => {
      const { activeFrame, activeLayer, actions } = ctx;
      if (!activeFrame || !activeLayer) return;
      const hostId = activeLayer.hostId ?? activeLayer.id;
      const target = getFilterChain(activeLayer).find((item) => item.id === payload.instanceId);
      if (!target) return;
      const next = getFilterChain(activeLayer).map((item) =>
        item.id === payload.instanceId ? { ...item, gradient: payload.gradient } : item,
      );
      actions.updateLayer(activeFrame.id, hostId, { filters: next });
      // A create click from the panel (no `editing` flag) enters the shared
      // `activeEdit` focus so the drawer projects the gradient overlay from
      // the editing state. In-session drag releases (`editing: true`) and
      // deletions (`gradient: undefined`) leave the focus unchanged.
      if (!payload.editing && payload.gradient) {
        actions.setActiveEdit({
          owner: P.FILTERS_DRAWER_UID,
          target: target.id,
          payload: {
            kind: 'filter-instance',
            layerId: hostId,
            category: target.category,
          },
        });
      }
    },
  } as EditorCommand<P.ApplyFilterGradientPayload, void>,

  previewFilterGradientCmd: {
    id: P.CMD_PREVIEW_FILTER_GRADIENT,
    name: 'Preview Filter Gradient',
    execute: (ctx: EditorContextValue, payload: P.ApplyFilterGradientPayload) => {
      const { activeFrame, activeLayer, actions } = ctx;
      if (!activeFrame || !activeLayer) return;
      const chain = getFilterChain(activeLayer);
      let found = false;
      const next = chain.map((item) => {
        if (item.id !== payload.instanceId) return item;
        found = true;
        return { ...item, gradient: payload.gradient };
      });
      if (!found) return;
      actions.fast.overrideLayer(activeFrame.id, activeLayer.hostId ?? activeLayer.id, { filters: next });
    },
  } as EditorCommand<P.ApplyFilterGradientPayload, void>,
};

export default FILTER_COMMANDS;
