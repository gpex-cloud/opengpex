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

'use client';

import { EditorContextValue, EditorCommand, ClipboardLayerMetadata } from '@opengpex/editor/core/types';
import * as P from '@opengpex/editor/core/advanced/protocols';
import { LayerUtils } from '@opengpex/editor/core/layer/utils';
import { createFrameFromAsset } from '../frame/importers';
import { getClipBox } from '@opengpex/editor/core/helpers/selection';
import { stripCutLinkMetadata } from '@opengpex/editor/core/layer/cut-link';
import { geometry } from '@opengpex/editor/core/geometry';

/**
 * Shared body of Copy and Cut: route the active layer through the clip
 * decision table, write the product to the clipboard (rendered PNG for
 * external applications, the layer record for in-app paste) and, for Cut,
 * append the source mask in the same undo step.
 *
 * `feather` resolves from the active selection (selection-feather upgrade;
 * the payload form is an explicit override). A feathered partial
 * clip routes to the physical executor (the routing's `shouldRoutePhysical`.
 * forces it), so the clipboard PNG and the source hole are complementary
 * across the soft band, and the hole stays UNLINKED — feathering never
 * changes the clipboard boundary ruling. A whole-layer clip (no selection or
 * a covering one) ignores feather: feathering softens a selection contour,
 * and copying a whole layer has no contour.
 */
async function clipToClipboard(
  ctx: EditorContextValue,
  mode: 'copy' | 'cut',
  /** Caller-resolved selection policy (the plugin wrapper reads the user
   *  preference — core commands never read plugin config). Default: clear
   *  on Cut, the Photoshop behavior. */
  keepClipBoxAfter = false,
): Promise<void> {
  const { activeFrame, activeLayer, actions, state } = ctx;
  const isClipMode = state.interaction.interactionMode === 'clip';
  const latestLayer = (activeFrame && activeLayer)
    ? (actions.fast?.latestLayer?.(activeFrame.id, activeLayer.id) || activeLayer)
    : null;

  if (!activeFrame || !latestLayer || !isClipMode) {
    actions.setInteraction({ hud: { message: 'No editable layer selected', type: 'error' } });
    return;
  }
  // Cut edits the source (mask); Copy only reads it.
  if (mode === 'cut' && latestLayer.locked) {
    actions.setInteraction({ hud: { message: 'Layer is locked', type: 'error' } });
    return;
  }

  const result = await ctx.layers.clip.clipFragment(activeFrame, latestLayer, { mode });
  if (!result.newLayer || !result.clipboardUrl) {
    if (result.hud) actions.setInteraction({ hud: { message: result.hud, type: 'error' } });
    return;
  }

  await ctx.clipboard.writeByUrl(result.clipboardUrl, {
    layer: result.newLayer,
    sourceFrameId: activeFrame.id,
  });

  if (result.sourceMask) {
    // A clipboard Cut's hole is written UNLINKED (no assocLayerId): Cut and
    // Paste are two independent operations, the product goes to the
    // clipboard and never enters the document, and Paste inserts a plain
    // layer. Nothing merges back or degrades through this hole — it is
    // ordinary source content, like any hole whose fragment was deleted
    // (deletion never heals).
    const sourceMask = result.sourceMask;
    ctx.layers.factory.updateLayer(activeFrame.id, tx => {
      tx.edit(latestLayer.id).patch({
        vectorMasks: [...(latestLayer.vectorMasks || []), sourceMask],
      });
    });
  }

  // Selection lifecycle on landing. A Copy keeps the selection; a Cut
  // dissolves it (what it referred to is gone from the layer) unless the
  // user preference keeps the ants. A KEPT selection always CONVERGES onto
  // the fragment's cut outline (selection convergence): the ants describe
  // the taken piece, not the once-drawn region, so a follow-up Copy or re-cut
  // operates on exactly what the last operation took. Whole-layer and
  // contour-less products keep the drawn selection as-is (the helper returns
  // null). The caller (the plugin wrapper) resolves the user preference —
  // core commands never read plugin config (layering).
  if (mode === 'cut' && !keepClipBoxAfter) {
    actions.updateFrame(activeFrame.id, { confinement: null });
  } else if (result.newLayer && getClipBox(activeFrame) && result.confinement) {
    // Converge only when a selection existed (a whole-layer op with no
    // selection must not conjure one out of the fragment's bounds); the
    // projection itself rode the fragment result from the core.
    actions.updateFrame(activeFrame.id, { confinement: result.confinement });
  }
}


/**
 * CLIP_COMMANDS: Core clip and selection commands (Cut, Copy, Paste)
 */
export const LayerClipCommands = {
  copy: {
    id: P.ADV_LAYER_CLIP_COPY,
    name: 'Copy',
    category: 'Clipboard',
    // The Cmd+C / Ctrl+C shortcut lives on the ClipOptions plugin wrappers
    // (`clipboardCopy` / `clipboardCut`), which read the persisted feather
    // signal and delegate here with the payload — the same ownership split
    // as the Layer via Copy / Cut commands.
    execute: (ctx: EditorContextValue): Promise<void> => {
      const { assets } = ctx;
      return assets.withSession(async () => {
        try {
          await clipToClipboard(ctx, 'copy');
        } catch (err) {
          console.error('[ClipCommands] Copy operation failed:', err);
        }
      });
    },
  } as EditorCommand<{ keepClipBoxAfter?: boolean } | undefined, Promise<void>>,

  cut: {
    id: P.ADV_LAYER_CLIP_CUT,
    name: 'Cut',
    category: 'Clipboard',
    undoable: true,
    execute: (ctx: EditorContextValue, payload?: { keepClipBoxAfter?: boolean }): Promise<void> => {
      const { assets } = ctx;
      return assets.withSession(async () => {
        try {
          await clipToClipboard(ctx, 'cut', payload?.keepClipBoxAfter);
        } catch (err) {
          console.error('[ClipCommands] Cut operation failed:', err);
        }
      });
    },
  } as EditorCommand<{ keepClipBoxAfter?: boolean } | undefined, Promise<void>>,

  paste: {
    id: P.ADV_LAYER_CLIP_PASTE,
    name: 'Paste',
    undoable: true,
    execute: async (ctx: EditorContextValue, payload?: ClipboardLayerMetadata | { e?: ClipboardEvent }): Promise<void> => {
      const { activeFrame, activeLayer, clipboard, actions, state } = ctx;

      try {
        // ═══ Step 1: Read clipboard → always returns { metadata?, blob? } ═══
        let meta: ClipboardLayerMetadata | undefined = (payload && 'assetId' in payload) ? payload : undefined;
        const event = (payload && 'e' in payload) ? payload.e : undefined;
        let blob: Blob | undefined = undefined;

        if (!meta) {
          const res = await clipboard.read(event);
          meta = res?.metadata;
          blob = res?.blob;
        }

        // Neither metadata nor blob available → abort
        if (!meta && !blob) return;

        // ═══ Step 2: Adjudicate the paste target ═══
        // No open frame → the only destination is a new frame (silent).
        // Same-frame copy → a new layer pasted in place, no dialog.
        // Cross-frame / external → the user picks the destination.
        const sourceLayer = meta?.layer;
        const sourceFrame = meta?.sourceFrameId ? state.frames.byId[meta.sourceFrameId] : undefined;
        const isSameFrame = !!(sourceLayer && meta!.sourceFrameId === activeFrame?.id);
        let target: 'layer' | 'frame';
        if (!activeFrame) {
          target = 'frame';
        } else if (isSameFrame) {
          target = 'layer';
        } else {
          const choice = await actions.askChoice("Paste Image", [
            { id: 'layer', label: 'New Layer', description: 'Add to current creation as a new layer', icon: 'Layers', iconGradient: 'from-indigo-500 to-purple-600' },
            { id: 'frame', label: 'New Frame', description: 'Start a brand-new independent creation', icon: 'PlusSquare', iconGradient: 'from-amber-500 to-orange-600' },
          ]);
          if (choice === null) return; // User cancelled
          target = choice as 'layer' | 'frame';
        }

        // ═══ Step 3A: Paste as a new frame ═══
        // High-fidelity first: an image layer with a crop window REFERENCES the
        // original asset (bit depth / gamut ride along) — the cold start (no
        // open frame) and cross-frame destinations share this path. Falls back
        // to the 8-bit PNG when the asset cannot be resolved.
        if (target === 'frame') {
          const source = sourceLayer?.type === 'image' ? sourceLayer : undefined;
          if (source?.visibleShape && source.assetId) {
            // Warm the pool so the assembler's asset lookup hits (cold after reload).
            try {
              await ctx.assets.hydrate(new Set([source.assetId]));
            } catch {
              // IndexedDB unavailable — the assembler's own lookup falls back
            }
            const created = await createFrameFromAsset(ctx, {
              assetId: source.assetId,
              bounding: source.bounding,
              visibleShape: source.visibleShape.rect,
              displayName: `Pasted Image ${new Date().toLocaleTimeString()}`,
            });
            if (created) return;
          }
          if (blob) {
            const file = new File(
              [blob],
              `Pasted Image ${new Date().toLocaleTimeString()}.png`,
              { type: blob.type || 'image/png' }
            );
            await actions.adv.frame.create.trunk.execute({ source: file });
          } else if (sourceLayer?.type === 'image') {
            // An image layer was announced but its pixels cannot be resolved
            // and no PNG projection exists — degrade honestly.
            actions.setInteraction({
              hud: { message: 'New Frame failed — source data is unavailable', type: 'error' }
            });
          }
          return;
        }

        // ═══ Step 3B: Paste as a layer into the active frame ═══
        if (!activeFrame) return; // target 'layer' implies an open frame
        const targetGroupId = activeLayer?.type === 'group' ? activeLayer.id : activeLayer?.groupId;
        const insertIndex = ctx.layers.factory.getInsertIndexAbove(activeFrame, activeLayer?.id);

        // Availability probe: same-frame references the pooled source directly
        // (no probing). Cross-frame requires EVERY asset the layer references —
        // its own pixels plus each bitmap mask's — to still resolve: `hydrate`
        // skips ids already in the pool and otherwise reloads the persisted
        // light record from IndexedDB, covering warm-pool and after-reload in
        // one call. An image layer that fails this is a DEGRADATION (8-bit
        // fallback + HUD notice); external payloads and non-image layers are not.
        let usable = isSameFrame;
        if (!usable && sourceLayer?.type === 'image') {
          const assetIds = LayerUtils.collectAssetIds([sourceLayer])[sourceLayer.id] ?? [];
          usable = assetIds.length > 0;
          for (const assetId of usable ? assetIds : []) {
            try {
              await ctx.assets.hydrate(new Set([assetId]));
            } catch {
              // IndexedDB unavailable — the get below answers from the pool alone
            }
            if (!ctx.assets.getPooled(assetId)) {
              usable = false;
              break;
            }
          }
        }

        if (usable) {
          // ── Logical path: insert by reference, zero re-encode. The asset
          // id inherited from the clipboard resolves its preview through
          // getObjectURL on demand, so a stale objectURL never matters. ──
          const source = sourceLayer!;
          const {
            id: _id, locked: _locked, interactive: _inter, hostId: _hostId,
            ...layerWithoutId
          } = source;
          // The clipboard is a boundary for cut links and lineage: Cut and
          // Paste are independent operations, so the pasted layer is a plain
          // new layer even when pasted into the frame it was cut from. Its
          // `assocMaskId` / `sourceLayerId` must not survive — otherwise
          // Merge Back would restore the source from it and merging with the
          // source would treat it as a cut fragment, as if the paste
          // continued the cut.
          // (The clipboard Cut's source hole is unlinked for the same reason,
          // see the clipboard Cut above.)
          const pastedMetadata = stripCutLinkMetadata(source.metadata);
              // Pose rule: identical canvas sizes share one
          // world coordinate system → keep the source pose verbatim (branch
          // frames match their parent's canvas — in-place paste). Different
          // sizes → re-derive the pose so the CONTENT center — cx is a pose
          // value, not a position: content world center = cx + O(rect.origin)
          // — lands on the target canvas center (world origin).
          const sameCanvas = !!sourceFrame
            && sourceFrame.canvas.w === activeFrame.canvas.w
            && sourceFrame.canvas.h === activeFrame.canvas.h;
          const centered = geometry.transform.computeFragmentCenter(
            { x: 0, y: 0 },
            { x: source.visibleShape?.rect.x ?? 0, y: source.visibleShape?.rect.y ?? 0 },
            source.rotation ?? 0,
            source.flip ?? { h: false, v: false },
          );
          const pose = sameCanvas
            ? { cx: source.cx, cy: source.cy }
            : { cx: centered.x, cy: centered.y };
          const smartName = ctx.layers.factory.getNewLayerNameFor(
            activeFrame, `${source.name} Copy`
          );
          const newLayer = ctx.layers.factory.createLayer(layerWithoutId.type, {
            ...layerWithoutId,
            metadata: pastedMetadata,
            cx: pose.cx,
            cy: pose.cy,
            birthCenter: { cx: pose.cx, cy: pose.cy },
            groupId: targetGroupId,
            name: smartName,
            vectorMasks: ctx.layers.factory.cleanInheritedVectorMasks(layerWithoutId.vectorMasks),
            bitmapMasks: ctx.layers.factory.cleanInheritedBitmapMasks(layerWithoutId.bitmapMasks),
            filters: ctx.layers.factory.cleanInheritedFilters(layerWithoutId.filters),
            effects: ctx.layers.factory.cleanInheritedEffects(layerWithoutId.effects),
          });
          ctx.layers.factory.addLayer(activeFrame.id, newLayer, insertIndex);
        } else if (blob) {
          // ── Physical fallback: 8-bit blob re-ingest ──
          if (sourceLayer?.type === 'image') {
            actions.setInteraction({
              hud: { message: 'Pasted as 8-bit — original layer data is unavailable', type: 'info' }
            });
          }
          const newLayer = await ctx.layers.factory.createLayerFromBlob(blob, activeFrame);
          if (targetGroupId) {
            newLayer.groupId = targetGroupId;
          }
          ctx.layers.factory.addLayer(activeFrame.id, newLayer, insertIndex);
        } else if (sourceLayer?.type === 'image') {
          // Degraded payload with no blob at all — nothing to materialize.
          actions.setInteraction({
            hud: { message: 'Paste failed — source data is unavailable', type: 'error' }
          });
        }
      } catch (err) {
        console.error('[ClipCommands] Paste operation failed:', err);
      }
    }
  } as EditorCommand<ClipboardLayerMetadata, Promise<void>>,

  toMask: {
    id: P.ADV_LAYER_CLIP_TO_MASK,
    name: 'Apply as Layer Mask',
    undoable: true,
    execute: async (ctx: EditorContextValue, payload?: { layerId?: string }): Promise<void> => {
      const { activeFrame, activeLayer, actions, layers } = ctx;
      if (!activeFrame) return;

      const box = getClipBox(activeFrame);
      if (!box) {
        actions.setInteraction({
          hud: { message: 'No active selection', type: 'error' }
        });
        return;
      }

      // Resolve target layer: explicit payload > activeLayer
      const targetLayerId = payload?.layerId ?? activeLayer?.id;
      if (!targetLayerId) {
        actions.setInteraction({
          hud: { message: 'No target layer', type: 'error' }
        });
        return;
      }
      const targetLayer = actions.fast?.latestLayer?.(activeFrame.id, targetLayerId) || activeFrame.layers.byId[targetLayerId];
      if (!targetLayer) {
        actions.setInteraction({
          hud: { message: 'Target layer not found', type: 'error' }
        });
        return;
      }
      if (targetLayer.locked) {
        actions.setInteraction({
          hud: { message: 'Layer is locked', type: 'error' }
        });
        return;
      }

      // Feather source decree (selection-feather upgrade): the selection
      // entity owns the feather — no command parameter exists.
      const feather = box.feather ?? 0;

      // ═══ Unified VectorMask path (regular + irregular) ═══
      // Project the selection to the target layer's local space *first* so the
      // mask geometry is expressed in the same coordinate system as the layer's
      // visibleShape. This fixes a latent misalignment for posed layers
      // (rotated/flipped/off-center): the previous regular-branch fed a
      // frame-local shape straight to applyMask, which only happened to align
      // for trunk layers (cx=cy=0, no rotation/flip). Mirrors the drill path.
      const layerPoly = geometry.polygon.frameLocalToLayerLocal(box, activeFrame, targetLayer);
      const localShape = geometry.polygon.polygonToShape(layerPoly);

      // Area guard (replaces the old `!maskAsset` guard from the bitmap path):
      // a degenerate selection (single click, collinear points) yields an
      // empty/near-zero path. Applying it would silently append an invalid mask
      // (layer vanishes or no-ops) with no user feedback. Early-out with the
      // same red pulse the removed bitmap branch used. Also covers the empty
      // degenerate-rect case the regular branch previously ignored.
      if (localShape.rect.w <= 0 || localShape.rect.h <= 0) {
        actions.setInteraction({
          hud: { message: 'Area is empty', type: 'error' }
        });
        return;
      }

      // polygonToShape recognizes 4-point rects / ellipse approximations as
      // rect/circle shapes, everything else as a path shape (absolute pathData,
      // multi-ring evenodd supported). All variants become a VectorMask via
      // applyMask → getNewVectorMask, appended to vectorMasks. No BitmapMask is
      // produced here anymore.
      layers.factory.updateLayer(activeFrame.id, tx => {
        tx.edit(targetLayer.id).applyMask(localShape, { feather });
      });

      // NOTE: Selection is intentionally preserved after applying mask.
      // The user may want to apply the same selection to other layers,
      // continue refining, or use it for further operations. This matches
      // the `drill` command's behavior and the Photoshop convention where
      // masks are non-destructive to selections. Users can explicitly clear
      // via "Clear Selection" (double-click / resetBox command) if desired.
    },
  } as EditorCommand<{ layerId?: string } | undefined, Promise<void>>,

  drill: {
    id: P.ADV_LAYER_CLIP_DRILL,
    name: 'Delete Selection',
    undoable: true,
    execute: async (ctx: EditorContextValue): Promise<void> => {
      const { activeFrame, activeLayer, actions } = ctx;
      const isClipActive = ctx.state.interaction.interactionMode === 'clip';
      if (!activeFrame || !activeLayer || !isClipActive) return;

      try {
        const latestLayer = actions.fast?.latestLayer?.(activeFrame.id, activeLayer.id) || activeLayer;
        if (latestLayer.locked) {
          actions.setInteraction({
            hud: { message: 'Layer is locked', type: 'error' }
          });
          return;
        }

        const box = getClipBox(activeFrame);
        if (!box) {
          actions.setInteraction({
            hud: { message: 'No active selection', type: 'error' }
          });
          return;
        }

        // Feather source decree (selection-feather upgrade): the selection
        // entity owns the feather — no command parameter exists.
        const feather = box.feather ?? 0;

        // ═══ VectorMask path: add inverted VectorMask (no offscreen, no seam) ═══
        // Irregular (path) selections project through the polygon path so multi-ring
        // geometry survives; regular (rect/circle) selections project via shape space.
        const drillShape = geometry.polygon.polygonToShape(box);
        const localShape = drillShape.type === 'path'
          ? geometry.polygon.polygonToShape(geometry.polygon.frameLocalToLayerLocal(box, activeFrame, latestLayer))
          : geometry.shape.frameLocalToLayerLocal(drillShape, activeFrame, latestLayer);

        ctx.layers.factory.updateLayer(activeFrame.id, tx => {
          tx.edit(latestLayer.id).applyMask(localShape, { inverted: true, feather });
        });

        // NOTE: Selection is intentionally preserved after drill.
        // Unlike toMask (which is a "finalize" operation), drill is an
        // editing action — the user expects the marching ants to remain
        // so they can drill again, switch layers, or continue editing
        // with the same selection. This matches Photoshop's Delete behavior.
      } catch (err) {
        console.error('[ClipCommands] Drill selection failed:', err);
      }
    },
  } as EditorCommand<{ feather?: number } | undefined, Promise<void>>
};
