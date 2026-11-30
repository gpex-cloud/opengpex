import {
  colorFromHsv,
  type ColorValue,
} from "@opengpex/editor/core/engine/color";
import type { GamutId } from "@opengpex/editor/core/types/primitives";

export const RECENT_COLORS_KEY = "gpex-recent-colors";
export const MAX_RECENT = 10;

/**
 * A clickable colour swatch: the display hex plus the structured
 * {@link ColorValue} when one exists. `color` is absent for legacy/definition
 * entries that only ever existed as hex (palette constants, pre-migration
 * recents) — those are sRGB by definition, so `fromHex` on click is lossless.
 */
export interface ColorSwatch {
  hex: string;
  color?: ColorValue;
}

/**
 * Parse one serialized recent-colors entry. Accepts every storage shape:
 *   • LEGACY bare `"#rrggbb"` string (lossless to re-parse — hex is sRGB by
 *     definition);
 *   • current swatch shape `{ hex, color?: ColorValue }` (what
 *     {@link addRecentColor} stores);
 *   • a bare serialized `ColorValue` (defensive — same shape family).
 * Returns `null` for malformed entries (skipped by the caller, never thrown).
 */
export function parseRecentEntry(entry: unknown): ColorSwatch | null {
  if (typeof entry === "string") {
    return entry ? { hex: entry } : null;
  }
  if (!entry || typeof entry !== "object") return null;
  const e = entry as Record<string, unknown>;
  const asColorValue = (v: unknown): ColorValue | undefined => {
    if (
      v &&
      typeof v === "object" &&
      typeof (v as ColorValue).space === "string" &&
      !!(v as ColorValue).coords
    ) {
      return v as ColorValue;
    }
    return undefined;
  };
  if (typeof e.hex === "string") {
    const color = asColorValue(e.color) ?? asColorValue(entry);
    return color ? { hex: e.hex, color } : { hex: e.hex };
  }
  const bare = asColorValue(entry);
  return bare ? { hex: bare.hex, color: bare } : null;
}

/** Read the persisted recent swatches (legacy strings transparently upgraded). */
export function getRecentColors(): ColorSwatch[] {
  if (typeof window === "undefined") return [];
  try {
    const stored = localStorage.getItem(RECENT_COLORS_KEY);
    if (!stored) return [];
    const parsed: unknown = JSON.parse(stored);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(parseRecentEntry)
      .filter((s): s is ColorSwatch => s !== null);
  } catch {
    return [];
  }
}

/**
 * Persist one swatch at the head of the recents list. A swatch carrying a
 * structured `ColorValue` round-trips its wide-gamut coords; a hex-only swatch
 * stores as the legacy shape.
 */
export function addRecentColor(swatch: ColorSwatch) {
  if (typeof window === "undefined") return;
  try {
    const recents = getRecentColors().filter(
      (c) => c.hex.toLowerCase() !== swatch.hex.toLowerCase(),
    );
    recents.unshift(swatch);
    localStorage.setItem(
      RECENT_COLORS_KEY,
      JSON.stringify(recents.slice(0, MAX_RECENT)),
    );
  } catch {
    /* ignore */
  }
}

export const PRESET_PALETTES = {
  Vibrant: [
    "#ef4444",
    "#f97316",
    "#f59e0b",
    "#eab308",
    "#84cc16",
    "#22c55e",
    "#06b6d4",
    "#3b82f6",
    "#8b5cf6",
    "#ec4899",
  ],
  Pastel: [
    "#fecaca",
    "#fed7aa",
    "#fef08a",
    "#bbf7d0",
    "#a7f3d0",
    "#a5f3fc",
    "#bfdbfe",
    "#c4b5fd",
    "#f5d0fe",
    "#fecdd3",
  ],
  Neutral: [
    "#ffffff",
    "#f5f5f5",
    "#d4d4d4",
    "#a3a3a3",
    "#737373",
    "#525252",
    "#404040",
    "#262626",
    "#171717",
    "#000000",
  ],
} as const;

/**
 * Harmony swatches derived from float HSV geometry in the CURRENT view gamut —
 * no hex round trip, so a wide-gamut harmony set stays wide-gamut. Each color
 * is a full {@link ColorSwatch} built by `colorFromHsv` (unquantized coords,
 * gamut-tagged, hex sidecar for display).
 */
export function getHarmonyColors(
  h: number,
  s: number,
  v: number,
  gamut: GamutId = "srgb",
  alpha = 1,
): { label: string; colors: ColorSwatch[] }[] {
  const make = (hue: number, sat: number, val: number): ColorSwatch => {
    const cv = colorFromHsv(((hue % 1) + 1) % 1, sat, val, gamut, alpha);
    return { hex: cv.hex, color: cv };
  };

  return [
    {
      label: "Complementary",
      colors: [make(h, s, v), make(h + 0.5, s, v)],
    },
    {
      label: "Analogous",
      colors: [
        make(h - 1 / 12, s, v),
        make(h, s, v),
        make(h + 1 / 12, s, v),
      ],
    },
    {
      label: "Triadic",
      colors: [
        make(h, s, v),
        make(h + 1 / 3, s, v),
        make(h + 2 / 3, s, v),
      ],
    },
    {
      label: "Split-Comp",
      colors: [
        make(h, s, v),
        make(h + 5 / 12, s, v),
        make(h + 7 / 12, s, v),
      ],
    },
  ];
}
