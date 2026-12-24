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

"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  Layer,
  VectorMask,
  BitmapMask,
  AdjustmentMask,
} from "@opengpex/editor/core/types";
import { useAnyMaskTintActive } from "@opengpex/editor/core/state/volatile";
import { useMaskEdit } from "../../hooks";
import { MaskItem } from "./MaskItem";
import { MaskGroupPanel } from "./MaskGroupPanel";

/**
 * Display-level auto-grouping of a layer's mask families. When one family
 * (vector / bitmap / adjust) holds two or more masks, the flat per-mask rows
 * collapse into a single group row; hovering (or tapping) the row opens a
 * floating panel that lists the members with the existing row components.
 * The grouping is purely derived from the mask arrays — nothing is stored,
 * persisted, or undo-tracked, so adding/removing a mask naturally crosses
 * the group threshold in both directions.
 */
export type MaskFamily = "vector" | "bitmap" | "adjust";

export type AnyLayerMask = VectorMask | BitmapMask | AdjustmentMask;

export interface MaskGroupPlanEntry {
  family: MaskFamily;
  /** "flat" = render the single mask row as before, "group" = render a group row */
  mode: "flat" | "group";
}

const FAMILY_ORDER: MaskFamily[] = ["vector", "bitmap", "adjust"];

/** Plural family name shown on the collapsed group row. */
const FAMILY_PLURAL: Record<MaskFamily, string> = {
  vector: "Vectors",
  bitmap: "BitmapMasks",
  adjust: "Adjustments",
};

/** Masks of one family, in storage order (oldest first, same as the model). */
export function familyMasks(
  layer: Pick<Layer, "vectorMasks" | "bitmapMasks" | "adjustMasks">,
  family: MaskFamily,
): AnyLayerMask[] {
  switch (family) {
    case "vector":
      return layer.vectorMasks ?? [];
    case "bitmap":
      return layer.bitmapMasks ?? [];
    case "adjust":
      return layer.adjustMasks ?? [];
  }
}

/**
 * Bitmap member list in DISPLAY order: each eraser/restore PAIR stays
 * adjacent with the eraser below the restore, and a soft (AA-on) pair is
 * separated from a hard (AA-off) pair. Pairing is per hard flag — the hard
 * constraint (soft values must never land in a hard record) makes soft and
 * hard strokes live in different records, so the natural grouping is one
 * pair per hard class, ordered by its newest member (newest pair on top
 * after the caller's reverse). Storage order is otherwise preserved inside
 * each sub-group; the model's storage array itself is never reordered (the
 * GPU combine enumerates it independently and is order-agnostic).
 */
export function bitmapMasksDisplayOrder(masks: readonly AnyLayerMask[]): AnyLayerMask[] {
  const asBitmap = (m: AnyLayerMask): BitmapMask => m as BitmapMask;
  const withIdx = masks.map((m, i) => ({ m, i }));
  // The pair a record belongs to = its hard flag; a pair's recency = its
  // newest member's storage index.
  const newestOfPair = (hard: boolean) =>
    withIdx.reduce(
      (acc, x) => (!!asBitmap(x.m).hard === hard && x.i > acc ? x.i : acc),
      -1,
    );
  return [...withIdx]
    .sort((A, B) => {
      const pairA = newestOfPair(!!asBitmap(A.m).hard);
      const pairB = newestOfPair(!!asBitmap(B.m).hard);
      if (pairA !== pairB) return pairA - pairB; // older pair group first —
      // the caller reverses for display, so the NEWEST pair lands on top
      const famA = asBitmap(A.m).inverted ? 1 : 0; // within a pair: eraser first,
      const famB = asBitmap(B.m).inverted ? 1 : 0; // restore second (eraser renders below)
      if (famA !== famB) return famA - famB;
      return A.i - B.i; // stable within the same sub-group
    })
    .map((x) => x.m);
}

/**
 * Per-family render plan in display order: families with masks either keep
 * their single flat row or collapse into one group row (count >= 2).
 */
export function planMaskGroups(
  layer: Pick<Layer, "vectorMasks" | "bitmapMasks" | "adjustMasks">,
): MaskGroupPlanEntry[] {
  const plan: MaskGroupPlanEntry[] = [];
  for (const family of FAMILY_ORDER) {
    const count = familyMasks(layer, family).length;
    if (count === 0) continue;
    plan.push({ family, mode: count >= 2 ? "group" : "flat" });
  }
  return plan;
}

/**
 * The collapsed group row's coverage-tint indicator treatment, derived from
 * the group's membership and the reactive "any member's tint is on" boolean:
 *
 *   - inactive → `null` (no indicator at all — the exact quiet default);
 *   - a bitmap group whose tintable members are ALL one sub-family → that
 *     family's hue (erase blue / restore green), the same colour its member
 *     buttons and the canvas wash use;
 *   - anything else — mixed erase+restore members, or a non-bitmap family
 *     that cannot own a tint switch at all — → a NEUTRAL muted dot.
 *
 * The neutral fallback is the honesty rule: the group row collapses several
 * members behind one dot, so a coloured dot must be provably uniform or it
 * would claim a family the active member may not belong to. Pure so tests
 * can pin every branch without mounting React.
 */
export function maskGroupTintIndicatorClass(
  family: MaskFamily,
  masks: readonly AnyLayerMask[],
  anyTintActive: boolean,
): string | null {
  if (!anyTintActive) return null;
  const NEUTRAL = "bg-[var(--text-muted)]";
  if (family !== "bitmap" || masks.length === 0) return NEUTRAL;
  const allRestore = masks.every((m) => (m as BitmapMask).inverted === true);
  const allErase = masks.every((m) => (m as BitmapMask).inverted !== true);
  if (allRestore) return "bg-blue-500";
  if (allErase) return "bg-pink-500";
  return NEUTRAL;
}

interface MaskGroupItemProps {
  layerId: string;
  family: MaskFamily;
  masks: AnyLayerMask[];
}

/**
 * Collapsed single row for one mask family with >= 2 members. Opens the
 * floating member panel after a short hover delay; a tap toggles it for
 * touch input. While any bitmap member is in its paint-to-erase editing
 * session, the row shows an emerald editing state and the panel stays
 * pinned open (no auto-close) so the editing entry point never disappears
 * mid-stroke.
 */
export const MaskGroupItem = ({ layerId, family, masks }: MaskGroupItemProps) => {
  const { maskEditing } = useMaskEdit();
  const rowRef = useRef<HTMLDivElement>(null);
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rowHovered = useRef(false);
  const panelHovered = useRef(false);
  const [open, setOpen] = useState(false);
  const [anchorRect, setAnchorRect] = useState<DOMRect | null>(null);

  // Only bitmap masks have a paint editing session; the group row lights up
  // and pins the panel when one of THIS group's members is being edited.
  const editingActive =
    family === "bitmap" &&
    !!maskEditing &&
    maskEditing.layerId === layerId &&
    masks.some((m) => m.id === maskEditing.maskId);

  // Collapsed-row tint indicator: ONE subscription for the whole group ("any
  // member's coverage tint on"), re-rendering the row only when that boolean
  // flips — never per member, never per frame. The id list is memoized so an
  // unrelated render never churns the snapshot reader.
  const memberIds = useMemo(() => masks.map((m) => m.id), [masks]);
  const anyTintActive = useAnyMaskTintActive(layerId, memberIds);
  const tintIndicatorClass = maskGroupTintIndicatorClass(family, masks, anyTintActive);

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
    openTimer.current = setTimeout(openPanel, 120);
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
    }, 200);
  }, [open, editingActive]);

  const handleRowPointerLeave = useCallback(() => {
    rowHovered.current = false;
    armAutoClose();
  }, [armAutoClose]);

  // When editing ends externally (e.g. Escape while the pointer is on the
  // canvas), the pointer-leave event already fired while editingActive was
  // true and skipped arming the close timer. Arm it now if neither the row
  // nor the panel is hovered.
  const prevEditingActive = useRef(editingActive);
  useEffect(() => {
    const wasEditing = prevEditingActive.current;
    prevEditingActive.current = editingActive;
    if (wasEditing && !editingActive && open && !rowHovered.current && !panelHovered.current) {
      armAutoClose();
    }
  }, [editingActive, open, armAutoClose]);

  return (
    <>
      <div
        ref={rowRef}
        data-testid={`mask-group-row-${family}`}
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
        className={`relative flex items-center gap-2 px-2 py-1 rounded-md overflow-hidden transition-colors duration-100 h-[28px] select-none cursor-pointer ${
          editingActive
            ? "bg-emerald-500/[0.12] ring-1 ring-inset ring-emerald-500/45"
            : "bg-transparent hover:bg-black/[0.08] dark:hover:bg-[var(--bg-stage)]/60 ring-1 ring-inset ring-transparent"
        }`}
      >
        {editingActive && (
          <div className="absolute left-0 top-1 bottom-1 w-[2px] rounded-r-full bg-emerald-400 pointer-events-none" />
        )}
        {/* Stacked-cards badge: the family badge sits on top and two ghost
            cards cascade toward the bottom-right at 45°, reading as "a stack
            of masks". The middle card is white and the back card black so
            the stack stays legible even though every fill is dark. */}
        {/* Stacked-cards badge: the family badge sits on top and two ghost
            cards cascade toward the bottom-right at 45°, reading as "a stack
            of masks". The middle card is white and the back card black so
            the stack stays legible even though every fill is dark. Ghosts
            overflow a main-badge-sized box so the stack stays vertically
            centered on the row. */}
        <div className="relative w-[18px] h-[18px] shrink-0">
          <div className="absolute left-[5px] top-[5px] w-[16px] h-[16px] rounded-sm border border-white/15 bg-black" />
          <div className="absolute left-[3px] top-[3px] w-[16px] h-[16px] rounded-sm bg-white" />
          <div className="absolute left-[0px] top-[0px] w-full h-full rounded-sm flex items-center justify-center border border-white/20 bg-black text-white text-[10px] font-black tracking-tighter">
            {family === "adjust" ? "A" : family === "bitmap" ? "B" : "V"}
          </div>
        </div>
        <span className="text-[10px] font-bold text-[var(--text-main)] shrink-0 leading-none tracking-tight">
          {FAMILY_PLURAL[family]}
        </span>
        <span className="flex-1 min-w-0" />
        {/* Coverage-tint indicator: a weak dot while ANY collapsed member's
            mask tint is on — the member's own family hue when the tintable
            members are uniformly erase (blue) / restore (green), a neutral
            muted dot when they mix (a coloured dot would claim a family the
            active member may not belong to). Sits before the count so the
            count never moves. */}
        {tintIndicatorClass && (
          <span
            data-testid={`mask-group-tint-indicator-${family}`}
            className={`w-1.5 h-1.5 rounded-full shrink-0 leading-none ${tintIndicatorClass}`}
            title="A mask's coverage tint is on"
          />
        )}
        <span className="text-[10px] font-bold text-[var(--text-muted)] shrink-0 leading-none tracking-tight">
          {`×${masks.length}`}
        </span>
        {editingActive && (
          <span className="text-[9px] font-semibold text-emerald-500 shrink-0 leading-none">
            Editing
          </span>
        )}
      </div>

      {open && anchorRect && (
        <MaskGroupPanel
          anchorRect={anchorRect}
          remeasureKey={masks.length}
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
          {/* Bitmap pairs (eraser+restore per AA class) render pair-adjacent
              with the eraser below its restore; vector/adjust keep storage
              order. */}
          {[...(family === "bitmap" ? bitmapMasksDisplayOrder(masks) : masks)]
            .reverse()
            .map((mask) => (
            <MaskItem
              key={mask.id}
              layerId={layerId}
              family={family}
              mask={mask}
              index={masks.findIndex((m) => m.id === mask.id)}
            />
          ))}
        </MaskGroupPanel>
      )}
    </>
  );
};
