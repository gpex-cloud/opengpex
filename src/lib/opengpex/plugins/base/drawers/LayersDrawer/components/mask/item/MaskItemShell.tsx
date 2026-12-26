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
import { Eye, EyeOff, Trash2 } from "lucide-react";
import ActionButton from "@opengpex/editor/widgets/ActionButton";
import { actionClusterVisibilityClass } from "../MaskTintButton";

export interface MaskItemShellProps {
  /** Single-character family badge ("V" | "B" | "A"). */
  badgeLetter: string;
  /** Tailwind border class for the 18x18 family badge. */
  badgeBorderClass: string;
  /** Extra badge classes (e.g. grayscale when disabled adjust mask). */
  badgeExtraClass?: string;
  /** Whether the mask record is enabled. */
  enabled: boolean;
  /** Whether the row renders in the active emerald editing highlight. */
  editing?: boolean;
  /** Keep trailing actions pinned visible (e.g. active edit or tint). */
  pinActions?: boolean;
  /** Show the trailing "Editing" text tag beside the label. */
  showEditingTag?: boolean;
  /** Leading status dot or scope icon(s) rendered before the label. */
  indicator?: React.ReactNode;
  /** Inline row label text. */
  label: string;
  /** Full hover title tooltip for the label. */
  labelTitle?: string;
  /** Family-specific action buttons rendered before eye/trash. */
  leadingActions?: React.ReactNode;
  /** Render the standard eye + trash actions (false for reserved records). */
  showStandardActions?: boolean;
  onToggle?: () => void;
  onRemove?: () => void;
}

/**
 * Shared 28px row presentation for all mask families (vector / bitmap /
 * adjust). Keeps row geometry, emerald editing highlight, badge layout, and
 * trailing action-cluster reveal semantics identical across domain rows.
 */
export const MaskItemShell = ({
  badgeLetter,
  badgeBorderClass,
  badgeExtraClass = "",
  enabled,
  editing = false,
  pinActions = false,
  showEditingTag = false,
  indicator,
  label,
  labelTitle,
  leadingActions,
  showStandardActions = true,
  onToggle,
  onRemove,
}: MaskItemShellProps) => {
  const dim = !enabled ? "opacity-30" : "opacity-100";

  return (
    <div
      className={`relative flex items-center gap-2 px-2 py-1 rounded-md overflow-hidden transition-colors duration-100 h-[28px] group/mask select-none cursor-default ${
        editing
          ? "bg-emerald-500/[0.12] ring-1 ring-inset ring-emerald-500/45"
          : "bg-transparent hover:bg-black/[0.08] dark:hover:bg-[var(--bg-stage)]/60 ring-1 ring-inset ring-transparent"
      }`}
    >
      {editing && (
        <div className="absolute left-0 top-1 bottom-1 w-[2px] rounded-r-full bg-emerald-400 pointer-events-none" />
      )}
      <div
        className={`w-[18px] h-[18px] rounded-sm flex items-center justify-center shrink-0 border ${badgeBorderClass} bg-black text-white text-[10px] font-black tracking-tighter transition-all ${dim} ${badgeExtraClass}`}
      >
        {badgeLetter}
      </div>

      <div className="flex-1 min-w-0 flex items-center gap-1.5">
        {indicator}
        <span
          className="text-[10px] font-bold text-[var(--text-main)] truncate select-none leading-none tracking-tight"
          title={labelTitle}
        >
          {label}
        </span>
        {showEditingTag && (
          <span className="text-[9px] font-semibold text-emerald-500 shrink-0 leading-none">
            Editing
          </span>
        )}
      </div>

      <div
        className={`flex items-center gap-0 transition-opacity ${
          pinActions ? "opacity-100" : actionClusterVisibilityClass(false, "mask")
        }`}
      >
        {leadingActions}
        {showStandardActions && (
          <>
            <ActionButton
              icon={
                enabled ? (
                  <Eye size={11} />
                ) : (
                  <EyeOff size={11} className="text-rose-500" />
                )
              }
              onClick={(e) => {
                e.stopPropagation();
                onToggle?.();
              }}
              variant="glass"
              size="sm"
              className="w-5 h-5"
            />
            <ActionButton
              icon={<Trash2 size={11} />}
              onClick={(e) => {
                e.stopPropagation();
                onRemove?.();
              }}
              variant="glass"
              size="sm"
              className="w-5 h-5 hover:text-rose-500"
            />
          </>
        )}
      </div>
    </div>
  );
};
