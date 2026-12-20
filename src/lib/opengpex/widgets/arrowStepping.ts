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
 * Pure arithmetic for hold-to-accelerate arrow-key stepping on numeric
 * ComboInput fields.
 *
 * The acceleration tiers key on HOLD DURATION rather than repeat count on
 * purpose: OS key auto-repeat rates are a per-user system setting and vary
 * widely (a fast repeater could fire several times the events per second of
 * a slow one), so counting repeats would make the value climb at a different
 * real-world speed for each user. Measuring elapsed hold time gives every
 * user the same acceleration curve — the repeat rate only determines how
 * many step samples land, not how fast the value moves.
 */

/** One rung of the hold-duration acceleration ladder. */
export interface HoldStepTier {
  /** Hold duration (ms) at which this tier becomes active. */
  readonly afterMs: number;
  /** Per-keydown step while this tier is active. */
  readonly step: number;
}

/**
 * Default acceleration ladder: 1 per press, ramping to 2 / 5 / 10 as the
 * hold stretches past 0.6s / 1.5s / 3s.
 */
export const DEFAULT_HOLD_STEP_TIERS: readonly HoldStepTier[] = [
  { afterMs: 0, step: 1 },
  { afterMs: 600, step: 2 },
  { afterMs: 1500, step: 5 },
  { afterMs: 3000, step: 10 },
];

/**
 * Resolve the per-keydown step for a hold of `holdMs` milliseconds: the
 * step of the last tier whose `afterMs` the hold has reached. Tiers are
 * expected ordered by ascending `afterMs`; an empty ladder falls back to 1.
 */
export function resolveHoldStep(
  holdMs: number,
  tiers: readonly HoldStepTier[] = DEFAULT_HOLD_STEP_TIERS,
): number {
  let step = 1;
  for (const tier of tiers) {
    if (holdMs >= tier.afterMs) step = tier.step;
  }
  return step;
}

/**
 * Round to the nearest integer first, then clamp into [min, max]. Rounding
 * before clamping keeps fractional input (a seed parsed from a typed draft)
 * from sneaking past a bound as a half-open value like 250.4.
 */
export function clampInt(v: number, min: number, max: number): number {
  const rounded = Math.round(v);
  return Math.min(max, Math.max(min, rounded));
}
