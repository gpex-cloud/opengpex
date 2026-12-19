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
 * FilterGroupItem — the layers-drawer UI for a layer's non-destructive
 * pixel filter chain (`Layer.filters`), the EffectGroupItem sibling.
 *
 * Display rules:
 *  - ALL instances render, disabled ones included — an eye-off row must stay
 *    visible so it can be re-enabled (unlike the effects family, which hides
 *    disabled instances entirely).
 *  - Multiple instances list newest-first (reversed chain order), matching the
 *    layer stack and masks panel; this reversal is display-only and does not
 *    affect storage/evaluation order or row ordinals.
 *  - Row labels are the category label plus the within-category ordinal from
 *    the core chain vocabulary (`filterInstanceOrdinal` + `filterInstanceLabel`),
 *    the single naming authority every UI surface shares.
 *  - Rows whose coverage mask has never been painted render dimmed: an
 *    unpainted filter contributes no output until its mask has coverage.
 *
 * Interaction rules:
 *  - The mask-coverage-tint (rubylith) button routes through the volatile
 *    fast-track (`actions.fast.togglePinnedMaskTint`) — a per-session UI
 *    gate, deliberately NOT an undoable document mutation. It renders for
 *    every instance but is disabled until the instance carries a mask.
 *  - Eye toggle / delete route through the core adv commands
 *    `adv.layer.filter.toggle` / `adv.layer.filter.remove` (undoable document
 *    mutations; the toggle flips the enabled flag because `enabled` is
 *    omitted from the payload).
 *  - The collapsed group row carries a trailing hover trash that deletes the
 *    WHOLE stack in one undoable step via `adv.layer.filter.removeAll`; it
 *    must stopPropagation first so the row click never toggles the panel.
 *  - Hover-close discipline mirrors the mask family: leaving BOTH the group
 *    row and the floating panel arms the 200ms grace timer; re-entering
 *    either surface within the window cancels the pending close, and pointer
 *    events inside the panel never close it (no paint-session pin exists for
 *    filters). Escape / an outside pointerdown / layer-list scroll / clicking
 *    the group row again remain the other dismissal paths, owned by the
 *    MaskGroupPanel's outside-press handling.
 *  - Clicking a row SELECTS the instance: it selects the host layer, sets the
 *    retouch sub-mode to the instance's category (a tool-preference config
 *    write, not a document mutation), activates the retouch tool, and
 *    publishes the `signal.active_filter_instance` jump payload
 *    `{ layerId, instanceId, nonce }`. Selection never creates or resurrects
 *    an instance — it is signals and preferences only. The RetouchPanel dials
 *    whichever record its existing strategy-B tail resolution owns for that
 *    category on the newly active layer, so the jump lands exactly when the
 *    clicked instance is the enabled tail of the chain in its category.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Eye, EyeOff, Trash2 } from 'lucide-react';
import ActionButton from '@opengpex/editor/widgets/ActionButton';
import type { Layer, LayerFilterInstance, InteractionSignalValue } from '@opengpex/editor/core/types';
import {
  getFilterChain,
  filterInstanceOrdinal,
  filterInstanceLabel,
} from '@opengpex/editor/core/layer/filters';
import { useEditorState, useEditorServices } from '@opengpex/editor/core/context';
import { useMaskTintActive, useAnyMaskTintActive } from '@opengpex/editor/core/state/volatile';
// Cross-plugin invocation per the facade spec: the producing plugin's API
// carries the registered uid; the consumer dispatches by
// `actions.executeCommand(uid)` — never a hand-typed id string.
import { CraftContainerAPI } from '@opengpex/editor/plugins/base/drawers/CraftContainer/protocols';
import { RetouchOverlayAPI } from '@opengpex/editor/plugins/base/overlays/RetouchOverlay/protocols';
import { MaskGroupPanel } from './MaskGroupPanel';
import {
  MaskTintButton,
  actionClusterVisibilityClass,
} from './MaskTintButton';

/** Shared 28px row geometry — mirrors the mask/effect family rows. The
 * `group/filter` scope drives the trailing hover actions' reveal. */
const ROW_CLASS =
  'group/filter flex items-center gap-2 px-2 py-1 rounded-md transition-all h-[28px] select-none cursor-pointer shadow-[0_1px_2px_rgba(0,0,0,0.02)] bg-[var(--bg-stage)]/30 hover:bg-[var(--bg-stage)]/60 border border-[var(--border-subtle)]/60 hover:border-[var(--border-light)]';

/** Hover-open delay before the floating panel appears (the family-row rhythm). */
export const FILTER_PANEL_OPEN_DELAY_MS = 120;
/** Grace period after the pointer leaves before the panel auto-closes. */
export const FILTER_PANEL_CLOSE_DELAY_MS = 200;

/**
 * Badge/count summary for the layer row and the row menu: the filter chain's
 * length counts EVERY instance (disabled ones included — they stay listed so
 * they can be re-enabled, so the count must not hide them).
 */
export function filterStackSummary(
  layer: Pick<Layer, 'filters'>,
): { count: number; has: boolean } {
  const count = getFilterChain(layer).length;
  return { count, has: count > 0 };
}

/**
 * Per-layer display plan for the filter family, the mask families' threshold
 * in filters edition: no instances render nothing, a single instance renders
 * flat under the layer row, and two or more collapse into the group row with
 * the floating member panel.
 */
export function planFilterGroup(
  layer: Pick<Layer, 'filters'>,
): 'none' | 'flat' | 'group' {
  const count = getFilterChain(layer).length;
  if (count === 0) return 'none';
  return count === 1 ? 'flat' : 'group';
}

/**
 * True when the instance contributes no filter output yet: it either carries
 * no coverage mask at all or its mask has never been painted.
 */
export function isFilterInstanceUnpainted(instance: LayerFilterInstance): boolean {
  return instance.mask?.painted !== true;
}

// ─── Row-level select (jump-to-retouch) ──────────────────────────────────────

/**
 * The exact action sequence a filter row click performs, extracted so tests
 * can assert the dispatch order against recorded action spies. Pure
 * orchestration over the injected `actions` — no store access of its own:
 *
 *  1. select the host layer (the retouch panel's tail resolution reads the
 *     ACTIVE layer, so the jump must land there first),
 *  2. publish the jump signal `{ layerId, instanceId, nonce }`,
 *  3. dial the retouch sub-mode to the instance's category (a persisted tool
 *     preference — the panel reads the mode from its config slice),
 *  4. activate the retouch tool, but only when it is not active yet:
 *     CraftContainer's setCraft command TOGGLES, and a jump from inside the
 *     retouch tool must not switch the tool off.
 */
export function dispatchFilterInstanceSelect(
  actions: {
    setActiveLayer: (frameId: string, layerId: string | null) => void;
    setStateSignal: (key: string, value: InteractionSignalValue) => void;
    updatePluginConfig: (pluginId: string, patch: Record<string, unknown>) => void;
    executeCommand: <P>(id: string, payload?: P) => unknown;
  },
  opts: {
    frameId: string | undefined;
    layerId: string;
    instanceId: string;
    category: LayerFilterInstance['category'];
    /** CraftContainer's currently active craft, null when no tool is active. */
    activeCraft: string | null | undefined;
  },
): void {
  // A jump without a frame has nowhere to land — the panel's tail resolution
  // reads the active layer of the ACTIVE frame.
  if (!opts.frameId) return;
  actions.setActiveLayer(opts.frameId, opts.layerId);
  actions.setStateSignal(RetouchOverlayAPI.signals.activeFilterInstance, {
    layerId: opts.layerId,
    instanceId: opts.instanceId,
    nonce: Date.now(),
  });
  actions.updatePluginConfig(RetouchOverlayAPI.configKey, {
    retouchToolMode: opts.category,
  });
  if (opts.activeCraft !== 'retouch') {
    actions.executeCommand(CraftContainerAPI.commands.setCraft.uid, {
      craft: 'retouch',
    });
  }
}

// ─── Member row ───────────────────────────────────────────────────────────────

/**
 * One filter member row, rendered both FLAT under the layer row (a stack with
 * a single instance) and as a member row inside the floating group panel —
 * the same dual-mount discipline as MaskItem / EffectMemberRow.
 */
export function FilterMemberRow({
  layerId,
  instance,
  ordinal,
}: {
  layerId: string;
  instance: LayerFilterInstance;
  /** 1-based within-category ordinal (the core vocabulary's naming authority). */
  ordinal: number;
}) {
  const { activeFrame, state } = useEditorState();
  const { actions } = useEditorServices();

  const enabled = instance.enabled;
  const unpainted = isFilterInstanceUnpainted(instance);
  // Disabled rows follow the MaskItem dimming; unpainted rows render muted —
  // dimmer than a live row but still readable, since the instance exists and
  // only lacks painted coverage.
  const dim = !enabled ? 'opacity-30' : unpainted ? 'opacity-60' : 'opacity-100';
  const unpaintedTitle = unpainted
    ? 'No painted coverage yet — this filter paints nothing until its mask is painted'
    : undefined;

  // Mask coverage tint (rubylith) gate for THIS filter instance: the gate
  // identity is the instance id (the engine keys FilterMask tints by
  // `stage.instanceId`, not by mask asset id). Reading it reactively costs
  // one boolean snapshot — the row re-renders only when its own gate flips.
  const tintActive = useMaskTintActive(layerId, instance.id);

  const select = useCallback(() => {
    dispatchFilterInstanceSelect(actions, {
      frameId: activeFrame?.id,
      layerId,
      instanceId: instance.id,
      category: instance.category,
      activeCraft: state.interaction.signals[CraftContainerAPI.signals.activeCraft] as
        | string
        | null
        | undefined,
    });
  }, [actions, activeFrame, layerId, instance.id, instance.category, state]);

  return (
    <div
      className={ROW_CLASS}
      data-testid={`filter-row-${instance.id}`}
      onClick={(e) => {
        e.stopPropagation();
        select();
      }}
      title={unpaintedTitle}
    >
      {/* Family badge, letter "F" — the MaskItem member badge with the
          filters letter and the sky family tint. */}
      <div
        className={`w-[18px] h-[18px] rounded-sm flex items-center justify-center shrink-0 border border-sky-500/20 bg-black text-white text-[10px] font-black tracking-tighter ${dim}`}
      >
        F
      </div>
      <span className={`text-[10px] font-bold truncate text-[var(--text-main)] ${dim}`}>
        {filterInstanceLabel(instance, ordinal)}
      </span>
      {/* Unpainted marker: the row-level hint that the instance is dormant. */}
      {unpainted && (
        <span
          className={`text-[9px] font-semibold text-[var(--text-muted)] shrink-0 leading-none ${dim}`}
        >
          Unpainted
        </span>
      )}
      <span className="flex-1" />
      {/* Trailing hover actions — the MaskItem placement: the actions stay
          hidden until row hover, in the row's right cluster. The tint button
          flips the mask-coverage-tint pin (a volatile write, NOT undoable);
          the eye flips the enabled flag (payload omits `enabled`, so the
          command toggles); the trash deletes the instance for good. The
          cluster pins visible while this row's tint is active — the user must
          always be able to reach the switch that turns the glow off, even
          with the pointer elsewhere. */}
      <div
        data-testid={`filter-actions-${instance.id}`}
        className={`flex items-center gap-0 transition-opacity ${actionClusterVisibilityClass(tintActive, 'filter')}`}
      >
        <MaskTintButton
          tintActive={tintActive}
          onToggle={() => actions.fast.togglePinnedMaskTint(layerId, instance.id)}
          disabled={!instance.mask}
        />
        <ActionButton
          icon={enabled ? <Eye size={11} /> : <EyeOff size={11} className="text-rose-500" />}
          onClick={(e) => {
            e.stopPropagation();
            actions.adv.layer.filter.toggle.execute({ layerId, instanceId: instance.id });
          }}
          variant="glass"
          size="sm"
          className="w-5 h-5"
        />
        <ActionButton
          icon={<Trash2 size={11} />}
          onClick={(e) => {
            e.stopPropagation();
            actions.adv.layer.filter.remove.execute({ layerId, instanceId: instance.id });
          }}
          variant="glass"
          size="sm"
          className="w-5 h-5 hover:text-rose-500"
        />
      </div>
    </div>
  );
}

// ─── Group row + floating panel ───────────────────────────────────────────────

/**
 * Collapsed single row for a layer's filter stack with two or more members.
 * Opens the floating member panel after a short hover delay; a tap toggles
 * it for touch input. The panel lists ALL instances in reversed chain order
 * (newest-added on top, matching the layer stack and masks panel) while
 * keeping each row's within-category ordinal computed against the original
 * chain order so labels never renumber.
 */
export function FilterGroupItem({
  layerId,
  instances,
}: {
  layerId: string;
  /** The layer's FULL filter chain — disabled members stay listed. */
  instances: LayerFilterInstance[];
}) {
  const rowRef = useRef<HTMLDivElement>(null);
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rowHovered = useRef(false);
  const panelHovered = useRef(false);
  const [open, setOpen] = useState(false);
  const [anchorRect, setAnchorRect] = useState<DOMRect | null>(null);
  const { actions } = useEditorServices();

  // Collapsed-row tint indicator: ONE subscription for the whole group ("any
  // member's coverage tint on"), re-rendering the row only when that boolean
  // flips — never per member, never per frame.
  const memberIds = useMemo(
    () => instances.map((instance) => instance.id),
    [instances],
  );
  const anyTintActive = useAnyMaskTintActive(layerId, memberIds);

  const clearTimers = useCallback(() => {
    if (openTimer.current) clearTimeout(openTimer.current);
    if (closeTimer.current) clearTimeout(closeTimer.current);
    openTimer.current = null;
    closeTimer.current = null;
  }, []);

  useEffect(() => clearTimers, [clearTimers]);

  const openPanel = useCallback(() => {
    if (!rowRef.current) return;
    setAnchorRect(rowRef.current.getBoundingClientRect());
    setOpen(true);
  }, []);

  const handlePointerEnter = useCallback(() => {
    rowHovered.current = true;
    if (closeTimer.current) {
      clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
    openTimer.current = setTimeout(openPanel, FILTER_PANEL_OPEN_DELAY_MS);
  }, [openPanel]);

  const armAutoClose = useCallback(() => {
    if (openTimer.current) {
      clearTimeout(openTimer.current);
      openTimer.current = null;
    }
    if (!open) return;
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = setTimeout(() => {
      if (!panelHovered.current && !rowHovered.current) setOpen(false);
    }, FILTER_PANEL_CLOSE_DELAY_MS);
  }, [open]);

  const handleRowPointerLeave = useCallback(() => {
    rowHovered.current = false;
    armAutoClose();
  }, [armAutoClose]);

  return (
    <>
      <div
        ref={rowRef}
        data-testid="filter-family-group"
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handleRowPointerLeave}
        onClick={(e) => {
          e.stopPropagation();
          if (open) {
            setOpen(false);
          } else {
            openPanel();
          }
        }}
        className={ROW_CLASS}
      >
        {/* Stacked-cards badge, letter "F" — the MaskGroupItem family badge
            with the filters letter, reading as "a stack of filters". */}
        <div className="relative w-[18px] h-[18px] shrink-0">
          <div className="absolute left-[5px] top-[5px] w-[16px] h-[16px] rounded-sm border border-white/15 bg-black" />
          <div className="absolute left-[3px] top-[3px] w-[16px] h-[16px] rounded-sm bg-white" />
          <div className="absolute left-[0px] top-[0px] w-full h-full rounded-sm flex items-center justify-center border border-white/20 bg-black text-white text-[10px] font-black tracking-tighter">
            F
          </div>
        </div>
        <span className="text-[10px] font-bold text-[var(--text-main)] shrink-0 leading-none tracking-tight">
          Filters
        </span>
        <span className="flex-1 min-w-0" />
        {/* Coverage-tint indicator: a weak rubylith-pink dot while ANY
            collapsed member's mask tint is on (the members' own switches stay
            reachable in the floating panel). Sits before the count so the
            count never moves. */}
        {anyTintActive && (
          <span
            data-testid="filter-family-tint-indicator"
            className="w-1.5 h-1.5 rounded-full bg-pink-500 shrink-0 leading-none"
            title="A filter's mask coverage tint is on"
          />
        )}
        {/* Group-delete hover action cluster — the member rows' reveal
            discipline: hidden until row hover, pinned visible while any
            member's tint is on. The trash deletes the WHOLE stack through
            the undoable `adv.layer.filter.removeAll` command (no confirm
            dialog, matching the member rows); stopPropagation first so the
            row click never toggles the floating panel. Sits BEFORE the
            count so the count stays the row's rightmost anchor and never
            moves when the cluster reveals. */}
        <div
          data-testid="filter-family-delete"
          className={`flex items-center gap-0 transition-opacity ${actionClusterVisibilityClass(anyTintActive, 'filter')}`}
        >
          <ActionButton
            icon={<Trash2 size={11} />}
            onClick={(e) => {
              e.stopPropagation();
              actions.adv.layer.filter.removeAll.execute({ layerId });
            }}
            variant="glass"
            size="sm"
            className="w-5 h-5 hover:text-rose-500"
          />
        </div>
        <span className="text-[10px] font-bold text-[var(--text-muted)] shrink-0 leading-none tracking-tight">
          {`×${instances.length}`}
        </span>
      </div>

      {open && anchorRect && (
        <MaskGroupPanel
          testId="filter-group-panel"
          anchorRect={anchorRect}
          remeasureKey={instances.length}
          onPointerEnter={() => {
            panelHovered.current = true;
            if (closeTimer.current) {
              clearTimeout(closeTimer.current);
              closeTimer.current = null;
            }
          }}
          onPointerLeave={() => {
            panelHovered.current = false;
            armAutoClose();
          }}
          onClose={() => setOpen(false)}
        >
          {[...instances].reverse().map((instance) => (
            <FilterMemberRow
              key={instance.id}
              layerId={layerId}
              instance={instance}
              ordinal={filterInstanceOrdinal(instances, instance.id)}
            />
          ))}
        </MaskGroupPanel>
      )}
    </>
  );
}
