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
 * RetouchOverlay Plugin Protocols
 *
 * Constants, scoped config contract, and typed cross-plugin facade for the
 * retouch overlay plugin (Heal / Clone / Mosaic / Blur / Sharpen).
 */

import type { DodgeBurnRange, SpongeMode } from '@opengpex/editor/core/types';
import type { RetouchMode } from './stroke/types';

export const PLUGIN_ID = 'overlays.retouch_overlay';
export const PLUGIN_AUTHOR = 'opengpex';

// ─── Signal IDs ────────────────────────────────────────────────────────────────

/**
 * The filter instance the user jumped to from the layers drawer's filter
 * list. Payload: `{ layerId, instanceId, nonce }` — named after what it
 * CARRIES (the filter instance to activate), matching the
 * `signal.active_effect_instance` precedent. The nonce lets a consumer tell
 * a fresh jump apart from a stale signal left in persisted interaction
 * state. The jump never creates or resurrects the instance — it only
 * records the selection; the panel's existing tail-resolution stays the
 * sole dial owner.
 */
export const SIGNAL_ACTIVE_FILTER_INSTANCE = 'signal.active_filter_instance';

// ─── Command IDs ───────────────────────────────────────────────────────────────

/** Retouch sub-mode cycling (Tab / Shift+Tab while the retouch tool is active). */
export const CMD_CYCLE_RETOUCH_MODE_FORWARD = 'cmd.cycle_retouch_mode_forward';
export const CMD_CYCLE_RETOUCH_MODE_BACKWARD = 'cmd.cycle_retouch_mode_backward';

// ─── Scoped Plugin Config ──────────────────────────────────────────────────────

/** Size preset keys shared across the five retouch sub-modes. */
export type RetouchSizePreset = 'XS' | 'S' | 'M' | 'L' | 'XL';

/**
 * Layer sampling range for retouch capture:
 *   - `'up-to'`: current layer and all visible layers below it (default).
 *   - `'only'`:  current layer isolated on transparent edges.
 */
export type RetouchSampleScope = 'up-to' | 'only';

/** Persisted per-frame clone source entry (anchor + aligned stroke origin). */
export interface RetouchCloneSourceEntry {
  anchor: { x: number; y: number };
  origin: { x: number; y: number } | null;
}

/**
 * RetouchOverlayConfig: Scoped retouch tool preferences stored under
 * `RetouchOverlayAPI.configKey` (`opengpex.overlays.retouch_overlay`).
 *
 * Every field is optional so `initialConfig: {}` distinguishes an unmigrated
 * empty slice from user-chosen values during the one-time legacy CraftDrawer
 * migration.
 */
export interface RetouchOverlayConfig {
  /** Retouch brush size preset (XS / S / M / L / XL). */
  retouchSizePreset?: RetouchSizePreset;
  /** Active retouch sub-mode (mosaic / heal / blur / sharpen / clone). */
  retouchToolMode?: RetouchMode;
  /**
   * Blur Gaussian sigma in canvas pixels (1..20; kernel reach = ceil(3σ)) for
   * blur stamps. Sharpen carries no user radius (fixed internal sigma).
   * Legacy stored values were DIAMETER semantics; `retouchRadiusUnit`
   * distinguishes unmigrated (diameter) from migrated (sigma) values.
   */
  retouchBlurRadius?: number;
  /**
   * Unit marker for `retouchBlurRadius`: 'sigma' = migrated σ semantics.
   * Absent = legacy diameter value, converted once on read via
   * σ = round(value / 2).
   */
  retouchRadiusUnit?: 'sigma';
  /** Effect strength (0..100) for blur/sharpen stamps. */
  retouchBlurStrength?: number;
  /** Dodge exposure (0..100%). Default: 25. */
  retouchDodgeExposure?: number;
  /** Dodge tonal band ('shadows' | 'midtones' | 'highlights'). Default: 'midtones'. */
  retouchDodgeRange?: DodgeBurnRange;
  /** Dodge tone protection (luma-scaled + gamut compression). Default: true. */
  retouchDodgeProtectTones?: boolean;
  /** Burn exposure (0..100%). Default: 25. */
  retouchBurnExposure?: number;
  /** Burn tonal band ('shadows' | 'midtones' | 'highlights'). Default: 'midtones'. */
  retouchBurnRange?: DodgeBurnRange;
  /** Burn tone protection (luma-scaled + gamut compression). Default: true. */
  retouchBurnProtectTones?: boolean;
  /** Sponge flow strength (0..100%). Default: 30. */
  retouchSpongeFlow?: number;
  /** Sponge mode ('desaturate' | 'saturate'). Default: 'desaturate'. */
  retouchSpongeMode?: SpongeMode;
  /** Sponge vibrance protection flag. Default: true. */
  retouchSpongeVibrance?: boolean;
  /** Red-eye pupil darkening strength (0..100%). Default: 50. */
  retouchRedEyeDarken?: number;
  /** Red-eye red-dominance detection sensitivity (0..100%). Default: 50. */
  retouchRedEyeSensitivity?: number;
  /**
   * Explicit mosaic block size in px (2..128) — the value the Mosaic tool's
   * Block Size row edits and a cold mosaic stroke seeds. Absent = derived
   * from the active size preset / custom stamp diameter at the preset ratio.
   */
  retouchBlockSize?: number;
  /** Clone edge hardness (0..100, 100 = hard edge). */
  retouchHardness?: number;
  /** Remove Dust detection sensitivity (0..100, heal mode). */
  retouchDustSensitivity?: number;
  /** Custom stamp diameter override in canvas pixels (2..400). */
  retouchStampDiameter?: number;
  /** Per-frame clone sources mirrored from the in-memory clone source registry. */
  retouchCloneSources?: Record<string, RetouchCloneSourceEntry>;
  /** Layer sampling range for retouch capture ('up-to' = Current & Below, 'only' = Current Layer). */
  retouchSampleScope?: RetouchSampleScope;
  /**
   * Brush Tip Parameters section dials — the retouch slot's tip control
   * surface (percent / degree slider scale, finite-checked on read; the two
   * flags are booleans). Every dial mirrors the brush panel row driving the
   * same engine field. A pick backfills the whole set from the picked brush's
   * retouch tuned account entry (falling back to its definition defaults);
   * each dial write also snapshots into the retouch tuned account. An ABSENT
   * key reads as the seed — the account entry's value, else the definition
   * default — so the slider shows what the next stroke will draw. Which rows
   * a definition shows / enables follows its engine route and tip kind (a
   * hidden or greyed dial never reaches the stroke).
   */
  retouchSizeJitter?: number;
  /** Clone tip angle-jitter dial in degrees (0..90). */
  retouchAngleJitter?: number;
  /** Clone tip scatter dial (slider travel 0..100, percent-of-diameter domain 0..400). */
  retouchScatter?: number;
  /** Clone per-stamp ink flow dial (1..100 percent; the tuned snapshot is a 0..1 fraction). */
  retouchFlow?: number;
  /**
   * Stamp spacing dial in percent of the tip diameter (2..200, the engine's
   * stamp-spacing clamp in percent; dab-route definitions only): how far
   * apart consecutive stamps land. The dialed value overrides the tip's
   * authored spacing (a bitmap tip) or the engine's analytic default (an
   * analytic dab tip); absent reads the seed — the retouch account entry's
   * value when it carries one, else the definition's own spacing. The tuned
   * snapshot stores the same percent.
   */
  retouchSpacing?: number;
  /** Head taper dial in percent (0..100; vector-route definitions only). */
  retouchTaperStart?: number;
  /** Tail taper dial in percent (0..100; vector-route definitions only). */
  retouchTaperEnd?: number;
  /** Tip roundness dial in percent (5..100; analytic tips only — greyed for bitmap tips). */
  retouchTipRoundness?: number;
  /** Tip angle dial in degrees (0..180; analytic tips only — greyed for bitmap tips). */
  retouchTipAngleDeg?: number;
  /** Tangent-follow switch (bitmap tips only — hidden for analytic tips). */
  retouchTipFollow?: boolean;
  /** Dab wet-edges switch (dab-route definitions only). */
  retouchWetEdges?: boolean;
  /**
   * Transfer Flow dial in percent (0..100; dab-route definitions only): pen
   * pressure pulls each stamp's ink fraction toward zero by this strength.
   * The tuned snapshot is a 0..1 fraction.
   */
  retouchTransferFlow?: number;
  /**
   * Transfer Opacity dial in percent (0..100; dab-route definitions only):
   * pen pressure caps how far the stroke's accumulated ink may build up. The
   * tuned snapshot is a 0..1 fraction.
   */
  retouchTransferOpacity?: number;
  /** Texture-carve depth dial in percent (0..100; dab-route definitions only). */
  retouchTextureDepth?: number;
  /** Texture repeat-scale dial (slider travel 0..100, percent domain 10..400; dab-route definitions only). */
  retouchTextureScale?: number;
  /** Noise-dissolve dial in percent (0..100; dab-route definitions only). */
  retouchNoise?: number;
}

// ─── Cross-Plugin Constants ────────────────────────────────────────────────────

/** Cross-plugin command UID: cycle active retouch sub-mode forward (Tab). */
export const RETOUCH_OVERLAY_CMD_CYCLE_FORWARD = `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_CYCLE_RETOUCH_MODE_FORWARD}` as const;

/** Cross-plugin command UID: cycle active retouch sub-mode backward (Shift+Tab). */
export const RETOUCH_OVERLAY_CMD_CYCLE_BACKWARD = `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_CYCLE_RETOUCH_MODE_BACKWARD}` as const;

// ─── Cross-Plugin Typed Facade ─────────────────────────────────────────────────

/**
 * RetouchOverlayAPI: Structured cross-plugin facade for external consumers.
 */
export const RetouchOverlayAPI = {
  signals: {
    /**
     * Cross-plugin jump channel from the layers drawer's filter list:
     * `{ layerId, instanceId, nonce }` — the filter row the user clicked.
     */
    activeFilterInstance: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${SIGNAL_ACTIVE_FILTER_INSTANCE}`,
  },
  commands: {
    /** Cycle the active retouch sub-mode forward (Tab while retouch tool is active). */
    cycleRetouchForward: { uid: RETOUCH_OVERLAY_CMD_CYCLE_FORWARD } as {
      uid: string;
      _payload: void;
    },
    /** Cycle the active retouch sub-mode backward (Shift+Tab while retouch tool is active). */
    cycleRetouchBackward: { uid: RETOUCH_OVERLAY_CMD_CYCLE_BACKWARD } as {
      uid: string;
      _payload: void;
    },
  },
  /** pluginConfig storage key (`opengpex.overlays.retouch_overlay`). */
  configKey: `${PLUGIN_AUTHOR}.${PLUGIN_ID}` as const,
} as const;
