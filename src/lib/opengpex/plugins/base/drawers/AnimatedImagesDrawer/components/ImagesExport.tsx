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

import React, { useState } from "react";
import { Download, RefreshCw } from "lucide-react";
import FancyButton from "@opengpex/editor/widgets/FancyButton";
import ActionButton from "@opengpex/editor/widgets/ActionButton";
import { ParamSliderRow, type ResolvedNumericParamSpec } from "@opengpex/editor/core/helpers/param-engine";
import type { CommandInstance } from "@opengpex/editor/core/types";
import type { AnimatedImagesConfig } from "../protocols";
import type { AnimatedImageSequence } from "../sequence";

/**
 * The FPS override slider spec: 0–30 fps, integer steps. min = 0 is the AUTO
 * channel — dragging all the way down releases back to per-frame playback
 * (the readout says "Auto"); the file's original frame rate rides the track
 * as the reference tick.
 */
const FPS_OVERRIDE_SPEC: ResolvedNumericParamSpec = {
   kind: 'numeric',
   key: 'fpsOverride',
   label: 'FPS',
   ariaLabel: 'Frame rate override',
   disabled: false,
   sliderMin: 0,
   sliderMax: 30,
   sliderStep: 1,
   numericField: false,
};

interface ImagesExportProps {
   config: AnimatedImagesConfig;
   updateConfig: (cfg: Partial<AnimatedImagesConfig>) => void;
   exportCmd?: CommandInstance;
   sequence: AnimatedImageSequence | null;
   /** The FILE's original frame rate (derived from the imported per-frame
    * delays): rendered as the reference tick on the FPS track. Shown in Auto
    * too — it annotates the file, not the current override. */
   sourceFps?: number;
   onRecalculateFps?: () => void;
}

/**
 * ImagesExport: Export panel for animated sequences.
 *
 * Provides format selection, loop count, and frame rate override controls.
 */
export const ImagesExport = React.memo(function ImagesExport({
   config,
   updateConfig,
   exportCmd,
   sequence,
   sourceFps,
   onRecalculateFps,
}: ImagesExportProps) {
   const [isProcessing, setIsProcessing] = useState(false);

   if (!sequence) return null;

   const handleExport = async () => {
      setIsProcessing(true);
      try {
         await exportCmd?.execute();
      } finally {
         setIsProcessing(false);
      }
   };

   const totalDurationSec = (sequence.totalDuration / 1000).toFixed(1);
   const avgFps = sequence.totalFrames > 0
      ? Math.round(sequence.totalFrames / (sequence.totalDuration / 1000))
      : 0;
   // The file's average per-frame hold time (ms) — a static file fact, in
   // the same family as the frames/duration/~fps figures on this row.
   const avgMs = sequence.totalFrames > 0
      ? Math.round(sequence.totalDuration / sequence.totalFrames)
      : 0;

   // mt-1 hugs the playback controls above; pt-2 keeps the gap between the
   // divider and the export content. The divider uses --border-subtle in
   // light mode but switches to --border-light in dark mode: the subtle
   // token is the INSET-border color (#181818 on the #2b2b2b panel —
   // near-black), which reads as a rendering glitch for a separator;
   // border-light (#424242) is the visible gray.
   return (
      <div className="mt-1 pt-2 border-t border-[var(--border-subtle)] dark:border-[var(--border-light)] space-y-2.5">
         {/* Info row */}
         <div className="flex items-center gap-3 text-[10px] text-[var(--text-muted)]">
            <span className="tabular-nums">{sequence.totalFrames} frames</span>
            <span className="tabular-nums">{totalDurationSec}s</span>
            <span className="tabular-nums">~{avgFps} fps</span>
            <span className="tabular-nums">· {avgMs}ms</span>
         </div>

         {/* Frame rate override — the same slider component the brush and
             retouch panels use. 0 = Auto (drag all the way down to hand
             playback back to the per-frame delays); the file's original
             frame rate rides the track as the reference tick. liveBuffer
             keeps the drag display-only; the config receives exactly ONE
             write per gesture, on release. rowClassName="contents" dissolves
             the row wrapper into this flex line so the label, slider and
             readouts sit on one baseline. */}
         <div className="flex items-center gap-2 px-1">
            <ParamSliderRow
               spec={FPS_OVERRIDE_SPEC}
               value={config.frameRateOverride}
               onChange={(v) => updateConfig({ frameRateOverride: v })}
               ghostValue={sourceFps}
               accentColor="#10b981"
               rowClassName="contents"
               valueBoxClassName="hidden"
            />
            {/* FPS override readout: 0 is the Auto sentinel (per-frame delays
                drive playback), not a broken value — say so instead of
                rendering a bare zero below the slider's min=1 domain. */}
            <span
               data-testid="fps-override-readout"
               title="0 = Auto: per-frame delays drive playback"
               className="text-[10px] font-black w-auto min-w-6 text-right tabular-nums text-[var(--text-muted)]"
            >
               {config.frameRateOverride === 0 ? 'Auto' : config.frameRateOverride}
            </span>
            {onRecalculateFps && (
               <ActionButton
                  onClick={onRecalculateFps}
                  icon={<RefreshCw size={10} />}
                  tooltip="Recalculate FPS from frame delays"
                  variant="glass"
                  size="sm"
                  className="text-[var(--text-muted)] hover:text-teal-400 shrink-0"
               />
            )}
         </div>

         {/* Export button row */}
         <div className="flex gap-2 pt-1">
             <FancyButton
                disabled={true}
                variant="zinc"
                subtle={true}
                size="xs"
                className="w-16"
             >
                GIF
             </FancyButton>
             <FancyButton
                onClick={handleExport}
                disabled={isProcessing}
                loading={isProcessing}
                variant="green"
                size="xs"
                className="flex-1"
             >
               {!isProcessing && <Download size={12} className="text-white/80" />}
               <span className="uppercase">
                  {isProcessing ? "Encoding..." : "Export Animation"}
               </span>
            </FancyButton>
         </div>
      </div>
   );
});
