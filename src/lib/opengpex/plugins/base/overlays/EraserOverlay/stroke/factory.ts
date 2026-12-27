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
 * Mask Stroke Session Factory
 *
 * Creates a MaskStrokeSession for eraser/restore edits based on the current
 * interaction state and target layer. Mask edits never sample the brush colour
 * (they write pure white into a non-destructive mask), so `StrokeConfig` carries
 * no colour field — `MaskStrokeSession` stamps white unconditionally.
 */

import type { InteractionEvent, Layer, Frame, BitmapMask } from '@opengpex/editor/core/types';
import { LayerUtils } from '@opengpex/editor/core/layer/utils';
import { CraftContainerAPI } from '../../../drawers/CraftContainer/protocols';
import { BrushOverlayAPI, type BrushOverlayConfig } from '../../BrushOverlay/protocols';
import { tipShapeFromCraftKeys } from '../../BrushOverlay/panel';
import { LEGACY_CRAFT_DRAWER_CONFIG_KEY, resolveBrushConfig } from '../../BrushOverlay/panel/useBrushPanel';
import { readActiveEdit } from '@opengpex/editor/core/state/activeEdit';
import { LayersDrawerAPI } from '../../../drawers/LayersDrawer/protocols';
import { DEFAULT_BRUSH_SIZE } from '../protocols';
import { MaskStrokeSession } from './session';
import type { MaskSessionRecordDesc } from './session';
import type { StrokeSession, StrokeConfig } from './types';
import { ensureBuiltinTipsReady } from '@opengpex/editor/core/brush/tip-assets';
import { geometry } from '@opengpex/editor/core/geometry';

/** Shared signal keys */
const ACTIVE_CRAFT_KEY = CraftContainerAPI.signals.activeCraft;

/** Session-scoped jitter seed counter (deterministic within a session). */
let eraserDabSeedSeq = 0;

// ─── Factory Function ──────────────────────────────────────────────────────────

/**
 * Creates a MaskStrokeSession for the current eraser/restore interaction.
 *
 * Returns null if no valid target layer exists.
 */
export function createStrokeSession(e: InteractionEvent): StrokeSession | null {
  const frame = e.activeFrame;
  const craft = e.state.interaction.signals[ACTIVE_CRAFT_KEY] as string;
  // Gesture-start op: the craft signal OR the alt spring channel. Alt is a
  // MOMENTARY restore: holding it routes the stroke into the restore family,
  // releasing snaps back to erase — including mid-stroke, because the session
  // re-reads the channel on every move. The bit comes from the event snapshot
  // the viewport builds per event (physical key state ANDed with the modal
  // suppression flag), never from a self-made key listener.
  const isRestore = craft === 'restore' || e.spring.alt === true;
  const isEraser = !isRestore;

  const config = readBrushConfig(e, frame);

  // Shift at stroke start forces the stroke to bake as a BRAND-NEW
  // erase-family record (bypasses ERASE-family record matching). Shift is a
  // pure in-gesture modifier — deliberately NOT a routing channel — so the raw
  // event bit is read here with zero dispatcher cooperation. Erase-side only
  // by design: a restore stroke never force-creates, so an Alt restore (with
  // or without Shift) keeps the restore family's normal record matching.
  const forceNewMask = isEraser && e.keys.shift === true;

  return createMaskSession(e, frame, config, isRestore, forceNewMask);
}

// ─── Mask Session Creation ─────────────────────────────────────────────────────

function createMaskSession(
  e: InteractionEvent,
  frame: Frame,
  config: StrokeConfig,
  isRestore: boolean,
  forceNewMask: boolean,
): StrokeSession | null {

  // Find target layer for mask editing
  const targetLayerInfo = findEraserTarget(frame);
  if (!targetLayerInfo) {
    // Surface the rejection as a HUD hint (same channel as the layer commands):
    // the common causes are an explicitly locked or hidden active layer; anything
    // else (no active layer, no pixel content / empty bounding) stays generic.
    const activeLayer = frame.activeLayerId ? frame.layers.byId[frame.activeLayerId] : null;
    const message = !activeLayer
      ? 'No editable layer selected'
      : activeLayer.locked
        ? 'Layer is locked'
        : !activeLayer.visible
          ? 'Layer is hidden'
          : 'No valid target layer for mask editing';
    e.actions.setInteraction({ hud: { message, type: 'error' } });
    return null;
  }
  const targetLayer = targetLayerInfo.layer;

  const editFocus = readActiveEdit<{ layerId?: string }>(e.state, LayersDrawerAPI.uid);
  const maskEditing =
    editFocus?.target && editFocus.payload?.layerId
      ? { layerId: editFocus.payload.layerId, maskId: editFocus.target }
      : null;
  const hasFocusedMask = maskEditing && maskEditing.layerId === targetLayer.id;

  const enabledMasks = targetLayer.bitmapMasks?.filter(m => m.enabled) ?? [];

  // ── FAMILY-DISCRIMINATED TARGET SELECTION ────────────────────────────────────
  // `BitmapMask.inverted` is the family discriminator: erase family (false,
  // contributes α to the combine PRODUCT) vs restore family (true, contributes
  // 1−α to the combine MAX). The SAME AA-aware rule runs INDEPENDENTLY inside
  // each family — a stroke may only accumulate into a record whose hard flag
  // matches its own (the GPU thresholds the record's ENTIRE texture at sample
  // time, so a mismatched write would flip that record's whole history):
  //   1. The focused mask (LayersDrawer signal) IF it belongs to this family
  //      and its hard flag matches
  //   2. The newest enabled record of this family whose hard flag matches (an
  //      AA toggle-back resumes the matching record instead of piling up new
  //      ones)
  //   3. No match → a fresh record is created at bake time (add branch carries
  //      the family's `inverted` flag). The mismatch case IS the AA-toggle
  //      record split; each family converges to at most a soft and a hard
  //      record — two families × two hard flags = the architecture's four
  //      records-per-layer ceiling.
  const selectFamilyTarget = (familyInverted: boolean, respectForceNew: boolean): BitmapMask | undefined => {
    if (respectForceNew) return undefined;
    if (hasFocusedMask) {
      const focused = targetLayer.bitmapMasks?.find(m => m.id === maskEditing.maskId);
      if (focused && !!focused.inverted === familyInverted && !!focused.hard === !!config.hard) return focused;
    }
    for (let i = enabledMasks.length - 1; i >= 0; i--) {
      const m = enabledMasks[i];
      if (!!m.inverted === familyInverted && !!m.hard === !!config.hard) return m;
    }
    return undefined;
  };

  const eraseTarget = selectFamilyTarget(false, forceNewMask);
  const restoreTarget = selectFamilyTarget(true, false);

  // ── PINNED RECORD SET (fixed for the whole stroke) ───────────────────────────
  // Both family targets (an Alt flip mid-stroke must reuse them — existing
  // convention). SHIELD SEMANTICS: the erase op no longer hole-fills painted
  // restore records — a painted restore record is a persistent RESCUE SHIELD
  // (later erasing is ineffective inside it until the record is toggled off
  // or deleted; the green mask tint makes the shield visible). Restore
  // records are therefore never pinned by an erase-direction stroke.
  const records: MaskSessionRecordDesc[] = [];
  const pinnedIds = new Set<string>();
  const pin = (
    maskId: string,
    target: BitmapMask | undefined,
    inverted: boolean,
  ): void => {
    if (pinnedIds.has(maskId)) return;
    pinnedIds.add(maskId);
    records.push({
      maskId,
      existingMaskId: target?.id,
      assetId: target?.assetId,
      inverted,
      hard: target ? !!target.hard : config.hard,
      painted: target ? target.painted !== false : false,
    });
  };
  pin(eraseTarget?.id ?? `mask-${Date.now()}-erase`, eraseTarget, false);
  pin(restoreTarget?.id ?? `mask-${Date.now()}-restore`, restoreTarget, true);

  // Compute local-space transform
  const localMatrix = geometry.transform.getLayerLocalMatrix(targetLayer, frame);
  const localMatrixInverse = localMatrix.inverse();
  const scaleX = Math.sqrt(localMatrix.a * localMatrix.a + localMatrix.b * localMatrix.b) || 1;
  const localBrushSize = config.size / scaleX;

  // ── Mask coordinate basis (fragment coordinate fix) ──────────────────────────
  // The mask canvas keeps `bounding` DIMENSIONS, but its ORIGIN must coincide with
  // the origin of the layer content. `painter2d` blits content into the
  // bounding-local rect (vx, vy, vw, vh), so a mask anchored at (0,0) would be
  // disjoint from the content of a zero-copy logical fragment (where
  // visibleShape.rect.x/y != 0) → destination-in wipes the whole fragment.
  //
  // `maskOrigin` is the single basis shared by:
  //   1. stamp placement          (MaskStrokeSession subtracts it from local points)
  //   2. bm.bounds.x/y            (live-preview override + baked BitmapMask)
  // For regular full-layer images maskOrigin is (0,0) → behaviour unchanged.
  const maskOrigin = LayerUtils.getMaskOrigin(targetLayer);

  const maskW = targetLayer.bounding.w;
  const maskH = targetLayer.bounding.h;

  const session = new MaskStrokeSession({
    config,
    targetLayerId: targetLayer.id,
    frameId: frame.id,
    localMatrixInverse,
    localBrushSize,
    maskOrigin,
    maskW,
    maskH,
    records,
    initialIsRestore: isRestore,
    // Gesture-start selection snapshot (factory runs at gesture start).
    // DEEP COPY, not a reference: the live selection object gets replaced
    // during the stroke. Degenerate (zero-area) selections normalize to null
    // here too — the SET_CONFINEMENT reducer guards its channel, but tool
    // commits can write a zero-area ring through UPDATE_FRAME, and erasing
    // with a 0x0 "selection" must mean unconstrained, not clipped-to-nothing.
    confinement: frame.confinement && frame.confinement.rect.w > 0 && frame.confinement.rect.h > 0
      ? geometry.polygon.translatePolygon(frame.confinement, 0, 0)
      : null,
  });

  // Materialize the session-start op's canvases, load existing record content
  // (with per-record async fallback) and dispatch the initial live preview.
  // The session owns this because mid-stroke Alt flips use the same path to
  // materialize lazily.
  session.bootstrap(e);

  return session;
}

// ─── Helper Functions ──────────────────────────────────────────────────────────

/**
 * Reads mask brush configuration from plugin state.
 *
 * Translates the persisted BrushOverlay panel keys (`craftConfig.brushSize`
 * etc., with read-only legacy fallback) into the tool-neutral `StrokeConfig`
 * field names. Mask edits paint pure white into a non-destructive mask, so no
 * brush colour is sourced.
 */
function readBrushConfig(e: InteractionEvent, frame: Frame): StrokeConfig {
  const craftConfig = resolveBrushConfig(
    e.state.pluginConfig[BrushOverlayAPI.configKey] as BrushOverlayConfig | undefined,
    e.state.pluginConfig[LEGACY_CRAFT_DRAWER_CONFIG_KEY] as BrushOverlayConfig | undefined,
  );

  // HARD mask edge: straight from the panel's AA toggle. The panel keeps the
  // AA <=> hardness two-way binding (AA off forces hardness to 100, hardness < 100
  // forces AA back on — a soft tip must be AA'd), so `hard: true` only ever
  // pairs with hardness 100. Shared by BOTH families (restore and eraser read
  // the same toggle — zero special-casing).
  const eraserAntiAliased = craftConfig.eraserAntiAliased;

  // Flat tip shape from the DIALED Tip Shape sliders (the definition tip only
  // seeds the sliders on pick; `restore` shares the eraser posture's keys).
  // Round dialed values normalize to `undefined` (plain circular dab).
  const tipShape = tipShapeFromCraftKeys(craftConfig);

  // Engine routing (Batch 3b): a dab-engine ACTIVE brush swaps the stamp
  // source to the registered tip bitmap (spacing + jitter from its tip /
  // dynamics). The gate is bitmap-tipped dab definitions ONLY: an analytic
  // dab definition (e.g. True Airbrush picked while erasing) has no texture
  // for the incremental StampEngine to stamp, so it deliberately falls back
  // to the vector eraser path below — a hardness-0 soft-round eraser, which
  // is the correct erase semantics for a fully soft tip. Vector-engine
  // brushes keep the analytic dab path untouched, and `flow` is not read
  // here at all (the eraser's mask stamps are always full-strength; flow
  // defaults to 1 = the pre-flow behavior).
  // The bitmap decode is prewarmed here (idempotent, best-effort); until it
  // lands the stamp engine falls back to the analytic dab for that stroke —
  // never wrong, only plain.
  const def = e.brushes.resolveActiveBrushForTool('eraser');
  let dab: StrokeConfig['dab'];
  if (def && def.engineMode === 'dab' && def.tip.kind === 'bitmap') {
    void ensureBuiltinTipsReady(e.assets);
    const dyn = def.defaults.dynamics;
    // Texture-jitter dials (slider authority, same as the brush posture's
    // frozen read): the dialed craft keys rule, the definition dynamics seeds
    // the fallback. Finite-checked — a NaN in the persisted config must not
    // enter the sampler.
    const dialedSizeJitter = craftConfig.brushSizeJitter as number | undefined;
    const dialedAngleJitter = craftConfig.brushAngleJitter as number | undefined;
    const dialedScatter = craftConfig.brushScatter as number | undefined;
    dab = {
      tipAssetId: def.tip.tipAssetId,
      spacing: def.tip.spacing,
      sizeJitter: typeof dialedSizeJitter === 'number' && Number.isFinite(dialedSizeJitter)
        ? Math.min(Math.max(dialedSizeJitter / 100, 0), 1)
        : dyn.sizeJitter,
      angleJitterDeg: typeof dialedAngleJitter === 'number' && Number.isFinite(dialedAngleJitter)
        ? Math.min(Math.max(dialedAngleJitter, 0), 90)
        : dyn.angleJitterDeg,
      scatter: typeof dialedScatter === 'number' && Number.isFinite(dialedScatter)
        // Same 400%-slider ceiling as the brush overlay's scatter read: the
        // eraser must disperse on the identical dial scale (a 4-diameter
        // amplitude ceiling — uniform-radius sampling puts the mean
        // perpendicular offset at only ~0.32 of the amplitude).
        ? Math.min(Math.max(dialedScatter / 100, 0), 4)
        : dyn.scatter,
      seed: ++eraserDabSeedSeq,
    };
  }

  return {
    size: (craftConfig.brushSize as number) ?? DEFAULT_BRUSH_SIZE,
    opacity: (craftConfig.brushOpacity as number) ?? 100,
    hardness: (craftConfig.brushHardness as number) ?? 80,
    hard: eraserAntiAliased === false,
    tip: tipShape,
    dab,
    canvasSize: { w: frame.canvas.w, h: frame.canvas.h },
  };
}

/**
 * Finds the target layer for eraser/mask editing.
 *
 * Eraser uses non-destructive bitmap masks, so it can operate on any layer
 * with a valid bounding box (image, paint, or text).
 * Strategy:
 * 1. Current active layer has visual content → use as mask target
 * 2. No valid target → return null
 */
export function findEraserTarget(frame: Frame): { layer: Layer; isNew: boolean } | null {
  const activeLayerId = frame.activeLayerId;
  const activeLayer = activeLayerId ? frame.layers.byId[activeLayerId] : null;

  if (!activeLayer || activeLayer.locked || !activeLayer.visible) return null;

  // Image/paint layers: require real pixel content — the persistent asset id
  // is the authority (every bitmap layer's pixels live under a registered
  // asset).
  if (activeLayer.type === 'image' && activeLayer.assetId) {
    return { layer: activeLayer, isNew: false };
  }

  // Text / vector layers: GPU-analytic or rendered content, no bitmap src —
  // gate on a valid bounding box instead.
  if (
    (activeLayer.type === 'text' || activeLayer.type === 'vector') &&
    activeLayer.bounding.w > 0 &&
    activeLayer.bounding.h > 0
  ) {
    return { layer: activeLayer, isNew: false };
  }

  return null;
}
