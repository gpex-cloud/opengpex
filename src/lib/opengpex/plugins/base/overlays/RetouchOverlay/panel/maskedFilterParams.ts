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
 * Pure vocabulary for the masked-filter tools' (blur / sharpen / mosaic)
 * panel parameter rows: value ownership, value reads, patch builders, and
 * the single-Undo-per-drag slider guard channel.
 *
 * VALUE OWNERSHIP — a masked-filter dial edits whichever record owns the
 * value the next stroke will carry:
 *
 *   - INSTANCE ownership: when the host layer already holds the active
 *     category's most recent PAINTED application instance, the row displays
 *     THAT instance's params (live WYSIWYG tuning of what strokes produced).
 *     Live drags preview through the volatile layer draft (patching
 *     `filters` while the draft's mask-override slot is preserved by the
 *     facade); release lands exactly ONE undoable `adv.layer.filter.updateParams`
 *     dispatch followed by a draft discard — one drag gesture = one Undo
 *     step. Maskless whole-image instances (the FILTER PANEL's own bindings)
 *     never satisfy this resolution — the retouch dial and the panel dial
 *     are fully decoupled per the stacked-application ruling.
 *   - CONFIG ownership: with no painted application yet, the row displays
 *     and edits the tool config (the same values a cold stroke seeds).
 *     Release writes the config exactly once and dispatches nothing — a
 *     tool preference is not an undoable document edit, and no instance is
 *     ever created from the panel (there is no effect-driven store write
 *     anywhere in this module).
 *
 * Both paths converge on one guarantee: a deleted instance is never
 * resurrected. The preview patch builder refuses unknown instance ids (it
 * patches nothing), and the commit dispatch targets an existing instance by
 * command contract, so a stale gesture can only no-op.
 *
 * @module plugins/base/overlays/RetouchOverlay/panel/maskedFilterParams
 */

import type {
  Frame,
  FilterCategory,
  LayerFilterInstance,
  LayerFilterParams,
} from '@opengpex/editor/core/types';
import {
  BLUR_SIGMA_DEFAULT,
  BLUR_SIGMA_MAX,
  BLUR_SIGMA_MIN,
  MOSAIC_BLOCK_SIZE_DEFAULT,
  MOSAIC_BLOCK_SIZE_MAX,
  MOSAIC_BLOCK_SIZE_MIN,
  findLastPaintedApplication,
  normalizeFilterParams,
} from '@opengpex/editor/core/layer/filters';
import type { MaskedFilterRowKey } from '../paramSpecs';
import type { RetouchOverlayConfig } from '../protocols';
import { RETOUCH_MODE_DESCRIPTORS } from '../stroke/modes';
import type { RetouchMode } from '../stroke/types';

// ─── Mode & ownership resolution ──────────────────────────────────────────────

/**
 * The masked-filter categories the retouch tool consumes. Deliberately a
 * literal local union rather than the whole core `FilterCategory`: the
 * retouch panel dials only these three, so a new filter category (owned by
 * its own panel surface) must never force a change here.
 */
export type RetouchMaskedCategory = 'blur' | 'sharpen' | 'mosaic';

/**
 * Maps a retouch mode to its filter category via the descriptor table's
 * family; null for the pixel-stamp modes (clone/heal). For the filter-mask
 * family the category IS the mode name, so the narrowing cast is exact.
 */
export function maskedFilterCategoryForMode(mode: RetouchMode): RetouchMaskedCategory | null {
  return RETOUCH_MODE_DESCRIPTORS[mode].family === 'filter-mask'
    ? (mode as RetouchMaskedCategory)
    : null;
}

/** Resolved panel ownership for one masked-filter category on the host layer. */
export interface MaskedFilterPanelTarget {
  /** Host layer id (`hostId ?? id`) — every command and override keys on it. */
  readonly hostLayerId: string;
  /**
   * The owned painted application instance, or null when none exists yet
   * (config ownership). This is a pure read — the dial never fabricates
   * instances and never binds the filter panel's maskless whole-image
   * instances.
   */
  readonly instance: LayerFilterInstance | null;
}

/**
 * Resolves which record owns the active category's tuning dial for the
 * frame's active layer. Pure read-only resolution per the stacked-application
 * ruling: the dial binds the category's most recent PAINTED application
 * instance (live WYSIWYG tuning); with none, the row falls back to config
 * ownership — the values the next stroke seeds. Maskless whole-image
 * instances (the filter panel's own bindings) never resolve here, so the
 * retouch dial and the panel dial stay fully decoupled. Never mutates
 * anything.
 */
export function resolveMaskedFilterPanelTarget(
  frame: Frame,
  category: FilterCategory,
): MaskedFilterPanelTarget | null {
  const activeLayerId = frame.activeLayerId;
  const activeLayer = activeLayerId ? frame.layers.byId[activeLayerId] : null;
  if (!activeLayer) return null;

  const hostLayerId = activeLayer.hostId ?? activeLayer.id;
  const hostLayer = frame.layers.byId[hostLayerId];
  if (!hostLayer) return null;

  return { hostLayerId, instance: findLastPaintedApplication(hostLayer, category) ?? null };
}

// ─── Value reads ──────────────────────────────────────────────────────────────

/** Both value sources a masked-filter row may read from. */
export interface MaskedFilterValueSources {
  /** The owned instance's params, or null under config ownership. */
  readonly instance: Pick<LayerFilterInstance, 'params'> | null;
  /** The resolved retouch tool config (may carry no value for a key). */
  readonly config: RetouchOverlayConfig | undefined;
}

function clampRound(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/**
 * Reads the displayed value for one masked-filter row, honoring ownership.
 *
 * Instance params are already normalized by the chain vocabulary, so they are
 * read directly (sharpen strength is shown on the percent display scale,
 * `round(strength * 100)` — the exact inverse of the commit conversion).
 * Config values clamp into the row's domain; an absent config key falls back
 * to the same default the cold-stroke seeding path uses. The checks are
 * null-checks, never truthiness, so a stored value explicitly equal to a
 * default (including 0) still reads as set.
 */
export function readMaskedFilterRowValue(
  category: FilterCategory,
  rowKey: MaskedFilterRowKey,
  sources: MaskedFilterValueSources,
): number {
  if (rowKey === 'maskHardness') {
    const raw = sources.config?.retouchHardness;
    return raw == null ? 75 : clampRound(raw, 0, 100);
  }

  if (sources.instance) {
    // Category-literal normalization keeps the narrowed param shape (the
    // panel never pairs a row with a foreign category).
    if (category === 'blur') {
      return normalizeFilterParams('blur', sources.instance.params).sigma;
    }
    if (category === 'sharpen') {
      return Math.round(normalizeFilterParams('sharpen', sources.instance.params).strength * 100);
    }
    return normalizeFilterParams('mosaic', sources.instance.params).blockSize;
  }

  const config = sources.config;
  if (rowKey === 'maskRadius') {
    const raw = config?.retouchBlurRadius;
    return raw == null ? BLUR_SIGMA_DEFAULT : clampRound(raw, BLUR_SIGMA_MIN, BLUR_SIGMA_MAX);
  }
  if (rowKey === 'maskStrength') {
    const raw = config?.retouchBlurStrength;
    return raw == null ? 60 : clampRound(raw, 0, 100);
  }
  const raw = config?.retouchBlockSize;
  return raw == null
    ? MOSAIC_BLOCK_SIZE_DEFAULT
    : clampRound(raw, MOSAIC_BLOCK_SIZE_MIN, MOSAIC_BLOCK_SIZE_MAX);
}

// ─── Patch builders ───────────────────────────────────────────────────────────

/**
 * Builds the `LayerFilterParams` patch a committed slider value lands as, or
 * null when the row is not a filter param (Hardness is a stamp property and
 * stays config-owned) or the row does not belong to the category.
 */
export function maskedFilterParamsPatch(
  category: FilterCategory,
  rowKey: MaskedFilterRowKey,
  value: number,
): Partial<LayerFilterParams> | null {
  if (category === 'blur' && rowKey === 'maskRadius') {
    return { sigma: clampRound(value, BLUR_SIGMA_MIN, BLUR_SIGMA_MAX) };
  }
  if (category === 'sharpen' && rowKey === 'maskStrength') {
    return { strength: clampRound(value, 0, 100) / 100 };
  }
  if (category === 'mosaic' && rowKey === 'maskBlockSize') {
    return { blockSize: clampRound(value, MOSAIC_BLOCK_SIZE_MIN, MOSAIC_BLOCK_SIZE_MAX) };
  }
  return null;
}

/**
 * Builds the tool-config patch for one committed slider value — the same keys
 * the cold-stroke seeding path reads, so a config-side edit is exactly a tool
 * preference the next stroke materializes.
 */
export function maskedFilterConfigPatch(
  category: FilterCategory,
  rowKey: MaskedFilterRowKey,
  value: number,
): Partial<RetouchOverlayConfig> {
  if (rowKey === 'maskHardness') {
    return { retouchHardness: clampRound(value, 0, 100) };
  }
  if (category === 'blur' && rowKey === 'maskRadius') {
    return {
      retouchBlurRadius: clampRound(value, BLUR_SIGMA_MIN, BLUR_SIGMA_MAX),
      retouchRadiusUnit: 'sigma',
    };
  }
  if (category === 'sharpen' && rowKey === 'maskStrength') {
    return { retouchBlurStrength: clampRound(value, 0, 100) };
  }
  return { retouchBlockSize: clampRound(value, MOSAIC_BLOCK_SIZE_MIN, MOSAIC_BLOCK_SIZE_MAX) };
}

// ─── Single-Undo-per-drag slider channel ──────────────────────────────────────

/** Host bindings the guarded slider channel drives. */
export interface MaskedFilterSliderChannelEnv {
  /** Owned instance id, or null under config ownership. */
  readonly instanceId: string | null;
  readonly category: FilterCategory;
  readonly rowKey: MaskedFilterRowKey;
  /** Live preview: patch the instance's params on the volatile layer draft. */
  readonly previewParams: (params: Partial<LayerFilterParams>) => void;
  /**
   * The gesture's ONE undoable dispatch, already wrapped in flushSync by the
   * caller (the channel stays React-free).
   */
  readonly commitUpdateParams: (
    instanceId: string,
    params: Partial<LayerFilterParams>,
  ) => void;
  /** Drops the stale preview draft after the landing dispatch. */
  readonly discardDraft: () => void;
  /** The config write path (tool preference; not undoable). */
  readonly writeConfig: (patch: Partial<RetouchOverlayConfig>) => void;
  /** Live mirror update so the controlled slider keeps its thumb position. */
  readonly onLiveValue?: (value: number) => void;
  /** Fired exactly once per gesture, right after the single commit landed. */
  readonly onCommit?: (value: number) => void;
}

/** The guarded event surface a `ParamSliderRow` binds to. */
export interface MaskedFilterSliderChannel {
  /** The row's `onChange(value, isLive)` — release emissions are intercepted. */
  onChange(value: number, isLive?: boolean): void;
  /** The row's `onDragEnd` — performs the gesture's single commit. */
  onDragEnd(): void;
  /** True while a drag gesture is parked on the channel. */
  isDragging(): boolean;
}

/**
 * Creates the single-Undo-per-drag slider channel for one masked-filter row.
 *
 * `ParamSliderRow` emits `onChange(value, true)` per drag move and a TRAILING
 * `onChange(value, false)` on release (before `onDragEnd` fires); a typed
 * numeric-field commit emits `onChange(value, false)` with no drag at all.
 * The channel distinguishes the three shapes:
 *
 *   - live move: park the value, mirror it for display, and (instance case)
 *     stream a params preview through the volatile draft;
 *   - trailing release during a drag: INTERCEPTED — nothing lands here, the
 *     commit happens exactly once in `onDragEnd`;
 *   - release with no drag open: a discrete typed commit — exactly one
 *     commit, no drag bookkeeping.
 *
 * A pointer-down-and-up without any move commits nothing at all (no spurious
 * undo step over an unchanged value). Commit shape follows ownership: the
 * instance case dispatches ONE `updateParams` + discards the preview draft;
 * the config case writes the config exactly once and dispatches nothing.
 */
export function createMaskedFilterSliderChannel(
  env: MaskedFilterSliderChannelEnv,
): MaskedFilterSliderChannel {
  let dragging = false;
  let sawLive = false;
  let pending: number | null = null;

  const commitOnce = (value: number) => {
    const paramsPatch = maskedFilterParamsPatch(env.category, env.rowKey, value);
    if (env.instanceId && paramsPatch) {
      env.commitUpdateParams(env.instanceId, paramsPatch);
      // The preview draft is now stale — Redux holds the fresher truth, so
      // the draft is dropped (never landed) instead of committed.
      env.discardDraft();
    } else {
      env.writeConfig(maskedFilterConfigPatch(env.category, env.rowKey, value));
    }
    env.onCommit?.(value);
  };

  return {
    onChange(value, isLive) {
      if (isLive) {
        dragging = true;
        sawLive = true;
        pending = value;
        env.onLiveValue?.(value);
        const paramsPatch = maskedFilterParamsPatch(env.category, env.rowKey, value);
        if (env.instanceId && paramsPatch) env.previewParams(paramsPatch);
        return;
      }
      if (dragging) {
        // Trailing release emission of an active drag: intercepted. The
        // freshest value is already parked; exactly one commit follows from
        // onDragEnd.
        pending = value;
        return;
      }
      // Typed numeric-field commit: a discrete action, not a drag.
      commitOnce(value);
    },
    onDragEnd() {
      if (!dragging) return;
      dragging = false;
      if (!sawLive) {
        // Click without movement: no gesture happened, so nothing to commit.
        pending = null;
        return;
      }
      sawLive = false;
      const value = pending;
      pending = null;
      if (value != null) commitOnce(value);
    },
    isDragging: () => dragging,
  };
}
