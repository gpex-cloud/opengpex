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

"use client";

/**
 * HslPanel — the 8-band HSL colour mixer.
 *
 * Interaction & data-flow (mirrors ChannelMixerPanel / ColorBalancePanel):
 *
 * - The panel is a strict UI + state-writer layer: it only mutates the
 *   layer's `hsl` grade arm through the plugin's commands. The render engine
 *   observes the mutation on the next frame; this file has ZERO knowledge of
 *   the render backend.
 *
 * - Layout (zero scroll — the whole panel fits the drawer):
 *     • Header row: the panel title + the Targeted Adjustment Tool button.
 *       The button toggles `interactionMode` between `'tat'` and `'pan'`
 *       (the open string union needs no core change; the canvas layer's
 *       handlers gate positively on `'pan'`, so the viewport's bare-drag
 *       gestures stay suppressed for the whole time the tool is armed — the
 *       same exclusion `'sample'` mode already enjoys). The button stays
 *       visually highlighted while the mode is armed.
 *     • Band chips row: one chip per band, filled from the band table via
 *       `bandCssColor` (never hardcoded hex). The chip row doubles as the
 *       edit-target picker AND the TAT's lock readout: while the overlay
 *       holds a locked band (shared signal) that chip highlights so the user
 *       can see which band their canvas drag is driving.
 *     • Three fixed slider rows — Hue / Saturation / Lightness — editing the
 *       SELECTED band's trio. Slider range −100..+100, step 1, default 0;
 *       the write site clamps so a numeric-field entry cannot escape the
 *       domain. Drag = gesture-coalesced (one Undo per drag); numeric-field
 *       commit = short mini-gesture (one Undo per commit) — the same
 *       bookending every other panel uses.
 *
 * - Selection semantics: the selected band is VOLATILE local state (default
 *   `'red'`), like the FunctionTabs page state — it is an edit-target, not
 *   document data, and never persists ACROSS panel opens. It FOLLOWS the
 *   TAT lock: the moment the overlay locks a band, that chip becomes the
 *   edit target and STAYS selected after the drag ends (the overlay clears
 *   its `lockedBand` on release, so a mere highlight would flash and
 *   vanish — the persistent selection is what keeps "which band am I
 *   editing" answering the user's last gesture, and it drops the sliders
 *   onto the band they just drove). The shared TAT signal carries only the
 *   two fields that must cross the panel/overlay boundary: the panel
 *   WRITES `armedParam` (whenever a slider row interaction begins) and only
 *   READS `lockedBand` (the overlay owns that field).
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
// The bullseye — the classic TAT mark — deliberately NOT an eyedropper:
// this tool does not pick a colour into a swatch (the option bar's sampler
// owns that semantic), it locks onto a colour REGION and adjusts its band,
// and the concentric-ring shape reads "target" at a glance on both the
// button and the canvas reticle.
import { Target as TatIcon } from "lucide-react";
import { useEditorState, useEditorServices, usePluginCommands, usePluginSignals } from "@opengpex/editor/core/context";
import type { HslBandTrio } from "@opengpex/editor/core/types/models";
import type { AdjustmentDrawerCommandsMap, AdjustmentDrawerSignalsMap } from "../commands.d";
import {
  DEFAULT_ARMED_PARAM,
  HSL_BAND_KEYS,
} from "../protocols";
import type { HslBandName, HslBandParam, HslTatSignalValue } from "../protocols";
import { useDragEditGesture, useFilterPreviewCallback, useHotTailGrade } from "../hooks";
import { bandCssColor, deriveHslBandSelection } from "../tat/tatMath";
import { GradientArmRow } from "@opengpex/editor/plugins/base/overlays/GradientOverlay/components/GradientArmRow";
import { AdjustmentDrawerAPI } from "../protocols";
import type { HslBandsState } from "@opengpex/editor/core/types/models";
import FancySvgSlider from "@opengpex/editor/widgets/FancySvgSlider";

// ─── Constants ─────────────────────────────────────────────────────────────────

/** Slider domain of every HSL mixer row. */
const SLIDER_MIN = -100;
const SLIDER_MAX = 100;
const SLIDER_STEP = 1;

/** The three fixed rows, in the fixed in-stage hue→sat→light order. Labels
 * are the FULL words (the Colour Mixer convention) — the drawer is wide
 * enough, and abbreviations would be a second vocabulary next to the TAT
 * drag readout, which already spells them out. */
const PARAM_ROWS: { param: HslBandParam; label: string }[] = [
  { param: "hue", label: "Hue" },
  { param: "saturation", label: "Saturation" },
  { param: "lightness", label: "Lightness" },
];

/** Row label for the footer's TAT readout (same words as the rows). */
const PARAM_SHORT_LABELS: Record<HslBandParam, string> = {
  hue: "Hue",
  saturation: "Saturation",
  lightness: "Lightness",
};

/** Clamp a mixer value to the ±100 slider domain at the write site. */
function clampSliderValue(v: number): number {
  return Math.min(SLIDER_MAX, Math.max(SLIDER_MIN, v));
}

// ─── Panel component ──────────────────────────────────────────────────────────

export function HslPanel() {
  const {
    beginHslBandsEditCmd,
    updateHslBandsCmd,
  } = usePluginCommands<AdjustmentDrawerCommandsMap>();
  const { hslTatSignal } = usePluginSignals<AdjustmentDrawerSignalsMap>();
  const { state, activeLayer } = useEditorState();
  const { actions } = useEditorServices();
  const { grade: tailGrade, tail } = useHotTailGrade('hsl');
  // Drag-lifecycle preview seam (the gesture hook only transports begin/end;
  // the engage/clear decision lives in the shared hook).
  const setFilterPreview = useFilterPreviewCallback();
  const gesture = useDragEditGesture(beginHslBandsEditCmd, setFilterPreview);

  // Edit target: volatile tab-state, never persisted. The pick rides the
  // RESOLVED entry (`tail.id` — the edit target or the editable hot tail),
  // so switching entries drops a stale pick with no effect at all, and the
  // INITIAL selection derives from the entry's data: the band actually
  // carrying values is selected on open (the chips used to hardcode red and
  // never showed the band being edited, in tail AND target mode alike).
  // Explicit chip clicks win over the derivation; red stays the cold-start
  // default for an identity entry. (`selectedBand` composes AFTER
  // `lockedBand` below — pick wins, then a live TAT lock, then data.)
  const [pick, setPick] = useState<{ entryId: string | undefined; band: HslBandName } | null>(null);
  const entryId = tail?.id;
  const pickedBand = pick && pick.entryId === entryId ? pick.band : null;
  const derivedBand = useMemo(() => deriveHslBandSelection(tailGrade.hsl), [tailGrade]);

  // The band the TAT overlay locked onto (overlay-owned field — read only):
  // highlights that chip so the user can see which band a canvas drag drives.
  const tatSignal = (hslTatSignal?.value as HslTatSignalValue | null | undefined) ?? null;
  const lockedBand = tatSignal?.lockedBand ?? null;
  const armedParam = tatSignal?.armedParam ?? DEFAULT_ARMED_PARAM;

  const selectedBand = pickedBand ?? lockedBand ?? derivedBand ?? "red";

  // The edit target FOLLOWS the TAT lock (see the selection-semantics doc
  // above): the overlay clears `lockedBand` on release, so selection — not a
  // transient highlight — is what makes the hit band stay visibly picked and
  // puts the three sliders on the band the user just drove on the canvas.
  // The lock lands in the PICK (entry-scoped), so it survives the release.
  // Folded during RENDER rather than in an effect: comparing against the last
  // lock seen lets the pick land on the very render that carries the lock,
  // with no cascading extra pass and identical entry-switch semantics.
  const [lastLock, setLastLock] = useState<{ band: HslBandName | null; entryId: string | undefined }>({
    band: null,
    entryId: undefined,
  });
  if (lockedBand !== lastLock.band || entryId !== lastLock.entryId) {
    setLastLock({ band: lockedBand, entryId });
    if (lockedBand) setPick({ entryId, band: lockedBand });
  }

  // TAT mode is the single source of truth for the button state.
  const isTat = state.interaction.interactionMode === "tat";

  const toggleTat = useCallback(() => {
    actions.setInteraction({ interactionMode: isTat ? "pan" : "tat" });
  }, [actions, isTat]);

  // Leaving the panel DISARMS the tool: the armed mode is only meaningful
  // while this panel is the visible surface. Switching grading tools, hiding
  // the drawer or deselecting the layer all unmount this component — an
  // armed mode that outlived it would silently keep suppressing the canvas's
  // bare-drag gestures for whatever surface comes next. The ref reads the
  // mode AT UNMOUNT (a cleanup closure would otherwise see its stale first
  // render).
  const isTatRef = useRef(isTat);
  useEffect(() => {
    isTatRef.current = isTat;
  }, [isTat]);
  useEffect(
    () => () => {
      if (isTatRef.current) actions.setInteraction({ interactionMode: "pan" });
    },
    [actions],
  );

  // Selected band's committed trio (absent members read as identity 0).
  const trio: HslBandTrio = tailGrade.hsl?.[selectedBand] ?? {};

  // Bands carrying at least one non-zero value ANYWHERE in the layer's
  // enabled hsl chain — the chip dot's truth (the Colour Mixer
  // convention: adjusted swatches grow a small dot at their base). The hot
  // tail alone would lie twice: an earlier committed mask's band would look
  // untouched while it actively grades, and a tail band the user zeroed
  // back would look touched while it does nothing. Identity trios (including
  // everything a reset leaves behind) never light the dot; disabled masks
  // and other categories don't count.
  const adjustedBands = useMemo(() => {
    const set = new Set<HslBandName>();
    for (const mask of activeLayer?.adjustMasks ?? []) {
      if (mask.category !== "hsl" || !mask.enabled) continue;
      const bands: HslBandsState | undefined = mask.grade.hsl;
      if (!bands) continue;
      for (const band of HSL_BAND_KEYS) {
        const t = bands[band];
        if (t && ((t.hue ?? 0) !== 0 || (t.saturation ?? 0) !== 0 || (t.lightness ?? 0) !== 0)) set.add(band);
      }
    }
    return set;
  }, [activeLayer]);

  /**
   * Record the row the user is interacting with as the TAT's armed param.
   * Written on row-interaction START (drag begin / field commit), not per
   * tick — the signal is a handoff, not a render mirror. `lockedBand` is
   * never written here: the overlay owns that field and this merge preserves
   * an in-flight lock.
   */
  const armParam = useCallback(
    (param: HslBandParam) => {
      if (!hslTatSignal) return;
      const cur = (hslTatSignal.value as HslTatSignalValue | null | undefined) ?? null;
      hslTatSignal.set({
        armedParam: param,
        lockedBand: cur?.lockedBand ?? null,
      });
    },
    [hslTatSignal],
  );

  // ─── Commit logic ───────────────────────────────────────────────────────────

  const commitParam = useCallback(
    (param: HslBandParam, value: number) => {
      if (!updateHslBandsCmd) return;
      // Per-band partial merge on the command side; the panel only clamps.
      updateHslBandsCmd.execute({
        band: selectedBand,
        patch: { [param]: clampSliderValue(value) },
      });
    },
    [updateHslBandsCmd, selectedBand],
  );

  /**
   * Wrap a single atomic mutation (numeric-field commit) in a short gesture
   * so it becomes exactly one Undo entry.
   */
  const commitAtomic = useCallback(
    (fn: () => void) => {
      gesture.begin();
      fn();
      gesture.end();
    },
    [gesture],
  );

  const commitNumeric = useCallback(
    (param: HslBandParam) => (value: number) => {
      armParam(param);
      commitAtomic(() => commitParam(param, value));
    },
    [armParam, commitAtomic, commitParam],
  );

  // ─── Chip + row renderers ──────────────────────────────────────────────────

  const selectedColor = bandCssColor(HSL_BAND_KEYS.indexOf(selectedBand));

  const renderSliderRow = (param: HslBandParam, label: string) => {
    const value = trio[param] ?? 0;
    return (
      // Stacked row, the Color Balance panel's slider geometry: the label
      // line sits above a FULL-WIDTH slider (was a cramped left label
      // column), with the same gap tokens (label→slider 2px, rows 6px) so
      // the two panels share one vertical rhythm. The slider's own input
      // box carries the numeric readout.
      <div key={param} className="flex flex-col gap-0.5">
        <span className="text-[8px] font-black tracking-widest uppercase text-[var(--text-muted)] px-0.5">
          {label}
        </span>
        <FancySvgSlider
          bipolar
          withInput
          value={value}
          min={SLIDER_MIN}
          max={SLIDER_MAX}
          step={SLIDER_STEP}
          accentColor={selectedColor}
          precision={0}
          ariaLabel={`${label} — ${selectedBand} band`}
          onDragStart={() => {
            armParam(param);
            gesture.begin();
          }}
          onChange={(v) => commitParam(param, v)}
          onDragEnd={() => gesture.end()}
          onFieldCommit={commitNumeric(param)}
        />
      </div>
    );
  };

  const chips = useMemo(
    () => HSL_BAND_KEYS.map((band, i) => {
      const selected = band === selectedBand;
      const locked = band === lockedBand;
      return (
        <button
          key={band}
          type="button"
          role="tab"
          aria-selected={selected}
          onClick={() => setPick({ entryId, band })}
          title={`${band} band`}
          className={`relative h-5 flex-1 rounded-md transition-all outline-none focus:outline-none ${
            selected
              ? "ring-2 ring-white dark:ring-zinc-200 shadow-sm"
              : "opacity-70 hover:opacity-100"
          } ${locked && !selected ? "ring-2 ring-white/60 dark:ring-white/50" : ""}`}
          style={{ background: bandCssColor(i) }}
        >
          {adjustedBands.has(band) && (
            // Colour Mixer convention: adjusted swatches grow a dot
            // OUTSIDE the swatch (above it here) in the accent colour, so it
            // never fights the swatch's own fill for readability.
            <span
              aria-hidden
              className="absolute -top-2.5 left-1/2 -translate-x-1/2 w-1.5 h-1.5 rounded-full bg-amber-400 ring-1 ring-black/20 pointer-events-none"
            />
          )}
        </button>
      );
    }),
    [selectedBand, lockedBand, adjustedBands, entryId],
  );

  // ─── Render ────────────────────────────────────────────────────────────────

  return (
    <div className="flex flex-col gap-2">
      {/* Header: "HSL" label + TAT target button (armed state highlighted). */}
      <div className="flex items-center justify-between">
        <span className="text-[9px] font-black tracking-widest uppercase text-[var(--text-muted)]">
          HSL
        </span>
        <button
          type="button"
          onClick={toggleTat}
          aria-pressed={isTat}
          title={isTat ? "Exit targeted adjustment (Esc / right-click)" : "Targeted adjustment: press a colour, drag to adjust its band"}
          className={`inline-flex items-center justify-center w-6 h-5 rounded-md border transition-colors outline-none focus:outline-none ${
            // Grayscale two-state: idle muted grey, armed a bright neutral
            // highlight — the house achromatic selection register (no accent
            // hue, so the button never competes with the band chips for
            // colour meaning).
            isTat
              ? "border-zinc-400/70 dark:border-white/60 bg-zinc-200 dark:bg-white/15 text-zinc-800 dark:text-white shadow-sm"
              : "border-zinc-200 dark:border-white/10 text-[var(--text-muted)] hover:bg-zinc-100 dark:hover:bg-white/5"
          }`}
        >
          <TatIcon size={11} />
        </button>
      </div>

      {/* Band chips row — edit target + TAT lock readout. Extra breathing
          room both sides: mt separates the chips from the header (the root
          gap alone read as one continuous block with it), mb separates them
          from the slider rows. */}
      <div
        role="tablist"
        aria-label="HSL colour band"
        className="flex gap-1 mt-1 mb-2"
      >
        {chips}
      </div>

      {/* Three fixed rows editing the selected band's trio. */}
      <div className="flex flex-col gap-1.5">
        {PARAM_ROWS.map(({ param, label }) => renderSliderRow(param, label))}
      </div>

      {/* Which band the rows are writing (the chips show it in colour; the
          caption names it, and mentions an active TAT lock when one exists). */}
      <div className="flex items-center justify-between text-[9px] tracking-tight mt-0.5">
        <span className="text-[var(--text-muted)]">
          Editing: <span style={{ color: selectedColor }} className="uppercase">{selectedBand}</span>
        </span>
        {lockedBand && (
          <span className="uppercase text-[var(--text-muted)]">
            TAT lock: {lockedBand}
          </span>
        )}
        {!lockedBand && (
          <span className="text-[var(--text-muted)] opacity-70">
            TAT row: {PARAM_SHORT_LABELS[armedParam]}
          </span>
        )}
      </div>
      <GradientArmRow armKey="hsl" resolveGradient={() => tail?.gradient} commit={{ cmdUid: AdjustmentDrawerAPI.commands.applyGradient.uid, base: { category: "hsl" } }} commitOnCreate />
    </div>
  );
}

export default HslPanel;
