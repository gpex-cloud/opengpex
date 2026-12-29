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

import React, { useState } from "react";
import { Maximize2, Minimize2 } from "lucide-react";
import { PopupPanel, PopupPanelProps, PopupPanelSize } from "./PopupPanel";

export interface InspectorPanelProps
  extends Omit<PopupPanelProps, "children" | "size" | "resetDragKey"> {
  children: React.ReactNode | ((isExpanded: boolean) => React.ReactNode);
  /** Compact size preset when collapsed (default: "sm"). */
  compactSize?: PopupPanelSize;
  /** Expanded size preset when expanded (default: "lg"). */
  expandedSize?: PopupPanelSize;
  /** Allow toggling between compact and expanded sizes (default: true). */
  expandable?: boolean;
  /** Initial expanded state when expandable (default: false). */
  defaultExpanded?: boolean;
  /** Optional diagnostic status badge shown in the header. */
  status?: "STABLE" | "MEASURING" | "NONE" | string;
}

function getStatusClasses(status: string): string {
  switch (status) {
    case "STABLE":
      return "bg-emerald-500/10 text-emerald-500";
    case "MEASURING":
      return "bg-amber-500/10 text-amber-500";
    default:
      return "bg-[var(--bg-stage)] text-[var(--text-muted)]";
  }
}

/**
 * InspectorPanel: Specialized diagnostic/audit panel composed on top of PopupPanel.
 * Keeps compact/expanded switching and status badge semantics out of the generic PopupPanel shell.
 */
export function InspectorPanel({
  children,
  compactSize = "sm",
  expandedSize = "lg",
  expandable = true,
  defaultExpanded = false,
  status = "NONE",
  position = "BR",
  closeOnOutsideClick = false,
  headerRight,
  ...rest
}: InspectorPanelProps) {
  const [isExpanded, setIsExpanded] = useState(defaultExpanded);
  const effectiveExpanded = expandable && isExpanded;
  const hasActiveStatus = status !== "" && status !== "NONE";

  const inspectorHeaderRight =
    hasActiveStatus || expandable || headerRight ? (
      <div className="flex items-center gap-1.5">
        {hasActiveStatus && (
          <span
            className={`inline-flex items-center gap-1.5 text-[8.5px] font-black uppercase tracking-wider px-2 py-0.5 rounded-md font-mono ${getStatusClasses(status)}`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                status === "STABLE"
                  ? "bg-emerald-500"
                  : status === "MEASURING"
                    ? "bg-amber-500"
                    : "bg-[var(--text-muted)]"
              }`}
            />
            {status}
          </span>
        )}

        {expandable && (
          <button
            onClick={() => setIsExpanded((prev) => !prev)}
            className="p-1 rounded-md text-[var(--text-muted)] hover:text-[var(--text-main)] hover:bg-[var(--bg-stage)] transition-colors outline-none"
            title={effectiveExpanded ? "Collapse panel" : "Expand panel"}
          >
            {effectiveExpanded ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </button>
        )}

        {headerRight}
      </div>
    ) : undefined;

  return (
    <PopupPanel
      {...rest}
      position={position}
      closeOnOutsideClick={closeOnOutsideClick}
      size={effectiveExpanded ? expandedSize : compactSize}
      resetDragKey={effectiveExpanded}
      headerRight={inspectorHeaderRight}
    >
      {typeof children === "function" ? children(effectiveExpanded) : children}
    </PopupPanel>
  );
}
