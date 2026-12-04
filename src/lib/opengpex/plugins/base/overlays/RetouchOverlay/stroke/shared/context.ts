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

import type { Frame, InteractionEvent, Layer, LocalPolygon } from '@opengpex/editor/core/types';
import type { BrushDefinition } from '@opengpex/editor/core/types/brush';
import {
  buildTipFootprint,
  ensureBuiltinTipsReady,
  tipBitmapPeek,
  type TipAssetService,
} from '@opengpex/editor/core/brush/tip-assets';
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
  readonly activeDef: BrushDefinition | null;
  readonly confinement: LocalPolygon | null;
}

/**
 * Builds the texture-stamp brush footprint for blur / sharpen / clone when the
 * active retouch-slot brush is a dab-engine definition and its tip bitmap is
 * already decoded.
 */
export function buildRetouchFootprint(
  e: InteractionEvent,
  def: BrushDefinition | null,
  brushDiameter: number,
  sampleScale: number,
): { data: Float32Array; side: number } | undefined {
  if (!def || def.engineMode !== 'dab' || def.tip.kind !== 'bitmap') return undefined;
  void ensureBuiltinTipsReady(e.assets as unknown as TipAssetService);
  const bitmap = tipBitmapPeek(def.tip.tipAssetId);
  if (!bitmap) return undefined;
  const side = Math.ceil((brushDiameter / 2) * sampleScale) * 2;
  return { data: buildTipFootprint(bitmap, side), side };
}
