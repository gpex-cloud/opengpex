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
 * BrushOverlay Plugin Protocols
 *
 * Constants + typed facade for the vector BRUSH overlay — the vector
 * spine's `renderer: 'stroke'` tool.
 */

export const PLUGIN_ID = 'overlays.brush_overlay';
export const PLUGIN_AUTHOR = 'opengpex';

// ─── Signal IDs ────────────────────────────────────────────────────────────────

/** Whether a brush stroke is currently being drawn (boolean). */
export const SIGNAL_DRAWING_STROKE = 'signal.drawing_stroke';

// ─── Command IDs ───────────────────────────────────────────────────────────────

/**
 * Places the in-progress stroke's own layer above the active layer, converting
 * it to the strokes collection schema. Undoable — this IS the gesture's only
 * checkpoint (taken at the first drawable sample; the rest of the trajectory
 * rides the silent volatile track onto the same layer, so undo removes exactly
 * the one stroke layer).
 */
export const CMD_PLACE = 'cmd.place';

// ─── Internal UID Constants ──────────────────────────────────────────────────────

/** Internal command UID: place a stroke layer. */
export const _CMD_PLACE_UID = `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${CMD_PLACE}`;

// ─── Gesture-transient keys ─────────────────────────────────────────────────────

/**
 * The gesture tunables (sampling thresholds, velocity dynamics, taper
 * constants, the initial pen-pressure fallback) moved to
 * `core/brush/strokeSampling` when the sampling vocabulary became the shared
 * core session behind both brush engines; import them from there.
 */

/**
 * Transient key carrying live stabilizer pull-string coordinates for the
 * overlay guide (the rope point chases the pointer while dragging; the guide
 * shows that lag so the slack radius feels intentional instead of broken).
 */
export const BRUSH_STABILIZER_GUIDE_KEY = 'brush:stabilizerGuide';

/** Payload of {@link BRUSH_STABILIZER_GUIDE_KEY} (canvas coordinates). */
export interface BrushStabilizerGuide {
  readonly pointerCanvas: { readonly x: number; readonly y: number };
  readonly ropeCanvas: { readonly x: number; readonly y: number };
}

/**
 * Reads the live stabilizer pull-string payload carried by
 * BRUSH_STABILIZER_GUIDE_KEY, or undefined when no guide is in flight (or
 * the payload is malformed — a throttled fast-track write must never crash
 * the 60Hz overlay tick). Returns the ORIGINAL stored reference — never a
 * clone — so identity-keyed fast-sync consumers keep working unchanged.
 */
export function brushStabilizerGuideOf(
  transient: Record<string, unknown> | undefined,
): BrushStabilizerGuide | undefined {
  const t = transient?.[BRUSH_STABILIZER_GUIDE_KEY] as Partial<BrushStabilizerGuide> | undefined;
  if (!t || typeof t !== 'object'
    || !t.pointerCanvas
    || typeof t.pointerCanvas.x !== 'number' || typeof t.pointerCanvas.y !== 'number'
    || !t.ropeCanvas
    || typeof t.ropeCanvas.x !== 'number' || typeof t.ropeCanvas.y !== 'number') return undefined;
  return t as BrushStabilizerGuide;
}

// ─── Scoped Plugin Config ───────────────────────────────────────────────────────

/**
 * BrushOverlayConfig: Scoped brush and eraser panel preferences stored under
 * `BrushOverlayAPI.configKey` (`opengpex.overlays.brush_overlay`).
 *
 * Shared by BrushOverlay and EraserOverlay (including restore mode). Every
 * field is optional so `initialConfig: {}` can distinguish an unmigrated empty
 * slice from user-chosen values during the one-time legacy CraftDrawer migration.
 */
export interface BrushOverlayConfig {
  brushSize?: number;
  brushOpacity?: number;
  /**
   * Per-stamp ink fraction slider (1..100, same scale as Opacity): dab-engine
   * brushes multiply every stamp's alpha by flow/100 and overlapping stamps
   * rebuild ink through source-over accumulation. Omitted defaults to 100
   * (full per-stamp ink). Only consumed by the brush posture's dab path; the
   * eraser's stamp engine has no flow lane.
   */
  brushFlow?: number;
  /**
   * Dab wet edges toggle: the shader remodulates each stamp's coverage by its
   * own screen-space rate of change, so the stroke rim deposits enhanced and
   * the interior attenuated (watercolor-style darker edges). Omitted defaults
   * to off. Only consumed by the brush posture's dab path, like `brushFlow`.
   */
  brushWetEdges?: boolean;
  brushHardness?: number;
  /**
   * Brush edge anti-aliasing toggle, two-way bound to `brushHardness`.
   * `false` freezes `antiAliased: false` into committed strokes for a binary
   * pixel-pencil edge. Omitted defaults to true.
   */
  brushAntiAliased?: boolean;
  /**
   * Eraser edge anti-aliasing toggle, two-way bound to `brushHardness`.
   * `false` routes `hard: true` into the eraser's BitmapMask for a binary
   * pencil-eraser edge. Omitted defaults to true.
   */
  eraserAntiAliased?: boolean;
  /** Rope-model stabilizer slack in screen px (0 = off, 100 = steady). */
  brushStabilizer?: number;
  /** Pen pressure to per-point ink opacity dynamics toggle. */
  brushPressureOpacity?: boolean;
  /** Legacy merged stroke taper percentage (0..100). */
  brushTaper?: number;
  /** Stroke entry taper percentage (0..100). */
  brushTaperStart?: number;
  /** Stroke exit taper percentage (0..100). */
  brushTaperEnd?: number;
  /** Fast-thin / slow-thick velocity dynamics toggle. */
  brushVelocity?: boolean;
  /** Tip shape roundness percentage (5..100, 100 = round). */
  brushTipRoundness?: number;
  /** Tip shape fixed angle in degrees (0..180). */
  brushTipAngleDeg?: number;
  /** Tangent-follow toggle for texture-stamp (dab) tips. */
  brushTipFollow?: boolean;
  /** Dab size jitter amplitude percentage (0..100). */
  brushSizeJitter?: number;
  /** Dab angle jitter amplitude in degrees (0..90). */
  brushAngleJitter?: number;
  /** Dab scatter amplitude percentage (0..100). */
  brushScatter?: number;
  /**
   * Dab texture-combine carve depth percentage (0..100, omitted/0 = off): the
   * shader multiplies each stamp's post-wet-edges coverage by
   * mix(1 - depth, 1, pattern) against the fixed builtin pattern tile.
   * Omitted defaults to off — the exact byte-identity baseline. Only consumed
   * by the brush posture's dab path, like `brushFlow`.
   */
  brushTextureDepth?: number;
  /**
   * Dab texture-combine repeat scale percentage (10..400, omitted = 100): the
   * pattern tiles 100/scale times across each stamp (100 = one full tile per
   * stamp, 200 = a 2x2 tiling). Only consumed when `brushTextureDepth` > 0.
   */
  brushTextureScale?: number;
  /**
   * Dab noise-dissolve percentage (0..100, omitted/0 = off): the shader
   * dissolves each stamp's coverage per pixel — pixels below a threshold
   * hash lane (the noise fraction of them) multiply their coverage by a
   * residual-depth hash lane, giving the salt-and-pepper grain. Omitted
   * defaults to off — the exact byte-identity baseline. Only consumed by the
   * brush posture's dab path, like `brushFlow`.
   */
  brushNoise?: number;
  /**
   * Dab pressure-transfer strength for the per-stamp FLOW lane (0..100,
   * omitted/0 = off): each stamp's ink is additionally scaled by
   * mix(1, p, transferFlow/100) with `p` the RAW pen pressure interpolated
   * per stamp — independent of the `brushPressureOpacity` toggle. Omitted
   * defaults to off — the exact byte-identity baseline. Only consumed by the
   * brush posture's dab path, like `brushFlow`.
   */
  brushTransferFlow?: number;
  /**
   * Dab pressure-transfer strength for the per-stamp OPACITY lane (0..100,
   * omitted/0 = off): the second independent dial beside
   * `brushTransferFlow`, same mix model. Omitted defaults to off. Only
   * consumed by the brush posture's dab path, like `brushFlow`.
   */
  brushTransferOpacity?: number;
  /**
   * Dab color-dynamics hue jitter percentage (0..100, omitted/0 = off):
   * every stamp's hue rotates by up to this fraction of a full turn, hashed
   * deterministically from the stamp's stream index in the shader. Omitted
   * defaults to off — the exact byte-identity baseline. Only consumed by the
   * brush posture's dab path, like `brushFlow`.
   */
  brushColorJitterHue?: number;
  /**
   * Dab color-dynamics saturation jitter percentage (0..100, omitted/0 =
   * off): every stamp's saturation shifts additively inside 0..1 by up to
   * this fraction. Omitted defaults to off. Only consumed by the brush
   * posture's dab path, like `brushFlow`.
   */
  brushColorJitterSat?: number;
  /**
   * Dab color-dynamics brightness jitter percentage (0..100, omitted/0 =
   * off): every stamp's brightness scales multiplicatively by up to this
   * fraction (over-bright values ride the float pipeline to the downstream
   * encode clamp). Omitted defaults to off. Only consumed by the brush
   * posture's dab path, like `brushFlow`.
   */
  brushColorJitterBri?: number;
}

// ─── Cross-Plugin Typed Facade ──────────────────────────────────────────────────

/**
 * BrushOverlayAPI: structured cross-plugin facade for external consumers.
 */
export const BrushOverlayAPI = {
  signals: {
    /** Whether a brush stroke drag is currently in progress. */
    drawingStroke: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${SIGNAL_DRAWING_STROKE}` as const,
  },
  /** pluginConfig storage key */
  configKey: `${PLUGIN_AUTHOR}.${PLUGIN_ID}` as const,
} as const;
