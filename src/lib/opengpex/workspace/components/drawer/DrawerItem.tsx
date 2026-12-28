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
import { BuiltPlugin } from "@opengpex/editor/core/types";
import { useDragControls } from "framer-motion";
import { Sparkles } from "lucide-react";
import Tooltip from "@opengpex/editor/widgets/Tooltip";
import { WorkspaceStyleItem } from "../../Workspace.styles";

/**
 * DrawerItem — collapsed pill for a standalone drawer entry inside DrawerBar.
 * Entry scaffolding (Reorder.Item, height animation, dragControls) and the
 * expanded panel (DrawerPanel) are composed directly by DrawerBar.
 */
export function DrawerItem({
  plugin,
  busy,
  side,
  styles,
  dragControls,
  onClick,
}: {
  plugin: BuiltPlugin;
  busy: boolean;
  side: "left" | "right";
  styles: Record<string, WorkspaceStyleItem>;
  dragControls: ReturnType<typeof useDragControls>;
  onClick: (e: React.MouseEvent) => void;
}) {
  const label = plugin.manifest?.displayName || plugin.uid;
  return (
    <div
      className="flex justify-center w-[40px] pointer-events-auto cursor-pointer"
      onPointerDown={(e) => dragControls.start(e)}
    >
      <Tooltip
        content={label}
        position={side === "left" ? "right" : "left"}
        align="center"
      >
        <DrawerPill
          icon={plugin.icon || <Sparkles size={18} />}
          busy={busy}
          onClick={onClick}
          label={label}
          styles={styles}
        />
      </Tooltip>
    </div>
  );
}

/**
 * The 34px icon capsule of the standalone drawer pill (the group hover row
 * paints its own capsules inline). Non-exported: this file is its only
 * consumer.
 */
function DrawerPill({
  icon,
  busy,
  onClick,
  styles,
}: {
  icon: React.ReactNode;
  busy?: boolean;
  onClick: (e: React.MouseEvent) => void;
  label: string;
  styles: Record<string, WorkspaceStyleItem>;
}) {
  return (
    <div
      className={`${styles.drawerBarItem.className} hover:bg-indigo-500 hover:text-white hover:border-indigo-500/50 hover:shadow-[0_0_12px_rgba(99,102,241,0.4)] group relative`}
      onClick={onClick}
    >
      <div className="transition-all duration-300 group-hover:scale-110">
        {icon}
      </div>
      {/* Default busy indicator: red pulsing dot (top-right corner) */}
      {busy && (
        <span className="absolute top-0 right-0 w-2.5 h-2.5 rounded-full bg-red-500 animate-pulse-lite shadow-[0_0_6px_rgba(239,68,68,0.6)]" />
      )}
    </div>
  );
}
