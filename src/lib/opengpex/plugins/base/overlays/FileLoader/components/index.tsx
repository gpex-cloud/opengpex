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

import { useState, useEffect, useRef } from "react";
import {
  ImagePlus,
  ImageUp,
  Import,
  Film,
  Brush,
  SlidersVertical,
  Bandage,
  ClipboardCopy,
  Loader2,
  Sparkles,
  Layers,
  Scissors,
  Zap,
  RefreshCw,
  Trash2,
  AlertTriangle,
  SlidersHorizontal,
  FileImage,
  Cpu,
  Eraser,
  Expand,
  Target,
  ImageMinus,
  SquareMousePointer,
} from "lucide-react";
import EditorHUD from "@opengpex/editor/widgets/EditorHUD";
import EditorPortal from "@opengpex/editor/widgets/Portal";
import { EDITOR_Z_INDEX } from "@opengpex/editor/core/helpers/config";
import DelayedConfirm from "@opengpex/editor/widgets/DelayedConfirm";
import { FancyButton } from "@opengpex/editor/widgets/FancyButton";
import {
  usePluginCommands,
  useEditorState,
  useEditorServices,
} from "@opengpex/editor/core/context";
import type { FileLoaderCommandsMap } from '../commands.d';
import type { ImportingSignalValue, NewBlankFinalizeSignal } from '../protocols';
import { SIGNAL_IMPORTING, SIGNAL_NEW_BLANK_MODAL, SIGNAL_NEW_BLANK_FINALIZE, NEW_DOCUMENT_THUMBNAIL_URL } from '../protocols';
import { NewDocumentModal } from './NewDocument';
import { GITHUB_REPO_URL } from "@opengpex/editor/core/helpers/config";
import { subscribeProgressHud } from "@opengpex/editor/core/helpers/progress-hud";

// ─── HUD Title/Subtitle Helpers ─────────────────────────────────────────────

/** Compute the HUD title: explicit label wins, else batch-import progress. */
function getImportingTitle(signal: ImportingSignalValue | null): string {
  if (!signal) return '';
  if (signal.label) return signal.label;
  const { current = 1, total = 1 } = signal;
  const progress = total > 1 ? ` ${current}/${total}` : '';
  return `Loading${progress}…`;
}

/**
 * FileLoaderComponent: Flagship global drag-and-drop service component (main component)
 */
export function FileLoaderComponent() {
  const { importCmd } = usePluginCommands<FileLoaderCommandsMap>();
  const [isOver, setIsOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const { state } = useEditorState();
  const { actions, assets } = useEditorServices();

  // Unified importing signal (replaces separate transcoding/downloading booleans)
  const importingSignal = state.interaction.signals[SIGNAL_IMPORTING] as unknown as ImportingSignalValue | null;
  const isImporting = !!importingSignal;
  // Yield the centered importing HUD while a global ProgressHUD entry is active
  // (e.g. cold-loading a codec during import) so two centered HUDs never stack.
  const [hasGlobalProgress, setHasGlobalProgress] = useState(false);
  useEffect(() => subscribeProgressHud((entry) => setHasGlobalProgress(!!entry)), []);

  // New Document dialog visibility is plugin-local signal state so the ⌥⌘N
  // command, the landing card and the toolbar button all open the same instance.
  const isNewBlankOpen = !!state.interaction.signals[SIGNAL_NEW_BLANK_MODAL];

  // ── Blank-document finalization ──
  // `cmd.create_blank` imports the synthesized PNG through the standard trunk
  // road and then raises this signal; the frame is only observable from React
  // state, so the two touches ingest cannot infer are applied here once the
  // frame has actually landed in the rendered state.
  const finalizeSignal = state.interaction.signals[SIGNAL_NEW_BLANK_FINALIZE] as unknown as NewBlankFinalizeSignal | null;
  const finalizeFrame = finalizeSignal ? state.frames.byId[finalizeSignal.frameId] : undefined;
  useEffect(() => {
    if (!finalizeSignal || !finalizeFrame) return;
    const { frameId, transparent } = finalizeSignal;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(NEW_DOCUMENT_THUMBNAIL_URL);
        if (!res.ok) throw new Error(`Placeholder thumbnail unavailable (${res.status})`);
        const thumb = await assets.register({ displayBlob: await res.blob(), width: 512, height: 512 });
        if (cancelled) return;
        // Registration no longer mints ObjectURLs — the thumbnail record's
        // display URL comes from the asset's lazily minted, pool-cached
        // preview URL (revoked with the asset).
        actions.updateFrame(frameId, { thumbnail: { assetId: thumb.assetId } });
        if (transparent) {
          // A transparent canvas is a working surface, not a locked backdrop:
          // the import road always builds a locked "Background", so re-label it.
          const baseId = finalizeFrame.activeLayerId ?? finalizeFrame.layers.order[0];
          if (baseId) actions.updateLayer(frameId, baseId, { name: 'Layer 1', locked: false });
        }
      } catch (err) {
        console.warn('[FileLoader] Blank document finalization skipped:', err);
      } finally {
        if (!cancelled) actions.setStateSignal(SIGNAL_NEW_BLANK_FINALIZE, null);
      }
    })();
    return () => { cancelled = true; };
    // `finalizeFrame` identity changes on every frame patch; keying on the
    // signal alone is what makes this run exactly once per creation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [finalizeSignal, !!finalizeFrame]);

  // Track restoreTimedOut signal in a ref so it's accessible inside event listeners.
  // Must sync via useEffect (not during render) per react-hooks/refs rule.
  const restoreTimedOutRef = useRef(false);
  useEffect(() => {
    restoreTimedOutRef.current = !!state.getStateSignal("core.restoreTimedOut", false);
  });

  useEffect(() => {
    const onDragOver = (e: DragEvent) => {
      e.preventDefault();
      if (e.dataTransfer?.types.includes("Files")) setIsOver(true);
    };

    const onDragLeave = (e: DragEvent) => {
      if (e.relatedTarget === null) setIsOver(false);
    };

    const onDrop = (e: DragEvent) => {
      e.preventDefault();
      // Block file drop when restore timed out — user must choose retry/restart first
      if (restoreTimedOutRef.current) { setIsOver(false); return; }
      setIsOver(false);
      const files = e.dataTransfer?.files;
      if (files && files.length > 0) importCmd?.execute(Array.from(files));
    };

    const onTriggerPicker = () => fileInputRef.current?.click();

    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    window.addEventListener("editor:trigger-file-picker", onTriggerPicker);

    return () => {
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
      window.removeEventListener("editor:trigger-file-picker", onTriggerPicker);
    };
  }, [importCmd]);

  return (
    <>
      <div
        className={`absolute inset-0 z-[100] pointer-events-none transition-all duration-300 ${isOver ? "bg-indigo-600/5 backdrop-blur-[2px]" : ""}`}
      >
        <input
          type="file"
          ref={fileInputRef}
          onChange={(e) => {
            if (e.target.files && e.target.files.length > 0) {
              importCmd?.execute(Array.from(e.target.files));
            }
            e.target.value = "";
          }}
          accept="image/*,.eps,.epsf,application/postscript"
          multiple
          className="hidden"
        />

        {/* Drag visual feedback */}
        <div
          className={`absolute inset-0 border-[6px] border-dashed border-indigo-500/20 transition-opacity duration-300 ${isOver ? "opacity-100" : "opacity-0"}`}
        />

        {/* New Document dialog — portaled into the modal segment root so it
            stacks in the dialog band like the other editor modals. */}
        <EditorPortal segment="modal">
          <NewDocumentModal
            isVisible={isNewBlankOpen}
            onCancel={() => actions.setStateSignal(SIGNAL_NEW_BLANK_MODAL, null)}
          />
        </EditorPortal>
      </div>

      {/* Notification HUDs — a SIBLING of the drag-feedback container, never
          its child: that container carries z-[100] and becomes its own
          stacking context, which would cap this layer at 100 and let stage
          overlays (marching ants, 300) paint over it. As a sibling it competes
          in the root context at NOTIFICATION, above stage overlays and modal
          backdrops alike. Both HUDs below declare deferToPrompt: the importing
          HUD would otherwise paint over the frame-count / overwrite dialogs it
          triggers itself, and the drop-target HUD would advertise a new import
          while the user is mid-decision on the current one. The underlying
          signal is never cleared, so the importing HUD reappears on its own
          once the prompt resolves. */}
      <div
        className="fixed inset-0 flex items-center justify-center p-4 pointer-events-none"
        style={{ zIndex: EDITOR_Z_INDEX.MODAL.NOTIFICATION }}
      >
        <EditorHUD
          isVisible={isOver}
          deferToPrompt
          title="Ready to Drop"
          subtitle="Release to add as new project"
          icon={
            <div className="w-5 h-5 bg-indigo-600 rounded-full flex items-center justify-center shadow-lg shadow-indigo-600/40 transform-gpu animate-pulse-lite">
              <ImagePlus size={11} className="text-white" strokeWidth={3} />
            </div>
          }
        />
        <EditorHUD
          isVisible={isImporting && !hasGlobalProgress}
          deferToPrompt
          title={getImportingTitle(importingSignal)}
          subtitle={importingSignal?.subtitle ?? "Preparing image for workspace"}
          icon={
            <div className="w-5 h-5 bg-amber-500 rounded-full flex items-center justify-center shadow-lg shadow-amber-500/40">
              <Loader2
                size={11}
                className="text-white animate-spin-lite"
                strokeWidth={3}
              />
            </div>
          }
        />
      </div>
    </>
  );
}

/**
 * FileLoaderAction: Trigger button contributed to TOOL_BAR
 */
export function FileLoaderAction() {
  const { pickCmd, newBlankCmd } = usePluginCommands<FileLoaderCommandsMap>();

  return (
    <>
      <FancyButton
        onClick={() => newBlankCmd?.execute()}
        title={`New Document (${newBlankCmd?.shortcutLabel || ""})`}
        tooltipPosition="right"
        iconOnly
        shape="rect"
      >
        <ImagePlus size={18} />
      </FancyButton>
      <FancyButton
        onClick={() => pickCmd?.execute()}
        title={`Upload Image (${pickCmd?.shortcutLabel || ""})`}
        tooltipPosition="right"
        iconOnly
        shape="rect"
      >
        <ImageUp size={18} />
      </FancyButton>
    </>
  );
}

/* ═══════════════════════════════════════════════════════════════════════════
   FileLoaderLandingAction: Creative start screen (Photoshop-inspired)
   Contributed to LANDING_PAGE slot — this is the main content users see
   when no project is open.
   ═══════════════════════════════════════════════════════════════════════════ */

/** Detect macOS for shortcut labels */
const isMac =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
const modKey = isMac ? "⌘" : "Ctrl";
const altKey = isMac ? "⌥" : "Alt";

/** Feature pill data */
const FEATURES = [
  { icon: Zap, label: "60fps", color: "text-amber-400" },
  { icon: Film, label: "Frame Animation", color: "text-teal-400" },
  { icon: Brush, label: "Brushes", color: "text-lime-400" },
  { icon: SlidersVertical, label: "Adjustments", color: "text-blue-400" },
  { icon: Bandage, label: "Retouch", color: "text-red-400" },
  { icon: Layers, label: "Layers & Blend", color: "text-indigo-400" },
  { icon: SlidersHorizontal, label: "Filters", color: "text-pink-400" },
  { icon: ImageMinus, label: "AI BG Remove", color: "text-purple-400" },
  { icon: Expand, label: "AI Upscale", color: "text-violet-400" },
  { icon: Target, label: "AI Segment", color: "text-fuchsia-400" },
  { icon: Eraser, label: "AI Erase", color: "text-rose-400" },
  { icon: Scissors, label: "Clip & Select", color: "text-emerald-400" },
  { icon: FileImage, label: "RAW/TIFF/16-bit", color: "text-sky-400" },
  { icon: Cpu, label: "ComfyUI Bridge", color: "text-orange-400" },
  { icon: Sparkles, label: "Plugins", color: "text-cyan-400" },
];

export function FileLoaderLandingAction() {
  const { pickCmd, newBlankCmd } = usePluginCommands<FileLoaderCommandsMap>();
  const { state } = useEditorState();
  const { actions, storage } = useEditorServices();
  const restoreTimedOut = !!state.getStateSignal("core.restoreTimedOut", false);

  // ─── Recovery Mode: restore timed out → show retry / start fresh ───
  if (restoreTimedOut) {
    return (
      <div className="w-full max-w-md space-y-8 text-center lg:text-left animate-[fadeInUp_0.6s_ease-out_both]">
        {/* ─── Branding (same as normal) ─── */}
        <div className="space-y-3">
          <div className="flex items-center gap-3 justify-center lg:justify-start">
            <div className="w-9 h-9 rounded-lg bg-gradient-to-br from-amber-500 to-rose-600 flex items-center justify-center shadow-lg shadow-amber-500/20">
              <AlertTriangle size={18} className="text-white" strokeWidth={2.5} />
            </div>
            <span className="text-lg font-black tracking-tight text-[var(--text-main)]">
              Recovery Mode
            </span>
          </div>
          <p className="text-sm text-[var(--text-muted)] leading-relaxed">
            Your previous workspace could not be loaded in time (this can happen after heavy CPU usage).
            Your data may still be intact in the browser.
          </p>
        </div>

        {/* ─── Recovery Actions ─── */}
        <div className="space-y-3">
          {/* Retry: reload page to try restore again */}
          <button
            onClick={() => window.location.reload()}
            className="group relative w-full flex items-center gap-4 px-5 py-4 rounded-2xl
              bg-[var(--bg-panel)]/60 dark:bg-white/[0.04]
              border border-[var(--border-subtle)] dark:border-white/[0.08]
              hover:border-indigo-500/40 dark:hover:border-indigo-400/30
              hover:bg-[var(--bg-panel)] dark:hover:bg-white/[0.07]
              backdrop-blur-md transition-all duration-300 cursor-pointer
              shadow-sm hover:shadow-lg hover:shadow-indigo-500/5
              active:scale-[0.98]"
          >
            <div className="flex-shrink-0 w-10 h-10 rounded-xl bg-gradient-to-br from-indigo-500 to-purple-600 flex items-center justify-center shadow-md shadow-indigo-500/20">
              <RefreshCw size={18} className="text-white" strokeWidth={2.5} />
            </div>
            <div className="flex-1 text-left min-w-0">
              <div className="text-sm font-bold text-[var(--text-main)] group-hover:text-indigo-500 dark:group-hover:text-indigo-400 transition-colors">
                Retry Loading
              </div>
              <div className="text-[10px] text-[var(--text-muted)] mt-0.5">
                Reload page and try to restore your workspace again
              </div>
            </div>
          </button>

          {/* Start Fresh: clear signal and allow empty workspace (double-click to confirm) */}
          <DelayedConfirm
            onConfirm={() => {
              actions.setStateSignal("core.restoreTimedOut", false);
              // Start Fresh IS the sanctioned empty-workspace transition:
              // authorize the empty-index save (see StateStorage guard),
              // then save empty state to IndexedDB.
              storage.authorizeEmptyIndexSave();
              storage.save(state);
            }}
            roundedClassName="rounded-2xl"
            confirmClassName="bg-rose-500/10 dark:bg-rose-400/5"
            ringColor="text-rose-500"
          >
            <div
              className="group relative w-full flex items-center gap-4 px-5 py-4 rounded-2xl
                bg-[var(--bg-panel)]/60 dark:bg-white/[0.04]
                border border-dashed border-[var(--border-subtle)] dark:border-white/[0.06]
                hover:border-rose-500/40 dark:hover:border-rose-400/30
                hover:bg-[var(--bg-panel)] dark:hover:bg-white/[0.07]
                backdrop-blur-md transition-all duration-300 cursor-pointer"
            >
              <div className="flex-shrink-0 w-10 h-10 rounded-xl bg-[var(--bg-stage)] dark:bg-white/[0.04] border border-[var(--border-subtle)] dark:border-white/[0.06] flex items-center justify-center">
                <Trash2 size={18} className="text-rose-400" strokeWidth={1.5} />
              </div>
              <div className="flex-1 text-left min-w-0">
                <div className="text-sm font-bold text-[var(--text-muted)] group-hover:text-rose-400 transition-colors">
                  Start Fresh
                </div>
                <div className="text-[10px] text-[var(--text-muted)] mt-0.5">
                  Click twice to confirm — discard previous workspace
                </div>
              </div>
            </div>
          </DelayedConfirm>
        </div>

        <style>{`
          @keyframes fadeInUp {
            from { opacity: 0; transform: translateY(12px); }
            to { opacity: 1; transform: translateY(0); }
          }
        `}</style>
      </div>
    );
  }

  // ─── Normal Mode ───
  return (
    <div className="w-full max-w-md space-y-8 text-center lg:text-left animate-[fadeInUp_0.6s_ease-out_both]">
      {/* ─── Branding ─── */}
      <div className="space-y-3">
        {/* Logo + wordmark */}
        <div className="flex items-center gap-3 justify-center lg:justify-start">
          <div className="w-9 h-9 rounded-lg bg-gradient-to-br from-indigo-500 to-purple-600 flex items-center justify-center shadow-lg shadow-indigo-500/20">
            <svg viewBox="0 0 40 40" className="w-5 h-5">
              <path
                d="M 31.369 7.338 L 8.714 8.377 L 7.965 32.738 L 32.27 32.673 L 30.98 18.293 L 19.844 17.269 L 18.051 23.272 L 25.925 23.159 L 25.764 26.967 L 12.783 27.013 L 14.499 12.844 L 31.568 13.097"
                fill="white"
              />
            </svg>
          </div>
          <span className="text-lg font-black tracking-tight bg-gradient-to-r from-indigo-400 via-purple-400 to-pink-400 bg-clip-text text-transparent">
            OpenGPEX
          </span>
        </div>

        {/* Tagline */}
        <h1 className="text-2xl sm:text-3xl font-black text-[var(--text-main)] tracking-tight leading-[1.1]">
          What will you{" "}
          <span className="bg-gradient-to-r from-indigo-400 to-cyan-400 bg-clip-text text-transparent">
            create
          </span>{" "}
          today?
        </h1>
      </div>

      {/* ─── Quick Actions ─── */}
      <div className="space-y-3">
        {/* Primary: Create Image */}
        <button
          onClick={() => newBlankCmd?.execute()}
          className="group relative w-full flex items-center gap-4 px-5 py-4 rounded-2xl outline-none
            bg-[var(--bg-panel)]/60 dark:bg-white/[0.04]
            border border-[var(--border-subtle)] dark:border-white/[0.08]
            hover:border-indigo-500/40 dark:hover:border-indigo-400/30
            hover:bg-[var(--bg-panel)] dark:hover:bg-white/[0.07]
            backdrop-blur-md transition-all duration-300 cursor-pointer
            shadow-sm hover:shadow-lg hover:shadow-indigo-500/5
            active:scale-[0.98]"
        >
          <div className="flex-shrink-0 w-10 h-10 rounded-xl bg-[var(--bg-stage)] dark:bg-white/[0.04] border border-[var(--border-subtle)] dark:border-white/[0.06] flex items-center justify-center">
            <ImagePlus size={18} className="text-[var(--text-muted)]" strokeWidth={1.5} />
          </div>
          <div className="flex-1 text-left min-w-0">
            <div className="text-sm font-bold text-[var(--text-main)] group-hover:text-indigo-500 dark:group-hover:text-indigo-400 transition-colors">
              Create Image
            </div>
            <div className="text-[10px] text-[var(--text-muted)] mt-0.5">
              Blank canvas — size, background, colour profile, bit depth
            </div>
          </div>
          <div className="flex-shrink-0 hidden sm:flex items-center gap-0.5">
            <kbd className="px-1.5 py-0.5 rounded text-[9px] font-mono font-bold bg-[var(--bg-stage)] dark:bg-white/[0.06] text-[var(--text-muted)] border border-[var(--border-subtle)]">
              {altKey}
            </kbd>
            <span className="text-[9px] text-[var(--text-muted)]">+</span>
            <kbd className="px-1.5 py-0.5 rounded text-[9px] font-mono font-bold bg-[var(--bg-stage)] dark:bg-white/[0.06] text-[var(--text-muted)] border border-[var(--border-subtle)]">
              {modKey}
            </kbd>
            <span className="text-[9px] text-[var(--text-muted)]">+</span>
            <kbd className="px-1.5 py-0.5 rounded text-[9px] font-mono font-bold bg-[var(--bg-stage)] dark:bg-white/[0.06] text-[var(--text-muted)] border border-[var(--border-subtle)]">
              N
            </kbd>
          </div>
          <div className="absolute inset-0 rounded-2xl bg-gradient-to-r from-indigo-500/0 to-purple-500/0 group-hover:from-indigo-500/[0.03] group-hover:to-purple-500/[0.03] transition-all duration-300 pointer-events-none" />
        </button>

        {/* Primary: Open File */}
        <button
          onClick={() => pickCmd?.execute()}
          className="group relative w-full flex items-center gap-4 px-5 py-4 rounded-2xl outline-none
            bg-[var(--bg-panel)]/60 dark:bg-white/[0.04]
            border border-[var(--border-subtle)] dark:border-white/[0.08]
            hover:border-indigo-500/40 dark:hover:border-indigo-400/30
            hover:bg-[var(--bg-panel)] dark:hover:bg-white/[0.07]
            backdrop-blur-md transition-all duration-300 cursor-pointer
            shadow-sm hover:shadow-lg hover:shadow-indigo-500/5
            active:scale-[0.98]"
        >
          {/* Icon */}
          <div className="flex-shrink-0 w-10 h-10 rounded-xl bg-[var(--bg-stage)] dark:bg-white/[0.04] border border-[var(--border-subtle)] dark:border-white/[0.06] flex items-center justify-center">
            <ImageUp size={18} className="text-[var(--text-muted)]" strokeWidth={1.5} />
          </div>
          {/* Text */}
          <div className="flex-1 text-left min-w-0">
            <div className="text-sm font-bold text-[var(--text-main)] group-hover:text-indigo-500 dark:group-hover:text-indigo-400 transition-colors">
              Open Image
            </div>
            <div className="text-[10px] text-[var(--text-muted)] mt-0.5">
              PNG, JPEG, WebP, GIF, SVG, GPEX
            </div>
          </div>
          {/* Shortcut badge */}
          <div className="flex-shrink-0 hidden sm:flex items-center gap-0.5">
            <kbd className="px-1.5 py-0.5 rounded text-[9px] font-mono font-bold bg-[var(--bg-stage)] dark:bg-white/[0.06] text-[var(--text-muted)] border border-[var(--border-subtle)]">
              {modKey}
            </kbd>
            <span className="text-[9px] text-[var(--text-muted)]">+</span>
            <kbd className="px-1.5 py-0.5 rounded text-[9px] font-mono font-bold bg-[var(--bg-stage)] dark:bg-white/[0.06] text-[var(--text-muted)] border border-[var(--border-subtle)]">
              O
            </kbd>
          </div>
          {/* Hover glow */}
          <div className="absolute inset-0 rounded-2xl bg-gradient-to-r from-indigo-500/0 to-purple-500/0 group-hover:from-indigo-500/[0.03] group-hover:to-purple-500/[0.03] transition-all duration-300 pointer-events-none" />
        </button>

        {/* Secondary: Drag & Drop */}
        <div
          className="relative w-full flex items-center gap-4 px-5 py-3.5 rounded-2xl
            border border-dashed border-[var(--border-subtle)] dark:border-white/[0.06]
            bg-transparent hover:bg-[var(--bg-panel)]/30 dark:hover:bg-white/[0.02]
            transition-all duration-300"
        >
          <div className="flex-shrink-0 w-10 h-10 rounded-xl bg-[var(--bg-stage)] dark:bg-white/[0.04] border border-[var(--border-subtle)] dark:border-white/[0.06] flex items-center justify-center">
            <Import
              size={18}
              className="text-[var(--text-muted)]"
              strokeWidth={1.5}
            />
          </div>
          <div className="flex-1 text-left min-w-0">
            <div className="text-sm font-semibold text-[var(--text-muted)]">
              Drag & Drop
            </div>
            <div className="text-[10px] text-[var(--text-muted)]/60 mt-0.5">
              Drop any image file onto the workspace
            </div>
          </div>
          {/* Fills the shortcut slot the other cards have: a mouse is the "key" here */}
          <div className="flex-shrink-0 hidden sm:flex items-center">
            <kbd className="px-1.5 py-0.5 rounded bg-[var(--bg-stage)] dark:bg-white/[0.06] text-[var(--text-muted)] border border-[var(--border-subtle)] flex items-center">
              <SquareMousePointer size={11} strokeWidth={2.5} />
            </kbd>
          </div>
        </div>

        {/* Tertiary: Paste from Clipboard */}
        <div
          className="relative w-full flex items-center gap-4 px-5 py-3.5 rounded-2xl
            border border-dashed border-[var(--border-subtle)] dark:border-white/[0.06]
            bg-transparent hover:bg-[var(--bg-panel)]/30 dark:hover:bg-white/[0.02]
            transition-all duration-300"
        >
          <div className="flex-shrink-0 w-10 h-10 rounded-xl bg-[var(--bg-stage)] dark:bg-white/[0.04] border border-[var(--border-subtle)] dark:border-white/[0.06] flex items-center justify-center">
            <ClipboardCopy
              size={18}
              className="text-[var(--text-muted)]"
              strokeWidth={1.5}
            />
          </div>
          <div className="flex-1 text-left min-w-0">
            <div className="text-sm font-semibold text-[var(--text-muted)]">
              Paste from Clipboard
            </div>
            <div className="text-[10px] text-[var(--text-muted)]/60 mt-0.5">
              Paste an image directly from clipboard
            </div>
          </div>
          {/* Shortcut badge */}
          <div className="flex-shrink-0 hidden sm:flex items-center gap-0.5">
            <kbd className="px-1.5 py-0.5 rounded text-[9px] font-mono font-bold bg-[var(--bg-stage)] dark:bg-white/[0.06] text-[var(--text-muted)] border border-[var(--border-subtle)]">
              {modKey}
            </kbd>
            <span className="text-[9px] text-[var(--text-muted)]">+</span>
            <kbd className="px-1.5 py-0.5 rounded text-[9px] font-mono font-bold bg-[var(--bg-stage)] dark:bg-white/[0.06] text-[var(--text-muted)] border border-[var(--border-subtle)]">
              V
            </kbd>
          </div>
        </div>
      </div>

      {/* ─── Feature Pills ─── */}
      <div className="flex flex-wrap gap-2 justify-center lg:justify-start pt-2">
        {FEATURES.map(({ icon: Icon, label, color }) => (
          <div
            key={label}
            className="flex items-center gap-1.5 px-2.5 py-1 rounded-full
              bg-[var(--bg-panel)]/40 dark:bg-white/[0.03]
              border border-[var(--border-subtle)]/50 dark:border-white/[0.05]
              backdrop-blur-sm"
          >
            <Icon size={10} className={color} strokeWidth={2.5} />
            <span className="text-[9px] font-bold tracking-wide text-[var(--text-muted)] uppercase">
              {label}
            </span>
          </div>
        ))}
      </div>

      {/* ─── Version tag ─── */}
      <div className="pt-2">
        <a
          href={GITHUB_REPO_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="text-[9px] font-mono text-[var(--text-muted)] tracking-wider hover:text-indigo-400 transition-colors"
        >
          v{process.env.NEXT_PUBLIC_CORE_VERSION || "1.0"} · Open Source · GPL-3.0 · GitHub ↗
        </a>
      </div>

      {/* ─── Animation keyframes ─── */}
      <style>{`
        @keyframes fadeInUp {
          from { opacity: 0; transform: translateY(12px); }
          to { opacity: 1; transform: translateY(0); }
        }
      `}</style>
    </div>
  );
}
