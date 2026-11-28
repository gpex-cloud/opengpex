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
import Switch from "@opengpex/editor/widgets/Switch";
import { useBrushPanel } from "../hooks";
import { BrushPicker } from "../components/BrushPicker";
// ─── Logarithmic Slider Helpers ────────────────────────────────────────────────

/**
 * Size slider uses exponential mapping (power=3) to give finer control in small brush ranges.
 * Behaves like Photoshop / Procreate: slider mid-value ≈ 63px rather than 250px.
 *
 * Mapping relations:
 *   slider 10% → ~2px, 25% → ~9px, 50% → ~63px, 75% → ~211px, 100% → 500px
 */
const SIZE_POWER = 3;
const SIZE_MAX = 500;
const SIZE_MIN = 1;

function sliderToSize(percent: number): number {
  return Math.round(SIZE_MIN + (SIZE_MAX - SIZE_MIN) * Math.pow(percent / 100, SIZE_POWER));
}

function sizeToSlider(size: number): number {
  return Math.round(Math.pow((size - SIZE_MIN) / (SIZE_MAX - SIZE_MIN), 1 / SIZE_POWER) * 100);
}

// ─── BrushPanel ────────────────────────────────────────────────────────────────

/**
 * BrushPanel: Brush/Eraser attributes panel
 *
 * Rendered inside CraftDrawer, displayed when activeCraft='brush' or 'eraser'.
 * Provides real-time adjustment of Size / Opacity / Hardness parameters + color selection.
 * Parameter changes written via pluginConfig, in real-time affecting BrushCursor and BrushStrokeHandler.
 */
export const BrushPanel = React.memo(function BrushPanel() {
  const {
    brushSize, brushOpacity, brushHardness, brushColor, isEraser,
    eraserAntiAliased, brushAntiAliased, updateBrushParam, updateBrushColor,
    updateEraserAntiAliased, updateBrushAntiAliased,
    brushStabilizer, brushPressureOpacity, brushTaperStart, brushTaperEnd,
    brushVelocity, activeCraft,
    brushTipRoundness, brushTipAngleDeg, brushTipFollow,
    activeBrushIsBitmapTip,
    updateBrushFlag,
  } = useBrushPanel();

  // A bitmap (texture-stamp) tip carries its own registered grain — the
  // geometric shape sliders have no vector surface to distort, so they grey
  // out IN PLACE (stable layout, same policy as the roundness collapse).
  // Spacing/jitter live on the brush definition, not on sliders.
  // Tangent-follow is the one inverted capability: it belongs ONLY to texture
  // stamps (discrete stamps turn cleanly), while vector flat tips are pinned
  // to the fixed-angle calligraphy semantics (the extruded outline gears at
  // sharp turns) — so the Follow switch stays interactive exactly when the
  // active tip is a bitmap, and greys out for analytic tips. The eraser's
  // stamp path never consumes the angle policy at all, so the eraser posture
  // hides the row entirely instead of showing a dead control.
  const tipShapeDisabled = activeBrushIsBitmapTip;
  const followEnabled = activeBrushIsBitmapTip && !isEraser;
  const tipGroupTone = tipShapeDisabled || brushTipRoundness >= 100 ? ' opacity-40' : '';
  const followRowTone = followEnabled ? '' : ' opacity-40';

  // Collapse states for the two pro-oriented groups — pure view state
  // (session-scoped, no persistence): every group starts expanded so nothing
  // hides from a first-time user.
  const [openStrokeTaper, setOpenStrokeTaper] = React.useState(true);
  const [openDynamics, setOpenDynamics] = React.useState(true);

  // AA ⇔ hardness two-way binding, IDENTICAL for brush and eraser: a soft tip
  // (hardness < 100) always needs AA, so dragging hardness below 100 forces the
  // switch ON, and switching AA OFF snaps hardness up to 100 — the pair is only
  // self-consistent at hardness=100. Eraser OFF routes `hard: true` into the
  // BitmapMask — the GPU thresholds the sampled mask alpha at 0.5 ("pencil
  // eraser", idempotent under repeated clicks). AA ON leaves hardness alone so
  // soft feathered erasing (hardness < 100) stays reachable.
  const handleHardnessChange = (value: number) => {
    updateBrushParam('brushHardness', value);
    if (isEraser && value < 100 && !eraserAntiAliased) updateEraserAntiAliased(true);
    if (!isEraser && value < 100 && !brushAntiAliased) updateBrushAntiAliased(true);
  };

  const handleEraserAAChange = (aa: boolean) => {
    updateEraserAntiAliased(aa);
    if (!aa && brushHardness < 100) updateBrushParam('brushHardness', 100);
  };

  const handleBrushAAChange = (aa: boolean) => {
    updateBrushAntiAliased(aa);
    if (!aa && brushHardness < 100) updateBrushParam('brushHardness', 100);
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
            labelClassName="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight w-16 shrink-0"
            color={brushColor}
            onChange={updateBrushColor}
          />
        )}

        {/* Size (logarithmic slider: small sizes get more resolution) */}
        <div className="flex items-center gap-2 px-1">
          <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight w-16">
            Size
          </span>
          <input
            type="range"
            min="0"
            max="100"
            step="1"
            value={sizeToSlider(brushSize)}
            onChange={(e) => updateBrushParam('brushSize', sliderToSize(Number(e.target.value)))}
            onMouseUp={(e) => e.currentTarget.blur()}
            onTouchEnd={(e) => e.currentTarget.blur()}
            className="flex-1 h-1.5 bg-[var(--bg-stage)] rounded-full appearance-none cursor-ew-resize hover:bg-[var(--border-subtle)] transition-all border-t border-[var(--border-subtle)] border-b border-[var(--border-subtle)] shadow-inner"
          />
          <div className="flex items-center gap-0.5 text-right w-12 justify-end text-indigo-600 dark:text-indigo-400 font-black text-[10px] tabular-nums">
            <input
              type="number"
              min="1"
              max="500"
              value={brushSize}
              onChange={(e) => {
                const val = Math.max(1, Math.min(500, Number(e.target.value) || 1));
                updateBrushParam('brushSize', val);
              }}
              className="w-8 bg-transparent text-right focus:outline-none outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
            />
            <span className="text-[8px] font-bold text-[var(--text-muted)] shrink-0">px</span>
          </div>
        </div>

        {/* Opacity */}
        <div className="flex items-center gap-2 px-1">
          <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight w-16">
            Opacity
          </span>
          <input
            type="range"
            min="1"
            max="100"
            step="1"
            value={brushOpacity}
            onChange={(e) => updateBrushParam('brushOpacity', Number(e.target.value))}
            onMouseUp={(e) => e.currentTarget.blur()}
            onTouchEnd={(e) => e.currentTarget.blur()}
            className="flex-1 h-1.5 bg-[var(--bg-stage)] rounded-full appearance-none cursor-ew-resize hover:bg-[var(--border-subtle)] transition-all border-t border-[var(--border-subtle)] border-b border-[var(--border-subtle)] shadow-inner"
          />
          <div className="flex items-center gap-0.5 text-right w-12 justify-end text-indigo-600 dark:text-indigo-400 font-black text-[10px] tabular-nums">
            <input
              type="number"
              min="1"
              max="100"
              value={brushOpacity}
              onChange={(e) => {
                const val = Math.max(1, Math.min(100, Number(e.target.value) || 1));
                updateBrushParam('brushOpacity', val);
              }}
              className="w-8 bg-transparent text-right focus:outline-none outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
            />
            <span className="text-[8px] font-bold text-[var(--text-muted)] shrink-0">%</span>
          </div>
        </div>

        {/* Hardness */}
        <div className="flex items-center gap-2 px-1">
          <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight w-16">
            Hardness
          </span>
          <input
            type="range"
            min="0"
            max="100"
            step="1"
            value={brushHardness}
            onChange={(e) => handleHardnessChange(Number(e.target.value))}
            onMouseUp={(e) => e.currentTarget.blur()}
            onTouchEnd={(e) => e.currentTarget.blur()}
            className="flex-1 h-1.5 bg-[var(--bg-stage)] rounded-full appearance-none cursor-ew-resize hover:bg-[var(--border-subtle)] transition-all border-t border-[var(--border-subtle)] border-b border-[var(--border-subtle)] shadow-inner"
          />
          <div className="flex items-center gap-0.5 text-right w-12 justify-end text-indigo-600 dark:text-indigo-400 font-black text-[10px] tabular-nums">
            <input
              type="number"
              min="0"
              max="100"
              value={brushHardness}
              onChange={(e) => {
                const val = Math.max(0, Math.min(100, Number(e.target.value) || 0));
                handleHardnessChange(val);
              }}
              className="w-8 bg-transparent text-right focus:outline-none outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
            />
            <span className="text-[8px] font-bold text-[var(--text-muted)] shrink-0">%</span>
          </div>
        </div>

        {/* Edge AA (always visible in brush & eraser modes) — OFF = binary
            "pixel pencil" / "pencil eraser" edge, hardness frozen at 100 by the binding above */}
        <div className="flex items-center justify-between px-1">
          <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight w-16">
            Anti Alias
          </span>
          <Switch
            checked={isEraser ? eraserAntiAliased : brushAntiAliased}
            onChange={isEraser ? handleEraserAAChange : handleBrushAAChange}
            activeColor="bg-indigo-500"
          />
        </div>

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
        <div className="flex items-center gap-2 px-1">
          <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight w-16 shrink-0">
            Roundness
          </span>
          <input
            type="range"
            min="5"
            max="100"
            step="1"
            value={brushTipRoundness}
            onChange={(e) => updateBrushParam('brushTipRoundness', Number(e.target.value))}
            onMouseUp={(e) => e.currentTarget.blur()}
            onTouchEnd={(e) => e.currentTarget.blur()}
            disabled={tipShapeDisabled}
            className="flex-1 h-1.5 bg-[var(--bg-stage)] rounded-full appearance-none disabled:cursor-not-allowed cursor-ew-resize hover:bg-[var(--border-subtle)] transition-all border-t border-[var(--border-subtle)] border-b border-[var(--border-subtle)]"
          />
          <div className="w-12 justify-end text-right text-indigo-600 dark:text-indigo-400 font-black text-[10px] tabular-nums shrink-0">
            {brushTipRoundness}%
          </div>
        </div>
        <div className={`flex items-center gap-2 px-1${tipGroupTone}`}>
          <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight w-16 shrink-0">
            Angle
          </span>
          <input
            type="range"
            min="0"
            max="180"
            step="1"
            disabled={tipShapeDisabled || brushTipRoundness >= 100}
            value={brushTipAngleDeg}
            onChange={(e) => updateBrushParam('brushTipAngleDeg', Number(e.target.value))}
            onMouseUp={(e) => e.currentTarget.blur()}
            onTouchEnd={(e) => e.currentTarget.blur()}
            className="flex-1 h-1.5 bg-[var(--bg-stage)] rounded-full appearance-none disabled:cursor-not-allowed cursor-ew-resize hover:bg-[var(--border-subtle)] transition-all border-t border-[var(--border-subtle)] border-b border-[var(--border-subtle)]"
          />
          <div className="w-12 justify-end text-right text-indigo-600 dark:text-indigo-400 font-black text-[10px] tabular-nums shrink-0">
            {brushTipAngleDeg}°
          </div>
        </div>
        {isEraser ? null : (
          <div className={`flex items-center justify-between px-1${followRowTone}`}>
            <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight w-16">
              Follow
            </span>
            <Switch
              checked={brushTipFollow}
              disabled={!followEnabled}
              onChange={(v: boolean) => updateBrushFlag('brushTipFollow', v)}
              activeColor="bg-indigo-500"
            />
          </div>
        )}
        {tipShapeDisabled && (
          <div className="px-1 text-[8px] font-bold text-[var(--text-muted)] uppercase tracking-tight opacity-70">
            Texture tip — shape fixed by brush
          </div>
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
              <div className="flex items-center gap-2 px-1">
                <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight w-16">
                  Smoothing
                </span>
                <input
                  type="range"
                  min="0"
                  max="100"
                  step="1"
                  value={brushStabilizer}
                  onChange={(e) => updateBrushParam('brushStabilizer', Number(e.target.value))}
                  onMouseUp={(e) => e.currentTarget.blur()}
                  onTouchEnd={(e) => e.currentTarget.blur()}
                  className="flex-1 h-1.5 bg-[var(--bg-stage)] rounded-full appearance-none cursor-ew-resize hover:bg-[var(--border-subtle)] transition-all border-t border-[var(--border-subtle)] border-b border-[var(--border-subtle)] shadow-inner"
                />
                <div className="w-12 justify-end text-right text-indigo-600 dark:text-indigo-400 font-black text-[10px] tabular-nums">
                  {brushStabilizer}
                </div>
              </div>

              {/* Taper — per-end calligraphic entry/exit, % of tip diameter.
                  Start = stroke beginning, End = stroke exit; both ends are
                  edited independently (no link toggle — asymmetric tips are
                  the default posture, symmetric tips are just two equal
                  values). */}
              <div className="flex items-center gap-2 px-1">
                <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight w-16 shrink-0">
                  Taper Start
                </span>
                <input
                  type="range"
                  min="0"
                  max="100"
                  step="1"
                  value={brushTaperStart}
                  onChange={(e) => updateBrushParam('brushTaperStart', Number(e.target.value))}
                  // Double-click = copy the other end's value (a one-way
                  // "match the opposite end" shortcut, NOT a link: it writes
                  // once and the two sliders stay independent afterwards).
                  onDoubleClick={() => updateBrushParam('brushTaperStart', brushTaperEnd)}
                  onMouseUp={(e) => e.currentTarget.blur()}
                  onTouchEnd={(e) => e.currentTarget.blur()}
                  className="flex-1 h-1.5 bg-[var(--bg-stage)] rounded-full appearance-none cursor-ew-resize hover:bg-[var(--border-subtle)] transition-all border-t border-[var(--border-subtle)] border-b border-[var(--border-subtle)] shadow-inner"
                />
                <div className="w-12 justify-end text-right text-indigo-600 dark:text-indigo-400 font-black text-[10px] tabular-nums shrink-0">
                  {brushTaperStart}%
                </div>
              </div>
              <div className="flex items-center gap-2 px-1">
                <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight w-16 shrink-0">
                  Taper End
                </span>
                <input
                  type="range"
                  min="0"
                  max="100"
                  step="1"
                  value={brushTaperEnd}
                  onChange={(e) => updateBrushParam('brushTaperEnd', Number(e.target.value))}
                  onDoubleClick={() => updateBrushParam('brushTaperEnd', brushTaperStart)}
                  onMouseUp={(e) => e.currentTarget.blur()}
                  onTouchEnd={(e) => e.currentTarget.blur()}
                  className="flex-1 h-1.5 bg-[var(--bg-stage)] rounded-full appearance-none cursor-ew-resize hover:bg-[var(--border-subtle)] transition-all border-t border-[var(--border-subtle)] border-b border-[var(--border-subtle)] shadow-inner"
                />
                <div className="w-12 justify-end text-right text-indigo-600 dark:text-indigo-400 font-black text-[10px] tabular-nums shrink-0">
                  {brushTaperEnd}%
                </div>
              </div>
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
              <div className="flex items-center justify-between px-1">
                {/* No fixed w-16: "PRESSURE OPACITY" exceeds the 64px label
                    grid and would wrap — this row's right side is a switch,
                    not a slider, so the label can take its natural width. */}
                <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight whitespace-nowrap">
                  Pressure Opacity
                </span>
                <Switch
                  checked={brushPressureOpacity}
                  onChange={(v: boolean) => updateBrushFlag('brushPressureOpacity', v)}
                  activeColor="bg-indigo-500"
                />
              </div>
              <div className="flex items-center justify-between px-1">
                <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight w-16">
                  Velocity
                </span>
                <Switch
                  checked={brushVelocity}
                  onChange={(v: boolean) => updateBrushFlag('brushVelocity', v)}
                  activeColor="bg-indigo-500"
                />
              </div>
            </div>
          )}
        </>
      )}

    </div>
  );
});
