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
 *  - Dimming follows the `enabled` flag ONLY. Under the B2 whole-image
 *    semantics `mask === undefined` is a LIVE whole-layer instance (the
 *    filter panel's own binding), so the retired "unpainted = dormant"
 *    criterion would have greyed out every panel-born filter; there is no
 *    unpainted badge or dim tier anymore.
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
 *  - Row clicks are deliberately INERT (ruling 2026-12-26): a list row that
 *    silently switched the active tool read as an accidental mode change, so
 *    the retired jump-to-retouch select is gone — the tint / eye / trash
 *    buttons are this row's entire interaction surface, and per-instance dial
 *    editing lives in the Retouch tool's own binding (the newest painted
 *    application per category), not here.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Expand, Eye, EyeOff, Pencil, SquareDashed, Trash2 } from 'lucide-react';
import ActionButton from '@opengpex/editor/widgets/ActionButton';
import { isCanvasFilterCategory, type CanvasFilterCategory, type Layer, type LayerFilterInstance } from '@opengpex/editor/core/types';
import {
  getFilterChain,
  FILTER_CATEGORY_LABELS,
} from '@opengpex/editor/core/layer/filters';
import { FILTER_CATEGORY_ICONS } from '@opengpex/editor/icons';
import { useEditorServices, useEditorState } from '@opengpex/editor/core/context';
import { ensureDrawerOpen } from '@opengpex/editor/core/helpers/drawer';
import { CMD_SET_FILTER_GROUP, FILTERS_DRAWER_UID } from '@opengpex/editor/plugins/base/drawers/FiltersDrawer/protocols';
import {
  resolveFilterGroupForCategory,
  summarizeFilterInstance,
  isEditingFilterInstance,
} from '@opengpex/editor/plugins/base/drawers/FiltersDrawer/components/panels/models';
import {
  LinearGradientIcon,
  RadialGradientIcon,
} from '@opengpex/editor/plugins/base/overlays/GradientOverlay/gradient/icons';
import { useMaskTintActive, useAnyMaskTintActive } from '@opengpex/editor/core/state/volatile';
import { GroupPopover } from './GroupPopover';
import {
  MaskTintButton,
  actionClusterVisibilityClass,
} from '../MaskTintButton';

/** Shared 28px row geometry — mirrors the mask/effect family rows. The
 * `group/filter` scope drives the trailing hover actions' reveal. */
const ROW_CLASS =
  'group/filter flex items-center gap-2 px-2 py-1 rounded-md transition-colors duration-100 h-[28px] select-none cursor-default bg-transparent hover:bg-black/[0.08] dark:hover:bg-[var(--bg-stage)]/60 ring-1 ring-inset ring-transparent';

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

// ─── Member row ───────────────────────────────────────────────────────────────

/**
 * One filter member row, rendered both FLAT under the layer row (a stack with
 * a single instance) and as a member row inside the floating group panel —
 * the same dual-mount discipline as MaskItem / EffectMemberRow.
 */
export function FilterMemberRow({
  layerId,
  instance,
}: {
  layerId: string;
  instance: LayerFilterInstance;
}) {
  const { actions, plugins } = useEditorServices();
  const { activeFrame, state } = useEditorState();

  const enabled = instance.enabled;
  const dim = enabled ? 'opacity-100' : 'opacity-30';
  const editingThisFilter = isEditingFilterInstance(state, layerId, instance.id);
  const canEditInFiltersDrawer = !instance.mask && isCanvasFilterCategory(instance.category);
  const fullSummary = summarizeFilterInstance(instance);
  const label = instance.gradient
    ? summarizeFilterInstance(instance, { includeScope: false })
    : fullSummary;

  // Mask coverage tint (rubylith) gate for THIS filter instance: the gate
  // identity is the instance id (the engine keys FilterMask tints by
  // `stage.instanceId`, not by mask asset id). Reading it reactively costs
  // one boolean snapshot — the row re-renders only when its own gate flips.
  const tintActive = useMaskTintActive(layerId, instance.id);

  return (
    <div
      className={ROW_CLASS}
      data-testid={`filter-row-${instance.id}`}
    >
      {/* Family badge, letter "F" — the MaskItem member badge with the
          filters letter and the sky family tint. */}
      <div
        className={`w-[18px] h-[18px] rounded-sm flex items-center justify-center shrink-0 border border-sky-500/20 bg-black text-white text-[10px] font-black tracking-tighter ${dim}`}
      >
        F
      </div>
      {/* Instance scope indicators — whole-canvas dot / frozen selection
          dashed box / painted tool glyph denote the spatial domain, while
          the gradient glyph renders independently alongside them so a
          whole-canvas or selection-confined gradient shows both. */}
      {!instance.shape && !instance.mask && (
        <span
          className={`shrink-0 flex items-center text-[var(--text-muted)] ${dim}`}
          title="Whole canvas"
        >
          <Expand size={12} />
        </span>
      )}
      {instance.shape && (
        <span
          className={`shrink-0 flex items-center text-[var(--text-muted)] ${dim}`}
          title="Confined to a frozen selection"
        >
          <SquareDashed size={12} />
        </span>
      )}
      {!instance.shape && instance.mask && (() => {
        const CategoryIcon = FILTER_CATEGORY_ICONS[instance.category];
        return (
          <span
            className={`shrink-0 flex items-center text-[var(--text-muted)] ${dim}`}
            title={FILTER_CATEGORY_LABELS[instance.category]}
          >
            <CategoryIcon size={12} />
          </span>
        );
      })()}
      {instance.gradient && (
        <span
          className={`shrink-0 flex items-center text-[var(--text-muted)] ${dim}`}
          title={instance.gradient.kind === 'linear' ? 'Linear gradient' : 'Radial gradient'}
        >
          {instance.gradient.kind === 'linear'
            ? <LinearGradientIcon size={12} />
            : <RadialGradientIcon size={12} />}
        </span>
      )}
      <span
        className={`text-[10px] font-bold truncate text-[var(--text-main)] ${dim}`}
        title={fullSummary}
      >
        {label}
      </span>
      <span className="flex-1" />
      <div
        data-testid={`filter-actions-${instance.id}`}
        className={`flex items-center gap-0 transition-opacity ${actionClusterVisibilityClass(tintActive || editingThisFilter, 'filter')}`}
      >
        {canEditInFiltersDrawer && (
          <ActionButton
            icon={<Pencil size={11} />}
            tooltip={
              editingThisFilter
                ? 'Close editing (back to default binding)'
                : 'Edit this filter in Filters panel'
            }
            onClick={(e) => {
              e.stopPropagation();
              if (editingThisFilter) {
                actions.setActiveEdit(null);
                return;
              }
              // Shared "open me" mechanism: idempotent, group-aware.
              ensureDrawerOpen({ state, actions, plugins }, FILTERS_DRAWER_UID);
              if (activeFrame) {
                actions.history.commitCheckpoint(activeFrame.id);
              }
              actions.executeCommand(`${FILTERS_DRAWER_UID}.${CMD_SET_FILTER_GROUP}`, {
                group: resolveFilterGroupForCategory(instance.category as CanvasFilterCategory),
              });
              actions.setActiveEdit({
                owner: FILTERS_DRAWER_UID,
                target: instance.id,
                payload: {
                  kind: 'filter-instance',
                  layerId,
                  category: instance.category,
                },
              });
            }}
            variant="glass"
            size="sm"
            className="w-5 h-5"
            iconClassName={
              editingThisFilter
                ? 'text-pink-500 dark:text-pink-400'
                : 'text-zinc-500 dark:text-zinc-400 group-hover:text-pink-500 dark:group-hover:text-pink-400'
            }
          />
        )}
        {instance.mask && (
          <MaskTintButton
            tintActive={tintActive}
            onToggle={() => actions.fast.togglePinnedMaskTint(layerId, instance.id)}
          />
        )}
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
            if (editingThisFilter) {
              actions.setActiveEdit(null);
            }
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
export function FilterGroup({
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
  const { state } = useEditorState();

  const editingActive = useMemo(
    () => instances.some((instance) => isEditingFilterInstance(state, layerId, instance.id)),
    [instances, state, layerId],
  );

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
    if (!open || editingActive) return;
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = setTimeout(() => {
      if (!panelHovered.current && !rowHovered.current) setOpen(false);
    }, FILTER_PANEL_CLOSE_DELAY_MS);
  }, [open, editingActive]);

  const handleRowPointerLeave = useCallback(() => {
    rowHovered.current = false;
    armAutoClose();
  }, [armAutoClose]);

  const prevEditingActive = useRef(false);
  useEffect(() => {
    const wasEditing = prevEditingActive.current;
    prevEditingActive.current = editingActive;
    if (!wasEditing && editingActive) {
      openPanel();
      return;
    }
    if (wasEditing && !editingActive && open && !rowHovered.current && !panelHovered.current) {
      armAutoClose();
    }
  }, [editingActive, open, armAutoClose, openPanel]);

  return (
    <>
      <div
        ref={rowRef}
        data-testid="filter-family-group"
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handleRowPointerLeave}
        onClick={(e) => {
          e.stopPropagation();
          if (open && !editingActive) {
            setOpen(false);
          } else {
            openPanel();
          }
        }}
        className={`group/filter relative flex items-center gap-2 px-2 py-1 rounded-md overflow-hidden transition-colors duration-100 h-[28px] select-none cursor-default ${
          editingActive
            ? 'bg-emerald-500/[0.12] ring-1 ring-inset ring-emerald-500/45'
            : 'bg-transparent hover:bg-black/[0.08] dark:hover:bg-[var(--bg-stage)]/60 ring-1 ring-inset ring-transparent'
        }`}
      >
        {editingActive && (
          <div className="absolute left-0 top-1 bottom-1 w-[2px] rounded-r-full bg-emerald-400 pointer-events-none" />
        )}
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
              if (editingActive) {
                actions.setActiveEdit(null);
              }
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
        {editingActive && (
          <span className="text-[9px] font-semibold text-emerald-500 shrink-0 leading-none">
            Editing
          </span>
        )}
      </div>

      {open && anchorRect && (
        <GroupPopover
          testId="filter-group-panel"
          anchorRect={anchorRect}
          remeasureKey={instances.length}
          editingActive={editingActive}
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
            />
          ))}
        </GroupPopover>
      )}
    </>
  );
}
