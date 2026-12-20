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

import type { LucideIcon } from 'lucide-react';
import { Square, Circle, Lasso, Wand2, Shapes } from 'lucide-react';
import {
  CLIP_RECT_CURSOR,
  CLIP_ELLIPSE_AA_CURSOR,
  CLIP_LASSO_CURSOR,
  CLIP_WAND_CURSOR,
  CLIP_SAM_CURSOR,
} from '@opengpex/editor/icons';

// ─── Plugin Identity ────────────────────────────────────────────────────────────

export const PLUGIN_ID = 'options.clip_options';
export const PLUGIN_AUTHOR = 'opengpex';

/**
 * ClipOptionsConfig — the plugin's persisted self-config (usePluginSelfConfig).
 * Currently empty: the selection-lifecycle preference lives in the
 * ClipOverlay plugin's own config (`ClipOverlayConfig.keepClipBoxAfter`,
 * read cross-plugin by core clip.ts / cmdj.ts and ClipOverlay's peel exit
 * via `state.pluginConfig[ClipOverlayAPI.configKey]`).
 */
/** Placeholder until the options plugin gains persisted self-config. */
export type ClipOptionsConfig = Record<string, never>;

export const CLIP_OPTIONS_DEFAULT_CONFIG: ClipOptionsConfig = {};



// ─── Command IDs ────────────────────────────────────────────────────────────────

/**
 * Toolbar-button command — enter clip mode from pan, or (when already in
 * clip) merge any dirty peel and exit. No keyboard shortcut: keyboard
 * entry goes through the per-tool activation shortcuts (M / L / W / S),
 * Space is reserved for the camera. Pairs with `CMD_EXIT_CLIP_MODE` (Esc).
 */
export const CMD_TOGGLE_MODE = 'cmd.toggle_mode';

/**
 * M — enter clip mode with the marquee family (rect / pathellipse).
 * Pressing M again while a marquee tool is active flips rect ↔ pathellipse.
 */
export const CMD_ACTIVATE_MARQUEE = 'cmd.clip_tool.activate_marquee';

/** L — enter clip mode directly with the lasso tool. */
export const CMD_ACTIVATE_LASSO = 'cmd.clip_tool.activate_lasso';

/** W — enter clip mode directly with the wand tool. */
export const CMD_ACTIVATE_WAND = 'cmd.clip_tool.activate_wand';

/** S — enter clip mode directly with the SAM tool. */
export const CMD_ACTIVATE_SAM = 'cmd.clip_tool.activate_sam';

/**
 * Tab — cycle through clip tools forward while already in clip mode
 * (rect → pathellipse → lasso → wand → rect …). Only active when
 * `interactionMode === 'clip'`; no-op in any other mode.
 */
export const CMD_CYCLE_TOOL_FORWARD = 'cmd.clip_tool.cycle_forward';

/**
 * Shift+Tab — reverse cycle through clip tools while already in clip
 * mode (rect ← pathellipse ← lasso ← wand ← rect …). Only active when
 * `interactionMode === 'clip'`; no-op in any other mode.
 */
export const CMD_CYCLE_TOOL_BACKWARD = 'cmd.clip_tool.cycle_backward';

/**
 * Escape — leave clip mode. Atomically clears the Re-Canvas signal if set,
 * then routes through `exitClipMode` to commit the cascade-state-machine
 * triplet and flip interactionMode → 'pan'.
 */
export const CMD_EXIT_CLIP_MODE = 'cmd.exit_clip_mode';

/**
 * Enter — commit the peel (merge exchange into host). Separated from Esc
 * (which now only discards/cancels) so that baking requires an explicit
 * confirmation gesture. Matches the Photoshop "Enter = confirm transform"
 * mental model.
 */
export const CMD_COMMIT_PEEL = 'cmd.peel.commit';

export const CMD_RE_CANVAS_TOGGLE = 'cmd.re_canvas.toggle';
export const CMD_RE_CANVAS_APPLY = 'cmd.re_canvas.apply';
export const CMD_SET_ASPECT = 'cmd.set_aspect';
export const CMD_RESET_ASPECT = 'cmd.reset_aspect';
export const CMD_BRANCH = 'cmd.branch.create';
export const CMD_RESET_BOX = 'cmd.box.reset';
export const CMD_TOGGLE_ANTI_ALIAS = 'cmd.anti_alias.toggle';
export const CMD_SET_CLIP_TOOL = 'cmd.clip_tool.set';

/**
 * Plugin-level wrapper around `adv.layer.clip.drill`.
 * Owns the Backspace/Delete keyboard shortcuts and reads the feather signal
 * before delegating to the core drill command with the feather payload.
 */
export const CMD_DRILL_SELECTION = 'cmd.drill_selection';

/**
 * Cmd+Shift+I — Invert selection (selected ↔ unselected).
 * Constructs a polygon where the outer ring = canvas boundary and inner rings =
 * original selection, using evenodd fill rule. Does NOT switch tools.
 */
export const CMD_INVERT_SELECTION = 'cmd.invert_selection';

/**
 * Cmd+Shift+A — Select from Alpha (load selection from layer transparency).
 * Reads the active image layer's alpha channel and generates a polygon selection
 * around all opaque pixels. Does NOT switch tools.
 */
export const CMD_SELECT_FROM_ALPHA = 'cmd.select_from_alpha';

/**
 * Offset Selection — Expand (positive) or contract (negative) the active selection
 * by N pixels. Triggered from the Offset Popover with an explicit APPLY confirmation.
 * Does NOT switch tools.
 */
export const CMD_OFFSET_SELECTION = 'cmd.offset_selection';

/**
 * Cmd+A / Ctrl+A — Select All. Creates a full-canvas rectangular selection
 * (matching Photoshop's Cmd+A). Enters clip mode if not already active.
 */
export const CMD_SELECT_ALL = 'cmd.select_all';

/**
 * Cmd+D / Ctrl+D — Deselect. Clears the current selection and exits clip mode
 * (matching Photoshop's Cmd+D).
 */
export const CMD_DESELECT = 'cmd.deselect';

// ─── Signal IDs ─────────────────────────────────────────────────────────────────

export const SIGNAL_RE_CANVAS = 'signal.re_canvas.active';

/** Feather radius (px) for Apply Mask / Drill */
export const SIGNAL_CLIP_FEATHER = 'signal.clip_feather.value';

/**
 * Per-tool selection anti-alias presets. Each clip tool owns an independent
 * AA preference that is configurable whether or not a selection exists on
 * canvas (Photoshop tool-options model). New selections inherit the active
 * tool's preset; clearing a selection never resets it.
 */
export const SIGNAL_CLIP_TOOL_AA = 'signal.clip_tool_aa.map';

/**
 * Magic-wand tolerance (integer 0..255): color-similarity threshold of the
 * flood fill — 0 = exact pixel match, 255 = match everything (the Worker
 * compares RGB Manhattan distance `dR + dG + dB <= tolerance * 3`). Session
 * mirror of the persisted wand-tolerance pluginConfig entry; consumed at
 * gesture time by the wand interaction handler.
 */
export const SIGNAL_WAND_TOLERANCE = 'signal.wand_tolerance.value';

// ─── Types ──────────────────────────────────────────────────────────────────────

/**
 * ClipTool: Active crop / selection tool.
 *
 * - 'rect' / 'pathellipse' → regular shapes (amber UI accent).
 * - 'lasso' / 'wand'    → irregular polygon selections (cyan UI accent).
 * - 'sam'               → AI-assisted selection (fuchsia UI accent).
 *
 * All tools write to the frame-level selection entity via
 * `actions.updateFrame(frameId, { confinement: data })`.
 *
 * Anti-aliasing is **orthogonal** to tool identity — driven by the standalone
 * `AA` button (command `CMD_TOGGLE_ANTI_ALIAS`) which toggles the
 * `antiAliased` field on the active clip box's spatial. Tools that support AA
 * default to ON (true); tools with supportsAntiAlias=false (rect/wand) are always
 * hard-edged (antiAliased=false). The strategy table declares which tools expose
 * this control via `supportsAntiAlias`.
 */
export type ClipTool = 'rect' | 'pathellipse' | 'lasso' | 'wand' | 'sam';

export type ClipFamily = 'regular' | 'irregular';

/**
 * Anti-alias preset map keyed by clip tool. Tools with
 * `supportsAntiAlias: false` (rect / wand) are invariants pinned to `false`
 * and are never written by the toggle command.
 */
export type ClipToolAAMap = Record<ClipTool, boolean>;

/**
 * Factory defaults for per-tool AA presets. Every tool starts hard-edged
 * (AA off — pixel-exact selections are the default product behaviour); the
 * toggle command persists session overrides on top of this map.
 */
export const DEFAULT_CLIP_TOOL_AA: ClipToolAAMap = {
  rect: false,
  pathellipse: false,
  lasso: false,
  wand: false,
  sam: false,
};

export interface ClipToolStrategy {
  readonly id: ClipTool;
  readonly label: string;
  readonly icon: LucideIcon;
  readonly accent: 'amber' | 'purple' | 'cyan' | 'fuchsia';

  /**
   * Semantic category — purely describes the geometry kind this tool produces:
   *   - `regular`:   LocalShape (rect/circle with axis-aligned bounding rect)
   *   - `irregular`: LocalPolygon (multi-ring point set)
   */
  readonly family: ClipFamily;

  /**
   * Handler dispatch hint — consumed by `makeClipToolGuard(handlerKind)` in
   * ClipOverlay/interactions.ts. External call-sites should use
   * `getClipBox().regular` for data-level branching.
   */
  readonly handlerKind: 'clipbox' | 'pathellipse' | 'lasso' | 'wand' | 'sam';

  /**
   * Re-Canvas mutex — `true` means this tool cannot operate while Re-Canvas
   * is active (canvas resizing only makes sense on a rectangular footprint).
   */
  readonly forbiddenInReCanvas: boolean;

  /**
   * Whether the tool supports the anti-alias toggle. Drives the Options-bar
   * `AA` button's `disabled` state. `rect` is always pixel-aligned → `false`.
   */
  readonly supportsAntiAlias: boolean;

  /**
   * Custom cursor for this clip tool — applied to the viewport via
   * registered tool cursor when this tool is active in clip mode.
   */
  readonly cursor: string;

  /**
   * Whether this tool is enabled (visible in UI and reachable via Tab cycling).
   * Set to `false` to hide from the keyboard cycle without removing
   * from the type system (preserves compatibility with legacy frame data).
   * Defaults to `true` when omitted.
   */
  readonly enabled?: boolean;

}

// ─── Strategy Table ─────────────────────────────────────────────────────────────
//
// Single Source of Truth for all clip tool properties. Adding a new tool:
//   1. Add one row here.
//   2. (optional) Add a handler factory in ClipOverlay/interactions.ts whose
//      `test()` uses `makeClipToolGuard('<your-handlerKind>')`.
//   3. Nothing else — all derived code reads from this table.

export const CLIP_TOOL_STRATEGIES: Record<ClipTool, ClipToolStrategy> = {
  'rect':        { id: 'rect',        label: 'Rect',           icon: Square, accent: 'amber',  family: 'regular',   handlerKind: 'clipbox',     forbiddenInReCanvas: false, supportsAntiAlias: false, cursor: CLIP_RECT_CURSOR     },
  'pathellipse': { id: 'pathellipse', label: 'Ellipse (Path)', icon: Circle, accent: 'amber',  family: 'regular',   handlerKind: 'pathellipse', forbiddenInReCanvas: false, supportsAntiAlias: true,  cursor: CLIP_ELLIPSE_AA_CURSOR  },
  'lasso':       { id: 'lasso',       label: 'Lasso',          icon: Lasso,  accent: 'cyan',   family: 'irregular', handlerKind: 'lasso',       forbiddenInReCanvas: true,  supportsAntiAlias: true,  cursor: CLIP_LASSO_CURSOR    },
  'wand':        { id: 'wand',        label: 'Wand',           icon: Wand2,  accent: 'cyan',   family: 'irregular', handlerKind: 'wand',        forbiddenInReCanvas: true,  supportsAntiAlias: false,  cursor: CLIP_WAND_CURSOR     },
  'sam':         { id: 'sam',         label: 'SAM',            icon: Shapes, accent: 'fuchsia', family: 'irregular', handlerKind: 'sam',         forbiddenInReCanvas: true,  supportsAntiAlias: true,  cursor: CLIP_SAM_CURSOR      },
};

// ─── Derived Helpers ────────────────────────────────────────────────────────────

export const isRegularTool   = (t: ClipTool): boolean => CLIP_TOOL_STRATEGIES[t]?.family === 'regular';
export const isIrregularTool = (t: ClipTool): boolean => CLIP_TOOL_STRATEGIES[t]?.family === 'irregular';

/**
 * Magic-wand tolerance factory default (dimensionless 0..255 threshold).
 */
export const WAND_TOLERANCE_DEFAULT = 32;

/**
 * Clamp an arbitrary persisted/signal value into the wand tolerance domain,
 * falling back to the factory default when the value is not a finite number.
 * Shared by the options-bar writer (hooks.ts persistence mirror) and the
 * gesture-time reader (wand.ts), so a corrupted record can never reach the
 * Worker and both sides observe identical clamp/fallback semantics.
 */
export const resolveWandTolerance = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value)
    ? Math.min(255, Math.max(0, Math.round(value)))
    : WAND_TOLERANCE_DEFAULT;

// ─── Cross-Plugin Typed Facade ──────────────────────────────────────────────────

/**
 * ClipOptionsAPI: Structured cross-plugin facade for external consumers.
 *
 * Usage:
 *   import { ClipOptionsAPI } from '../../options/ClipOptions/protocols';
 *   state.getStateSignal(ClipOptionsAPI.signals.reCanvas);
 *   actions.executeCommand(ClipOptionsAPI.commands.resetBox.uid);
 */
export const ClipOptionsAPI = {
  signals: {
    /** Canvas Re-Size active status */
    reCanvas: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${SIGNAL_RE_CANVAS}` as const,
    /** Feather radius (px) for Apply Mask / Drill */
    clipFeather: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${SIGNAL_CLIP_FEATHER}` as const,
    /** Per-tool selection anti-alias preset map */
    clipToolAA: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${SIGNAL_CLIP_TOOL_AA}` as const,
    /** Magic-wand tolerance (0..255) applied to the next wand click */
    wandTolerance: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${SIGNAL_WAND_TOLERANCE}` as const,
  },
  commands: {
    /** Clear the active selection (double-click reset) */
    resetBox: { uid: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_RESET_BOX}` } as { uid: string; _payload: void },
    /** Enter / Cycle Clip Tool */
    toggleMode: { uid: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_TOGGLE_MODE}` } as { uid: string; _payload: void },
    /** Enter / exit Re-Canvas mode */
    reCanvasToggle: { uid: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_RE_CANVAS_TOGGLE}` } as { uid: string; _payload: void },
    /** Commit the Re-Canvas resize (resize canvas to the crop box) */
    reCanvasApply: { uid: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_RE_CANVAS_APPLY}` } as { uid: string; _payload: void },
    /** Escape — close Re-Canvas if open, else exit clip mode (discard peel) */
    exitClip: { uid: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_EXIT_CLIP_MODE}` } as { uid: string; _payload: void },
    /** Enter — commit the undecided peel session (mode-agnostic) */
    commitPeel: { uid: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_COMMIT_PEEL}` } as { uid: string; _payload: void },
    /** Cmd+D — commit the undecided peel session, then clear (stays in mode) */
    deselect: { uid: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_DESELECT}` } as { uid: string; _payload: void },
    /** Invert the active selection */
    invertSelection: { uid: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_INVERT_SELECTION}` } as { uid: string; _payload: void },
    /** Set crop tool */
    setClipTool: { uid: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_SET_CLIP_TOOL}` } as { uid: string; _payload: { tool: ClipTool } },
  },
  /** pluginConfig storage key. The persisted self-config is
   *  `ClipOptionsConfig` (see the top of this file). */
  configKey: `${PLUGIN_AUTHOR}.${PLUGIN_ID}` as const,
} as const;

