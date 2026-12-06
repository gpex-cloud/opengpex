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
 * The VOLATILE fast-track wire contracts — the type vocabulary of the
 * transient bag, the buffered drafts, and the consume-once mailbox, shared
 * between the producers (plugins/stations), the facade, and the engine.
 * Contract home only: the mechanisms live in `core/state/volatile/`.
 */
import { Frame, Layer, CameraState } from './models';
import { SmartGuideData } from './geometry';
import { LocalRect } from './primitives';
import type { FilterCategory, LayerFilterParams } from './filters';
import { SpringChannel } from './plugins';
import type { EditorData } from './state';

/**
 * VolatileInteraction: High-frequency interaction transient data.
 * Lives in the fast-track (volatileRef), NOT in the Reducer state.
 * Does not trigger React re-renders when mutated.
 *
 */
export interface VolatileInteraction {
  /** Currently hovered layer ID (null = no hover) */
  hoveredLayerId: string | null;
  /** Whether the cursor is hovering the active (selected) layer */
  isHoveringActiveLayer: boolean;
  /** THE cursor output — the single resolved value the viewport (and
   * element-level consumers) display. Computed by the cursor service from
   * the inputs below; never written by plugins directly. */
  resolvedCursor: string | null;
  /** The resolved cursor WHEN it carries global (object-manipulation)
   * semantics — move/grab/grabbing — else null. Elements that own a base
   * cursor of their own (e.g. a contenteditable's 'text' caret) yield to
   * this value and keep their base otherwise; the global-family policy
   * lives here in the service, not at the element. */
  globalCursor: string | null;
  /** Per-channel spring key engagement (the channel's physical key held,
   * not suppressed). `meta` is the only channel with semantics attached
   * today (cursor priority + press routing); `alt` / `shift` are reserved
   * for future spring channels. */
  springChannels: Record<SpringChannel, boolean>;
  /** Spring key suppression: a modal context (e.g. Re-Canvas) claims every
   * press and must not be overridden by the spring key — while true the
   * cursor service skips the spring priority and the dispatcher routes
   * Cmd+drag as a bare drag. */
  springSuppressed: boolean;
  /** HUD toast message (null = no message) */
  hud: { message: string; type: 'info' | 'success' | 'error'; subtitle?: string } | null;
  /** Smart guide alignment data during interactions */
  smartguides: SmartGuideData | null;
}

/**
 * ONE live eraser/restore mask preview record — the mid-stroke scratch that
 * replaces that record's baked copy in the composited scene.
 *
 * `bounds` is the FULL layer-local placement rect the mask canvas is anchored
 * to — origin `LayerUtils.getMaskOrigin(layer)` plus the mask canvas dims
 * (the layer's `bounding.w/h`). It must equal the `BitmapMask.bounds` the
 * subsequent bake persists, otherwise the preview and the committed result
 * would disagree ("preview right, landing wrong"). Consumers: the
 * mask-coverage-tint overlay reads it to describe a BRAND-NEW record's first
 * stroke (the record has no domain bounds to inherit until its first bake
 * lands); the combine path does not read it (an existing record's placement
 * comes from its own `BitmapMask.bounds`). Absent ⇒ that entry contributes
 * no tint desc — the overlay never guesses a rectangle.
 *
 * `hard` mirrors the `BitmapMask.hard` the bake will persist (same
 * "preview == landing" contract as `bounds`): threshold the sampled mask
 * alpha at 0.5 for a binary edge. Omitted = soft.
 *
 * `inverted` mirrors the `BitmapMask.inverted` the bake will persist (same
 * contract): the record's FAMILY in the two-family combine — `false` (omit)
 * = erase family (alpha into the product), `true` = restore family (`1 − α`
 * into the max). The combine pass must sample the live scratch with the same
 * family semantics the baked record will get, or the preview and the landing
 * would disagree.
 */
export interface BitmapMaskOverrideEntry {
  source: ImageBitmap | OffscreenCanvas;
  bounds?: { readonly x: number; readonly y: number; readonly w: number; readonly h: number };
  version?: number;
  hard?: boolean;
  inverted?: boolean;
}

/**
 * Live bmask preview records of ONE layer, keyed by `maskId`. Multi-slot by
 * design: a single stroke may drive several records at once (the restore
 * architecture's "erase a hole into every active restore record" op), so the
 * assembler replaces EACH keyed record's baked source with its live scratch
 * while the remaining records keep their baked textures. The dispatched map
 * is the session's FULL live set — it replaces the previous map wholesale.
 * A key may reference a record that does not exist in `layer.bitmapMasks`
 * yet (a brand-new record mid-stroke, baked as an add at stroke end).
 */
export type BitmapMaskOverrideMap = Record<string, BitmapMaskOverrideEntry>;

/**
 * One live pixel-filter coverage mask preview entry — the mid-stroke scratch
 * canvas that overrides an instance's persisted `FilterMask` while painting.
 *
 * `category` and `params` carry metadata for a cold first stroke whose filter
 * instance has not yet been committed to `Layer.filters`. The stroke's
 * per-frame transient dirty region travels on a SEPARATE volatile side
 * channel (the `FilterStrokeRect` below, consumed by the render graph's
 * masked-filter builder) — deliberately NOT on this entry, which the engine
 * reads only as pixels + bounds + version.
 */
export interface FilterMaskOverrideEntry {
  source: ImageBitmap | OffscreenCanvas;
  bounds: LocalRect;
  /** Issued monotonically by `fast.overrideFilterMask`; callers may omit it. */
  version?: number;
  painted: boolean;
  category?: FilterCategory;
  params?: LayerFilterParams;
}

/**
 * Live pixel-filter mask preview entries for one layer, keyed by
 * `LayerFilterInstance.id`. Never landed via the generic `LayerDraft.patch`
 * merge; committed through the filter bake path instead.
 */
export type FilterMaskOverrideMap = Record<string, FilterMaskOverrideEntry>;

/**
 * The ONE mask a tool gesture is previewing through the engine's
 * mask-coverage-tint overlay (e.g. hold Alt during a retouch stroke to see
 * the filter mask's painted coverage), parked under the `maskTintTransient`
 * transient key. `layerId` scopes the mask owner layer and `maskId` is the
 * mask's gate identity: a filter instance id (`LayerFilterInstance.id`) for
 * the filter-mask family, or the record id (`BitmapMask.id`) for the
 * bitmap-mask family. The type definition lives with the other volatile
 * payloads; the keys, readers and writers live in the mask-tint station
 * (`core/state/volatile/stations/maskTint.ts`).
 */
export interface MaskTintTransientTarget {
  readonly layerId: string;
  readonly maskId: string;
}

/**
 * The per-frame transient dirty region of one live filter-mask stroke — the
 * union of every stamp footprint painted SINCE THE ENGINE LAST CONSUMED a
 * record of this stroke, in LAYER-LOCAL LOGICAL px (the same frame the
 * override entry's `bounds` uses).
 *
 * It rides the volatile override channel ONLY: it never lands in Redux (the
 * fmask draft is never merged), never enters the render `Scene` (the filter
 * translator must not copy it into a stage descriptor), and therefore never
 * contributes to any composite signature or stage summary. Its consumer is
 * the render graph's masked-filter builder, which hands it to
 * `MaskedFilterPass` so an in-stroke frame composes ONLY the freshly painted
 * region instead of the whole accumulated mask bounds.
 *
 * `fromVersion`/`toVersion` are the facade-issued monotonic override versions
 * of the FIRST and LAST stamp the rect covers, letting the Pass verify —
 * against the version its cache slot last composed — that no stamp was
 * missed between renders before trusting the rect as a complete delta. Any
 * discontinuity falls back to the conservative union path.
 */
export interface FilterStrokeRect {
  /** Filter instance id the rect belongs to (the override map's key). */
  readonly instanceId: string;
  /** Accumulated stamp footprint, layer-local logical px. */
  readonly bounds: LocalRect;
  /** Facade-issued override version of the first accumulated stamp. */
  readonly fromVersion: number;
  /** Facade-issued override version of the last accumulated stamp. */
  readonly toVersion: number;
}

/**
 * RenderHints — the volatile → render frame-boundary injection contract: the
 * gesture-scoped side channels the live render must see WITHOUT entering the
 * `Scene`. The render contract has two value channels: the `Scene` is the
 * DECLARATIVE document truth (it feeds composite signatures, serialization,
 * and stage summaries), while volatile transients are per-gesture scratch
 * that must never contaminate those. Instead of the engine importing state
 * modules, the render bridge reads the tick's volatile at the frame boundary
 * (through the volatile family's own readers) and injects the facts here;
 * the graph build then consumes them as plain build-context fields.
 *
 * Every field is optional and absent means "no live gesture" — the exact
 * 1:1 frame, identical to pre-hint frames. Hints never enter the `Scene`,
 * never participate in any composite signature, and are never serialized.
 * One deliberate exception to "no cache keys": the channel composite cache
 * derives a LOCAL era key from the filter-preview layer id (preview eras vs
 * the exact 1:1 era) so a release frame whose scene is byte-identical to the
 * last preview frame's still rebuilds at full quality — the Scene vocabulary
 * itself stays hint-free.
 */
export interface RenderHints {
  /** The layer whose filter chain renders as an interactive drag preview, if any. */
  readonly filterPreviewLayerId?: string;
  /** Consume-once handoff of a live filter-mask stroke's transient dirty rect. */
  readonly filterStrokeDirtyRect?: (layerId: string, instanceId: string) => FilterStrokeRect | undefined;
}

/**
 * A per-gesture fast-track draft for one layer (keyed `frameId:layerId` in
 * `VolatileState.buffered.layers`). Split by LANDING semantics — the only
 * data-level distinction the bag has:
 *
 *   • `patch` — Layer fields streamed by the live gesture, LANDED onto the
 *     Layer when the transaction commits (pose during a move, `adjustments`
 *     during a slider drag, `strokeData`/`markerData` during vector drawing).
 *   • `bmask` — live eraser/restore bitmap mask preview, keyed by `maskId`;
 *     NEVER landed via the draft merge (the eraser bakes through its own commit
 *     path). See {@link BitmapMaskOverrideMap} / {@link BitmapMaskOverrideEntry}
 *     for the per-record "preview == landing" contracts.
 *   • `fmask` — live pixel-filter mask preview, keyed by filter instance id;
 *     NEVER landed via the draft merge (committed through its own filter mask
 *     bake path).
 *
 * `useIncreComp` is a WRITER DECLARATION, not a layer property: the gesture
 * session that redefines a vector source (brush stroke / marker shape) opts in
 * once at transaction open, declaring "my updates are per-frame churn — run
 * Incremental Compositing for me". It is a request, not a promise: engagement
 * is still gated (topmost layer, ≥2 layers, below-stack signature match). The
 * probe reads this declaration instead of sniffing payload field names, so the
 * engine never needs to know which tools exist. Gestures are exclusive and
 * drafts are cleared at commit/abort, so `patch` and `bmask` never coexist on
 * one draft in practice.
 */
export interface LayerDraft {
  /** Landing patch — see the interface doc. */
  patch?: Partial<Layer>;
  /** Writer declaration: opt this gesture into Incremental Compositing. */
  useIncreComp?: boolean;
  /** Live bitmap mask preview — see the interface doc. */
  bmask?: BitmapMaskOverrideMap;
  /** Live pixel-filter mask preview — see the interface doc. */
  fmask?: FilterMaskOverrideMap;
}

/**
 * TransformLayer — live payload of an in-flight FRAGMENT scale gesture
 * (peel exchange — key `fragmentTransform` in `VolatileState.transient`).
 *
 * The gesture lands cx/cy/rotation through the regular buffered layer patch
 * (real Layer fields the merge already streams), but the magnification has NO
 * Layer field to ride (`Layer.scale` is deprecated and must not gain
 * rendering semantics), so it lives here and reaches the renderer through
 * SceneAssembler's `getLayerPoseOverride` seam — recomputed every frame,
 * never cached, never part of a composite signature. The bake command reads
 * the same payload to render the final composite, so the baked pixels are
 * the exact ones the preview showed.
 */
export interface TransformLayer {
  /** The layer being transformed (the peel exchange id). */
  layerId: string;
  /**
   * The asset the gesture is magnifying. The overlay applies ONLY while the
   * layer still renders this asset: once the bake swaps the layer onto its
   * new (already magnified) asset, the overlay stands down by itself, so the
   * hand-over from preview to baked pixels can never double-scale a frame.
   */
  sourceAssetId?: string;
  /** Per-axis magnification relative to the gesture-start pose. */
  scaleX: number;
  scaleY: number;
  /**
   * sourceAngle slots (degrees): the preview linear part composes
   * `O(rotationDeg) · diag(scaleX, scaleY) · R(−sourceAngle)`. sourceAngle
   * is the content's tilt inside the bitmap (left by earlier peel bakes);
   * cancelling it BEFORE the stretch lets the factors scale along the
   * content's own axes. Both slots ride together; absent (→ bare `O·S`)
   * when the tilt is 0.
   */
  rotationDeg?: number;
  sourceAngle?: number;
}

/**
 * Declarative gesture-feedback record for the system-level displacement
 * label (key `gestureFeedback` in `VolatileState.transient`). A gesture
 * that moves or rotates an entity DECLARES what it is moving and where it
 * started; the shared delta label widget reads this record and renders one
 * `→ dx ↓ dy` / `↻ angle` chip. The declaration rides the gesture's
 * InteractionTransaction, so commit/abort clear it with the rest of the
 * volatile state — no per-handler cleanup and no cross-plugin sniffing of
 * who is moving what.
 */
export interface InteractionGestureFeedback {
  /** Translate shows the entity's displacement; rotate shows its live absolute angle. */
  kind: 'translate' | 'rotate';
  /** Which entity the delta is measured against. */
  target: 'frame' | 'layer';
  /** Layer id when `target` is 'layer' (the merged frame resolves the live pose). */
  targetId?: string;
  /**
   * Gesture-start reference of the moved entity: for 'frame' the selection
   * rect's top-left, for 'layer' the layer's (cx, cy). The widget subtracts
   * it from the live value every frame.
   */
  origin: { x: number; y: number };
}

export interface VolatileState {
  /** Synthesized active state signal */
  activeState: {
    interacting: boolean;
  };

  /** Entity attributes buffer layer (shadow overlap) */
  buffered: {
    layers: Record<string, LayerDraft>;
    frames: Record<string, Partial<Frame>>;
    project: Partial<EditorData>;
  };

  /** Transient data container for plugins and features */
  transient: Record<string, Record<string, unknown>>;

  /** High-frequency interaction transient store (fast-track, not reactive) */
  interaction: VolatileInteraction;

  /**
   * @internal [Perf] Buffer write version counter.
   * Incremented on every `fast.override` write to buffered.layers or buffered.frames.
   * Used by useFastSync snapshot cache to detect staleness without Object.keys().
   */
  _bufferVersion: number;

  /**
   * @internal [Perf] Per-tick merged frame snapshot cache.
   * Computed once by the first useFastSync subscriber in each tick,
   * shared by all subsequent subscribers in the same tick.
   */
  _snapshot?: {
    /** Buffer version when this snapshot was computed */
    version: number;
    /** Source frame reference (React state) — invalidates on state update */
    sourceFrame: Frame;
    /** Merged frame result */
    frame: Frame;
    /** Merged camera result */
    cam: CameraState;
  };
}
export interface VolatileStateHandle {
  volatileRef: React.RefObject<VolatileState>;
  mutate: (mutator: (v: VolatileState) => void) => void;
  update: (patch: Partial<VolatileState>) => void;
  commit: () => void;
  reset: () => void;
  /**
   * Flag-neutral mutation for garbage-collection style cleanup (e.g. dropping
   * shadow buffers of removed frames/layers). Unlike `mutate`, it does NOT set
   * `activeState.interacting = true` — GC is not a user interaction, and forcing
   * the flag on left it stuck `true` after REMOVE_FRAME.
   */
  cleanup: (mutator: (v: VolatileState) => void) => void;
}
