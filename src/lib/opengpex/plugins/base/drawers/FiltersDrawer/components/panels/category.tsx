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
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 *
 * SPDX-License-Identifier: GPL-3.0-only
 */

"use client";

/**
 * FilterCategoryBlock + the dial accent tint — the FiltersDrawer panel's
 * row chrome, extracted from the former monolithic panels/filters.tsx.
 * Presentational only: one category block (header label + its dial rows)
 * bound to that category's maskless binding, with liveness following the
 * birth-dial ruling (unborn = only the BIRTH dial live; side dials grayed
 * showing their birth values).
 *
 * @module plugins/base/drawers/FiltersDrawer/components/panels/category
 */

import React, { useMemo } from "react";
import type {
  CanvasFilterCategory,
  LayerFilterInstance,
} from "@opengpex/editor/core/types";
import { FILTER_CATEGORY_LABELS, normalizeFilterParams } from "@opengpex/editor/core/layer/filters";
import {
  ParamSliderRow,
  ParamSwitchRow,
  type ResolvedNumericParamSpec,
  type ResolvedSwitchParamSpec,
} from "@opengpex/editor/core/helpers/param-engine";
import {
  FILTER_PANEL_PARAM_SPECS,
  UNBORN_DIAL_VALUES,
  isBirthDialKey,
  resolveFilterPanelSpecs,
  type FilterRowKey,
  readFilterRowValue,
} from "./models";

// ─── Row chrome ───────────────────────────────────────────────────────────────

/**
 * Neutral quantity color for every dial (grade panels' rule: a dragged
 * quantity is not "better" or "worse", so no judgment tint — zinc-400 reads
 * consistently on both the dark and the light track).
 */

/**
 * The dial accent tint, direction-semantic (ruling 2026-12-26 — the filters
 * dials read DIRECTION, not judgment): green when the value sits right of
 * its identity (the default), amber when left of it, gray within the ±0.1
 * identity band. From-zero params (blur σ, block size, … — sliderMin ≥ 0 and
 * identity at the left end) can only nudge rightward, so they read green
 * while lifted and gray at rest; a bipolar param (if one ever joins) gets
 * both directions for free from the same comparison.
 */
function accentForFilterValue(
  spec: ResolvedNumericParamSpec<FilterRowKey>,
  value: number,
): string {
  // The ORIGIN is the dial's own resting value — the panel's birth/display
  // value (`UNBORN_DIAL_VALUES`, e.g. blur σ rests at 0), falling back to the
  // spec default for dials with a nonzero neutral point (vignette midpoint
  // rests at 50). NOT the core `*_DEFAULT` constants: a panel dial's neutral
  // point is where it sits before the user drags, and blur's is 0 — so
  // dragging σ out reads green the whole way, never amber.
  const identity = UNBORN_DIAL_VALUES[spec.key] ?? spec.defaultValue ?? 0;
  if (Math.abs(value - identity) < 0.1) return "#666666";
  return value > identity ? "#10b981" : "#f59e0b"; // emerald-500 : amber-500
}

/**
 * One category block: header row (label only) with its dials below. The
 * label dims while the binding instance is disabled — a status display only.
 * Lifecycle operations (enable toggle / delete) belong to the LayersDrawer
 * filter rows, the chain's derived management surface; this panel dials
 * values and nothing else. Dial liveness follows the birth-dial ruling: with
 * no maskless binding yet, only the category's BIRTH dial is live (dragging
 * it births the instance); the side dials render disabled — grayed, still
 * showing the value a birth will carry them to (`UNBORN_DIAL_VALUES` /
 * core defaults) so unlocking happens with zero display jump. Once born,
 * every dial of the block goes live again.
 */
export function FilterCategoryBlock({
  category,
  binding,
  fastValue,
  gradientArm,
  onDragStart,
  onChange,
  onDragEnd,
  onFieldCommit,
  onSwitchChange,
}: {
  category: CanvasFilterCategory;
  binding: LayerFilterInstance | undefined;
  fastValue: { key: FilterRowKey; value: number } | null;
  /** The gradient arm row (inline cluster), rendered on the name row's right. */
  gradientArm?: React.ReactNode;
  onDragStart: () => void;
  onChange: (key: FilterRowKey, value: number, isLive: boolean) => void;
  onDragEnd: () => void;
  onFieldCommit: (key: FilterRowKey, value: number) => void;
  /** Boolean spec rows (noise monochrome / gaussian distribution). */
  onSwitchChange: (key: FilterRowKey, checked: boolean) => void;
}) {
  const specs = useMemo(() => resolveFilterPanelSpecs(category), [category]);
  const enabled = binding?.enabled !== false;
  // Boolean rows read through the same normalize the dials use — a bound
  // instance shows its stored flag; an unborn category shows the spec
  // default, disabled.
  const noiseFlags = binding
    ? (normalizeFilterParams(category, binding.params) as unknown as Record<string, unknown>)
    : null;
  const readChecked = (key: FilterRowKey, specDefault: boolean): boolean => {
    if (noiseFlags === null) return specDefault;
    if (category === 'noise' && key === 'distribution') {
      return noiseFlags.distribution === 'gaussian';
    }
    return noiseFlags[key] === true;
  };

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-1">
        <span
          className={`text-[10px] leading-none font-black uppercase tracking-[0.08em] ${enabled ? "text-[var(--text-main)]" : "text-[var(--text-muted)]"}`}
        >
          {FILTER_CATEGORY_LABELS[category]}
        </span>
        <span className="flex-1 min-w-0" />
        {gradientArm}
      </div>
      <div className="flex flex-col gap-2">
        {FILTER_PANEL_PARAM_SPECS[category].map((spec) =>
          spec.kind === 'switch' ? (
            <ParamSwitchRow
              key={spec.key}
              spec={spec as ResolvedSwitchParamSpec}
              checked={readChecked(
                spec.key,
                typeof spec.defaultValue === 'boolean' ? spec.defaultValue : false,
              )}
              disabled={!binding}
              onChange={(checked) => onSwitchChange(spec.key, checked)}
              layout="inline"
              rowClassName="flex items-center gap-1.5"
              labelClassName="text-[9px] leading-none font-medium text-[var(--text-muted)] tracking-tight"
            />
          ) : (
          <ParamSliderRow
            key={spec.key}
            spec={specs[spec.key]}
            value={
              fastValue?.key === spec.key
                ? fastValue.value
                : readFilterRowValue(
                    category,
                    spec.key,
                    binding,
                    specs[spec.key].defaultValue ?? 0,
                    UNBORN_DIAL_VALUES[spec.key],
                  )
            }
            accentColor={accentForFilterValue(
              specs[spec.key],
              fastValue?.key === spec.key
                ? fastValue.value
                : readFilterRowValue(
                    category,
                    spec.key,
                    binding,
                    specs[spec.key].defaultValue ?? 0,
                    UNBORN_DIAL_VALUES[spec.key],
                  ),
            )}
            // Birth-dial gate: an unborn category locks its side dials (the
            // numeric field rides the same `disabled` pathway inside
            // ParamSliderRow); the birth dial stays live as the only entrance.
            disabled={!binding && !isBirthDialKey(category, spec.key)}
            liveBuffer={false}
            layout="inline"
            rowClassName="flex items-center gap-1.5"
            labelClassName="w-16 shrink-0 text-[9px] leading-none font-medium text-[var(--text-muted)] tracking-tight"
            onDragStart={onDragStart}
            onChange={(value, isLive) => onChange(spec.key, value, isLive === true)}
            onDragEnd={onDragEnd}
            onFieldCommit={(value) => onFieldCommit(spec.key, value)}
          />
          )
        )}
      </div>
    </div>
  );
}
