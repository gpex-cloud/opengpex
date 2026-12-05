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

/**
 * peel/commands.ts — the fragment peeling command family. Lives in the
 * ClipOverlay plugin: these commands are the state-machine half of an
 * interaction protocol (they read the live selection, the focus, and the
 * in-flight gesture registration — see ./session.ts and ./inflight.ts),
 * not parameter-driven document services reusable by arbitrary callers.
 * Core only carries the protocol id strings; dispatch is by id through the
 * central executeCommand registry.
 */

import { EditorContextValue, EditorCommand, asLocalShape, asWorldRect, type Frame, type Layer, type LocalShape, type TransformParams, type FragmentPose, type Point2D } from '@opengpex/editor/core/types';
import { FRAGMENT_TRANSFORM_TRANSIENT_KEY } from '@opengpex/editor/core/state/volatile/stations/fragment';
import { getClipBox } from '@opengpex/editor/core/helpers/selection';
import { LayerUtils } from '@opengpex/editor/core/layer/utils';

import { unionRingsMulti } from '@opengpex/editor/core/geometry/poly-clip';
import { featherPad } from '@opengpex/editor/core/geometry/margins';
import { LayerFactory } from '@opengpex/editor/core/layer/factory';
import {
  CMD_PEEL_EXCHANGE,
  CMD_PEEL_MERGE,
  CMD_PEEL_DISCARD,
  CMD_PEEL_SETTLE,
  CMD_PEEL_RESET_TRANSFORM,
  CMD_PEEL_APPLY_TRANSFORM,
  CMD_PEEL_COMMIT_EXIT,
  CMD_PEEL_DISCARD_EXIT,
  CMD_LAYER_VIA_COPY,
  CMD_LAYER_VIA_CUT,
  CMD_CLIPBOARD_COPY,
  CMD_CLIPBOARD_CUT,
  ClipOverlayAPI,
  type ClipOverlayConfig,
} from './protocols';
import {
  readPeelSession,
  writePeelSession,
  type PeelSession,
} from './peel/session';

import {
  markSelectionConverged,
  commitExit as controllerCommitExit,
  discardExit as controllerDiscardExit,
  consumeInflightFragmentTransform,
  isPeelSettleInFlight,
  setPeelSettleInFlight,
} from './peel/controller';

/** Test isolation only: forces the settle lock open between tests. */
export function resetPeelSettleLockForTests(): void {
  setPeelSettleInFlight(false);
}

/** Resolves on the next animation frame (immediately where none exists, e.g. headless tests). */
function nextAnimationFrame(): Promise<void> {
  if (typeof requestAnimationFrame !== 'function') return Promise.resolve();
  return new Promise(resolve => requestAnimationFrame(() => resolve()));
}

/**
 * Waits until the COMMITTED store (not the fast-track merge) shows the layer
 * on the given asset — i.e. React has rendered the bake write. Reads through
 * `fast.latestFrame`, whose layer table is the committed one (frame drafts
 * never carry layers). Bounded so a dropped dispatch can never hang a
 * gesture teardown; on timeout the caller proceeds exactly as before.
 */
async function awaitCommittedLayerAsset(
  ctx: EditorContextValue,
  frameId: string,
  layerId: string,
  assetId: string,
): Promise<void> {
  const MAX_FRAMES = 60;
  for (let i = 0; i < MAX_FRAMES; i++) {
    const committed = ctx.actions.fast.latestFrame(frameId)?.layers.byId[layerId];
    if (!committed || committed.assetId === assetId) return;
    if (typeof requestAnimationFrame !== 'function') return;
    await nextAnimationFrame();
  }
}

/**
 * Resolves the session's participants straight from the record (NEVER from
 * the active layer — focus may legitimately sit elsewhere mid-session), and
 * validates them against live layer state. A record whose host or exchange
 * died before it did (layer deleted mid-session, undo across the session
 * boundary, frame copy that regenerated layer ids) is silently cleared so
 * no consumer ever writes through a dangling reference.
 *
 * Returns null (after clearing a dangling record) when the session cannot
 * be trusted; the caller must then behave exactly as if no session existed.
 */
function resolveSessionParticipants(
  ctx: EditorContextValue,
  frame: Frame,
  session: PeelSession
): { host: Layer; exchange: Layer; frags: Layer[] } | null {
  const host = frame.layers.byId[session.hostId];
  const exchange = frame.layers.byId[session.exchangeId];
  if (!host || !exchange || exchange.hostId !== session.hostId) {
    ctx.actions.updateFrame(frame.id, writePeelSession(frame, null));
    return null;
  }
  const frags = frame.layers.order
    .map(id => frame.layers.byId[id])
    .filter(l => l && l.hostId === session.hostId && l.role === 'frag');
  return { host, exchange, frags };
}

/**
 * PEEL_COMMANDS: Fragment peeling command set.
 * Used for real-time layer fragment extraction and exchange in high-frequency interactions.
 *
 * Lifecycle model (2026-11 state machine): the session lives in
 * `frame.drafts['peel']` (see ./session.ts). The three commands below are
 * pure state transitions over that record — none of them sniffs exchange
 * pixels to guess where the session stands:
 *
 *   peelToExchange   absent → creates record ('peeled'); 'peeled' → stamp;
 *                    'committing' → no-op (defensive).
 *   mergeExchange    'peeled' → adjudicates ('committing') then promotes and
 *                    DELETES the record; absent/'committing' → idempotent exit.
 *   discardExchange  'peeled' → rolls back and DELETES the record; anything
 *                    else → idempotent exit WITHOUT touching focus.
 *   settle           the single convergence API for every exit path; owns
 *                    the in-flight lock.
 */
async function runMergeExchange(ctx: EditorContextValue, selectHost: boolean): Promise<boolean> {
  const { assets } = ctx;
  return assets.withSession(async (): Promise<boolean> => {
    const { activeFrame, activeLayer, actions, layers, geometry } = ctx;
    if (!activeFrame) return false;

    // ─── Session gate ───
    // Absent or non-'peeled' → idempotent exit (the old clean-triplet
    // fast path, now driven by the record instead of a pixel sniff).
    // The only surviving duty of this branch is re-focusing the host
    // when a stale exchange focus was left behind by an aborted peel;
    // in the common "nothing happened" path this is a few hash lookups.
    const session = readPeelSession(activeFrame);
    if (!session || session.status !== 'peeled') {
      if (activeLayer) {
        const triplet = layers.factory.getTriplet(activeFrame.id, activeLayer.id);
        if (triplet && activeLayer.id !== triplet.host.id) {
          layers.factory.activate(activeFrame.id, triplet.host.id);
        }
      }
      return false;
    }

    // Dangling record → clear it and exit; never write through dead ids.
    const resolved = resolveSessionParticipants(ctx, activeFrame, session);
    if (!resolved) return false;
    const { host, exchange, frags } = resolved;

    // ─── Adjudication write ───
    // Flip the session to 'committing' SYNCHRONOUSLY, before any await.
    // This is the verdict that wins the race: every settle call from
    // here until the record is deleted is void (the settle lock covers
    // the visibility gap until the write flushes into view).
    //
    // No history boundary of its own: this write must stay INSIDE the
    // diff window the caller (settleExchange) opened before invoking
    // this command. An internal SIGNAL_COMMIT here would record the
    // 'peeled' → 'committing' intermediate as its own undo step, and
    // undoing the commit would walk back through a state no UI can
    // render (status 'committing' shows no confirm/cancel affordances).
    // The caller's bracket spans the whole async bake window, so every
    // write below lands inside one step by construction; this command
    // has no other invocation site than settleExchange.
    const freshFrameForAdjudication = actions.fast.latestFrame(activeFrame.id) ?? activeFrame;
    actions.updateFrame(activeFrame.id, writePeelSession(freshFrameForAdjudication, {
      ...session,
      status: 'committing',
    }));

    try {
      // ─── Composite ONLY the peeled content: stamps (z-order bottom) →
      // exchange (top). The host is a pure bystander — its asset, pose,
      // grade chain and hole masks stay untouched. The hole is a
      // PERMANENT non-destructive vmask from here on: it shows up in the
      // mask list (toggle / delete / feather), and deleting it restores
      // the covered pixels (a natural "put the fragment back" flow).
      //
      // Participants carry their grade chains INTO the bake:
      // compositeLayers routes through SceneAssembler.buildScene, which
      // bakes every participant's adjustMasks into the composite pixels.
      // Re-attaching a chain to the product afterwards would apply the
      // grade a SECOND time, so the promoted layer ships with
      // adjustMasks: undefined — the same bake hygiene as
      // mergeDown/mergeVisible (bake content, strip declarative grade).
      // The appearance is frozen at merge time; further grading happens
      // through new masks on the promoted layer like on any layer.
      const participants = [...frags, exchange];

      const { composited, assetId, url: assetUrl } = await ctx.layers.bake.bakeToAsset(activeFrame, participants);

      // Outline rebuild — ALWAYS traced, unconditionally (supersedes the
      // earlier per-tool gate): a rotated host turns even a rect-tool cut
      // into a tilted contour inside the composite AABB, and an
      // ellipse/lasso contour never equals its bounding box, so no tool
      // can safely skip the trace. A fully-opaque product (unrotated
      // rect cut) short-circuits inside traceAlphaRings to the exact
      // full-bounds ring — equivalent to the rect, so tracing is correct
      // in every case. Failure-safe: null falls back to the full-bounds
      // rect and never blocks the landing.
      //
      // Exception: a fragment that was CUT as a baked bitmap skips the
      // trace. Its contour already lives in the pixels' alpha, hard
      // interior edges included (the rim an eraser stroke left on the
      // host), and the tracer's smoothing would clip real coverage off
      // those. The product keeps the full-bounds rect; the pad around
      // the content is transparent and clips nothing.
      const outlinePath = session.bakedFragment
        ? null
        : await ctx.layers.bake.traceAlphaOutline(composited);

      // The hole dug by THIS session, if any (null in copy mode). The
      // exact mask id is the only sanctioned hole handle — never a
      // substring pattern.
      const sessionHoleMaskId = session.holeMaskId;

      // Single-fragment cut (no stamps, non-copy): wire the Merge Back
      // cut-link both ways — the product points at its hole, the hole
      // points at its product — so the existing mergeBack command and
      // the delete-fragment hole cleanup work with zero new machinery.
      const mergeBackHoleId = frags.length === 0 ? (sessionHoleMaskId ?? undefined) : undefined;

      // ─── Promote the baked composite to a REGULAR user-owned layer at
      // the exchange's slot (directly above the host). Deliberately not a
      // triplet role: it is user output, so it stays visible, selectable,
      // freely sortable and is NOT cascaded away with the host. The only
      // retained link is the sourceLayerId provenance stamp.
      const hostLayers = activeFrame.layers.order
        .map(id => activeFrame.layers.byId[id])
        .filter(l => !l.hostId);
      // Birth anchor = where the fragment was PEELED FROM, not where it
      // landed: the content centre of the fragment as cut (the session's
      // origin record, untouched by the drag and by transform bakes), so
      // snap-to-birth brings the product back over its hole. The product
      // shows its full bounds, hence its centre and its content centre
      // coincide. Records written before the origin existed fall back to
      // the landing position.
      const birth = session.origin
        ? ctx.geometry.transform.fragmentContentCenter(
            ctx.geometry.transform.fragmentPoseFromLayer({ ...exchange, ...session.origin.layer }),
          )
        : {
            x: composited.bounds.x + composited.bounds.w / 2,
            y: composited.bounds.y + composited.bounds.h / 2,
          };
      // ── Cut-contour migration ──
      // The promoted product's contour is the UNION of every
      // participant's recorded cut contour (a peel may carry stamped
      // fragments alongside the exchange), each projected from its own
      // plane into world space and re-based onto the composite plane
      // (bounds origin — no half-pixel snapping on this path, so
      // bounds.x/y IS the plane origin). The union comes back as
      // disjoint polygons (outer + holes each); flattening to one ring
      // list preserves the even-odd semantics every contour consumer
      // reads. No participant carrying a contour (logical peel) leaves
      // the product contour-free — Refocus then falls back to the
      // traced visibleShape, exactly as before this record existed.
      let productContour: Layer['contour'];
      {
        const ringSets: Point2D[][][] = [];
        for (const p of participants) {
          if (p.contour?.rings?.length) {
            // Project into WORLD coordinates (canvas-center origin) —
            // the space composited.bounds lives in — not frame-local.
            ringSets.push(geometry.polygon.localToWorldPolygon(
              geometry.point2d.point2dToLocalPolygon(p.contour.rings), p,
            ).rings);
          }
        }
        const unioned = ringSets.length > 0 ? unionRingsMulti(...ringSets) : null;
        if (unioned && unioned.length > 0) {
          productContour = {
            rings: unioned.flat().map(ring =>
              ring.map(pt => ({ x: pt.x - composited.bounds.x, y: pt.y - composited.bounds.y })),
            ),
          };
        }
      }

      const newLayer = LayerFactory.createLayer('image', {
        name: ctx.layers.factory.getNewLayerName(hostLayers),
        src: assetUrl,
        assetId,
        // Product-record conventions from the shared bake primitive
        // (services/baking.ts): pose reset, full-bounds rect crop release
        // (or the traced alpha contour for irregular selections), grade
        // chain stripped. Declaration inlined: the metadata object is
        // freshly composed here — nothing to merge. `clipTool` lets the
        // LayersDrawer Refocus re-arm the tool the fragment was cut with.
        ...ctx.layers.factory.bakedLayerPatch(composited.bounds, { outlinePath: outlinePath ?? undefined }),
        ...(productContour ? { contour: productContour } : {}),
        birthCenter: { cx: birth.x, cy: birth.y },
        nature: 'physical',
        metadata: {
          clipTool: activeFrame.latestClipTool,
          sourceLayerId: host.id,
          ...(mergeBackHoleId ? { assocMaskId: mergeBackHoleId } : {}),
        },
      });

      const exchangeIndex = activeFrame.layers.order.indexOf(exchange.id);
      layers.factory.addLayer(activeFrame.id, newLayer, exchangeIndex !== -1 ? exchangeIndex : undefined);

      layers.factory.updateLayer(activeFrame.id, (tx) => {
        // Reset the session helpers. metadata must be cleared explicitly:
        // reset() only writes the blank bitmap fields, which would leave
        // the stale session hole pointer behind. This is capacity
        // hygiene only — the session's semantic endpoint is the record
        // deletion below, not this reset.
        tx.edit(exchange.id).reset().patch({ metadata: undefined });

        if (mergeBackHoleId) {
          const latestHost = actions.fast.latestLayer(activeFrame.id, host.id) ?? host;
          tx.edit(host.id).patch({
            vectorMasks: (latestHost.vectorMasks || []).map(m =>
              m.id === mergeBackHoleId ? { ...m, assocLayerId: newLayer.id } : m,
            ),
          });
        }
      });

      // Settle = the record is gone, in the same synchronous batch as
      // the promotion writes. From the next flush onward every settle
      // caller sees "no session" and short-circuits.
      const freshFrame = actions.fast.latestFrame(activeFrame.id) ?? activeFrame;
      actions.updateFrame(activeFrame.id, writePeelSession(freshFrame, null));

      // Clean up temporary stamp layers
      if (frags.length > 0) {
        layers.factory.removeLayers(activeFrame.id, frags.map(f => f.id));
      }

      // Focus ruling (2026-12-06): an EXPLICIT commit (Enter /
      // Cmd+D / action bar) lands focus on the new fragment — the PS
      // "Layer via Cut" intuition. The outside-press IMPLICIT commit
      // (leaveSelection — the user moved on without touching the
      // fragment) keeps the HOST focused instead: the fragment was
      // never the thing they were working on.
      layers.factory.activate(activeFrame.id, selectHost ? host.id : newLayer.id);
      return true;

    } catch (err) {
      console.error('[Commit] Failed to commit composite layers:', err);
      actions.setInteraction({ hud: { message: 'Merge failed.', type: 'error' } });
      // Release the adjudication: the session returns to 'peeled' so the
      // user can retry the commit (or discard) instead of the record
      // bricking in a state every settle call refuses to touch.
      const freshFrame = actions.fast.latestFrame(activeFrame.id) ?? activeFrame;
      actions.updateFrame(activeFrame.id, writePeelSession(freshFrame, {
        ...session,
        status: 'peeled',
      }));
      return false;
    }
  });
}

export const PEEL_COMMANDS = {
  peelToExchange: {
    id: CMD_PEEL_EXCHANGE,
    name: 'Peel to Exchange',
    undoable: true,
    execute: async (ctx: EditorContextValue, payload: { isCopy: boolean }): Promise<void> => {
      const { activeFrame, activeLayer, actions, layers } = ctx;
      // Groups are the only refusal: no pixels of their own to peel. Every
      // other type routes through `clipToExchangeLayer`, whose form choice is
      // the same `resolveNature` arbitration the copy/cut commands use
      // (text/marker/vector bake to an image exchange; paint/color/image keep
      // logical or bake per their own masks/feather).
      if (!activeFrame || !activeLayer || activeLayer.type === 'group') return;

      try {
        // ─── Session-first branching: the record decides, pixels follow ───
        const session = readPeelSession(activeFrame);
        if (session?.status === 'committing') return; // a commit is adjudicated — nothing to stamp or peel

        // ─── Resolve the triplet regardless of whether activeLayer is host or exchange ───
        const triplet = layers.factory.getTriplet(activeFrame.id, activeLayer.id);
        if (!triplet) return;

        const { host, exchange, frags } = triplet;

        // ─── "Stamp" mode: session undecided → copy fragment ───
        // When CMD+Alt (or CMD) dragging an already-peeled fragment, leave a
        // stamp (frag) at the current exchange position and keep the exchange
        // active for continued dragging. The hole mask is PRESERVED — the
        // host pixels were already cut out during the initial peel and the
        // stamp is a copy placed at a potentially different location.
        if (session?.status === 'peeled' && resolveSessionParticipants(ctx, activeFrame, session)) {
          const isDuplicate = frags.some(f =>
            Math.abs(f.cx - exchange.cx) < 1 && Math.abs(f.cy - exchange.cy) < 1
          );

          if (!isDuplicate) {
            const stampId = `stamp_${host.id}_${Date.now()}`;
            const stampLayer = {
              ...exchange,
              id: stampId,
              role: 'frag' as const,
              hostId: host.id,
              interactive: false,
              // Session bookkeeping lives on the exchange only; a stamp is a
              // pure pixel clone and must not carry the hole pointer.
              metadata: undefined,
            };

            const hostIndex = activeFrame.layers.order.indexOf(host.id);
            const exchangeIndex = activeFrame.layers.order.indexOf(exchange.id);
            const insertIndex = exchangeIndex !== -1 ? exchangeIndex : hostIndex + 1;
            layers.factory.addLayer(activeFrame.id, stampLayer, insertIndex);
          }

          // Restore focus to exchange layer to keep dragging it
          layers.factory.activate(activeFrame.id, exchange.id);

          return;
        }
        // A dangling record was cleared inside resolveSessionParticipants —
        // fall through and run a fresh first peel instead of stamping
        // through dead ids.

        // ─── First peel: no session record → standard peel from host ───
        const latestLayer = actions.fast.latestLayer(activeFrame.id, host.id) || host;

        // A non-copy peel EDITS the host (digs the hole vmask), so a locked
        // host must refuse it — same gate as the clip cut commands. Copy mode
        // only READS the host, so it stays available on locked layers
        // (Photoshop parity: Layer via Copy works where Layer via Cut is
        // disabled). No gate is needed at commit/discard time: this is the
        // only step that writes to the host outside rollback semantics.
        if (!payload.isCopy && latestLayer.locked) {
          actions.setInteraction({ hud: { message: 'Layer is locked', type: 'error' } });
          return;
        }

        // Resolve the clip shape from `frame.latestClipTool`. Peel fires via
        // Meta+drag on the unified createSelectionMoveHandler, so the active
        // frame-level selection entity is guaranteed non-empty at this point.
        // Supports both regular (LocalShape) and irregular (LocalPolygon) selections.
        const box = getClipBox(activeFrame);
        if (!box) return; // defensive — should never happen during a real peel
        // Logical when the host's masks fold into hard geometry; a baked
        // bitmap otherwise (enabled bitmap mask, feathered holes). The bake
        // is a real GPU round trip, so this await can span pointer moves.
        const result = await ctx.layers.clip.clipToExchangeLayer(activeFrame, latestLayer, exchange, box);
        if (!result) {
          // The gesture already latched onto the peel: without feedback the
          // selection would slide away with no fragment and no explanation.
          actions.setInteraction({ hud: { message: 'Nothing to peel: the selection holds no pixels of this layer.', type: 'error' } });
          return;
        }

        // ─── Re-validate against the live document ───
        // Everything read before the await is a snapshot. While a bake was
        // in flight the drag kept translating the selection, and the user
        // may even have released the pointer — after which no pointer move
        // will re-centre the fragment on the selection. Carry the fragment
        // by the selection's travel so the pair lands together. (A logical
        // fragment resolves within the same task: the travel is zero.)
        const liveFrame = actions.fast.latestFrame(activeFrame.id) ?? activeFrame;
        if (readPeelSession(liveFrame)) return; // another peel settled in first
        const liveBox = getClipBox(liveFrame);
        if (!liveBox) return; // the selection was dropped mid-bake: nothing to attach the fragment to
        const travel = { x: liveBox.rect.x - box.rect.x, y: liveBox.rect.y - box.rect.y };
        // `result.updatedLayer` stays the fragment AS CUT (the session's
        // reset reference, paired with the selection it was cut with);
        // `landed` is what the exchange is written as.
        const landed = {
          ...result.updatedLayer,
          cx: result.updatedLayer.cx + travel.x,
          cy: result.updatedLayer.cy + travel.y,
        };

        // The host's mask list may have changed during the await as well.
        const hostAtWrite = actions.fast.latestLayer(activeFrame.id, host.id) || latestLayer;

        const timestamp = Date.now();
        // The exact hole mask id for THIS session. The id template is a naming
        // convention only — removal must never pattern-match it, because once
        // a peel commits, its hole becomes a permanent user-facing mask and a
        // substring/tag sweep would destroy historical holes.
        const holeMaskId = `mask-peel-hole-${timestamp}`;

        // Start transaction: atomically update Exchange and Host
        ctx.layers.factory.updateLayer(activeFrame.id, (tx) => {
          // A. Update Exchange (fragment). In copy mode there is no session
          // hole, so the pointer must stay unset — discardExchange removes a
          // hole BY THIS EXACT ID and nothing else. The fragment never
          // inherits the host's lock state: a locked exchange could not be
          // dragged, defeating the whole peel gesture (same rule as the
          // cut/duplicate flows).
          tx.edit(exchange.id).patch({
            ...landed,
            locked: false,
            metadata: payload.isCopy
              ? landed.metadata
              : {
                  ...(landed.metadata ?? {}),
                  activeHoleMaskId: holeMaskId,
                },
          });

          // B. If not in Copy mode, dig a hole in the Host
          if (!payload.isCopy) {
            // The hole carries the session selection's feather (ruling: hole
            // = the selection including feather — completion of the peel
            // implementation, same complementary split as a feathered cut).
            const sessionFeather = box.feather ?? 0;
            const hostHoleMask = {
              id: holeMaskId,
              shape: result.localShape,
              inverted: true,
              feather: sessionFeather,
              enabled: true,
              tag: 'peel',
            };
            const currentMasks = hostAtWrite.vectorMasks || [];
            tx.edit(host.id).patch({
              vectorMasks: [...currentMasks, hostHoleMask]
            });
          }
        });

        // Selection convergence: the ants converge onto the cut geometry
        // (the taken piece), not the once-drawn region — the gesture adopts
        // the converged polygon as its translation base on the next move.
        // The session's reset reference records the DRAWN selection: a
        // discard/reset must re-peel the ORIGINAL region. Recording the
        // converged spindle here would shrink every Esc→re-peel cycle by the
        // soft-alpha fringe beyond the 50% contour (the fringe rides the
        // fragment's crop window, and a spindle-shaped re-cut excludes it).
        const converged = LayerUtils.computeConfinementFromLayer(activeFrame, landed);
        if (converged) {
          ctx.actions.updateFrame(activeFrame.id, { confinement: converged });
          markSelectionConverged();
        }

        // Declare the session. From here the lifecycle is explicit: commit
        // and discard both key off THIS record, not off pixel content. The
        // write rides the same undoable command execution as the hole dig,
        // so one undo step restores pixels and session together.
        const freshFrame = ctx.actions.fast.latestFrame(activeFrame.id) ?? activeFrame;
        const peeled = { ...exchange, ...result.updatedLayer };
        ctx.actions.updateFrame(activeFrame.id, writePeelSession(freshFrame, {
          hostId: host.id,
          exchangeId: exchange.id,
          holeMaskId: payload.isCopy ? null : holeMaskId,
          status: 'peeled',
          // The reset-size reference: the fragment as cut (source asset +
          // crop) and the selection it was cut with.
          origin: {
            layer: {
              assetId: peeled.assetId,
              src: peeled.src,
              cx: peeled.cx,
              cy: peeled.cy,
              rotation: peeled.rotation,
              flip: { ...peeled.flip },
              bounding: { ...peeled.bounding },
              visibleShape: peeled.visibleShape,
              adjustMasks: peeled.adjustMasks,
            },
            confinement: box,
          },
          accRotation: 0,
          ...(result.physical ? { bakedFragment: true } : {}),
        }));

        // Switch focus to the fragment, taking over subsequent drag operations
        ctx.layers.factory.activate(activeFrame.id, exchange.id);

      } catch (err) {
        console.error('[ClipCommands] Peel to exchange failed:', err);
        actions.setInteraction({ hud: { message: 'Peel failed.', type: 'error' } });
      }
    }
  } as EditorCommand<{ isCopy: boolean }, Promise<void>>,

  discardExchange: {
    id: CMD_PEEL_DISCARD,
    name: 'Discard Peel (Cancel)',
    undoable: false,
    execute: (ctx: EditorContextValue): void => {
      const { activeFrame, layers } = ctx;
      if (!activeFrame) return;

      // Session gate: absent or non-'peeled' → nothing to discard. Note the
      // deliberate absence of a focus write here — an idempotent re-entry
      // (e.g. the unmount fallback after a successful commit) must NOT yank
      // focus away from the layer the commit just promoted.
      const session = readPeelSession(activeFrame);
      if (!session || session.status !== 'peeled') return;

      // The hole dug by THIS session is tracked by its exact mask id on the
      // session record. Removal is exact-ID only: substring or tag pattern
      // sweeps would also destroy the PERMANENT holes left on the host by
      // previously committed peels. This write is restorative (back to the
      // pre-peel state), so it stays allowed even when the user locked the
      // host while the session was in flight.
      const resolved = resolveSessionParticipants(ctx, activeFrame, session);
      if (!resolved) return;
      const { host, exchange, frags } = resolved;

      // Self-ledgered bracket (defense in depth). The ledger now keeps an
      // open checkpoint after every undo, so these writes would never throw
      // — but left unbracketed they fold into whatever unrelated boundary
      // closes next, replaying the whole abandoned session as a stray edit
      // mixed into someone else's undo step. Opening and closing a boundary
      // here keeps the rollback as one isolated, reviewable step.
      ctx.actions.history.commitCheckpoint(activeFrame.id);

      // Rollback: remove the session hole from the host, reset the exchange.
      // This restores the host to its pre-peel state without any off-screen
      // compositing.
      layers.factory.updateLayer(activeFrame.id, (tx) => {
        if (session.holeMaskId) {
          tx.edit(host.id).patch({
            vectorMasks: (host.vectorMasks || []).filter(m => m.id !== session.holeMaskId),
          });
        }
        // reset() only writes the blank bitmap fields; the session hole
        // pointer must be cleared explicitly so it can never outlive the
        // session it belongs to.
        tx.edit(exchange.id).reset().patch({ metadata: undefined });
      });

      // The selection travelled and deformed with the fragment during the
      // session; cancelling the peel puts it back where the peel cut it, so
      // an immediate re-peel takes the original region. Records written
      // before the peel-time snapshot existed keep the selection as is.
      if (session.origin?.confinement) {
        ctx.actions.updateFrame(activeFrame.id, { confinement: session.origin.confinement });
      }

      // Clean up temporary stamp layers
      if (frags.length > 0) {
        layers.factory.removeLayers(activeFrame.id, frags.map(f => f.id));
      }

      // Settle = the record is gone. Absence IS the terminal state.
      const freshFrame = ctx.actions.fast.latestFrame(activeFrame.id) ?? activeFrame;
      ctx.actions.updateFrame(activeFrame.id, writePeelSession(freshFrame, null));

      // Focus returns to the host — the layer the user was working on before
      // the peel. (This is the one path that owns this write.)
      layers.factory.activate(activeFrame.id, host.id);

      // Close the bracket opened above: the rollback is now one isolated
      // undo step regardless of which boundary fires next.
      ctx.actions.history.commitCheckpoint(activeFrame.id);
    }
  } as EditorCommand<void, void>,

  mergeExchange: {
    id: CMD_PEEL_MERGE,
    name: 'Commit Composite Layers',
    undoable: false,
    execute: (ctx: EditorContextValue): Promise<boolean> => runMergeExchange(ctx, false),
  } as EditorCommand<void, Promise<boolean>>,

  /**
   * applyTransform — the WRITE-COPY bake of a fragment transform gesture
   * (Phase 3): renders the exchange at its final gesture pose (scale ×
   * rotation) into a NEW asset, then swaps the exchange onto that asset with
   * the pose reset. One undoable step.
   *
   * Why the GPU composite route: the bake MUST reproduce the exact pixels
   * the live preview showed (acceptance: committed pixels match the preview)
   * and must preserve high-depth sources. Both fall out of reusing
   * `compositeLayers` — the SAME machine the peel commit uses, which
   * assembles through SceneAssembler and samples the FULL-RESOLUTION shared
   * source texture (the visibleShape crop is a per-node UV window, not a
   * cropped cache). The gesture magnification rides the explicit
   * `poseOverrides` seam — the same channel the live preview used — so bake
   * pixels ≡ preview pixels by construction.
   *
   * Write-copy safety: the exchange SHARES the host's assetId (and stamps
   * clone it). Nothing here ever writes through that id — `storeBundle`
   * registers a fresh content-addressed asset and only the EXCHANGE's layer
   * record is patched. The host (and its hole) are bystanders: the hole is
   * an inverted vmask on the host, fully decoupled from where the fragment
   * flies or how it is rotated.
   */
  applyTransform: {
    id: CMD_PEEL_APPLY_TRANSFORM,
    name: 'Bake Fragment Transform',
    undoable: true,
    execute: async (ctx: EditorContextValue, payload: { pose: TransformParams }): Promise<void> => {
      const { activeFrame, geometry } = ctx;
      if (!activeFrame) return;

      // Session gate: transforms are pose edits WITHIN a peeled session.
      const session = readPeelSession(activeFrame);
      if (!session || session.status !== 'peeled') return;
      const resolved = resolveSessionParticipants(ctx, activeFrame, session);
      if (!resolved) return;
      const { exchange } = resolved;
      // The exchange's type follows the peel form (physical bakes to image;
      // a logical paint/color exchange keeps its own type) — the transform
      // bake composites through SceneAssembler either way.

      const pose = payload?.pose;
      if (!pose) return;
      const scale = pose.scale ?? 1;
      const scaleY = pose.scaleY ?? scale;
      const rotation = pose.rotation ?? exchange.rotation;
      const cx = pose.cx ?? exchange.cx;
      const cy = pose.cy ?? exchange.cy;
      // LOCAL-frame right rotation (selection-driven scale): the composite
      // linear part becomes O(θ)·S·R(−θ) — the factors stretch along the
      // solved frame's axes. Absent (= 0) for rotation gestures and every
      // other consumer; the world matrix is bitwise unchanged then.
      const sourceAngle = pose.sourceAngle ?? 0;

      // Identity no-op: a static click on a handle must not spend a resample
      // or an undo step re-baking identical pixels.
      const identity =
        scale === 1 && scaleY === 1 &&
        rotation === exchange.rotation && cx === exchange.cx && cy === exchange.cy &&
        sourceAngle === 0;
      if (identity) return;

      // Content-box geometry at the FINAL pose. The content box (the
      // visibleShape crop) is what the user transformed; its pose params
      // also drive the selection follow below.
      const vs = exchange.visibleShape?.rect ?? {
        x: 0, y: 0, w: exchange.bounding.w, h: exchange.bounding.h,
      };
      const params: FragmentPose = {
        cx,
        cy,
        rotation,
        flip: exchange.flip,
        bounding: { w: vs.w, h: vs.h },
        visibleOffset: { x: vs.x, y: vs.y },
        scale,
        scaleY,
        sourceAngle,
      };

      // ── Bake ROI from the SELECTION, not the fragment ──
      // The selection is the session's reference entity: the gesture's
      // followFragmentSelection output IS the fragment's content shape at
      // the final pose, expressed in frame-local coordinates — pristine
      // geometry that carries no history. Its AABB (+1px AA margin) is
      // therefore the honest bake ROI. Deriving the ROI from the
      // fragment's own content box instead would inherit every earlier
      // bake's padding: a rotated bake's output is the rotated AABB with
      // empty corners, those corners become "content", and rotating back
      // to upright would keep the inflated box forever (the visibleShape
      // larger than the real fragment). Rotating away and back under the
      // selection-derived ROI lands exactly on the original size.
      const startParams = geometry.transform.fragmentPoseFromLayer(exchange);
      const nextConfinement = activeFrame.confinement
        ? geometry.transform.followFragmentSelection(activeFrame.confinement, startParams, params, activeFrame)
        : null;
      // The ROI must contain the selection's feather band: the soft coverage
      // reaches zero only at distance f beyond the contour, so the pad is
      // ceil(f) + the AA margin (the shared featherPad posture from
      // geometry/margins). Under-padding clips the fragment's soft edge.
      const AA_MARGIN_PX = nextConfinement?.feather
        ? featherPad(nextConfinement.feather)
        : featherPad(0);
      const roiLocal: LocalShape = nextConfinement && nextConfinement.rect.w > 0 && nextConfinement.rect.h > 0
        ? asLocalShape({
            x: nextConfinement.rect.x - AA_MARGIN_PX,
            y: nextConfinement.rect.y - AA_MARGIN_PX,
            w: nextConfinement.rect.w + 2 * AA_MARGIN_PX,
            h: nextConfinement.rect.h + 2 * AA_MARGIN_PX,
          })
        // No selection (degenerate session): fall back to the pose-derived
        // content-box ROI so the bake never loses its reference.
        : asLocalShape(geometry.space.worldToLocalRect(asWorldRect(geometry.transform.fragmentBakeRoi(params, 1)), activeFrame.canvas));

      // ── Cut-contour migration ──
      // The recorded cut contour (`exchange.contour`) lives in the exchange's
      // CURRENT plane coordinates, but this bake REWRITES that plane (fresh
      // asset, rotation zeroed, the center re-anchored on the composite
      // bounds). The rings therefore ride the same start→end pose map the
      // bake renders with — the very map that carried the selection — and
      // are re-based onto the new plane afterwards (see the record below).
      // A session without a live selection, a degenerate pose map, or an
      // empty migration drops the contour: the product then degrades to the
      // plane rect, never to a wrong line.
      const migratedContourRings = activeFrame.confinement && exchange.contour?.rings?.length
        ? geometry.transform.migrateFragmentContour(exchange.contour.rings, exchange, activeFrame, startParams, params)
        : undefined;
      const migratedContour = migratedContourRings && migratedContourRings.length > 0
        ? { rings: migratedContourRings }
        : undefined;

      // ── Bake ROI budget gate ──
      // The composite below renders the ROI through a GPU staging buffer for
      // readback (width × height × 8 bytes on the RGBA16Float pipeline). Past
      // a certain footprint the driver refuses the allocation and the failure
      // used to cascade (invalid buffer → uncaught rejection escaping the
      // gesture). A pre-composite gate turns that cliff into an explicit,
      // retryable refusal: the session never left 'peeled', so the gesture
      // can end normally and the user may retry a smaller pose. It does NOT
      // bound total memory use — repeated bakes still accumulate undo-ledger
      // assets — it only refuses the single oversized bake.
      const MAX_BAKE_ROI_TEXELS = 96_000_000;
      if (roiLocal.rect.w * roiLocal.rect.h > MAX_BAKE_ROI_TEXELS) {
        ctx.actions.setInteraction({ hud: { message: 'Fragment is too large to bake — reduce its size first.', type: 'error' } });
        return;
      }

      // Render the fragment at its final pose from the full-resolution
      // source. The posed clone carries the new cx/cy/rotation as regular
      // layer fields; the scale rides `poseOverrides` (no Layer field).
      // Every allocation-heavy stage below (composite, asset bundle, bitmap
      // decode) can fail on resource exhaustion; the catch mirrors the
      // mergeExchange discipline — HUD feedback, session back to 'peeled'
      // (retryable), no escape into the gesture teardown.
      const posed: Layer = { ...exchange, cx, cy, rotation };
      try {
        const { composited, assetId: newAssetId, url: newUrl } = await ctx.layers.bake.bakeToAsset(
          activeFrame,
          [posed],
          { roi: roiLocal, poseOverrides: { [exchange.id]: { scale, scaleY, sourceAngle } } },
        );

        // Always rebuild the outline from the baked alpha: the previous bake
        // (if any) already released the crop to a full rect, so tracing is the
        // only way this product keeps a true-contour record. Failure-safe —
        // null keeps the full-bounds rect. A fragment cut as a baked bitmap
        // never takes a traced outline (same rule as the commit): its
        // contour is in the alpha, and the tracer's smoothing would clip
        // coverage off the hard edges a pure scale keeps hard.
        const outlinePath = session.bakedFragment
          ? null
          : await ctx.layers.bake.traceAlphaOutline(composited);

        // The baked pixels ARE the transform: reset the pose and re-anchor on
        // the composite bounds center (world coords, half-pixel aligned — even
        // dimensions integer, odd .5 — same convention as resizeCanvas). The
        // bounds are tight by construction: the composite ran on the
        // selection-derived ROI (see above), so the new asset carries no
        // historical padding. Product-record conventions come from the shared
        // bake primitive (services/baking.ts).
        const bounds = composited.bounds;
        const record = ctx.layers.factory.bakedLayerPatch(bounds, {
          snapHalf: true,
          outlinePath: outlinePath ?? undefined,
          // flip UNCHANGED: the composite's pose scale is signed, so a
          // mirror drag is already baked INTO the pixels — resetting flip
          // here would mirror the baked asset a second time (negative ×
          // negative = the fragment visually snaps back to unmirrored,
          // diverging from the mirrored selection).
          flip: exchange.flip,
        });
        // Re-base the migrated cut contour (see above) onto the new plane
        // origin. The patch already cleared the stale contour key; the
        // origin is recovered from the SNAPPED record center — record.cx
        // went through half-pixel snapping, so bounds.x + w/2 would sit up
        // to half a pixel off.
        if (migratedContour) {
          record.contour = {
            rings: migratedContour.rings.map(ring =>
              ring.map((p: Point2D) => ({
                x: p.x - (record.cx! - bounds.w / 2),
                y: p.y - (record.cy! - bounds.h / 2),
              })),
            ),
          };
        }

        const bakedPatch: Partial<Layer> = {
          assetId: newAssetId,
          src: newUrl,
          ...record,
          // Snap-to-birth compares against this anchor; a stale one would
          // snap the baked fragment back to its pre-transform position.
          birthCenter: { cx: record.cx!, cy: record.cy! },
          // The declaration must MERGE into the session metadata: the
          // exchange carries the session hole pointer (activeHoleMaskId)
          // through transform bakes — replacing metadata wholesale would
          // sever the session's hole link.
          nature: 'physical',
          metadata: {
            ...exchange.metadata,
            clipTool: activeFrame.latestClipTool,
          },
        };

        // nextConfinement was derived above (selection-first ROI); the
        // coupled pair write below rides it in this same undoable step.

        // ── Flash-free handover ──
        // The committed write below only becomes visible after React renders;
        // until then the live gesture overlays (buffered pose + scale
        // transient) are what is on screen. Publishing the baked state into
        // the fast-track buffer FIRST makes the very next frame show the baked
        // asset at its baked pose (the scale overlay stands down by itself: it
        // is keyed to the pre-bake asset). The buffer holds exactly the values
        // being committed, so clearing it LATE is harmless — it is cleared
        // only once the committed state is observed to carry the new asset.
        ctx.actions.fast.overrideLayer(activeFrame.id, exchange.id, bakedPatch);

        ctx.layers.factory.updateLayer(activeFrame.id, (tx) => {
          tx.edit(exchange.id).patch(bakedPatch);
        });
        // The bake zeroes the layer rotation (it lives in the pixels now); the
        // session keeps the running total so a size reset can restore it.
        // A LOCAL-FRAME (ψ) scale gesture carries `rotation = θ` as part of
        // its linear map `O(θ)·S·R(−θ)` — a render-slot artifact, NOT a
        // rotation the user performed: the map preserves the solved frame's
        // axes, so the true orientation is unchanged and ψ-bakes must not
        // count into the accumulated rotation (accounting them double-counts
        // the angle and knocks the HUD/solve basis off-axis on the NEXT
        // gesture).
        const rotationDelta = sourceAngle !== 0
          ? 0
          : rotation - exchange.rotation;
        const sizeChanged = scale !== 1 || scaleY !== 1;
        const sessionChanged = rotationDelta !== 0 || (sizeChanged && !session.resized);
        const sessionFrame = ctx.actions.fast.latestFrame(activeFrame.id) ?? activeFrame;
        const framePatch = {
          ...(nextConfinement ? { confinement: nextConfinement } : {}),
          ...(sessionChanged
            ? writePeelSession(sessionFrame, {
                ...session,
                accRotation: (session.accRotation ?? 0) + rotationDelta,
                resized: session.resized || sizeChanged,
              })
            : {}),
        };
        if (Object.keys(framePatch).length > 0) {
          ctx.actions.updateFrame(activeFrame.id, framePatch);
        }

        await awaitCommittedLayerAsset(ctx, activeFrame.id, exchange.id, newAssetId);
        ctx.actions.fast.discardLayerDraft(exchange.id);
        await nextAnimationFrame();
      } catch (err) {
        // Reachable ONLY from the three allocation stages above: every state
        // write and the fast-track hand-over publication happen strictly
        // after the last await — so at this point the session is still the
        // untouched 'peeled' record and no bake hand-over exists. That is
        // the delta to the mergeExchange catch discipline (which must undo
        // its 'committing' adjudication): here there is nothing to roll
        // back, only the user-facing feedback to give.
        console.error('[Bake] Failed to bake fragment transform:', err);
        ctx.actions.setInteraction({ hud: { message: 'Bake failed — try again.', type: 'error' } });
      }
    }
  } as EditorCommand<{ pose: TransformParams }, Promise<void>>,

  /**
   * resetTransform — "reset size": puts the fragment back on its ORIGINAL
   * pixels (the shared source asset and crop captured at peel time) at its
   * original size, while keeping where the user put it and how they turned
   * it: the restored content is centered on the current content center and
   * oriented by origin rotation + accumulated rotation. A mirroring scale is
   * part of the size and resets with it. The selection follows by the same
   * rigid map from its peel-time shape. One undoable step.
   *
   * Recovering source pixels (not un-scaling the baked ones) means a reset
   * is lossless even after several shrink/enlarge bakes.
   */
  resetTransform: {
    id: CMD_PEEL_RESET_TRANSFORM,
    name: 'Reset Fragment Size',
    undoable: true,
    execute: (ctx: EditorContextValue): void => {
      const { activeFrame, geometry } = ctx;
      if (!activeFrame) return;
      const session = readPeelSession(activeFrame);
      if (!session || session.status !== 'peeled' || !session.origin) return;
      const resolved = resolveSessionParticipants(ctx, activeFrame, session);
      if (!resolved) return;
      const { exchange } = resolved;
      const origin = session.origin;
      // Size never changed (rotation alone does not count) → nothing to reset.
      if (!session.resized) return;

      const currentCenter = geometry.transform.fragmentContentCenter(
        geometry.transform.fragmentPoseFromLayer(exchange),
      );
      const rotation = geometry.transform.normalizeAngle(origin.layer.rotation + (session.accRotation ?? 0));
      const vr = origin.layer.visibleShape?.rect;
      const visibleOffset = { x: vr?.x ?? 0, y: vr?.y ?? 0 };
      const anchor = geometry.transform.computeFragmentCenter(currentCenter, visibleOffset, rotation, origin.layer.flip);

      const restored = {
        assetId: origin.layer.assetId,
        src: origin.layer.src,
        cx: anchor.x,
        cy: anchor.y,
        rotation,
        scale: 1,
        flip: { ...origin.layer.flip },
        bounding: { ...origin.layer.bounding },
        visibleShape: origin.layer.visibleShape,
        adjustMasks: origin.layer.adjustMasks,
        birthCenter: { cx: anchor.x, cy: anchor.y },
      };

      // Selection: the peel-time shape carried rigidly from the origin pose
      // to the restored pose (same asset, same crop — translation + rotation).
      const nextConfinement = origin.confinement
        ? geometry.transform.followFragmentSelection(
            origin.confinement,
            geometry.transform.fragmentPoseFromLayer({ ...exchange, ...origin.layer }),
            geometry.transform.fragmentPoseFromLayer({ ...exchange, ...restored }),
            activeFrame,
          )
        : null;

      ctx.layers.factory.updateLayer(activeFrame.id, (tx) => {
        tx.edit(exchange.id).patch(restored);
      });
      const sessionFrame = ctx.actions.fast.latestFrame(activeFrame.id) ?? activeFrame;
      ctx.actions.updateFrame(activeFrame.id, {
        ...(nextConfinement ? { confinement: nextConfinement } : {}),
        ...writePeelSession(sessionFrame, { ...session, resized: false }),
      });
    }
  } as EditorCommand<void, void>,

  /**
   * settlePeel — THE single convergence API for every peel exit path
   * (space-bar toggle exit, Enter commit, outside-click clear, Cmd+D,
   * Esc cancel, ClipOverlay unmount fallback). Callers never need to know
   * what happened before they arrived; `settle` asks the session record.
   *
   * Guarantees:
   *   - No session record → zero-cost no-op (keeps the space-bar exit
   *     latency imperceptible).
   *   - Commit in flight (lock held, or a visible 'committing' status) →
   *     this call is VOID. Esc during committing means "nothing to do",
   *     never "queue a rollback behind the commit".
   *   - Residue 'committing' (a persisted mid-commit value that survived a
   *     refresh; the reducer queue it belonged to is gone) → folded back to
   *     'peeled' so the session stays retryable.
   *   - Dangling record (host/exchange died under it) → cleared, no-op.
   *   - The lock is released in `finally` — no exception path may leak it.
   *
   * `clearSelection` (commit only) drops the selection inside the same undo
   * step when — and only when — the commit lands.
   *
   * `leaveSelection` (commit only) hands the selection slot to a caller that
   * is drawing a replacement selection RIGHT NOW (the implicit fresh-draw
   * commit, A2-parallel ruling 2026-12-06): when the commit lands the settle
   * writes nothing — neither the `clearSelection` drop nor the keep
   * convergence — because both land after the bake await and would clobber
   * the in-flight draw.
   *
   * Resolves `true` exactly when a commit LANDED (fragment promoted, record
   * deleted). Callers must branch on this value, never on a state re-read:
   * the store's visible state lags the commit's writes until React renders,
   * so a re-read right after the await still shows the session.
   */
  settleExchange: {
    id: CMD_PEEL_SETTLE,
    name: 'Settle Peel Session',
    undoable: false,
    execute: async (ctx: EditorContextValue, payload: { mode: 'commit' | 'discard'; clearSelection?: boolean; leaveSelection?: boolean }): Promise<boolean> => {
      const frame = ctx.activeFrame;
      if (!frame) return false;
      if (payload?.mode !== 'commit' && payload?.mode !== 'discard') return false;

      // In-flight adjudication: any concurrent settle is void, not queued.
      if (isPeelSettleInFlight()) return false;

      const session = readPeelSession(frame);
      if (!session) return false; // zero-cost short-circuit — no undecided session
      if (session.status !== 'peeled') return false; // a commit is adjudicated: this call is void, never queued
      // (A 'committing' value seen after a refresh cannot happen here: the
      // drafts sanitizer stores codec-VALIDATED payloads, so the hydrate
      // whitelist folds persisted mid-commit residue back to 'peeled'.)

      // Dangling record → clear, nothing to settle.
      if (!resolveSessionParticipants(ctx, frame, session)) return false;

      setPeelSettleInFlight(true);
      // Self-ledgered undo step. settle runs as a noundo command, and right
      // after an undo the history has NO open checkpoint: unbracketed writes
      // would then land outside every recorded step, and the next undo would
      // apply a step's patches to a frame they no longer describe (Immer
      // "path doesn't resolve" on drafts/peel). Opening a boundary here and
      // closing it in `finally` makes the settle its own step in every
      // history state — the same begin/commit bracketing a gesture uses.
      ctx.actions.history.commitCheckpoint(frame.id);
      try {
        if (payload.mode === 'commit') {
          // ── Transform-gesture interleave ("pose first, then commit") ──
          // A transform gesture may still hold the pointer while the user
          // hits Space/Enter. mergeExchange composites COMMITTED state, so
          // the in-flight pose (which lives in the gesture's volatile
          // channels) must be baked into the exchange pixels FIRST, in this
          // same call stack, before the promotion runs. The consume marks
          // the gesture's own pointer-up bake as done. The transient is
          // cleared only AFTER the bake lands: the bake pixels ≡ preview
          // pixels, so the live scale overlay hands over to the baked asset
          // without a flash.
          const inflightPose = consumeInflightFragmentTransform(frame.id, session.exchangeId);
          if (inflightPose) {
            await PEEL_COMMANDS.applyTransform.execute(ctx, { pose: inflightPose });
            ctx.actions.fast.setTransient(FRAGMENT_TRANSFORM_TRANSIENT_KEY, null);
          }
          // leaveSelection == the outside-press implicit commit: keep the
          // host focused (see the landing focus ruling in runMergeExchange).
          const landed = await runMergeExchange(ctx, payload.leaveSelection === true);
          // Selection lifecycle rides INSIDE the bracket so the landing and
          // the write are one undo step: the preference clears the ants, and
          // a kept selection converges onto the promoted fragment's outline
          // (same rule as the clip command family).
          if (landed) {
            if (payload.leaveSelection) {
              // Slot handoff: the caller's gesture owns the selection slot
              // from the moment the commit was triggered — every settle-side
              // write here would land after the bake await and overwrite the
              // draw that is already streaming into the slot. Write nothing.
            } else if (payload.clearSelection) {
              ctx.actions.updateFrame(frame.id, { confinement: null });
            } else {
              const freshFrame = ctx.actions.fast.latestFrame(frame.id) ?? frame;
              const promoted = freshFrame.activeLayerId
                ? ctx.actions.fast.latestLayer(freshFrame.id, freshFrame.activeLayerId)
                : undefined;
              const converged = promoted
                ? LayerUtils.computeConfinementFromLayer(freshFrame, promoted)
                : null;
              if (converged) {
                ctx.actions.updateFrame(frame.id, { confinement: converged });
              }
            }
          }
          return landed;
        } else {
          // Discard abandons the whole session — any in-flight transform pose
          // dies with it. Retract the gesture registration and its transient
          // so the handler's pointer-up finds nothing to bake.
          if (consumeInflightFragmentTransform(frame.id, session.exchangeId)) {
            ctx.actions.fast.setTransient(FRAGMENT_TRANSFORM_TRANSIENT_KEY, null);
          }
          PEEL_COMMANDS.discardExchange.execute(ctx);
          return false;
        }
      } finally {
        ctx.actions.history.commitCheckpoint(frame.id);
        setPeelSettleInFlight(false);
      }
    }
  } as EditorCommand<{ mode: 'commit' | 'discard'; clearSelection?: boolean; leaveSelection?: boolean }, Promise<boolean>>,

  /**
   * CMD_PEEL_COMMIT_EXIT — the shared commit tail of every "land and clear"
   * entry (Enter / action button, click to deselect, Cmd+D), registered
   * here so the entry plugins dispatch by uid instead of importing this
   * plugin's internals. Commit any undecided peel session, then apply the
   * selection-lifecycle preference: the ants are dropped when the commit
   * lands, or CONVERGED onto the promoted fragment when the keep
   * preference is on. The selection is also KEPT when the commit did not
   * land (merge failure / in-flight commit) — the floating fragment must
   * stay glued to its selection for the retry. With no session this is a
   * plain deselect (not gated by the preference: a deselect action, not an
   * operation). The landed/failed decision is made inside settle from its
   * RESOLVED outcome, never from a state re-read.
   */
  commitExit: {
    id: CMD_PEEL_COMMIT_EXIT,
    name: 'Commit Peel and Apply Selection Policy',
    undoable: false,
    execute: (ctx: EditorContextValue) => controllerCommitExit(ctx),
  } as EditorCommand<void, Promise<void>>,

  /**
   * CMD_PEEL_DISCARD_EXIT — the implicit-cancel tail (click outside the
   * floating fragment, Esc): discard any undecided session, then clear the
   * selection so a replacement selection can start immediately. NOT gated
   * by the keep preference — a discard is a cancellation, not a landed
   * operation.
   */
  discardExit: {
    id: CMD_PEEL_DISCARD_EXIT,
    name: 'Discard Peel and Clear Selection',
    undoable: false,
    execute: (ctx: EditorContextValue) => controllerDiscardExit(ctx),
  } as EditorCommand<void, Promise<void>>,
};

/**
 * CLIP_ENTRY_COMMANDS — the clipboard / layer-via entry wrappers, owned here
 * (the selection lifecycle preference `keepClipBoxAfter` lives in this
 * plugin's config) and dispatched by the ClipOptions shell through the
 * command registry.
 */
export const CLIP_ENTRY_COMMANDS = {
  layerViaCopy: {
    id: CMD_LAYER_VIA_COPY,
    name: 'Layer via Copy',
    category: 'Selection',
    shortcuts: [{ key: 'j', meta: true }, { key: 'j', ctrl: true }],
    execute: (ctx: EditorContextValue) => {
      const keepClipBoxAfter =
        ((ctx.state.pluginConfig as Record<string, Partial<ClipOverlayConfig>> | undefined)?.[ClipOverlayAPI.configKey]?.keepClipBoxAfter === true);
      ctx.actions.adv.layer.cmdj.copy.execute({ keepClipBoxAfter });
    }
  } as EditorCommand<void, void>,

  layerViaCut: {
    id: CMD_LAYER_VIA_CUT,
    name: 'Layer via Cut',
    category: 'Selection',
    shortcuts: [{ key: 'j', meta: true, shift: true }, { key: 'j', ctrl: true, shift: true }],
    execute: (ctx: EditorContextValue) => {
      const keepClipBoxAfter =
        ((ctx.state.pluginConfig as Record<string, Partial<ClipOverlayConfig>> | undefined)?.[ClipOverlayAPI.configKey]?.keepClipBoxAfter === true);
      ctx.actions.adv.layer.cmdj.cut.execute({ keepClipBoxAfter });
    }
  } as EditorCommand<void, void>,

  clipboardCopy: {
    id: CMD_CLIPBOARD_COPY,
    name: 'Copy',
    category: 'Clipboard',
    shortcuts: [{ key: 'c', meta: true }, { key: 'c', ctrl: true }],
    execute: (ctx: EditorContextValue) => {
      ctx.actions.adv.layer.clip.copy.execute();
    }
  } as EditorCommand<void, void>,

  clipboardCut: {
    id: CMD_CLIPBOARD_CUT,
    name: 'Cut',
    category: 'Clipboard',
    shortcuts: [{ key: 'x', meta: true }, { key: 'x', ctrl: true }],
    execute: (ctx: EditorContextValue) => {
      const keepClipBoxAfter =
        ((ctx.state.pluginConfig as Record<string, Partial<ClipOverlayConfig>> | undefined)?.[ClipOverlayAPI.configKey]?.keepClipBoxAfter === true);
      ctx.actions.adv.layer.clip.cut.execute({ keepClipBoxAfter });
    }
  } as EditorCommand<void, void>,
};
