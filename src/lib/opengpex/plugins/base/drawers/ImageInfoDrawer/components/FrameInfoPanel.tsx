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
import { Check, ChevronDown, Copy } from "lucide-react";
import ActionButton from "@opengpex/editor/widgets/ActionButton";

import type { ImageMetadata } from "@opengpex/editor/core/files";
import { isComfyUiWorkflow } from "@opengpex/editor/core/files";
import { useEditorServices, useVolatileInteraction } from "@opengpex/editor/core/context";
import type { Frame } from "@opengpex/editor/core/types";

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Format colorSpace slug into human-readable label */
function formatColorSpace(cs: string): string {
  const map: Record<string, string> = {
    'srgb': 'sRGB',
    'adobe-rgb': 'Adobe RGB (1998)',
    'display-p3': 'Display P3',
    'prophoto-rgb': 'ProPhoto RGB',
    'cmyk': 'CMYK',
    'grayscale': 'Grayscale',
  };
  return map[cs] || cs;
}

interface MetadataRow {
  label: string;
  /** Falsy values (null/undefined) filter the row out; `"__comfyui__"` renders the workflow JSON download link. */
  value: string | null | undefined;
}

/**
 * buildMetadataItems: maps image metadata onto the expandable detail rows.
 * Pure data shaping — the renderer filters out rows with a null value.
 */
function buildMetadataItems(meta: ImageMetadata | undefined): {
  items: MetadataRow[];
  comfyWorkflowJson: string | undefined;
  /** One-line exposure summary shown on the collapsed metadata header. */
  settings: string;
  /** Gates the "ICC" chip on the collapsed header. */
  hasIccProfile: boolean;
  /** Gates the "{bitDepth}-bit" chip on the collapsed header. */
  hasHighBitDepth: boolean;
} {
  const hasIccProfile = !!meta?.raw?.icc;
  const hasHighBitDepth = (meta?.bitDepth ?? 8) > 8;
  const comfyWorkflowJson = isComfyUiWorkflow(meta);

  const formatDate = (isoStr: string | undefined | null) => {
    if (!isoStr) return null;
    const d = new Date(isoStr);
    return isNaN(d.getTime()) ? null : d.toLocaleString();
  };

  const settings = [
    meta?.capture?.fNumber ? `ƒ/${parseFloat(meta.capture.fNumber.toFixed(1))}` : null,
    meta?.capture?.exposureTime
      ? `1/${Math.round(1 / meta.capture.exposureTime)}s`
      : null,
    meta?.capture?.iso ? `ISO${meta.capture.iso}` : null,
    meta?.capture?.focalLength ? `${parseFloat(meta.capture.focalLength.toFixed(2))}mm` : null,
  ].filter(Boolean).join(" • ");

  const items: MetadataRow[] = [
    { label: "Camera", value: meta?.camera?.make || meta?.camera?.model
      ? `${meta.camera.make || ""}${meta.camera.model ? " " + meta.camera.model : ""}`.trim()
      : null },
    {
      label: "Lens",
      value: meta?.camera?.lensMake || meta?.camera?.lensModel
        ? `${meta.camera.lensMake || ""} ${meta.camera.lensModel || ""}`.trim()
        : meta?.camera?.lensModel,
    },
    {
      label: "Aperture",
      value: meta?.capture?.fNumber ? `ƒ/${parseFloat(meta.capture.fNumber.toFixed(1))}` : null,
    },
    {
      label: "Shutter Speed",
      value: meta?.capture?.exposureTime
        ? `1/${Math.round(1 / meta.capture.exposureTime)}s`
        : null,
    },
    {
      label: "ISO",
      value: meta?.capture?.iso ? `ISO ${meta.capture.iso}` : null,
    },
    {
      label: "Focal Length",
      value: meta?.capture?.focalLength ? `${parseFloat(meta.capture.focalLength.toFixed(2))}mm` : null,
    },
    { label: "White Balance", value: meta?.capture?.whiteBalance },
    {
      label: "Original Date",
      value: formatDate(meta?.dates?.created),
    },
    {
      // EXIF DateTime or PNG tIME — the only date a synthesized document
      // (New Document writes tIME, no EXIF) carries.
      label: "Modified Date",
      value: formatDate(meta?.dates?.modified),
    },
    {
      // Non-default gamuts only: the default sRGB is not a fact worth a row
      // (it would open a one-row section on every bare EXIF-less JPEG).
      label: "Color Space",
      value: meta?.colorSpace && meta.colorSpace !== 'srgb' && meta.colorSpace !== 'unknown'
        ? formatColorSpace(meta.colorSpace)
        : null,
    },
    {
      label: "ICC Profile",
      value: hasIccProfile ? (meta!.raw.icc!.name || "Embedded") : null,
    },
    { label: "Software", value: meta?.camera?.software },
    // HDR transfer characteristic (PQ / HLG) — the seam the ingest HDR lanes
    // record; there is no EXIF equivalent for it.
    {
      label: "Transfer",
      value: meta?.raw?.transfer === "pq"
        ? "PQ (HDR)"
        : meta?.raw?.transfer === "hlg"
          ? "HLG (HDR)"
          : null,
    },
    ...(comfyWorkflowJson ? [{ label: "Produced by", value: "__comfyui__" }] : []),
  ].filter((item) => !!item.value);

  return { items, comfyWorkflowJson, settings, hasIccProfile, hasHighBitDepth };
}

// ─── Layer Dimension Card ───────────────────────────────────────────────────

/**
 * useHoverTargetLayerInfo: resolves the layer the dimension card describes
 * (the hovered layer, falling back to the active one) and derives the display
 * statistics for it: pixel dimensions, the up/down-resolution verdict against
 * the frame base size, and the layer's own bit depth.
 *
 * The volatile hoveredLayerId subscription lives in this hook rather than in
 * the drawer container because this leaf is the only hover consumer in the
 * drawer: a row crossing in the LayersDrawer re-renders the card alone
 * instead of the full ImageInfo subtree.
 */
function useHoverTargetLayerInfo(activeFrame: Frame, baseW: number, baseH: number) {
  const { assets } = useEditorServices();
  const hoveredLayerId = useVolatileInteraction('hoveredLayerId');

  const targetLayerId = hoveredLayerId || activeFrame.activeLayerId;
  const targetLayer = targetLayerId ? activeFrame.layers.byId[targetLayerId] : undefined;
  const layerDim = targetLayer?.visibleShape?.rect || targetLayer?.bounding || { w: 0, h: 0 };
  const isHighRes = layerDim.w * layerDim.h > baseW * baseH * 1.2;
  const isUpScaled = layerDim.w * layerDim.h < baseW * baseH * 0.8;
  // Non-image layers (vector / text / color / group) render live from geometry
  // or act as containers — show the layer type directly instead of querying
  // asset bit depth. Only image layers carry committed pixel assets; ignore
  // the built-in transparent placeholder if an image layer is still blank.
  let chipLabel: string | undefined;
  if (targetLayer) {
    if (targetLayer.type !== 'image') {
      chipLabel = targetLayer.type;
    } else if (targetLayer.assetId && targetLayer.assetId !== 'asset-transparent-pixel') {
      const bitDepth = assets.getPooled(targetLayer.assetId)?.bitDepth;
      if (bitDepth != null) chipLabel = `${bitDepth}-bit`;
    }
  }
  return { hoveredLayerId, layerDim, isHighRes, isUpScaled, chipLabel };
}

/**
 * LayerDimensionCard: the hovered/active layer dimension readout (right cell
 * of the dimensions grid). Pure render leaf — all data resolution and
 * derivation lives in useHoverTargetLayerInfo above.
 */
const LayerDimensionCard = React.memo(function LayerDimensionCard({
  activeFrame,
  baseW,
  baseH,
}: {
  activeFrame: Frame;
  baseW: number;
  baseH: number;
}) {
  const { hoveredLayerId, layerDim, isHighRes, isUpScaled, chipLabel } =
    useHoverTargetLayerInfo(activeFrame, baseW, baseH);

  return (
    <div className="flex flex-col bg-[var(--bg-stage)] px-2.5 pt-1.5 pb-2 rounded-xl border border-[var(--border-subtle)]">
      <div className="flex justify-between items-center h-3.5 mb-0.5">
        <span className="text-[8px] font-black text-[var(--text-muted)] uppercase tracking-tight leading-none">
          {hoveredLayerId ? "Hovered Layer" : "Active Layer"}
        </span>
        {chipLabel && (
          <span className="text-[8px] font-bold text-[var(--text-muted)] bg-[var(--bg-stage)] px-1.5 py-0 rounded shadow-sm border border-[var(--border-subtle)] leading-none">
            {chipLabel}
          </span>
        )}
      </div>
      <span
        className={`text-[10px] font-bold tabular-nums uppercase ${isHighRes ? "text-emerald-500" : isUpScaled ? "text-rose-500" : "text-[var(--text-main)]"}`}
      >
        {Math.round(layerDim.w)} × {Math.round(layerDim.h)}
      </span>
    </div>
  );
});

// ─── Canvas Dimension Card ──────────────────────────────────────────────────

/**
 * CanvasDimensionCard: the left cell of the dimensions grid — the canvas (or
 * clip selection) base size. Presentational twin of LayerDimensionCard, so
 * the grid composes two symmetric cards.
 */
const CanvasDimensionCard = React.memo(function CanvasDimensionCard({
  isClipMode,
  baseW,
  baseH,
  angleDeg,
}: {
  isClipMode: boolean;
  baseW: number;
  baseH: number;
  angleDeg: number;
}) {
  // Tilt annotation: a tilted selection's dims only make sense together
  // with the angle they were measured at. Axis-aligned (0°) shows none.
  const shownDeg = Math.round(angleDeg * 10) / 10;
  const angleLabel = shownDeg !== 0 ? ` @ ${shownDeg}°` : '';
  return (
    <div className="flex flex-col bg-[var(--bg-stage)] px-2.5 pt-1.5 pb-2 rounded-xl border border-[var(--border-subtle)]">
      <div className="flex justify-between items-center h-3.5 mb-0.5">
        <span className="text-[8px] font-black text-[var(--text-muted)] uppercase tracking-tight leading-none">
          {isClipMode ? "Selection" : "Canvas"}
        </span>
      </div>
      <span className="text-[10px] font-bold text-[var(--text-main)] tabular-nums uppercase">
        {baseW} × {baseH}{angleLabel}
      </span>
    </div>
  );
});

// ─── Source File Card ───────────────────────────────────────────────────────

/**
 * SourceFileCard: the source-file readout card — filename with copy button,
 * format/DPI/size badges, and the expandable metadata section.
 *
 * Interactive chips (RAW style toggle, HDR toggle) are composed inline here
 * on purpose: they are part of this card's own header row, and both carry
 * non-obvious a11y contracts documented at their JSX.
 *
 * State is intentionally local: `copied` is the copy-button flash and
 * `isMetaExpanded` the section toggle — neither has any consumer above the
 * card, so no state is lifted.
 */
const SourceFileCard = React.memo(function SourceFileCard({
  fileName,
  fileFormat,
  dpi,
  fileSize,
  meta,
  rawStyleAvailable,
  rawStyleEnabled,
  onRawStyleToggle,
  hdrAvailable,
  hdrEnabled,
  onHdrToggle,
}: {
  fileName: string;
  fileFormat: string;
  dpi: number;
  fileSize: string;
  meta: ImageMetadata | undefined;
  rawStyleAvailable: boolean;
  rawStyleEnabled: boolean;
  onRawStyleToggle: (on: boolean) => void;
  hdrAvailable: boolean;
  hdrEnabled: boolean;
  onHdrToggle: (on: boolean) => void;
}) {
  const [copied, setCopied] = React.useState(false);
  const [isMetaExpanded, setIsMetaExpanded] = React.useState(false);

  const { items: detailedItems, comfyWorkflowJson, settings, hasIccProfile, hasHighBitDepth } =
    buildMetadataItems(meta);

  return (
    <div className="flex flex-col bg-[var(--bg-stage)] px-2.5 pt-1.5 pb-2 rounded-xl border border-[var(--border-subtle)]">
      {/* Header: label + badges */}
      <div className="flex justify-between items-center mb-1">
        <div className="flex items-center gap-2">
          <span className="text-[8px] font-black text-[var(--text-muted)] uppercase tracking-tight">
            Source File
          </span>
          <ActionButton
            onClick={() => {
              navigator.clipboard.writeText(fileName).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 2000);
              });
            }}
            variant="glass"
            size="sm"
            icon={copied ? <Check size={10} className="text-emerald-500" /> : <Copy size={10} />}
            tooltip="Copy filename"
          />
        </div>
        <div className="flex items-center gap-1">
          {/* The format badge doubles as the RAW style toggle: only a
              decoded-scene-linear RAW has the style preset to switch, so on
              other formats it renders as the plain static badge. When the
              file is a RAW, clicking swaps the render filter (never pixel
              data); amber marks the vivid preset as on. */}
          {rawStyleAvailable ? (
            <span
              role="button"
              tabIndex={0}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => onRawStyleToggle(!rawStyleEnabled)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onRawStyleToggle(!rawStyleEnabled);
                }
              }}
              title={rawStyleEnabled
                ? "RAW style preset on — click for the neutral baseline"
                : "RAW style preset off — click for the vivid out-of-box look"}
              aria-pressed={rawStyleEnabled}
              className={`cursor-pointer select-none outline-none focus:outline-none text-[8px] font-bold px-1.5 py-0.5 rounded shadow-sm border uppercase transition-colors ${
                rawStyleEnabled
                  ? "text-amber-700 dark:text-amber-300 bg-amber-500/20 border-amber-500/50"
                  : "text-[var(--text-muted)] bg-[var(--bg-stage)] border-[var(--border-subtle)] hover:opacity-80"
              }`}
            >
              {fileFormat}
            </span>
          ) : (
            <span className="text-[8px] font-bold text-[var(--text-muted)] bg-[var(--bg-stage)] px-1.5 py-0.5 rounded shadow-sm border border-[var(--border-subtle)] uppercase">
              {fileFormat}
            </span>
          )}
          <span className="text-[8px] font-bold text-[var(--text-muted)] bg-[var(--bg-stage)] px-1.5 py-0.5 rounded shadow-sm border border-[var(--border-subtle)] uppercase">
            {dpi} DPI
          </span>
          <span className="text-[8px] font-bold text-[var(--text-muted)] bg-[var(--bg-stage)] px-1.5 py-0.5 rounded shadow-sm border border-[var(--border-subtle)] uppercase">
            {fileSize}
          </span>
        </div>
      </div>

      {/* Filename */}
      <span
        className="text-[11px] font-black text-[var(--text-main)] truncate tracking-tight pt-0.5 pb-1"
        title={fileName}
      >
        {fileName}
      </span>

      {/* Metadata section (clickable to expand). The gate is the rows
          themselves — a preview heuristic here can only drift from what the
          rows actually render (it already did: bit-depth-only files hidden
          by an empty-row check, HDR files stranded without EXIF). */}
      {detailedItems.length > 0 && (
        <>
          <button
            onClick={() => setIsMetaExpanded(!isMetaExpanded)}
            onMouseDown={(e) => e.preventDefault()}
            className="w-full flex items-center justify-between mt-1 pt-1.5 border-t border-[var(--border-subtle)] dark:border-white/10 hover:opacity-80 transition-opacity text-left select-none"
          >
            <div className="flex flex-col pr-2 overflow-hidden">
              <div className="flex items-center gap-1.5 mb-1">
                <span className="text-[8px] font-black text-[var(--text-muted)] uppercase tracking-tight">
                  Metadata
                </span>
                {hasIccProfile && (
                  <span className="text-[7px] font-bold text-emerald-600 dark:text-emerald-400 bg-emerald-500/10 px-1 py-0.5 rounded border border-emerald-500/20 uppercase leading-none">
                    ICC
                  </span>
                )}
                {hasHighBitDepth && (
                  <span className="text-[7px] font-bold text-emerald-600 dark:text-emerald-400 bg-emerald-500/10 px-1 py-0.5 rounded border border-emerald-500/20 uppercase leading-none">
                    {meta!.bitDepth}-bit
                  </span>
                )}
                {hdrAvailable && (
                  // span[role=button], NOT <button>: this chip lives inside
                  // the metadata expand <button> — HTML forbids nested
                  // buttons (React hydration error), and stopPropagation
                  // keeps the toggle from also expanding/collapsing the
                  // metadata section.
                  <span
                    role="button"
                    tabIndex={0}
                    // Mouse clicks must not move keyboard focus here: the
                    // canvas owns Space (temporary pan), and a focused chip
                    // would swallow it (its own Space handler toggles).
                    // Keyboard Tab focus still works — that is deliberate.
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={(e) => {
                      e.stopPropagation();
                      e.preventDefault();
                      onHdrToggle(!hdrEnabled);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.stopPropagation();
                        e.preventDefault();
                        onHdrToggle(!hdrEnabled);
                      }
                    }}
                    title={hdrEnabled
                      ? "HDR presentation on — click to clamp to SDR white"
                      : "HDR presentation off — click to enable extended range"}
                    aria-pressed={hdrEnabled}
                    className={`cursor-pointer select-none outline-none focus:outline-none flex items-center gap-1 text-[7px] font-bold uppercase leading-none px-1 py-0.5 rounded border transition-colors ${
                      hdrEnabled
                        ? "text-violet-700 dark:text-violet-300 bg-violet-500/20 border-violet-500/50"
                        : "text-[var(--text-muted)] bg-[var(--bg-stage)] border-[var(--border-subtle)] opacity-60 hover:opacity-100"
                    }`}
                  >
                    {/* State dot: the 7px chip alone reads identically on/off
                        at a glance — the LED makes the toggle state legible. */}
                    <span
                      className={`w-1 h-1 rounded-full shrink-0 ${
                        hdrEnabled ? "bg-violet-500" : "bg-current opacity-50"
                      }`}
                    />
                    HDR
                  </span>
                )}
              </div>
              <span className="text-[10px] font-black text-[var(--text-main)] truncate">
                {settings || "No exposure data"}
              </span>
            </div>
            <ChevronDown
              size={12}
              className={`text-[var(--text-muted)] shrink-0 transition-transform duration-300 ${isMetaExpanded ? "rotate-180" : ""}`}
            />
          </button>

          {/* Expanded metadata details */}
          {isMetaExpanded && (
            <div className="flex flex-col gap-1.5 mt-1.5 pt-1.5 border-t border-[var(--border-subtle)] dark:border-white/10 animate-in fade-in slide-in-from-top-1 duration-200">
              {detailedItems.map((item, i) => (
                <div
                  key={i}
                  className="flex justify-between items-center gap-2"
                >
                  <span className="text-[8px] font-bold text-[var(--text-muted)] uppercase tracking-wider shrink-0">
                    {item.label}
                  </span>
                  {item.value === "__comfyui__" ? (
                    <span className="text-[9px] font-semibold text-[var(--text-main)]">
                      ComfyUI / <button
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          const blob = new Blob([comfyWorkflowJson!], { type: 'application/json' });
                          const url = URL.createObjectURL(blob);
                          const a = document.createElement('a');
                          a.href = url;
                          a.download = `${fileName.replace(/\.[^.]+$/, '')}_workflow.json`;
                          a.click();
                          URL.revokeObjectURL(url);
                        }}
                        className="underline underline-offset-2 hover:opacity-70 transition-opacity"
                        title="Download ComfyUI workflow JSON"
                      >Get JSON</button>
                    </span>
                  ) : (
                    <span className="text-[9px] font-semibold text-[var(--text-main)] text-right break-words">
                      {String(item.value)}
                    </span>
                  )}
                </div>
              ))}

            </div>
          )}
        </>
      )}

    </div>
  );
});

// ─── Component ──────────────────────────────────────────────────────────────

interface FrameInfoPanelProps {
  /** Active frame record (passed down to the layer dimension card) */
  activeFrame: Frame;
  /** Source file name */
  fileName: string;
  /** Format label (e.g. "PNG", "JPEG") */
  fileFormat: string;
  /** Human-readable file size */
  fileSize: string;
  /** Document DPI */
  dpi: number;
  /** Whether clip/selection mode is active */
  isClipMode: boolean;
  /** Canvas or clip box width */
  baseW: number;
  /** Canvas or clip box height */
  baseH: number;
  /** Rotation of the rectangular selection in degrees (0 = axis-aligned). */
  selectionAngle: number;
  /** Image metadata (EXIF, ICC, color space etc.) */
  imageMetadata?: ImageMetadata;
  /**
   * Whether the source file carries HDR (gain map / PQ·HLG transfer). Gates the
   * HDR badge and the per-document HDR presentation toggle — an SDR document
   * stays toggle-free (the switch would be visually inert on it).
   */
  hdrAvailable: boolean;
  /** Effective HDR presentation state (frame switch; defaults OFF — user opt-in). */
  hdrEnabled: boolean;
  /** Toggle handler — writes `frame.hdrRender`, the render filter (never pixel data). */
  onHdrToggle: (on: boolean) => void;
  /** Whether the source is a decoded scene-linear RAW (gates the format-badge style toggle). */
  rawStyleAvailable: boolean;
  /** Effective RAW style preset state (frame switch; defaults ON — the out-of-box look). */
  rawStyleEnabled: boolean;
  /** Toggle handler — writes `frame.rawStyle`, the render filter (never pixel data). */
  onRawStyleToggle: (on: boolean) => void;
}

export const FrameInfoPanel = React.memo(function FrameInfoPanel({
  activeFrame,
  fileName,
  fileFormat,
  fileSize,
  dpi,
  isClipMode,
  baseW,
  baseH,
  selectionAngle,
  imageMetadata,
  hdrAvailable,
  hdrEnabled,
  onHdrToggle,
  rawStyleAvailable,
  rawStyleEnabled,
  onRawStyleToggle,
}: FrameInfoPanelProps) {
  return (
    <div className="space-y-2">
      <SourceFileCard
        fileName={fileName}
        fileFormat={fileFormat}
        dpi={dpi}
        fileSize={fileSize}
        meta={imageMetadata}
        rawStyleAvailable={rawStyleAvailable}
        rawStyleEnabled={rawStyleEnabled}
        onRawStyleToggle={onRawStyleToggle}
        hdrAvailable={hdrAvailable}
        hdrEnabled={hdrEnabled}
        onHdrToggle={onHdrToggle}
      />

      {/* Canvas / Layer Dimensions Grid — the two cards share one geometry:
          fixed-height header row (so the layer card's badge cannot inflate
          only one card's interior) + tightened vertical padding. */}
      <div className="grid grid-cols-2 gap-2">
        <CanvasDimensionCard isClipMode={isClipMode} baseW={baseW} baseH={baseH} angleDeg={selectionAngle} />
        <LayerDimensionCard activeFrame={activeFrame} baseW={baseW} baseH={baseH} />
      </div>
    </div>
  );
});
