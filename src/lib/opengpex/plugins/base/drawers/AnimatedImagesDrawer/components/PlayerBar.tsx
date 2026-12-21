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

import React, { useCallback } from "react";
import { Play, Pause, Square, SkipBack, SkipForward, Repeat } from "lucide-react";
import ActionButton from "@opengpex/editor/widgets/ActionButton";
import type { AnimatedImagesPlayerState, AnimatedImagesPlayerActions } from "../hooks";
import { TimelineStrip } from "./TimelineStrip";

interface AnimatedImagesPlayerBarProps {
   state: AnimatedImagesPlayerState;
   actions: AnimatedImagesPlayerActions;
}

/**
 * PlayerBar: Animation playback controls.
 *
 * Renders Play/Pause/Stop/Prev/Next buttons above a thumbnail film-strip
 * timeline (TimelineStrip) that scrubs per frame and hosts the per-frame
 * delay editor. Format-agnostic — works with any animation sequence type.
 */
export const PlayerBar = React.memo(function PlayerBar({ state, actions }: AnimatedImagesPlayerBarProps) {
   const { currentIndex, isPlaying, loopEnabled, totalFrames, sequence } = state;

   const onPreviewSeek = useCallback(
      (index: number) => actions.seekTo(index, { select: false }),
      [actions],
   );
   const onCommitSeek = useCallback((index: number) => actions.seekTo(index), [actions]);

   if (!sequence) return null;

   return (
      <div className="space-y-2">
         <div className="flex items-center gap-1.5">
            <div className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse-lite shrink-0" />
            <span className="text-[8px] font-black text-[var(--text-muted)] uppercase tracking-widest">
               {sequence.type.toUpperCase()} Animation
            </span>
            <span className="text-[9px] font-bold text-[var(--text-muted)] tabular-nums ml-auto">
               {currentIndex + 1} / {totalFrames}
            </span>
         </div>

         {/* Thumbnail film strip — scrub + centered follow + progress bar */}
         <TimelineStrip
            layers={sequence.layers}
            currentIndex={currentIndex}
            isPlaying={isPlaying}
            onPreviewSeek={onPreviewSeek}
            onCommitSeek={onCommitSeek}
         />

         {/* Controls — pt-2 adds real breathing room under the film strip
             (margin-top would be swallowed by the root space-y-2: same
             property, same value → visually zero change). */}
         <div className="pt-2 flex items-center justify-center gap-1 relative">
            <ActionButton
               onClick={actions.prevFrame}
               disabled={isPlaying}
               icon={<SkipBack size={12} />}
               tooltip="Previous Frame"
               variant="glass"
               size="sm"
               className="text-[var(--text-muted)] hover:text-[var(--text-main)]"
            />

            {isPlaying ? (
               <ActionButton
                  onClick={actions.pause}
                  icon={<Pause size={14} />}
                  tooltip="Pause"
                  variant="glass"
                  size="sm"
                  className="text-amber-500 hover:text-amber-400"
               />
            ) : (
               <ActionButton
                  onClick={actions.play}
                  icon={<Play size={14} />}
                  tooltip="Play"
                  variant="glass"
                  size="sm"
                  className="text-emerald-500 hover:text-emerald-400"
               />
            )}

            <ActionButton
               onClick={actions.stop}
               disabled={!isPlaying && currentIndex === 0}
               icon={<Square size={12} />}
               tooltip="Stop (Reset)"
               variant="glass"
               size="sm"
               className="text-[var(--text-muted)] hover:text-rose-500"
            />

            <ActionButton
               onClick={actions.nextFrame}
               disabled={isPlaying}
               icon={<SkipForward size={12} />}
               tooltip="Next Frame"
               variant="glass"
               size="sm"
               className="text-[var(--text-muted)] hover:text-[var(--text-main)]"
            />


            {/* Loop toggle — right-aligned */}
            <ActionButton
               onClick={actions.toggleLoop}
               icon={<Repeat size={11} />}
               tooltip={loopEnabled ? "Loop: ON" : "Loop: OFF"}
               variant="glass"
               size="sm"
               className={`absolute right-0 ${loopEnabled ? 'text-teal-400' : 'text-[var(--text-muted)] opacity-40'}`}
            />
         </div>
      </div>
   );
});
