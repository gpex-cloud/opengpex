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

import React, { useEffect } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import ColorSwatchRow from "@opengpex/editor/widgets/ColorSwatchRow";
import { resolveBrushSpecs } from "@opengpex/editor/core/brush/paramSpecs";
import {
  ParamSliderRow as BaseParamSliderRow,
  ParamSwitchRow as BaseParamSwitchRow,
} from "@opengpex/editor/core/helpers/param-engine";
import { CraftContainerAPI } from "../../../drawers/CraftContainer/protocols";

// Per-row modified indicator: a row whose dial sits away from the active
// brush's seed value turns amber (the same signal the card's modified dot
// carries, at single-row precision — the dot only says "something changed").
// The wrappers consume the panel-level context so every existing call site
// stays untouched; the slider thumb/track and the toggle's active color are
// the amber carriers (text lanes keep their typography).
const RowModifiedContext = React.createContext<ReadoutSet>(new Set<string>());
type ReadoutSet = ReadonlySet<string>;
const MODIFIED_ACCENT = "#f59e0b";

function ParamSliderRow(props: React.ComponentProps<typeof BaseParamSliderRow>) {
  const modified = React.useContext(RowModifiedContext).has(props.spec.key);
  return <BaseParamSliderRow {...props} accentColor={modified ? MODIFIED_ACCENT : props.accentColor} />;
}

function ParamSwitchRow(props: React.ComponentProps<typeof BaseParamSwitchRow>) {
  const modified = React.useContext(RowModifiedContext).has(props.spec.key);
  return <BaseParamSwitchRow {...props} activeColor={modified ? MODIFIED_ACCENT : props.activeColor} />;
}
import { useBrushPanel, useBrush } from "./useBrushPanel";
import { BrushPicker } from "./BrushPicker";

// ─── BrushPanel ────────────────────────────────────────────────────────────────

/**
 * BrushPanel: Self-sufficient, prop-less brush and eraser attributes panel
 * owned by BrushOverlay.
 *
 * Mounted into `CraftContainerAPI.slots.panel` via `contributions.ui` for both
 * `craft.brush` and `craft.eraser` (which also serves `restore` mode).
 * Parameter rows are spec-driven: each slider/toggle row pulls its display
 * metadata (label / ranges / step / unit / power curve / aria) from the core
 * `BRUSH_PARAM_SPECS` posture table and renders through SpecSliderRow /
 * SpecSwitchRow. All writes flow through `useBrushPanel`, which targets
 * BrushOverlay's scoped config slice (`BrushOverlayAPI.configKey`).
 */
export const BrushPanel = React.memo(function BrushPanel() {
  const {
    brushSize,
    brushOpacity,
    brushFlow,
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
    brushWetEdges,
    activeCraft,
    brushTipRoundness,
    brushTipAngleDeg,
    brushTipFollow,
    activeBrushIsBitmapTip,
    activeBrushEngineMode,
    modifiedKeys,
    updateBrushFlag,
    brushSizeJitter,
    brushAngleJitter,
    brushScatter,
    brushTextureDepth,
    brushTextureScale,
    brushNoise,
    brushTransferFlow,
    brushTransferOpacity,
    brushColorJitterHue,
    brushColorJitterSat,
    brushColorJitterBri,
  } = useBrushPanel();

  // Header SplitButton "Reset to defaults" listener: resets the active
  // posture's brush tuned parameters back to factory definition defaults.
  const { resetActive } = useBrush(activeCraft);
  useEffect(() => {
    const handleReset = (e: Event) => {
      const craft = (e as CustomEvent<{ craft?: string }>).detail?.craft;
      if (craft === "brush" || craft === "eraser" || craft === "restore") {
        resetActive();
      }
    };
    window.addEventListener(CraftContainerAPI.events.resetPanel, handleReset);
    return () =>
      window.removeEventListener(
        CraftContainerAPI.events.resetPanel,
        handleReset,
      );
  }, [resetActive]);

  // The posture table — numeric/switch specs resolved via param-engine so each
  // structural group can address its row by key.
  const { numeric: numSpec, switches: swSpec } = resolveBrushSpecs(
    isEraser ? "eraser" : "brush",
  );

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
  // Texture Jitter starts COLLAPSED: it is a texture-stamp refinement — most
  // brushes (and all vector ones) don't expose it at all.
  const [openTextureJitter, setOpenTextureJitter] = React.useState(false);
  // Texture (the pattern-combine dials) starts COLLAPSED for the same reason:
  // it only arms on dab-engine brushes and defaults to off anyway.
  const [openTexture, setOpenTexture] = React.useState(false);
  // Color Jitter (the per-stamp colour variation dials) starts COLLAPSED like
  // the other refinement groups: dab-engine only and off by default.
  const [openColorJitter, setOpenColorJitter] = React.useState(false);

  // AA <=> hardness two-way binding, IDENTICAL for brush and eraser: a soft tip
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
    <RowModifiedContext.Provider value={modifiedKeys}>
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
            labelClassName="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight w-16 shrink-0"
            color={brushColor}
            onChange={updateBrushColor}
          />
        )}

        {/* Size (power-3 curve slider: small sizes get more resolution) */}
        <ParamSliderRow
          spec={numSpec.brushSize}
          value={brushSize}
          onChange={(v) => updateBrushParam("brushSize", v)}
        />

        {/* Opacity */}
        <ParamSliderRow
          spec={numSpec.brushOpacity}
          value={brushOpacity}
          onChange={(v) => updateBrushParam("brushOpacity", v)}
        />

        {/* Flow — the dab engine's per-stamp ink fraction, sitting beside its
            sibling Opacity. Gated on the ACTIVE brush's ENGINE MODE (not the
            tip kind): the vector extrude has no per-stamp ink lane, while a
            dab brush with an analytic soft-round tip still consumes flow. The
            eraser posture hides it too — its stamp engine never reads the
            dial, so the row would be a dead control there. */}
        {!isEraser && activeBrushEngineMode === "dab" && (
          <ParamSliderRow
            spec={numSpec.brushFlow}
            value={brushFlow}
            onChange={(v) => updateBrushParam("brushFlow", v)}
          />
        )}

        {/* Hardness — routed through the AA binding above */}
        <ParamSliderRow
          spec={numSpec.brushHardness}
          value={brushHardness}
          onChange={handleHardnessChange}
        />

        {/* Edge AA (always visible in brush & eraser modes) — OFF = binary
            "pixel pencil" / "pencil eraser" edge, hardness frozen at 100 by the binding above */}
        <ParamSwitchRow
          spec={swSpec[isEraser ? "eraserAntiAliased" : "brushAntiAliased"]}
          checked={isEraser ? eraserAntiAliased : brushAntiAliased}
          size="default"
          activeColor="bg-indigo-500"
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
        <ParamSliderRow
          spec={numSpec.brushTipRoundness}
          value={brushTipRoundness}
          disabled={tipShapeDisabled}
          onChange={(v) => updateBrushParam("brushTipRoundness", v)}
        />
        <ParamSliderRow
          spec={numSpec.brushTipAngleDeg}
          value={brushTipAngleDeg}
          disabled={tipShapeDisabled || brushTipRoundness >= 100}
          onChange={(v) => updateBrushParam("brushTipAngleDeg", v)}
          rowClassName={`flex items-center gap-1.5 px-1${tipGroupTone}`}
        />
        {!isEraser && swSpec.brushTipFollow && (
          <ParamSwitchRow
            spec={swSpec.brushTipFollow}
            checked={brushTipFollow}
            disabled={!followEnabled}
            size="default"
            activeColor="bg-indigo-500"
            onChange={(v: boolean) => updateBrushFlag("brushTipFollow", v)}
            rowClassName={`flex items-center justify-between px-1${followRowTone}`}
          />
        )}
      </div>

      {/* Group 3 · Stroke & Taper (brush only, collapsible) — the calligraphic
          gesture controls: rope-model smoothing + per-end taper. */}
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
              <ParamSliderRow
                spec={numSpec.brushStabilizer}
                value={brushStabilizer}
                onChange={(v) => updateBrushParam("brushStabilizer", v)}
              />

              {/* Taper — per-end calligraphic entry/exit, % of tip diameter.
                  Start = stroke beginning, End = stroke exit; both ends are
                  edited independently. */}
              <ParamSliderRow
                spec={numSpec.brushTaperStart}
                value={brushTaperStart}
                onChange={(v) => updateBrushParam("brushTaperStart", v)}
                // Double-click = copy the other end's value (a one-way
                // "match the opposite end" shortcut, NOT a link: it writes
                // once and the two sliders stay independent afterwards).
                onDoubleClick={() =>
                  updateBrushParam("brushTaperStart", brushTaperEnd)
                }
              />
              <ParamSliderRow
                spec={numSpec.brushTaperEnd}
                value={brushTaperEnd}
                onChange={(v) => updateBrushParam("brushTaperEnd", v)}
                onDoubleClick={() =>
                  updateBrushParam("brushTaperEnd", brushTaperStart)
                }
              />
            </div>
          )}

          {/* Group 4 · Dynamics (brush only, collapsible) — input-dynamics
              toggles: pressure -> opacity, velocity -> width. */}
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
              <ParamSwitchRow
                spec={swSpec.brushPressureOpacity}
                checked={brushPressureOpacity}
                size="default"
                activeColor="bg-indigo-500"
                onChange={(v: boolean) =>
                  updateBrushFlag("brushPressureOpacity", v)
                }
                labelClassName="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight whitespace-nowrap"
              />
              <ParamSwitchRow
                spec={swSpec.brushVelocity}
                checked={brushVelocity}
                size="default"
                activeColor="bg-indigo-500"
                onChange={(v: boolean) => updateBrushFlag("brushVelocity", v)}
              />
              {/* Wet Edges — the dab engine's watercolor rim: per-pixel
                  coverage remodulation in the shader. Same gate as the Flow
                  row: the vector extrude has no per-pixel coverage to
                  remodulate, and the eraser posture never reads the toggle,
                  so the row would be a dead control there. */}
              {!isEraser && activeBrushEngineMode === "dab" && (
                <ParamSwitchRow
                  spec={swSpec.brushWetEdges}
                  checked={brushWetEdges}
                  size="default"
                  activeColor="bg-indigo-500"
                  onChange={(v: boolean) => updateBrushFlag("brushWetEdges", v)}
                />
              )}
              {/* Transfer Flow / Transfer Opacity — pen-pressure control over
                  per-stamp deposition (the Photoshop "Transfer" pair with
                  Control pinned to Pen Pressure). They read the RAW pressure
                  lane, so they keep responding even with Pressure Opacity
                  off. Same gate as Flow / Wet Edges: the vector extrude has
                  no stamp stream to modulate and the eraser's CPU stamp path
                  never reads the dials, so the rows would be dead controls
                  there. 0 = off (the sampler's byte-identity baseline). */}
              {!isEraser && activeBrushEngineMode === "dab" && (
                <>
                  <ParamSliderRow
                    spec={numSpec.brushTransferFlow}
                    value={brushTransferFlow}
                    onChange={(v) => updateBrushParam("brushTransferFlow", v)}
                  />
                  <ParamSliderRow
                    spec={numSpec.brushTransferOpacity}
                    value={brushTransferOpacity}
                    onChange={(v) => updateBrushParam("brushTransferOpacity", v)}
                  />
                </>
              )}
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
              <ParamSliderRow
                spec={numSpec.brushSizeJitter}
                value={brushSizeJitter}
                onChange={(v) => updateBrushParam("brushSizeJitter", v)}
              />
              <ParamSliderRow
                spec={numSpec.brushAngleJitter}
                value={brushAngleJitter}
                onChange={(v) => updateBrushParam("brushAngleJitter", v)}
              />
              <ParamSliderRow
                spec={numSpec.brushScatter}
                value={brushScatter}
                onChange={(v) => updateBrushParam("brushScatter", v)}
              />
            </div>
          )}
        </>
      )}

      {/* Group 6 · Texture (dab engine only, collapsible, starts collapsed) —
          the per-stamp pattern modulation: carve Depth + repeat Scale against
          the fixed builtin weave tile, plus the programmatic Noise dissolve
          (per-pixel salt-and-pepper grain hashed from the stamp stream + the
          pixel coordinates). Same gate as Flow / Wet Edges: the
          vector extrude has no stamp coverage to modulate and the eraser's
          stamp path never reads the dials, so the rows would be dead controls
          there. Depth 0 / Noise 0 = off (the engine's byte-identity baseline). */}
      {!isEraser && activeBrushEngineMode === "dab" && (
        <>
          <div className="mx-1 border-t border-[var(--border-subtle)] dark:border-white/10" />
          <button
            type="button"
            onClick={() => setOpenTexture((v) => !v)}
            className="flex items-center justify-between px-2 py-0.5 outline-none"
          >
            <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight">
              Texture
            </span>
            {openTexture ? (
              <ChevronDown size={12} className="text-[var(--text-muted)]" />
            ) : (
              <ChevronRight size={12} className="text-[var(--text-muted)]" />
            )}
          </button>
          {openTexture && (
            <div className="flex flex-col gap-2 p-1">
              <ParamSliderRow
                spec={numSpec.brushTextureDepth}
                value={brushTextureDepth}
                onChange={(v) => updateBrushParam("brushTextureDepth", v)}
              />
              <ParamSliderRow
                spec={numSpec.brushTextureScale}
                value={brushTextureScale}
                onChange={(v) => updateBrushParam("brushTextureScale", v)}
              />
              <ParamSliderRow
                spec={numSpec.brushNoise}
                value={brushNoise}
                onChange={(v) => updateBrushParam("brushNoise", v)}
              />
            </div>
          )}
        </>
      )}

      {/* Group 7 · Color Jitter (dab engine only, collapsible, starts
          collapsed) — the per-stamp colour variation dials: every stamp
          re-tints the brush colour by a hashed random triplet (hue
          circularly, saturation additively, brightness multiplicatively)
          inside the shader, so no two stamps carry the exact same tint. Same
          gate as Flow / Wet Edges / Transfer: the vector extrude has no
          per-stamp colour to modulate and the eraser's stamp path never
          reads the dials, so the rows would be dead controls there. All
          three at 0 = off (the byte-identity baseline). */}
      {!isEraser && activeBrushEngineMode === "dab" && (
        <>
          <div className="mx-1 border-t border-[var(--border-subtle)] dark:border-white/10" />
          <button
            type="button"
            onClick={() => setOpenColorJitter((v) => !v)}
            className="flex items-center justify-between px-2 py-0.5 outline-none"
          >
            <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight">
              Color Jitter
            </span>
            {openColorJitter ? (
              <ChevronDown size={12} className="text-[var(--text-muted)]" />
            ) : (
              <ChevronRight size={12} className="text-[var(--text-muted)]" />
            )}
          </button>
          {openColorJitter && (
            <div className="flex flex-col gap-2 p-1">
              <ParamSliderRow
                spec={numSpec.brushColorJitterHue}
                value={brushColorJitterHue}
                onChange={(v) => updateBrushParam("brushColorJitterHue", v)}
              />
              <ParamSliderRow
                spec={numSpec.brushColorJitterSat}
                value={brushColorJitterSat}
                onChange={(v) => updateBrushParam("brushColorJitterSat", v)}
              />
              <ParamSliderRow
                spec={numSpec.brushColorJitterBri}
                value={brushColorJitterBri}
                onChange={(v) => updateBrushParam("brushColorJitterBri", v)}
              />
            </div>
          )}
        </>
      )}
    </div>
    </RowModifiedContext.Provider>
  );
});
