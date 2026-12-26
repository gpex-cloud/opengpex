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

'use client';

import { useMemo, useState, useEffect, useRef, useCallback } from 'react';
import { useEditorState, useEditorServices, usePluginCommands } from '@opengpex/editor/core/context';
import { Layer, Frame } from '@opengpex/editor/core/types';
import type { LayersDrawerCommandsMap } from './commands.d';
import { calcFullLayerStack, computeMergeStatus, readBitmapMaskEdit, type MergeStatus } from './utils';
import { LAYERS_DRAWER_UID } from './protocols';
import { CraftContainerAPI } from '../CraftContainer/protocols';

/**
 * useLayerCommands: Command Discovery Hook.
 * Plugin commands are transparently passed with Cmd suffix, advanced commands are directly passed through actions.adv.layer.
 * Component layer explicitly calls .execute() and constructs payload.
 */
export const useLayerCommands = () => {
    const { activeFrame } = useEditorState();
    const { actions } = useEditorServices();
    
    const {
        reorderCmd,
        removeCmd,
        visibilityCmd,
        lockCmd,
        renameCmd,
        addBlankLayerCmd,
        duplicateLayerCmd,
        syncOverlayCmd,
        syncMaskCmd,
        createGroupCmd,
        moveToGroupCmd,
        moveOutOfGroupCmd,
    } = usePluginCommands<LayersDrawerCommandsMap>();

    return useMemo(() => ({
        // Plugin Commands (transparently passed Cmd references)
        reorderCmd,
        removeCmd,
        visibilityCmd,
        lockCmd,
        renameCmd,
        addBlankLayerCmd,
        duplicateLayerCmd,
        syncOverlayCmd,
        syncMaskCmd,
        createGroupCmd,
        moveToGroupCmd,
        moveOutOfGroupCmd,

        // Advanced Commands (transparently passed AdvCommandRef)
        mergeDown: actions.adv.layer.merge.down,
        mergeVisible: actions.adv.layer.merge.visible,
        mergeBack: actions.adv.layer.merge.back,
        mergeRasterize: actions.adv.layer.merge.rasterize,
        toggleAll: actions.adv.layer.toggle.all,
        toggleOthers: actions.adv.layer.toggle.others,
        maskToggle: actions.adv.layer.mask.toggle,
        maskInvert: actions.adv.layer.mask.invert,
        maskRemove: actions.adv.layer.mask.remove,
        maskClearAll: actions.adv.layer.mask.clearAll,
        clipMaskToggle: actions.adv.layer.clipMask?.toggle,
        clipMaskReleaseGroup: actions.adv.layer.clipMask?.releaseGroup,

        // Helpers (complex logic that needs local computation)
        reorder: (newHostLayers: Layer[], movedIds?: string[]) => {
            if (!activeFrame) return;
            const fullLayers = calcFullLayerStack(newHostLayers, activeFrame.layers);
            reorderCmd?.execute({ frameId: activeFrame.id, layers: fullLayers, movedIds });
        },

        // Bulk Actions — convenience wrapper for isolateSelection
        isolateSelection: () => {
            if (activeFrame?.activeLayerId) {
                actions.adv.layer.toggle.others.execute(activeFrame.activeLayerId);
            }
        },

        // Helpers
        getChildLayers: (hostId: string) => {
            if (!activeFrame) return [];
            return activeFrame.layers.order.map(id => activeFrame.layers.byId[id]).filter(l => l.hostId === hostId);
        }

    }), [
        actions,
        activeFrame,
        reorderCmd,
        removeCmd,
        visibilityCmd,
        lockCmd,
        renameCmd,
        addBlankLayerCmd,
        duplicateLayerCmd,
        syncOverlayCmd,
        syncMaskCmd,
        createGroupCmd,
        moveToGroupCmd,
        moveOutOfGroupCmd,
    ]);
};

// ─── useMaskEdit ───────────────────────────────────────────────────────────────

/**
 * useMaskEdit: Mask editing mode management hook.
 *
 * Provides enterMaskEdit / exitMaskEdit helpers and monitors exit conditions
 * (Escape / tool switch / mask deletion).
 *
 * Architecture:
 * - Rendering control: purely through mask.enabled model field (engine-agnostic)
 * - UI state: via MASK_FOCUS_KEY interaction signal (only for MaskItem highlight)
 * - Tool activation: via CraftDrawer's setCraftEraser command
 */
export function useMaskEdit() {
    const { state, activeFrame } = useEditorState();
    const { actions } = useEditorServices();

    // Read current mask editing target signal
    const maskEditing = readBitmapMaskEdit(state);

    // Keep a ref for maskEditing to avoid stale closures in toggle callback
    const maskEditingRef = useRef(maskEditing);
    useEffect(() => { maskEditingRef.current = maskEditing; });

    /**
     * Enter mask edit mode:
     * 1. Claim `interaction.activeEdit` for the target bitmap mask
     * 2. Activate eraser craft tool (directly, no intermediate deactivate)
     */
    const enterMaskEdit = useCallback((layerId: string, maskId: string) => {
        if (!activeFrame) return;

        // Only ERASE-family records are pencil-editable. A restore record has
        // no erase semantics to edit: painting into it reads as rescue (the
        // combine's max term), so plain strokes aimed at it would silently
        // land in an unrelated erase record while the Editing highlight sits
        // on the restore row. The drawer no longer offers the pencil there;
        // this guard keeps the signal honest if a stale caller ever tries.
        const layer = activeFrame.layers.byId[layerId];
        const mask = layer?.bitmapMasks?.find((m) => m.id === maskId);
        if (layer && mask && mask.inverted === true) return;

        actions.setActiveEdit({
          owner: LAYERS_DRAWER_UID,
          target: maskId,
          payload: { layerId },
        });
        actions.setStateSignal(CraftContainerAPI.signals.activeCraft, 'eraser');
    }, [activeFrame, actions]);

    /**
     * Exit mask edit mode:
     * 1. Release `interaction.activeEdit` if still owned by LayersDrawer
     * 2. Deactivate craft tool (return to pan mode)
     */
    const exitMaskEdit = useCallback(() => {
        if (!activeFrame) return;
        if (state.interaction.activeEdit?.owner === LAYERS_DRAWER_UID) {
            actions.setActiveEdit(null);
        }
        // Return to pan mode (CraftDrawer will auto-clear activeCraft on mode change)
        actions.setInteraction({ interactionMode: 'pan' });
    }, [activeFrame, actions, state]);

    /**
     * Toggle mask edit: enters if not editing this mask, exits if already editing it.
     * Uses ref to read latest maskEditing without creating dependency → stable callback.
     */
    const toggleMaskEdit = useCallback((layerId: string, maskId: string) => {
        const current = maskEditingRef.current;
        if (current?.layerId === layerId && current?.maskId === maskId) {
            exitMaskEdit();
        } else {
            enterMaskEdit(layerId, maskId);
        }
    }, [enterMaskEdit, exitMaskEdit]);

    return { maskEditing, enterMaskEdit, exitMaskEdit, toggleMaskEdit };
}

// ─── useMaskEditMonitor ────────────────────────────────────────────────────────

/**
 * useMaskEditMonitor: Monitors exit conditions and auto-exits mask edit mode.
 *
 * Exit conditions:
 * - interactionMode leaves 'craft' (user switched to pan/clip/etc.)
 * - activeCraft changes away from 'eraser'/'restore' (user switched tool)
 * - The mask being edited is deleted
 *
 * Must be called from a component that renders when in mask edit mode.
 */
export function useMaskEditMonitor() {
    const { state, activeFrame } = useEditorState();
    const { actions } = useEditorServices();

    const maskEditing = readBitmapMaskEdit(state);
    const interactionMode = state.interaction.interactionMode;
    const activeCraft = state.interaction.signals[CraftContainerAPI.signals.activeCraft] as string | null;

    // Track previous values to detect transitions
    const prevModeRef = useRef(interactionMode);
    const prevCraftRef = useRef(activeCraft);

    useEffect(() => {
        // ALWAYS update refs to track current state (even when not editing).
        // Without this, refs go stale during non-edit periods and cause
        // false "mode changed" detection on re-entry.
        const modeChanged = prevModeRef.current !== interactionMode;
        const craftChanged = prevCraftRef.current !== activeCraft;

        prevModeRef.current = interactionMode;
        prevCraftRef.current = activeCraft;

        if (!maskEditing) return;

        // Exit condition 1: mode left 'craft'
        if (modeChanged && interactionMode !== 'craft') {
            doExit();
            return;
        }

        // Exit condition 2: craft tool changed away from eraser/restore
        if (craftChanged && activeCraft !== 'eraser' && activeCraft !== 'restore') {
            doExit();
            return;
        }

        // Exit condition 3: mask being edited no longer exists
        if (activeFrame) {
            const layer = activeFrame.layers.byId[maskEditing.layerId];
            if (!layer || !layer.bitmapMasks?.some(m => m.id === maskEditing.maskId)) {
                doExit();
                return;
            }
        }

        function doExit() {
            if (!maskEditing || !activeFrame) return;
            // Clear editing focus only if it still belongs to LayersDrawer.
            if (state.interaction.activeEdit?.owner === LAYERS_DRAWER_UID) {
                actions.setActiveEdit(null);
            }
        }
    }, [maskEditing, interactionMode, activeCraft, activeFrame, actions, state]);
}

// ─── useMergeSelected ─────────────────────────────────────────────────────────────

/**
 * useMergeSelected: Merge selected multi-selection state and logic.
 *
 * Encapsulates:
 * - Selection state (which layers are marked for merge)
 * - Status computation (green/red via computeMergeStatus)
 * - Derived values (canMergeSelected, color class)
 * - Action handler (execute the merge-selected command)
 */
export function useMergeSelected(activeFrame: Frame) {
    const { actions } = useEditorServices();

    const [mergeSelection, setMergeSelection] = useState<string[]>([]);
    // True while the merge command (potentially a long bake on large images)
    // is in flight; drives the button's spinner and disables re-dispatch.
    const [merging, setMerging] = useState(false);

    // Toggle merge mark — sort by layer order index (lowest index first) on insertion
    const toggleMergeMark = useCallback((layerId: string) => {
        setMergeSelection(prev => {
            if (prev.includes(layerId)) {
                return prev.filter(id => id !== layerId);
            }
            const next = [...prev, layerId];
            const order = activeFrame.layers.order;
            next.sort((a, b) => order.indexOf(a) - order.indexOf(b));
            return next;
        });
    }, [activeFrame.layers.order]);

    // Compute merge status for the smart color indicator
    const mergeStatus: MergeStatus = useMemo(
        () => computeMergeStatus(mergeSelection, activeFrame),
        [mergeSelection, activeFrame]
    );

    // Button is only enabled when status is green (mergeable).
    const canMergeSelected = mergeStatus !== 'red';

    const handleMergeSelected = useCallback(() => {
        if (!canMergeSelected || merging) return;
        setMergeSelection([]);
        setMerging(true);
        // The dispatcher forwards the command's return value, so the async
        // bake route can be awaited here to drive the loading state.
        void Promise.resolve(
            actions.adv.layer.merge.selected.execute({ layerIds: mergeSelection })
        ).finally(() => setMerging(false));
    }, [mergeSelection, canMergeSelected, merging, actions]);

    return {
        mergeSelection,
        mergeStatus,
        canMergeSelected,
        merging,
        toggleMergeMark,
        handleMergeSelected,
    };
}

/**
 * Holds local draft layer ordering while a pointer drag is active so
 * Reorder.Group's per-row crossings stay at UI speed and commit once on
 * pointerup (single store dispatch, single undo step, no mid-drag clip settle).
 */
export function useLayerReorderDraft(
    activeFrameId: string,
    displayLayers: Layer[],
    groupChildrenMap: Map<string, Layer[]>,
    reorder: (newHostLayers: Layer[], movedIds?: string[]) => void,
) {
    const draggedRowIdRef = useRef<string | null>(null);
    const [draftDisplayLayers, setDraftDisplayLayers] = useState<Layer[] | null>(null);
    const [draftChildrenMap, setDraftChildrenMap] = useState<Map<string, Layer[]> | null>(null);
    const draftHostOrderRef = useRef<Layer[] | null>(null);
    const dragArmedRef = useRef(false);
    const onDragEndRef = useRef<() => void>(() => {});
    const onDragCancelRef = useRef<() => void>(() => {});
    const onDragEndTrampoline = useRef(() => onDragEndRef.current()).current;
    const onDragCancelTrampoline = useRef(() => onDragCancelRef.current()).current;

    const disarmDragListeners = useCallback(() => {
        if (!dragArmedRef.current) return;
        dragArmedRef.current = false;
        window.removeEventListener('pointerup', onDragEndTrampoline);
        window.removeEventListener('pointercancel', onDragCancelTrampoline);
    }, [onDragEndTrampoline, onDragCancelTrampoline]);

    const armDragListeners = () => {
        if (dragArmedRef.current) return;
        dragArmedRef.current = true;
        window.addEventListener('pointerup', onDragEndTrampoline);
        window.addEventListener('pointercancel', onDragCancelTrampoline);
    };

    const resetDragDraft = useCallback(() => {
        disarmDragListeners();
        draftHostOrderRef.current = null;
        draggedRowIdRef.current = null;
        setDraftDisplayLayers(null);
        setDraftChildrenMap(null);
    }, [disarmDragListeners]);

    useEffect(() => {
        onDragEndRef.current = () => {
            const pendingHostOrder = draftHostOrderRef.current;
            const movedId = draggedRowIdRef.current;
            resetDragDraft();
            if (pendingHostOrder) {
                reorder(pendingHostOrder, movedId ? [movedId] : undefined);
            }
        };

        onDragCancelRef.current = resetDragDraft;
    });

    useEffect(() => resetDragDraft, [activeFrameId, resetDragDraft]);

    const markDraggedRow = (layerId: string) => {
        draggedRowIdRef.current = layerId;
        armDragListeners();
    };

    const handleReorder = (newDisplayOrder: Layer[], childrenOverrides?: Map<string, Layer[]>) => {
        // Arm lazily as well so group-row drags (which don't call markDraggedRow)
        // still commit on pointerup.
        armDragListeners();
        const fullHostOrder: Layer[] = [];
        for (const layer of [...newDisplayOrder].reverse()) {
            fullHostOrder.push(layer);
            if (layer.type === 'group') {
                const children =
                    childrenOverrides?.get(layer.id) ??
                    draftChildrenMap?.get(layer.id) ??
                    groupChildrenMap.get(layer.id);
                if (children) fullHostOrder.push(...children);
            }
        }
        draftHostOrderRef.current = fullHostOrder;
        setDraftDisplayLayers(newDisplayOrder);
        if (childrenOverrides) {
            setDraftChildrenMap(childrenOverrides);
        }
    };

    return {
        renderedDisplayLayers: draftDisplayLayers ?? displayLayers,
        draftChildrenMap,
        markDraggedRow,
        handleReorder,
    };
}
