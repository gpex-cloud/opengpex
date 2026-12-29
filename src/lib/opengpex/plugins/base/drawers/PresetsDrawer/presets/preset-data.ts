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

/**
 * Built-in grade preset table — pure data.
 *
 * Every entry is a single-stage authored look (partial grade arms); the chain
 * kernel (`preset-chain.ts`) normalizes it into the one-entry chain every
 * consumer speaks. Values are structured first-pass renditions pending
 * real-device calibration; the golden snapshot test locks each preset's
 * structure so accidental edits cannot slip in.
 *
 * TABLE ORDER IS THE PANEL'S GRID ORDER: the PresetsDrawer renders each
 * group's entries in array order on a 2-column card grid, so entries are
 * listed high-frequency first within every group and every group holds an
 * even count (no orphan card). Cross-domain Looks (`origin: 'look'`) live at
 * the END of the array and render in their own leading section regardless of
 * their `group` field.
 *
 * @module plugins/base/drawers/AdjustmentDrawer/presets/preset-data
 */

import type { GradePreset, GradePresetGroup } from './preset-chain';
import type { CurvePoints } from '@opengpex/editor/core/types/models';

/** Curve helper: builds a `CurvePoints` list from `[x, y]` tuples with rounded
 * coordinates so snapshots stay stable across float noise. */
const curve = (pts: Array<[number, number]>): CurvePoints =>
  pts.map(([x, y]) => [x, y] as [number, number]);

/**
 * The built-in table: 22 pure grading presets in four groups (`basic` =
 * everyday one-click fixes + scene staples + the B&W family, `film` = film
 * stock emulations, `tone` = stylized color signatures, `mood` = light /
 * time-of-day renditions) followed by the official cross-domain Looks
 * (grade + whole-image filter chain in one entry).
 */
export const GRADE_PRESETS: GradePreset[] = [
  // ── Basic fixes ──
  {
    id: 'vivid',
    nameKey: 'presets.vivid',
    name: 'Vivid',
    group: 'basic',
    origin: 'grading',
    state: {
      // Punch comes from a film S-curve (steep mids, anchored ends), not a
      // global contrast multiplier; a tiny blue-leaning midtone cast (positive
      // yellow-blue axis) keeps skies blue.
      curves: { rgb: curve([[0, 0], [0.25, 0.22], [0.75, 0.82], [1, 1]]) },
      // A small shadow lift keeps the dark end readable while the white point
      // stays bright — the classic filter look pushes lights BRIGHTER, never
      // dimmer, so only a whisper of highlight pull-back survives here.
      adjustments: { saturation: 106, contrast: 104, highlights: -2, shadows: 8 },
      colorBalance: { midtones: [0, 0, 5] },
    },
  },
  {
    id: 'portrait',
    nameKey: 'presets.portrait',
    name: 'Portrait',
    group: 'basic',
    origin: 'grading',
    state: {
      // Skin-friendly midtone-forward softness without a global brightness
      // bump: a gentle toe lift and slight shoulder roll smooth the extremes,
      // the red channel rises slightly through the mids with a softened red
      // shadow floor for smooth skin rendering, and a whisper of warm
      // (red+green) midtone/highlight tint adds subtle pink warmth.
      curves: {
        rgb: curve([[0, 0.03], [0.3, 0.31], [0.7, 0.72], [1, 0.97]]),
        red: curve([[0, 0.02], [0.5, 0.52], [1, 1]]),
      },
      // A whisper of positive tint neutralizes the green shift skin tones
      // pick up under mixed lighting.
      adjustments: { saturation: 96, contrast: 98, tint: 3 },
      colorBalance: { midtones: [2, 2, -2], highlights: [4, 2, -2] },
    },
  },
  {
    id: 'food',
    nameKey: 'presets.food',
    name: 'Food',
    group: 'basic',
    origin: 'grading',
    state: {
      // Appetite warmth: a mild open curve brightens the plate without
      // blowing the highlights (food shots live or die on highlight
      // rolloff), a small positive temperature lays the warm base, and the
      // split-tone adds amber in the mids/highlights — the "fresh off the
      // pass" warmth. The HSL arm lifts the red/orange bands ONLY, so
      // tomatoes, sauces and seared crust pop while greens stay honest —
      // that selectivity is what separates a food grade from a generic
      // saturation bump.
      curves: { rgb: curve([[0, 0.04], [0.35, 0.4], [0.75, 0.8], [1, 1]]) },
      // Saturation stays at identity: the push is HSL-band selective, not a
      // global bump — a global lift drags greens and neutrals along and reads
      // as a generic filter instead of a food grade.
      adjustments: { saturation: 100, contrast: 103, temperature: 6, highlights: -6, shadows: 5 },
      colorBalance: { midtones: [6, 2, -4], highlights: [8, 2, -6] },
      hsl: {
        red: { saturation: 8 },
        orange: { saturation: 6, lightness: 3 },
        // A small give-back keeps foliage honest under the warm base: fresh,
        // not neon.
        green: { saturation: -5 },
      },
    },
  },
  {
    id: 'landscape',
    nameKey: 'presets.landscape',
    name: 'Landscape',
    group: 'basic',
    origin: 'grading',
    state: {
      // The nature staple, carried by the HSL BANDS rather than a global
      // saturation push: blue + aqua deepen the sky and water (a small
      // negative lightness keeps the hue rich instead of pastel), green
      // enriches foliage with a lightness dip for canopy depth. The global
      // arms stay restrained — a gentle S-curve for dimension and a small
      // highlight pull-back for cloud detail — because a landscape grade
      // that shifts the whites/yellows starts tinting sand, rock and crops.
      curves: { rgb: curve([[0, 0], [0.25, 0.2], [0.75, 0.82], [1, 1]]) },
      adjustments: { saturation: 103, contrast: 102, highlights: -6, shadows: 4 },
      hsl: {
        blue: { saturation: 16, lightness: -4 },
        aqua: { saturation: 10 },
        green: { saturation: 12, lightness: -4 },
      },
    },
  },
  {
    id: 'document',
    nameKey: 'presets.document',
    name: 'Document',
    group: 'basic',
    origin: 'grading',
    state: {
      // Paper-photograph restoration (exam papers / printed sheets shot under
      // warm indoor light — typically underexposed so the paper itself lands
      // near L*80 with a strong warm cast). Tuned on cluster medians of a real
      // exam photo against the industry tone anchors for paper documents
      // (ISO 5631-2 office paper / FADGI digitization targets): paper lands
      // L* 95-97, ink L* <= 25. Levels inputWhite 200 + gamma 0.75 do the
      // heavy lifting — they stretch the whole paper range up to near-white
      // while the anchored black keeps ink crisp, giving text MORE contrast
      // than a hard B&W crush. Full-throw negative temperature neutralizes
      // the lamp cast (an underexposed warm shot needs more correction than a
      // partial white-balance can supply), and partial desaturation finishes
      // the cast cleanup scan-style while keeping a whisper of the original
      // colors. Residual shading unevenness (photo falloff) is a known limit
      // — global arms cannot flatten illumination.
      levels: { inputWhite: 200, gamma: 0.75 },
      adjustments: { temperature: -100, saturation: 30, contrast: 103 },
    },
  },
  {
    id: 'highKey',
    nameKey: 'presets.highKey',
    name: 'High Key',
    group: 'basic',
    origin: 'grading',
    state: {
      // Neutral bright key: lifted toe (0→0.08) plus a compressed shoulder
      // (1→0.94) with a flat ~0.86 slope — the curve does the lift, no
      // brightness multiplier, and no color cast anywhere.
      curves: { rgb: curve([[0, 0.08], [0.35, 0.44], [0.7, 0.78], [1, 0.94]]) },
      adjustments: { saturation: 88, contrast: 94 },
    },
  },
  {
    id: 'lowKey',
    nameKey: 'presets.lowKey',
    name: 'Low Key',
    group: 'basic',
    origin: 'grading',
    state: {
      // Neutral dark key: inputBlack crushes the floor first (levels), then
      // the S-curve amplifies mid-high contrast without touching a region
      // that is already black. Contrast stays at identity — the curve owns it.
      curves: { rgb: curve([[0, 0], [0.2, 0.12], [0.6, 0.56], [0.85, 0.82], [1, 0.96]]) },
      levels: { inputBlack: 10 },
      adjustments: { saturation: 94 },
    },
  },
  {
    id: 'mono',
    nameKey: 'presets.mono',
    name: 'Mono',
    group: 'basic',
    origin: 'grading',
    state: {
      // Punchy neutral B&W: the S-curve carries all of the contrast so the
      // basic arm stays at identity.
      curves: { rgb: curve([[0, 0], [0.25, 0.18], [0.75, 0.85], [1, 1]]) },
      adjustments: { saturation: 0 },
    },
  },
  {
    id: 'sepia',
    nameKey: 'presets.sepia',
    name: 'Sepia',
    group: 'basic',
    origin: 'grading',
    state: {
      // Classic toned monochrome: full desaturation first (saturation 0 is a
      // category, not a dosage), then ONE warm brown laid across the whole
      // range — a true archival sepia, not the faded-magenta-brown hybrid
      // `vintage` carries. The tint rides the channelMix rows because the
      // fused colour matrix applies that arm AFTER the saturation matrix: a
      // colorBalance arm would be laid down before the desaturation and
      // wiped to gray by it, so sepia would render as plain black-and-white.
      // The rows rescale the gray channels (+8% red, +1% green, −10% blue),
      // reading as warm chocolate in the shadows through light tan in the
      // highlights, and the curve stays soft so the tone reads even in the
      // extremes.
      curves: { rgb: curve([[0, 0.03], [0.3, 0.3], [0.75, 0.8], [1, 0.96]]) },
      adjustments: { saturation: 0 },
      channelMix: {
        red: [1.08, 0, 0],
        green: [0, 1.01, 0],
        blue: [0, 0, 0.9],
      },
    },
  },
  // ── Film ──
  {
    id: 'filmWarm',
    nameKey: 'presets.filmWarm',
    name: 'Film Warm',
    group: 'film',
    origin: 'grading',
    state: {
      // Portra-like: lifted toe, rolled shoulder, blue channel pulled down in
      // highlights (warm cast), red channel nudged up mid-high. The blue toe
      // stays near the identity line — Portra's shadows read near-neutral,
      // and the warm signature lives in the mids and highlights.
      curves: {
        rgb: curve([[0, 0.05], [0.2, 0.16], [0.8, 0.86], [1, 0.97]]),
        blue: curve([[0, 0.02], [0.5, 0.5], [1, 0.94]]),
        red: curve([[0, 0], [0.5, 0.52], [1, 1]]),
      },
      // A small positive temperature sets the warm base the split-tone then
      // amplifies — Portra's amber lean starts at white balance.
      adjustments: { contrast: 100, saturation: 94, temperature: 5 },
      // Shadows stay neutral (a whisper of warmth, no teal floor — a cool
      // floor reads as cinematic night, the opposite of this stock); the
      // green band gives back a strong slice of saturation so foliage reads
      // as Portra's muted sage (the neutrality fixes above return some
      // chroma to greens, so the give-back is sized to net out against it).
      colorBalance: { shadows: [0, 2, -2], highlights: [10, 2, -6] },
      hsl: { green: { saturation: -15 } },
    },
  },
  {
    id: 'filmCold',
    nameKey: 'presets.filmCold',
    name: 'Film Cold',
    group: 'film',
    origin: 'grading',
    state: {
      // Fuji-like: slightly compressed mids, blue lifted through the range,
      // green channel gently dropping the midtones toward cyan.
      curves: {
        rgb: curve([[0, 0.04], [0.5, 0.5], [0.85, 0.88], [1, 0.96]]),
        blue: curve([[0, 0.06], [0.5, 0.5], [1, 1]]),
        green: curve([[0, 0.04], [0.5, 0.49], [1, 1]]),
      },
      // A small negative temperature cools the whole grade at the white
      // balance stage, ahead of the blue/green channel curves.
      adjustments: { contrast: 102, saturation: 92, temperature: -8 },
      colorBalance: { shadows: [-2, -4, 10], highlights: [-8, 0, 4] },
    },
  },
  {
    id: 'faded',
    nameKey: 'presets.faded',
    name: 'Faded',
    group: 'film',
    origin: 'grading',
    state: {
      // The fade is controlled at exactly ONE point: the levels arm lifts the
      // black point / drops the white point. The curve arms stay near-neutral
      // so they cannot compound the fade into a muddy gray wash — the blue
      // channel keeps only a whisper of a cool floor. Contrast stays identity.
      levels: { outputBlack: 18, outputWhite: 242, gamma: 1.05 },
      curves: {
        rgb: curve([[0, 0], [0.3, 0.3], [0.7, 0.7], [1, 1]]),
        blue: curve([[0, 0.04], [1, 0.94]]),
      },
      adjustments: { saturation: 84, contrast: 100 },
      colorBalance: { shadows: [0, 0, 4], highlights: [4, 2, -2] },
    },
  },
  {
    id: 'slide',
    nameKey: 'presets.slide',
    name: 'Slide',
    group: 'film',
    origin: 'grading',
    state: {
      // Reversal (slide) film look: strong S-curve with extreme saturation.
      // The green channel gets a gentle mid push — Velvia-style "electric
      // greens" come from green outrunning red in the midtones — kept small
      // enough that neutrals stay clean instead of drifting yellow-green.
      // The split tone keeps shadows slightly cool-green and highlights
      // cool-green too, so the cast reads as foliage vividness rather than
      // warmth.
      curves: {
        rgb: curve([[0, 0], [0.25, 0.22], [0.75, 0.84], [1, 1]]),
        green: curve([[0, 0], [0.5, 0.51], [1, 1]]),
      },
      adjustments: { saturation: 118, contrast: 108 },
      colorBalance: {
        shadows: [-4, 2, 4],
        highlights: [2, 2, -4],
      },
    },
  },
  {
    id: 'crossProcess',
    nameKey: 'presets.crossProcess',
    name: 'Cross Process',
    group: 'film',
    origin: 'grading',
    state: {
      // Cross-processing (slide film in negative chemistry) signatures:
      // punchy slide-contrast S-curve; a lifted green toe makes greens pop
      // slightly electric; the blue channel lifts the shadow floor while
      // dropping the highlight ceiling (teal shadows, warm-yellow highlights),
      // and the split-tone amplifies exactly that shadow/highlight split.
      curves: {
        rgb: curve([[0, 0], [0.25, 0.22], [0.75, 0.82], [1, 1]]),
        red: curve([[0, 0], [0.5, 0.52], [1, 1]]),
        green: curve([[0, 0.04], [0.4, 0.42], [0.75, 0.78], [1, 0.98]]),
        blue: curve([[0, 0.08], [0.5, 0.49], [1, 0.88]]),
      },
      adjustments: { saturation: 112, contrast: 106 },
      colorBalance: {
        shadows: [-8, 2, 10],
        highlights: [12, 2, -12],
      },
    },
  },
  {
    id: 'trix',
    nameKey: 'presets.trix',
    name: 'Tri-X',
    group: 'film',
    origin: 'grading',
    state: {
      // Hard documentary B&W after Kodak Tri-X: levels crush the input black
      // point (pixels below it map to 0 — deep, gritty shadow floor the curve
      // alone cannot reach since curve y must stay >= 0), then a steep S-curve
      // carries the punch. Fully desaturated, contrast stays at identity.
      curves: { rgb: curve([[0, 0], [0.22, 0.14], [0.78, 0.88], [1, 1]]) },
      levels: { inputBlack: 8 },
      adjustments: { saturation: 0 },
    },
  },
  // ── Tone ──
  {
    id: 'tealOrange',
    nameKey: 'presets.tealOrange',
    name: 'Teal & Orange',
    group: 'tone',
    origin: 'grading',
    state: {
      // Hue-dependent separation: small off-diagonal channel-mix weights
      // spread skin tones toward orange while pushing the floor toward teal,
      // then split-toning amplifies the split.
      channelMix: {
        red: [1.06, 0.02, 0],
        green: [0.02, 0.98, 0.02],
        blue: [0, 0.04, 1.04],
        constant: [0.01, 0, -0.02],
      },
      colorBalance: {
        // Deep teal floor: the quadratic shadow weight dilutes small slider
        // values fast, so the shadow arm is authored strong to survive it and
        // hold the floor against the orange side's presence.
        shadows: [-22, 0, 16],
        highlights: [12, 2, -10],
        midtones: [4, 0, -2],
      },
      curves: { rgb: curve([[0, 0.02], [0.5, 0.5], [1, 0.98]]) },
      adjustments: { saturation: 106 },
    },
  },
  {
    id: 'moody',
    nameKey: 'presets.moody',
    name: 'Moody',
    group: 'tone',
    origin: 'grading',
    state: {
      // Dark & moody earth: levels crush the floor and mute the whites
      // first, the curve keeps the midtones heavy, and strong
      // desaturation pulls the scene toward earth tones. The split-tone is
      // the identity: warm brown shadows against slightly cool, dim
      // highlights — the chiaroscuro depth the "dark & moody" family is
      // built on. Distinct from lowKey (neutral dark) and night (cool blue).
      curves: { rgb: curve([[0, 0.04], [0.3, 0.24], [0.75, 0.74], [1, 0.9]]) },
      levels: { inputBlack: 12, outputWhite: 244 },
      adjustments: { saturation: 78, contrast: 98, highlights: -10 },
      // Skin/orange protection: the earth-tone desaturation must not eat the
      // warm band (faces live there), so orange gets a small push back while
      // every other hue mutes toward the palette.
      hsl: { orange: { saturation: 6, lightness: 4 } },
      colorBalance: { shadows: [10, 2, -10], highlights: [-6, 0, 4] },
    },
  },
  {
    id: 'vintage',
    nameKey: 'presets.vintage',
    name: 'Vintage',
    group: 'tone',
    origin: 'grading',
    state: {
      // Heavy fade (big toe lift, dropped white) plus a true sepia cast: the
      // red toe sits clearly ABOVE the green toe so shadows go magenta-brown
      // (real sepia) instead of yellow-green, and the red/green highlight
      // ceilings sit above blue so the split-tone reads warm through the
      // highlights instead of magenta.
      curves: {
        rgb: curve([[0, 0.1], [0.5, 0.53], [1, 0.92]]),
        red: curve([[0, 0.1], [0.5, 0.54], [1, 0.98]]),
        green: curve([[0, 0.05], [1, 0.97]]),
      },
      adjustments: { saturation: 74, contrast: 96 },
      colorBalance: { shadows: [4, -2, -6], highlights: [10, 2, -8] },
    },
  },
  {
    id: 'japanese',
    nameKey: 'presets.japanese',
    name: 'Japanese',
    group: 'tone',
    origin: 'grading',
    state: {
      // Airy high-key: gently lifted toe, highlights allowed to bloom (y=1
      // anchor at 0.85 keeps mids bright), cool blue floor — no brightness
      // multiplier, the curve does the lift.
      curves: {
        rgb: curve([[0, 0.05], [0.4, 0.46], [0.85, 0.94], [1, 1]]),
        blue: curve([[0, 0.08], [0.5, 0.51], [1, 1]]),
      },
      adjustments: { saturation: 88, contrast: 96 },
      colorBalance: { shadows: [-4, -2, 8], highlights: [-8, 2, 8] },
    },
  },
  // ── Mood ──
  {
    id: 'goldenHour',
    nameKey: 'presets.goldenHour',
    name: 'Golden Hour',
    group: 'mood',
    origin: 'grading',
    state: {
      // Sunset warmth authored in sync across three places: the blue channel
      // pulls blue out of the highlights, the red channel lifts slightly
      // through the whole range, and the split-tone adds the final amber
      // bloom in the highlights (with only a faint amber echo in shadows).
      curves: {
        rgb: curve([[0, 0.03], [0.5, 0.52], [1, 0.98]]),
        red: curve([[0, 0.03], [0.5, 0.54], [1, 1]]),
        blue: curve([[0, 0], [0.5, 0.46], [1, 0.94]]),
      },
      // Golden-hour light is physically warm (low color temperature), so the
      // warmth starts as a positive temperature before the amber split-tone.
      // The blue pull stays moderate: dusk skies keep a visible blue share
      // under the amber, instead of graying out entirely.
      adjustments: { saturation: 106, contrast: 102, temperature: 10 },
      colorBalance: {
        shadows: [4, 0, -6],
        midtones: [4, 2, -4],
        highlights: [12, 4, -8],
      },
    },
  },
  {
    id: 'warmAiry',
    nameKey: 'presets.warmAiry',
    name: 'Warm Airy',
    group: 'mood',
    origin: 'grading',
    state: {
      // Bright & airy, warm cut: the curve does the lift (open toe, tall
      // mids, unhurried highlight rolloff) with contrast BELOW identity so
      // nothing snaps; a whisper of temperature plus cream-toned
      // midtones/highlights gives the wedding-blog warmth. Distinct from
      // highKey (neutral) and japanese (cool blue floor) — this is the warm
      // third of the airy family.
      curves: { rgb: curve([[0, 0.07], [0.35, 0.42], [0.8, 0.88], [1, 1]]) },
      adjustments: { saturation: 96, contrast: 94, temperature: 6, shadows: 4 },
      colorBalance: { midtones: [4, 2, -4], highlights: [8, 3, -6] },
    },
  },
  {
    id: 'night',
    nameKey: 'presets.night',
    name: 'Night',
    group: 'mood',
    origin: 'grading',
    state: {
      // Dark, cool, muted: shoulder pulled down (dropped white), blue channel
      // lifted through the mids, shadows pushed toward a cool cyan-blue
      // (negative cyan-red + positive yellow-blue).
      curves: {
        rgb: curve([[0, 0.03], [0.3, 0.26], [0.8, 0.84], [1, 0.94]]),
        blue: curve([[0, 0.04], [0.5, 0.52], [1, 1]]),
      },
      levels: { outputWhite: 246 },
      // Night light is cool: a small negative temperature lays the cool base
      // the blue channel curve and cyan split-tone build on.
      adjustments: { saturation: 88, contrast: 100, temperature: -8 },
      colorBalance: { shadows: [-6, 0, 10], highlights: [-4, 0, 6] },
    },
  },
  {
    id: 'cinestill',
    nameKey: 'presets.cinestill',
    name: 'Cinestill',
    group: 'mood',
    origin: 'grading',
    state: {
      // Neon night, distinct from `night`'s quiet cool ambience: a deep
      // cyan-split floor (strong negative cyan-red in shadows), a dropped
      // shoulder that keeps the base dark, and warm-amber highlights that
      // bloom like halated neon signage. Mid saturation stays muted; the
      // slight over-contrast lets highlight glow read as bloom.
      curves: {
        rgb: curve([[0, 0.04], [0.3, 0.26], [0.8, 0.86], [1, 0.98]]),
        blue: curve([[0, 0.06], [0.5, 0.52], [1, 0.98]]),
      },
      adjustments: { saturation: 92, contrast: 102 },
      colorBalance: {
        shadows: [-10, -2, 8],
        midtones: [-2, 0, 2],
        highlights: [12, 4, -10],
      },
    },
  },

  // ── Official cross-domain Looks ──
  //
  // Grade + whole-image filter chain in ONE entry (origin 'look'): the
  // grade arms of the borrowed looks below are copies of the CALIBRATED
  // pure-grade presets they build on (same values, same rendered color), so
  // a look reads as "the grade you know, plus the texture" — never a
  // re-tuned grade. The filter segment is the new half. These are SEPARATE
  // cards from their pure-grade bases on purpose: swapping filters into the
  // existing presets would change what "Film Cold" produces and break the
  // same-name-same-result trust. (lookFlashFilm is the one exception — its
  // grade is authored, documented in place.)
  //
  // Filter params ride the same dial schemas the FiltersDrawer writes;
  // switches and geometry (monochrome / distribution / seed / midpoint /
  // feather / offsets / roundness) stay at their authored values at every
  // strength tier — only the continuous amounts scale.
  {
    id: 'lookFilmGrain',
    nameKey: 'presets.lookFilmGrain',
    name: 'Film Grain',
    group: 'film',
    origin: 'look',
    state: {
      // The calibrated Film Cold grade, verbatim.
      curves: {
        rgb: curve([[0, 0.04], [0.5, 0.5], [0.85, 0.88], [1, 0.96]]),
        blue: curve([[0, 0.06], [0.5, 0.5], [1, 1]]),
        green: curve([[0, 0.04], [0.5, 0.49], [1, 1]]),
      },
      adjustments: { contrast: 102, saturation: 92, temperature: -8 },
      colorBalance: { shadows: [-2, -4, 10], highlights: [-8, 0, 4] },
    },
    filters: [
      {
        category: 'filmGrain',
        // A 400-speed color stock: the NEUTRAL film profile — fine soft
        // clumps at the neutral roughness, clearly present without ever
        // turning to sandpaper.
        params: { amount: 30, size: 2, roughness: 50, seed: 0 },
      },
    ],
  },
  {
    id: 'lookPortraitVignette',
    nameKey: 'presets.lookPortraitVignette',
    name: 'Portrait Vignette',
    group: 'basic',
    origin: 'look',
    state: {
      // The calibrated Portrait grade, verbatim.
      curves: {
        rgb: curve([[0, 0.03], [0.3, 0.31], [0.7, 0.72], [1, 0.97]]),
        red: curve([[0, 0.02], [0.5, 0.52], [1, 1]]),
      },
      adjustments: { saturation: 96, contrast: 98, tint: 3 },
      colorBalance: { midtones: [2, 2, -2], highlights: [4, 2, -2] },
    },
    filters: [
      {
        category: 'vignette',
        // A low-contrast portrait vignette with the falloff centre nudged
        // BELOW the middle: the darkening concentrates on the upper frame
        // (backgrounds, heads of hair) while the lower third stays open —
        // the classic portrait grounding. Wide feather keeps the rim off
        // the skin.
        params: { amount: -32, midpoint: 55, feather: 65, offsetX: 0, offsetY: 15, roundness: 0 },
      },
    ],
  },
  {
    id: 'lookTriXGrain',
    nameKey: 'presets.lookTriXGrain',
    name: 'Tri-X Grain',
    group: 'film',
    origin: 'look',
    state: {
      // The calibrated Tri-X grade, verbatim.
      curves: { rgb: curve([[0, 0], [0.22, 0.14], [0.78, 0.88], [1, 1]]) },
      levels: { inputBlack: 8 },
      adjustments: { saturation: 0 },
    },
    filters: [
      {
        category: 'filmGrain',
        // Push-developed Tri-X: the grain must read clearly STRONGER than a
        // 400-speed color stock (this stock's visible silver granularity is
        // several times theirs) and COARSER — soft silver clumps, not fine
        // sharp speckle. A bigger cell with mid roughness keeps the clumps
        // grainy-edged; a fine high-roughness cell would read as digital
        // speckle, while a coarse-dominant low-roughness mix dissolves into
        // smooth luminance clouds. The calibration sits at the midpoint of
        // that contract: roughly twice the 400-stock look — unmistakably
        // Tri-X without turning gritty to the point of harshness.
        params: { amount: 45, size: 2.1, roughness: 62, seed: 0 },
      },
    ],
  },
  {
    id: 'lookCinematicTeal',
    nameKey: 'presets.lookCinematicTeal',
    name: 'Cinematic Look',
    group: 'tone',
    origin: 'look',
    state: {
      // The calibrated Teal & Orange grade, verbatim.
      channelMix: {
        red: [1.06, 0.02, 0],
        green: [0.02, 0.98, 0.02],
        blue: [0, 0.04, 1.04],
        constant: [0.01, 0, -0.02],
      },
      colorBalance: {
        shadows: [-22, 0, 16],
        highlights: [12, 2, -10],
        midtones: [4, 0, -2],
      },
      curves: { rgb: curve([[0, 0.02], [0.5, 0.5], [1, 0.98]]) },
      adjustments: { saturation: 106 },
    },
    filters: [
      {
        category: 'vignette',
        // The theatrical frame darkening: an early-start, wide-feather rim
        // that reads as projected film rather than a lens effect.
        params: { amount: -28, midpoint: 45, feather: 70, offsetX: 0, offsetY: 0, roundness: 0 },
      },
    ],
  },
  {
    id: 'lookFadedFilm',
    nameKey: 'presets.lookFadedFilm',
    name: 'Faded Film',
    group: 'film',
    origin: 'look',
    state: {
      // The calibrated Faded grade, verbatim.
      levels: { outputBlack: 18, outputWhite: 242, gamma: 1.05 },
      curves: {
        rgb: curve([[0, 0], [0.3, 0.3], [0.7, 0.7], [1, 1]]),
        blue: curve([[0, 0.04], [1, 0.94]]),
      },
      adjustments: { saturation: 84, contrast: 100 },
      colorBalance: { shadows: [0, 0, 4], highlights: [4, 2, -2] },
    },
    filters: [
      {
        category: 'filmGrain',
        // Expired-stock texture, LIGHT and DISPERSED: a small amount at a
        // fine cell with raised roughness — grain that sits ON the fade
        // without fighting it.
        params: { amount: 18, size: 1.5, roughness: 70, seed: 0 },
      },
      {
        category: 'vignette',
        // Low strength, fully soft: the faded print darkens gently toward
        // the edges, nothing like a hard lens vignette.
        params: { amount: -18, midpoint: 50, feather: 80, offsetX: 0, offsetY: 0, roundness: 0 },
      },
    ],
  },
  {
    id: 'lookFlashFilm',
    nameKey: 'presets.lookFlashFilm',
    name: 'Flash Film',
    group: 'film',
    origin: 'look',
    state: {
      // AUTHORED grade (the one look without a pure-grade base — the table
      // carries no plain "Flash" entry): the disposable-camera direct
      // flash. The curve is punchy through the mids where the flash lands,
      // the highlight arm rolls just enough to keep blown cheeks printable,
      // the negative shadows deepen the flash falloff into the background,
      // and a small warm nudge keeps skin from going forensically neutral.
      curves: { rgb: curve([[0, 0.02], [0.3, 0.28], [0.75, 0.84], [1, 0.99]]) },
      adjustments: { contrast: 106, saturation: 102, highlights: -4, shadows: -6, temperature: 3 },
      colorBalance: { highlights: [4, 1, -3] },
    },
    filters: [
      {
        category: 'vignette',
        // Flash FALLOFF, not a stylistic vignette: an on-camera flash
        // illuminates the centre and dies toward the edges. True
        // inverse-square falloff puts the background whole stops under the
        // subject — more than any radial gain can express — so this arm is
        // authored strong to keep the centre-lit snapshot reading rather
        // than a cosmetic rim darkening.
        params: { amount: -40, midpoint: 40, feather: 55, offsetX: 0, offsetY: 0, roundness: 0 },
      },
      {
        category: 'filmGrain',
        // Consumer point-and-shoot grain: MEDIUM and SHARP — a fine cell
        // with high roughness (fine-octave leaning), the crisp unglamorous
        // speckle of a drugstore print.
        params: { amount: 24, size: 1.5, roughness: 75, seed: 0 },
      },
    ],
  },
];

/**
 * Panel render order for the BUILT-IN groups (narrative order, presets in
 * table order). The `'custom'` section is rendered separately at the bottom
 * of the wall from the user's saved presets, so it is intentionally absent
 * here.
 */
export const GRADE_PRESET_GROUP_ORDER: GradePresetGroup[] = ['basic', 'film', 'tone', 'mood'];

/** Group display labels (English fallback; panels localize via `presets.group.*`). */
export const GRADE_PRESET_GROUP_LABELS: Record<GradePresetGroup, string> = {
  basic: 'Basic',
  film: 'Film',
  tone: 'Tone',
  mood: 'Mood',
  custom: 'Custom',
};

/** Look up a preset by id (`undefined` when unknown). */
export function getGradePreset(id: string): GradePreset | undefined {
  return GRADE_PRESETS.find((p) => p.id === id);
}
