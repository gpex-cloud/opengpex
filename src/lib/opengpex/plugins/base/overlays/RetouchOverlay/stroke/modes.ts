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
 * Retouch mode descriptor table — the semantic single source of truth.
 *
 * PURE DATA: no session, engine, or React imports (only the mode union and
 * the core source-tool type), so every consumer across the interaction
 * layer, the stroke kernels, the cursor UI, and the panel reads ONE table
 * instead of hand-rolled per-mode predicates that drift apart. It speaks
 * semantics only — panel DOM vocabulary (badge DOM ids, glyphs) stays in
 * the UI layer, which maps affordances onto its own elements.
 */

import type { LayerSourceTool } from '@opengpex/editor/core/types';
import type { RetouchMode } from './types';

/** Which stroke pipeline the mode drives. */
export type RetouchModeFamily = 'pixel-stamp' | 'filter-mask';

/**
 * What holding Alt alone means for the mode (Cmd always takes precedence
 * ahead of any Alt semantics — the interaction layer's meta guard runs
 * first). `null` = the mode has no Alt semantics and yields the Alt press.
 */
export type RetouchAltAffordance = 'pick-source' | 'momentary-restore' | null;

/** Per-mode semantics shared by every retouch consumer. */
export interface RetouchModeDescriptor {
  /** The stroke pipeline the mode drives. */
  readonly family: RetouchModeFamily;
  /** Alt-only semantics; Cmd always wins first. */
  readonly altAffordance: RetouchAltAffordance;
  /** Composites from OTHER layers (capture scope) → panel Sample switch. */
  readonly samplesOtherLayers: boolean;
  /** Ships a one-click full-frame automation → panel automation button. */
  readonly hasFullFrameAutomation: boolean;
  /** Needs the explicit pick-source affordance rows/marker. */
  readonly usesPickSource: boolean;
  /** Exposes the brush-edge hardness dial. */
  readonly usesHardness: boolean;
  /**
   * Consumes the RETOUCH tool slot's brush tip: the stroke shape comes from
   * the brush engine's coverage, so the panel shows the tip picker (and the
   * retouch tip-dial section when the slot resolves to a dab definition).
   * Clone, heal, blur and sharpen consume coverage; mosaic keeps its frozen
   * square stamp and never shows tip machinery.
   */
  readonly usesBrushTip: boolean;
  /** The paint-layer stamp the mode bakes into its layer's metadata. */
  readonly sourceTool: LayerSourceTool;
  /** Layer-family base name the mode owns for smart layer naming. */
  readonly layerName: string;
}

/**
 * The descriptor for every retouch mode, keyed exactly like
 * `RETOUCH_SESSION_MODES` (types.ts stays the mode-union owner; this table
 * never imports it back beyond the type).
 */
export const RETOUCH_MODE_DESCRIPTORS: Record<RetouchMode, RetouchModeDescriptor> = {
  heal: {
    family: 'pixel-stamp',
    altAffordance: null,
    samplesOtherLayers: true,
    hasFullFrameAutomation: true,
    usesPickSource: false,
    usesHardness: false,
    usesBrushTip: true,
    sourceTool: 'heal',
    layerName: 'Heal',
  },
  clone: {
    family: 'pixel-stamp',
    altAffordance: 'pick-source',
    samplesOtherLayers: true,
    hasFullFrameAutomation: false,
    usesPickSource: true,
    usesHardness: true,
    usesBrushTip: true,
    sourceTool: 'clone',
    layerName: 'Clone',
  },
  mosaic: {
    family: 'filter-mask',
    altAffordance: 'momentary-restore',
    samplesOtherLayers: false,
    hasFullFrameAutomation: false,
    usesPickSource: false,
    usesHardness: true,
    usesBrushTip: false,
    sourceTool: 'mosaic',
    layerName: 'Mosaic',
  },
  blur: {
    family: 'filter-mask',
    altAffordance: 'momentary-restore',
    samplesOtherLayers: false,
    hasFullFrameAutomation: false,
    usesPickSource: false,
    usesHardness: true,
    usesBrushTip: true,
    sourceTool: 'blur',
    layerName: 'Blur',
  },
  sharpen: {
    family: 'filter-mask',
    altAffordance: 'momentary-restore',
    samplesOtherLayers: false,
    hasFullFrameAutomation: false,
    usesPickSource: false,
    usesHardness: true,
    usesBrushTip: true,
    sourceTool: 'sharpen',
    layerName: 'Sharpen',
  },
  dodge: {
    family: 'filter-mask',
    altAffordance: 'momentary-restore',
    samplesOtherLayers: false,
    hasFullFrameAutomation: false,
    usesPickSource: false,
    usesHardness: true,
    usesBrushTip: true,
    sourceTool: 'dodge',
    layerName: 'Dodge',
  },
  burn: {
    family: 'filter-mask',
    altAffordance: 'momentary-restore',
    samplesOtherLayers: false,
    hasFullFrameAutomation: false,
    usesPickSource: false,
    usesHardness: true,
    usesBrushTip: true,
    sourceTool: 'burn',
    layerName: 'Burn',
  },
  sponge: {
    family: 'filter-mask',
    altAffordance: 'momentary-restore',
    samplesOtherLayers: false,
    hasFullFrameAutomation: false,
    usesPickSource: false,
    usesHardness: true,
    usesBrushTip: true,
    sourceTool: 'sponge',
    layerName: 'Sponge',
  },
  redEye: {
    family: 'filter-mask',
    altAffordance: 'momentary-restore',
    samplesOtherLayers: false,
    hasFullFrameAutomation: false,
    usesPickSource: false,
    usesHardness: true,
    usesBrushTip: true,
    sourceTool: 'redEye',
    layerName: 'Red Eye',
  },
};
