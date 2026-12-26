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
import { Maximize2 } from "lucide-react";
import type { VectorMask } from "@opengpex/editor/core/types";
import { useEditorState } from "@opengpex/editor/core/context";
import ActionButton from "@opengpex/editor/widgets/ActionButton";
import { useLayerCommands } from "../../../hooks";
import { MaskItemShell } from "./MaskItemShell";

export interface VectorMaskItemProps {
  layerId: string;
  mask: VectorMask;
}

/**
 * Vector mask item: polarity dot, cutout/mask label, sync-bounds button, and
 * standard eye/trash controls. Deliberately free of bitmap-editing, tint, and
 * adjustment-drawer subscriptions.
 */
export const VectorMaskItem = React.memo(({ layerId, mask }: VectorMaskItemProps) => {
  const { activeFrame } = useEditorState();
  const { maskToggle, maskRemove, syncMaskCmd } = useLayerCommands();

  const inverted = !!mask.inverted;
  const enabled = mask.enabled;
  const dim = !enabled ? "opacity-30" : "opacity-100";
  const label = mask.tag?.toLowerCase() === "drilled" ? "Mask Cutouts" : "Mask";
  const reserved = "reserved" in mask && !!mask.reserved;

  return (
    <MaskItemShell
      badgeLetter="V"
      badgeBorderClass="border-emerald-500/20"
      enabled={enabled}
      indicator={
        <div
          className={`w-1.5 h-1.5 rounded-full shrink-0 ${inverted ? "bg-blue-500" : "bg-rose-500"} ${dim}`}
        />
      }
      label={label}
      leadingActions={
        <ActionButton
          icon={<Maximize2 size={11} />}
          onClick={(e) => {
            e.stopPropagation();
            syncMaskCmd?.execute({
              frameId: activeFrame?.id,
              layerId,
              maskId: mask.id,
            });
          }}
          variant="glass"
          size="sm"
          className="w-5 h-5"
        />
      }
      showStandardActions={!reserved}
      onToggle={() => maskToggle.execute({ layerId, maskId: mask.id })}
      onRemove={() => maskRemove.execute({ layerId, maskId: mask.id })}
    />
  );
});

VectorMaskItem.displayName = "VectorMaskItem";
