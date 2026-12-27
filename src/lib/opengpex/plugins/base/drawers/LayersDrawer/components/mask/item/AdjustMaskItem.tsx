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
import { Expand, Pencil, SquareDashed } from "lucide-react";
import type { AdjustmentMask } from "@opengpex/editor/core/types";
import { useEditorState, useEditorServices } from "@opengpex/editor/core/context";
import ActionButton from "@opengpex/editor/widgets/ActionButton";
import { AdjustmentDrawerAPI } from "@opengpex/editor/plugins/base/drawers/AdjustmentDrawer/protocols";
import {
  isEditingAdjustMask,
  summarizeAdjustMask,
} from "@opengpex/editor/plugins/base/drawers/AdjustmentDrawer/utils";
import {
  LinearGradientIcon,
  RadialGradientIcon,
} from "@opengpex/editor/plugins/base/overlays/GradientOverlay/gradient/icons";
import { MaskItemShell } from "./MaskItemShell";

export interface AdjustMaskItemProps {
  layerId: string;
  mask: AdjustmentMask;
}

/**
 * Adjustment mask item: scope icons (whole-layer dot / selection dashed box /
 * gradient icon), concise summary label, and secondary-editing pencil wired
 * to AdjustmentDrawer's edit target. Free of bitmap edit/tint subscriptions.
 */
export const AdjustMaskItem = React.memo(({ layerId, mask }: AdjustMaskItemProps) => {
  const { activeFrame, state } = useEditorState();
  const { actions } = useEditorServices();

  const enabled = mask.enabled;
  const dim = !enabled ? "opacity-30" : "opacity-100";
  const adjustShape = mask.shape;
  const adjustGradient = mask.gradient;

  const editingThisMask = isEditingAdjustMask(state, layerId, mask.id);

  const fullSummary = summarizeAdjustMask(mask);
  const label = adjustGradient
    ? summarizeAdjustMask(mask, { includeScope: false })
    : fullSummary;
  const reserved = "reserved" in mask && !!mask.reserved;

  return (
    <MaskItemShell
      badgeLetter="A"
      badgeBorderClass="border-violet-500/20"
      badgeExtraClass={!enabled ? "grayscale" : ""}
      enabled={enabled}
      pinActions={editingThisMask}
      indicator={
        <>
          {!adjustShape && (
            <span
              className={`shrink-0 flex items-center text-[var(--text-muted)] ${dim}`}
              title="Whole layer"
            >
              <Expand size={12} />
            </span>
          )}
          {adjustShape && (
            <span
              className={`shrink-0 flex items-center text-[var(--text-muted)] ${dim}`}
              title="Confined to a frozen selection"
            >
              <SquareDashed size={12} />
            </span>
          )}
          {adjustGradient && (
            <span
              className={`shrink-0 flex items-center text-[var(--text-muted)] ${dim}`}
              title={adjustGradient.kind === "linear" ? "Linear gradient" : "Radial gradient"}
            >
              {adjustGradient.kind === "linear"
                ? <LinearGradientIcon size={12} />
                : <RadialGradientIcon size={12} />}
            </span>
          )}
        </>
      }
      label={label}
      labelTitle={fullSummary}
      leadingActions={
        <ActionButton
          icon={<Pencil size={11} />}
          tooltip={editingThisMask ? "Close editing (back to latest step)" : "Edit this adjustment in its panel"}
          onClick={(e) => {
            e.stopPropagation();
            if (editingThisMask) {
              actions.setActiveEdit(null);
              return;
            }
            actions.executeCommand(
              AdjustmentDrawerAPI.commands.openAdjustMaskPanel.uid,
              { layerId, maskId: mask.id },
            );
          }}
          variant="glass"
          size="sm"
          className="w-5 h-5"
          iconClassName={
            editingThisMask
              ? "text-pink-500 dark:text-pink-400"
              : "text-zinc-500 dark:text-zinc-400 group-hover:text-pink-500 dark:group-hover:text-pink-400"
          }
        />
      }
      showStandardActions={!reserved}
      onToggle={() =>
        actions.adv.layer.adjustMask.toggle.execute({
          frameId: activeFrame?.id,
          layerId,
          maskId: mask.id,
        })
      }
      onRemove={() => {
        if (editingThisMask) {
          actions.setActiveEdit(null);
        }
        actions.adv.layer.adjustMask.remove.execute({
          frameId: activeFrame?.id,
          layerId,
          maskId: mask.id,
        });
      }}
    />
  );
});

AdjustMaskItem.displayName = "AdjustMaskItem";
