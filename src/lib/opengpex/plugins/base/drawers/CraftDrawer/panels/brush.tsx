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

import React from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import ColorSwatchRow from "@opengpex/editor/widgets/ColorSwatchRow";
import { BRUSH_PARAM_SPECS } from "@opengpex/editor/core/brush/paramSpecs";
import { SpecSliderRow, SpecSwitchRow } from "../components/SpecRows";
import { useBrushPanel } from "../hooks";
import { BrushPicker } from "../components/BrushPicker";

// Layout variants of the spec rows — VERBATIM from the legacy hand-written
// JSX so the spec-driven rewrite is pixel-identical. The defaults inside
// SpecRows cover the common rows; these three variants cover the tip-shape
// and taper rows (shrink-0 cells, disabled-cursor track without the
// inner-shadow look).
const LABEL_SHRINK =
  "text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight w-18 shrink-0";
const SLIDER_TIP =
  "flex-1 min-w-0 h-1.5 bg-[var(--bg-stage)] rounded-full appearance-none disabled:cursor-not-allowed cursor-ew-resize hover:bg-[var(--border-subtle)] transition-all border-t border-[var(--border-subtle)] border-b border-[var(--border-subtle)]";
const READOUT_SHRINK =
  "w-8 justify-end text-right text-indigo-600 dark:text-indigo-400 font-black text-[10px] tabular-nums shrink-0";

// ─── BrushPanel ────────────────────────────────────────────────────────────────

/**
 * BrushPanel: Brush/Eraser attributes panel
 *
 * Rendered inside CraftDrawer, displayed when activeCraft='brush' or 'eraser'.
 * Parameter rows are SPEC-DRIVEN: each slider/toggle row pulls its display
 * metadata (label / ranges / step / unit / power curve / aria) from the core
 * `BRUSH_PARAM_SPECS` posture table and renders through SpecSliderRow /
 * SpecSwitchRow — the layer-effects pattern. The four structural groups
 * (Basic mix / Tip Shape mix + bitmap hint / Stroke & Taper collapse /
 * Dynamics collapse), the color row, the brush picker and the greying and
 * cross-row binding policies stay hand-written here — the spec table is pure
 * display metadata, all WRITES still go through the useBrushPanel channel.
 */
export const BrushPanel = React.memo(function BrushPanel() {
  const {
    brushSize,
    brushOpacity,
    brushHardness,
    brushColor,
    isEraser,
    eraserAntiAliased,
    brushAntiAliased,
    updateBrushParam,
    updateBrushColor,
    updateEraserAntiAliased,
    updateBrushAntiAliased,
    brushStabilizer,
    brushPressureOpacity,
    brushTaperStart,
    brushTaperEnd,
    brushVelocity,
    activeCraft,
    brushTipRoundness,
    brushTipAngleDeg,
    brushTipFollow,
    activeBrushIsBitmapTip,
    updateBrushFlag,
    brushSizeJitter,
    brushAngleJitter,
    brushScatter,
  } = useBrushPanel();

  // The posture table — numeric/switch specs keyed by config field so each
  // structural group can address its row by key.
  const specs = BRUSH_PARAM_SPECS[isEraser ? "eraser" : "brush"];
  const numSpec = Object.fromEntries(specs.numeric.map((s) => [s.key, s]));
  const swSpec = Object.fromEntries(specs.switches.map((s) => [s.key, s]));

  // A bitmap (texture-stamp) tip carries its own registered grain — the
  // geometric shape sliders have no vector surface to distort, so they grey
  // out IN PLACE (stable layout, same policy as the roundness collapse).
  // Tangent-follow is the inverted capability: it belongs ONLY to texture
  // stamps (discrete stamps turn cleanly), while vector flat tips are pinned
  // to the fixed-angle calligraphy semantics (the extruded outline gears at
  // sharp turns) — interactive exactly when the active tip is a bitmap. The
  // eraser's stamp path never consumes the angle policy at all, so the
  // eraser posture hides the row instead of showing a dead control.
  const tipShapeDisabled = activeBrushIsBitmapTip;
  const followEnabled = activeBrushIsBitmapTip && !isEraser;
  const tipGroupTone =
    tipShapeDisabled || brushTipRoundness >= 100 ? " opacity-40" : "";
  const followRowTone = followEnabled ? "" : " opacity-40";

  // Collapse states for the two pro-oriented groups — pure view state
  // (session-scoped, no persistence): every group starts expanded so nothing
  // hides from a first-time user.
  const [openStrokeTaper, setOpenStrokeTaper] = React.useState(true);
  const [openDynamics, setOpenDynamics] = React.useState(true);
  // Texture Jitter starts COLLAPSED (user ruling): it is a texture-stamp
  // refinement — most brushes (and all vector ones) don't expose it at all,
  // so the default-open convention above does not apply.
  const [openTextureJitter, setOpenTextureJitter] = React.useState(false);

  // AA ⇔ hardness two-way binding, IDENTICAL for brush and eraser: a soft tip
  // (hardness < 100) always needs AA, so dragging hardness below 100 forces the
  // switch ON, and switching AA OFF snaps hardness up to 100 — the pair is only
  // self-consistent at hardness=100. Eraser OFF routes `hard: true` into the
  // BitmapMask — the GPU thresholds the sampled mask alpha at 0.5 ("pencil
  // eraser", idempotent under repeated clicks). AA ON leaves hardness alone so
  // soft feathered erasing (hardness < 100) stays reachable.
  const handleHardnessChange = (value: number) => {
    updateBrushParam("brushHardness", value);
    if (isEraser && value < 100 && !eraserAntiAliased)
      updateEraserAntiAliased(true);
    if (!isEraser && value < 100 && !brushAntiAliased)
      updateBrushAntiAliased(true);
  };

  const handleEraserAAChange = (aa: boolean) => {
    updateEraserAntiAliased(aa);
    if (!aa && brushHardness < 100) updateBrushParam("brushHardness", 100);
  };

  const handleBrushAAChange = (aa: boolean) => {
    updateBrushAntiAliased(aa);
    if (!aa && brushHardness < 100) updateBrushParam("brushHardness", 100);
  };

  return (
    <div className="flex flex-col gap-2">
      {/* Shared brush library card — the single entry to the brush library
          (pick / search / custom management). Both brush and eraser postures
          consume it with independent per-tool memory. */}
      <BrushPicker activeCraft={activeCraft} />

      {/* Group 1 · Basic — always visible, no collapse (brush & eraser) */}
      <div className="flex flex-col gap-2 p-1">
        {/* Color — mini swatch (marker-panel style): swatch + hex, full picker on demand */}
        {!isEraser && (
          <ColorSwatchRow
            label="Color"
            labelClassName="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight w-18 shrink-0"
            color={brushColor}
            onChange={updateBrushColor}
          />
        )}

        {/* Size (power-3 curve slider: small sizes get more resolution) */}
        <SpecSliderRow
          spec={numSpec.brushSize}
          value={brushSize}
          onChange={(v) => updateBrushParam("brushSize", v)}
        />

        {/* Opacity */}
        <SpecSliderRow
          spec={numSpec.brushOpacity}
          value={brushOpacity}
          onChange={(v) => updateBrushParam("brushOpacity", v)}
        />

        {/* Hardness — routed through the AA binding above */}
        <SpecSliderRow
          spec={numSpec.brushHardness}
          value={brushHardness}
          onChange={handleHardnessChange}
        />

        {/* Edge AA (always visible in brush & eraser modes) — OFF = binary
            "pixel pencil" / "pencil eraser" edge, hardness frozen at 100 by the binding above */}
        <SpecSwitchRow
          spec={swSpec[isEraser ? "eraserAntiAliased" : "brushAntiAliased"]}
          checked={isEraser ? eraserAntiAliased : brushAntiAliased}
          onChange={isEraser ? handleEraserAAChange : handleBrushAAChange}
        />
      </div>

      {/* Group 2 · Tip Shape — the dialed tip geometry (roundness %, fixed
          angle, tangent-follow). Both postures share the sliders; at 100%
          roundness the angle control is greyed IN PLACE (stable layout, and
          the capability stays discoverable). Follow is the texture-stamp-only
          capability: interactive for bitmap tips, greyed for analytic ones. */}
      <div className="mx-1 border-t border-[var(--border-subtle)] dark:border-white/10" />
      <div className="flex flex-col gap-2 p-1">
        <div className="flex items-center justify-between px-1">
          <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight">
            Tip Shape
          </span>
        </div>
        <SpecSliderRow
          spec={numSpec.brushTipRoundness}
          value={brushTipRoundness}
          disabled={tipShapeDisabled}
          onChange={(v) => updateBrushParam("brushTipRoundness", v)}
          labelClassName={LABEL_SHRINK}
          sliderClassName={SLIDER_TIP}
          valueBoxClassName={READOUT_SHRINK}
        />
        <SpecSliderRow
          spec={numSpec.brushTipAngleDeg}
          value={brushTipAngleDeg}
          disabled={tipShapeDisabled || brushTipRoundness >= 100}
          onChange={(v) => updateBrushParam("brushTipAngleDeg", v)}
          rowClassName={`flex items-center gap-2 px-1${tipGroupTone}`}
          labelClassName={LABEL_SHRINK}
          sliderClassName={SLIDER_TIP}
          valueBoxClassName={READOUT_SHRINK}
        />
        {!isEraser && swSpec.brushTipFollow && (
          <SpecSwitchRow
            spec={swSpec.brushTipFollow}
            checked={brushTipFollow}
            disabled={!followEnabled}
            onChange={(v: boolean) => updateBrushFlag("brushTipFollow", v)}
            rowClassName={`flex items-center justify-between px-1${followRowTone}`}
          />
        )}
      </div>

      {/* Group 3 · Stroke & Taper (brush only, collapsible) — the calligraphic
          gesture controls: rope-model smoothing + per-end taper. The link
          toggle mirrors a taper slider edit onto the other end; unlink for
          asymmetric tips (sharp exit / round entry). */}
      {!isEraser && (
        <>
          <div className="mx-1 border-t border-[var(--border-subtle)] dark:border-white/10" />
          <button
            type="button"
            onClick={() => setOpenStrokeTaper((v) => !v)}
            className="flex items-center justify-between px-2 py-0.5 outline-none"
          >
            <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight">
              Stroke &amp; Taper
            </span>
            {openStrokeTaper ? (
              <ChevronDown size={12} className="text-[var(--text-muted)]" />
            ) : (
              <ChevronRight size={12} className="text-[var(--text-muted)]" />
            )}
          </button>
          {openStrokeTaper && (
            <div className="flex flex-col gap-2 p-1">
              {/* Smoothing — rope-model stabilizer slack */}
              <SpecSliderRow
                spec={numSpec.brushStabilizer}
                value={brushStabilizer}
                onChange={(v) => updateBrushParam("brushStabilizer", v)}
              />

              {/* Taper — per-end calligraphic entry/exit, % of tip diameter.
                  Start = stroke beginning, End = stroke exit; both ends are
                  edited independently (no link toggle — asymmetric tips are
                  the default posture, symmetric tips are just two equal
                  values). */}
              <SpecSliderRow
                spec={numSpec.brushTaperStart}
                value={brushTaperStart}
                onChange={(v) => updateBrushParam("brushTaperStart", v)}
                // Double-click = copy the other end's value (a one-way
                // "match the opposite end" shortcut, NOT a link: it writes
                // once and the two sliders stay independent afterwards).
                onDoubleClick={() =>
                  updateBrushParam("brushTaperStart", brushTaperEnd)
                }
                labelClassName={LABEL_SHRINK}
                valueBoxClassName={READOUT_SHRINK}
              />
              <SpecSliderRow
                spec={numSpec.brushTaperEnd}
                value={brushTaperEnd}
                onChange={(v) => updateBrushParam("brushTaperEnd", v)}
                onDoubleClick={() =>
                  updateBrushParam("brushTaperEnd", brushTaperStart)
                }
                labelClassName={LABEL_SHRINK}
                valueBoxClassName={READOUT_SHRINK}
              />
            </div>
          )}

          {/* Group 4 · Dynamics (brush only, collapsible) — input-dynamics
              toggles: pressure → opacity, velocity → width. */}
          <div className="mx-1 border-t border-[var(--border-subtle)] dark:border-white/10" />
          <button
            type="button"
            onClick={() => setOpenDynamics((v) => !v)}
            className="flex items-center justify-between px-2 py-0.5 outline-none"
          >
            <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight">
              Dynamics
            </span>
            {openDynamics ? (
              <ChevronDown size={12} className="text-[var(--text-muted)]" />
            ) : (
              <ChevronRight size={12} className="text-[var(--text-muted)]" />
            )}
          </button>
          {openDynamics && (
            <div className="flex flex-col gap-2 p-1">
              {/* No fixed w-16: "PRESSURE OPACITY" exceeds the 64px label
                  grid and would wrap — this row's right side is a switch,
                  not a slider, so the label can take its natural width. */}
              <SpecSwitchRow
                spec={swSpec.brushPressureOpacity}
                checked={brushPressureOpacity}
                onChange={(v: boolean) =>
                  updateBrushFlag("brushPressureOpacity", v)
                }
                labelClassName="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight whitespace-nowrap"
              />
              <SpecSwitchRow
                spec={swSpec.brushVelocity}
                checked={brushVelocity}
                onChange={(v: boolean) => updateBrushFlag("brushVelocity", v)}
              />
            </div>
          )}
        </>
      )}

      {/* Group 5 · Texture Jitter (texture-stamp brushes only, collapsible,
          starts collapsed) — the dab sampler's per-stamp randomness amplitudes
          (size / angle / scatter). Pure display metadata comes from the spec
          table; the values freeze into the stroke at pointerdown like every
          other dial. Hidden entirely for analytic (vector) tips: their render
          path consumes no jitter, so the rows would be dead controls. */}
      {activeBrushIsBitmapTip && (
        <>
          <div className="mx-1 border-t border-[var(--border-subtle)] dark:border-white/10" />
          <button
            type="button"
            onClick={() => setOpenTextureJitter((v) => !v)}
            className="flex items-center justify-between px-2 py-0.5 outline-none"
          >
            <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight">
              Texture Jitter
            </span>
            {openTextureJitter ? (
              <ChevronDown size={12} className="text-[var(--text-muted)]" />
            ) : (
              <ChevronRight size={12} className="text-[var(--text-muted)]" />
            )}
          </button>
          {openTextureJitter && (
            <div className="flex flex-col gap-2 p-1">
              <SpecSliderRow
                spec={numSpec.brushSizeJitter}
                value={brushSizeJitter}
                onChange={(v) => updateBrushParam("brushSizeJitter", v)}
              />
              <SpecSliderRow
                spec={numSpec.brushAngleJitter}
                value={brushAngleJitter}
                onChange={(v) => updateBrushParam("brushAngleJitter", v)}
              />
              <SpecSliderRow
                spec={numSpec.brushScatter}
                value={brushScatter}
                onChange={(v) => updateBrushParam("brushScatter", v)}
              />
            </div>
          )}
        </>
      )}
    </div>
  );
});
