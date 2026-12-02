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
 * You should have received a copy of the GNU General Public License,
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 *
 * SPDX-License-Identifier: GPL-3.0-only
 */

/**
 * painting.ts — the paint-stroke incremental-commit service: the ONE
 * pipeline that lands a freshly painted stroke's pixels as a new layer (or
 * overwrites an existing layer's pixels) in one undoable step.
 *
 * Family separation (mirrors baking.ts's domain rule): the bake-and-promote
 * family (baking.ts, sibling file) flattens EXISTING layers through the GPU
 * RenderGraph — menu-triggered, latency-tolerant. This family commits NEW
 * stroke increments through the CPU Worker (composite + content-bounds crop
 * + WebP encode + hash) — per-stroke on the gesture hot path, where an
 * 80-220ms main-thread stall is unacceptable. The two families share the
 * trio SHAPE (composite → register → cache-warm) but deliberately not the
 * engines, and pose conventions differ: bake products RESET pose
 * (bakedLayerPatch), paint products PRESERVE pose (LayerFactory.
 * rebaseToBounds — the crop box becomes the new center).
 *
 * Purity contract: nothing here reads drafts/signals, touches focus/history,
 * or uses the fast facade. The pipeline owns the whole MECHANISM —
 * preparation AND the structural write; the undo checkpoint stays with the
 * caller (application policy). Failure anywhere before the write leaves the
 * store untouched.
 *
 * Producers: the retouch-family stamps (heal/mosaic/clone/blur/sharpen),
 * the dab brush stroke, and programmatic paint (Remove Dust). The optional
 * placement fields are NEUTRAL data (container creation, membership patch,
 * insert index) — this service executes the writes but owns no session
 * policy; callers resolve any grouping semantics on their side.
 *
 * Layering: this is CORE mechanism — it performs preparation and raw writes,
 * and knows nothing about the undo system. History is APPLICATION policy:
 * the caller closes ONE `actions.history.commitCheckpoint(frameId)` over the
 * whole commit (the diff-based equivalent of an undoable command's
 * pre-execution checkpoint), so one Undo removes exactly one stroke together
 * with any container it formed.
 */

import { Frame, Layer, asWorldShape } from '@opengpex/editor/core/types';
import type { PixelService, AssetService, EditorActions } from '@opengpex/editor/core/types';
import type { PaintBakeResult } from '@opengpex/editor/core/engine/protocol/results';
import type { HighDepthSource } from '@opengpex/editor/core/engine/sources/HighDepthCache';
import { resolveDepthBaseline, HIGH_DEPTH_MASTER_IDENTITY } from '@opengpex/editor/core/engine/utils/depthBaseline';
import { AA_MARGIN } from '@opengpex/editor/core/geometry/margins';
import type { LayerService } from '../types';
import { LayerFactory } from '../factory';

// ─── Placement (neutral data — no policy vocabulary) ───────────────────────────

/**
 * Optional structural placement for the incoming layer, precomputed by the
 * caller from a frame snapshot BEFORE this bake runs. When present, the
 * commit command folds the layer into the caller-intended container
 * (creating the container / migrating the first member inside the same
 * undoable step, so one Undo removes the stroke and its container together).
 */
export interface PaintBakePlacement {
  /** Container layer to CREATE FIRST, at `insertAt`, before anything else. */
  group?: { layer: Layer; insertAt: number };
  /** Membership migration for an existing layer, applied before the insert. */
  hostPatch?: { layerId: string; groupId: string };
  /** `groupId` to stamp on the incoming layer. */
  groupId?: string;
  /** Insert index for the incoming layer. `undefined` = default placement (above active). */
  insertAt?: number;
}

// ─── Bake request ──────────────────────────────────────────────────────────────

export interface PaintBakeRequest {
  type: 'image';
  /** Stroke pixels as ImageBitmap (transferred to the Worker, zero-copy). */
  strokeBitmap: ImageBitmap;
  /** Canvas-space origin where `strokeBitmap` should be drawn (default (0, 0)). */
  strokeOffset?: { x: number; y: number };
  /** Resolved target layer (existing or newly created). */
  targetLayer: Layer;
  /** Whether targetLayer is a newly created layer. */
  isNewLayer: boolean;
  /** Document canvas dimensions. */
  canvasSize: { w: number; h: number };
  /** Stroke dirty rect — tight bounding box of all processed blocks. */
  strokeDirtyRect: { x: number; y: number; w: number; h: number } | null;
  /** Optional structural placement, resolved by the caller (see above). */
  placement?: PaintBakePlacement;
  /**
   * Bake-precision master (NEW-LAYER commits only): the stroke's straight
   * linear working-gamut f16 pixels, box-local — same box as `strokeBitmap`.
   * When present, the product asset registers with a working-gamut 16-bit
   * identity (`prophoto-rgb / linear / rgba16float`) and this master as its
   * `dec:` payload + HighDepthCache warm, so the layer renders at full
   * precision and exports at the user-chosen depth; the 8-bit WebP product
   * remains the display fallback (invariant A). Overwrite commits must NOT
   * supply one on this field: their 16-bit master, when the document depth
   * gate allows one, is produced by the GPU linear-composite track INSIDE
   * this service (`compositeLinear`) and registered straight from there — a
   * session-supplied overwrite master is still dropped with a warning.
   */
  highDepthSource?: HighDepthSource;
}

// ─── Commit-box derivation (pure) ───────────────────────────────────────────────

/**
 * The COMMIT BOX — the GPU linear-composite overwrite track's product rect,
 * derived exactly like the Worker track's crop: the union of the stroke's
 * dirty rect and the target layer's placement rect, expanded by the AA margin
 * (the feathered stroke rim lives outside the raw dirty rect), clamped to the
 * canvas, and integral. A stroke landing anywhere OTHER than the top-left
 * corner yields a box with the SAME non-zero offset — the derivation never
 * slides content toward the origin.
 *
 * Pure so the unit tests pin the derivation without any service wiring.
 * Returns null when there is no dirty rect (the caller falls back to the
 * Worker track's full-canvas bounds scan).
 */
export function resolveOverwriteCommitBox(
  strokeDirtyRect: { x: number; y: number; w: number; h: number } | null,
  layerRect: { x: number; y: number; w: number; h: number } | null,
  canvasSize: { w: number; h: number },
): { x: number; y: number; w: number; h: number } | null {
  if (!strokeDirtyRect) return null;
  const uX0 = layerRect ? Math.min(strokeDirtyRect.x, layerRect.x) : strokeDirtyRect.x;
  const uY0 = layerRect ? Math.min(strokeDirtyRect.y, layerRect.y) : strokeDirtyRect.y;
  const uX1 = layerRect
    ? Math.max(strokeDirtyRect.x + strokeDirtyRect.w, layerRect.x + layerRect.w)
    : strokeDirtyRect.x + strokeDirtyRect.w;
  const uY1 = layerRect
    ? Math.max(strokeDirtyRect.y + strokeDirtyRect.h, layerRect.y + layerRect.h)
    : strokeDirtyRect.y + strokeDirtyRect.h;
  const x0 = Math.max(0, Math.floor(uX0) - AA_MARGIN);
  const y0 = Math.max(0, Math.floor(uY0) - AA_MARGIN);
  const x1 = Math.min(canvasSize.w, Math.ceil(uX1) + AA_MARGIN);
  const y1 = Math.min(canvasSize.h, Math.ceil(uY1) + AA_MARGIN);
  const w = x1 - x0;
  const h = y1 - y0;
  if (w <= 0 || h <= 0) return null;
  return { x: x0, y: y0, w, h };
}

export function createPaintOperations(
  pixels: PixelService,
  assets: AssetService,
  actions: EditorActions,
  factory: LayerService['factory'],
) {
  /**
   * commit — finalize a PaintBakeRequest: merge stroke pixels with
   * the target layer in the Worker, register the product asset, apply the
   * structural writes, and close ONE undo checkpoint over them. Main-thread
   * cost stays <5ms per stroke; the heavy composite + encode (80-220ms)
   * runs in the Worker.
   */
  async function commit(frame: Frame, request: PaintBakeRequest): Promise<void> {
    const { strokeBitmap, strokeOffset, targetLayer, isNewLayer, canvasSize, strokeDirtyRect, placement, highDepthSource } = request;

    // ── Document depth-baseline gate (BOTH branches enforce it) ──
    // The document's OWN asset bit depth is the authority (same as export): a
    // 16-bit document may register a 16-bit master; an 8-bit document only
    // ever lands an 8-bit WebP product — a participating layer's format never
    // inflates the product.
    const gate = resolveDepthBaseline(frame.assetId ? assets.get(frame.assetId)?.bitDepth : undefined);

    // ── Overwrite: GPU linear-composite track ──
    // The retouch overwrite composite runs in the premultiplied LINEAR domain
    // (compositeLinear) when the GPU is available, so repeated overwrites keep
    // a 16-bit linear master identity instead of compounding 8-bit sRGB
    // quantization. Unavailable (no WebGPU, stubbed facade) → the legacy
    // Worker 8-bit 2D track below, behavior unchanged.
    let result: PaintBakeResult;
    let gpuMaster: HighDepthSource | undefined;
    const gpuTrack = !isNewLayer && strokeDirtyRect
      ? await commitOverwriteViaLinear(frame, request, gate)
      : null;
    if (gpuTrack) {
      result = gpuTrack.result;
      gpuMaster = gpuTrack.master;
    } else {
      // ── Phase 1: Prepare transferables (main thread, <2ms) ──
      let existingBitmap: ImageBitmap | null = null;
      let existingLayerRect: { x: number; y: number; w: number; h: number } | null = null;
      let existingLayerBounding: { w: number; h: number; cx: number; cy: number } | null = null;

      if (targetLayer.src && !isNewLayer) {
        try {
          existingBitmap = await pixels.image.acquireOwned(targetLayer.src);
          if (existingBitmap) {
            const drawX = canvasSize.w / 2 + targetLayer.cx - targetLayer.bounding.w / 2;
            const drawY = canvasSize.h / 2 + targetLayer.cy - targetLayer.bounding.h / 2;
            existingLayerRect = { x: drawX, y: drawY, w: targetLayer.bounding.w, h: targetLayer.bounding.h };
            existingLayerBounding = { w: targetLayer.bounding.w, h: targetLayer.bounding.h, cx: targetLayer.cx, cy: targetLayer.cy };
          }
        } catch (loadErr) {
          console.warn('[paint] Failed to acquireOwned existing layer bitmap:', loadErr);
        }
      }

      // ── Phase 2: Worker composite + crop + encode ──
      result = await pixels.image.paintBake({
        type: 'PAINT_BAKE',
        existingBitmap,
        existingLayerRect,
        strokeBitmap,
        strokeOffset: strokeOffset ?? { x: 0, y: 0 },
        canvasSize,
        isNewLayer,
        strokeDirtyRect,
        existingLayerBounding,
      });
    }

    // ── Master gate (both tracks converge here) ──
    // High-depth masters stay on the main thread (no Worker round-trip). A
    // master registers ONLY when: the document depth gate is open (16-bit
    // document) AND its dimensions match the finalized product rect. Mismatch,
    // overwrite-Worker-track, and 8-bit-document masters are dropped with a
    // warning so the 8-bit display track and the 16-bit master can never
    // disagree. The GPU overwrite track's master (a) was already gated by
    // compositeLinear and (b) is re-checked here against the same gate — the
    // gate is a contract at BOTH branches, not a patch on one of them.
    let master: HighDepthSource | undefined;
    const candidate = gpuMaster ?? highDepthSource;
    if (candidate) {
      if (!gate.registerHighDepth) {
        console.warn('[paint] highDepthSource dropped: 8-bit document baseline registers no 16-bit master');
      } else if (!gpuMaster && !isNewLayer) {
        console.warn('[paint] highDepthSource dropped: Worker overwrite track has no 16-bit master');
      } else if (candidate.width !== result.cropW || candidate.height !== result.cropH) {
        console.warn(
          `[paint] highDepthSource dropped: dimension mismatch (${candidate.width}x${candidate.height} vs ${result.cropW}x${result.cropH})`,
        );
      } else {
        master = candidate;
      }
    }

    // ── Phase 3 + 4 (see finalizeCommit) ──
    return finalizeCommit(frame, {
      request,
      canvasSize,
      result,
      master,
      placement,
    });
  }

  /**
   * The GPU overwrite track: composite target-layer ∪ stroke in the
   * premultiplied LINEAR domain via `pixels.render.compositeLinear`, then send
   * the finished product to the Worker as a PRE-COMPOSED passthrough job (the
   * Worker only re-encodes WebP + hash off the main thread — the 16-bit master
   * never rides it). Returns null when the GPU track is unavailable (no
   * compositeLinear on the facade, no WebGPU, missing dirty rect, or a
   * composite failure) — the caller then falls back to the legacy Worker 8-bit
   * 2D track with the stroke bitmap untouched.
   */
  async function commitOverwriteViaLinear(
    frame: Frame,
    request: PaintBakeRequest,
    gate: ReturnType<typeof resolveDepthBaseline>,
  ): Promise<{ result: PaintBakeResult; master?: HighDepthSource } | null> {
    const compositeLinear = pixels.render.compositeLinear;
    if (typeof compositeLinear !== 'function') return null;
    const { strokeBitmap, strokeOffset, targetLayer, canvasSize, strokeDirtyRect } = request;

    // Commit box: stroke dirty rect ∪ target layer placement rect, AA-margin
    // expanded, canvas clamped (the same derivation the Worker track crops
    // with — pinned by resolveOverwriteCommitBox's tests).
    const drawX = canvasSize.w / 2 + targetLayer.cx - targetLayer.bounding.w / 2;
    const drawY = canvasSize.h / 2 + targetLayer.cy - targetLayer.bounding.h / 2;
    const box = resolveOverwriteCommitBox(
      strokeDirtyRect,
      { x: drawX, y: drawY, w: targetLayer.bounding.w, h: targetLayer.bounding.h },
      canvasSize,
    );
    if (!box) return null;

    // Canvas texels → world coordinates (canvas origin = world (-w/2, -h/2)).
    let out;
    try {
      out = await compositeLinear({
        layers: [targetLayer],
        roi: asWorldShape({
          x: box.x - canvasSize.w / 2,
          y: box.y - canvasSize.h / 2,
          w: box.w,
          h: box.h,
        }),
        frame,
        stroke: { bitmap: strokeBitmap, offset: strokeOffset ?? { x: 0, y: 0 } },
        wantDisplayBlob: true,
      });
    } catch (err) {
      console.warn('[paint] compositeLinear failed, falling back to the Worker 2D track:', err);
      return null;
    }
    if (!out) return null;

    // The GPU track consumed the stroke pixels; the composed product bitmap is
    // now the transferable that rides the passthrough encode job.
    strokeBitmap.close();

    // Passthrough encode job: the Worker closes the transferable and hands the
    // same bitmap back as result.bitmap. The product rect is the commit box,
    // verbatim — out.width/height are the ROI texels at 1:1 (integral).
    const result = await pixels.image.paintBake({
      type: 'PAINT_BAKE',
      existingBitmap: null,
      existingLayerRect: null,
      strokeBitmap: out.bitmap,
      strokeOffset: { x: 0, y: 0 },
      canvasSize,
      isNewLayer: false,
      strokeDirtyRect: null,
      existingLayerBounding: null,
      preComposed: {
        rect: {
          x: box.x,
          y: box.y,
          w: out.width,
          h: out.height,
        },
      },
    });

    // Master: compositeLinear gated it on the document depth baseline (8-bit
    // docs get none); re-check the gate here so the contract holds at this
    // branch explicitly, then let the shared master gate verify dimensions.
    const master = out.highDepthSource && gate.registerHighDepth ? out.highDepthSource : undefined;
    return { result, ...(master ? { master } : {}) };
  }

  /**
   * Phase 3 (asset registration with the bake-precision identity) + Phase 4
   * (structural write) — the SHARED terminal of both the legacy Worker track
   * and the GPU overwrite track. High-depth master: register the product with
   * its REAL identity (linear working gamut, 16-bit f16) instead of the
   * sRGB/8-bit default. Write ordering per the AssetService contract: persist
   * the heavy `dec:` payload under the content hash BEFORE the light record
   * claims `dataFormat`, so the rawbuf predicate never claims bytes that are
   * not yet on disk. `register` then warms HighDepthCache from `highDepthData`
   * (the engine seam), so the first render of the committed layer samples the
   * same precision the drag preview showed.
   */
  async function finalizeCommit(
    frame: Frame,
    args: {
      request: PaintBakeRequest;
      canvasSize: { w: number; h: number };
      result: PaintBakeResult;
      master?: HighDepthSource;
      placement?: PaintBakePlacement;
    },
  ): Promise<void> {
    const { request, canvasSize, result, master, placement } = args;
    const { targetLayer, isNewLayer } = request;
    if (master) {
      await assets.storeDec(result.hash, master.data);
    }
    const asset = await assets.register({
      displayBlob: result.blob,
      width: result.cropW,
      height: result.cropH,
      precomputedHash: result.hash,
      ...(master
        ? {
            colorIdentity: { ...HIGH_DEPTH_MASTER_IDENTITY },
            highDepthData: master.data,
          }
        : {}),
    });
    pixels.image.writeBitmap(asset.url, result.bitmap);

    const cropCenterLocalX = result.cropX + result.cropW / 2;
    const cropCenterLocalY = result.cropY + result.cropH / 2;

    // Bake product through the shared pose-preserving rebaser (factory):
    // the crop rect is the product bounds, its center the world anchor.
    const completeLayer: Layer = {
      ...targetLayer,
      assetId: asset.assetId,
      src: asset.url,
      // Membership rides the same commit: the command uses this id to hang
      // the product layer off the caller-intended container (and the rest of
      // `placement` to create/migrate the container in the same undo step).
      ...(placement?.groupId ? { groupId: placement.groupId } : {}),
      ...LayerFactory.rebaseToBounds({
        x: cropCenterLocalX - result.cropW / 2 - canvasSize.w / 2,
        y: cropCenterLocalY - result.cropH / 2 - canvasSize.h / 2,
        w: result.cropW,
        h: result.cropH,
      }),
    };

    // ── Phase 4: Structural write. Raw writes only — the undo checkpoint is
    // the CALLER's (application policy, see the layering note in the header):
    // the caller closes one checkpoint over this whole write set, so one Undo
    // removes the stroke together with any container it formed.
    if (isNewLayer) {
      // Structural placement first (mirrors the craft place commands):
      // create the container, migrate the first member, then insert the new
      // layer at the precomputed index. All indices come from the caller's
      // placement snapshot — do NOT recompute against the frame after the
      // first addLayer (the store reducer is immutable; the snapshot is the
      // only index authority).
      if (placement?.group) {
        factory.addLayer(frame.id, placement.group.layer, placement.group.insertAt);
      }
      if (placement?.hostPatch) {
        actions.updateLayer(frame.id, placement.hostPatch.layerId, {
          groupId: placement.hostPatch.groupId,
        });
      }
      // Pass through the complete factory pipeline (expandLayers + cascade
      // calculation), ensuring the paint layer supports subsequent operations
      // like peel that generate child layers.
      factory.addLayer(frame.id, completeLayer, placement?.insertAt);
      factory.activate(frame.id, completeLayer.id);
    } else {
      actions.updateLayer(frame.id, completeLayer.id, {
        assetId: completeLayer.assetId,
        src: completeLayer.src,
        bounding: completeLayer.bounding,
        cx: completeLayer.cx,
        cy: completeLayer.cy,
        visibleShape: completeLayer.visibleShape,
      });
    }
  }

  return { commit };
}
