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
 * stroke increments on two explicit tracks:
 *   - Overwrite commits (`isNewLayer === false`): GPU mandatory via
 *     `pixels.render.compositePainting` in the premultiplied linear domain,
 *     followed by a Worker pre-composed passthrough encode. Failures throw
 *     instead of falling back to 8-bit 2D compositing.
 *   - New-layer commits (`isNewLayer === true`): CPU Worker (crop + WebP
 *     encode + hash) on the gesture hot path, where an 80-220ms main-thread
 *     stall is unacceptable.
 * The two families share the trio SHAPE (composite → register → cache-warm)
 * and pose conventions differ: bake products RESET pose (bakedLayerPatch),
 * paint products PRESERVE pose (LayerFactory.rebaseToBounds — the crop box
 * becomes the new center).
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

import { Frame, Layer, asWorldShape, asLocalRect } from '@opengpex/editor/core/types';
import type { PixelService, AssetService, EditorActions } from '@opengpex/editor/core/types';
import type { PaintBakeResult } from '@opengpex/editor/core/engine/protocol/results';
import type { HighDepthSource } from '@opengpex/editor/core/engine/sources/HighDepthCache';
import { tellIsHighDepth, HIGH_DEPTH_WORKING_IDENTITY } from '@opengpex/editor/core/color/policy';
import { AA_MARGIN } from '@opengpex/editor/core/geometry/margins';
import { getRectUnion, inflateRect } from '@opengpex/editor/core/geometry/operators/space';
import { snapLocalRectToLatticeExpanded } from '@opengpex/editor/core/geometry/operators/snapping';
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
   * this service (`compositePainting`) and registered straight from there — a
   * session-supplied overwrite master is still dropped with a warning.
   */
  highDepthSource?: HighDepthSource;
}

// ─── Commit-box derivation (pure) ───────────────────────────────────────────────

/**
 * The COMMIT BOX — the GPU linear-composite overwrite track's product rect,
 * derived as an operator composition: the union of the stroke's dirty rect and
 * the target layer's placement rect (`getRectUnion`), inflated by the AA margin
 * (the feathered stroke rim lives outside the raw dirty rect — `inflateRect`),
 * snapped outward onto the integer pixel lattice (floor origin / ceil extent —
 * `snapLocalRectToLatticeExpanded`), then clamped to the canvas. A stroke
 * landing anywhere OTHER than the top-left corner yields a box with the SAME
 * non-zero offset — the derivation never slides content toward the origin.
 *
 * Pure so the unit tests pin the derivation without any service wiring.
 * Returns null when there is no dirty rect or for a degenerate (non-positive)
 * clamped extent; the overwrite commit path treats null as a fatal error.
 */
export function resolveOverwriteCommitBox(
  strokeDirtyRect: { x: number; y: number; w: number; h: number } | null,
  layerRect: { x: number; y: number; w: number; h: number } | null,
  canvasSize: { w: number; h: number },
): { x: number; y: number; w: number; h: number } | null {
  if (!strokeDirtyRect) return null;
  const union = layerRect ? getRectUnion(strokeDirtyRect, layerRect) : strokeDirtyRect;
  const padded = inflateRect(union, AA_MARGIN);
  // The rects above are CANVAS-LOCAL coordinates (identical to frame-local
  // space: top-left origin on the document pixel lattice), so the LocalRect
  // brand is truthful here and the lattice snap accepts it as-is.
  const snapped = snapLocalRectToLatticeExpanded(asLocalRect(padded));
  // Canvas clamp + degenerate null stay INLINE on purpose. getRectIntersection
  // is the wrong operator for this step: its null gate is a "minimum visible
  // intersection" semantic — with minSize = 0 a zero-width intersection still
  // returns a rect — while this contract normalizes ANY non-positive extent
  // to null. The two semantics diverge exactly at w === 0 / h === 0.
  const x0 = Math.max(0, snapped.x);
  const y0 = Math.max(0, snapped.y);
  const x1 = Math.min(canvasSize.w, snapped.x + snapped.w);
  const y1 = Math.min(canvasSize.h, snapped.y + snapped.h);
  const w = x1 - x0;
  const h = y1 - y0;
  if (w <= 0 || h <= 0) return null;
  return { x: x0, y: y0, w, h };
}

/**
 * Canvas-space top-left origin of an unrotated bitmap layer's placement box.
 *
 * Paint and retouch layers are placed as unrotated axis-aligned bitmaps via
 * `(cx, cy, bounding.w, bounding.h)` relative to the canvas center. This
 * intentionally differs from `getLayerBoundingBox`, which derives bounds from
 * the layer's transformed `visibleShape` rather than its unrotated pixel
 * placement origin.
 */
function getLayerCanvasOrigin(
  layer: Layer,
  canvasSize: { w: number; h: number },
): { x: number; y: number } {
  return {
    x: canvasSize.w / 2 + layer.cx - layer.bounding.w / 2,
    y: canvasSize.h / 2 + layer.cy - layer.bounding.h / 2,
  };
}

export function createPaintOperations(
  pixels: PixelService,
  assets: AssetService,
  actions: EditorActions,
  factory: LayerService['factory'],
) {
  /**
   * commit — finalize a PaintBakeRequest: composite overwrite strokes on the
   * mandatory GPU linear-composite track (throwing on failure — never falling
   * back to 8-bit 2D compositing), route new-layer strokes through the Worker
   * track, register the product asset (with its 16-bit master when permitted),
   * and apply the raw structural writes. Undo checkpointing stays with the
   * caller. Main-thread cost stays <5ms per stroke; WebP encoding (80-220ms)
   * runs off the main thread.
   */
  async function commit(frame: Frame, request: PaintBakeRequest): Promise<void> {
    // ── Document depth gate (enforced across all master-producing branches) ──
    // The document's OWN asset bit depth is the authority (same as export): a
    // document deeper than 8-bit (16 or 32) may register the f16 master; an
    // 8-bit document only ever lands an 8-bit WebP product — a participating
    // layer's format never inflates the product.
    const highDepthAllowed = tellIsHighDepth(frame.assetId ? assets.get(frame.assetId)?.bitDepth : undefined);

    // ── Track routing ──
    //   - Overwrite (`isNewLayer === false`): GPU linear-composite mandatory
    //     (throws if dirty rect, WebGPU compositePainting, commit box, or GPU
    //     compositing fails — never silently collapses 16-bit layers to 8-bit).
    //   - New layer (`isNewLayer === true`): CPU Worker crop + WebP encode.
    let result: PaintBakeResult;
    let gpuTrack: { result: PaintBakeResult; master?: HighDepthSource } | null = null;
    if (!request.isNewLayer) {
      if (!request.strokeDirtyRect) {
        throw new Error('[paint] Overwrite commit requires a non-null strokeDirtyRect');
      }
      gpuTrack = await commitOverwriteViaLinear(frame, request);
      result = gpuTrack.result;
    } else {
      result = await pixels.image.paintBake({
        type: 'PAINT_BAKE',
        strokeBitmap: request.strokeBitmap,
        strokeOffset: request.strokeOffset ?? { x: 0, y: 0 },
        canvasSize: request.canvasSize,
        isNewLayer: true,
        strokeDirtyRect: request.strokeDirtyRect,
      });
    }

    // ── Master gate (adjudicated strictly by source branch) ──
    // High-depth masters stay on the main thread (never round-tripped through
    // the Worker). Each commit track owns a single authoritative master source
    // so the 8-bit display track and 16-bit master can never disagree:
    //   - GPU linear overwrite track: trusts only `gpuTrack.master` from
    //     `compositePainting` after enforcing the document depth gate and exact
    //     product dimensions; any session-supplied `request.highDepthSource` is
    //     dropped with a warning because overwrite commits register the
    //     composite-produced master, never an uncomposited stroke buffer.
    //   - New-layer track: trusts `request.highDepthSource` after enforcing the
    //     document depth gate and exact product dimensions.
    let master: HighDepthSource | undefined;
    if (gpuTrack) {
      if (request.highDepthSource) {
        console.warn(
          '[paint] session-supplied master dropped: overwrite commits register the composite-produced master',
        );
      }
      const gpuCandidate = gpuTrack.master;
      if (gpuCandidate) {
        if (!highDepthAllowed) {
          console.warn('[paint] highDepthSource dropped: 8-bit document registers no 16-bit master');
        } else if (gpuCandidate.width !== result.cropW || gpuCandidate.height !== result.cropH) {
          console.warn(
            `[paint] highDepthSource dropped: dimension mismatch (${gpuCandidate.width}x${gpuCandidate.height} vs ${result.cropW}x${result.cropH})`,
          );
        } else {
          master = gpuCandidate;
        }
      }
    } else {
      const sessionCandidate = request.highDepthSource;
      if (sessionCandidate) {
        if (!highDepthAllowed) {
          console.warn('[paint] highDepthSource dropped: 8-bit document registers no 16-bit master');
        } else if (sessionCandidate.width !== result.cropW || sessionCandidate.height !== result.cropH) {
          console.warn(
            `[paint] highDepthSource dropped: dimension mismatch (${sessionCandidate.width}x${sessionCandidate.height} vs ${result.cropW}x${result.cropH})`,
          );
        } else {
          master = sessionCandidate;
        }
      }
    }

    // ── Phase 3 + 4 (see finalizeCommit) ──
    return finalizeCommit(frame, {
      request,
      result,
      master,
    });
  }

  /**
   * The mandatory GPU overwrite track: composite target-layer ∪ stroke in the
   * premultiplied LINEAR domain via `pixels.render.compositePainting`, then send
   * the finished product to the Worker as a PRE-COMPOSED passthrough job (the
   * Worker only re-encodes WebP + hash off the main thread — the 16-bit master
   * never rides it). Never returns null: missing WebGPU compositePainting,
   * degenerate commit box, or composite failure throws with `[paint]` context.
   */
  async function commitOverwriteViaLinear(
    frame: Frame,
    request: PaintBakeRequest,
  ): Promise<{ result: PaintBakeResult; master?: HighDepthSource }> {
    const compositePainting = pixels.render.compositePainting;
    if (typeof compositePainting !== 'function') {
      throw new Error('[paint] Overwrite commit requires WebGPU compositePainting');
    }
    const { strokeBitmap, strokeOffset, targetLayer, canvasSize, strokeDirtyRect } = request;

    // Commit box: stroke dirty rect ∪ target layer placement rect, AA-margin
    // expanded, canvas clamped (pinned by resolveOverwriteCommitBox's tests).
    const origin = getLayerCanvasOrigin(targetLayer, canvasSize);
    const box = resolveOverwriteCommitBox(
      strokeDirtyRect,
      { x: origin.x, y: origin.y, w: targetLayer.bounding.w, h: targetLayer.bounding.h },
      canvasSize,
    );
    if (!box) {
      throw new Error('[paint] Overwrite commit box derivation failed (degenerate or empty rect)');
    }

    // Canvas texels → world coordinates (canvas origin = world (-w/2, -h/2)).
    let out;
    try {
      out = await compositePainting({
        layers: [targetLayer],
        roi: asWorldShape({
          x: box.x - canvasSize.w / 2,
          y: box.y - canvasSize.h / 2,
          w: box.w,
          h: box.h,
        }),
        frame,
        stroke: { bitmap: strokeBitmap, offset: strokeOffset ?? { x: 0, y: 0 } },
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`[paint] Overwrite compositePainting failed: ${detail}`, { cause: err });
    }
    if (!out) {
      throw new Error('[paint] Overwrite compositePainting returned no output');
    }

    // The GPU track consumed the stroke pixels; the composed product bitmap is
    // now the transferable that rides the passthrough encode job.
    strokeBitmap.close();

    // Passthrough encode job: the Worker closes the transferable and hands the
    // same bitmap back as result.bitmap. The product rect is the commit box,
    // verbatim — out.width/height are the ROI texels at 1:1 (integral).
    const result = await pixels.image.paintBake({
      type: 'PAINT_BAKE',
      strokeBitmap: out.bitmap,
      strokeOffset: { x: 0, y: 0 },
      canvasSize,
      isNewLayer: false,
      strokeDirtyRect: null,
      preComposed: {
        rect: {
          x: box.x,
          y: box.y,
          w: out.width,
          h: out.height,
        },
      },
    });

    // Forward compositePainting's high-depth output as a candidate; commit()'s
    // source-branch master gate enforces the document depth gate and exact
    // product dimensions before registration.
    return { result, ...(out.highDepthSource ? { master: out.highDepthSource } : {}) };
  }

  /**
   * Phase 3 (asset registration with the bake-precision identity) + Phase 4
   * (structural write) — the SHARED terminal of both the new-layer Worker
   * track and the GPU overwrite track. High-depth master: register the product
   * with its REAL identity (linear working gamut, 16-bit f16) instead of the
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
      result: PaintBakeResult;
      master?: HighDepthSource;
    },
  ): Promise<void> {
    const { request, result, master } = args;
    const { targetLayer, isNewLayer, canvasSize, placement } = request;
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
            colorIdentity: { ...HIGH_DEPTH_WORKING_IDENTITY },
            highDepthData: master.data,
          }
        : {}),
    });
    pixels.image.writeBitmap(asset.url, result.bitmap);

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
        x: result.cropX - canvasSize.w / 2,
        y: result.cropY - canvasSize.h / 2,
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
