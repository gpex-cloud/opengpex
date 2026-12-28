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



/** -----------------------------------------------------------------*/
/** Viewport Settings -----------------------------------------------*/
/** -----------------------------------------------------------------*/

/** Viewport scroll/zoom behavior mode. */
export type ViewportScrollMode = 'legacy' | 'modern';

/**
 * Default viewport scroll mode.
 * - 'legacy': Scroll=Pan, Ctrl/Alt+Scroll=Zoom (Figma/PS style)
 * - 'modern': Scroll=Zoom, Ctrl+Scroll=Pan (Google Maps/Blender style)
 *
 * Currently a static constant; will be promoted to a runtime-switchable
 * preset via PresetsFactory in a future iteration.
 *
 */
export const VIEWPORT_SCROLL_MODE: ViewportScrollMode = 'legacy';

// [REFACTOR-2026-06-22] `VIEWPORT_FIT_FACTOR` (0.90) was removed:
// it duplicated the role of `padding` (numeric breathing room) inside
// `getFitCamera`, causing fit-paths to apply both an 80px padding AND
// an extra 10% shrink — wasting space on large screens, cramping small.
// The single source of breathing room is now `padding` passed via
// `CameraCenterOptions`.

/**
 * Default fit-camera padding (in viewport pixels).
 *
 * Geometric breathing room between the canvas and the safe-area boundary
 * during any "fit" computation (`getFitCamera`). This is **orthogonal** to
 * `offsetXxx` (which represents chrome occupancy from LayoutProvider slots).
 *
 * Adjust here to globally tighten/loosen fit results across:
 * - `viewport.fit` / `viewport.actualSize` (translate.ts)
 * - `frame.create.trunk` / `branch` / `revert` (create.ts)
 * - `frame.resize.resizeCanvas` / `resample` (resize.ts)
 * - `useCameraInit` (auto-fit)
 */
export const VIEWPORT_FIT_PADDING = 40;

/** Minimum viewport zoom scale (1% = 0.01). */
export const VIEWPORT_ZOOM_MIN = 0.01;

/** Maximum viewport zoom scale (12800% = 128). */
export const VIEWPORT_ZOOM_MAX = 128;

/**
 * Adaptive composite rendering (retina sharpness).
 *
 * The interactive composite is baked ONCE per document resolution and is
 * INDEPENDENT of camera zoom (the Photoshop model: zooming in reveals the
 * document's own pixels, never a sharper re-rasterization). This toggle only
 * decides the FIXED density of that single bake:
 *
 * - true: the composite renders at `ceil(devicePixelRatio)` texels per
 *   document pixel (an integer constant, 1 on classic displays, 2 on retina).
 *   Vector/text edges stay crisp at 100% on hi-dpi screens — the accepted
 *   trade-off is that their edges quantize at 1/D document pixels (a
 *   constant, zoom-independent "benign distortion" vs the exported file).
 * - false (default): the composite renders at exactly 1 texel per document
 *   pixel — strict WYSIWYG (100% = 1 document pixel : 1 CSS pixel): hard
 *   edges and masks align to the document pixel grid, and what you see is
 *   exactly what exports.
 *
 * Switching the toggle changes the composite target dims, which flows through
 * the engine's dimsChanged rebuild path: exactly one re-composite, no extra
 * invalidation signal needed.
 */
export const COMPOSITE_ADAPTIVE_DENSITY: boolean = false;


/**
 * Checkerboard background configuration
 */
export const BACKDROP_GRID_CONFIG = {
  /** Size of a single checkerboard grid cell (unit: pixels) */
  GRID_SIZE: 8,
  /** Whole cycle size of the checkerboard repeating pattern (must equal GRID_SIZE * 2) */
  PATTERN_SIZE: 16,
};


/** -----------------------------------------------------------------*/
/** State Restore / Persistence Settings ----------------------------*/

/**
 * Debounce delay (ms) for committing the camera fast-track to Redux after
 * the user stops any wheel-driven viewport interaction (pan, zoom, or both).
 *
 * Lower values reduce the time window in which a page refresh can lose the
 * user's latest camera position. The commit itself is cheap
 * (one Redux dispatch) and does not affect rendering performance,
 * which runs entirely on the fast-track at 60fps.
 *
 * Total persistence latency = VIEWPORT_CAMERA_COMMIT_DEBOUNCE_MS + auto-save debounce (200ms).
 */
export const VIEWPORT_CAMERA_COMMIT_DEBOUNCE_MS = 200;

/**
 * Maximum time (ms) to wait for IndexedDB state restore on page load.
 * If exceeded, the editor loads an empty workspace and shows Recovery Mode.
 * Uses a generous timeout because IndexedDB can be slow after CPU-intensive
 * operations (AI inference, large model downloads filling Cache Storage).
 */
export const RESTORE_TIMEOUT_MS = 8000;


/** -----------------------------------------------------------------*/
/** Interaction Settings --------------------------------------------*/
/** -----------------------------------------------------------------*/

/**
 * Static click threshold (canvas-space pixels).
 *
 * Below this distance, a pointer-down→up sequence is treated as a "click"
 * rather than a "drag". Affects all TransformHandler-based interactions
 * (layer move/resize, selection move, Re-Canvas resize, etc.).
 *
 * Industry reference:
 *   - Photoshop: ~0px (any movement = drag)
 *   - Figma: ~2px
 *   - Chrome drag API: 4px (Windows) / 10px (macOS)
 *
 * Note: Selection CREATION is not affected by this threshold because the
 * creation handler's `onUpdate` fires on every pointermove (producing a
 * live-updating rect). The threshold only determines whether the result is
 * COMMITTED (drag) or DISCARDED (click) at pointer-up. For create-type
 * handlers, even a 1px drag produces a committed selection because their
 * gesture rules don't discard on static — they only use `isStatic` for
 * "click to deselect" behavior on EXISTING selections.
 */
export const STATIC_CLICK_THRESHOLD: number = 2;

/** -----------------------------------------------------------------*/
/** Snap / Smart Guides Settings ------------------------------------*/
/** -----------------------------------------------------------------*/

/** Snap to canvas edges and center lines */
export const SNAP_TO_CANVAS: boolean = true;
/** Snap to layer's birth position (initial spawn center) */
export const SNAP_TO_BIRTH: boolean = true;
/** Snap to other layers */
export const SNAP_TO_LAYERS: boolean = true;
/** Layer types excluded from snapping source */
export const SNAP_EXCLUDE_LAYER_TYPES: string[] = [];
/** Ignore locked layers as snap targets */
export const SNAP_IGNORE_LOCKED_LAYERS: boolean = true;
/** Ignore layers with screen projection area below threshold */
export const SNAP_IGNORE_SMALL_LAYERS: boolean = true;
/** Small layer threshold in screen pixels² (default 400 ≈ 20×20) */
export const SNAP_SMALL_LAYER_THRESHOLD: number = 400;
/** Maximum number of layers participating in snap calculation */
export const SNAP_MAX_TARGETS: number = 10;
/** Default snap threshold in screen pixels (Photoshop-like 6px for gentle, accurate snapping) */
export const SNAP_THRESHOLD: number = 6;
/** Edge snap scope during resize: 'recanvas' | 'all' */
export const SNAP_EDGE_SCOPE: 'recanvas' | 'all' = 'recanvas';

/** Master toggle: enable/disable snapping & smart guides globally */
export const SNAP_ENABLED: boolean = true;



/** -----------------------------------------------------------------*/
/** System & Privacy Settings ---------------------------------------*/
/** -----------------------------------------------------------------*/

/**
 * Master toggle for the automatic update check (auto trigger only).
 *
 * When true, the editor sends one anonymous version ping per 12h (throttled
 * in localStorage) via the local BFF route to gpex.cloud, purely to surface
 * new releases and security fixes. The manual "Check for Updates" menu item
 * stays available regardless of this setting. Turn OFF to stop all automatic
 * checks for this browser; setting DO_NOT_TRACK=1 in the environment
 * disables it globally on the server side.
 */
export const SYSTEM_UPDATES_AUTO_CHECK: boolean = true;


/** -----------------------------------------------------------------*/
/** Workspace Shell · Drawer Groups ---------------------------------*/
/** -----------------------------------------------------------------*/

/**
 * Fixed drawer group declarations for the workspace drawer bar.
 *
 * A group folds several SIDE_BAR drawer plugins into one bar slot: a drawer
 * joins by pointing its `slot` at the group's slot (`groupSlotOf(id)`), and
 * drawers keeping `slot: 'SIDE_BAR'` stay standalone. Members render inside
 * one panel headed by the group's member tab strip.
 *
 * Shape per entry: id (stable ascii), slot (must equal groupSlotOf(id)),
 * label (pill fallback glyph), icon (optional NAME — resolved at render:
 * project icons.tsx exports by signature first, curated lucide names
 * second), side ('left' | 'right' default dock), order (fallback sort).
 * Structural typing is applied by the mechanism layer (core/helpers/drawer
 * DrawerGroupCore); this file stays plain configuration — no imports, no
 * annotations.
 *
 * INTERNAL preset — deliberately NOT listed in PRESET_MANIFEST: groups are
 * code-declared today, invisible to the Preferences panel and never
 * persisted as overrides. To expose them later, add a manifest entry for
 * this key (a structured group editor will be needed — the manifest control
 * types only cover scalars today).
 *
 * The icon value is an icon NAME (not a visual): resolution happens at
 * render time via resolveNamedIcon (project icons.tsx exports by
 * signature first, curated lucide names second), keeping this module free
 * of React and visual assets.
 */
export const DRAWER_GROUPS = [
  {
    id: 'ai',
    slot: 'DRAWER_GROUP_AI',
    label: 'AI',
    icon: 'ai_text',
    side: 'right',
    order: 2100,
  },
  {
    id: 'tune',
    slot: 'DRAWER_GROUP_TUNE',
    label: 'Tune',
    icon: 'SlidersHorizontal',
    side: 'right',
    order: 3150,
  },
] as const;
