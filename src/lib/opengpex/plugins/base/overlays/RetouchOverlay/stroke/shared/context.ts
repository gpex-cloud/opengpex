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

import type {
  Frame,
  InteractionEvent,
  Layer,
  LocalPolygon,
  SpongeMode,
  DodgeBurnRange,
} from '@opengpex/editor/core/types';
import type { BrushDefinition } from '@opengpex/editor/core/types/brush';
import type { RetouchTipDials } from '@opengpex/editor/core/brush/strokeSampling';
import type { RetouchMode } from '../types';

/** Shared read-only gesture context passed by factory.ts to each retouch tool module. */
export interface RetouchToolContext {
  readonly e: InteractionEvent;
  readonly frame: Frame;
  readonly mode: RetouchMode;
  readonly brushDiameter: number;
  readonly blockSize: number;
  readonly sigma: number;
  readonly strength: number;
  readonly exposure: number;
  readonly range: DodgeBurnRange;
  readonly protectTones: boolean;
  readonly spongeFlow: number;
  readonly spongeMode: SpongeMode;
  readonly spongeVibrance: boolean;
  readonly redEyeDarken: number;
  readonly redEyeSensitivity: number;
  readonly hardness: number;
  /**
   * Effective filter-mask op AT GESTURE START for the blur / sharpen /
   * mosaic modes: 'add' paints coverage (local max), 'remove' erases it
   * (destination-out). It decides the remove-path target resolution and
   * seeds the session's initial op; the session itself re-reads the Alt
   * spring channel per move, so this is not a sticky stroke mode. Ignored
   * by the clone/heal stamp sessions.
   */
  readonly maskAction?: 'add' | 'remove';
  readonly captureLayers: Layer[];
  readonly confinement: LocalPolygon | null;
  /**
   * The RETOUCH tool slot's own brush plan (definition + retouch-tuned dials
   * + a fresh stroke seed), resolved by the factory for the COVERAGE
   * consumers — clone, heal, blur and sharpen all render their stroke
   * through the brush engine (clone composites it on the GPU; heal and the
   * blur/sharpen mask painting read it back ROI-bounded as a CPU weight
   * field). Mosaic ignores it (its square stamp route is frozen).
   */
  readonly retouchBrush?: {
    readonly def: BrushDefinition;
    readonly dials: RetouchTipDials;
    readonly seed: number;
  };
}
