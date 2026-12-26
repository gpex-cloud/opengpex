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

import React from "react";
import { Pencil } from "lucide-react";
import type { BitmapMask } from "@opengpex/editor/core/types";
import { useEditorState, useEditorServices } from "@opengpex/editor/core/context";
import { useMaskTintActive } from "@opengpex/editor/core/state/volatile";
import ActionButton from "@opengpex/editor/widgets/ActionButton";
import { useMaskEdit } from "../../../hooks";
import { MaskTintButton, maskFamilyTintActiveColor } from "../MaskTintButton";
import { MaskItemShell } from "./MaskItemShell";

export interface BitmapMaskItemProps {
  layerId: string;
  mask: BitmapMask;
}

/**
 * Bitmap mask item: owns paint-to-erase session state and volatile coverage
 * tint subscription exclusively so vector/adjust items never pay for them.
 */
export const BitmapMaskItem = React.memo(({ layerId, mask }: BitmapMaskItemProps) => {
  const { activeFrame } = useEditorState();
  const { actions } = useEditorServices();
  const { maskEditing, toggleMaskEdit } = useMaskEdit();

  const inverted = !!mask.inverted;
  const enabled = mask.enabled;
  const dim = !enabled ? "opacity-30" : "opacity-100";
  const isEditing =
    !!maskEditing &&
    maskEditing.layerId === layerId &&
    maskEditing.maskId === mask.id;
  const tintActive = useMaskTintActive(layerId, mask.id);
  const label = mask.tag?.toLowerCase() === "drilled"
    ? "Mask Cutouts"
    : `${inverted ? "Restore" : "Eraser"} Mask`;
  const reserved = "reserved" in mask && !!mask.reserved;

  return (
    <MaskItemShell
      badgeLetter="B"
      badgeBorderClass="border-emerald-500/20"
      enabled={enabled}
      editing={isEditing}
      pinActions={isEditing || tintActive}
      showEditingTag={isEditing}
      indicator={
        <div
          className={`w-1.5 h-1.5 rounded-full shrink-0 ${inverted ? "bg-blue-500" : "bg-rose-500"} ${dim}`}
        />
      }
      label={label}
      leadingActions={
        <>
          {/* Edit-pencil is offered on ERASE-family records only: restore
              records are edited by holding Alt while painting. */}
          {!inverted && (
            <ActionButton
              icon={<Pencil size={11} />}
              onClick={(e) => {
                e.stopPropagation();
                toggleMaskEdit(layerId, mask.id);
              }}
              variant="glass"
              size="sm"
              className={`w-5 h-5 ${isEditing ? "text-blue-500" : ""}`}
            />
          )}
          {!reserved && (
            <MaskTintButton
              tintActive={tintActive}
              activeColor={maskFamilyTintActiveColor(inverted)}
              onToggle={() => actions.fast.togglePinnedMaskTint(layerId, mask.id)}
            />
          )}
        </>
      }
      showStandardActions={!reserved}
      onToggle={() =>
        actions.adv.layer.bitmapMask.toggle.execute({
          frameId: activeFrame?.id,
          layerId,
          maskId: mask.id,
        })
      }
      onRemove={() =>
        actions.adv.layer.bitmapMask.remove.execute({
          frameId: activeFrame?.id,
          layerId,
          maskId: mask.id,
        })
      }
    />
  );
});

BitmapMaskItem.displayName = "BitmapMaskItem";
