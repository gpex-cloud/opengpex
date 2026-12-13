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

/**
 * PenOverlay Plugin Protocols
 *
 * Constants + typed facade for the pen (bézier path) tool overlay. Renders in
 * STAGE_OVERLAY; activated when activeCraft === 'pen'. The tool's draft is
 * document state on `frame.drafts.pen` (core drafts channel); commit
 * goes through the undoable commands declared here.
 */

export const PLUGIN_ID = 'overlays.pen_overlay';
export const PLUGIN_AUTHOR = 'opengpex';

// ─── Signal IDs ────────────────────────────────────────────────────────────────

/**
 * The pen tool's coarse phase ('idle' | 'drawing' | 'editing'; 'editing' is
 * reserved for Phase 3). Drives the panel's commit gate together with the
 * draft payload in the scratch slot; written by the interactions on phase
 * transitions and re-published on frame switches.
 */
export const SIGNAL_PEN_PHASE = 'signal.pen_phase';

/**
 * The scope of the unified curve pointer's EFFECTIVE target — 'draft' when a
 * draft subpath owns the focus, 'layer' when the active pen layer's
 * committed subpath does, null when nothing does (no explicit pointer and no
 * working draft focus). Drives the panel's "Clear Selected Path" enablement,
 * the three commit buttons' 'selected'-scope guard, and the Fill/Stroke
 * binding target (layer penStyle vs drawing preset); published after every
 * explicit pointer/freeze mutation and re-published by the lifecycle resync
 * (undo/redo, frame switch, tool re-entry).
 */
export const SIGNAL_PEN_ACTIVE_TARGET_SCOPE = 'signal.pen_active_target_scope';

// ─── Command IDs ───────────────────────────────────────────────────────────────

/** Applies the session's closed rings to the active layer as a feathered VectorMask (undoable). */
export const CMD_APPLY_MASK = 'cmd.pen_apply_mask';

/** Commits the session's closed rings as the frame's selection (undoable). */
export const CMD_TO_SELECTION = 'cmd.pen_to_selection';

/** Converts the frame's current selection into an editable pen draft and activates the pen tool (undoable). */
export const CMD_APPLY_AS_BEZIER = 'cmd.pen_apply_as_bezier';

/** Clears the drawing draft (panel "Clear Draft"; undoable). */
export const CMD_CANCEL_DRAFT = 'cmd.pen_cancel_draft';

/**
 * Deletes the WHOLE curve holding the effective pointer: a 'draft'-scope
 * pointer removes that draft subpath; a 'layer'-scope pointer removes that
 * committed subpath from the layer's penData (re-basing the padded bounds,
 * or removing the layer when it was the last curve). Keyboard Delete with no
 * anchor pick + the panel's "Clear Selected Path"; undoable.
 */
export const CMD_DELETE_PATH = 'cmd.pen_delete_path';

/** Patches a committed layer's `penData` (anchor deletion etc., undoable). */
export const CMD_UPDATE_PEN_DATA = 'cmd.pen_update_data';

/** Patches a committed shape layer's `penStyle` colors (undoable). */
export const CMD_UPDATE_PEN_STYLE = 'cmd.pen_update_style';

/** Commits the session's paths as a new vector shape layer (undoable, Phase 3). */
export const CMD_CREATE_SHAPE = 'cmd.pen_create_shape';

/**
 * Releases a committed pen shape layer's path back into the drawing session
 * as the editable draft and removes the layer (undoable — undo re-adds the
 * layer; the restored draft is outside history and stays).
 */
export const CMD_RELEASE_TO_DRAFT = 'cmd.pen_release_to_draft';

// ─── Internal UID Constants ──────────────────────────────────────────────────────

export const _CMD_APPLY_MASK_UID = `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_APPLY_MASK}`;
export const _CMD_TO_SELECTION_UID = `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_TO_SELECTION}`;
export const _CMD_APPLY_AS_BEZIER_UID = `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_APPLY_AS_BEZIER}`;
export const _CMD_CANCEL_DRAFT_UID = `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_CANCEL_DRAFT}`;
export const _CMD_DELETE_PATH_UID = `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_DELETE_PATH}`;
export const _CMD_UPDATE_PEN_DATA_UID = `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_UPDATE_PEN_DATA}`;
export const _CMD_UPDATE_PEN_STYLE_UID = `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_UPDATE_PEN_STYLE}`;
export const _CMD_CREATE_SHAPE_UID = `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_CREATE_SHAPE}`;
export const _CMD_RELEASE_TO_DRAFT_UID = `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_RELEASE_TO_DRAFT}`;

// ─── Cross-Plugin Typed Facade ──────────────────────────────────────────────────

export const PenOverlayAPI = {
  signals: {
    /** Pen tool phase ('idle' | 'drawing' | 'editing') */
    phase: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${SIGNAL_PEN_PHASE}` as const,
    /** Effective curve-pointer scope ('draft' | 'layer' | null) */
    activeTargetScope: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${SIGNAL_PEN_ACTIVE_TARGET_SCOPE}` as const,
  },
  commands: {
    /**
     * Apply the committed curves' closed rings as a feathered mask on the
     * active layer. Scope: omit (or omit `scope`) = 'all' — every committable
     * curve joins the mask and the whole draft clears; `scope: 'selected'` =
     * only the focused curve joins the mask, the rest of the draft survives.
     */
    applyMask: { uid: _CMD_APPLY_MASK_UID } as { uid: string; _payload: { feather?: number; scope?: 'selected' } },
    /**
     * Commit the committed curves' closed rings as the frame's pen-slot
     * selection. Scope: omit = 'all' (whole draft clears); `scope: 'selected'`
     * = only the focused curve joins the selection, the rest of the draft
     * survives.
     */
    toSelection: { uid: _CMD_TO_SELECTION_UID } as { uid: string; _payload: { scope?: 'selected' } },
/** Convert the frame's current selection into an editable pen draft (activates the pen tool) */
    applyAsBezier: { uid: _CMD_APPLY_AS_BEZIER_UID } as { uid: string; _payload: void },
    /** Abort the drawing session (clear the draft) */
    cancelDraft: { uid: _CMD_CANCEL_DRAFT_UID } as { uid: string; _payload: void },
    /** Delete the whole curve holding the effective pointer (draft or layer scope) */
    deleteDraftPath: { uid: _CMD_DELETE_PATH_UID } as { uid: string; _payload: void },
    /** Patch a committed layer's penData (set null to clear) */
    updatePenData: { uid: _CMD_UPDATE_PEN_DATA_UID } as { uid: string; _payload: { frameId: string; layerId: string; penData: import('./pen/types').PenPathData | null } },
    /** Patch a committed shape layer's penStyle colors (colors only; stroke width stays panel-pending) */
    updatePenStyle: { uid: _CMD_UPDATE_PEN_STYLE_UID } as { uid: string; _payload: { frameId: string; layerId: string; patch: { fill?: import('@opengpex/editor/core/color').ColorValue | null; strokeColor?: import('@opengpex/editor/core/color').ColorValue; strokeWidth?: number } } },
    /**
     * Commit the committed curves as a new vector shape layer. Scope: omit =
     * 'all' (every committable curve lands, whole draft clears);
     * `scope: 'selected'` = only the focused curve lands, the rest of the
     * draft survives.
     */
    createShape: { uid: _CMD_CREATE_SHAPE_UID } as { uid: string; _payload: { scope?: 'selected' } & import('./contribution').PenShapeStylePayload },
    /** Release a committed pen layer's path into the drawing session and remove the layer */
    releaseToDraft: { uid: _CMD_RELEASE_TO_DRAFT_UID } as { uid: string; _payload: { frameId: string; layerId: string } },
  },
  /** pluginConfig storage key */
  configKey: `${PLUGIN_AUTHOR}.${PLUGIN_ID}` as const,
} as const;

// ─── Scoped Config Type ────────────────────────────────────────────────────────

/**
 * Pen tool configuration slice stored in `state.pluginConfig` under
 * `PenOverlayAPI.configKey` (`opengpex.overlays.pen_overlay`).
 */
export interface PenOverlayConfig {
  /** Feather radius preset (px, 0-100) for "Apply as Mask". */
  penFeather?: number;
  /** Anchor budget detent (100/200/300/400) for "Apply as Bezier". */
  penAnchorBudget?: number;
  /** Last-used pen shape-layer fill hex color (sRGB). */
  penFillHex?: string;
  /** Last-used pen shape-layer stroke hex color (sRGB). */
  penStrokeHex?: string;
  /** Last-used pen shape-layer stroke width (px, 0 = no stroke). */
  penStrokeWidth?: number;
}

// ─── Shared thresholds ─────────────────────────────────────────────────────────

/**
 * Hit tolerance in SCREEN pixels for anchor/handle/segment targets. Shared by
 * pen-draw (place-vs-close arbitration) and pen-edit (which target a press
 * lands on); callers divide by the camera scale to get canvas px.
 */
export const PEN_HIT_TOLERANCE_SCREEN_PX = 8;

/**
 * Default fitting tolerance (document px) when importing a selection into the
 * pen tool. Same order as the AI workers' RDP epsilon (1.5 px): the fit must
 * not be coarser than its source polyline.
 */
export const PEN_IMPORT_FIT_TOLERANCE_DOC_PX = 1.0;

/**
 * Default anchor budget for "Apply as Bezier" when the pen panel's slider
 * has never been touched. The slider's four fixed detents are 100/200/300/400;
 * this default matches the second (middle) detent.
 */
export const PEN_IMPORT_DEFAULT_ANCHOR_BUDGET = 200;

/**
 * Flatten tolerance (document px) when committing a pen path to a mask or a
 * selection. At vmask's 1px AA / feather scale, 0.25 px of chord deviation is
 * invisible — the same constant the spec pins for the cubic → polyline exit.
 */
export const PEN_FLATTEN_TOLERANCE_DOC_PX = 0.25;
