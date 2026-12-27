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

// ─── Plugin Identity ────────────────────────────────────────────────────────
export const PLUGIN_ID = "xtends.onboarding";
export const PLUGIN_AUTHOR = "opengpex";

// ─── Command IDs ────────────────────────────────────────────────────────────
export const CMD_DISMISS_SPOTLIGHT = "cmd.dismiss_spotlight";
export const CMD_DISMISS_TIPS = "cmd.dismiss_tips";
export const CMD_RESET_ONBOARDING = "cmd.reset_onboarding";

// ─── LocalStorage Keys ──────────────────────────────────────────────────────
export const STORAGE_KEY_SPOTLIGHTS = "gpex_onboarding_dismissed_spotlights";
export const STORAGE_KEY_SPOTLIGHT_DISABLED = "gpex_onboarding_spotlight_disabled";
export const STORAGE_KEY_TIPS = "gpex_onboarding_tips_disabled";
// The key ENCODES the modal content version ("v2_1" = modal text for v2.1).
// Bump the embedded version whenever WelcomeModal's content changes to a new
// release: the new key reads as unset, so users who checked "Don't show
// again" on the previous version see the updated modal exactly once more.
export const STORAGE_KEY_WELCOME_V2 = "gpex_onboarding_welcome_v2_6_2_shown";

// ─── Spotlight Definitions ──────────────────────────────────────────────────

export type SpotlightTrigger = "no-frame" | "has-frame" | "always";

/** Which side of the target the bubble appears */
export type SpotlightPosition = "left" | "right" | "top" | "bottom";

export interface SpotlightDef {
  /** Unique identifier for persistence (one per target location) */
  id: string;
  /** CSS selector to find the target DOM element (e.g. `[data-drawer-bar="right"]`) */
  target: string;
  /** Optional child selector within target to pinpoint the exact element (e.g. `.cursor-pointer`) */
  targetChild?: string;
  /** Which side of the target to position the bubble */
  position: SpotlightPosition;
  /** When this spotlight should appear */
  trigger: SpotlightTrigger;
  /** Multiple messages to show (cycled on dismiss, spotlight fully dismissed when all seen) */
  messages: string[];
  /** Priority: lower number = higher priority */
  priority: number;
}

/** All defined spotlight hints */
export const SPOTLIGHTS: SpotlightDef[] = [
  {
    id: "ai-creation-intro",
    target: '[data-drawer-bar="right"]',
    targetChild: ".cursor-pointer",
    position: "left",
    trigger: "no-frame",
    messages: [
      "No image yet? Click here to create one with AI. Use AI Bridge to connect a cloud API, or ComfyUI Bridge to run your local workflows. Either way, the generated image opens directly on the canvas — ready for you to edit, enhance, and export.",
    ],
    priority: 10,
  },
  // Example: future spotlight for left toolbar
  // {
  //   id: "tool-menu-intro",
  //   target: '[data-tool-menu]',
  //   targetChild: 'button:first-child',
  //   position: "right",
  //   trigger: "has-frame",
  //   messages: ["🖌️ Select tools here to draw, erase, clip and more!"],
  //   priority: 20,
  // },
];

// ─── Everyday Tips ──────────────────────────────────────────────────────────

export interface TipDef {
  id: string;
  text: string;
}

export const EVERYDAY_TIPS: TipDef[] = [
  { id: "tip-pan", text: "Middle-click drag (mouse) or two-finger drag (trackpad) to pan the canvas" },
  { id: "tip-clip-space", text: "Press M, L, W or S to jump straight into a selection tool — or Space to toggle selection mode with your last-used tool" },
  { id: "tip-undo", text: "Press Ctrl+Z / ⌘Z to undo, Ctrl+Shift+Z / ⌘⇧Z to redo" },
  { id: "tip-fit", text: "Press Ctrl+1 / ⌘1 to fit the image to your viewport" },
  { id: "tip-ai", text: "Use AI Bridge or Comfy Bridge (top-right ✨) to generate images with text prompts" },
  { id: "tip-layers", text: "Open the Layers panel on the left to manage layer order and visibility" },
  { id: "tip-legacy-mode", text: "Prefer scroll-to-pan? Enable Legacy Mode in Preferences → Navigation to switch mouse behavior" },
  { id: "tip-drag-sidebar", text: "Drag sidebar icons to reorder them, or move them between sides" },
];

// ─── Plugin Config ──────────────────────────────────────────────────────────

export interface OnboardingConfig {
  [key: string]: unknown;
  /** Delay in ms before showing spotlight after mount */
  spotlightDelay: number;
  /** Duration in ms between tip rotations */
  tipRotationInterval: number;
}

export const DEFAULT_CONFIG: OnboardingConfig = {
  spotlightDelay: 900,
  tipRotationInterval: 6000,
};
