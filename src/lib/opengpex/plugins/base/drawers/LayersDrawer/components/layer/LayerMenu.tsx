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

/* eslint-disable react/display-name */

"use client";

import React from "react";
import {
  SquareStack,
  VenetianMask,
  Trash2,
  MoreVertical,
  Copy,
  Undo2,
  Layers,
  FolderInput,
  FolderOutput,
  PenTool,
  Maximize2,
  Image as ImageIcon,
  Sparkles,
  Droplets,
  ArrowDown,
} from "lucide-react";
import { useEditorServices } from "@opengpex/editor/core/context";
import { PenOverlayAPI } from "@opengpex/editor/plugins/base/overlays/PenOverlay/protocols";
import ActionDropdown, {
  ActionOption,
} from "@opengpex/editor/widgets/ActionDropdown";
import { ClipMaskIcon } from "@opengpex/editor/icons";
import type { ClipDisplayRole } from "@opengpex/editor/core/layer/cmask";
import { useLayerCommands } from "../../hooks";

interface LayerMenuProps {
  layerId: string;
  activeFrameId: string;
  hasSubLayers: boolean;
  childLayersLength: number;
  hasMasks: boolean;
  masksLength: number;
  canDelete: boolean;
  /** Whether this layer holds a releasable pen path (vector + penData + host role) */
  canReleasePath?: boolean;
  /** Clip display role of this row ('none'/undefined = not part of any clip run) */
  clipRole?: ClipDisplayRole;
  /** A legal unclipped base exists below and this row is not clipped itself */
  canCreateClipMask?: boolean;
  /** Id of the base this row is clipped to (member role only; group ops land in Batch 2) */
  clipBaseId?: string;
  /** Number of layers clipped to this row (base role only), for the menu description */
  clipMemberCount?: number;
  isSubLayersExpanded: boolean;
  setIsSubLayersExpanded: (v: boolean) => void;
  isMasksExpanded: boolean;
  setIsMasksExpanded: (v: boolean) => void;
  /** Whether this layer carries effect instances (gates the toggle) */
  hasEffects?: boolean;
  /** Effect instance count, for the menu description */
  effectsLength?: number;
  isEffectsExpanded?: boolean;
  setIsEffectsExpanded?: (v: boolean) => void;
  /** Whether this layer carries filter instances (gates the toggle) */
  hasFilters?: boolean;
  /** Filter instance count (whole chain, disabled included), for the menu description */
  filtersLength?: number;
  isFiltersExpanded?: boolean;
  setIsFiltersExpanded?: (v: boolean) => void;
  /** Whether this layer can be merged back to its source (is a cut fragment with sourceLayerId + assocMaskId) */
  canMergeBack?: boolean;
  /** Whether this layer has fragments that can be merged back (hole masks whose fragment still exists) */
  canMergeBackAll?: boolean;
  /** Whether this layer can be rasterized into a pixel image (non-image layers and logical fragments) */
  canRasterize?: boolean;
  /** Live fragment count behind `canMergeBackAll` (menu description) */
  mergeFragmentsCount?: number;
  /** Available group layers this layer can be moved into (empty if none or already in a group) */
  availableGroups?: Array<{ id: string; name: string }>;
  /** If this layer is in a group, its current groupId */
  currentGroupId?: string;
  /** Name of the group this layer currently belongs to */
  currentGroupName?: string;
}

export const LayerMenu = React.memo(
  ({
    layerId,
    activeFrameId,
    hasSubLayers,
    childLayersLength,
    hasMasks,
    masksLength,
    canDelete,
    canReleasePath,
    clipRole,
    canCreateClipMask,
    clipBaseId,
    isSubLayersExpanded,
    setIsSubLayersExpanded,
    isMasksExpanded,
    setIsMasksExpanded,
    hasEffects,
    effectsLength,
    isEffectsExpanded,
    setIsEffectsExpanded,
    hasFilters,
    filtersLength,
    isFiltersExpanded,
    setIsFiltersExpanded,
    canMergeBack,
    canMergeBackAll,
    canRasterize,
    mergeFragmentsCount,
    availableGroups,
    currentGroupId,
    currentGroupName,
  }: LayerMenuProps) => {
    const { actions } = useEditorServices();
    const {
      removeCmd,
      duplicateLayerCmd,
      moveToGroupCmd,
      moveOutOfGroupCmd,
      syncOverlayCmd,
      clipMaskToggleCmd: clipMaskCmd,
      clipMaskReleaseGroupCmd,
      mergeBack,
      mergeRasterize,
    } = useLayerCommands();

    const options: ActionOption[] = [];
    const handlers = new Map<string, () => void>();
    const addOption = (option: ActionOption, onSelect?: () => void) => {
      options.push(option);
      if (onSelect && option.value) handlers.set(option.value, onSelect);
    };

    // Refocus — re-project the layer's clip state onto the overlay (always available)
    addOption(
      { label: "Refocus", value: "refocus", icon: <Maximize2 size={12} /> },
      () => syncOverlayCmd?.execute({ frameId: activeFrameId, layerId }),
    );

    // Duplicate — always available
    addOption(
      { label: "Duplicate", value: "duplicate", icon: <Copy size={12} /> },
      () => duplicateLayerCmd?.execute({ layerId }),
    );

    // Table-driven collapsible sections (Sub-layers / Masks / Effects / Filters).
    // Filter count covers the whole chain, including disabled instances.
    const toggleSections = [
      {
        key: "sublayers",
        label: "Sub-layers",
        icon: <SquareStack size={12} />,
        has: hasSubLayers,
        count: childLayersLength,
        expanded: isSubLayersExpanded,
        setExpanded: setIsSubLayersExpanded,
      },
      {
        key: "masks",
        label: "Masks",
        icon: <VenetianMask size={12} />,
        has: hasMasks,
        count: masksLength,
        expanded: isMasksExpanded,
        setExpanded: setIsMasksExpanded,
      },
      {
        key: "effects",
        label: "Effects",
        icon: <Sparkles size={12} />,
        has: hasEffects,
        count: effectsLength ?? 0,
        expanded: isEffectsExpanded,
        setExpanded: setIsEffectsExpanded,
      },
      {
        key: "filters",
        label: "Filters",
        icon: <Droplets size={12} />,
        has: hasFilters,
        count: filtersLength ?? 0,
        expanded: isFiltersExpanded,
        setExpanded: setIsFiltersExpanded,
      },
    ];
    for (const s of toggleSections) {
      if (!s.has) continue;
      const expanded = Boolean(s.expanded);
      addOption(
        {
          label: `${expanded ? "Hide" : "Show"} ${s.label}`,
          value: `${expanded ? "close" : "open"}-${s.key}`,
          icon: s.icon,
          description: `(${s.count})`,
        },
        () => s.setExpanded?.(!expanded),
      );
    }

    // ── Cut-link merge & rasterize options ──
    const runMergeBack = () => mergeBack.execute({ layerId });
    if (canMergeBack) {
      addOption(
        { label: "Merge Back", value: "merge-back", icon: <Undo2 size={12} /> },
        runMergeBack,
      );
    }
    if (canMergeBackAll) {
      addOption(
        {
          label: "Merge Fragments",
          value: "merge-all-fragments",
          icon: <Layers size={12} />,
          description: `(${mergeFragmentsCount ?? 0})`,
        },
        runMergeBack,
      );
    }
    if (canRasterize) {
      addOption(
        { label: "Rasterize", value: "rasterize", icon: <ImageIcon size={12} /> },
        () => mergeRasterize.execute({ layerId }),
      );
    }

    // ── Clipping mask (one first-level entry, role-dependent submenu) ──
    const clipMaskChildren: ActionOption[] = [];
    const shortcutLabel = clipMaskCmd?.shortcutLabel || "\u2318\u2325G";
    const toggleClip = () => clipMaskCmd?.execute({ layerIds: [layerId] });
    if (clipRole === "member") {
      clipMaskChildren.push({
        label: "Release",
        value: "toggle-clip-mask",
        icon: <ClipMaskIcon size={12} />,
        description: shortcutLabel,
      });
      handlers.set("toggle-clip-mask", toggleClip);
      if (clipBaseId) {
        clipMaskChildren.push({
          label: "Focus Mask",
          value: "select-clip-base",
          icon: <ArrowDown size={12} />,
        });
        handlers.set("select-clip-base", () => actions.setActiveLayer(activeFrameId, clipBaseId));
      }
    } else {
      if (canCreateClipMask) {
        clipMaskChildren.push({
          label: "Create",
          value: "toggle-clip-mask",
          icon: <ClipMaskIcon size={12} />,
          description: shortcutLabel,
        });
        handlers.set("toggle-clip-mask", toggleClip);
      }
      if (clipRole === "base") {
        clipMaskChildren.push({
          label: "Release All",
          value: "release-clip-group",
          icon: <ClipMaskIcon size={12} />,
        });
        handlers.set("release-clip-group", () =>
          clipMaskReleaseGroupCmd?.execute({ layerId }),
        );
      }
    }
    if (clipMaskChildren.length > 0) {
      options.push({
        label: "Clipping Mask",
        value: "clip-mask",
        icon: <ClipMaskIcon size={12} />,
        children: clipMaskChildren,
      });
    }

    // ── Group move options ──
    if (currentGroupId) {
      addOption(
        {
          label: `Move Out '${currentGroupName || "Group"}'`,
          value: "move-out-of-group",
          icon: <FolderOutput size={12} />,
        },
        () => moveOutOfGroupCmd?.execute({ layerIds: [layerId] }),
      );
    }

    const targetGroups = (availableGroups ?? []).filter((g) => g.id !== currentGroupId);
    if (targetGroups.length > 0) {
      options.push({
        label: "Move In",
        icon: <FolderInput size={12} />,
        children: targetGroups.map((g) => {
          const value = `move-to-group:${g.id}`;
          handlers.set(value, () => moveToGroupCmd?.execute({ layerIds: [layerId], groupId: g.id }));
          return { label: g.name, value, icon: <FolderInput size={12} /> };
        }),
      });
    }

    if (canReleasePath) {
      addOption(
        {
          label: "Release Layer",
          value: "release-path",
          icon: <PenTool size={12} />,
          variant: "warning",
        },
        () =>
          actions.executeCommand(PenOverlayAPI.commands.releaseToDraft.uid, {
            frameId: activeFrameId,
            layerId,
          }),
      );
    }

    if (canDelete) {
      addOption(
        {
          label: "Delete",
          value: "delete",
          icon: <Trash2 size={12} />,
          variant: "danger",
          // Double-click confirmation: first click arms a rose progress bar,
          // second click within the window deletes (DelayedConfirm).
          confirm: 1600,
        },
        () => removeCmd?.execute({ frameId: activeFrameId, layerId }),
      );
    }

    const handleSelect = (val: string) => {
      handlers.get(val)?.();
    };

    if (options.length === 0) return null;

    return (
      <div className="relative">
        <ActionDropdown
          trigger={(isOpen) => (
            <button
              className={`w-5 h-6 flex items-center justify-center rounded-md transition-colors outline-none cursor-pointer focus:outline-none border border-transparent
 ${isOpen ? "bg-[var(--bg-stage)] border-[var(--border-subtle)]" : "hover:bg-[var(--bg-stage)] hover:border-[var(--border-subtle)]"}
`}
            >
              <MoreVertical
                size={12}
                className={`transition-colors ${isOpen ? "text-[var(--text-main)]" : "text-[var(--text-muted)] hover:text-[var(--text-main)]"}`}
              />
            </button>
          )}
          align="right"
          options={options}
          onSelect={handleSelect}
        />
      </div>
    );
  },
);
