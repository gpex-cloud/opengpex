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
 * filter.ts — the FILTER-DOMAIN volatile station protocol (the transient state
 * of the live pixel-filter mask stroke). Like straighten.ts / vector.ts, the
 * station is named after its feature and owns the wire contract: the payload
 * type, the two `VolatileState.transient` keys, and the filter-domain wrapper
 * functions that parameterize the family's shared consume-once mailbox
 * mechanism with this station's slot key and instanceId guard. This module
 * holds NO state of its own — everything lives in the caller's
 * `VolatileState` (business writers reach the transient container through
 * `actions.fast.*`: the generic `setTransient` channel for the filter-chain
 * preview mirror — the straighten/vector discipline — and the mailbox wrappers for
 * the stroke dirty rect; the engine receives the read side per frame as
 * `RenderHints` injected by `RenderController` at the frame boundary).
 *
 * THE TWO KEYS (both under `VolatileState.transient`, the value-mirror
 * container):
 *   • `filterPreview` — the interactive filter-chain preview flag (the layer
 *     whose filter chain renders as an interactive drag preview — category-
 *     agnostic, not tied to any specific filter kind), a plain VALUE
 *     MIRROR: overwritten by every drag tick, written `null` once at gesture
 *     end, re-readable by any consumer every frame. The preview's TEXEL
 *     BUDGET is deliberately NOT parked here — it is a per-read DERIVATION
 *     from the frame facts (`filterTickOf`'s second argument) rather than
 *     gesture-authored state: every fact it depends on (viewport, canvas,
 *     camera scale) is static across a slider drag, so deriving at read time
 *     needs no lock and can never go stale.
 *   • `filterStrokeDirty` — per-layer stroke dirty-rect records, a
 *     CONSUME-ONCE MAILBOX instance family parked inside the same container
 *     (one mailbox instance per host layer id, addressed by mailId).
 * Both keys are THE single copy of their name — business writers (the
 * AdjustmentDrawer via `fast.setTransient`, the stroke session via the
 * facade mailbox wrappers), the engine bridge (`RenderController`) and tests
 * all import them from here.
 *
 * WHAT CROSSES THIS STATION: the per-frame dirty rect of a live filter-mask
 * stroke (`FilterStrokeRect`). It is produced by the retouch stroke session
 * (editor side) and consumed by the render graph's masked-filter builder
 * (engine side) within ONE synchronous main-thread render tick. The rect must
 * never enter the render `Scene` — it would leak into the composite
 * signature, serialization, and stage summaries — so an explicit side channel
 * is the smallest contract that crosses that seam without touching `Scene`,
 * the composite signature, or the upload plan.
 *
 * MAILBOX SEMANTICS: the dirty-rect records ride the shared mailbox module of
 * this volatile family — the mechanism (overwrite-publish, guard-checked
 * consume-once with a consumed-through watermark, staleness safety, the
 * single-producer/single-consumer discipline) lives there; this station
 * contributes only the FILTER vocabulary: the slot key, the per-layer mailId,
 * the instanceId guard, and the typed record. The producer is exactly the
 * stroke session (via `fast.publishFilterStrokeRect`) and the consumer
 * is exactly the masked-filter builder (via the `consumeStrokeRect`
 * hint the controller injects) — do not point a second consumer at these
 * helpers; it would silently steal records from the builder.
 *
 * PROTOCOL (both sides run on the main thread; ordering is deterministic):
 *   1. The session publishes a record on EVERY dispatched stamp: it unions
 *      the stamp's footprint into its accumulated window and OVERWRITES the
 *      slot. The window restarts from the current stamp whenever the engine
 *      has consumed through a version at or after the window's start (checked
 *      via {@link consumedThrough} / `fast.filterConsumedThrough`) — that is
 *      what keeps the rect "stamps since the last render", not "stamps since
 *      stroke start".
 *   2. The builder CONSUMES the record once per layer with a live filter-mask
 *      stage ({@link consumeStrokeRect}): the record is removed and the
 *      slot's consumed-through version advances to the record's `toVersion`.
 *      Consumption is atomic with the read, so a record is handed to the
 *      engine exactly once. The instanceId guard lives HERE in the domain
 *      layer: a mismatched instance returns undefined and must not clear the
 *      slot nor advance the watermark — a stale consumer id may never look
 *      like consumption.
 *
 * STALENESS IS SAFE: a record that is never consumed (paused ticker, culled
 * layer, skipped render) simply lingers; the session keeps extending the same
 * window (its start version stays above the consumed-through marker), and the
 * Pass's from/to version continuity check against its cache slot independently
 * rejects any record that cannot be a complete delta — falling back to the
 * conservative union compose. A wrong rect can therefore cost performance,
 * never correctness. The same holds across a volatile reset: `resetVolatile()`
 * clears the whole `transient` container, so both keys reset with it — no
 * module state and no extra test seam to clear.
 */

import type { Layer, FilterStrokeRect, VolatileState } from '@opengpex/editor/core/types';
import { LayerUtils } from '@opengpex/editor/core/layer/utils';
import { publish, consume, consumedThrough as mailboxConsumedThrough } from '../mailbox';

// Path-compat re-export: existing importers (MaskedFilterPass, the stroke
// session, tests) take the type from this station module.

/**
 * Fast-track transient key carrying the in-drag filter-preview payload — the
 * live GLOBAL-RECALC slider drag flag of the adjustment/filter panels'
 * continuous pointermove stream. The payload names the LAYER WHOSE FILTER
 * CHAIN renders as an interactive drag preview — filter-category-agnostic
 * (any chain content: blur, sharpen, mosaic, …), never a specific effect —
 * and (since the stage-targeted preview) optionally the id of the filter
 * instance CURRENTLY BEING EDITED (the dial the pointer is on). Two wire
 * forms share the key, parsed by
 * {@link parseFilterPreviewPayload}:
 *   • `'L1'` — the whole-chain preview (AdjustmentDrawer / GradientOverlay
 *     writes: an upstream grade or gradient edit invalidates the whole chain,
 *     so the render graph re-runs it from a reduced base);
 *   • `{ layerId, liveInstanceId }` — the stage-targeted preview
 *     (FiltersDrawer dial drags): the render graph reuses the 1:1 resident
 *     cache slots upstream of the first invalidated stage and re-runs only
 *     the tail from there.
 * While set for a layer, the render graph's masked-filter builder runs that
 * layer's filter chain in the preview posture (whole-chain reduced, or the
 * stage-targeted tail) and hands
 * the reduced result straight downstream (no cache slot, no upsample);
 * the exact `payload.exact` write that lands the gesture's final value ends
 * the preview, and the next frame re-runs 1:1 into the cache slots.
 *
 * Written through the GENERIC `fast.setTransient` channel (the straighten /
 * vector transient discipline — no dedicated facade method): the drawer's
 * fast-track handler writes the layer id (or the live-edit object) on
 * every non-exact drag tick and
 * writes `null` on the exact write / gesture end. Read by the engine bridge
 * ONLY through {@link filterTickOf}, whose parse helper treats `null`
 * (the clear write) and any half-written shape as "no drag". VALUE-MIRROR
 * semantics (NOT the consume-once mailbox below): overwritten by every drag
 * tick, cleared once at gesture end, re-readable every frame. Like the
 * dirty-rect record it never enters the render `Scene`, any signature, or
 * serialization. Exactly ONE drag runs at a time (exclusive gestures), so a
 * single key holds the whole state — the same one-producer/one-consumer
 * discipline that keeps this station private below the feature seam.
 * THE single copy of the key.
 */
export const FILTER_PREVIEW_TRANSIENT_KEY = 'filterPreview';

/**
 * Minimal fast-actions surface the preview policy needs. Typed structurally
 * (a bare `{ setTransient }` shape rather than the full services type) so a
 * unit test can drive the policy with a plain mock object, no store context.
 * The real `actions.fast` from the editor services is assignable to it.
 */
export interface FilterPreviewFastActions {
  setTransient: (key: string, value: string | null) => void;
}

/**
 * The whole preview-flag write policy, pure and store-free. THE single write
 * path for the preview mirror — written through the generic
 * `fast.setTransient` channel with {@link FILTER_PREVIEW_TRANSIENT_KEY}.
 *
 * - `active === false` (gesture end / panel unmount): clear the flag
 *   unconditionally — a release must always restore exact 1:1 rendering,
 *   whatever happened during the drag.
 * - `active === true` (drag started): engage the flag ONLY when the active
 *   layer answers {@link LayerUtils.hasActivePixelFilter}. A pure-grade layer never
 *   engages the flag and keeps its exact 1:1 drag behavior.
 * - No active layer: `true` is a no-op (nothing to preview); `false` still
 *   clears, so a layer switch mid-gesture can never strand the flag.
 */
export function writeFilterPreviewFlag(
  activeLayer: Layer | undefined,
  actions: FilterPreviewFastActions,
  active: boolean,
): void {
  if (!active) {
    actions.setTransient(FILTER_PREVIEW_TRANSIENT_KEY, null);
    return;
  }
  if (!activeLayer) return;
  if (!LayerUtils.hasActivePixelFilter(activeLayer)) return;
  actions.setTransient(FILTER_PREVIEW_TRANSIENT_KEY, activeLayer.id);
}


/**
 * Fast-track transient key carrying the per-layer stroke dirty-rect mailbox
 * (a `Map<hostLayerId, slot>` of mailbox instances) — written by the stroke
 * session via the facade, read/consumed by the engine bridge at the frame
 * boundary. THE single copy of the key.
 */
export const FILTER_STROKE_DIRTY_KEY = 'filterStrokeDirty';

// ─── Untyped container crossing ──────────────────────────────────────────────
// `VolatileState.transient` is typed `Record<string, Record<string, unknown>>`
// (an untyped station bag), while this key carries a bare string. The
// `typeof` narrowing in `previewOf` below is the SINGLE place where this
// station's typed value meets the untyped container: any non-string (`null`
// from the clear write, or a half-written shape) reads back as `undefined` —
// no drag, null- and half-write-safe. (The mailbox map's own casts live in
// the shared mailbox module.)

/**
 * Filter-domain per-tick volatile product. Kept engine-agnostic so the
 * volatile station never depends on `IEngine` or downsample budget math;
 * `RenderController` translates this into `RenderHints` at the frame boundary.
 */
export interface FilterHint {
  /** The layer whose filter chain is currently in interactive drag preview, if any. */
  readonly filterPreviewLayerId?: string;
  /**
   * The id of the filter instance CURRENTLY BEING EDITED (the dial the pointer
   * is on), when the payload carries it (the FiltersDrawer's per-dial
   * fast-track write). NOT a preview property — it names the live-edit target
   * itself; the render graph uses it to scope WHICH chain stages may reuse
   * their cache slots. Absent for whole-chain writes (grade drags, gradient
   * handles) — the render graph then runs the layer's ENTIRE chain from the
   * reduced base (the legacy batch-7c posture), because an upstream grade
   * change invalidates every downstream cache slot anyway.
   */
  readonly filterLiveInstanceId?: string;
  /**
   * The filter preview window's main-canvas freeze gate: true while the
   * drawer's preview window owns the drag feedback. The render controller stops ticking the main canvas entirely while this is set —
   * the swapchain keeps its last frame — and the release re-renders 1:1.
   */
  readonly filterPreviewWindowed?: boolean;
  /** Consume-once handoff of a live filter-mask stroke's transient dirty rect. */
  readonly filterStrokeDirtyRect?: (layerId: string, instanceId: string) => FilterStrokeRect | undefined;
}

// ─── Preview payload contract (the value-mirror's wire forms) ────────────────

/**
 * The parsed form of the {@link FILTER_PREVIEW_TRANSIENT_KEY} payload: the
 * layer in drag preview, plus (when the writer knows it) the id of the filter
 * instance CURRENTLY BEING EDITED. The two wire forms share one semantic —
 * "this layer's chain renders as an interactive drag preview" — and differ
 * only in how narrowly the render graph may scope the recomputation:
 *
 *   • `'L1'` (the legacy string form, still written by the AdjustmentDrawer /
 *     GradientOverlay): the WHOLE chain re-runs from the reduced base — an
 *     upstream grade/gradient edit invalidates every downstream cache slot,
 *     so there is nothing upstream to reuse.
 *   • `{ layerId, liveInstanceId }` (the FiltersDrawer's dial drag): the
 *     render graph may reuse the 1:1 resident cache slots UPSTREAM of the
 *     first invalidated stage and only re-run the tail from there (the
 *     stage-targeted preview tail — see MaskedFilterPass).
 */
export interface FilterPreviewTarget {
  readonly layerId: string;
  /** The id of the filter instance currently being edited (the live dial's owner). */
  readonly liveInstanceId?: string;
}

/**
 * Parse the raw transient value into a {@link FilterPreviewTarget}. THE single
 * place the untyped container value meets this station's typed contract:
 * accepts the legacy string form (`'L1'`) and the object form
 * (`{ layerId, liveInstanceId? }`); `null` (the clear write) and any
 * half-written or foreign shape read back as `undefined` — no drag. Every
 * reader of the preview mirror (the station's own `filterTickOf` and any
 * future direct consumer) resolves through this helper, so a new wire form
 * only ever lands here.
 */
export function parseFilterPreviewPayload(raw: unknown): FilterPreviewTarget | undefined {
  if (typeof raw === 'string') return raw.length > 0 ? { layerId: raw } : undefined;
  if (raw !== null && typeof raw === 'object') {
    const candidate = raw as { readonly layerId?: unknown; readonly liveInstanceId?: unknown };
    if (typeof candidate.layerId === 'string' && candidate.layerId.length > 0) {
      return {
        layerId: candidate.layerId,
        ...(typeof candidate.liveInstanceId === 'string' && candidate.liveInstanceId.length > 0
          ? { liveInstanceId: candidate.liveInstanceId }
          : {}),
      };
    }
  }
  return undefined;
}

/** The preview target currently parked in the volatile (undefined = no drag). */
function previewOf(volatile: VolatileState): FilterPreviewTarget | undefined {
  return parseFilterPreviewPayload(volatile.transient[FILTER_PREVIEW_TRANSIENT_KEY]);
}

// ─────────────────────────────────────────────────────────────
// ───────────────────────────────────────────────────────────────────────────────
// Filter preview window: the drawer's auxiliary preview surface.
//
// While a filter dial drags, the feedback moves OUT of the main canvas into
// the drawer's preview window (a GPU-direct aux surface rendering the chain
// over a locked native crop). The main canvas FREEZES for the gesture: this
// key's boolean mirror gates `RenderController.renderTick` — the swapchain
// keeps presenting the last frame it was given, and the release (the mirror
// cleared + the committed chain) re-renders 1:1 on the very next tick. VALUE
// MIRROR like the drag flag: written once at gesture start, cleared at
// gesture end (and on panel unmount — a release can never strand the canvas
// frozen).
// ───────────────────────────────────────────────────────────────────────────────

/**
 * Fast-track transient key carrying the filter preview window's MAIN-CANVAS
 * freeze flag. THE single copy of the key. Written `true` when the
 * FiltersDrawer's preview window engages (dial gesture start), `null` on
 * release; read by `RenderController` through {@link filterTickOf} as a
 * plain boolean gate.
 */
export const FILTER_PREVIEW_WINDOW_KEY = 'filterPreviewWindow';

// Consume-once stroke dirty-rect mailbox (filter-domain wrappers)
// ─────────────────────────────────────────────────────────────

/**
 * Publish (overwrite) the stroke's current accumulated dirty-rect record.
 * Called by the session on every dispatched stamp, AFTER the override
 * dispatch returned the issued version, so `record.toVersion` is the exact
 * version the engine will observe on this frame's override entry.
 */
export function publishStrokeRect(
  volatile: VolatileState,
  layerId: string,
  record: FilterStrokeRect,
): void {
  publish(volatile, FILTER_STROKE_DIRTY_KEY, layerId, record);
}

/**
 * Consume the layer's published record, if any: returns it and advances the
 * consumed-through marker to its `toVersion`. Called by the masked-filter
 * builder for a layer with a live filter-mask stage — at most once per
 * render. A layer whose record is absent (no live stroke) consumes nothing;
 * an instanceId mismatch consumes nothing AND clears nothing (the slot keeps
 * its record and watermark — only a genuine consumption may advance them).
 */
export function consumeStrokeRect(
  volatile: VolatileState,
  layerId: string,
  instanceId: string,
): FilterStrokeRect | undefined {
  return consume<FilterStrokeRect>(
    volatile,
    FILTER_STROKE_DIRTY_KEY,
    layerId,
    instanceId,
    (record) => record.instanceId,
  );
}

/**
 * The last consumed record's `toVersion` for this layer (0 = none). The
 * producer reads this to detect that the engine consumed its accumulated
 * window and the next stamp must start a fresh rect. A PURE READ: it never
 * creates the slot map — a layer that has never published simply reports 0.
 */
export function consumedThrough(volatile: VolatileState, layerId: string): number {
  return mailboxConsumedThrough(volatile, FILTER_STROKE_DIRTY_KEY, layerId);
}

// ─────────────────────────────────────────────────────────────
// Frame-boundary exit: the render hints this station contributes
// ─────────────────────────────────────────────────────────────

/**
 * The FILTER arm's per-tick bundle — the filter station's mirror of
 * `straightenTickOf` / `fragmentTickOf`: ONE call yields everything the
 * render bridge consumes from this station for a single frame, assembled
 * into the engine's `RenderHints` contract.
 *
 * `RenderController` calls it at the frame boundary so the graph build
 * consumes the in-drag filter-preview flag and the live stroke's
 * consume-once dirty rect as plain hint fields, never by reaching back into
 * the state layer. Both fields are filter-domain facts: the drag flag is a
 * value mirror (re-readable every frame), the dirty-rect consumer a mailbox
 * consumption closure capturing THIS tick's volatile (the same live object
 * the facade writes), so an engine-side consumption is visible to the
 * producer immediately. The name is deliberately read/mutate-neutral — the
 * bundle carries a mirror AND a write-back verb.
 */
export function filterTickOf(volatile: VolatileState): FilterHint {
  const preview = previewOf(volatile);
  return {
    filterPreviewLayerId: preview?.layerId,
    filterLiveInstanceId: preview?.liveInstanceId,
    filterPreviewWindowed: (volatile.transient[FILTER_PREVIEW_WINDOW_KEY] as unknown) === true,
    filterStrokeDirtyRect: (layerId: string, instanceId: string) =>
      consumeStrokeRect(volatile, layerId, instanceId),
  };
}
