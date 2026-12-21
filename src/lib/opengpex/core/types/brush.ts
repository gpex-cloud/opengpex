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
 * Brush library types: the tool-independent brush tip / dynamics / definition
 * model shared by every stroke-semantics tool (brush, eraser, retouch).
 *
 * Layering note: this module must stay free of imports from the plugin layer
 * — plugins depend on core, never the reverse. Legacy preset migration is
 * therefore expressed against the `BrushDynamics` structure below.
 */

/** Tools that consume the shared brush library and keep per-tool memories. */
export type BrushConsumerTool = 'brush' | 'eraser' | 'retouch';

/** Library browsing categories, in display order. */
export type BrushCategory = 'basic' | 'ink' | 'calligraphy' | 'sketch' | 'paint' | 'texture' | 'custom';

/**
 * The brush tip shape.
 *
 * `analytic` tips are rendered by the vector capsule renderer: the capsule
 * distance field is evaluated in a tip frame that is rotated by `angleDeg`
 * and has its minor axis scaled by `roundness` (1 = circle). `bitmap` tips
 * are rendered by the dab engine stamping a grayscale tip asset along the
 * stroke.
 */
export type BrushTip =
  | {
      readonly kind: 'analytic';
      /** Minor-to-major axis ratio, 0.05..1 (1 = circle, < 1 = flat/calligraphic). */
      readonly roundness: number;
      /** Base tip rotation in degrees (0..180). */
      readonly angleDeg: number;
      /** Rotate the tip along the stroke tangent direction instead of staying fixed. */
      readonly followDirection: boolean;
      /** Soft-edge fraction, 0..1 (1 = hard edge). */
      readonly hardness: number;
      /** Smoothstep AA on the coverage edge; false = binary hard edge. */
      readonly antiAliased: boolean;
    }
  | {
      readonly kind: 'bitmap';
      /** Built-in or user-imported grayscale alpha tip asset id. */
      readonly tipAssetId: string;
      /** Minor-to-major axis ratio applied to the stamped tip, 0.05..1. */
      readonly roundness: number;
      /** Base tip rotation in degrees (0..180). */
      readonly angleDeg: number;
      /** Rotate the tip along the stroke tangent direction instead of staying fixed. */
      readonly followDirection: boolean;
      /** Stamp spacing relative to the tip diameter (0.02..2.0). */
      readonly spacing: number;
    };

/**
 * Input-response dynamics shared by both engine modes. Units are normalized
 * fractions (0..1) unless noted. There is intentionally no `pressureSize`
 * toggle: the width lane always follows pressure today, and a turn-off
 * switch is a separate UX decision outside the brush library scope.
 */
export interface BrushDynamics {
  /** Rope-model stabilizer slack in screen px (0 = off). */
  readonly stabilizer: number;
  /** Taper fraction at stroke start (0 = round cap). */
  readonly taperStart: number;
  /** Taper fraction at stroke end (0 = round cap). */
  readonly taperEnd: number;
  /** Pen pressure modulates per-point ink opacity. */
  readonly pressureOpacity: boolean;
  /** Fast-thin / slow-thick velocity dynamics. */
  readonly velocity: boolean;
  /**
   * Dab-engine jitter amplitudes (texture-stamp brushes only; absent/0 = off).
   * `sizeJitter` scales the stamp diameter (0..1 fraction, bipolar around 1);
   * `angleJitterDeg` adds a bipolar rotation in degrees; `scatter` offsets the
   * stamp position by up to this fraction of the diameter — unlike the other
   * two it may exceed 1 (the slider tops out at 400% = 4.0 diameters; built-in
   * texture brushes stay in the 0..0.1 band). All three derive from the stroke
   * seed in the deterministic sampler, so preview and bake land the identical
   * stamps.
   */
  readonly sizeJitter?: number;
  readonly angleJitterDeg?: number;
  readonly scatter?: number;
  /**
   * Airbrush dwell spraying: while the pointer holds still, the gesture keeps
   * appending timestamped dwell ticks and the dab sampler derives stamps from
   * them, so ink builds up under a stationary pen. Dab-engine-only (the
   * vector extrude has no stamp stream to feed); absent = off.
   */
  readonly airbrush?: boolean;
  /**
   * Pressure-TRANSFER dials (dab engine only; absent/0 = off): how strongly
   * the RAW pen pressure pulls the per-stamp deposition toward zero.
   * `transferFlow` scales the per-stamp ink fraction by mix(1, p, amount),
   * `transferOpacity` an independent second lane in the same form — the
   * Photoshop "Transfer" pair with Control pinned to Pen Pressure. These are
   * INPUT-RESPONSE dynamics (they read the pressure lane like
   * `pressureOpacity` does), so they live on `BrushDynamics` — unlike `flow` /
   * `wetEdges`, which are unconditional deposition semantics on `defaults`.
   * They compose multiplicatively with both: the point alpha lane keeps its
   * pressureOpacity toggle semantics and Transfer keeps responding even with
   * that toggle off.
   */
  readonly transferFlow?: number;
  readonly transferOpacity?: number;
  /**
   * Color-dynamics jitter amplitudes (dab engine only; absent/0 = off): how
   * far each stamp's colour may wander from the brush colour — hue (0..1 of
   * a full hue-circle turn), saturation and brightness (0..1 additive /
   * multiplicative fractions around the stamp's own value, defined over the
   * working-gamut linear colour). Input-response dynamics seeded per stamp
   * from the stream index in the SHADER (they never enter the sampler, like
   * the other shader-side modulations); absent = off.
   */
  readonly colorJitterHue?: number;
  readonly colorJitterSat?: number;
  readonly colorJitterBri?: number;
}

/** Rendering route: lossless vector capsules vs textured dab stamping. */
export type BrushEngineMode = 'vector' | 'dab';

/** One brush library entry (factory-built-in or user custom). */
export interface BrushDefinition {
  /** Stable id. Built-ins use the `brush.builtin.` prefix (same namespace convention as cmd/signal ids); customs keep their creation id. */
  readonly id: string;
  readonly name: string;
  readonly category: BrushCategory;
  /** True for factory entries that are never persisted and never editable in place. */
  readonly builtin: boolean;
  /** 'vector' = StrokeRenderer path; 'dab' = textured stamp path. */
  readonly engineMode: BrushEngineMode;
  readonly tip: BrushTip;
  /** Parameter seeds applied when the brush is picked. */
  readonly defaults: {
    readonly size?: number;
    readonly opacity?: number;
    /**
     * Per-stamp ink fraction 0..1 (dab engine; same 0..1 domain as opacity,
     * but applied per stamp instead of per layer). Each stamp lands at the
     * trajectory alpha × flow and overlapping stamps rebuild ink through
     * source-over accumulation. Absent = 1 (full per-stamp ink — the
     * pre-flow behavior).
     */
    readonly flow?: number;
    /**
     * Dab-engine wet edges: remodulate every stamp's coverage by its own
     * screen-space rate of change so the tip shape's edge band deposits
     * enhanced while the flat interior attenuates (watercolor-style darker
     * rim). Like `flow` this is a deposition semantic, not an input dynamic —
     * it lives on `defaults` directly, NOT inside `BrushDynamics`. Absent =
     * off (the pre-wet-edges behavior). It never enters the per-stamp alpha
     * lane: the modulation is per PIXEL in the shader, unlike flow which
     * multiplies the whole stamp.
     */
    readonly wetEdges?: boolean;
    /** Per-stamp texture-carve dials (the Texture group's Depth / Scale
     *  seeds; absent = the dials default to off/100). Carved per-stamp by
     *  the S2-2b texture-combine lane. */
    readonly texture?: {
      readonly depth?: number;
      readonly scale?: number;
      /** The builtin texture-pattern name (BUILTIN_TEXTURE_NAMES) to carve
       *  with; absent = the default canvas weave. */
      readonly pattern?: string;
    };
    /**
     * Dab-engine noise-dissolve fraction 0..1 seed (absent = off): the same
     * dial the panel exposes as a 0..100 percent slider, stored here as the
     * deposition fraction like `texture.depth`. Like `flow` / `wetEdges` it is
     * an unconditional deposition semantic on `defaults`, not an input
     * dynamic. No builtin ships it today — the field exists so a definition
     * CAN carry the salt-and-pepper dissolve as its factory look (the coverage
     * producer arms it verbatim, keeping every tool's stroke shape identical).
     */
    readonly noise?: number;
    readonly dynamics: BrushDynamics;
  };
}

/**
 * Per-brush tuned values — the user-dialed snapshot remembered for a brush
 * across picks (the LayerEffectsDrawer "params live on the instance" pattern:
 * sliders are a live projection of the ACTIVE brush's tuned entry, and
 * picking a brush restores its own values instead of library defaults).
 * Stored in library units (fractions 0..1), unlike the 0..100 slider keys.
 */
export interface BrushTunedParams {
  /** Tip diameter, logical px (already in px units, not a fraction). */
  size: number;
  readonly opacity: number;
  /**
   * Per-stamp ink fraction snapshot, 0..1 (dab engine; same domain as
   * `opacity`). Optional for backward compatibility: entries persisted by
   * releases predating flow normalize to 1 (= the old behavior).
   */
  readonly flow?: number;
  /**
   * Stamp spacing as a percent of the tip diameter — the engine's
   * stamp-spacing clamp in percent, 2..200 (slider-scale like the texture
   * dials). Retouch-posture-owned: the retouch panel's Spacing dial writes
   * it; the brush posture has no spacing dial and never writes it.
   * Absent = the definition's own spacing (a bitmap tip's authored value, the
   * engine default for an analytic dab tip) — an entry that predates the field
   * never dialed it.
   */
  readonly spacing?: number;
  /**
   * Dab-engine wet edges snapshot (see `BrushDefinition.defaults.wetEdges`).
   * Optional for backward compatibility: entries persisted by releases
   * predating wet edges normalize to false (= the old behavior).
   */
  readonly wetEdges?: boolean;
  readonly hardness: number;
  readonly antiAliased: boolean;
  /** Tip minor-to-major axis ratio 0.05..1 (1 = round). */
  readonly roundness: number;
  /** Fixed tip rotation in degrees 0..180. */
  readonly angleDeg: number;
  /** Rotate the tip along the stroke tangent. */
  readonly followDirection: boolean;
  readonly stabilizer: number;
  readonly taperStart: number;
  readonly taperEnd: number;
  readonly pressureOpacity: boolean;
  readonly velocity: boolean;
  /**
   * Dab-engine texture jitter dial snapshot (texture-stamp brushes only;
   * absent = the definition's own dynamics rule). Slider-scale values:
   * sizeJitter is 0..100 percent, scatter is 0..400 percent (the widened
   * spatter ceiling), angleJitterDeg is 0..90 degrees — the panel converts
   * to the dynamics fractions on write.
   */
  readonly sizeJitter?: number;
  readonly angleJitterDeg?: number;
  readonly scatter?: number;
  /**
   * Dab-engine texture-combine dial snapshot (texture-stamp brushes only;
   * absent = off). Slider-scale values like the jitter dials: textureDepth is
   * 0..100 percent (0 = off — the shader's multiply-identity baseline),
   * textureScale is 10..400 percent (100 = one full pattern tile per stamp).
   * The engine-fixed pattern asset id does NOT ride the tuned ledger: the
   * combine is a single builtin tile until the custom-brush generation, so
   * only the two percent dials are user state.
   */
  readonly textureDepth?: number;
  readonly textureScale?: number;
  /**
   * Dab-engine noise-dissolve dial snapshot (texture-stamp brushes only;
   * absent = off). Slider-scale value like the texture dials: 0..100 percent
   * (0 = off — the shader's byte-identity baseline), linear direct read.
   */
  readonly noise?: number;
  /**
   * Pressure-transfer dial snapshots (see `BrushDynamics.transferFlow` /
   * `transferOpacity`). Slider-scale values like the jitter dials: 0..100
   * percent (0 = off — the byte-identity baseline), linear direct read.
   */
  readonly transferFlow?: number;
  readonly transferOpacity?: number;
  /**
   * Color-dynamics jitter dial snapshots (see `BrushDynamics.colorJitterHue`
   * / `colorJitterSat` / `colorJitterBri`). Slider-scale values like the
   * other jitter dials: 0..100 percent (0 = off — the byte-identity
   * baseline), linear direct read.
   */
  readonly colorJitterHue?: number;
  readonly colorJitterSat?: number;
  readonly colorJitterBri?: number;
}

