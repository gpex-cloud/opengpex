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
 * smartGuides.ts — the snap-guide transient protocol.
 *
 * THE single home of the transient key that carries live smart-guide
 * alignment data during move/resize gestures: the stage snap pipeline
 * (InteractionMath.snapAndSync and the TransformHandler resize paths)
 * writes the payload at pointermove rate, and the SmartGuides overlay
 * consumes it from its throttled fast sync to draw the H/V guide lines.
 *
 * This is deliberately NOT a core state station: the render engine never
 * consumes the payload (guides are pure overlay UI), so the contract lives
 * beside its writers here in stage/interaction — plugins may import it
 * downward, the same direction every overlay already uses for the
 * interaction framework.
 */

import type { SmartGuideData } from '@opengpex/editor/core/types/geometry';

/** Fast-track transient key carrying the live smart-guide alignment data.
 * THE single copy of the key — snap sites and the SmartGuides overlay all
 * import it from here; no raw literal anywhere else. */
export const SMART_GUIDES_TRANSIENT_KEY = 'smartguides';

/**
 * Reads the live smart-guide payload carried by SMART_GUIDES_TRANSIENT_KEY,
 * or undefined when no guide is live (or the payload is malformed — a
 * throttled fast-track write must never crash a 60Hz consumer). Every field
 * of SmartGuideData is optional, so the guard only rejects non-object slots
 * and wrongly-typed present fields. Returns the ORIGINAL stored reference —
 * never a clone — so consumers comparing identity across ticks keep working.
 */
export function smartGuidesOf(
  transient: Record<string, unknown> | undefined,
): SmartGuideData | undefined {
  const t = transient?.[SMART_GUIDES_TRANSIENT_KEY] as Partial<SmartGuideData> | undefined;
  if (!t || typeof t !== 'object') return undefined;
  if (t.x !== undefined && typeof t.x !== 'number') return undefined;
  if (t.y !== undefined && typeof t.y !== 'number') return undefined;
  return t as SmartGuideData;
}
