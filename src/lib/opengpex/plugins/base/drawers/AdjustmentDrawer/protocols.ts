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
 * AdjustmentDrawer Plugin Protocols
 *
 * Defines constants and type contracts for the unified adjustment panel.
 * AdjustmentDrawer is a single sidebar Drawer that switches internally between
 * three sub-panels (Curves / Levels / Channel Mixer) via an icon-button group at
 * the panel header — mirroring the visual pattern used by CraftDrawer.
 *
 * Design decisions:
 * - single plugin + icon-switch — three tools share one Drawer slot instead
 *   of occupying three separate sidebar icons.
 * - mutually-exclusive panels — the icon group at the top-right selects one
 *   of `curves | levels | mixer` and the corresponding body renders.
 * - NO keyboard shortcuts on the switch — this differentiates it from
 *   CraftDrawer (T/B/E shortcuts) because adjustment is a mouse-heavy
 *   workflow and stealing single-letter keys pollutes the global shortcut map.
 * - AdjustmentDrawer stays a separate plugin for now; a future iteration
 *   may migrate its basic sliders in as a fourth 'basic' tab.
 * - layer data model — panels write into `layer.curves / .levels /
 *   .channelMix` (already declared in `core/types/models.ts`). Filter dispatch
 *   happens in the render engine; this plugin is
 *   pure UI + state writer and does NOT know about the render backend.
 */

import type { CurvePoints, CurvesState, LevelsState, ChannelMixState, ColorBalanceState, AdjustmentState, GradientCoverage, HslBandsState, HslBandTrio, GradeCategory } from '@opengpex/editor/core/types/models';
import type { GradePreset } from '@opengpex/editor/plugins/base/drawers/AdjustmentDrawer/grading/presets/preset-chain';

/**
 * Re-export `CurvePoints` from the domain model so the auto-generated
 * `commands.d.ts` (which only scans `protocols.ts` for type exports) can wire
 * up a proper `CommandInstance<{ points: CurvePoints }>` for the curves
 * commands. Panels can therefore import both `CurveChannel` (defined here)
 * and `CurvePoints` (re-exported here) from a single path.
 *
 * `LevelsState` is re-exported for the same reason: the
 * `updateLevels` commands carry a `Partial<LevelsState>` payload, and the
 * gen-plugin-types script needs to resolve that identifier locally.
 *
 * `AdjustmentState` is the migrated payload shape of the old
 * AdjustmentDrawer's basic slider bank (brightness / contrast / saturation /
 * hueRotate / blur). Panels write it through `updateAdjustments({ patch:
 * AdjustmentsPatch })` on the Basic sub-panel.
 */
export type { CurvePoints, LevelsState, ChannelMixState, ColorBalanceState, AdjustmentState };


/**
 * Partial-shaped patch of `LevelsState` for the `updateLevels` command
 * payload. Extracted into a named alias (rather than inlining
 * `Partial<LevelsState>` in the command's generic) because the plugin
 * type-generator's regex-based scanner in `scripts/gen-plugin-types.mjs`
 * can't currently balance nested `<>` (e.g. `EditorCommand<{ patch:
 * Partial<LevelsState> }, void>` gets clipped at the inner `>`). Using a
 * plain identifier here sidesteps that limitation without changing the
 * runtime semantics — `Partial<LevelsState>` and `LevelsPatch` are structurally
 * identical.
 */
export type LevelsPatch = Partial<LevelsState>;

/**
 * Same rationale as `LevelsPatch`: `updateChannelMix` carries a partial
 * matrix patch (any subset of `red / green / blue / constant`). The
 * command-type scanner in `scripts/gen-plugin-types.mjs` truncates at nested
 * `>`, so we thread the payload through this named alias.
 */
export type ChannelMixPatch = Partial<ChannelMixState>;

/**
 * Partial-shaped patch of `AdjustmentState` for the `updateAdjustments`
 * command payload (migrated from the old AdjustmentDrawer).
 * Same named-alias trick as `LevelsPatch` / `ChannelMixPatch` so the
 * `scripts/gen-plugin-types.mjs` regex scanner can resolve the payload
 * without tripping on nested `<>`.
 */
export type AdjustmentsPatch = Partial<AdjustmentState>;

/**
 * Partial-shaped patch of `ColorBalanceState` for the `updateColorBalance`
 * command payload. Same named-alias trick as `LevelsPatch` etc.
 */
export type ColorBalancePatch = Partial<ColorBalanceState>;

// ─── HSL bands vocabulary ──────────────────────────────────────────────────────

/**
 * The 8 colour bands of the HSL mixer, in slot order. The RUNTIME source of
 * these names is `core/color/hslBands.ts` (`HSL_BAND_NAMES`) — this tuple
 * exists only so the type system gets the literal union (the imported array
 * is typed `readonly string[]`, so `(typeof HSL_BAND_NAMES)[number]` would
 * collapse to plain `string`). Drift between the two is impossible by
 * construction: `commands.hslBands.test.ts` pins this tuple to the imported
 * array element-for-element (the same guard discipline as the WGSL sync
 * test), and the panel renders its chips FROM this tuple.
 */
export const HSL_BAND_KEYS = [
  'red', 'orange', 'yellow', 'green', 'aqua', 'blue', 'purple', 'magenta',
] as const;

/** A single HSL colour band (one chip of the mixer panel). */
export type HslBandName = (typeof HSL_BAND_KEYS)[number];

/**
 * Which of the three mixer sliders a write targets — matches the members of
 * `HslBandTrio` (the write is a partial trio keyed by this param).
 */
export type HslBandParam = 'hue' | 'saturation' | 'lightness';

/**
 * One band-scoped write of the HSL mixer: the target band plus the partial
 * trio to merge onto it. Absent trio members mean "leave at identity" — the
 * command shallow-merges so a hue-only drag never clobbers a previously
 * written saturation.
 */
export interface HslBandWritePayload {
  band: HslBandName;
  patch: HslBandTrio;
}

/**
 * Fast-track drag payload (`fastUpdateHslBands`): the same band-scoped
 * write plus the `exact` flag the volatile drag path uses (`false` while the
 * pointer moves, `true` on the drag-end write). Named alias for the same
 * generator-scanner reason as `ChannelMixPatch`.
 */
export type HslBandFastPayload = { patch: HslBandWritePayload; exact?: boolean };

/**
 * Value shape of {@link SIGNAL_HSL_TAT} — see the signal's JSDoc. Kept as a
 * named export so panel and overlay cast the `unknown` signal value through
 * one type instead of each inventing a local shape.
 */
export interface HslTatSignalValue {
  armedParam: HslBandParam;
  lockedBand: HslBandName | null;
}

/**
 * The TAT row the mixer drives when no panel row has been interacted with
 * yet: the TAT defaults to saturation, and the panel's Hue row
 * re-arms the moment the user touches it.
 */
export const DEFAULT_ARMED_PARAM: HslBandParam = 'saturation';




export const PLUGIN_ID = 'drawers.adjustments';
export const PLUGIN_AUTHOR = 'opengpex';

// ─── Signal IDs ────────────────────────────────────────────────────────────────

/**
 * Currently active grading tool selected in the drawer header (mutually
 * exclusive). Defaults to `'curves'` on first mount.
 *
 * Kept as a `public` signal so that other plugins (e.g. a future ChannelMixer
 * quick-toggle in ColorOptions) can read/write it, following the same pattern
 * as `CraftDrawerAPI.signals.activeCraft`.
 */
export const SIGNAL_ACTIVE_GRADING_TOOL = 'signal.active_grading_tool';

/**
 * Live state of the HSL Targeted Adjustment Tool (TAT), shared between the
 * HSL panel (writer of `armedParam`) and the viewport overlay (writer of
 * `lockedBand`). `null` = the tool has never armed anything this session.
 *
 * - `armedParam` — the HSL panel row the TAT drag drives. The panel records
 *   it whenever a slider row interaction begins; the overlay reads it at
 *   press so the drag retargets instantly without re-rendering the panel.
 * - `lockedBand` — the band a press classified the sampled pixel into. The
 *   overlay OWNS this field (the panel only reads it to highlight the
 *   corresponding band chip): classification is computed once per press and
 *   stays fixed for the whole drag (classify-once lock), and the overlay
 *   clears it when the drag releases.
 */
export const SIGNAL_HSL_TAT = 'signal.hsl_tat';

/**
 * The adjustment panels' EDIT TARGET (the A1 editing-context model): the
 * chain entry the panels currently read and write, overriding the hot-tail
 * default. Set by the LayersDrawer mask rows' pencil affordance (any
 * adjustment entry — historical entries are editable, the PS
 * adjustment-layer mental model); cleared by clicking the same pencil again,
 * by switching the active LAYER, and by chain-structural commands (preset
 * apply / resets). Switching grading tools KEEPS the target: returning to
 * the entry's category resumes editing it.
 *
 * Rulings (2026-12-25):
 *  - Reset with an active target deletes THAT mask (Reset All deletes every
 *    adjust mask of the layer, as before).
 *  - Zeroing every slider keeps the mask at its zeroed values: the edit
 *    target is EXEMPT from the identity sweep while it is the target (an
 *    entry under active editing is session state, not residue).
 *  - A disabled entry may still be edited (its row renders dimmed and the
 *    renderer skips it, but its values stay user-editable).
 *
 * EVERY read validates the payload against the live layer (layer match,
 * category match, entry exists) — a stale focus is inert by construction,
 * never wrong-wired. `null` = tail mode (the default).
 */

/** Payload representing an adjustment-mask edit target stored in `interaction.activeEdit`. */
export interface AdjustEditTargetState {
  layerId: string;
  maskId: string;
  /** The entry's grade category (the panel that edits it). */
  category: GradeCategory;
  nonce: number;
}

/** Build the interaction.activeEdit value representing one adjustment-mask edit target. */
export function makeAdjustEditFocus(target: AdjustEditTargetState): {
  owner: string;
  target?: string;
  payload?: unknown;
  boundMode?: 'pan';
} {
  return {
    owner: AdjustmentDrawerAPI.uid,
    target: target.maskId,
    payload: { layerId: target.layerId, category: target.category, nonce: target.nonce },
    boundMode: 'pan',
  };
}

// ─── Command IDs ───────────────────────────────────────────────────────────────

/**
 * Commit a gradient coverage term onto this drawer's chain: re-scope the
 * category's editable hot tail onto the gradient (draw mode), or patch the
 * gradient term of one specific mask (handle re-edit mode). The canvas
 * gesture itself lives in the GradientOverlay plugin — this drawer only
 * arms it and owns the write command.
 */
export const CMD_APPLY_GRADIENT = 'cmd.apply_gradient';

/**
 * Volatile fast-preview gradient write on an existing adjustment mask (no
 * undo, no Redux dispatch — parked via `fast.overrideLayer` during drags).
 */
export const CMD_PREVIEW_GRADIENT = 'cmd.preview_gradient';

/** Payload of {@link CMD_APPLY_GRADIENT}. */
export interface ApplyGradientPayload {
  category: GradeCategory;
  /** The coverage term to write; `undefined` REMOVES it (the arm row's toggle-off). */
  gradient?: GradientCoverage;
  /** Present in re-edit mode: patch THIS mask instead of the editable tail. */
  maskId?: string;
}

/** Open this drawer and highlight a specific adjustment mask in its panel. */
export const CMD_OPEN_ADJUST_MASK_PANEL = 'cmd.open_adjust_mask_panel';

/**
 * Cross-plugin API facade for AdjustmentDrawer (mirrors `EffectsDrawerAPI`).
 * External plugins (such as LayersDrawer) import this facade instead of
 * hardcoding command or signal id strings.
 */
export const AdjustmentDrawerAPI = {
  uid: `${PLUGIN_AUTHOR}.${PLUGIN_ID}`,
  commands: {
    openAdjustMaskPanel: {
      uid: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_OPEN_ADJUST_MASK_PANEL}`,
    } as { uid: string; _payload: { layerId: string; maskId: string } },
    applyGradient: {
      uid: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_APPLY_GRADIENT}`,
    } as { uid: string; _payload: ApplyGradientPayload },
    previewGradient: {
      uid: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_PREVIEW_GRADIENT}`,
    } as { uid: string; _payload: ApplyGradientPayload },
  },
} as const;

/** Switch to a specific grading tool (payload: `{ tool: GradingTool }`). */
export const CMD_SET_GRADING_TOOL = 'cmd.set_grading_tool';

/** Reset all grading state on the active layer (curves + levels + channelMix). */
export const CMD_RESET_ALL_GRADING = 'cmd.reset_all_grading';

/** Reset only the currently-visible sub-panel's state on the active layer. */
export const CMD_RESET_ACTIVE_PANEL = 'cmd.reset_active_panel';

/** Open drawer and switch to Basic panel (Cmd+U / Ctrl+U). */
export const CMD_OPEN_BASIC = 'cmd.open_basic';

/** Open drawer and switch to Curves panel (Cmd+M / Ctrl+M). */
export const CMD_OPEN_CURVES = 'cmd.open_curves';

/** Open drawer and switch to Levels panel (Cmd+L / Ctrl+L). */
export const CMD_OPEN_LEVELS = 'cmd.open_levels';

/** Open drawer and switch to Color Balance panel (Cmd+B / Ctrl+B). */
export const CMD_OPEN_COLOR_BALANCE = 'cmd.open_color_balance';

/** Open drawer and switch to Channel Mixer panel (Cmd+Shift+X / Ctrl+Shift+X). */
export const CMD_OPEN_MIXER = 'cmd.open_mixer';

/** Open drawer and switch to the HSL colour-band mixer panel. */
export const CMD_OPEN_HSL = 'cmd.open_hsl';

// ─── HSL bands commands ───────────────────────────────────────────────
//
// Same shape as Curves / Levels / Channel-Mixer / Color-Balance:
// `beginHslBandsEdit` is the undoable checkpoint fired at the start of a
// slider drag OR a TAT canvas press; `updateHslBands` is the non-undoable
// state writer coalesced across the gesture; `fastUpdateHslBands` is the
// volatile-buffer drag path the TAT overlay uses so canvas drags render
// without a Redux dispatch per pointermove (the exact drag-end write plus
// the shared commit command land the final value).

/** Snapshot current layer state before an HSL-bands-edit gesture starts. */
export const CMD_BEGIN_HSL_BANDS_EDIT = 'cmd.begin_hsl_bands_edit';

/**
 * Patch ONE band's trio of the `hsl` grade arm. Payload:
 * `{ band: HslBandName; patch: HslBandTrio }`. Non-undoable — the gesture's
 * `CMD_BEGIN_HSL_BANDS_EDIT` checkpoint owns the undo step.
 */
export const CMD_UPDATE_HSL_BANDS = 'cmd.update_hsl_bands';

/**
 * Fast-track HSL band write: park the merged band trio on the volatile
 * buffer so the canvas renders live during a TAT drag WITHOUT a Redux
 * dispatch / React re-render per pointermove. Payload:
 * `{ patch: HslBandWritePayload; exact?: boolean }`. Non-undoable — the
 * gesture checkpoint plus the shared commit command land the final value.
 */
export const CMD_FAST_UPDATE_HSL_BANDS = 'cmd.fast_update_hsl_bands';

/** Open the global Settings panel focused on this drawer's settings tab. */
export const CMD_OPEN_SETTINGS = 'cmd.open_settings';

// ─── Curves commands ──────────────────────────────────────────────────
//
// `beginCurvesEdit` is the Undo checkpoint (undoable command with empty body,
// following the AdjustmentDrawer pattern). The write commands
// (`updateChannelCurve` / `addCurvePoint` / `removeCurvePoint`) are non-undoable
// so a drag's `pointermove` train coalesces into a single history step at
// `pointerup` (gesture-based coalescing).

/** Snapshot current layer state before a curve-edit gesture starts. */
export const CMD_BEGIN_CURVES_EDIT = 'cmd.begin_curves_edit';

/** Replace all points of a single channel's curve. Payload: `{channel, points}`. */
export const CMD_UPDATE_CHANNEL_CURVE = 'cmd.update_channel_curve';

/** Insert a control point on a channel curve. Payload: `{channel, x, y}` (all 0..1). */
export const CMD_ADD_CURVE_POINT = 'cmd.add_curve_point';

/** Remove an interior control point. Payload: `{channel, index}`. Endpoints protected. */
export const CMD_REMOVE_CURVE_POINT = 'cmd.remove_curve_point';

// ─── Levels commands ──────────────────────────────────────────────────
//
// Same pattern as Curves: `beginLevelsEdit` is the undoable checkpoint (empty
// body), `updateLevels` is the non-undoable state writer coalesced by
// `useDragEditGesture()`, and `autoLevels` is a one-shot convenience command
// that internally begins its own gesture (single history step).

/** Snapshot current layer state before a levels-edit gesture starts. */
export const CMD_BEGIN_LEVELS_EDIT = 'cmd.begin_levels_edit';

/** Patch `layer.levels`. Payload: `{ patch: Partial<LevelsState> }`. Non-undoable. */
export const CMD_UPDATE_LEVELS = 'cmd.update_levels';

/**
 * Auto-Levels: compute inputBlack/inputWhite from the layer's own histogram
 * (0.1 / 99.9 percentile — Photoshop convention) and atomically write both.
 * Undoable; gamma & output range are preserved.
 * Payload: `{ inputBlack: number; inputWhite: number }` (values computed by
 * the panel, which already owns the histogram).
 */
export const CMD_AUTO_LEVELS = 'cmd.auto_levels';

// ─── Channel Mixer commands ───────────────────────────────────────────
//
// Same shape as Curves / Levels: `beginChannelMixEdit` is the undoable
// checkpoint fired by `useDragEditGesture()` at the start of a drag;
// `updateChannelMix` is the non-undoable state writer coalesced across the
// gesture; and `applyChannelMixPreset` is a one-shot undoable command that
// atomically writes a preset matrix (single Undo step per preset switch).

/** Snapshot current layer state before a channel-mix-edit gesture starts. */
export const CMD_BEGIN_CHANNEL_MIX_EDIT = 'cmd.begin_channel_mix_edit';

/** Patch `layer.channelMix`. Payload: `{ patch: ChannelMixPatch }`. Non-undoable. */
export const CMD_UPDATE_CHANNEL_MIX = 'cmd.update_channel_mix';

/** Atomically write a built-in channel-mix preset. Payload: `{ presetId }`. Undoable. */
export const CMD_APPLY_CHANNEL_MIX_PRESET = 'cmd.apply_channel_mix_preset';

// ─── Basic Adjustments commands (migrated from AdjustmentDrawer) ───
//
// Mirrors the Curves / Levels / Channel-Mixer shape: `beginAdjustmentsEdit`
// is the undoable checkpoint (empty body — fires purely so the TimeTraveler
// records a snapshot before mutation), and `updateAdjustments` is the
// non-undoable state writer coalesced across the drag by
// `useDragEditGesture(beginAdjustmentsEditCmd)`. Numeric-field commits use the
// `commitAtomic()` mini-gesture pattern to bookend a single undo step per
// keyboard commit.
//
// Design note: we do NOT preserve the old AdjustmentDrawer's per-property
// commands (`updateBrightness / updateContrast / …`) because a `git grep`
// audit showed zero external consumers, so they merge into one
// `updateAdjustments({ patch })`. If a future integration
// needs the granular ids, we can add thin forwarders here without breaking
// the state pipeline.

/** Snapshot current layer state before an adjustments-edit gesture starts. */
export const CMD_BEGIN_ADJUSTMENTS_EDIT = 'cmd.begin_adjustments_edit';

/** Patch `layer.adjustments`. Payload: `{ patch: AdjustmentsPatch }`. Non-undoable. */
export const CMD_UPDATE_ADJUSTMENTS = 'cmd.update_adjustments';

/**
 * Fast-track adjustments write: park the merged `adjustments` on the
 * volatile buffer so the canvas renders live WITHOUT a Redux dispatch / React
 * re-render per pointermove. Payload: `{ patch: AdjustmentsPatch }`.
 * Non-undoable — `CMD_COMMIT_ADJUSTMENTS` lands the final value.
 */
export const CMD_FAST_UPDATE_ADJUSTMENTS = 'cmd.fast_update_adjustments';

/**
 * Land the fast-tracked adjustments draft into Redux (one UPDATE_LAYER with the
 * final merged value). Called at gesture end. Non-undoable — the
 * `CMD_BEGIN_ADJUSTMENTS_EDIT` checkpoint owns the undo step.
 */
export const CMD_COMMIT_ADJUSTMENTS = 'cmd.commit_adjustments';

/**
 * Fast-track Edge Feather drag write (dual-write): parks BOTH sides of the
 * complementary pair on the volatile buffer in ONE dispatch — the fragment's
 * routed carrier patch AND the source hole's `vectorMasks` feather — so both
 * edges update in the SAME mergeFrameSnapshot tick (the motion seam between
 * fragment preview and lagging hole becomes structurally impossible).
 * Payload: `{ radius: number }`. Non-undoable — `CMD_COMMIT_EDGE_FEATHER` lands.
 */
export const CMD_FAST_UPDATE_EDGE_FEATHER = 'cmd.fast_update_edge_feather';

/**
 * Land the fast-tracked Edge Feather drafts (fragment + source hole) into
 * Redux via one batched flush. Called at gesture end. Non-undoable.
 */
export const CMD_COMMIT_EDGE_FEATHER = 'cmd.commit_edge_feather';

/**
 * Route an Edge Feather edit to the layer's actual edge carrier. Payload:
 * `{ radius: number; cascade?: boolean }`. Non-undoable — the slider gesture's
 * `CMD_BEGIN_ADJUSTMENTS_EDIT` checkpoint is what makes the whole drag one undo
 * step. Routing (see `LayerFactory.resolveLayerEdgeType`): logical fragment → visibleShape
 * re-pad; vector-mask layer → mask `feather` fields; otherwise →
 * `adjustments.edgeFeather` (the `alphaFeather` filter).
 */
export const CMD_SET_EDGE_FEATHER = 'cmd.set_edge_feather';

// ─── Color Balance commands ───────────────────────────────────────────
//
// Same shape as Curves / Levels / Channel-Mixer: `beginColorBalanceEdit` is
// the undoable checkpoint fired by `useDragEditGesture()` at the start of a
// drag; `updateColorBalance` is the non-undoable state writer coalesced
// across the gesture.

/** Snapshot current layer state before a color-balance-edit gesture starts. */
export const CMD_BEGIN_COLOR_BALANCE_EDIT = 'cmd.begin_color_balance_edit';

/** Patch `layer.colorBalance`. Payload: `{ patch: ColorBalancePatch }`. Non-undoable. */
export const CMD_UPDATE_COLOR_BALANCE = 'cmd.update_color_balance';



// ─── Types ─────────────────────────────────────────────────────────────────────



/**
 * Which sub-panel is currently visible in the AdjustmentDrawer body.
 *
 * The `'basic'` tool extended the union — the merged AdjustmentDrawer
 * (brightness / contrast / saturation / hueRotate / blur sliders). It is
 * intentionally listed FIRST because Photoshop / Lightroom convention is to
 * expose the entry-level adjustments before Curves/Levels/Mixer, and we
 * default new documents to it via `DEFAULT_GRADING_TOOL` below.
 *
 * The `'presets'` tool is the one-click preset wall (14 built-in looks in a
 * 2-column thumbnail grid). It leads the union because it is the DEFAULT
 * (see `DEFAULT_GRADING_TOOL` below): amateur users open the drawer and see
 * the preset grid first, then dive into the manual panels when they want
 * pixel-precise control.
 *
 * Backwards-compatibility note: `pluginConfig.lastGradingTool` may hold a
 * legacy value of `'curves' | 'levels' | 'mixer'` from before `'basic'`
 * shipped; those values remain part of the union so persisted preferences
 * continue to round-trip without needing a migration. The retired
 * `'filters'` value (the pixel-filter panel moved to its own FiltersDrawer)
 * is NOT part of the union — a stale persisted `'filters'` degrades to the
 * default panel through `resolveActiveGradingTool`'s fallback chain.
 */
/**
 * Ordered grading tools — THE single source of truth: the `GradingTool`
 * union derives from this array, and `resolveActiveGradingTool` validates
 * persisted/session tool values against this same list, so retiring a tool
 * shrinks the whitelist automatically.
 */
export const GRADING_TOOLS = [
  'presets',
  'basic',
  'curves',
  'levels',
  'mixer',
  'colorBalance',
  'hsl',
] as const;

/** The adjustment drawer's tool surface (derived). */
export type GradingTool = (typeof GRADING_TOOLS)[number];

// ─── Grade preset commands ───────────────────────────────────────────
//
// One preset click = one undo step: the panel bookends the write with the
// shared `beginAdjustmentsEdit` checkpoint, so `applyGradePreset` itself is
// NON-undoable (same gesture-coalescing contract as every other write).
// `updateGradePreset` re-writes the same preset at a new strength during the
// strength-slider drag — also non-undoable, covered by the same checkpoint.

/** Atomically write a built-in grade preset. Payload: `{ presetId, strength }` where `strength` is the interpolation parameter t in [0, 1] (panels convert their percent sliders). */
export const CMD_APPLY_GRADE_PRESET = 'cmd.apply_grade_preset';

/** Re-write the current preset at a new strength (drag path). Payload: `{ presetId, strength }` with `strength` as t in [0, 1]. */
export const CMD_UPDATE_GRADE_PRESET = 'cmd.update_grade_preset';


/** Which per-channel curve is being edited inside the Curves panel. */
export type CurveChannel = 'rgb' | 'red' | 'green' | 'blue';

/**
 * Which output channel the Channel Mixer panel is currently editing.
 *
 * NOTE: unlike `CurveChannel`, there is no `'rgb'` master here — Channel Mixer
 * is a strict 3x3 matrix operator, each output channel is edited
 * independently. The `monochrome` toggle on `ChannelMixState` (see below)
 * mirrors the same row into all three outputs at write time, but the "which
 * row are we editing" UI concept remains R / G / B.
 */
export type ChannelMixOutput = 'red' | 'green' | 'blue';

/**
 * Built-in Channel Mixer presets. `'none'` is the reset-to-identity choice
 * (equivalent to `resetActivePanel` from the Mixer's perspective and is what
 * the dropdown highlights when the current mix has been reset).
 *
 * The four B&W variants + Sepia + CrossProcess + PhotoNegative are the same
 * pre-baked matrices Photoshop ships in its Channel Mixer dropdown. See
 * `CHANNEL_MIX_PRESETS` below for the actual coefficients.
 */
export type ChannelMixPresetId =
  | 'none'
  | 'bwRed'
  | 'bwGreen'
  | 'bwBlue'
  | 'sepia'
  | 'crossProcess'
  | 'photoNegative';


/** Signal value type (never null — unlike CraftDrawer, we always have one tool selected). */
export type ActiveGradingTool = GradingTool;

/**
 * Default sub-panel when the plugin first mounts.
 *
 * `'presets'` (the one-click preset wall) is the entry surface: amateur users
 * open the drawer to make a photo look better with ONE click, so the preset
 * grid fronts the drawer. Manual panels (basic/curves/levels/...) remain one
 * header-icon away for pixel-precise tonal control. Once the user picks any
 * other sub-panel, `lastGradingTool` remembers it across reloads.
 */
export const DEFAULT_GRADING_TOOL: GradingTool = 'presets';


/**
 * Plugin-local pluginConfig storage.
 *
 * Persisted user preferences for the drawer (via `pluginConfig`). Actual
 * grading state lives on the Layer (`layer.curves / .levels / .channelMix`),
 * NOT here.
 */
export interface AdjustmentDrawerConfig {
  /**
   * Last sub-panel explicitly selected by the user. Persists via `pluginConfig`
   * so reloads land back on whichever panel the user was last using (first
   * open defaults to `DEFAULT_GRADING_TOOL`).
   */
  lastGradingTool?: ActiveGradingTool;
  /**
   * User-saved grade presets ("save current look"). Persists via
   * `pluginConfig` so saved looks survive editor reloads. Capped at
   * `CUSTOM_GRADE_PRESET_CAP` entries (oldest evicted first).
   *
   * Legacy name kept for stored-config compatibility; the presets are
   * grade presets.
   */
  customFilterPresets?: GradePreset[];
}

/**
 * Single source of truth for resolving the currently visible grading panel.
 *
 * Explicit session signal wins first, then the persisted `lastGradingTool`
 * from `pluginConfig`, and finally `DEFAULT_GRADING_TOOL` (`'presets'`) on a
 * fresh session. A persisted value outside the current union (e.g. the
 * retired `'filters'` from before the panel moved to the FiltersDrawer) is
 * not a valid tool — it degrades to the default instead of resolving to a
 * panel this drawer no longer renders. Shared by both `useAdjustmentDrawer`
 * and `resetActivePanel`.
 */
export function resolveActiveGradingTool(
  signalTool: ActiveGradingTool | null | undefined,
  config: AdjustmentDrawerConfig | undefined,
): ActiveGradingTool {
  const persisted = config?.lastGradingTool;
  if (signalTool && GRADING_TOOLS.includes(signalTool)) return signalTool;
  if (persisted && GRADING_TOOLS.includes(persisted)) return persisted;
  return DEFAULT_GRADING_TOOL;
}


// ─── Default Grading States ────────────────────────────────────────────────────
//
// These "identity" values match the semantics used by `filters/lut.ts` and
// `normalizeDescriptors.ts::hasAdvancedFilters()`. Writing any of these to
// `layer.curves / .levels / .channelMix` is a no-op as far as the render
// pipeline is concerned (short-circuited by `hasAdvancedFilters()`), so panels
// can safely populate the layer field on first user interaction without
// spawning a worker roundtrip until the user actually deviates from identity.

/** Identity curve: straight line from (0,0) to (1,1) — no tone change. */
export const IDENTITY_CURVE_POINTS: [number, number][] = [
  [0, 0],
  [1, 1],
];

export const DEFAULT_CURVES_STATE: CurvesState = {
  rgb: [...IDENTITY_CURVE_POINTS.map(p => [...p] as [number, number])],
};

/** Identity levels: full range in → full range out, gamma 1.0. */
export const DEFAULT_LEVELS_STATE: LevelsState = {
  inputBlack: 0,
  inputWhite: 255,
  gamma: 1.0,
  outputBlack: 0,
  outputWhite: 255,
};

/** Identity channel mix: R←R, G←G, B←B, zero offset. */
export const DEFAULT_CHANNEL_MIX_STATE: ChannelMixState = {
  red: [1, 0, 0],
  green: [0, 1, 0],
  blue: [0, 0, 1],
  constant: [0, 0, 0],
};

/**
 * Identity adjustments (migrated from AdjustmentDrawer):
 * - brightness / contrast / saturation are Photoshop-style percentages where
 *   `100` means "no change" (matches the `ctx.filter` CSS convention),
 * - `hueRotate` at 0° is the identity rotation,
 * - `blur` at 0px is the identity kernel.
 *
 * Writing this exact record to `layer.adjustments` is equivalent to clearing
 * the field — the painter's `getAdjustmentsData()` (see backends/canvas2d/
 * painter.ts) returns `'none'` when all five values equal their identity,
 * so no `ctx.filter` string is applied. The Basic panel's reset therefore
 * writes `undefined` instead (single source of truth: no adjustments record
 * on the layer at all), matching how Curves/Levels/ChannelMix panels reset.
 */
export const DEFAULT_ADJUSTMENTS_STATE: AdjustmentState = {
  brightness: 100,
  contrast: 100,
  saturation: 100,
  hueRotate: 0,
  blur: 0,
};

/** Identity color balance: all three tone regions at zero offset, luminosity preserved. */
export const DEFAULT_COLOR_BALANCE_STATE: ColorBalanceState = {
  shadows: [0, 0, 0],
  midtones: [0, 0, 0],
  highlights: [0, 0, 0],
  preserveLuminosity: true,
};

/**
 * Identity HSL bands: an EMPTY record. The state is sparse by contract
 * (`HslBandsState` — absent band = all-zero trio, absent trio member = 0),
 * so the identity value is not "all bands zeroed" but "no band key at all":
 * a layer that never touched the mixer keeps its serialized state
 * byte-identical, and the first band write appends exactly the one band it
 * touched. Exported for the same reason as `DEFAULT_CHANNEL_MIX_STATE`: the
 * update command needs a fallback so a fresh layer's first tweak produces a
 * fully-formed merge base.
 */
export const DEFAULT_HSL_BANDS_STATE: HslBandsState = {};


// ─── Channel Mixer presets ────────────────────────────────────────────────────
//
// The matrices below match Photoshop's dropdown presets — sourced from Adobe's
// own documentation of the Channel Mixer's built-in "Preset" menu. Each entry
// is a fully-formed `ChannelMixState` (all three rows explicit, `constant`
// zero unless the preset intentionally biases the tone). Applying a preset
// is a single undoable command (`applyChannelMixPreset`); the panel does NOT
// merge these into the existing state — a preset switch is a wholesale
// replacement, matching Photoshop's behaviour.
//
// The three B&W presets all set `red = green = blue = <row>` because that is
// exactly what a "monochrome mixer" does: same weighted sum written to every
// output channel. `constant` is `[0,0,0]` for these because the classic B&W
// weight rows already sum to 1.0 (no brightness drift). Sepia biases the
// green / blue output rows down to warm the mid-tones; Cross-Process bends
// R↔B for that cyan-magenta look; Photo Negative just inverts the identity.

/** Display label for a `ChannelMixPresetId` (used in the panel's dropdown). */
export const CHANNEL_MIX_PRESET_LABELS: Record<ChannelMixPresetId, string> = {
  none: 'None',
  bwRed: 'B&W: Red Filter',
  bwGreen: 'B&W: Green Filter',
  bwBlue: 'B&W: Blue Filter',
  sepia: 'Sepia',
  crossProcess: 'Cross Process',
  photoNegative: 'Photo Negative',
};

/**
 * Preset matrices. `'none'` maps to identity — used by the panel when the
 * user picks "None" from the dropdown; the command layer treats it the same
 * as clearing `layer.channelMix` (so `hasAdvancedFilters()` short-circuits).
 *
 * The Rec.601 luminance weights (0.299 / 0.587 / 0.114) drive the "B&W:
 * <color> Filter" family: swapping *which* input channel gets the dominant
 * weight simulates the effect of shooting through a physical colored filter
 * on B&W film. Cross-Process uses a classic 1970s "swap red/blue with a
 * green pump" recipe; Sepia's constant offset warms the whole image toward
 * antique-photo tones.
 */
export const CHANNEL_MIX_PRESETS: Record<ChannelMixPresetId, ChannelMixState> = {
  none: {
    red: [1, 0, 0],
    green: [0, 1, 0],
    blue: [0, 0, 1],
    constant: [0, 0, 0],
  },
  // "B&W: Red Filter" — Photoshop's default B&W preset. Bright reds (skin,
  // brick, sunset) render lighter; blues (sky) darken dramatically.
  bwRed: {
    red: [1, 0, 0],
    green: [1, 0, 0],
    blue: [1, 0, 0],
    constant: [0, 0, 0],
  },
  // "B&W: Green Filter" — foliage / grass pops; skin tones soften.
  bwGreen: {
    red: [0, 1, 0],
    green: [0, 1, 0],
    blue: [0, 1, 0],
    constant: [0, 0, 0],
  },
  // "B&W: Blue Filter" — dramatic skies, deep contrast in cloud cover.
  bwBlue: {
    red: [0, 0, 1],
    green: [0, 0, 1],
    blue: [0, 0, 1],
    constant: [0, 0, 0],
  },
  // Sepia — Rec.601 luminance in R, warm-shifted for G/B via reduced green
  // and blue transmission plus a mild warm constant offset in R & G.
  sepia: {
    red: [0.393, 0.769, 0.189],
    green: [0.349, 0.686, 0.168],
    blue: [0.272, 0.534, 0.131],
    constant: [0, 0, 0],
  },
  // Cross Process — 1970s film-emulation look: pushes reds up in the red
  // output and slightly desaturates by pulling from all three channels, with
  // a green-magenta imbalance familiar from process-shift photos.
  crossProcess: {
    red: [1.15, -0.10, 0],
    green: [-0.05, 1.10, 0],
    blue: [0.05, -0.10, 1.20],
    constant: [0, 0, 0],
  },
  // Photo Negative — each channel becomes its algebraic complement. Constant
  // 1.0 shifts the whole thing back into [0,1] so this reads as a proper
  // "invert" without needing a separate `mode: negate` flag.
  photoNegative: {
    red: [-1, 0, 0],
    green: [0, -1, 0],
    blue: [0, 0, -1],
    constant: [1, 1, 1],
  },
};

/** Ordered ID list — used by the panel to render the dropdown in a fixed order. */
export const CHANNEL_MIX_PRESET_ORDER: ChannelMixPresetId[] = [
  'none',
  'bwRed',
  'bwGreen',
  'bwBlue',
  'sepia',
  'crossProcess',
  'photoNegative',
];

