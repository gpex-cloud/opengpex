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

'use client';

import React, { useCallback, useEffect, useMemo } from 'react';
import { fromHex } from '@opengpex/editor/core/color';
import FunctionTabs from '@opengpex/editor/widgets/FunctionTabs';
import {
  buildParamDefaults,
  ParamRows,
} from '@opengpex/editor/core/helpers/param-engine';
import { CraftContainerAPI } from '../../../drawers/CraftContainer/protocols';
import { useMarkerPanel } from './useMarkerPanel';
import { hasCornerRadius, type MarkerData, type MarkerKind } from '../marker/types';
import {
  resolveMarkerParamSpecs,
  type MarkerParamKey,
} from '../marker/paramSpecs';

const ROW_LABEL =
  'text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight w-16 shrink-0';

/**
 * MarkerPanel: self-sufficient, prop-less annotation marker attributes panel.
 *
 * Owned by MarkerOverlay and designed to mount through the untyped UI
 * contribution slot channel with zero props:
 * - Shape selector rendered dynamically from MARKER_REGISTRY.
 * - Scalar controls (strokeWidth, antiAliased, fill, sides/points, cornerRadius)
 *   are driven by `resolveMarkerParamSpecs` via the generic `param-engine` and
 *   rendered by `ParamRows`.
 * - Structural controls (`ColorSwatchRow`, `Regular` action button) stay
 *   explicitly composed here.
 */
export const MarkerPanel = React.memo(function MarkerPanel() {
  const {
    definitions,
    activeMarkerKind,
    activeDef,
    markerData,
    strokeWidthMax,
    selectKind,
    updateMarkerData,
    squareizeSelected,
    canSquareize,
  } = useMarkerPanel();

  const paramSpecs = useMemo(
    () =>
      resolveMarkerParamSpecs(activeMarkerKind, {
        strokeWidthMax,
        defaultColorHex: activeDef?.defaults().stroke.color.hex,
      }),
    [activeMarkerKind, strokeWidthMax, activeDef],
  );

  const resetToDefaults = useCallback(() => {
    if (!markerData) return;
    const defaults = buildParamDefaults(paramSpecs);
    const defaultColor = fromHex(
      String(defaults.color ?? activeDef?.defaults().stroke.color.hex ?? '#FF3B30'),
    );

    const patch: Partial<MarkerData> & {
      cornerRadius?: number;
      sides?: number;
      points?: number;
    } = {
      stroke: {
        color: defaultColor,
        width: Number(defaults.strokeWidth ?? 3),
      },
      fill: {
        color: defaultColor,
        opacity: defaults.fill ? 1 : 0,
      },
      antiAliased: defaults.antiAliased !== false,
    };

    if (defaults.cornerRadius !== undefined) {
      patch.cornerRadius = Number(defaults.cornerRadius);
    }
    if (defaults.sides !== undefined) {
      patch.sides = Number(defaults.sides);
    }
    if (defaults.points !== undefined) {
      patch.points = Number(defaults.points);
    }

    updateMarkerData(patch as Partial<MarkerData>);
  }, [markerData, paramSpecs, activeDef, updateMarkerData]);

  useEffect(() => {
    const onReset = (e: Event) => {
      const detail = (e as CustomEvent<{ craft?: string }>).detail;
      if (detail?.craft === 'marker') {
        resetToDefaults();
      }
    };
    window.addEventListener(CraftContainerAPI.events.resetPanel, onReset);
    return () => {
      window.removeEventListener(CraftContainerAPI.events.resetPanel, onReset);
    };
  }, [resetToDefaults]);

  const getParamValue = useCallback(
    (key: MarkerParamKey): number | boolean | string => {
      if (!markerData) return 0;
      switch (key) {
        case 'color':
          return markerData.stroke.color.hex;
        case 'strokeWidth':
          return markerData.stroke.width;
        case 'antiAliased':
          return markerData.antiAliased !== false;
        case 'fill':
          return markerData.fill.opacity > 0;
        case 'cornerRadius':
          return hasCornerRadius(markerData) ? markerData.cornerRadius : 0;
        case 'sides':
          return markerData.kind === 'polygon' ? markerData.sides : 0;
        case 'points':
          return markerData.kind === 'star' ? markerData.points : 0;
      }
    },
    [markerData],
  );

  const handleParamChange = useCallback(
    (
      key: MarkerParamKey,
      value: number | boolean | string,
      isLive?: boolean,
    ) => {
      if (!markerData) return;
      switch (key) {
        case 'color': {
          const nextColor = fromHex(String(value));
          updateMarkerData({
            stroke: { ...markerData.stroke, color: nextColor },
            fill: { ...markerData.fill, color: nextColor },
          });
          break;
        }
        case 'strokeWidth':
          updateMarkerData(
            { stroke: { ...markerData.stroke, width: Number(value) } },
            isLive,
          );
          break;
        case 'antiAliased':
          updateMarkerData({ antiAliased: Boolean(value) });
          break;
        case 'fill':
          updateMarkerData({
            fill: Boolean(value)
              ? { color: markerData.stroke.color, opacity: 1 }
              : { ...markerData.fill, opacity: 0 },
          });
          break;
        case 'cornerRadius':
          updateMarkerData({ cornerRadius: Number(value) } as never, isLive);
          break;
        case 'sides':
          updateMarkerData({ sides: Number(value) } as never);
          break;
        case 'points':
          updateMarkerData({ points: Number(value) } as never);
          break;
      }
    },
    [markerData, updateMarkerData],
  );

  if (!markerData) return null;

  return (
    <div className="flex flex-col gap-2">
      {/* ─── Marker type selector (dynamic from registry) ─── */}
      <div className="flex flex-col gap-1.5 p-1">
        <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight px-1">
          Shapes (Tab to cycle)
        </span>
        <FunctionTabs
          columns={4}
          size="sm"
          value={activeMarkerKind}
          onChange={(kind) => selectKind(kind as MarkerKind)}
          options={definitions.map((def) => ({
            value: def.kind,
            label: '',
            tooltip: def.label,
            icon: (
              <span className="flex flex-col items-center gap-1 py-0.5 min-w-0">
                {def.icon}
                <span className="text-[8px] font-black uppercase tracking-wider truncate max-w-full px-0.5">
                  {def.label}
                </span>
              </span>
            ),
          }))}
        />
      </div>

      {/* ─── Declarative parameters (param-engine driven) ─── */}
      <ParamRows
        specs={paramSpecs}
        getValue={getParamValue}
        onChange={handleParamChange}
        labelClassName={ROW_LABEL}
        // The panel routes live emissions itself (live moves update the
        // marker layer for an on-canvas preview, release lands one undoable
        // command), so rows must not swallow live moves locally.
        liveBuffer={false}
      />

      {/* ─── Regularize bounding action (disabled until a marker layer is selected) ─── */}
      <div className="flex flex-col gap-1.5 p-1">
        <div className="flex items-center gap-1.5 px-1">
          <span className={ROW_LABEL}>Bounding</span>
          <div className="flex-1" />
          <button
            type="button"
            disabled={!canSquareize}
            aria-label="Snap bounding box to regular proportions"
            onClick={squareizeSelected}
            className={`flex items-center justify-center px-2 h-6 rounded-md border outline-none bg-[var(--bg-stage)] border-[var(--border-subtle)] text-[var(--text-muted)] text-[9px] font-black uppercase tracking-tight transition-colors ${
              canSquareize
                ? 'hover:text-[var(--text-main)] cursor-pointer'
                : 'opacity-40 cursor-not-allowed'
            }`}
          >
            Regular
          </button>
        </div>
      </div>
    </div>
  );
});
