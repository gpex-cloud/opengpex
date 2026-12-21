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

import React, { useCallback, useEffect, useRef } from "react";
import type { Layer } from "@opengpex/editor/core/types";
import ImageAsset from "@opengpex/editor/widgets/ImageAsset";

/** Thumbnail height inside a cell (px) — the CSS `h-7` anchor. Cell WIDTH is
 * content-driven: every frame of a sequence shares the GIF's logical canvas,
 * so cells preserve the frame's native aspect ratio (a 16:9 frame renders
 * 16:9, a vertical phone frame stays a slim column — never cropped square). */
export const CELL_THUMB_HEIGHT_PX = 28;
/** Floor for the content-driven cell width (px): keeps the frame number and
 * delay label readable when a very tall frame would shrink the thumbnail
 * below the text's natural width (the image then centers between margins). */
export const MIN_CELL_WIDTH_PX = 44;
/** Horizontal gap between cells (px). Each cell's hit zone absorbs the gap
 * that trails it, so the mapping stays exact arithmetic over the stride. */
export const CELL_GAP_PX = 2;

/** Damping factor of the playback follow loop: each animation frame moves
 * the strip this fraction of the remaining distance to the centered target.
 * 0.2 ≈ two-thirds converged in five frames — smooth without lagging. */
const FOLLOW_DAMPING = 0.2;
/** Convergence threshold (px): once this close to the target the loop stops
 * writing scrollLeft entirely (no idle rAF churn). */
const FOLLOW_CONVERGENCE_PX = 1;

/**
 * fallbackCellWidthPx — the measurement-free cell width estimate: scale the
 * first frame's native bounding to the thumbnail height and honor the
 * readability floor. Consumed when the first cell's offsetWidth is not yet
 * measurable (pre-layout, hidden container, jsdom) so hit mapping works
 * before the browser has laid the strip out.
 */
export function fallbackCellWidthPx(bounding?: { w: number; h: number } | null): number {
   if (!bounding || !(bounding.w > 0) || !(bounding.h > 0)) return MIN_CELL_WIDTH_PX;
   return Math.max(MIN_CELL_WIDTH_PX, Math.round(CELL_THUMB_HEIGHT_PX * (bounding.w / bounding.h)));
}

/**
 * centeredScrollLeftFor — the playhead FOLLOW policy (pure; exported for
 * contract tests). The playhead cell glides to the strip's horizontal CENTER
 * and STAYS there while playback walks: every committed frame lands on the
 * same focal point, the way CapCut/album scrubbers behave — no per-edge
 * decision fatigue, and the eyes always know where the playhead will be.
 *
 *   `target = cellCenter − viewportCenter`, clamped to [0, maxScrollLeft].
 *
 * A sequence narrower than the viewport yields maxScrollLeft = 0 → the
 * target is pinned to 0 (zero scroll forever). Only the strip container's
 * own scrollLeft may be driven — never a DOM scrollIntoView, which would
 * scroll ancestor containers too. The caller (a cell ref) must provide
 * offsetLeft/offsetWidth relative to the strip container, so the container
 * must be the cells' offsetParent (positioned) and carry no horizontal
 * padding — both hold by construction (see the strip className).
 */
export function centeredScrollLeftFor(
   cellOffsetLeft: number,
   cellWidth: number,
   viewportWidth: number,
   maxScrollLeft: number,
): number {
   const target = cellOffsetLeft + cellWidth / 2 - viewportWidth / 2;
   return Math.max(0, Math.min(maxScrollLeft, target));
}

/**
 * progressThumbFor — geometry of the hairline progress indicator under the
 * strip (pure; exported for contract tests). The thumb is the VIEWPORT's
 * footprint within the whole scrollable content:
 *
 *   - width = viewportWidth / contentWidth, scaled to the track;
 *   - offset = scrollLeft / maxScrollLeft × trackWidth, clamped so the
 *     thumb's right edge never leaves the track (the proportional formula
 *     alone would overshoot by the thumb's own width at the far end).
 *
 * With no overflow (maxScrollLeft = 0) the caller hides the bar; the
 * return here degenerates to a full-width, zero-offset thumb.
 */
export function progressThumbFor(
   scrollLeft: number,
   viewportWidth: number,
   contentWidth: number,
   trackWidth: number,
): { width: number; offset: number } {
   const maxScroll = Math.max(0, contentWidth - viewportWidth);
   const width = maxScroll > 0 && contentWidth > 0
      ? Math.max(0, Math.min(trackWidth, (viewportWidth / contentWidth) * trackWidth))
      : trackWidth;
   const offset = maxScroll > 0
      ? Math.max(0, Math.min(trackWidth - width, (scrollLeft / maxScroll) * trackWidth))
      : 0;
   return { width, offset };
}

interface FrameCellProps {
   index: number;
   assetId?: string;
   active: boolean;
   cellRefs: React.MutableRefObject<Array<HTMLDivElement | null>>;
}

/**
 * One film-strip cell. Memoized on primitives so a playhead move re-renders
 * exactly two cells (the leaving and the entering one); the ImageAsset inside
 * keeps its element identity, subscription and minted object URL — the frame
 * bitmap never remounts as playback advances.
 *
 * The thumbnail keeps the frame's NATIVE aspect ratio (`h-7 w-auto`, no
 * crop): every frame of a sequence shares the GIF's logical canvas, so all
 * cells of one sequence end up the same width, whatever that aspect is. The
 * readability floor (`min-w-[44px]`) kicks in for very tall frames — the
 * image then centers between the label margins.
 */
const FrameCell = React.memo(function FrameCell({ index, assetId, active, cellRefs }: FrameCellProps) {
   return (
      <div
         ref={(el) => { cellRefs.current[index] = el; }}
         className={`min-w-[44px] shrink-0 rounded-md border flex flex-col items-center justify-center gap-0.5 py-0.5 pointer-events-none select-none ${
            active
               ? "border-teal-400 ring-1 ring-teal-400/50 bg-teal-500/10"
               : "border-[var(--border-subtle)] bg-[var(--bg-stage)] opacity-75"
         }`}
      >
         <ImageAsset
            assetId={assetId}
            draggable={false}
            className="h-7 w-auto"
         />
         <span className="text-[8px] font-black tabular-nums leading-none whitespace-nowrap text-[var(--text-muted)]">
            {index + 1}
         </span>
      </div>
   );
});

interface TimelineStripProps {
   layers: Layer[];
   currentIndex: number;
   /** Live playback flag: selects the damped rAF follow loop (playing) vs
    * one smooth scrollTo per committed change (paused). Piped straight from
    * the player state. */
   isPlaying: boolean;
   /** Preview seek during a scrub drag — never writes the document. */
   onPreviewSeek: (index: number) => void;
   /** Committed seek on pointer-up — seeks AND selects the frame's layer. */
   onCommitSeek: (index: number) => void;
}

/**
 * TimelineStrip: thumbnail film strip (photo-album style) replacing the old
 * hairline progress bar.
 *
 * Pointer protocol (inherited from the scrub bar it replaces): a drag is a
 * live PREVIEW seek — the playhead follows the pointer while zero document
 * writes happen; exactly one commit lands on pointer-up (seek + layer
 * selection). A plain click is the degenerate drag (down → up) and therefore
 * also commits exactly once. The strip container captures the pointer, so a
 * drag keeps tracking even when the pointer leaves the strip or the strip
 * scrolls under it.
 *
 * Playhead follow: committed index changes pursue the viewport-center
 * target. The first positioning for a sequence is instant (entering the
 * drawer must not coast across the whole strip). While PLAYING the pursuit
 * runs as ONE damped rAF loop — native `scrollTo({behavior:'smooth'})` would
 * be cancelled and restarted on every ~100ms frame switch and read as a
 * stutter. While PAUSED each committed change (click / Prev / Next single
 * step) is a single smooth scrollTo. Scrub drags suppress the follow
 * entirely — the pointer is gripping the hit cell, and a gliding strip
 * would fight it hand-over-hand.
 *
 * The hairline progress indicator under the strip is updated by DIRECT DOM
 * writes (ref) from the strip's passive scroll listener and the follow
 * loop's own scrollLeft writes — scroll-rate updates never re-render React.
 *
 * While the playhead frame stays put, nothing here re-renders per pointer
 * move beyond the seek itself: duplicate hits on the same cell are dropped
 * before they reach the seek channel.
 */
export const TimelineStrip = React.memo(function TimelineStrip({
   layers,
   currentIndex,
   isPlaying,
   onPreviewSeek,
   onCommitSeek,
}: TimelineStripProps) {
   const scrollRef = useRef<HTMLDivElement>(null);
   const cellRefs = useRef<Array<HTMLDivElement | null>>([]);
   const scrubbingRef = useRef(false);
   const dragIndexRef = useRef(-1);
   // Which sequence size the INSTANT first positioning has served. On its
   // next change (layer added/removed — practically a new session) the
   // positioning goes instant again instead of coasting across the strip.
   const positionedForRef = useRef<number | null>(null);
   // The last committed index the follow machinery saw: detects a PLAYING
   // backward jump (the loop restart from the last frame back to the first,
   // and any other playing step to an earlier frame) — those must land
   // instantly, not glide backwards across the whole strip.
   const prevFollowIndexRef = useRef<number | null>(null);
   // The scroll position the follow machinery is pursuing (the centered
   // target of the committed playhead). The rAF loop reads it per tick;
   // committed index changes only update it.
   const targetScrollRef = useRef(0);
   const followRafRef = useRef<number | null>(null);
   // Progress indicator nodes — updated by direct style writes, never state.
   const progressBarRef = useRef<HTMLDivElement | null>(null);
   const thumbRef = useRef<HTMLDivElement | null>(null);

   const totalFrames = layers.length;

   const stopFollowLoop = useCallback(() => {
      if (followRafRef.current !== null) {
         cancelAnimationFrame(followRafRef.current);
         followRafRef.current = null;
      }
   }, []);

   /**
    * The playback pursuit loop: one damped step per animation frame toward
    * the centered target. Continuous by construction — nothing cancels or
    * restarts it per frame switch — and it stops WRITING once converged
    * (the callback detaches; no idle rAF churn on a centered playhead).
    */
   const startFollowLoop = useCallback(() => {
      if (followRafRef.current !== null) return; // already pursuing
      const step = () => {
         followRafRef.current = null;
         const strip = scrollRef.current;
         if (!strip) return;
         const delta = targetScrollRef.current - strip.scrollLeft;
         if (Math.abs(delta) < FOLLOW_CONVERGENCE_PX) return; // converged
         strip.scrollLeft += delta * FOLLOW_DAMPING;
         followRafRef.current = requestAnimationFrame(step);
      };
      followRafRef.current = requestAnimationFrame(step);
   }, []);

   // The damped loop lives exactly as long as playback: pausing, a playback
   // session ending, or unmount all cancel it (the cleanup covers both the
   // flag flip and the unmount path).
   useEffect(() => {
      if (!isPlaying) stopFollowLoop();
      return stopFollowLoop;
   }, [isPlaying, stopFollowLoop]);

   // Playhead follow — committed index changes only. DELIBERATELY suppressed
   // while a scrub drag is live: during onPreviewSeek the pointer is
   // gripping the hit cell, and a gliding strip would fight the pointer
   // hand-over-hand. Preview seeks DO move the committed playhead (paused
   // seeks commit visibility), so the guard here — not a different effect
   // key — is what keeps drags scroll-free.
   useEffect(() => {
      if (scrubbingRef.current) return;
      const strip = scrollRef.current;
      const cell = cellRefs.current[currentIndex];
      if (!strip || !cell) return;
      const maxScroll = Math.max(0, strip.scrollWidth - strip.clientWidth);
      const target = centeredScrollLeftFor(cell.offsetLeft, cell.offsetWidth, strip.clientWidth, maxScroll);
      const prevIndex = prevFollowIndexRef.current;
      prevFollowIndexRef.current = currentIndex;
      // PLAYING backward jump (loop restart, or any playing step to an
      // earlier frame): gliding backwards reads as a rewind sweep — land the
      // strip INSTANTLY instead. A paused click to an earlier frame is
      // user navigation and keeps its smooth animation.
      const isPlaybackRewind = isPlaying && prevIndex !== null && currentIndex < prevIndex;
      const alreadyPursuing = target === targetScrollRef.current;
      const alreadyThere = Math.abs(target - strip.scrollLeft) < FOLLOW_CONVERGENCE_PX;
      if (alreadyPursuing && alreadyThere) return; // settled on this exact target
      targetScrollRef.current = target;
      if (positionedForRef.current !== totalFrames) {
         stopFollowLoop();
         strip.scrollLeft = target; // first positioning: instant
         positionedForRef.current = totalFrames;
         return;
      }
      if (isPlaybackRewind) {
         stopFollowLoop();
         strip.scrollLeft = target; // rewind lands instantly, no backward sweep
         return;
      }
      if (isPlaying) {
         startFollowLoop(); // damped pursuit — smooth calls would stutter
      } else {
         stopFollowLoop();
         strip.scrollTo({ left: target, behavior: "smooth" });
      }
   }, [currentIndex, totalFrames, isPlaying, stopFollowLoop, startFollowLoop]);

   /**
    * The CURRENT cell stride: first cell's measured width + the gap (frames
    * of one sequence share the logical canvas, so one measurement stands for
    * every cell). Read at event time — it stays correct across mount, layer
    * changes AND thumbnail-load width settling without any observer. Falls
    * back to the first frame's aspect-derived width while the layout has not
    * produced a measurable offsetWidth yet.
    */
   const measureStridePx = useCallback((): number => {
      const first = cellRefs.current[0];
      const width = first && first.offsetWidth > 0
         ? first.offsetWidth
         : fallbackCellWidthPx(layers[0]?.bounding);
      return width + CELL_GAP_PX;
   }, [layers]);

   /** Pointer x → content-space x → per-cell frame index. */
   const indexFromEvent = useCallback(
      (e: React.PointerEvent): number => {
         const el = scrollRef.current;
         if (!el) return 0;
         const rect = el.getBoundingClientRect();
         return frameIndexAt(e.clientX - rect.left + el.scrollLeft, totalFrames, measureStridePx());
      },
      [totalFrames, measureStridePx],
   );

   const onPointerDown = (e: React.PointerEvent) => {
      if (totalFrames <= 0) return;
      scrubbingRef.current = true;
      stopFollowLoop(); // the pointer owns the strip while it drags
      e.currentTarget.setPointerCapture(e.pointerId);
      const index = indexFromEvent(e);
      dragIndexRef.current = index;
      onPreviewSeek(index);
   };
   const onPointerMove = (e: React.PointerEvent) => {
      if (!scrubbingRef.current) return;
      const index = indexFromEvent(e);
      if (index === dragIndexRef.current) return; // same cell → no seek churn
      dragIndexRef.current = index;
      onPreviewSeek(index);
   };
   const onPointerUp = (e: React.PointerEvent) => {
      if (!scrubbingRef.current) return;
      scrubbingRef.current = false;
      dragIndexRef.current = -1;
      onCommitSeek(indexFromEvent(e)); // the single document-facing write
   };
   const onPointerCancel = () => {
      scrubbingRef.current = false;
      dragIndexRef.current = -1;
   };

   /**
    * Progress indicator sync — DIRECT DOM writes only. Scroll events (the
    * strip's own scrolling AND the follow loop's scrollLeft steps) arrive at
    * display rate; routing them through React state would re-render the
    * whole strip and every memo cell at 60fps. This function reads the live
    * geometry and writes the thumb style — zero React work.
    */
   const syncProgressBar = useCallback(() => {
      const strip = scrollRef.current;
      const bar = progressBarRef.current;
      const thumb = thumbRef.current;
      if (!strip || !bar || !thumb) return;
      const viewport = strip.clientWidth;
      const content = strip.scrollWidth;
      const maxScroll = Math.max(0, content - viewport);
      // Hidden unless the content actually overflows (a full-viewport thumb
      // conveys no scrollable position).
      bar.style.display = maxScroll > 0 ? "" : "none";
      const { width, offset } = progressThumbFor(strip.scrollLeft, viewport, content, viewport);
      thumb.style.width = `${width}px`;
      thumb.style.transform = `translateX(${offset}px)`;
   }, []);

   // Passive scroll listener + one initial ref write (no state, no render).
   useEffect(() => {
      const strip = scrollRef.current;
      if (!strip) return;
      syncProgressBar();
      strip.addEventListener("scroll", syncProgressBar, { passive: true });
      return () => strip.removeEventListener("scroll", syncProgressBar);
   }, [syncProgressBar]);

   // Layer-list changes shift the content width without any scroll firing.
   useEffect(() => {
      syncProgressBar();
   }, [layers.length, syncProgressBar]);

   return (
      <div className="space-y-1.5">
         {/* Film strip — click / drag to scrub. The wrapper carries the
             absolutely-positioned progress indicator; the scroll div itself
             stays the cells' offsetParent (positioned) for the follow math. */}
         <div className="relative">
            <div
               ref={scrollRef}
               data-testid="timeline-strip"
               onPointerDown={onPointerDown}
               onPointerMove={onPointerMove}
               onPointerUp={onPointerUp}
               onPointerCancel={onPointerCancel}
               className="relative flex gap-[2px] overflow-x-auto py-0.5 scrollbar-hide cursor-pointer touch-none select-none outline-none"
            >
               {layers.map((layer, i) => (
                  <FrameCell
                     key={layer.id}
                     index={i}
                     assetId={layer.assetId}
                     active={i === currentIndex}
                     cellRefs={cellRefs}
                  />
               ))}
            </div>

            {/* Hairline progress indicator — the viewport's footprint within
                the whole sequence. The element stays mounted; visibility and
                geometry are ref-written by syncProgressBar (never state). */}
            <div
               ref={progressBarRef}
               data-testid="timeline-progress"
               style={{ display: "none" }}
               className="absolute left-0 right-0 -bottom-[3px] h-0.5 rounded-full bg-[var(--border-subtle)] overflow-hidden pointer-events-none"
            >
               <div
                  ref={thumbRef}
                  data-testid="timeline-progress-thumb"
                  className="h-full rounded-full bg-teal-400/60"
               />
            </div>
         </div>
      </div>
   );
});

/**
 * frameIndexAt — per-cell hit mapping: a content-space x (pixels from the
 * strip's scroll origin) to the frame index whose cell covers it, over the
 * MEASURED stride (`stridePx` = first cell's offsetWidth + the gap). The old
 * thin bar mapped `ratio * (totalFrames - 1)` uniformly across the width,
 * which rounded ambiguously at cell boundaries; here the cells themselves
 * are the frame boundaries — floor over the stride, clamped into the
 * sequence. Pure and exported for contract tests.
 */
export function frameIndexAt(xContent: number, totalFrames: number, stridePx: number): number {
   if (totalFrames <= 0 || stridePx <= 0) return 0;
   const index = Math.floor(xContent / stridePx);
   return Math.max(0, Math.min(totalFrames - 1, index));
}
