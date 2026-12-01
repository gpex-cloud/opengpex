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

import React, { useEffect, useRef } from "react";
import {
  AlignLeft,
  AlignCenter,
  AlignRight,
  AlignStartVertical,
  AlignCenterVertical,
  AlignEndVertical,
} from "lucide-react";
import { NumberField } from "@opengpex/editor/widgets/NumberField";
import ColorSwatchRow from "@opengpex/editor/widgets/ColorSwatchRow";
import ComboInput from "@opengpex/editor/widgets/ComboInput";
import FancySvgSlider from "@opengpex/editor/widgets/FancySvgSlider";
import { FontPicker } from "@opengpex/editor/widgets/FontPicker";
import { FancyButton } from "@opengpex/editor/widgets/FancyButton";
import { useEditorState } from "@opengpex/editor/core/context";
import { FONT_REGISTRY } from "@opengpex/editor/core/fonts/registry";
import {
  getDynamicTextSizeMax,
  getReferenceFontSize,
  TEXT_SIZE_MIN,
  ABSOLUTE_TEXT_SIZE_MAX,
} from "../sizing";
import { CraftContainerAPI } from "../../../drawers/CraftContainer/protocols";
import { TEXT_DEFAULT_LINE_HEIGHT, TEXT_STYLE_DEFAULTS } from "../hooks/styling";
import { useTextPanel } from "./useTextPanel";

/**
 * Global map linking CSS font-weight numeric values to their user-friendly
 * string representation. Conforms strictly to the W3C CSS Fonts specification.
 */
const ALL_WEIGHT_LABELS: Record<number, string> = {
  100: "Thin",
  200: "Extra Light",
  300: "Light",
  400: "Regular",
  500: "Medium",
  600: "Semi Bold",
  700: "Bold",
  800: "Ultra Bold",
  900: "Black",
};

// ─── Logarithmic Slider Helpers ────────────────────────────────────────────────

const TEXT_SIZE_POWER = 2.8;
const LINE_HEIGHT_MIN = 1;
const LINE_HEIGHT_MAX = 2.5;
const LETTER_SPACING_MIN = -5;
const LETTER_SPACING_MAX = 30;

function sliderToTextSize(percent: number, max: number): number {
  return Math.round(
    TEXT_SIZE_MIN + (max - TEXT_SIZE_MIN) * Math.pow(percent / 100, TEXT_SIZE_POWER),
  );
}

function textSizeToSlider(size: number, max: number): number {
  const clamped = Math.min(size, max);
  return Math.round(
    Math.pow((clamped - TEXT_SIZE_MIN) / (max - TEXT_SIZE_MIN), 1 / TEXT_SIZE_POWER) * 100,
  );
}

/**
 * Finds the nearest matching numeric font weight from a given list of available weights.
 * Used to gracefully fall back when switching to a font family that does not support
 * the active font weight (e.g. switching from Poppins 800 to Lora which only goes up to 700).
 *
 * @param targetWeight The currently selected font weight.
 * @param availableWeights The array of weights supported by the newly selected font.
 * @returns The closest available font weight.
 */
function getClosestWeight(targetWeight: number, availableWeights: number[]): number {
  if (availableWeights.includes(targetWeight)) return targetWeight;
  let closest = availableWeights[0] || 400;
  let minDiff = Math.abs(closest - targetWeight);
  for (const w of availableWeights) {
    const diff = Math.abs(w - targetWeight);
    if (diff < minDiff) {
      minDiff = diff;
      closest = w;
    }
  }
  return closest;
}

// ─── TextPanel ─────────────────────────────────────────────────────────────────

/**
 * TextPanel: self-sufficient, prop-less text attributes panel owned by TextOverlay.
 *
 * Mounted into `CraftContainerAPI.slots.panel` via `contributions.ui` with zero
 * props. Reads and writes its own scoped config (`TextOverlayAPI.configKey`)
 * and synchronizes property changes to the currently editing or selected text
 * layer in real time.
 */
export const TextPanel = React.memo(function TextPanel() {
  const {
    textData,
    updateTextData,
    updateTextDataLive,
    textColor,
    updateTextColor,
    updateTextColorLive,
  } = useTextPanel();
  const { activeFrame } = useEditorState();

  // Dynamic slider max based on canvas dimensions
  const dynamicMax = getDynamicTextSizeMax(activeFrame?.canvas.w, activeFrame?.canvas.h);

  const fontSize = textData?.fontSize || 24;
  const lineHeight = textData?.lineHeight || TEXT_DEFAULT_LINE_HEIGHT;
  const letterSpacing = textData?.letterSpacing ?? 0;

  // Track latest slider values in refs so onDragEnd commits the final dragged
  // or keyboard-stepped value synchronously before React flushes a re-render.
  const latestSizeRef = useRef(fontSize);
  const latestLineHeightRef = useRef(lineHeight);
  const latestSpacingRef = useRef(letterSpacing);

  useEffect(() => {
    latestSizeRef.current = fontSize;
  }, [fontSize]);

  useEffect(() => {
    latestLineHeightRef.current = lineHeight;
  }, [lineHeight]);

  useEffect(() => {
    latestSpacingRef.current = letterSpacing;
  }, [letterSpacing]);

  useEffect(() => {
    const onReset = (e: Event) => {
      const detail = (e as CustomEvent<{ craft?: string }>).detail;
      if (detail?.craft !== "text") return;
      const defaultSize = activeFrame
        ? getReferenceFontSize(activeFrame.canvas.w, activeFrame.canvas.h)
        : 24;
      updateTextData({
        ...TEXT_STYLE_DEFAULTS,
        fontSize: defaultSize,
      });
    };
    window.addEventListener(CraftContainerAPI.events.resetPanel, onReset);
    return () => {
      window.removeEventListener(CraftContainerAPI.events.resetPanel, onReset);
    };
  }, [activeFrame, updateTextData]);

  // Retrieve the active font family (defaulting to "Inter")
  const selectedFamily = textData?.fontFamily || "Inter";

  // Find the metadata of the selected font from the registry
  const fontInfo = FONT_REGISTRY.find(
    (f) => f.family.toLowerCase() === selectedFamily.toLowerCase(),
  );

  // Obtain the array of supported weights (defaulting to [400, 700] if not found)
  const availableWeights = fontInfo?.weights || [400, 700];

  // Map numeric weights (e.g. [400, 700]) to readable names (e.g. ["Regular", "Bold"])
  const weightOptions = availableWeights.map((w) => ALL_WEIGHT_LABELS[w] || String(w));

  // Determine the display label of the active font weight (defaulting to "Regular")
  const currentWeightLabel = ALL_WEIGHT_LABELS[textData?.fontWeight || 400] || "Regular";

  return (
    <div className="flex flex-col gap-2">
      {/* Typography Card */}
      <div className="flex flex-col gap-2.5 p-1">
        {/* Color — mini swatch (brush-panel style): swatch + hex, full picker on demand */}
        <ColorSwatchRow
          label="Color"
          labelClassName="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight w-16 shrink-0"
          value={textColor}
          onValueChange={updateTextColorLive}
          onValueCommit={updateTextColor}
        />

        {/* Size (logarithmic slider) */}
        <div className="flex items-center gap-2 px-1">
          <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight w-16 shrink-0">
            Size
          </span>
          <FancySvgSlider
            className="flex-1 min-w-0"
            value={textSizeToSlider(fontSize, dynamicMax)}
            min={0}
            max={100}
            step={1}
            slim
            accentColor="#6366f1"
            ariaLabel="Font size"
            onChange={(percent) => {
              const newSize = sliderToTextSize(percent, dynamicMax);
              latestSizeRef.current = newSize;
              updateTextDataLive({ fontSize: newSize });
            }}
            onDragEnd={() => {
              updateTextData({ fontSize: latestSizeRef.current });
            }}
          />
          <div className="flex items-center justify-end gap-1 w-12 shrink-0">
            <NumberField
              value={fontSize}
              min={TEXT_SIZE_MIN}
              max={ABSOLUTE_TEXT_SIZE_MAX}
              step={1}
              precision={0}
              widthClassName="w-8"
              ariaLabel="Font size numeric input"
              onCommit={(raw) => {
                const val = Math.max(
                  TEXT_SIZE_MIN,
                  Math.min(ABSOLUTE_TEXT_SIZE_MAX, Math.round(raw)),
                );
                latestSizeRef.current = val;
                updateTextData({ fontSize: val });
              }}
            />
            <span className="w-3 text-left text-[8px] font-bold text-[var(--text-muted)] shrink-0">px</span>
          </div>
        </div>

        {/* Font Family Selection */}
        <FontPicker
          value={textData?.fontFamily || "Inter"}
          onChange={(family) => {
            const nextFontInfo = FONT_REGISTRY.find(
              (f) => f.family.toLowerCase() === family.toLowerCase(),
            );
            const nextWeights = nextFontInfo?.weights || [400, 700];
            const currentWeight = textData?.fontWeight || 400;
            // Align active weight to the closest available weight of the new font family
            const newWeight = getClosestWeight(currentWeight, nextWeights);

            updateTextData({
              fontFamily: family,
              ...(newWeight !== currentWeight ? { fontWeight: newWeight } : {}),
            });
          }}
          label="Font"
          fontWeight={textData?.fontWeight || 400}
        />

        {/* Font Weight Selection */}
        <ComboInput
          label="Weight"
          value={currentWeightLabel}
          readOnly={true}
          options={weightOptions}
          byPortal={false}
          onChange={(val) => {
            // Find corresponding numeric weight value for the selected label name
            const weightEntry = Object.entries(ALL_WEIGHT_LABELS).find(([, label]) => label === val);
            if (weightEntry) {
              updateTextData({ fontWeight: Number(weightEntry[0]) });
            }
          }}
          inputStyle={{
            fontFamily: textData?.fontFamily || "Inter",
            fontWeight: textData?.fontWeight || 400,
            fontSize: 12,
          }}
        />
      </div>

      {/* Style & Alignment Card */}
      <div className="flex flex-col gap-2.5 p-1">
        {/* Alignment & Style */}
        <div className="flex items-end gap-3 mt-0.5">
          {/* Alignment */}
          <div className="flex flex-col gap-1.5 flex-1">
            <span className="text-[8px] font-bold text-[var(--text-muted)] uppercase tracking-tight">
              Align
            </span>
            <div className="flex items-center gap-1">
              {(["left", "center", "right"] as const).map((align) => (
                <FancyButton
                  iconOnly
                  shape="rect"
                  key={align}
                  onClick={() => updateTextData({ align })}
                  active={textData?.align === align}
                  variant="ghost"
                  className="w-8 h-7 !rounded-lg text-[10px]"
                >
                  {align === "left" && <AlignLeft size={13} />}
                  {align === "center" && <AlignCenter size={13} />}
                  {align === "right" && <AlignRight size={13} />}
                </FancyButton>
              ))}
            </div>
          </div>

          {/* Text Style (B, I, U, S) */}
          <div className="flex flex-col gap-1.5">
            <span className="text-[8px] font-bold text-[var(--text-muted)] uppercase tracking-tight">
              Style
            </span>
            <div className="flex items-center gap-1">
              {/* Bold Button */}
              <FancyButton
                iconOnly
                shape="rect"
                onClick={() =>
                  updateTextData({ fontWeight: textData?.fontWeight === 700 ? 400 : 700 })
                }
                active={textData?.fontWeight === 700}
                variant="ghost"
                className="w-8 h-7 !rounded-lg text-[10px]"
              >
                B
              </FancyButton>

              {/* Italic Button */}
              <FancyButton
                iconOnly
                shape="rect"
                onClick={() => updateTextData({ italic: !textData?.italic })}
                active={!!textData?.italic}
                variant="ghost"
                className="w-8 h-7 !rounded-lg text-[10px] italic font-serif"
              >
                I
              </FancyButton>

              {/* Underline Button */}
              <FancyButton
                iconOnly
                shape="rect"
                onClick={() => updateTextData({ underline: !textData?.underline })}
                active={!!textData?.underline}
                variant="ghost"
                className="w-8 h-7 !rounded-lg text-[10px] underline"
              >
                U
              </FancyButton>

              {/* Strikethrough Button */}
              <FancyButton
                iconOnly
                shape="rect"
                onClick={() => updateTextData({ strikethrough: !textData?.strikethrough })}
                active={!!textData?.strikethrough}
                variant="ghost"
                className="w-8 h-7 !rounded-lg text-[10px] line-through"
              >
                S
              </FancyButton>
            </div>
          </div>
        </div>
      </div>

      {/* Layout Card */}
      <div className="flex flex-col gap-2 p-1">
        <div className="flex items-center gap-2 px-1 mt-1">
          <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight w-16 shrink-0">
            Line Height
          </span>
          <FancySvgSlider
            className="flex-1 min-w-0"
            value={lineHeight}
            min={LINE_HEIGHT_MIN}
            max={LINE_HEIGHT_MAX}
            step={0.1}
            precision={1}
            slim
            withInput
            inputWidthClassName="w-10"
            accentColor="#6366f1"
            ariaLabel="Line height"
            onChange={(val) => {
              latestLineHeightRef.current = val;
              updateTextDataLive({ lineHeight: val });
            }}
            onDragEnd={() => {
              // Commit undoable snapshot on release (generates independent undo point in non-editing state)
              updateTextData({ lineHeight: latestLineHeightRef.current });
            }}
            onFieldCommit={(val) => {
              const clamped = Math.max(LINE_HEIGHT_MIN, Math.min(LINE_HEIGHT_MAX, val));
              latestLineHeightRef.current = clamped;
              updateTextData({ lineHeight: clamped });
            }}
          />
        </div>

        {/* Letter Spacing (canvas-local px, -5..30) */}
        <div className="flex items-center gap-2 px-1">
          <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight w-16 shrink-0">
            Spacing
          </span>
          <FancySvgSlider
            className="flex-1 min-w-0"
            value={letterSpacing}
            min={LETTER_SPACING_MIN}
            max={LETTER_SPACING_MAX}
            step={0.5}
            precision={1}
            slim
            withInput
            inputWidthClassName="w-10"
            accentColor="#6366f1"
            ariaLabel="Letter spacing"
            onChange={(val) => {
              latestSpacingRef.current = val;
              updateTextDataLive({ letterSpacing: val });
            }}
            onDragEnd={() => {
              // Commit undoable snapshot on release (generates independent undo point in non-editing state)
              updateTextData({ letterSpacing: latestSpacingRef.current });
            }}
            onFieldCommit={(val) => {
              const clamped = Math.max(LETTER_SPACING_MIN, Math.min(LETTER_SPACING_MAX, val));
              latestSpacingRef.current = clamped;
              updateTextData({ letterSpacing: clamped });
            }}
          />
        </div>

        {/* Vertical Align: content block position inside a fixed-size box */}
        {textData?.boxMode === "fixed" && (
          <div className="flex items-center gap-2 px-1">
            <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight w-16">
              V-Align
            </span>
            <div className="flex items-center gap-1">
              {(["top", "middle", "bottom"] as const).map((va) => (
                <FancyButton
                  iconOnly
                  shape="rect"
                  key={va}
                  onClick={() => updateTextData({ verticalAlign: va })}
                  active={(textData?.verticalAlign || "top") === va}
                  variant="ghost"
                  className="w-8 h-7 !rounded-lg text-[10px]"
                >
                  {va === "top" && <AlignStartVertical size={13} />}
                  {va === "middle" && <AlignCenterVertical size={13} />}
                  {va === "bottom" && <AlignEndVertical size={13} />}
                </FancyButton>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
});
