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
 * Layer merging — the bake executor and the product-type table in one module.
 * Single entry `mergeLayers` (the counterpart of `clipFragment`), consumed by
 * mergeSelected, mergeDown and mergeVisible — the COMPOSITING entries: the
 * user's picture must survive. Restoring a source (Merge Back / Merge
 * Fragments) is a different family and does not go through here.
 *
 * Merging is ALWAYS a bake: the participants are composited as seen into the
 * BOTTOM participant as one physical bitmap (`nature: 'physical'`). The
 * product type comes from `resolveMergedType`; every craft payload is
 * stripped because the pixels now carry that content. Cross-group
 * participation is NOT a refusal: the product anchors to the BOTTOM
 * participant (its group membership wins), so merging across a group edge is
 * explicit intent.
 *
 * A merge yields ONE stacking slot. When a non-participant layer sits between
 * the participants and overlaps a participant above it, the picture changes
 * whichever slot the product takes — that is inherent to merging non-adjacent
 * layers, not a defect of the bake. It is accepted, never refused: the merge
 * runs and the HUD names the in-between layers (`findStackingConflicts`).
 *
 * Participants are always ordered bottom to top: the composite stacking
 * order and the survivor choice depend on it.
 *
 * The only refusals are two pre-route guards, outside any table: fewer than
 * two participants, and any group participant (groups are containers, not
 * pixel layers — there is no merge semantics for them). Groups never reach
 * this resolver on UI paths (the Layers drawer cannot mark a group, and
 * merge visible filters its visible set); the guard exists for programmatic
 * callers.
 *
 * @module core/layer/services/merging
 */

import { EditorActions, Frame, GeometryService, Layer, LayerService } from '@opengpex/editor/core/types';
import { isClipEligibleLayer, resolveClipBaseId } from '../cmask';
import { stripCutLinkMetadata } from '../cut-link';

export type MergeStrategyOp = 'bake' | 'noop';

export interface MergeStrategyAction {
  readonly op: MergeStrategyOp;
  /** Set when the merge is refused (`noop`); the command surfaces it as HUD. */
  readonly hud?: string;
}

/**
 * Resolve the merge strategy for a participant set (ordered bottom to top).
 * Pure: reads only the layer records. Two guards: fewer than two
 * participants, and any group participant. Groups never reach here on UI
 * paths (the Layers drawer cannot mark a group, and merge visible filters
 * its visible set); the guard exists for programmatic callers of
 * `mergeLayers`. Everything else bakes.
 */
export function resolveMergeStrategy(
  participants: readonly Layer[],
): MergeStrategyAction {
  if (participants.length < 2) return { op: 'noop', hud: 'Need at least 2 layers to merge.' };
  if (participants.some(l => l.type === 'group')) {
    return { op: 'noop', hud: 'Cannot merge group layers' };
  }
  return { op: 'bake' };
}

/**
 * Find the non-participant layers whose stacking against the merged result
 * will differ from what is on screen now.
 *
 * The product takes the BOTTOM participant's slot, so every other participant
 * drops to that slot. A layer X left in between used to be covered by the
 * participants above it; after the merge it sits on top of their pixels. The
 * picture can only change where X and such a participant share area, hence
 * the test: X lies strictly between the bottom and the top participant in the
 * frame's z order, and X's world bounding box intersects the bounding box of
 * at least one participant ABOVE it. Participants below X keep their relative
 * order with X and are irrelevant.
 *
 * Pure geometry on bounding boxes — deliberately conservative: transparent
 * pixels inside a bounding box, masks and blend modes are not inspected, so a
 * hit means "may change", never "does change". Hidden layers, groups (no
 * pixels of their own) and hosted sub-layers (covered by their host) are
 * never reported. Reads the frame's own z order, so the participants may be
 * passed in any order. Returned bottom to top.
 */
export function findStackingConflicts(
  frame: Frame,
  participants: readonly Layer[],
  geometry: GeometryService,
): Layer[] {
  const order = frame.layers.order;
  const participantIds = new Set(participants.map(l => l.id));
  const indices = participants.map(l => order.indexOf(l.id)).filter(i => i >= 0);
  if (indices.length < 2) return [];
  const bottom = Math.min(...indices);
  const top = Math.max(...indices);

  const conflicts: Layer[] = [];
  for (let i = bottom + 1; i < top; i++) {
    const between = frame.layers.byId[order[i]];
    if (!between || participantIds.has(between.id)) continue;
    if (!between.visible || between.type === 'group' || between.hostId) continue;

    // Exact continuous bounds (getLayerBoundingBox never lattice-snaps):
    // this is a relative-geometry overlap test. An outward integer snap
    // would inflate a box that merely TOUCHES the sandwich by up to a pixel
    // and falsely report a stacking conflict for layers that never overlap
    // the content.
    const box = geometry.space.getLayerBoundingBox(between);
    const coveredNow = participants.some(p =>
      order.indexOf(p.id) > i &&
      geometry.space.getRectIntersection(box, geometry.space.getLayerBoundingBox(p)) !== null
    );
    if (coveredNow) conflicts.push(between);
  }
  return conflicts;
}

/** HUD text for a merge that changed the stacking against in-between layers. */
export function stackingNotice(conflicts: readonly Layer[]): string | undefined {
  if (conflicts.length === 0) return undefined;
  const subject = conflicts.length === 1
    ? `layer "${conflicts[0].name}" in between now sits`
    : `${conflicts.length} layers in between now sit`;
  return `Merged. Stacking changed: ${subject} above the merged result.`;
}

/**
 * collectGroupRasterizeMembers — the participant set for a group rasterize,
 * bottom-to-top in the frame's z order: every HOST member of the group
 * (`groupId` pointing at it, no `hostId` — hosted triplet sub-layers are
 * pulled in by the compositor with their hosts and must not be listed).
 *
 * Split into visible (bake participants) and hidden (discarded, never
 * baked — Photoshop Merge Group semantics) so the caller can drive both
 * the merge and the discard from one read.
 */
export function collectGroupRasterizeMembers(
  frame: Frame,
  groupId: string,
): { visible: Layer[]; hidden: Layer[] } {
  const members = frame.layers.order
    .map(id => frame.layers.byId[id])
    .filter(l => l && l.groupId === groupId && !l.hostId);
  return {
    visible: members.filter(l => l.visible),
    hidden: members.filter(l => !l.visible),
  };
}

export interface MergeOptions {
  /** Success HUD for the bake. */
  readonly physicalSuccessHud?: string;
  /** Error HUD for a failed bake; defaults to a generic failure. */
  readonly errorHud?: string;
}

export function createMergeOperations(
  geometry: GeometryService,
  layers: LayerService,
  actions: EditorActions,
): { mergeLayers: (frame: Frame, participants: readonly Layer[], options?: MergeOptions) => Promise<MergeStrategyOp> } {
  const deps: MergeDeps = { geometry, layers, actions };

  /**
   * Single entry for the merge commands: guard the participant set, then
   * bake. A refused merge surfaces the HUD message. Returns the outcome.
   */
  async function mergeLayers(
    frame: Frame,
    participants: readonly Layer[],
    options?: MergeOptions,
  ): Promise<MergeStrategyOp> {
    const strategy = resolveMergeStrategy(participants);
    if (strategy.op === 'noop') {
      if (strategy.hud) actions.setInteraction({ hud: { message: strategy.hud, type: 'error' } });
      return 'noop';
    }
    // Detect on the pre-merge frame: the bake rewrites the survivor and
    // removes the other participants, after which the gap no longer exists.
    const notice = stackingNotice(findStackingConflicts(frame, participants, geometry));
    await physicalMerge(deps, frame, participants, options, notice);
    return strategy.op;
  }

  return { mergeLayers };
}

// ─── Executors and shared pure helpers ───────────────────────────────────────

/** Services an executor needs to mutate the frame and surface HUD messages. */
export interface MergeDeps {
  readonly geometry: GeometryService;
  readonly layers: LayerService;
  readonly actions: EditorActions;
}

// ─── Bake product type inference ─────────────────────────────────────────────

/**
 * The bake branch never sees group participants (the guard intercepts them),
 * so this table is total over craft/image/vector mixes.
 */
// P5: the paint kind merged into image — every bake merge product is an
// image layer; provenance (mosaic canvas etc.) lives in `metadata.sourceTool`
// stamps, and cross-kind payload hygiene still runs through
// `{ crafts: undefined }` (baked products drop the container wholesale).



// ─── Executors ───────────────────────────────────────────────────────────────

/**
 * The bake executor: composite the participants as seen into the BOTTOM
 * participant as one physical bitmap.
 *
 * Phase numbering below follows execution order:
 *   Phase 2  bake (composite → register → warm, services/baking.ts)
 *   Phase 3  cut-link metadata handling (survivor lineage strip)
 *   Phase 4  commit — type/payload strip, remove participants
 *   Phase 5  demote outside children of participants to plain layers
 *
 * `stackingNoticeHud`, when set, replaces the success HUD (see
 * `findStackingConflicts`); it is resolved by the caller on the pre-merge
 * frame.
 *
 * Phase ordering is load-bearing: removeLayers with `'ignore-link'` never touches
 * the sources' masks, and the survivor's own mask state was just reset by
 * the bake write — any mask rewrite from the stale command snapshot would
 * clobber those fresh values.
 */
export async function physicalMerge(
  deps: MergeDeps,
  frame: Frame,
  participants: readonly Layer[],
  options?: MergeOptions,
  stackingNoticeHud?: string,
): Promise<void> {
  const { layers, actions } = deps;
  if (participants.length < 2) return;

  const target = participants[0];
  const items = participants.slice(1);

  // ── Clip×merge contract (explicit, evaluated on the PRE-merge pairing) ──
  // The bake composites the participants as seen and the product takes the
  // BOTTOM participant's slot, so the product's clip state is a DECISION,
  // never an accident of inheritance:
  //   1. Same-chain member merge — every clipped participant resolves the ONE
  //      same base, that base is NOT merging with them, it stays in place
  //      below the product slot and is still visible → the product keeps
  //      `clipMasked: true` (it still clips to the original base).
  //   2. Cross-chain member merge — clipped participants from two DIFFERENT
  //      chains (two resolved bases) → the product cannot clip two chains at
  //      once → `clipMasked: false`.
  //   3. Base+member merge — the chain's base is among the participants (the
  //      whole chain is absorbed into the product) → `clipMasked: false`.
  //   4. Hidden / absent base — a member whose base is hidden or unresolvable
  //      must not drag an invisible pairing forward → `clipMasked: false`
  //      (mergeVisible additionally RELEASES such members BEFORE the bake so
  //      they composite as plain layers — see the mergeVisible command).
  // Reads are FRESH (the fast facade), not the stale command snapshot: a
  // caller may have released members within the same transaction before the
  // bake, and the policy must see those writes.
  const readFresh = (id: string): Layer | undefined =>
    actions.fast?.latestLayer?.(frame.id, id) ?? frame.layers.byId[id];
  const orderNow = frame.layers.order;
  const byIdNow: Record<string, Layer> = {};
  for (const id of orderNow) {
    const fresh = readFresh(id);
    if (fresh) byIdNow[id] = fresh;
  }
  let productClipMasked = false;
  {
    const bases = new Set<string>();
    let allClippedHaveBases = true;
    let clippedCount = 0;
    for (const participant of participants) {
      const fresh = readFresh(participant.id);
      if (!fresh || fresh.clipMasked !== true || !isClipEligibleLayer(fresh)) continue;
      clippedCount++;
      const baseId = resolveClipBaseId(orderNow, byIdNow, participant.id);
      if (!baseId) {
        allClippedHaveBases = false;
        break;
      }
      bases.add(baseId);
    }
    if (clippedCount > 0 && allClippedHaveBases && bases.size === 1) {
      const soleBaseId = [...bases][0];
      const soleBase = byIdNow[soleBaseId];
      const baseJoinsTheMerge = participants.some(p => p.id === soleBaseId);
      const baseStaysBelowProduct =
        orderNow.indexOf(soleBaseId) !== -1 &&
        orderNow.indexOf(soleBaseId) < orderNow.indexOf(target.id);
      const baseStillVisible = soleBase?.visible !== false;
      productClipMasked = !baseJoinsTheMerge && baseStaysBelowProduct && baseStillVisible;
    }
  }

  try {
    // Shared bake primitive (services/baking.ts): composite → register → warm.
    // The bake composites the participants inside an ISOLATED subset scene. A
    // clipped participant whose clip base is NOT among them cannot resolve its
    // pairing there and would be dropped by the assembly guard — baking an
    // empty composite. Such a participant bakes as its RAW pixels instead; the
    // product's own clipMasked policy (resolved above against the real frame)
    // re-constrains the content at render time.
    const bakeParticipantIds = new Set(participants.map((p) => p.id));
    const bakeParticipants = participants.map((p) => {
      if (p.clipMasked !== true) return p;
      const baseId = resolveClipBaseId(orderNow, byIdNow, p.id);
      return baseId && bakeParticipantIds.has(baseId) ? p : { ...p, clipMasked: false };
    });
    const bake = await layers.bake.bakeToAsset(frame, bakeParticipants);

    // The survivor is no longer "the piece cut from S" — it is a composite.
    // Strip its cut-link pointers in the same transaction (resetWithBounds
    // keeps existing metadata keys, so this only removes the two). The hole
    // its source still holds keeps its assocLayerId → survivor id as a
    // dead-end id: Merge Back / Merge Fragments require the target layer to
    // point back, so it restores nothing and is never counted.
    const stripLineage = stripCutLinkMetadata;
    layers.factory.updateLayer(frame.id, (tx) => {
      tx.edit(target.id)
        .setAsset({ assetId: bake.assetId, url: bake.url })
        .resetWithBounds(bake.bounds.w, bake.bounds.h, bake.bounds.x + bake.bounds.w / 2, bake.bounds.y + bake.bounds.h / 2)
        // nature must ride along, and the stale lineage keys must go with
        // it: the patch replaces the metadata the resetWithBounds above just
        // declared (stripLineage reads the stale pre-bake snapshot). The
        // craft session stamp goes too — the product is a composite of
        // several acts, not one act's mark, and keeping it would let craft
        // auto grouping re-adopt the flattened bitmap as a session member.
        .patch({ metadata: { ...stripLineage(target.metadata), sourceTool: undefined }, nature: 'physical' });
    });

    // The composite burnt every participant's grade chain and payload into
    // the merged pixels; the survivor must not carry any of it forward. The
    // clip state is written EXPLICITLY per the clip×merge contract resolved
    // above — never inherited from the survivor's stale record.
    actions.updateLayer(frame.id, target.id, {
      type: 'image',
      // Baked product: the craft-payload container must not ride forward.
      crafts: undefined,
      bitmapMasks: [],
      adjustMasks: undefined,
      filters: undefined,
      clipMasked: productClipMasked,
    } as Partial<Layer>);

    // Must batch-remove all non-target participants in a single call: the
    // command snapshot is stale throughout execution, so per-layer removals
    // would each read the same stale vectorMasks in the cut-link cleanup
    // hook and the last write would win, leaving residual hole masks on
    // sources.
    // Touch no mask ('ignore-link'): the survivor's masks were just reset by the
    // bake write above, and a cut-link cleanup computed from this stale
    // snapshot would write the survivor's OLD holes back onto the baked
    // layer (the survivor is often the source of the removed fragments).
    // Holes on other sources keep dead-end ids, which nothing resolves.
    layers.factory.removeLayers(frame.id, items.map(item => item.id), { cutLinks: 'ignore-link' });

    // End the cut relationships the bake consumed: layers OUTSIDE the set
    // whose source is a participant (the survivor, whose holes are gone with
    // the reset, or a deleted member, whose holes are gone with it) would be
    // orphans pointing at baked pixels — deleting them later via their Merge
    // Back would only delete the layer while the hole can never come back
    // (lost content). Demote them to plain layers. Their pixels are untouched
    // by the bake, so the picture is unchanged.
    const participantIds = new Set(participants.map(l => l.id));
    for (const id of frame.layers.order) {
      if (participantIds.has(id)) continue;
      // Read fresh: the survivor's metadata was just rewritten above.
      const layer = actions.fast?.latestLayer?.(frame.id, id) ?? frame.layers.byId[id];
      const sourceId = layer?.metadata?.sourceLayerId as string | undefined;
      if (!sourceId || !participantIds.has(sourceId)) continue;
      actions.updateLayer(frame.id, id, { metadata: stripLineage(layer.metadata) });
    }

    layers.factory.activate(frame.id, target.id);

    // A stacking change outranks the plain success message: the merge did
    // succeed, but the picture may differ from what the user was looking at.
    if (stackingNoticeHud) {
      actions.setInteraction({ hud: { message: stackingNoticeHud, type: 'info' } });
    } else if (options?.physicalSuccessHud) {
      actions.setInteraction({ hud: { message: options.physicalSuccessHud, type: 'success' } });
    }
  } catch (err) {
    console.error('[PhysicalMerge] Failed:', err);
    actions.setInteraction({ hud: { message: options?.errorHud ?? 'Merge failed.', type: 'error' } });
  }
}
