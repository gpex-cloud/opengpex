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
import { Trash2 } from "lucide-react";
import ActionButton from "@opengpex/editor/widgets/ActionButton";
import { useAnyMaskTintActive } from "@opengpex/editor/core/state/volatile";
import { useEditorState, useEditorServices } from "@opengpex/editor/core/context";
import { isEditingAnyAdjustMask } from "@opengpex/editor/plugins/base/drawers/AdjustmentDrawer/utils";
import { useMaskEdit } from "../../../hooks";
import type {
  VectorMask,
  BitmapMask,
  AdjustmentMask,
} from "@opengpex/editor/core/types";
import { VectorMaskItem } from "../item/VectorMaskItem";
import { BitmapMaskItem } from "../item/BitmapMaskItem";
import { AdjustMaskItem } from "../item/AdjustMaskItem";
import { GroupPopover } from "./GroupPopover";
import { actionClusterVisibilityClass } from "../MaskTintButton";
import {
  MASK_FAMILY_PLURAL,
  bitmapMasksDisplayOrder,
  maskGroupTintIndicatorClass,
  type AnyLayerMask,
  type MaskFamily,
} from "./maskGroupPlan";

interface MaskGroupProps {
  layerId: string;
  family: MaskFamily;
  masks: AnyLayerMask[];
}

/**
 * Collapsed single row for one mask family with >= 2 members. Opens the
 * floating member popover after a short hover delay; a tap toggles it for
 * touch input. While any member is in an editing session the row shows an
 * emerald editing state and the popover stays pinned open.
 */
export const MaskGroup = ({ layerId, family, masks }: MaskGroupProps) => {
  const { maskEditing } = useMaskEdit();
  const { state } = useEditorState();
  const { actions } = useEditorServices();
  const rowRef = useRef<HTMLDivElement>(null);
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rowHovered = useRef(false);
  const panelHovered = useRef(false);
  const [open, setOpen] = useState(false);
  const [anchorRect, setAnchorRect] = useState<DOMRect | null>(null);

  const memberIds = useMemo(() => masks.map((m) => m.id), [masks]);
  const editingActive =
    (family === "bitmap" &&
      !!maskEditing &&
      maskEditing.layerId === layerId &&
      memberIds.includes(maskEditing.maskId)) ||
    (family === "adjust" && isEditingAnyAdjustMask(state, layerId, memberIds));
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
        className={`group/mask relative flex items-center gap-2 px-2 py-1 rounded-md overflow-hidden transition-colors duration-100 h-[28px] select-none cursor-default ${
          editingActive
            ? "bg-emerald-500/[0.12] ring-1 ring-inset ring-emerald-500/45"
            : "bg-transparent hover:bg-black/[0.08] dark:hover:bg-[var(--bg-stage)]/60 ring-1 ring-inset ring-transparent"
        }`}
      >
        {editingActive && (
          <div className="absolute left-0 top-1 bottom-1 w-[2px] rounded-r-full bg-emerald-400 pointer-events-none" />
        )}
        {/* Stacked-cards badge: main family badge on top with two ghost cards
            cascading toward the bottom-right at 45 degrees. */}
        <div className="relative w-[18px] h-[18px] shrink-0">
          <div className="absolute left-[5px] top-[5px] w-[16px] h-[16px] rounded-sm border border-white/15 bg-black" />
          <div className="absolute left-[3px] top-[3px] w-[16px] h-[16px] rounded-sm bg-white" />
          <div className="absolute left-[0px] top-[0px] w-full h-full rounded-sm flex items-center justify-center border border-white/20 bg-black text-white text-[10px] font-black tracking-tighter">
            {family === "adjust" ? "A" : family === "bitmap" ? "B" : "V"}
          </div>
        </div>
        <span className="text-[10px] font-bold text-[var(--text-main)] shrink-0 leading-none tracking-tight">
          {MASK_FAMILY_PLURAL[family]}
        </span>
        <span className="flex-1 min-w-0" />
        {tintIndicatorClass && (
          <span
            data-testid={`mask-group-tint-indicator-${family}`}
            className={`w-1.5 h-1.5 rounded-full shrink-0 leading-none ${tintIndicatorClass}`}
            title="A mask's coverage tint is on"
          />
        )}
        {family === "adjust" && (
          <div
            data-testid={`mask-group-delete-${family}`}
            className={`flex items-center gap-0 transition-opacity ${actionClusterVisibilityClass(anyTintActive, "mask")}`}
          >
            <ActionButton
              icon={<Trash2 size={11} />}
              onClick={(e) => {
                e.stopPropagation();
                if (editingActive) {
                  actions.setActiveEdit(null);
                }
                actions.adv.layer.adjustMask.removeAll.execute({ layerId });
              }}
              variant="glass"
              size="sm"
              className="w-5 h-5 hover:text-rose-500"
            />
          </div>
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
        <GroupPopover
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
          {[...(family === "bitmap" ? bitmapMasksDisplayOrder(masks) : masks)]
            .reverse()
            .map((mask) => {
              if (family === "vector") {
                return <VectorMaskItem key={mask.id} layerId={layerId} mask={mask as VectorMask} />;
              }
              if (family === "bitmap") {
                return <BitmapMaskItem key={mask.id} layerId={layerId} mask={mask as BitmapMask} />;
              }
              return <AdjustMaskItem key={mask.id} layerId={layerId} mask={mask as AdjustmentMask} />;
            })}
        </GroupPopover>
      )}
    </>
  );
};
