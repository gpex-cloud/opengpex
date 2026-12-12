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
 * Plugin Types: Plugin and protocol definitions
 */
import { EditorState, EditorSlot, EditorAction, InteractionSignalValue } from './state';
import { GeometryService, WorldPoint, LocalPoint, ViewportPoint, Point2D } from './geometry';
import { CraftPayloads, Frame, Layer } from './models';
import type { EditorActions } from './actions';
import type { EditorContextValue } from './context';
import type { PixelService, AssetService } from './services';
import type { EngineContribution } from '../engine/pipeline/scene/engineContribution';
import type { DraftCodec } from '../state/drafts';

export interface EditorShortcut {
  id: string;
  name: string;
  category: string;
  key: string;
  ctrl?: boolean;
  shift?: boolean;
  alt?: boolean;
  meta?: boolean;
  /**
   * Number of consecutive taps required to fire this shortcut, default 1.
   *
   * When `taps > 1`, the same key (with matching modifier set) must be
   * pressed `taps` times within `tapWindowMs` of each other for `action`
   * to dispatch. Intermediate presses are swallowed via `preventDefault`
   * so a half-completed gesture doesn't leak into other listeners
   * (browser find, form fields, etc.).
   *
   * Auto-repeat (`KeyboardEvent.repeat`) is never counted as a tap, so
   * holding the key down can't be mistaken for a multi-tap.
   *
   * Why this lives on the shortcut definition (not in user-land code):
   * mirrors a common UX gesture (e.g. "double-tap A to toggle AA") in a
   * single declarative line, with the matching label automatically
   * propagated through `formatShortcut` → `shortcutLabel`.
   */
  taps?: number;
  /**
   * Max ms between consecutive taps when `taps > 1`, default 400ms.
   * 400 mirrors macOS double-click default and the de-facto "intentional
   * double-tap" range across desktop UIs; below ~250ms deliberate
   * presses get rejected, above ~500ms unrelated subsequent presses
   * start chaining into accidental fires.
   */
  tapWindowMs?: number;
  action: () => void;
  description: string;
}




export interface UIContribution {
  slot: EditorSlot;
  component: React.ComponentType<Record<string, unknown>>;
  group?: string; // Stable group identifier (e.g. 'viewport', 'preferences') used for tab grouping and i18n
  title?: string; // Display title / i18n translation key
  order?: number;
  icon?: React.ReactNode;
}

/**
 * Namespaced contribution entry point on {@link EditorPlugin}.
 *
 * The namespaces split by CONSUMER, not by domain: `ui` holds mount points
 * consumed by the React workspace; future engine-side extension points (e.g.
 * scene-assembly translators) will live under `engine`, whose anchor interface
 * and registry live next to the engine seam that consumes them. Tool-private
 * logic never belongs in any namespace — only things the framework can consume
 * without knowing the tool's identity.
 */
/**
 * Scale one layer's plugin-owned live payload to a new document size.
 *
 * Pure function over the CRAFT-PAYLOAD CONTAINER SLICE (`Layer.crafts`): the
 * plugin only ever touches its own member inside the container, never the
 * whole layer — which is what lets the resample orchestrator merge every
 * branch's fragment into ONE container update and apply it with a single
 * `LayerUtils.patchCraft` call (sibling payloads in the same container can
 * never clobber each other). Returns the payload fragment to merge (e.g.
 * `{ markerData: {...} }`), or `undefined` when the container carries no
 * payload this scaler owns. `sx`/`sy` are the uniform resample's per-axis
 * scale factors; scalar px quantities (radii, stroke widths) follow the
 * orchestrator's convention of scaling by `sx` (uniform scale guarantees
 * `sx ≈ sy`).
 *
 * The runtime registry for this contract lives next to its consumer, in
 * `core/layer/contributions/resizingScaler.ts` (which re-exports this type).
 */
export type ResizingScaler = (
  crafts: CraftPayloads | undefined,
  sx: number,
  sy: number,
) => Partial<CraftPayloads> | undefined;

/**
 * Void verdict for one plugin's layer payloads, in the layer void probe's own
 * THREE-STATE semantics — the returned value IS the final picking answer, no
 * inversion downstream:
 *
 *   - `true`      → VOID: the point is over EMPTY ink of this family's
 *                   payload, so the pick pierces through the layer;
 *   - `false`     → CONTENT: the point is over painted content, the pick
 *                   stops at this layer;
 *   - `undefined` → DECLINE: the layer carries no payload this probe owns
 *                   (or nothing paintable) — the void probe keeps its
 *                   built-in verdict or degrades to the geometric hit.
 *                   `undefined` never means "no hit".
 *
 * A plugin registers a probe for its own payload family (the pen family is
 * the founding case) through `contributions.layer.voidProber`; the layer void
 * probe (`core/layer/void-probe.ts`) walks the registered probes after its
 * built-in adjudication and adopts the first non-`undefined` verdict as-is.
 * The non-overlap contract mirrors the engine's vector-source contributors.
 *
 * The core's built-in families (image alpha, brush strokes, declarative SDF
 * coverage) do NOT route through this slot — the void probe adjudicates them
 * itself.
 *
 * The runtime registry for this contract lives next to its consumer, in
 * `core/layer/contributions/voidProber.ts` (which re-exports this type).
 */
export type VoidProber = (layer: Layer, p: Point2D) => boolean | undefined;

/** Slot contracts under `contributions.layer`. */
export interface LayerContribution {
  /** Plugin-owned live payload resizing during uniform document resample
   *  (the marker payload's px quantities today). Wired by the plugin registry
   *  into the layer-domain registry that the resample orchestration walks. */
  readonly resizingScaler?: ResizingScaler;
  /** Plugin-owned void verdict consumed by the layer void probe (the pen
   *  family today). Wired by the plugin registry into the layer-domain
   *  registry that `core/layer/void-probe.ts` walks; three-state semantics
   *  per {@link VoidProber}. */
  readonly voidProber?: VoidProber;
}

export interface PluginContributions {
  /** UI slot mount points, consumed by the workspace render loop. */
  readonly ui?: UIContribution[];
  /** Engine extension points, consumed through registry seams (each slot's
   *  anchor interface + registry live next to the engine module that consumes
   *  them — e.g. `translators/vector.ts` owns the vectorSource slot). */
  readonly engine?: EngineContribution;
  /** Layer-domain extension points, consumed by `core/layer` services. Same
   *  ownership contract as `state.draftCodec`: each slot's anchor interface +
   *  runtime registry live next to the core/layer module that CONSUMES them,
   *  never under `engine` (that would invert the dependency arrow — engine
   *  must not depend on layer). The `resizingScaler` slot's consumer is
   *  LayerService's uniform-resample orchestration
   *  (`core/layer/services/resizing.ts` via `contributions/resizingScaler.ts`). */
  readonly layer?: LayerContribution;
  /** State extension points, consumed by the drafts registry. A plugin
   *  that keeps an in-progress session on `Frame.drafts` declares its payload
   *  contract here; the codec doubles as the load-time whitelist (keys
   *  without a codec are dropped when a document hydrates). */
  readonly state?: { readonly draftCodec?: DraftCodec<unknown> };
}

export interface CommandInterceptor {
  beforeExecute?: (id: string, context: EditorContextValue) => boolean | void;
}

export interface InteractionEvent {
  nativeEvent: PointerEvent | MouseEvent | React.MouseEvent | React.PointerEvent;
  point: {
    screen: ViewportPoint;
    world: WorldPoint;
    canvas: LocalPoint;
  };
  keys: { shift: boolean; alt: boolean; meta: boolean };
  /**
   * Spring-key snapshot, resolved ONCE per event by the viewport event
   * builder. Per-modifier spring channels; `meta` is the Cmd/Ctrl logical
   * key (Meta on macOS, Ctrl elsewhere) ENGAGED as a spring key: physically
   * held AND not suppressed by a modal context (e.g. Re-Canvas owns every
   * press). While a channel is engaged, the dispatcher routes the press ONLY
   * to handlers that declare `springOverride` for that channel (tool-specific
   * spring semantics) plus the global layer-move fallback — every other
   * handler is treated as nonexistent, so "spring key = move the object
   * under the pointer" holds in any tool without per-tool cooperation.
   * `alt` / `shift` are physical modifier states reserved for future spring
   * channels — no spring semantics are attached to them yet (tools read
   * `keys.alt` / `keys.shift` for their continuous mid-gesture semantics).
   */
  spring: { meta: boolean; alt: boolean; shift: boolean };
  /**
   * Pointer device metadata extracted from the native PointerEvent.
   * Provides type-safe access to pressure, tilt, and device type without
   * needing unsafe `as PointerEvent` casts in handler code.
   *
   * For mouse input: pressure is 0.5 when button pressed, 0 otherwise.
   * For pen/stylus: pressure reflects actual pen pressure (0–1).
   * For touch: pressure is typically 1 (binary).
   */
  pointer: {
    /** Pointer ID (stable within a single gesture, unique across concurrent pointers) */
    id: number;
    /** Normalized pressure (0–1). Mouse: 0.5 when pressed. Pen: actual pressure. */
    pressure: number;
    /** Tilt angle in X axis (-90 to 90 degrees). 0 for mouse. */
    tiltX: number;
    /** Tilt angle in Y axis (-90 to 90 degrees). 0 for mouse. */
    tiltY: number;
    /** Rotation of the pointer (0–359 degrees). 0 for mouse. */
    twist: number;
    /** Input device type */
    pointerType: 'mouse' | 'pen' | 'touch';
  };
  geometry: GeometryService;
  /**
   * Layer domain service. Feature code resolves layer-record questions
   * (placement alignment, factory, bake) HERE — never by importing core
   * geometry/layer operators directly; the snap business posture lives at
   * `layers.snap.snapLayerPlacement`.
   */
  layers: import('../layer/types').LayerService;
  pixels: PixelService;
  assets: AssetService;
  /** Brush library service (registry facades + global ledgers) — the gesture-layer access point. */
  brushes: import('../brush/service').BrushService;
  actions: EditorActions;
  state: EditorState;
  activeFrame: Frame;
}

export interface PluginManifest {
  id: string;            // Unique identifier for the plugin (e.g. base.viewport_options)
  displayName: string;   // Intuitive display name in UI
  version: string;       // Plugin version (follows SemVer specification, e.g. 1.0.0)
  description: string;   // Brief description of plugin features
  category: 'options' | 'drawers' | 'backstage' | 'panels' | 'overlays' | string; // Category
  author: string;        // Author or organization name

  // ─── Critical fields that should be established early ───
  requirements?: {
    coreVersion?: string; // Core kernel version dependency (e.g. ">=1.0.0"), prevents crash when loading plugin on older kernels
    auth?: 'none' | 'auth_required' | 'cloud_required'; // Environment requirements
    permission?: string;  // Access control permission point (e.g. "use-ai-studio"), used to trigger paywalls
  };

  // ─── Metadata reserved for future plugin marketplace ───
  links?: {
    homepage?: string;    // Plugin homepage or GitHub repository URL
    documentation?: string; // Plugin documentation URL
  };
}

export type PluginShowPolicy = 'always-show' | 'frame-required';

export interface EditorCommand<P = never, R = unknown> {
  id: string;
  name: string;
  /**
   * Workflow category for grouping in the User Guide panel.
   * Examples: 'History', 'Selection', 'Drawing', 'Color', 'Layers', 'View', 'File'.
   * Commands without a category are placed in the 'Others' group.
   */
  category?: string;
  undoable?: boolean;
  execute: (ctx: EditorContextValue, payload: P) => R;
  shortcut?: Omit<EditorShortcut, 'id' | 'name' | 'category' | 'action' | 'description'>;
  shortcuts?: Omit<EditorShortcut, 'id' | 'name' | 'category' | 'action' | 'description'>[];
}

export interface BuiltCommand<P = never, R = unknown> extends EditorCommand<P, R> {
  uid: string;
}

/**
 * CommandInstance: Command instance bound to current editor context at runtime
 */
export interface CommandInstance<P = void, R = void> {
  readonly name: string;
  execute: [P] extends [void] ? (payload?: never) => R : [unknown] extends [P] ? (payload?: unknown) => R : (payload: P) => R;
  readonly shortcutLabel: string;
}

export interface EditorSignal {
  id: string;
  name: string;
  defaultValue: InteractionSignalValue;
  scope: 'private' | 'public';
}

export interface BuiltSignal extends EditorSignal {
  uid: string;
}

/** Modifier channels that can carry spring-key semantics. `meta` is the
 * Cmd/Ctrl logical key (Meta on macOS, Ctrl elsewhere) — the only channel
 * with an engaged spring semantics today; `alt` / `shift` are reserved. */
export type SpringChannel = 'meta' | 'alt' | 'shift';

export interface InteractionHandler {
  id: string;
  priority: number;
  /**
   * Declare that this handler OVERRIDES a spring channel's default routing
   * (global temporary-move) with a tool-specific meaning inside its own hit
   * region (e.g. selection peel, editing-state text move, whole-draft
   * translate). While the channel is engaged, the dispatcher consults ONLY
   * handlers that declare an override for it (plus the layer-move fallback),
   * so omitting it means the handler is filtered out entirely while the
   * channel is down and the global fallback owns the press. Declare the
   * channel(s) this handler gives a spring meaning to — one channel, or a
   * list when the handler attaches semantics to several (selection drawing
   * claims Shift = boolean-union and Alt = boolean-difference).
   */
  springOverride?: SpringChannel | SpringChannel[];
  test: (e: InteractionEvent) => boolean;
  onStart: (e: InteractionEvent) => void;
  onMove: (e: InteractionEvent) => void;
  onEnd: (e: InteractionEvent) => unknown;
  /**
   * Called when the interaction is cancelled externally (e.g., user presses Esc).
   * The handler should abort any in-progress transaction and clean up state.
   * Optional: handlers that don't implement this will simply have their active session cleared.
   */
  onCancel?: (e: InteractionEvent) => void;
}

/**
 * AutoRevealRule: Declarative auto-reveal configuration for SIDE_BAR plugins.
 *
 * Drives edge-triggered (not level-triggered) drawer expansion/collapse
 * based on editor state conditions.
 */
export interface AutoRevealRule {
  /**
   * Condition function: returns whether this drawer should be open.
   * Only triggers expansion at the false → true edge (not while staying true).
   * Must be a pure function with O(1) complexity — no deep traversal.
   */
  when: (state: EditorState) => boolean;

  /**
   * Behavior when `when()` transitions from true → false.
   *
   * - `'sticky'` (default): Do nothing — drawer stays open until user manually closes it.
   * - `'restore'`: Restore the drawer's open state from before activation.
   *   If it was closed before, close it again; if it was open, leave it open.
   * - `'collapse'`: Always collapse the drawer when the condition becomes false.
   */
  collapseWhenFalse?: 'sticky' | 'restore' | 'collapse';

  /**
   * Priority: higher value = higher precedence when multiple drawers reveal simultaneously.
   * Default: 0.
   */
  priority?: number;
}

export interface EditorPlugin {
  // --- 1. Identity & Metadata ---
  manifest: PluginManifest;
  sourceType?: 'base' | 'community' | 'user' | string;
  _folderName?: string;

  // --- 2. Layout & UI ---
  slot: EditorSlot;
  show?: PluginShowPolicy;
  icon?: React.ReactNode;
  order?: number;
  side?: 'left' | 'right';

  // --- 3. Functional Properties ---
  component: React.ComponentType<Record<string, unknown>>;
  initialConfig?: Record<string, unknown>;
  commands?: EditorCommand<never, unknown>[];
  signals?: EditorSignal[];
  contributions?: PluginContributions;
  interceptors?: {
    command?: CommandInterceptor;
  };
  /** Interaction handler provided by plugin (Interaction v2.0) */
  interactions?: InteractionHandler[];
  onAction?: (action: EditorAction, state: EditorState, actions: EditorActions) => void;
  deprecated?: boolean | string;

  // --- 4. Drawer Auto-Reveal ---
  /** Declarative auto-reveal rule for SIDE_BAR plugins */
  autoReveal?: AutoRevealRule;

  // --- 5. Lifecycle Hooks ---
  /**
   * Called once after plugin registration during app startup.
   *
   * ⚠️ **Partial Context Warning**: `onInit` is invoked at registration time,
   * before the full EditorContext is mounted. The `ctx` parameter only contains:
   *
   * | Field          | Available | Notes                                        |
   * |----------------|-----------|----------------------------------------------|
   * | `ctx.actions`  | ✅ Yes    | EditorActions (registerCommand, etc.)         |
   * | `ctx.state`    | ❌ No     | EditorState is not yet hydrated               |
   * | `ctx.scoped`   | ❌ No     | Scoped plugin config requires full context    |
   * | `ctx.plugins`  | ❌ No     | PluginService ref not yet injected            |
   * | `ctx.assets`   | ❌ No     | AssetService not yet available                |
   *
   * **Best practices:**
   * - Use `onInit` only for side-effect-free bootstrapping (e.g. hydrating
   *   from localStorage, registering global listeners, preflight checks).
   * - Do NOT rely on `ctx.scoped`, `ctx.state`, or other runtime-dependent fields.
   * - For logic that requires full context, use component-level `useEffect` instead.
   */
  onInit?: (ctx: EditorContextValue) => void;
  /**
   * Called when the plugin is unregistered / unmounted.
   * Use for cleanup (event listener removal, timer cancellation, etc.).
   *
   * Note: Same partial context limitation applies as `onInit`.
   */
  onDestroy?: (ctx: EditorContextValue) => void;
}

export interface BuiltPlugin extends Omit<EditorPlugin, 'commands' | 'signals'> {
  uid: string; // Unique ID (author.short_id)
  group: string;
  enabled: boolean;
  commands?: BuiltCommand[];
  signals?: BuiltSignal[];
}

export interface PluginService {
  subscribe(listener: () => void): () => void;
  isPluginVisible(plugin: BuiltPlugin, context: { hasActiveFrame: boolean }): boolean;

  /** Check if a plugin is currently in "busy" state (e.g. running async task) */
  isBusy(pluginUid: string): boolean;
  /** Set the busy state for a plugin — triggers DrawerBar icon animation */
  setBusy(pluginUid: string, busy: boolean): void;
  registerPlugin(plugin: BuiltPlugin): void;
  unregisterPlugin(pluginId: string): void;
  getPlugin(pluginId: string): BuiltPlugin | undefined;
  getAllPlugins(): BuiltPlugin[];

  registerCommand(command: BuiltCommand, triggerNotify?: boolean): void;
  unregisterCommand(commandId: string, triggerNotify?: boolean): void;
  getCommand(commandId: string): BuiltCommand | undefined;
  getAllCommands(): BuiltCommand[];

  registerShortcut(shortcut: EditorShortcut, triggerNotify?: boolean): void;
  unregisterShortcut(shortcutId: string, triggerNotify?: boolean): void;
  getShortcut(shortcutId: string): EditorShortcut | undefined;
  getAllShortcuts(): EditorShortcut[];

  getShortcutLabel(commandId: string, all?: boolean): string;
  getShortcutLabels(commandId: string): string[];

  registerSignal(signal: BuiltSignal, triggerNotify?: boolean): void;
  unregisterSignal(signalId: string, triggerNotify?: boolean): void;
  getSignal(signalId: string): BuiltSignal | undefined;
  getAllSignals(): BuiltSignal[];
}
