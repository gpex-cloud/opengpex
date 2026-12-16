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
        sizeJitter: 0.6,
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
    name: 'Sponge',
    category: 'texture',
    builtin: true,
    engineMode: 'dab',
    // Sponge: the porous dome tile stamps with moderate spacing so the pores
    // stay visible instead of filling in across tight overlaps.
    tip: { kind: 'bitmap', tipAssetId: 'brush.tip.sponge', roundness: 1, angleDeg: 0, followDirection: false, spacing: 0.45 },
    defaults: {
      size: 64,
      opacity: 0.9,
      dynamics: {
        stabilizer: 0,
        taperStart: 0,
        taperEnd: 0,
        pressureOpacity: false,
        velocity: false,
        sizeJitter: 0.2,
        angleJitterDeg: 45,
        scatter: 0.05,
      },
    },
  },
];

/** Default brush id when a tool has no memory yet. */
export const DEFAULT_BRUSH_ID = 'brush.builtin.hard_round';
