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
 * renderTickInputs.ts — the per-tick volatile dirty gate, as a pure
 * snapshot-compare helper.
 *
 * Every channel listed here is a per-frame transient the render must react
 * to WITHOUT a new frame/camera reference arriving: gestures write them into
 * the volatile store and keep the Redux frame untouched, so the reference
 * equality on `input.frame` / `input.camera` can never see the change — the
 * diff below is the only thing that makes the preview repaint.
 *
 * The filter-preview layer id belongs in this snapshot so a gesture END that
 * only CLEARS the flag still produces the exact 1:1 release frame: while the
 * flag is set the chain renders at reduced resolution, and on release the
 * only change is the flag flipping back to `undefined` — without this field
 * the canvas would stay parked on the last low-resolution preview frame.
 *
 * NOT part of this comparison (deliberately): the frame and camera
 * references. They are handled by the caller's early-return gate
 * (`input.frame === lastFrame && input.camera === lastCam`) which can skip
 * the whole tick, so folding them here would be redundant — and `needsRender`
 * / canvas-buffer resize are out-of-band dirty intents, not tick inputs, so
 * they stay outside too.
 *
 * @module core/engine/renderTickInputs
 */

/** The resolved per-tick volatile inputs, captured once per tick and diffed
 * against the last RENDERED tick's capture. Field types mirror the
 * controller's snapshot members (the nullable number/boolean model the
 * pre-first-frame `null` initializers). */
export interface RenderTickVolatileSnapshot {
  /** Resolved channel-visibility mask (RAW signal already normalized to RGB
   * by the caller). Value-compared. */
  readonly channelMask: number | null;
  /** Composite density preference. Value-compared. */
  readonly adaptiveDensity: boolean | null;
  /** Aggregated straighten|fragment pose-override stamp. Value-compared
   * (concatenated string built fresh every tick). */
  readonly poseStamp: string;
  /** Vector preview payload token. REFERENCE-compared on purpose: the
   * writer replaces the payload object on every move and it carries live
   * pixel data, so identity IS the change signal (value fingerprints are
   * impractical and would dirty every static frame). */
  readonly vectorPreview: unknown;
  /** Layer id currently parked on the filter-chain preview flag
   * (`undefined` = no drag; the station's clear write stores `null`, which
   * the reader folds back to `undefined`, so both "never set" and "cleared"
   * compare equal). Value-compared. */
  readonly filterPreviewLayerId: string | undefined;
  /**
   * The mask-tint station's pinned record (`Record<layerId:maskId, true>`),
   * read by reference at the frame boundary. REFERENCE-compared on purpose:
   * the station's toggle writer replaces the stored record object on every
   * write (even when a toggle empties it), so object identity IS the change
   * signal — the same discipline as `vectorPreview`.
   */
  readonly maskTintPinned: unknown;
  /**
   * The mask-tint station's transient preview target (`{layerId, maskId}` or
   * null). REFERENCE-compared: a set stores a fresh object, a clear stores
   * null, so identity tracks every gate flip including the release frame
   * where the overlay must disappear.
   */
  readonly maskTintTransientTarget: unknown;
}

/**
 * Whether any per-tick volatile input changed since the last rendered
 * snapshot. Pure — no controller state, no side effects — so unit tests can
 * pin each channel's comparison semantics directly.
 */
export function renderTickInputsChanged(
  last: RenderTickVolatileSnapshot,
  cur: RenderTickVolatileSnapshot,
): boolean {
  return (
    cur.channelMask !== last.channelMask ||
    cur.adaptiveDensity !== last.adaptiveDensity ||
    cur.poseStamp !== last.poseStamp ||
    cur.vectorPreview !== last.vectorPreview ||
    cur.filterPreviewLayerId !== last.filterPreviewLayerId ||
    // Mask-tint gate flips (pin toggle on or off, transient preview start or
    // release) must repaint on their own — a toggle changes no frame/camera
    // reference and no other snapshot channel, so without these comparisons
    // the overlay would freeze until some unrelated edit dirtied the frame.
    cur.maskTintPinned !== last.maskTintPinned ||
    cur.maskTintTransientTarget !== last.maskTintTransientTarget
  );
}
