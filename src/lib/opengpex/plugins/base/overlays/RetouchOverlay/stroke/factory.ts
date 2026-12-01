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
 * Mosaic Stroke Session Factory
 *
 * Creates a RetouchStrokeSession based on current interaction context.
 */

import type { InteractionEvent, Frame } from '@opengpex/editor/core/types';
import { sampleImageData } from '@opengpex/editor/core/engine/utils/sample-utils';
import { RETOUCH_SIZE_PRESETS } from '../presets';
import { RetouchOverlayAPI, type RetouchOverlayConfig } from '../protocols';
import {
  LEGACY_CRAFT_DRAWER_CONFIG_KEY,
  resolveRetouchConfig,
  type LegacyRetouchFields,
} from '../panel/useRetouchPanel';
import { RetouchStrokeSession } from './session';
import { normalizeRetouchMode, RETOUCH_SPACING_RATIO } from './types';
import { getCloneSourceFor } from './clone/cloneSource';
import type { StrokeSession } from './types';
import {
  buildTipFootprint,
  ensureBuiltinTipsReady,
  tipBitmapPeek,
  type TipAssetService,
} from '@opengpex/editor/core/brush/tip-assets';
import type { BrushDefinition } from '@opengpex/editor/core/types/brush';
import type { RetouchMode } from './types';

/**
 * Builds the texture-stamp brush footprint for the blur / sharpen / clone
 * kernels when the ACTIVE retouch-slot brush is a dab-engine definition and
 * its tip bitmap is already decoded. Kernels fall back to the legacy pure
 * radial falloff when this returns undefined (vector brush, or the decode is
 * still in flight — the prewarm below makes that a cold-session edge only).
 * Mosaic ignores the footprint entirely (block-quantized by design).
 */
function buildRetouchFootprint(
  e: InteractionEvent,
  def: BrushDefinition | null,
  brushDiameter: number,
  mode: RetouchMode,
  sampleScale: number,
): { data: Float32Array; side: number } | undefined {
  if (!def || def.engineMode !== 'dab' || def.tip.kind !== 'bitmap') return undefined;
  if (mode === 'mosaic') return undefined;
  void ensureBuiltinTipsReady(e.assets as unknown as TipAssetService);
  const bitmap = tipBitmapPeek(def.tip.tipAssetId);
  if (!bitmap) return undefined;
  // The kernels work in sample space: the patch side is 2*ceil(radius*scale).
  const side = Math.ceil(brushDiameter / 2 * sampleScale) * 2;
  return { data: buildTipFootprint(bitmap, side), side };
}

/**
 * Capture downsample target for the heal variant. The heal kernel does real
 * patch matching against the ring band around each stamp, so unlike mosaic
 * (average block colors only) it needs noticeably finer source detail; a
 * 1280px composite keeps patches (default 6px at scale 1) meaningful while
 * still bounding the readback buffer to a few MB.
 */
const HEAL_SAMPLE_TARGET_DIM = 1280;

// ─── Mosaic Session Creation ───────────────────────────────────────────────────

/**
 * Creates a RetouchStrokeSession using compositeFrame as pixel source.
 *
 * Source pixel strategy — "What You See Is What Gets Pixelated":
 *   Instead of reading pixels from a single source layer, we composite ALL
 *   visible layers via capture(). This correctly handles:
 *   - Fragment layers (cut/copy) with shared bitmaps and visibleShape offsets
 *   - Paint strokes overlaid on images
 *   - Text layers, adjustment effects, masks, blend modes, etc.
 *
 *   The composite is async (~5-15ms). RetouchStrokeSession buffers early
 *   pointer events and replays them once the composite resolves.
 *
 * Guard: we still require at least one visible image/paint layer exists
 *   so that mosaic on a blank canvas / pure text doesn't silently do nothing.
 */
export function createRetouchSession(e: InteractionEvent): StrokeSession | null {
  const frame: Frame = e.activeFrame;
  const activeLayerId = frame.activeLayerId;
  const activeLayer = activeLayerId ? frame.layers.byId[activeLayerId] : null;

  if (!activeLayer) {
    e.actions.notifyHUD('Mosaic needs a target layer', 'error');
    return null;
  }

  // Guard: mosaic is only meaningful when pixel content exists somewhere in the stack
  const hasPixelContent = frame.layers.order.some(id => {
    const l = frame.layers.byId[id];
    return l.visible && !l.hostId && l.type === 'image' && l.src;
  });
  if (!hasPixelContent) {
    e.actions.notifyHUD('Mosaic needs visible image/paint content', 'error');
    return null;
  }

  // Read preset size + active variant from RetouchOverlay's scoped config slice
  // (with read-only fallback to the legacy CraftDrawer slice before one-time
  // migration completes). Every mode is a sub-mode of the single mosaic craft
  // button; the size presets table is shared (brushDiameter is the stamp
  // diameter everywhere; blockSize is only meaningful to the mosaic kernel).
  // Mode normalization goes through the shared whitelist so stale/partial
  // config can never route a stroke to the wrong kernel.
  const ownSlice = e.state.pluginConfig[RetouchOverlayAPI.configKey] as
    | RetouchOverlayConfig
    | undefined;
  const legacySlice = e.state.pluginConfig[LEGACY_CRAFT_DRAWER_CONFIG_KEY] as
    | LegacyRetouchFields
    | undefined;
  const retouchConfig = resolveRetouchConfig(ownSlice, legacySlice);
  const mode = normalizeRetouchMode(retouchConfig.retouchToolMode);
  const preset = retouchConfig.retouchSizePreset ?? 'M';
  const presetData = RETOUCH_SIZE_PRESETS[preset as keyof typeof RETOUCH_SIZE_PRESETS] ?? RETOUCH_SIZE_PRESETS['M'];
  // Custom diameter override (typed into the panel's Diameter row) wins over
  // the preset; the mosaic block grid follows at the presets' ratio (d/2.5).
  const customDiameter = retouchConfig.retouchStampDiameter;
  const isCustomDiameter = customDiameter != null && customDiameter > 0;
  // Diameter authority chain: a typed custom diameter wins; otherwise the
  // preset table is the strict authority. The active library brush's
  // `defaults.size` is deliberately NOT consulted here — it would silently
  // swallow preset clicks (switching presets appeared to do nothing while a
  // library brush with a size seed was bound to the retouch slot).
  const activeDef = e.brushes.resolveActiveBrushForTool('retouch');
  const brushDiameter = isCustomDiameter
    ? customDiameter
    : presetData.brushDiameter;
  const blockSize = isCustomDiameter
    ? Math.max(2, Math.round(brushDiameter / 2.5))
    : presetData.blockSize;

  // Convolution parameters for blur/sharpen (panel sliders; canvas-space
  // radius px, strength in [0,100] → [0,1]. The kernels re-scale the radius
  // into sample space).
  const blurRadius = retouchConfig.retouchBlurRadius ?? 8;
  const strength = (retouchConfig.retouchBlurStrength ?? 60) / 100;
  const hardness = retouchConfig.retouchHardness ?? 75;

  // Downsample large canvases for source readback.
  // The mosaic stroke session only needs average block colors (≤640 target);
  // every other mode does real per-pixel work on the stamp neighborhood
  // (heal's ring band matching, blur/sharpen convolutions, clone's patch
  // copy), so they share the finer 1280px composite target — it still bounds
  // the GPU readback buffer to a few MB and keeps the sRGB encode within a
  // frame.
  const maxDim = Math.max(frame.canvas.w, frame.canvas.h);
  let sampleScale = 1;
  const targetDim = mode === 'mosaic' ? 640 : HEAL_SAMPLE_TARGET_DIM;
  if (maxDim > targetDim) {
    const targetScale = targetDim / maxDim;
    // Per-mode sampling floors (same rationale as the historical heal floor):
    // mosaic needs blockSize to survive as ≥1 sample pixel; blur/sharpen
    // need the box blur kernel at least 2 sample pixels wide so the
    // convolution never degenerates to a point lookup; heal/clone do patch
    // work sized by the stamp diameter, so the patch floor applies.
    const minScale = mode === 'mosaic'
      ? (blockSize > 0 ? Math.min(1, 1 / blockSize) : targetScale)
      : mode === 'blur' || mode === 'sharpen'
        ? Math.min(1, Math.max(0.25, 2 / Math.max(1, blurRadius)))
        : Math.min(1, Math.max(0.25, 6 / brushDiameter));
    sampleScale = Math.min(1, Math.max(targetScale, minScale));
  }

  // Clone needs a picked source anchor before any stroke can run (the
  // interaction handler enforces the Alt+Click pick and the not-set guard;
  // this is the belt-and-suspenders re-check at session level).
  const cloneSource = mode === 'clone' ? getCloneSourceFor(frame.id)?.anchor ?? null : null;
  if (mode === 'clone' && !cloneSource) {
    e.actions.notifyHUD('Clone needs a source: Alt+Click to pick one', 'error');
    return null;
  }

  // Composite all visible layers into ImageData via the pure-memory capture channel.
  const compositePromise = e.pixels.render.capture(frame, { scale: sampleScale })
    .then(sampleImageData);

  try {
    return new RetouchStrokeSession(
      {
        stamp: { brushDiameter, spacingRatio: RETOUCH_SPACING_RATIO },
        blockSize,
        mode,
        canvasSize: { w: frame.canvas.w, h: frame.canvas.h },
        sampleScale,
        layers: e.layers,
        blurRadius,
        strength,
        hardness,
        cloneSource,
        cloneFrameId: frame.id,
        tipFootprint: buildRetouchFootprint(e, activeDef, brushDiameter, mode, sampleScale),
      },
      compositePromise,
      // Gesture-start selection snapshot (factory runs at gesture start).
      // Same contract as the eraser factory: deep copy (the live object gets
      // replaced during the stroke) and degenerate (zero-area) selections
      // normalize to null — a 0x0 "selection" must mean unconstrained.
      frame.confinement && frame.confinement.rect.w > 0 && frame.confinement.rect.h > 0
        ? e.geometry.polygon.translatePolygon(frame.confinement, 0, 0)
        : null,
    );
  } catch (err) {
    console.warn('[RetouchOverlay] RetouchStrokeSession creation failed:', err);
    return null;
  }
}
