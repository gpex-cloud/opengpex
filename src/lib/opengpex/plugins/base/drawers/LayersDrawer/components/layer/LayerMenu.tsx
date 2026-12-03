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
} from "lucide-react";
import { useEditorServices, usePluginCommands } from "@opengpex/editor/core/context";
import { PenOverlayAPI } from "@opengpex/editor/plugins/base/overlays/PenOverlay/protocols";
import ActionDropdown, {
  ActionOption,
} from "@opengpex/editor/widgets/ActionDropdown";
import type { LayersDrawerCommandsMap } from "../../commands.d";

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
    const { removeCmd, duplicateLayerCmd, moveToGroupCmd, moveOutOfGroupCmd, syncOverlayCmd } = usePluginCommands<LayersDrawerCommandsMap>();

    const options: ActionOption[] = [];

    // Refocus — re-project the layer's clip state onto the overlay (always available)
    options.push({
      label: "Refocus",
      value: "refocus",
      icon: <Maximize2 size={12} />,
    });

    // Duplicate — always available
    options.push({
      label: "Duplicate",
      value: "duplicate",
      icon: <Copy size={12} />,
    });

    if (hasSubLayers) {
      options.push({
        label: isSubLayersExpanded ? "Hide Sub-layers" : "Show Sub-layers",
        value: isSubLayersExpanded ? "close-sublayers" : "open-sublayers",
        icon: <SquareStack size={12} />,
        description: `(${childLayersLength})`,
      });
    }

    if (hasMasks) {
      options.push({
        label: isMasksExpanded ? "Hide Masks" : "Show Masks",
        value: isMasksExpanded ? "close-masks" : "open-masks",
        icon: <VenetianMask size={12} />,
        description: `(${masksLength})`,
      });
    }

    if (hasEffects) {
      options.push({
        label: isEffectsExpanded ? "Hide Effects" : "Show Effects",
        value: isEffectsExpanded ? "close-effects" : "open-effects",
        icon: <Sparkles size={12} />,
        description: `(${effectsLength ?? 0})`,
      });
    }

    // Filter family (Layer.filters): the count covers the WHOLE chain —
    // disabled instances stay listed in the filter list (eye-off rows remain
    // re-enableable), so they count here too.
    if (hasFilters) {
      options.push({
        label: isFiltersExpanded ? "Hide Filters" : "Show Filters",
        value: isFiltersExpanded ? "close-filters" : "open-filters",
        icon: <Droplets size={12} />,
        description: `(${filtersLength ?? 0})`,
      });
    }

    // ── Cut-link merge options ──
    // Merge Back — available for cut fragment layers
    if (canMergeBack) {
      options.push({
        label: "Merge Back",
        value: "merge-back",
        icon: <Undo2 size={12} />,
      });
    }

    // Merge Fragments — available for source layers with hole masks
    if (canMergeBackAll) {
      options.push({
        label: "Merge Fragments",
        value: "merge-all-fragments",
        icon: <Layers size={12} />,
        description: `(${mergeFragmentsCount ?? 0})`,
      });
    }

    // Rasterize — bake this layer into a pixel image. Offered on non-image
    // layers (text / marker / solid fill / effect-carrying paint) and on
    // logical fragments, where the bake also terminates their cut links.
    if (canRasterize) {
      options.push({
        label: "Rasterize",
        value: "rasterize",
        icon: <ImageIcon size={12} />,
      });
    }

    // ── Group move options ──
    // Move out of group — available when layer is in a group
    if (currentGroupId) {
      options.push({
        label: `Move Out '${currentGroupName || "Group"}'`,
        value: "move-out-of-group",
        icon: <FolderOutput size={12} />,
      });
    }

    // Move to group — sub-menu with available groups, EXCLUDING the layer's
    // current group (moving into the group it already belongs to is a no-op).
    const targetGroups = (availableGroups ?? []).filter(g => g.id !== currentGroupId);
    if (targetGroups.length > 0) {
      options.push({
        label: "Move In",
        icon: <FolderInput size={12} />,
        children: targetGroups.map(g => ({
          label: g.name,
          value: `move-to-group:${g.id}`,
          icon: <FolderInput size={12} />,
        })),
      });
    }

    // Release the pen path back into the pen tool's draft session and remove
    // the layer (one undo step).
    if (canReleasePath) {
      options.push({
        label: "Release Layer",
        value: "release-path",
        icon: <PenTool size={12} />,
        variant: "warning",
      });
    }

    if (canDelete) {
      options.push({
        label: "Delete",
        value: "delete",
        icon: <Trash2 size={12} />,
        variant: "danger",
        // Double-click confirmation: first click arms a rose progress bar,
        // second click within the window deletes (DelayedConfirm).
        confirm: 1600,
      });
    }

    const handleSelect = (val: string) => {
      if (val === "refocus") {
        syncOverlayCmd?.execute({ frameId: activeFrameId, layerId });
      } else if (val === "duplicate") {
        duplicateLayerCmd?.execute({ layerId });
      } else if (val === "open-sublayers") {
        setIsSubLayersExpanded(true);
      } else if (val === "close-sublayers") {
        setIsSubLayersExpanded(false);
      } else if (val === "open-masks") {
        setIsMasksExpanded(true);
      } else if (val === "close-masks") {
        setIsMasksExpanded(false);
      } else if (val === "open-effects") {
        setIsEffectsExpanded?.(true);
      } else if (val === "close-effects") {
        setIsEffectsExpanded?.(false);
      } else if (val === "open-filters") {
        setIsFiltersExpanded?.(true);
      } else if (val === "close-filters") {
        setIsFiltersExpanded?.(false);
      } else if (val === "merge-back" || val === "merge-all-fragments") {
        // Both actions dispatch the same unified mergeBack command —
        // the command auto-detects fragment vs source role based on layer metadata.
        actions.adv.layer.merge.back.execute({ layerId });
      } else if (val === "rasterize") {
        actions.adv.layer.merge.rasterize.execute({ layerId });
      } else if (val === "release-path") {
        actions.executeCommand(PenOverlayAPI.commands.releaseToDraft.uid, { frameId: activeFrameId, layerId });
      } else if (val === "delete") {
        removeCmd?.execute({ frameId: activeFrameId, layerId });
      } else if (val === "move-out-of-group") {
        moveOutOfGroupCmd?.execute({ layerIds: [layerId] });
      } else if (val.startsWith("move-to-group:")) {
        const groupId = val.replace("move-to-group:", "");
        moveToGroupCmd?.execute({ layerIds: [layerId], groupId });
      }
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
