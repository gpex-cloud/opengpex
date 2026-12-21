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

import React, { useEffect } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import ColorSwatchRow from "@opengpex/editor/widgets/ColorSwatchRow";
import FancyConfirm from "@opengpex/editor/widgets/FancyConfirm";
import { resolveBrushSpecs } from "@opengpex/editor/core/brush/paramSpecs";
import {
  dialAvailability,
  type DialAvailabilityDef,
} from "@opengpex/editor/core/brush/dialTable";
import {
  ParamSliderRow as BaseParamSliderRow,
  ParamSwitchRow as BaseParamSwitchRow,
} from "@opengpex/editor/core/helpers/param-engine";
import { CraftContainerAPI } from "../../../drawers/CraftContainer/protocols";

// Per-row modified indicator: a row whose dial sits away from the active
// brush's seed value turns amber (the same signal the card's modified dot
// carries, at single-row precision — the dot only says "something changed").
// The wrappers consume the panel-level context so every existing call site
// stays untouched; the slider thumb/track and the toggle's active color are
// the amber carriers (text lanes keep their typography).
// Tuned-key registry per collapsible group (module scope — static data): a
// group with any key sitting away from the definition seed is a "tuned"
// group, and tuned groups auto-expand on hydration.
const GROUP_TUNED_KEYS: Record<string, readonly string[]> = {
  tipShape: ["brushTipRoundness", "brushTipAngleDeg", "brushTipFollow"],
  strokeTaper: ["brushStabilizer", "brushTaperStart", "brushTaperEnd"],
  dynamics: ["brushPressureOpacity", "brushVelocity", "brushWetEdges"],
  transfer: ["brushTransferFlow", "brushTransferOpacity"],
  colorDynamics: ["brushColorJitterHue", "brushColorJitterSat", "brushColorJitterBri"],
  textureJitter: ["brushSizeJitter", "brushAngleJitter", "brushScatter"],
  texture: ["brushTextureDepth", "brushTextureScale", "brushNoise"],
};

/**
 * Pure open-state derivation for one collapsible group — exported so the
 * contract test can pin the refresh semantics. Precedence: the user's
 * explicit toggle beats everything; then ENGAGED this session (a group the
 * user dialed in stays open even after every dial is restored — restoring
 * must not snap the group shut mid-session); then TUNED right now (groups
 * with dials away from the definition seed auto-open after a refresh).
 *
 * NOTE the boolean lanes: `engagedGroups.has()` returns a plain boolean, so
 * the engaged/tuned terms join with `||` — `??` would short-circuit on
 * `false` (false is not nullish) and the tuned term would never fire.
 */
export function deriveGroupOpen(
  group: string,
  openOverrides: Readonly<Record<string, boolean | undefined>>,
  engagedGroups: ReadonlySet<string>,
  modifiedKeys: ReadonlySet<string>,
): boolean {
  const override = openOverrides[group];
  if (override !== undefined) return override;
  return (
    engagedGroups.has(group) ||
    GROUP_TUNED_KEYS[group].some((key) => modifiedKeys.has(key))
  );
}

type ReadoutSet = ReadonlySet<string>;
type RowMeta = {
  /** Keys whose dialed value sits away from the definition seed (amber rows). */
  modifiedKeys: ReadonlySet<string>;
  /** Records that the user interacted with a row of `group` this session —
   *  an engaged group stays open even after its dials are restored (the
   *  collapse-vs-open decision re-derives from scratch on the next refresh). */
  engage: (group: string) => void;
};
const RowModifiedContext = React.createContext<RowMeta>({
  modifiedKeys: new Set<string>(),
  engage: () => {},
});
const MODIFIED_ACCENT = "#facc15";

// Key -> group reverse index (module scope — built once from the static table).
const KEY_TO_GROUP: Record<string, string> = Object.fromEntries(
  Object.entries(GROUP_TUNED_KEYS).flatMap(([group, keys]) => keys.map((key) => [key, group])),
);

function ParamSliderRow(props: React.ComponentProps<typeof BaseParamSliderRow>) {
  const meta = React.useContext(RowModifiedContext);
  const modified = meta.modifiedKeys.has(props.spec.key);
  return (
    <BaseParamSliderRow
      {...props}
      accentColor={modified ? MODIFIED_ACCENT : props.accentColor}
      onChange={(v, isLive) => {
        meta.engage(KEY_TO_GROUP[props.spec.key] ?? "");
        props.onChange(v, isLive);
      }}
    />
  );
}

function ParamSwitchRow(props: React.ComponentProps<typeof BaseParamSwitchRow>) {
  const meta = React.useContext(RowModifiedContext);
  const modified = meta.modifiedKeys.has(props.spec.key);
  // The toggle's ON track stays INDIGO like every other switch. A NON-DEFAULT
  // state marks the row on the KNOB instead: the white thumb turns amber.
  // (activeColor and knobColor are both Tailwind bg-* class slots.)
  return (
    <BaseParamSwitchRow
      {...props}
      knobColor={modified ? 'bg-yellow-400' : props.knobColor}
      onChange={(v) => {
        meta.engage(KEY_TO_GROUP[props.spec.key] ?? "");
        props.onChange(v);
      }}
    />
  );
}
import { useBrushPanel, useBrush } from "./useBrushPanel";
import { BrushPicker } from "./BrushPicker";

// ─── BrushPanel ────────────────────────────────────────────────────────────────

/**
 * BrushPanel: Self-sufficient, prop-less brush and eraser attributes panel
 * owned by BrushOverlay.
 *
 * Mounted into `CraftContainerAPI.slots.panel` via `contributions.ui` for both
 * `craft.brush` and `craft.eraser` (which also serves `restore` mode).
 * Parameter rows are spec-driven: each slider/toggle row pulls its display
 * metadata (label / ranges / step / unit / power curve / aria) from the core
 * `BRUSH_PARAM_SPECS` posture table and renders through SpecSliderRow /
 * SpecSwitchRow. All writes flow through `useBrushPanel`, which targets
 * BrushOverlay's scoped config slice (`BrushOverlayAPI.configKey`).
 */
export const BrushPanel = React.memo(function BrushPanel() {
  const {
    brushSize,
    brushOpacity,
    brushFlow,
    brushHardness,
    brushColor,
    isEraser,
    eraserAntiAliased,
    brushAntiAliased,
    updateBrushParam,
    updateBrushColor,
    updateEraserAntiAliased,
    updateBrushAntiAliased,
    brushStabilizer,
    brushPressureOpacity,
    brushTaperStart,
    brushTaperEnd,
    brushVelocity,
    brushWetEdges,
    activeCraft,
    brushTipRoundness,
    brushTipAngleDeg,
    brushTipFollow,
    activeBrushIsBitmapTip,
    activeBrushEngineMode,
    modifiedKeys,
    updateBrushFlag,
    brushSizeJitter,
    brushAngleJitter,
    brushScatter,
    brushTextureDepth,
    brushTextureScale,
    brushNoise,
    brushTransferFlow,
    brushTransferOpacity,
    brushColorJitterHue,
    brushColorJitterSat,
    brushColorJitterBri,
  } = useBrushPanel();

  // Header SplitButton reset listener: "Reset to defaults" resets the active
  // posture's brush tuned parameters back to factory definition defaults.
  // "Reset all to defaults" (scope: "all") opens a CONFIRM dialog first — it
  // erases every brush's tuning at once, deliberately irreversible without
  // re-dialing — and on confirmation wipes the brush + eraser tuned accounts
  // (this panel's two postures; the retouch account stays untouched) while
  // the panel dials backfill the active brush's definition defaults.
  const { resetActive, resetAll } = useBrush(activeCraft);
  const [confirmResetAll, setConfirmResetAll] = React.useState(false);
  useEffect(() => {
    const handleReset = (e: Event) => {
      const detail = (e as CustomEvent<{ craft?: string; scope?: string }>)
        .detail;
      const craft = detail?.craft;
      if (craft === "brush" || craft === "eraser" || craft === "restore") {
        if (detail?.scope === "all") {
          setConfirmResetAll(true);
        } else {
          resetActive();
        }
      }
    };
    window.addEventListener(CraftContainerAPI.events.resetPanel, handleReset);
    return () =>
      window.removeEventListener(
        CraftContainerAPI.events.resetPanel,
        handleReset,
      );
  }, [resetActive]);

  // The posture table — numeric/switch specs resolved via param-engine so each
  // structural group can address its row by key.
  const { numeric: numSpec, switches: swSpec } = resolveBrushSpecs(
    isEraser ? "eraser" : "brush",
  );

  // ─── Row gating ────────────────────────────────────────────────────────────────
  // Row availability is the shared core seat's answer (`dialAvailability` in
  // core/brush/dialTable — the same policy the retouch panel and the retouch
  // stroke resolver read, so the two panels cannot drift apart on which row
  // shows or greys for which brush). The seat reads only the active
  // definition's engine route and tip family, which the hook already exposes
  // as two flags, so the panel projects them into the seat's minimal shape
  // instead of widening the hook's surface. On top of the seat's answers this
  // panel adds ONLY the posture filters (`isEraser` hides the eraser's
  // stroke-shape rows — the eraser's stamp path never reads them) and the
  // dynamic Angle grey below.
  const activeDialDef: DialAvailabilityDef = {
    engineMode: activeBrushEngineMode,
    tip: { kind: activeBrushIsBitmapTip ? "bitmap" : "analytic" },
  };

  // A bitmap (texture-stamp) tip's registered texture rules the tip shape,
  // so the shape sliders grey out IN PLACE (the seat's `greyed`: the lane
  // exists but the texture owns it). Follow is the texture-stamp-only
  // capability and is HIDDEN for analytic tips (the seat's answer — a
  // permanently dead control has no in-place activation path). Angle greys
  // again while the dialed Roundness sits at 100 — a live-view rule the
  // definition-only seat cannot see, so the panel keeps it.
  const tipShapeDisabled =
    dialAvailability("brushTipRoundness", activeDialDef) === "greyed";
  const tipGroupTone =
    tipShapeDisabled || brushTipRoundness >= 100 ? " opacity-40" : "";

  // Collapsible-group model: every group except Basic starts COLLAPSED —
  // Basic carries the always-relevant dials, everything else is refinement a
  // regular user rarely touches. Two refinements keep refinement discoverable
  // without default clutter:
  // 1. TUNED GROUPS AUTO-EXPAND: a group with at least one dial sitting away
  //    from the active brush's seed (modifiedKeys) opens by default, so after
  //    a refresh the groups the user actually works in stay visible; resetting
  //    those dials collapses them again.
  // 2. EXPLICIT WINS: toggling a header writes an override that beats the
  //    tuned rule for the session.
  const [openOverrides, setOpenOverrides] = React.useState<Record<string, boolean>>({});
  // Groups the user interacted with this session (drives the anti-jank rule
  // above). Updated from row event handlers only — never from effects.
  const [engagedGroups, setEngagedGroups] = React.useState<ReadoutSet>(new Set<string>());
  const engageGroup = (group: string): void => {
    if (!group || engagedGroups.has(group)) return;
    setEngagedGroups((prev) => {
      const next = new Set(prev);
      next.add(group);
      return next;
    });
  };


  // Open-state derivation (pure — no effects, no render-phase writes):
  // explicit toggle > engaged this session > tuned right now. The middle
  // term is the anti-jank rule: a group the user dialed in stays open even
  // when every dial is later restored to the seed (restoring clears the
  // per-row amber flags but must not snap the group shut mid-session); the
  // next refresh re-derives from scratch.
  const isGroupOpen = (group: string): boolean =>
    deriveGroupOpen(group, openOverrides, engagedGroups, modifiedKeys);
  /** The group-level twin of the per-row amber highlight: true while any of
   *  the group's dials sits away from the active brush's seed. Drives the
   *  header dot so a manually-collapsed group still advertises "dialed". */
  const groupModified = (group: string): boolean =>
    GROUP_TUNED_KEYS[group].some((key) => modifiedKeys.has(key));
  /** Shared collapsible-header renderer: divider, toggle button with the
   *  amber modified-dot, and the chevron. One definition for all groups so
   *  the header affordances cannot drift. */
  const renderGroupHeader = (group: string, title: string) => (
    <>
      <div className="mx-1 border-t border-[var(--border-subtle)] dark:border-white/10" />
      <button
        type="button"
        onClick={() => toggleGroup(group)}
        className="flex items-center justify-between px-2 py-0.5 outline-none"
      >
        <span className="flex items-center gap-1.5 min-w-0">
          {groupModified(group) && (
            <span
              className="w-1.5 h-1.5 rounded-full bg-amber-500 shrink-0"
              aria-label="Modified"
            />
          )}
          <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight whitespace-nowrap">
            {title}
          </span>
        </span>
        {isGroupOpen(group) ? (
          <ChevronDown size={12} className="text-[var(--text-muted)]" />
        ) : (
          <ChevronRight size={12} className="text-[var(--text-muted)]" />
        )}
      </button>
    </>
  );
  const toggleGroup = (group: string): void =>
    setOpenOverrides((prev) => ({ ...prev, [group]: !isGroupOpen(group) }));

  // AA <=> hardness two-way binding, IDENTICAL for brush and eraser: a soft tip
  // (hardness < 100) always needs AA, so dragging hardness below 100 forces the
  // switch ON, and switching AA OFF snaps hardness up to 100 — the pair is only
  // self-consistent at hardness=100. Eraser OFF routes `hard: true` into the
  // BitmapMask — the GPU thresholds the sampled mask alpha at 0.5 ("pencil
  // eraser", idempotent under repeated clicks). AA ON leaves hardness alone so
  // soft feathered erasing (hardness < 100) stays reachable. The AA snap is a
  // commit-time side effect: live drag moves (isLive=true, only reachable if a
  // path bypasses the row's local buffer) are dropped by the updateBrushParam
  // gate and must not trigger it either.
  const handleHardnessChange = (value: number, isLive?: boolean) => {
    updateBrushParam("brushHardness", value, isLive);
    if (isLive) return;
    if (isEraser && value < 100 && !eraserAntiAliased)
      updateEraserAntiAliased(true);
    if (!isEraser && value < 100 && !brushAntiAliased)
      updateBrushAntiAliased(true);
  };

  const handleEraserAAChange = (aa: boolean) => {
    updateEraserAntiAliased(aa);
    if (!aa && brushHardness < 100) updateBrushParam("brushHardness", 100);
  };

  const handleBrushAAChange = (aa: boolean) => {
    updateBrushAntiAliased(aa);
    if (!aa && brushHardness < 100) updateBrushParam("brushHardness", 100);
  };

  return (
    <RowModifiedContext.Provider value={{ modifiedKeys, engage: engageGroup }}>
    <div className="flex flex-col gap-2">
      {/* Shared brush library card — the single entry to the brush library
          (pick / search / custom management). Both brush and eraser postures
          consume it with independent per-tool memory. */}
      <BrushPicker activeCraft={activeCraft} />

      {/* Group 1 · Basic — always visible, no collapse (brush & eraser) */}
      <div className="flex flex-col gap-2 p-1">
        {/* Color — mini swatch (marker-panel style): swatch + hex, full picker on demand */}
        {!isEraser && (
          <ColorSwatchRow
            label="Color"
            labelClassName="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight w-16 shrink-0"
            color={brushColor}
            onChange={updateBrushColor}
          />
        )}

        {/* Size (power-3 curve slider: small sizes get more resolution) */}
        <ParamSliderRow
          spec={numSpec.brushSize}
          value={brushSize}
          onChange={(v, isLive) => updateBrushParam("brushSize", v, isLive)}
        />

        {/* Opacity */}
        <ParamSliderRow
          spec={numSpec.brushOpacity}
          value={brushOpacity}
          onChange={(v, isLive) => updateBrushParam("brushOpacity", v, isLive)}
        />

        {/* Flow — the dab engine's per-stamp ink fraction, sitting beside its
            sibling Opacity. Seat-gated on the ACTIVE brush's ENGINE ROUTE
            (not the tip kind): the vector extrude has no per-stamp ink lane,
            while a dab brush with an analytic soft-round tip still consumes
            flow. The eraser posture hides it too — its stamp engine never
            reads the dial, so the row would be a dead control there. */}
        {!isEraser && dialAvailability("brushFlow", activeDialDef) !== "hidden" && (
          <ParamSliderRow
            spec={numSpec.brushFlow}
            value={brushFlow}
            onChange={(v, isLive) => updateBrushParam("brushFlow", v, isLive)}
          />
        )}

        {/* Hardness — routed through the AA binding above */}
        <ParamSliderRow
          spec={numSpec.brushHardness}
          value={brushHardness}
          onChange={handleHardnessChange}
        />

        {/* Edge AA (always visible in brush & eraser modes) — OFF = binary
            "pixel pencil" / "pencil eraser" edge, hardness frozen at 100 by the binding above */}
        <ParamSwitchRow
          spec={swSpec[isEraser ? "eraserAntiAliased" : "brushAntiAliased"]}
          checked={isEraser ? eraserAntiAliased : brushAntiAliased}
          size="default"
          activeColor="bg-indigo-500"
          onChange={isEraser ? handleEraserAAChange : handleBrushAAChange}
        />
      </div>

      {/* Group 2 · Tip Shape (collapsible, starts collapsed; tuned groups
          auto-expand) — the dialed tip geometry (roundness %, fixed angle,
          tangent-follow). Both postures share the sliders; at 100% roundness
          the angle control is greyed IN PLACE (stable layout, and the
          capability stays discoverable). Follow is the texture-stamp-only
          capability and is HIDDEN for analytic tips — a permanently dead
          control (the panels hide dead controls) — while Roundness / Angle
          stay greyed in place for bitmap tips because the texture rules a
          shape that exists. */}
      {renderGroupHeader("tipShape", "Tip Shape")}
      {isGroupOpen("tipShape") && (
      <div className="flex flex-col gap-2 p-1">
        <ParamSliderRow
          spec={numSpec.brushTipRoundness}
          value={brushTipRoundness}
          disabled={tipShapeDisabled}
          onChange={(v, isLive) => updateBrushParam("brushTipRoundness", v, isLive)}
        />
        <ParamSliderRow
          spec={numSpec.brushTipAngleDeg}
          value={brushTipAngleDeg}
          disabled={
            dialAvailability("brushTipAngleDeg", activeDialDef) === "greyed" ||
            brushTipRoundness >= 100
          }
          onChange={(v, isLive) => updateBrushParam("brushTipAngleDeg", v, isLive)}
          rowClassName={`flex items-center gap-1.5 px-1${tipGroupTone}`}
        />
        {!isEraser && dialAvailability("brushTipFollow", activeDialDef) !== "hidden" && swSpec.brushTipFollow && (
          <ParamSwitchRow
            spec={swSpec.brushTipFollow}
            checked={brushTipFollow}
            size="default"
            activeColor="bg-indigo-500"
            onChange={(v: boolean) => updateBrushFlag("brushTipFollow", v)}
          />
        )}
      </div>
      )}

      {/* Group 3 · Stroke & Taper (brush only, collapsible) — the calligraphic
          gesture controls: rope-model smoothing + per-end taper. Smoothing
          stays for every brush (the dab engine consumes the stabilizer);
          the two taper rows are vector-route lanes (seat-gated) and hide for
          dab brushes — the dab payload has no taper fields. */}
      {!isEraser && (
        <>
          {renderGroupHeader("strokeTaper", "Stroke & Taper")}
          {isGroupOpen("strokeTaper") && (
            <div className="flex flex-col gap-2 p-1">
              {/* Smoothing — rope-model stabilizer slack */}
              <ParamSliderRow
                spec={numSpec.brushStabilizer}
                value={brushStabilizer}
                onChange={(v, isLive) => updateBrushParam("brushStabilizer", v, isLive)}
              />

              {/* Taper — per-end calligraphic entry/exit, % of tip diameter.
                  Start = stroke beginning, End = stroke exit; both ends are
                  edited independently. Seat-gated to the vector route. */}
              {dialAvailability("brushTaperStart", activeDialDef) !== "hidden" && (
                <ParamSliderRow
                  spec={numSpec.brushTaperStart}
                  value={brushTaperStart}
                  onChange={(v, isLive) => updateBrushParam("brushTaperStart", v, isLive)}
                  // Double-click = copy the other end's value (a one-way
                  // "match the opposite end" shortcut, NOT a link: it writes
                  // once and the two sliders stay independent afterwards).
                  onDoubleClick={() =>
                    updateBrushParam("brushTaperStart", brushTaperEnd)
                  }
                />
              )}
              {dialAvailability("brushTaperEnd", activeDialDef) !== "hidden" && (
                <ParamSliderRow
                  spec={numSpec.brushTaperEnd}
                  value={brushTaperEnd}
                  onChange={(v, isLive) => updateBrushParam("brushTaperEnd", v, isLive)}
                  onDoubleClick={() =>
                    updateBrushParam("brushTaperEnd", brushTaperStart)
                  }
                />
              )}
            </div>
          )}

          {/* Group 4 · Dynamics (brush only, collapsible) — input-dynamics
              toggles: pressure -> opacity, velocity -> width. */}
          {renderGroupHeader("dynamics", "Dynamics")}
          {isGroupOpen("dynamics") && (
            <div className="flex flex-col gap-2 p-1">
              {/* No fixed w-16: "PRESSURE OPACITY" exceeds the 64px label
                  grid and would wrap — this row's right side is a switch,
                  not a slider, so the label can take its natural width. */}
              <ParamSwitchRow
                spec={swSpec.brushPressureOpacity}
                checked={brushPressureOpacity}
                size="default"
                activeColor="bg-indigo-500"
                onChange={(v: boolean) =>
                  updateBrushFlag("brushPressureOpacity", v)
                }
                labelClassName="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight whitespace-nowrap"
              />
              {/* Velocity — fast-thin/slow-thick, a vector-route lane
                  (seat-gated): the dab engine has no velocity field, so the
                  row hides for dab brushes. */}
              {dialAvailability("brushVelocity", activeDialDef) !== "hidden" && (
                <ParamSwitchRow
                  spec={swSpec.brushVelocity}
                  checked={brushVelocity}
                  size="default"
                  activeColor="bg-indigo-500"
                  onChange={(v: boolean) => updateBrushFlag("brushVelocity", v)}
                />
              )}
              {/* Wet Edges — the dab engine's watercolor rim: per-pixel
                  coverage remodulation in the shader. Seat-gated like the
                  Flow row (the vector extrude has no per-pixel coverage to
                  remodulate), and the eraser posture never reads the toggle,
                  so the row would be a dead control there. */}
              {!isEraser && dialAvailability("brushWetEdges", activeDialDef) !== "hidden" && (
                <ParamSwitchRow
                  spec={swSpec.brushWetEdges}
                  checked={brushWetEdges}
                  size="default"
                  activeColor="bg-indigo-500"
                  onChange={(v: boolean) => updateBrushFlag("brushWetEdges", v)}
                />
              )}
            </div>
          )}
        </>
      )}

      {/* Group 5 · Transfer (dab engine only, collapsible; tuned groups
          auto-expand) — pen-pressure control over the ink lanes: Flow scales
          each stamp's deposition rate, while Opacity lowers the stroke's
          accumulation ceiling (repeated stamping saturates at the dialed
          ceiling instead of full alpha). Both dials read the RAW pressure
          lane, so they keep responding even with Pressure Opacity off.
          Seat-gated like Flow / Wet Edges: the vector extrude has no stamp
          stream to modulate and the eraser's CPU stamp path never reads the
          dials, so the rows would be dead controls there. 0 = off (the
          sampler's byte-identity baseline). */}
      {!isEraser && dialAvailability("brushTransferFlow", activeDialDef) !== "hidden" && (
        <>
          {renderGroupHeader("transfer", "Transfer")}
          {isGroupOpen("transfer") && (
            <div className="flex flex-col gap-2 p-1">
              <ParamSliderRow
                spec={numSpec.brushTransferFlow}
                value={brushTransferFlow}
                onChange={(v, isLive) => updateBrushParam("brushTransferFlow", v, isLive)}
              />
              <ParamSliderRow
                spec={numSpec.brushTransferOpacity}
                value={brushTransferOpacity}
                onChange={(v, isLive) => updateBrushParam("brushTransferOpacity", v, isLive)}
              />
            </div>
          )}
        </>
      )}

      {/* Group 6 · Color Dynamics (dab engine only, collapsible; tuned
          groups auto-expand) — per-stamp colour variation: every stamp
          re-tints the brush colour by a hashed random triplet (hue
          circularly, saturation additively, brightness multiplicatively)
          inside the shader. Seat-gated like Flow / Wet Edges / Transfer. All
          three at 0 = off (the byte-identity baseline). */}
      {!isEraser && dialAvailability("brushColorJitterHue", activeDialDef) !== "hidden" && (
        <>
          {renderGroupHeader("colorDynamics", "Color Dynamics")}
          {isGroupOpen("colorDynamics") && (
            <div className="flex flex-col gap-2 p-1">
              <ParamSliderRow
                spec={numSpec.brushColorJitterHue}
                value={brushColorJitterHue}
                onChange={(v, isLive) => updateBrushParam("brushColorJitterHue", v, isLive)}
              />
              <ParamSliderRow
                spec={numSpec.brushColorJitterSat}
                value={brushColorJitterSat}
                onChange={(v, isLive) => updateBrushParam("brushColorJitterSat", v, isLive)}
              />
              <ParamSliderRow
                spec={numSpec.brushColorJitterBri}
                value={brushColorJitterBri}
                onChange={(v, isLive) => updateBrushParam("brushColorJitterBri", v, isLive)}
              />
            </div>
          )}
        </>
      )}

      {/* Group 7 · Texture Jitter (dab route only, collapsible,
          starts collapsed) — the dab sampler's per-stamp randomness amplitudes
          (size / angle / scatter). Pure display metadata comes from the spec
          table; the values freeze into the stroke at pointerdown like every
          other dial. Seat-gated on the dab ROUTE (engine truth), not the tip
          kind: hidden for vector brushes, and shown for the two analytic dab
          brushes too — their render path consumes jitter like any other dab
          brush (matching the retouch panel). */}
      {dialAvailability("brushSizeJitter", activeDialDef) !== "hidden" && (
        <>
          {renderGroupHeader("textureJitter", "Texture Jitter")}
          {isGroupOpen("textureJitter") && (
            <div className="flex flex-col gap-2 p-1">
              <ParamSliderRow
                spec={numSpec.brushSizeJitter}
                value={brushSizeJitter}
                onChange={(v, isLive) => updateBrushParam("brushSizeJitter", v, isLive)}
              />
              <ParamSliderRow
                spec={numSpec.brushAngleJitter}
                value={brushAngleJitter}
                onChange={(v, isLive) => updateBrushParam("brushAngleJitter", v, isLive)}
              />
              <ParamSliderRow
                spec={numSpec.brushScatter}
                value={brushScatter}
                onChange={(v, isLive) => updateBrushParam("brushScatter", v, isLive)}
              />
            </div>
          )}
        </>
      )}

      {/* Group 8 · Texture (dab engine only, collapsible, starts collapsed) —
          the per-stamp pattern modulation: carve Depth + repeat Scale against
          the fixed builtin weave tile, plus the programmatic Noise dissolve
          (per-pixel salt-and-pepper grain hashed from the stamp stream + the
          pixel coordinates). Seat-gated like Flow / Wet Edges: the
          vector extrude has no stamp coverage to modulate and the eraser's
          stamp path never reads the dials, so the rows would be dead controls
          there. Depth 0 / Noise 0 = off (the engine's byte-identity baseline). */}
      {!isEraser && dialAvailability("brushTextureDepth", activeDialDef) !== "hidden" && (
        <>
          {renderGroupHeader("texture", "Texture")}
          {isGroupOpen("texture") && (
            <div className="flex flex-col gap-2 p-1">
              <ParamSliderRow
                spec={numSpec.brushTextureDepth}
                value={brushTextureDepth}
                onChange={(v, isLive) => updateBrushParam("brushTextureDepth", v, isLive)}
              />
              <ParamSliderRow
                spec={numSpec.brushTextureScale}
                value={brushTextureScale}
                onChange={(v, isLive) => updateBrushParam("brushTextureScale", v, isLive)}
              />
              <ParamSliderRow
                spec={numSpec.brushNoise}
                value={brushNoise}
                onChange={(v, isLive) => updateBrushParam("brushNoise", v, isLive)}
              />
            </div>
          )}
        </>
      )}

      {/* Reset-all confirmation: wiping the brush family's tuned accounts
          erases EVERY brush's dialed tuning in both postures in one shot, so
          it must be confirmed explicitly before the destructive write
          happens. */}
      <FancyConfirm
        isVisible={confirmResetAll}
        title="Reset All Brushes"
        message="Restore every brush's parameters to factory defaults across the brush and eraser tools? All dialed tuning in those two tools is erased (saved custom brushes and picks are kept)."
        type="danger"
        variant="square"
        confirmText="Reset All"
        onConfirm={() => {
          setConfirmResetAll(false);
          resetAll();
        }}
        onCancel={() => setConfirmResetAll(false)}
      />
    </div>
    </RowModifiedContext.Provider>
  );
});
