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
 * drafts — the typed read/write channel for `Frame.drafts`, the
 * per-frame container holding in-progress tool sessions keyed by tool id.
 *
 * Two invariants make the container safe to share between the undo ledger,
 * the persistence layer and every tool, and both are enforced HERE rather
 * than by caller discipline:
 *
 * R1a (memoized read-only contract): `readFrameDraft` returns a DEEP COPY of
 * the stored payload, frozen, cached by the payload's object identity in a
 * WeakMap. React consumers never see a new reference on unrelated re-renders
 * (the cache absorbs them), and an undo/redo that swaps the frame replaces
 * the stored payload object — the WeakMap key misses and a fresh copy is
 * built from the restored data, so stale-cache bugs are structurally
 * impossible.
 *
 * R1b (explicit working copy): nothing outside this module ever holds a
 * reference INTO `Frame.drafts`. A tool that wants to edit a draft clones it
 * once via `cloneFrameDraft` (codec-provided fast clone, `structuredClone`
 * fallback), mutates the private copy during the gesture, and hands the
 * finished copy back through `writeFrameDraft`, which replaces the whole
 * entry while sharing the references of untouched keys. Because no alias to
 * the stored payload can ever leak, an in-place mutation can never corrupt a
 * history checkpoint.
 *
 * Tools declare their payload contract through a `DraftCodec` registered
 * from the plugin's `contributions.state.draftCodec`. The codec doubles as
 * the load-time whitelist: keys without a codec (or failing validation) are
 * dropped when a document is hydrated, so drafts saved by newer builds
 * simply vanish in older ones instead of poisoning the state tree.
 */

import { useMemo } from 'react';
import type { Frame } from '../types/models';
import type { Point2D } from '../types/geometry';

/**
 * Viewport transport operations a draft codec can be remapped through.
 *
 * The first four are the D4 symmetry group (canvas Rotate Left/Right and
 * Flip). `rotate_pivot` is the free-angle canvas straighten: an arbitrary
 * rotation ABOUT a fixed pivot. The pivot rotation is NOT expressible by the
 * D4 point maps, so it carries its parameters separately — see
 * {@link DraftPivotRotation}.
 */
export type DraftTransformOperation =
  | 'rotate_r' | 'rotate_l' | 'flip_h' | 'flip_v'
  | 'rotate_pivot';

/**
 * Parameters for the `rotate_pivot` transport operation: the rotation angle
 * (degrees, clockwise-positive in the canvas' y-down convention, matching
 * `Matrix3x3.rotate`) and the fixed pivot the rotation turns about. Every
 * frame-local point p maps to `pivot + R(theta) · (p − pivot)` — the same
 * pivot map the canvas straighten applies to layer poses and selection
 * rings, so drafts stay glued to the pixels.
 */
export interface DraftPivotRotation {
  readonly pivot: Point2D;
  readonly thetaDeg: number;
}

/**
 * The per-tool draft contract. `validate` must be cheap and total: it runs
 * on every hydrate of every frame and guards every read, so a malformed
 * payload degrades to "no draft" rather than crashing a consumer.
 */
export interface DraftCodec<T = unknown> {
  /** Tool id — the key this codec owns inside `Frame.drafts`. */
  readonly toolId: string;
  /** Returns the payload when it is structurally valid, else null. */
  validate(v: unknown): T | null;
  /**
   * Optional fast deep-copy for gesture-start working clones. Omit for
   * small/low-frequency payloads (`structuredClone` is the fallback); tools
   * with hot gesture paths (place/drag per pointer event) provide a
   * hand-rolled point-by-point copy to skip the generic traversal.
   */
  clone?(payload: T): T;
  /**
   * Optional viewport-transform hook. When present, `transformFrame` routes
   * this draft through it so the payload's frame-local geometry stays
   * aligned with the pixels across canvas rotate/flip (same undo step as the
   * pixels). Absent ⇒ the payload is passed through untouched (unknown keys
   * survive a rotation verbatim).
   *
   * For D4 operations (`rotate_r` / `rotate_l` / `flip_h` / `flip_v`) the
   * point map is fully determined by `container` + `operation`. For
   * `rotate_pivot` the caller MUST supply `pivotRotation` — the hook is
   * invoked with it and may assume it is present.
   */
  transform?(
    payload: T,
    container: { w: number; h: number },
    operation: DraftTransformOperation,
    pivotRotation?: DraftPivotRotation,
  ): T;
  /**
   * Optional linear remap for canvas resample / replace. Every frame-local
   * point p maps to `(p.x · scaleX, p.y · scaleY)` about the frame's
   * top-left origin — the same axis map the resampled pixels take, so an
   * in-progress draft stays glued to the artwork it was drawn over.
   * Absent ⇒ the payload passes through untouched (same
   * absent-means-unchanged contract as {@link DraftCodec.transform}).
   */
  scale?(payload: T, scaleX: number, scaleY: number): T;
  /**
   * Optional linear remap for canvas resize (crop/expand). Every frame-local
   * point p maps to `(p.x + dx, p.y + dy)` — the same translation the layer
   * poses take when the canvas origin moves. Absent ⇒ the payload passes
   * through untouched (same absent-means-unchanged contract as
   * {@link DraftCodec.transform}).
   */
  offset?(payload: T, dx: number, dy: number): T;
}

// ─── Codec registry ────────────────────────────────────────────────────────────

const codecs = new Map<string, DraftCodec<unknown>>();

/** Registers (or replaces) the codec owning `toolId`. Called at plugin registration. */
export function registerFrameDraftCodec(codec: DraftCodec<unknown>): void {
  codecs.set(codec.toolId, codec);
}

export function unregisterFrameDraftCodec(toolId: string): void {
  codecs.delete(toolId);
}

export function getFrameDraftCodec(toolId: string): DraftCodec<unknown> | undefined {
  return codecs.get(toolId);
}

export function getFrameDraftCodecs(): DraftCodec<unknown>[] {
  return [...codecs.values()];
}

/** Clears the registry — test isolation only. */
export function resetFrameDraftCodecs(): void {
  codecs.clear();
}

// ─── R1a: memoized read-only copies ────────────────────────────────────────────

const readCache = new WeakMap<object, unknown>();

/**
 * The frozen deep copy of `frame.drafts[toolId]`, or null when the frame has
 * no draft for the tool (or the payload fails codec validation). Same
 * payload reference ⇒ same frozen copy, for the lifetime of that payload.
 */
export function readFrameDraft<T = unknown>(frame: Frame | null | undefined, toolId: string): T | null {
  const payload = frame?.drafts?.[toolId];
  if (!payload || typeof payload !== 'object') return null;
  const cached = readCache.get(payload);
  if (cached !== undefined) return cached as T | null;
  const codec = codecs.get(toolId);
  if (!codec) return null;
  const valid = codec.validate(payload);
  if (!valid) {
    readCache.set(payload, null);
    return null;
  }
  const copy = deepFreeze(clonePayload(toolId, valid));
  readCache.set(payload, copy);
  return copy as T;
}

/**
 * A FRESH mutable deep copy of the stored payload — the gesture-start
 * working clone. Never cached, never frozen: the tool owns this object for
 * the duration of the gesture and hands it back through `writeFrameDraft`.
 */
export function cloneFrameDraft<T = unknown>(frame: Frame | null | undefined, toolId: string): T | null {
  const payload = frame?.drafts?.[toolId];
  if (!payload || typeof payload !== 'object') return null;
  const codec = codecs.get(toolId);
  if (!codec) return null;
  const valid = codec.validate(payload);
  return valid ? (clonePayload(toolId, valid) as T) : null;
}

function clonePayload(toolId: string, payload: unknown): unknown {
  const codec = codecs.get(toolId);
  return codec?.clone ? codec.clone(payload) : structuredClone(payload);
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const key of Object.getOwnPropertyNames(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

// ─── R1b: replace-style write patch ────────────────────────────────────────────

/**
 * Builds the `Partial<Frame>` patch that stores `payload` (or removes the
 * entry when `payload` is null). Untouched keys keep their references, so an
 * unrelated tool's draft is never cloned or invalidated by a pen write — and
 * the Immer patch diff for a history step only ever names the one key that
 * actually changed.
 */
export function writeFrameDraft(frame: Frame, toolId: string, payload: unknown): Pick<Frame, 'drafts'> {
  const next: Record<string, unknown> = { ...(frame.drafts ?? {}) };
  if (payload === null || payload === undefined) delete next[toolId];
  else next[toolId] = payload;
  return { drafts: next };
}

// ─── Load-time sanitization ────────────────────────────────────────────────────

/**
 * Drops every drafts key this build cannot interpret: no codec registered,
 * or codec validation failed. Used by the document hydrator so a file saved
 * by a newer build loads with its unknown drafts evaporated instead of
 * carrying opaque data into the state tree. Surviving entries are stored in
 * their VALIDATED form — a codec may normalize a legacy/residue shape
 * (e.g. the peel codec folds a persisted mid-commit 'committing' back to
 * 'peeled'), and that fold must land in the state tree, not just in reader
 * views, or a stale residue value would keep short-circuiting the live
 * commands forever. Returns undefined when nothing survives, so the
 * `drafts` key itself can be omitted.
 */
export function sanitizeFrameDrafts(drafts: unknown): Record<string, unknown> | undefined {
  if (!drafts || typeof drafts !== 'object' || Array.isArray(drafts)) return undefined;
  const kept: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(drafts as Record<string, unknown>)) {
    const codec = codecs.get(key);
    if (!codec || !value || typeof value !== 'object') continue;
    const valid = codec.validate(value);
    if (!valid) continue;
    kept[key] = valid;
  }
  return Object.keys(kept).length > 0 ? kept : undefined;
}

// ─── React consumption ─────────────────────────────────────────────────────────

/**
 * React-side draft reader. Memoized on the frame identity, so an unrelated
 * re-render hands back the SAME frozen copy (R1a cache makes this cheap)
 * and only a real draft swap (undo/redo/write) produces a new object —
 * downstream useMemo/useEffect dependency arrays behave like any other
 * piece of document state.
 */
export function useFrameDraft<T = unknown>(frame: Frame | null | undefined, toolId: string): T | null {
  return useMemo(() => readFrameDraft<T>(frame, toolId), [frame, toolId]);
}

// ─── Viewport-transform draft remap (application glue) ────────────────────────

/**
 * Draft-side counterpart of the viewport transforms. These closures are what
 * the COMMAND layer injects into the pure geometry operators
 * (`transformFrame` / `straightenFrame`) — the geometry layer stays
 * draft-agnostic, and this module owns both halves of the contract: the
 * `DraftTransformOperation` vocabulary and its single geometric consumer.
 *
 * The point maps mirror the pose maps exactly: the D4 POINT formulas are the
 * same ones transformFrame applies to layer poses and selection polygons
 * (expressed against the PRE-transform canvas dimensions); `rotate_pivot`
 * rotates about the given top-left-origin pivot with the same pivot map the
 * materialization applies to confinement.
 */

/** Remaps the draft record through a D4 viewport transport operation. */
export function remapDraftsForViewportOp(
  operation: DraftTransformOperation,
): (drafts: Record<string, unknown> | undefined, canvas: { w: number; h: number }) => Record<string, unknown> | undefined {
  return (drafts, canvas) => {
    if (!drafts) return undefined;
    let next: Record<string, unknown> | null = null;
    for (const [toolId, payload] of Object.entries(drafts)) {
      const codec = getFrameDraftCodec(toolId);
      const transformed = codec?.transform && payload && typeof payload === 'object'
        ? codec.transform(payload as never, canvas, operation)
        : payload;
      if (transformed !== payload) {
        next ??= { ...drafts };
        next[toolId] = transformed;
      }
    }
    return next ?? drafts;
  };
}

/** Remaps the draft record through a free-angle pivot rotation. */
export function remapDraftsForPivotRotation(
  pivotRotation: DraftPivotRotation,
): (drafts: Record<string, unknown> | undefined, canvas: { w: number; h: number }) => Record<string, unknown> | undefined {
  return (drafts, canvas) => {
    if (!drafts) return undefined;
    let next: Record<string, unknown> | null = null;
    for (const [toolId, payload] of Object.entries(drafts)) {
      const codec = getFrameDraftCodec(toolId);
      const transformed = codec?.transform && payload && typeof payload === 'object'
        ? codec.transform(payload as never, canvas, 'rotate_pivot', pivotRotation)
        : payload;
      if (transformed !== payload) {
        next ??= { ...drafts };
        next[toolId] = transformed;
      }
    }
    return next ?? drafts;
  };
}

/**
 * Draft-side remap for canvas resample / replace: every payload whose codec
 * declares a {@link DraftCodec.scale} hook scales about the frame's
 * top-left origin by the same per-axis factors the pixels take. Entries
 * without the hook pass through by reference; the record itself is copied
 * only when at least one entry actually changed, and an absent record stays
 * absent (undefined in, undefined out).
 */
export function remapDraftsForResize(
  scaleX: number,
  scaleY: number,
): (drafts: Record<string, unknown> | undefined) => Record<string, unknown> | undefined {
  return (drafts) => {
    if (!drafts) return undefined;
    let next: Record<string, unknown> | null = null;
    for (const [toolId, payload] of Object.entries(drafts)) {
      const codec = getFrameDraftCodec(toolId);
      const scaled = codec?.scale && payload && typeof payload === 'object'
        ? codec.scale(payload, scaleX, scaleY)
        : payload;
      if (scaled !== payload) {
        next ??= { ...drafts };
        next[toolId] = scaled;
      }
    }
    return next ?? drafts;
  };
}

/**
 * Draft-side remap for canvas resize (crop/expand): every payload whose codec
 * declares a {@link DraftCodec.offset} hook translates by the same offset the
 * layer poses take when the canvas origin moves (the command passes that
 * shift directly, already negated). Entries without the hook pass through by
 * reference; the record is copied only when at least one entry changed, and
 * an absent record stays absent.
 */
export function remapDraftsForCanvasShift(
  dx: number,
  dy: number,
): (drafts: Record<string, unknown> | undefined) => Record<string, unknown> | undefined {
  return (drafts) => {
    if (!drafts) return undefined;
    let next: Record<string, unknown> | null = null;
    for (const [toolId, payload] of Object.entries(drafts)) {
      const codec = getFrameDraftCodec(toolId);
      const shifted = codec?.offset && payload && typeof payload === 'object'
        ? codec.offset(payload, dx, dy)
        : payload;
      if (shifted !== payload) {
        next ??= { ...drafts };
        next[toolId] = shifted;
      }
    }
    return next ?? drafts;
  };
}
