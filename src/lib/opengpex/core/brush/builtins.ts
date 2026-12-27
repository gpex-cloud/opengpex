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

import type { BrushDefinition } from '@opengpex/editor/core/types/brush';

/**
 * Factory-built-in brush definitions. Built-ins are never persisted: they
 * ship with the app so upgrades take effect immediately. The list is the
 * single registry behind `resolveBrush` for every `brush.builtin.` id.
 *
 * The first five are pure vector presets (the pre-library default behavior is
 * made explicit as `brush.builtin.hard_round`). Textured `dab` presets join this
 * registry together with the dab engine (Stage 3); `true_airbrush` is the dab
 * engine's ANALYTIC tip preset (soft-round coverage computed in-shader, no
 * tip asset) and the only built-in with dwell spraying enabled.
 */
export const BUILTIN_BRUSHES: readonly BrushDefinition[] = [
  {
    id: 'brush.builtin.hard_round',
    name: 'Hard Round',
    category: 'basic',
    builtin: true,
    engineMode: 'vector',
    tip: { kind: 'analytic', roundness: 1, angleDeg: 0, followDirection: false, hardness: 1, antiAliased: true },
    defaults: {
      size: 12,
      opacity: 1,
      dynamics: { stabilizer: 0, taperStart: 0, taperEnd: 0, pressureOpacity: false, velocity: false },
    },
  },
  {
    id: 'brush.builtin.soft_airbrush',
    name: 'Soft Airbrush',
    category: 'basic',
    builtin: true,
    engineMode: 'vector',
    tip: { kind: 'analytic', roundness: 1, angleDeg: 0, followDirection: false, hardness: 0, antiAliased: true },
    defaults: {
      size: 40,
      opacity: 0.6,
      dynamics: { stabilizer: 0, taperStart: 0, taperEnd: 0, pressureOpacity: false, velocity: false },
    },
  },
  {
    id: 'brush.builtin.ink_taper',
    name: 'Ink Taper',
    category: 'ink',
    builtin: true,
    engineMode: 'vector',
    tip: { kind: 'analytic', roundness: 1, angleDeg: 0, followDirection: false, hardness: 1, antiAliased: true },
    defaults: {
      size: 16,
      opacity: 1,
      dynamics: { stabilizer: 0, taperStart: 0.9, taperEnd: 0.9, pressureOpacity: false, velocity: true },
    },
  },
  {
    id: 'brush.builtin.calligraphy_flat',
    name: 'Calligraphy Flat',
    category: 'calligraphy',
    builtin: true,
    engineMode: 'vector',
    // Classic broad-nib posture: FIXED tip angle. Width modulation comes from
    // the nib-to-stroke-direction angle alone; tangent-follow would rotate the
    // nib with the stroke and produce a constant-width stroke instead.
    tip: { kind: 'analytic', roundness: 0.35, angleDeg: 45, followDirection: false, hardness: 1, antiAliased: true },
    defaults: {
      size: 24,
      opacity: 1,
      dynamics: { stabilizer: 0, taperStart: 0, taperEnd: 0, pressureOpacity: false, velocity: false },
    },
  },
  {
    id: 'brush.builtin.pixel_pencil',
    name: 'Pixel Pencil',
    category: 'ink',
    builtin: true,
    engineMode: 'vector',
    tip: { kind: 'analytic', roundness: 1, angleDeg: 0, followDirection: false, hardness: 1, antiAliased: false },
    defaults: {
      size: 4,
      opacity: 1,
      dynamics: { stabilizer: 0, taperStart: 0, taperEnd: 0, pressureOpacity: false, velocity: false },
    },
  },
  {
    id: 'brush.builtin.charcoal',
    name: 'Charcoal',
    category: 'sketch',
    builtin: true,
    engineMode: 'dab',
    // The texture-stamp preset: the registered builtin charcoal grain bitmap
    // (procedural, `brush.tip.charcoal`) stamped every 12% of the diameter.
    // Jitter breaks the ribbon with the paper-catching speckle; pressure
    // modulates ink density like a real stick of charcoal.
    tip: { kind: 'bitmap', tipAssetId: 'brush.tip.charcoal', roundness: 1, angleDeg: 0, followDirection: false, spacing: 0.18 },
    defaults: {
      size: 48,
      opacity: 0.85,
      dynamics: {
        stabilizer: 0,
        taperStart: 0,
        taperEnd: 0,
        pressureOpacity: true,
        velocity: false,
        sizeJitter: 0.25,
        angleJitterDeg: 20,
        scatter: 0.05,
      },
    },
  },
  {
    id: 'brush.builtin.true_airbrush',
    name: 'True Airbrush',
    category: 'basic',
    builtin: true,
    engineMode: 'dab',
    // Zero new assets: the analytic soft-round tip renders directly in the dab
    // fragment (hardness 0 = fully feathered circle). Low flow (0.15) + dwell
    // spraying (airbrush dynamics) = ink accumulates under a stationary or
    // slow pen and builds through overlaps, like a real airbrush. Size /
    // opacity / flow are FIRST-PASS hand-feel values — recalibrate on device
    // before treating them as final.
    tip: { kind: 'analytic', roundness: 1, angleDeg: 0, followDirection: false, hardness: 0, antiAliased: true },
    defaults: {
      size: 65,
      opacity: 0.6,
      flow: 0.15,
      dynamics: { stabilizer: 0, taperStart: 0, taperEnd: 0, pressureOpacity: false, velocity: false, airbrush: true },
    },
  },
  {
    id: 'brush.builtin.willow_charcoal',
    name: 'Willow Charcoal',
    category: 'sketch',
    builtin: true,
    engineMode: 'dab',
    // Willow Charcoal shares the charcoal grain bitmap and reads as its
    // lighter, looser sibling: low opacity for the pale willow deposit,
    // heavier size jitter to break the ribbon into fragments, wider scatter
    // for the loose grain. Same tip spacing (the bitmap is shared).
    tip: { kind: 'bitmap', tipAssetId: 'brush.tip.charcoal', roundness: 1, angleDeg: 0, followDirection: false, spacing: 0.18 },
    defaults: {
      size: 56,
      opacity: 0.5,
      dynamics: {
        stabilizer: 0,
        taperStart: 0,
        taperEnd: 0,
        pressureOpacity: true,
        velocity: false,
        sizeJitter: 0.35,
        angleJitterDeg: 25,
        scatter: 0.08,
      },
    },
  },
  {
    id: 'brush.builtin.spatter',
    name: 'Spatter',
    category: 'texture',
    builtin: true,
    engineMode: 'dab',
    // Spatter stamps the dedicated ink-dot cluster tile; the wide spacing
    // (the tip carries 0.5) keeps the splats isolated, and the heavy
    // size/scatter jitter scatters whole clusters for the splash look.
    tip: { kind: 'bitmap', tipAssetId: 'brush.tip.spatter', roundness: 1, angleDeg: 0, followDirection: false, spacing: 0.5 },
    defaults: {
      size: 72,
      opacity: 0.9,
      dynamics: {
        stabilizer: 0,
        taperStart: 0,
        taperEnd: 0,
        pressureOpacity: false,
        velocity: false,
        // Size jitter 0.35 (not 0.6): a wider envelope let single splats grow
        // to 1.6x the brush diameter — 115px blocks after 47px dots read as
        // the stroke "suddenly growing" instead of an even spatter.
        sizeJitter: 0.35,
        angleJitterDeg: 15,
        scatter: 0.5,
      },
    },
  },
  {
    id: 'brush.builtin.confetti',
    name: 'Confetti',
    category: 'texture',
    builtin: true,
    engineMode: 'dab',
    // Confetti reuses the spatter cluster tile with tighter spacing (a denser
    // sprinkle) and lets Color Dynamics tint every stamp: full-range hue
    // jitter turns each splat a different colour, with brightness/saturation
    // sparkle on top. No new asset — the look is dynamics, not shape.
    tip: { kind: 'bitmap', tipAssetId: 'brush.tip.spatter', roundness: 1, angleDeg: 0, followDirection: false, spacing: 0.35 },
    defaults: {
      size: 56,
      opacity: 1,
      dynamics: {
        stabilizer: 0,
        taperStart: 0,
        taperEnd: 0,
        pressureOpacity: false,
        velocity: false,
        sizeJitter: 0.4,
        scatter: 0.35,
        colorJitterHue: 1,
        colorJitterSat: 0.25,
        colorJitterBri: 0.35,
      },
    },
  },
  {
    id: 'brush.builtin.chalk',
    name: 'Chalk',
    category: 'sketch',
    builtin: true,
    engineMode: 'dab',
    // Chalk shares the high-coverage policy with charcoal but inverts the
    // grain floor: dense laid chalk with coarse clumps and an angular-noise
    // eaten rim (rough never-smooth edges).
    tip: { kind: 'bitmap', tipAssetId: 'brush.tip.chalk', roundness: 1, angleDeg: 0, followDirection: false, spacing: 0.25 },
    defaults: {
      size: 48,
      opacity: 0.85,
      dynamics: {
        stabilizer: 0,
        taperStart: 0,
        taperEnd: 0,
        pressureOpacity: true,
        velocity: false,
        sizeJitter: 0.15,
        angleJitterDeg: 18,
        scatter: 0.04,
      },
    },
  },
  {
    id: 'brush.builtin.sketching_pencil',
    name: 'Sketching Pencil',
    category: 'sketch',
    builtin: true,
    engineMode: 'dab',
    // Sketching pencil: narrow graphite streaks at tight spacing chain into
    // hatching lines; slight jitter keeps the graphite from looking machined.
    tip: { kind: 'bitmap', tipAssetId: 'brush.tip.sketch_pencil', roundness: 1, angleDeg: 0, followDirection: false, spacing: 0.1 },
    defaults: {
      size: 24,
      opacity: 0.6,
      dynamics: {
        stabilizer: 0,
        taperStart: 0,
        taperEnd: 0,
        pressureOpacity: true,
        velocity: false,
        sizeJitter: 0.1,
        angleJitterDeg: 30,
        scatter: 0.03,
      },
    },
  },
  {
    id: 'brush.builtin.grunge_stamp',
    name: 'Grunge Stamp',
    category: 'texture',
    builtin: true,
    engineMode: 'dab',
    // Grunge stamp: radial worn blotches with eroded cracks; moderate spacing
    // and full angle jitter break up repetition so patches blend organically.
    tip: { kind: 'bitmap', tipAssetId: 'brush.tip.grunge', roundness: 1, angleDeg: 0, followDirection: false, spacing: 0.4 },
    defaults: {
      size: 80,
      opacity: 0.95,
      dynamics: {
        stabilizer: 0,
        taperStart: 0,
        taperEnd: 0,
        pressureOpacity: false,
        velocity: false,
        sizeJitter: 0.15,
        angleJitterDeg: 90,
        scatter: 0.15,
      },
    },
  },
  {
    id: 'brush.builtin.sponge',
    name: 'Sea Sponge',
    category: 'texture',
    builtin: true,
    engineMode: 'dab',
    // Sponge: irregular porous tip with tight spacing and low flow so pores
    // build up as a brushed mottled texture instead of round stamped dots.
    tip: { kind: 'bitmap', tipAssetId: 'brush.tip.sponge', roundness: 1, angleDeg: 0, followDirection: false, spacing: 0.14 },
    defaults: {
      size: 64,
      opacity: 0.9,
      flow: 0.35,
      texture: { depth: 0.6, scale: 100, pattern: 'sponge_pores' },
      dynamics: {
        stabilizer: 0,
        taperStart: 0,
        taperEnd: 0,
        pressureOpacity: false,
        velocity: false,
        sizeJitter: 0.25,
        angleJitterDeg: 90,
        scatter: 0.08,
      },
    },
  },
  {
    id: 'brush.builtin.bristle_flat',
    name: 'Bristle Flat',
    category: 'paint',
    builtin: true,
    engineMode: 'dab',
    // Bristle flat: the fan of bristle tufts arranged across Y sweeps along
    // the stroke tangent (local X) into continuous parallel bristle streaks.
    tip: { kind: 'bitmap', tipAssetId: 'brush.tip.bristle', roundness: 1, angleDeg: 0, followDirection: true, spacing: 0.08 },
    defaults: {
      size: 64,
      opacity: 0.9,
      flow: 0.75,
      dynamics: {
        stabilizer: 0,
        taperStart: 0,
        taperEnd: 0,
        pressureOpacity: true,
        velocity: false,
        sizeJitter: 0.08,
        scatter: 0.02,
      },
    },
  },
  {
    id: 'brush.builtin.thick_paint',
    name: 'Thick Paint',
    category: 'paint',
    builtin: true,
    engineMode: 'dab',
    // Thick paint (gouache): tight spacing + high flow keeps the heavy body
    // deposit above the visibility floor on every texel, so no discrete coin
    // steps show inside the stroke.
    tip: { kind: 'bitmap', tipAssetId: 'brush.tip.gouache', roundness: 1, angleDeg: 0, followDirection: false, spacing: 0.1 },
    defaults: {
      size: 72,
      opacity: 0.95,
      flow: 0.7,
      dynamics: {
        stabilizer: 0,
        taperStart: 0,
        taperEnd: 0,
        pressureOpacity: false,
        velocity: false,
        sizeJitter: 0.12,
        scatter: 0.03,
      },
    },
  },
  {
    id: 'brush.builtin.watercolor',
    name: 'Watercolor',
    category: 'paint',
    builtin: true,
    engineMode: 'dab',
    // Watercolor: tight spacing + light wash flow builds smooth thin films
    // with wet edges — no discrete stamp steps inside the wash.
    tip: { kind: 'bitmap', tipAssetId: 'brush.tip.watercolor', roundness: 1, angleDeg: 0, followDirection: false, spacing: 0.1 },
    defaults: {
      size: 64,
      opacity: 0.45,
      flow: 0.28,
      wetEdges: true,
      dynamics: {
        stabilizer: 0,
        taperStart: 0,
        taperEnd: 0,
        pressureOpacity: false,
        velocity: false,
      },
    },
  },
  {
    id: 'brush.builtin.ink_bleed',
    name: 'Ink Bleed',
    category: 'ink',
    builtin: true,
    engineMode: 'dab',
    // Ink bleed: dense blot with the wet-edge rim reading as the bleed halo.
    tip: { kind: 'bitmap', tipAssetId: 'brush.tip.ink_bleed', roundness: 1, angleDeg: 0, followDirection: false, spacing: 0.25 },
    defaults: {
      size: 48,
      opacity: 0.75,
      wetEdges: true,
      dynamics: {
        stabilizer: 0,
        taperStart: 0,
        taperEnd: 0,
        pressureOpacity: false,
        velocity: false,
      },
    },
  },
  {
    id: 'brush.builtin.canvas_texture',
    name: 'Canvas Texture',
    category: 'texture',
    builtin: true,
    engineMode: 'dab',
    // Canvas texture: the canvas-weave tile rides the S2-2b texture dial —
    // depth seeded at 60% so the weave reads on the first stroke.
    // The tip is the analytic soft round — the WEAVE comes from the S2-2b
    // texture-combine lane (the fixed weave pattern carved into coverage by
    // the texture dials below), which applies to BOTH tip modes.
    tip: { kind: 'analytic', roundness: 1, angleDeg: 0, followDirection: false, hardness: 0, antiAliased: true },
    defaults: {
      size: 64,
      opacity: 0.9,
      texture: { depth: 0.6, scale: 100 },
      dynamics: {
        stabilizer: 0,
        taperStart: 0,
        taperEnd: 0,
        pressureOpacity: false,
        velocity: false,
      },
    },
  },
];

/** Default brush id when a tool has no memory yet. */
export const DEFAULT_BRUSH_ID = 'brush.builtin.hard_round';
