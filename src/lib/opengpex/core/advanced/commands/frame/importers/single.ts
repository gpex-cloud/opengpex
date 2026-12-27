/**
 * OpenGPEX - An Open-source, Web-based Graphics and Photo editor.
 * Copyright (C) 2026 The OpenGPEX Authors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, version 3 of the License.
 *
 * SPDX-License-Identifier: GPL-3.0-only
 */

/**
 * Single Image Import Strategy.
 *
 * Architecture:
 *   - `importSingleImage` — Full pipeline: decode → asset registration →
 *     thumbnail → new frame → addFrame.
 *   - `revertSingleImage` — Lighter counterpart for `revertFrame` (in-place
 *     rebuild): same base-layer assembly, but skips thumbnail generation
 *     since a revert never changes it; commits via updateFrame instead of
 *     addFrame and reports success/failure as a boolean.
 */

'use client';

import { asLocalShape, EditorContextValue } from '@opengpex/editor/core/types';
import { getDefaultCanvasClipBox } from '@opengpex/editor/core/helpers/selection';
import { newFrameId } from '../_naming';
import { createThumbnail } from '@opengpex/editor/core/helpers/thumbnail';
import { LayerFactory } from '@opengpex/editor/core/layer';
import { presets } from '@opengpex/editor/core/helpers/preferences';
import { geometry } from '@opengpex/editor/core/geometry';
const VIEWPORT_FIT_PADDING = presets.get('VIEWPORT_FIT_PADDING');
import type { DecodeResult } from '@opengpex/editor/core/files/types';
import type { ImportOptions } from './_types';

// ═══════════════════════════════════════════════════════════════════════════════
// importSingleImage — Creates a new frame and adds to store
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Import a single image as a new frame with one layer.
 *
 * @param ctx - Editor context
 * @param file - Resolved source file (frame naming)
 * @param decoded - Decode result from FileService: { metadata, pages, sourceBlob }
 * @param opts - Import options, with `dpi` already finalized
 * @returns Frame ID of the created frame.
 */
export async function importSingleImage(
  ctx: EditorContextValue,
  file: File,
  decoded: DecodeResult,
  opts: ImportOptions,
): Promise<{ frameId: string; thumbnailUrl: string }> {
  const { actions, assets, pixels, state } = ctx;
  const { switchFrame, parentId, seqNum, nameOverride, extra } = opts;
  const { metadata, sourceBlob, pages } = decoded;

  // Single-image path: exactly one page (multi-page/animated routes through
  // multi-tiff.ts / multi-gif.ts before this function is ever reached).
  const page = pages[0];

  // 1. Ingest: register display asset + store raw source + warm high-depth
  // cache if the page carries pre-decoded naked pixels (TIFF/PNG/RAW). See
  // `AssetService.storeBundle` for the full rationale. `bundle.assetId` is the
  // page's unified content address — `${sourceHash}#${pageIndex}` when a
  // source file exists (light record + `dec:` under this id, `raw:` under its
  // `#` prefix), else the display asset hash. The base layer composites from
  // this single id, whichever richness it resolves to (banded 8-bit display
  // blob was never acceptable post-adjust).
  const bundle = await assets.storeBundle(page, sourceBlob);

  // 2. Generate thumbnail via the shared frame-thumbnail authority. The decode
  // path precomputed the page's opaque-alpha bbox (`contentBounds`); cropping
  // to it keeps canvases whose content sits in one corner (sprite sheets,
  // pasted scans) from producing an all-transparent-looking thumbnail.
  const { assetId: thumbAssetId, src: thumbAssetUrl } = await createThumbnail(
    { pixels, assets },
    { assetId: bundle.assetId, width: page.width, height: page.height },
    { rect: page.contentBounds },
  );
  const contentBounds = page.contentBounds ?? { x: 0, y: 0, w: page.width, h: page.height };

  // 4. Camera calculation
  const { insets } = state.ui.theme.config;
  const camera = geometry.camera.getFitCamera(
    state.ui.viewportDim,
    { w: page.width, h: page.height },
    { padding: VIEWPORT_FIT_PADDING, maxScale: 1, offsetTop: insets.top, offsetLeft: insets.fixed.left, offsetRight: insets.fixed.right },
  );
  const canvasClipBox = getDefaultCanvasClipBox({ w: page.width, h: page.height });

  // 5. Assemble base layer. Lazy display-URL semantics: UI surfaces mint
  // the preview on demand via `assets.getObjectURL(assetId)`.
  const baseLayer = LayerFactory.createLayer('image', {
    name: 'Background',
    assetId: bundle.assetId,
    cx: 0,
    cy: 0,
    locked: true,
    bounding: { w: page.width, h: page.height },
    visibleShape: asLocalShape(contentBounds),
  });

  const expandedLayers = LayerFactory.expandLayers([baseLayer]);

  // Assemble and add the frame
  const frameName = file.name.replace(/\.[^.]+$/, '');
  const frame = LayerFactory.getNewFrame({
    id: newFrameId(!!parentId),
    parentId,
    seqNum,
    name: nameOverride || frameName || file.name,
    source: file.name,
    extra,
    layers: { byId: Object.fromEntries(expandedLayers.map(l => [l.id, l])), order: expandedLayers.map(l => l.id) },
    activeLayerId: baseLayer.id,
    canvas: { w: page.width, h: page.height },
    camera,
    canvasClipBox,
    assetId: bundle.assetId,
    thumbnail: { assetId: thumbAssetId },
    dpi: opts.dpi || metadata.dpi,
    metadata,
  });

  actions.addFrame(frame, switchFrame);
  return { frameId: frame.id, thumbnailUrl: thumbAssetUrl };
}

// ═══════════════════════════════════════════════════════════════════════════════
// revertSingleImage — Rebuilds an existing frame in-place and commits via updateFrame
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Rebuild `frameId`'s layers/camera/metadata from re-decoded original bytes and
 * commit in-place — the revert counterpart to `importSingleImage` (which commits
 * via `addFrame`; this commits via `updateFrame`). A revert re-decodes the same
 * original bytes, so frame.assetId/thumbnail/dpi never change and don't need
 * recomputing. Duplicates the base-layer assembly from `importSingleImage`
 * (asset registration, high-depth cache warm — see that function for the
 * rationale) minus the thumbnail generation that only a new frame needs.
 *
 * @returns true if reverted successfully, false otherwise.
 */
export async function revertSingleImage(
  ctx: EditorContextValue,
  frameId: string,
  decoded: DecodeResult,
): Promise<boolean> {
  const { actions, assets, state } = ctx;
  try {
    const { sourceBlob, pages, metadata } = decoded;
    const page = pages[0];

    // 1. Ingest: register display asset + store raw source + warm high-depth
    // cache (see importSingleImage / AssetService.storeBundle for rationale).
    const bundle = await assets.storeBundle(page, sourceBlob);

    // 2. Resolve content bounds (precomputed during file decode)
    const contentBounds = page.contentBounds ?? { x: 0, y: 0, w: page.width, h: page.height };

    // 3. Camera calculation
    const { insets } = state.ui.theme.config;
    const camera = geometry.camera.getFitCamera(
      state.ui.viewportDim,
      { w: page.width, h: page.height },
      { padding: VIEWPORT_FIT_PADDING, maxScale: 1, offsetTop: insets.top, offsetLeft: insets.fixed.left, offsetRight: insets.fixed.right },
    );
    const canvasClipBox = getDefaultCanvasClipBox({ w: page.width, h: page.height });

    // 4. Assemble base layer (lazy display-URL semantics: previews mint on
    // demand via `assets.getObjectURL(assetId)`).
    const baseLayer = LayerFactory.createLayer('image', {
      name: 'Background',
      assetId: bundle.assetId,
      cx: 0,
      cy: 0,
      locked: true,
      bounding: { w: page.width, h: page.height },
      visibleShape: asLocalShape(contentBounds),
    });
    const expandedLayers = LayerFactory.expandLayers([baseLayer]);

    // 5. Commit in-place (updateFrame, not addFrame) + reset history.
    //    A revert restores the ORIGINAL import state wholesale: drafts are
    //    cleared (the pen work path belongs to the discarded edits), and the
    //    display-only straighten history counter returns to 0 (the rebuilt
    //    poses are upright — a stale total would make the readout lie).
    actions.updateFrame(frameId, {
      layers: { byId: Object.fromEntries(expandedLayers.map(l => [l.id, l])), order: expandedLayers.map(l => l.id) },
      activeLayerId: baseLayer.id,
      canvas: { w: page.width, h: page.height },
      camera,
      canvasClipBox,
      metadata,
      confinement: null,
      drafts: {},
      extra: { ...(state.frames.byId[frameId]?.extra as Record<string, unknown> | undefined), straightenTotalDeg: 0 },
    });
    actions.resetHistory();
    // No success HUD on purpose: the revert progress HUD (sys.asset.importing)
    // disappearing IS the completion feedback. Only failures get a HUD.
    return true;
  } catch (err) {
    console.error('[FrameService] Standard revert failed:', err);
    actions.setInteraction({ hud: { message: 'Failed to revert. Original asset may be missing.', type: 'error' } });
    return false;
  }
}
