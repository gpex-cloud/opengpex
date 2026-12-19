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
 * Mosaic Stroke Session Type Definitions
 *
 * Defines the StrokeSession interface, Worker message types, and related
 * data types for mosaic interaction.
 */

import type { Frame, InteractionEvent, GamutId } from '@opengpex/editor/core/types';

export interface Point2D {
  x: number;
  y: number;
}

// ─── Variant Mode ──────────────────────────────────────────────────────────────

/**
 * Which retouch-family variant the overlay synthesizes under the single
 * mosaic craft button: 'mosaic' pixelates blocks; 'heal' spot-heals stamps
 * from a ring band (A2); 'blur'/'sharpen' run convolution stamps (A5);
 * 'clone' copies pixels from a user-picked source anchor (A4).
 */
export type RetouchMode = 'mosaic' | 'heal' | 'blur' | 'sharpen' | 'clone';

/**
 * Exhaustive whitelist of every session mode (single source of truth). The
 * ORDER is the panel display / Tab-cycle ring order (by usage frequency:
 * heal → clone → mosaic → blur → sharpen).
 */
export const RETOUCH_SESSION_MODES: readonly RetouchMode[] = ['heal', 'clone', 'mosaic', 'blur', 'sharpen'];

/** Default retouch mode when nothing (or an unknown value) is persisted. */
const DEFAULT_RETOUCH_MODE: RetouchMode = 'clone';

/**
 * Normalizes a persisted mode value against the whitelist. Unknown/omitted
 * values fall back to DEFAULT_RETOUCH_MODE ('clone') — the panel hook and the
 * session factory share this single normalization so a stale/partial config
 * can never route a stroke to the wrong kernel (previously each site
 * hand-rolled `=== 'heal' ? … : …`, which silently swallowed any new mode).
 */
export function normalizeRetouchMode(value: unknown): RetouchMode {
  return RETOUCH_SESSION_MODES.includes(value as RetouchMode) ? (value as RetouchMode) : DEFAULT_RETOUCH_MODE;
}

// Per-mode semantics (source tool, layer name, Alt affordance, panel
// ownership) live in the pure descriptor table: `./modes`. This module owns
// ONLY the mode union + normalization and must not import the table back.

// ─── Shared Stamp-Path Parameters ──────────────────────────────────────────────

/**
 * Stamp-path parameters shared by every arc-length-spaced retouch mode
 * (heal/clone today; smudge and friends later). The session feeds these to
 * the ArcLengthFollower; kernels stay geometry-only and never see spacing.
 */
export interface RetouchStampParams {
  /** Stamp (brush) diameter in canvas pixels. */
  brushDiameter: number;
  /**
   * Distance between consecutive stamps as a fraction of the brush diameter
   * (the Photoshop Spacing semantics). The Photoshop default is 0.25.
   */
  spacingRatio: number;
}

/** The family default spacing (PS default): a stamp every 25% of the diameter. */
export const RETOUCH_SPACING_RATIO = 0.25;

/**
 * Spacing for (near-)hard brushes: soft-edge feathering is what hides the
 * tiny union-boundary dip between neighboring stamps (~s²/8r); a hard edge
 * exposes it as scalloping, so hard brushes tighten to 10% of the diameter
 * (dip ≈ 0.005r — sub-pixel at every preset).
 */
export const RETOUCH_HARD_SPACING_RATIO = 0.1;

// ─── Bake Request Types ────────────────────────────────────────────────────────

/**
 * The paint-bake request type is CORE-OWNED (`core/advanced/commands/layer/
 * paint.ts`): the composite/crop/encode pipeline and the commit command moved
 * there so every paint producer shares one byte-identical bake path. The
 * Worker message types live in the engine protocol. This alias keeps the
 * stroke-session vocabulary (`BakeRequest`) pointing at the core contract.
 */
export type { PaintBakePlacement } from '@opengpex/editor/core/layer/services/painting';
import type { PaintBakeRequest as CorePaintBakeRequest } from '@opengpex/editor/core/layer/services/painting';
export type PaintBakeRequest = CorePaintBakeRequest;

export type BakeRequest = PaintBakeRequest;

// ─── GPU Preview Seam Types ────────────────────────────────────────────────────

/** Canvas-space rect in preview pixel coordinates (document pixels, origin 0,0). */
export interface PreviewFlushRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * The preview surface's color identity — the session's SINGLE encoding
 * authority. The session's producer writes pixels into exactly this
 * encoding, and every consumer of the same pixels (the commit path's decode
 * and the GPU preview node's sampling tags) must derive from this
 * declaration instead of hard-coding its own assumption:
 *   • `srgb-trc` — a canvas-producer session: the flush encodes
 *     working-linear buffer pixels into sRGB transfer-curve bytes in
 *     `gamut` chromaticities.
 *   • `linear` — a GPU-accumulator session: the accumulation texture holds
 *     working-gamut linear light directly (`gamut` names the working gamut).
 */
export interface PreviewEncoding {
  trc: 'srgb-trc' | 'linear';
  gamut: GamutId;
}

/**
 * One consumable preview flush: the union dirty rect of every preview flush
 * since the last consume (null when nothing was flushed — e.g. points still
 * buffered behind source readiness), plus the session version the pixels
 * correspond to (the texture upload's dedup version).
 */
export interface PreviewFlush {
  version: number;
  rect: PreviewFlushRect | null;
}

// ─── StrokeSession Interface ───────────────────────────────────────────────────

export interface StrokeSession {
  /**
   * Preview canvas (the live stroke raster) for CANVAS-producer sessions.
   * The retired DOM preview used to read this through `getStrokeBuffer`; it
   * now feeds the GPU volatile preview seam (see `consumePreviewFlush` /
   * `previewEncoding`). GPU-accumulator sessions (the clone GPU path) omit
   * it — their live pixels are already on the GPU under `previewId`.
   */
  readonly previewCanvas?: OffscreenCanvas;
  /**
   * The namespaced preview id of a GPU-accumulator session: its live
   * pixels are a resident engine-side texture registered under this id
   * (the payload's gpu-texture source variant — the render bridge uploads
   * nothing and the engine bumps the texture's epoch per dispatch).
   */
  readonly previewId?: string;
  /** Dirty version counter (incremented on each move draw, for dirty detection) */
  readonly version: number;

  /**
   * The preview canvas' encoding authority (see {@link PreviewEncoding}).
   * Optional: sessions whose live preview reaches the scene through another
   * volatile channel (the masked-filter family's override stream) omit it,
   * and the GPU preview seam skips them.
   */
  readonly previewEncoding?: PreviewEncoding;

  /**
   * Consume the union dirty rect of every preview flush since the last call
   * (see {@link PreviewFlush}). The gesture loop publishes a volatile preview
   * payload from the result after every move/end, so the engine uploads
   * exactly the fresh pixels per frame. Optional for the same reason as
   * `previewEncoding`.
   */
  consumePreviewFlush?(): PreviewFlush;

  /** Start a stroke at the given point */
  begin(point: Point2D, pressure: number): void;
  /** Continue the stroke to a new point */
  move(point: Point2D, pressure: number, e: InteractionEvent): void;
  /** End the stroke, return bake request */
  end(frame: Frame): Promise<BakeRequest | null>;
}
