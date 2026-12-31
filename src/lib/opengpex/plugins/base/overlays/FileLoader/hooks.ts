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

import { useEffect, useMemo, useRef, useState } from 'react';
import { useEditorState, useEditorServices, usePluginCommands } from '@opengpex/editor/core/context';
import type { FileLoaderCommandsMap } from './commands.d';
import type { CreateBlankPayload } from './commands';
import {
  generateCreationName,
  sizeToPixels,
  validateBlankCanvasSize,
  type BlankGamut,
  type BlankSizeUnit,
} from './utils-create';

// ─── Option tables (FunctionTabs option shape) ──────────────────────────────

export const NEW_DOC_UNITS: Array<{ label: string; value: BlankSizeUnit }> = [
  { label: 'px', value: 'px' },
  { label: 'in', value: 'in' },
  { label: 'mm', value: 'mm' },
];

export type BackgroundPreset = 'white' | 'black' | 'transparent';

export const NEW_DOC_BACKGROUNDS: Array<{ label: string; value: BackgroundPreset }> = [
  { label: 'White', value: 'white' },
  { label: 'Transparent', value: 'transparent' },
  { label: 'Black', value: 'black' },
];

export type SizePresetId = 'clipboard' | 'fhd' | '4k' | 'mobile' | 'a4' | 'letter';

interface SizePreset {
  id: SizePresetId;
  label: string;
  w: number;
  h: number;
  unit: BlankSizeUnit;
  dpi: number;
}

const SIZE_PRESETS: SizePreset[] = [
  { id: 'mobile', label: 'Mobile', w: 1080, h: 1920, unit: 'px', dpi: 72 },
  { id: 'fhd', label: 'FHD', w: 1920, h: 1080, unit: 'px', dpi: 72 },
  { id: '4k', label: '4K', w: 3840, h: 2160, unit: 'px', dpi: 72 },
  { id: 'letter', label: 'Letter', w: 8.5, h: 11, unit: 'in', dpi: 300 },
  { id: 'a4', label: 'A4', w: 210, h: 297, unit: 'mm', dpi: 300 },
];

const SIZE_PRESET_OPTIONS: Array<{ label: string; value: SizePresetId }> =
  SIZE_PRESETS.map((p) => ({ label: p.label, value: p.id }));

export const NEW_DOC_GAMUTS: Array<{ label: string; value: BlankGamut }> = [
  { label: 'sRGB', value: 'srgb' },
  { label: 'Display P3', value: 'display-p3' },
  { label: 'Adobe RGB', value: 'adobe-rgb' },
  { label: 'ProPhoto', value: 'prophoto-rgb' },
];

export type BitDepthKey = '8' | '16';

export const NEW_DOC_BIT_DEPTHS: Array<{ label: string; value: BitDepthKey }> = [
  { label: '8-bit', value: '8' },
  { label: '16-bit', value: '16' },
];

export const DEFAULT_NEW_DOC_DPI = 72;
const DEFAULT_WIDTH = 1080;
const DEFAULT_HEIGHT = 1920;
const DEFAULT_CUSTOM_HEX = '#808080';
const FALLBACK_LIMITS = { maxTextureDimension2D: 8192, maxBufferSize: 256 * 1024 * 1024 };

interface ClipboardImageSize {
  w: number;
  h: number;
}

/** Display a pixel count in the chosen unit (inverse of `sizeToPixels`), rounded for the field. */
function pixelsToUnit(px: number, unit: BlankSizeUnit, dpi: number): number {
  if (unit === 'px') return px;
  const inches = px / dpi;
  const value = unit === 'in' ? inches : inches * 25.4;
  return Math.round(value * 100) / 100;
}

/**
 * Resolve the clipboard snapshot to pixel dimensions. An in-app Copy carries
 * layer metadata whose visible shape is the exact pixel bounds (no decode);
 * external images only exist as a blob and cost one decode.
 */
async function readClipboardImageSize(clipboard: {
  read: (e?: ClipboardEvent) => Promise<{
    metadata?: { layer?: { type?: string; visibleShape?: { rect?: { w: number; h: number } } } } | null;
    blob?: Blob | null;
  } | null>;
}): Promise<ClipboardImageSize | null> {
  let res: Awaited<ReturnType<typeof clipboard.read>>;
  try {
    res = await clipboard.read();
  } catch {
    return null;
  }
  if (!res) return null;
  const layer = res.metadata?.layer;
  const rect = layer?.type === 'image' ? layer.visibleShape?.rect : undefined;
  if (rect && rect.w > 0 && rect.h > 0) return { w: rect.w, h: rect.h };
  if (res.blob) {
    try {
      const bitmap = await createImageBitmap(res.blob);
      const size = { w: bitmap.width, h: bitmap.height };
      bitmap.close();
      return size;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * State, clipboard probing, validation, and submission logic for NewDocumentModal.
 */
export function useNewDocumentForm(isVisible: boolean) {
  const { state } = useEditorState();
  const { pixels, clipboard } = useEditorServices();
  const { createBlankCmd } = usePluginCommands<FileLoaderCommandsMap>();

  const [prevIsVisible, setPrevIsVisible] = useState(isVisible);
  const [unit, setUnit] = useState<BlankSizeUnit>('px');
  const [widthValue, setWidthValue] = useState(DEFAULT_WIDTH);
  const [heightValue, setHeightValue] = useState(DEFAULT_HEIGHT);
  const [dpi, setDpi] = useState(DEFAULT_NEW_DOC_DPI);
  const [background, setBackground] = useState<BackgroundPreset | 'custom'>('transparent');
  const [customHex, setCustomHex] = useState(DEFAULT_CUSTOM_HEX);
  const [gamut, setGamut] = useState<BlankGamut>('display-p3');
  const [bitDepth, setBitDepth] = useState<8 | 16>(8);
  const [name, setName] = useState('');
  const [isCreating, setIsCreating] = useState(false);

  const [presetsReady, setPresetsReady] = useState(false);
  const [clipboardSize, setClipboardSize] = useState<ClipboardImageSize | null>(null);
  const sizeTouchedRef = useRef(false);
  const isCreatingRef = useRef(false);
  useEffect(() => {
    isCreatingRef.current = isCreating;
  }, [isCreating]);

  if (isVisible !== prevIsVisible) {
    setPrevIsVisible(isVisible);
    if (isVisible) {
      setIsCreating(false);
      setUnit('px');
      setWidthValue(DEFAULT_WIDTH);
      setHeightValue(DEFAULT_HEIGHT);
      setDpi(DEFAULT_NEW_DOC_DPI);
      setBackground('transparent');
      setCustomHex(DEFAULT_CUSTOM_HEX);
      setGamut('display-p3');
      setBitDepth(8);
      setPresetsReady(false);
      setClipboardSize(null);
      setName(generateCreationName(state.frames.order.map((id) => state.frames.byId[id]?.name ?? '')));
    }
  }

  useEffect(() => {
    if (!isVisible) return;
    let cancelled = false;
    sizeTouchedRef.current = false;
    readClipboardImageSize(clipboard).then((size) => {
      if (cancelled) return;
      setClipboardSize(size);
      setPresetsReady(true);
      if (size && !sizeTouchedRef.current) {
        setUnit('px');
        setDpi(DEFAULT_NEW_DOC_DPI);
        setWidthValue(size.w);
        setHeightValue(size.h);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [isVisible, clipboard]);

  const widthPx = sizeToPixels(widthValue, unit, dpi);
  const heightPx = sizeToPixels(heightValue, unit, dpi);
  const limits = useMemo(() => {
    const info = pixels.system?.gpuInfo?.();
    return info?.ready ? info.limits : FALLBACK_LIMITS;
  }, [pixels]);
  const verdict = validateBlankCanvasSize(widthPx, heightPx, limits);
  const trimmedName = name.trim();
  const nameTaken = state.frames.order.some((id) => state.frames.byId[id]?.name === trimmedName);
  const nameError = !trimmedName
    ? 'Name cannot be empty.'
    : nameTaken
      ? 'A document with this name already exists.'
      : null;
  const canCreate = verdict.ok && !nameError && !!createBlankCmd;

  const presetOptions: Array<{ label: string; value: SizePresetId }> = clipboardSize
    ? [...SIZE_PRESET_OPTIONS, { label: 'Clipboard', value: 'clipboard' as const }]
    : SIZE_PRESET_OPTIONS;
  const activePreset: SizePresetId | '' =
    (clipboardSize && unit === 'px' && dpi === DEFAULT_NEW_DOC_DPI
      && clipboardSize.w === widthValue && clipboardSize.h === heightValue)
      ? 'clipboard'
      : SIZE_PRESETS.find((p) => p.unit === unit && p.dpi === dpi && p.w === widthValue && p.h === heightValue)?.id ?? '';
  const isClipboardActive = activePreset === 'clipboard';
  const isPortrait = heightPx > widthPx;

  const applyPreset = (id: SizePresetId) => {
    sizeTouchedRef.current = true;
    if (id === 'clipboard') {
      if (!clipboardSize) return;
      setUnit('px');
      setDpi(DEFAULT_NEW_DOC_DPI);
      setWidthValue(clipboardSize.w);
      setHeightValue(clipboardSize.h);
      return;
    }
    const p = SIZE_PRESETS.find((x) => x.id === id);
    if (!p) return;
    setUnit(p.unit);
    setDpi(p.dpi);
    setWidthValue(p.w);
    setHeightValue(p.h);
  };

  const setWidth = (v: number) => {
    sizeTouchedRef.current = true;
    setWidthValue(v);
  };

  const setHeight = (v: number) => {
    sizeTouchedRef.current = true;
    setHeightValue(v);
  };

  const swapOrientation = () => {
    sizeTouchedRef.current = true;
    setWidthValue(heightValue);
    setHeightValue(widthValue);
  };

  const handleUnitChange = (next: BlankSizeUnit) => {
    if (next === unit) return;
    sizeTouchedRef.current = true;
    setWidthValue(pixelsToUnit(widthPx, next, dpi));
    setHeightValue(pixelsToUnit(heightPx, next, dpi));
    setUnit(next);
  };

  const pickCustomBackground = (hex: string) => {
    setCustomHex(hex);
    setBackground('custom');
  };

  const handleCreate = async () => {
    if (!canCreate || isCreating) return;
    setIsCreating(true);
    const payload: CreateBlankPayload = {
      width: widthPx,
      height: heightPx,
      dpi,
      background: background === 'custom' ? { hex: customHex } : background,
      gamut,
      bitDepth,
      name: trimmedName,
    };
    const frameId = await createBlankCmd?.execute(payload);
    if (!frameId) {
      // Failed or refused - keep the dialog open so the user can adjust and retry.
      setIsCreating(false);
    }
  };

  return {
    unit,
    widthValue,
    heightValue,
    widthPx,
    heightPx,
    dpi,
    background,
    customHex,
    gamut,
    bitDepth,
    name,
    isCreating,
    isCreatingRef,
    presetsReady,
    presetOptions,
    activePreset,
    isClipboardActive,
    isPortrait,
    verdict,
    nameError,
    canCreate,
    setName,
    setWidth,
    setHeight,
    setDpi,
    setBackground,
    pickCustomBackground,
    setGamut,
    setBitDepth,
    applyPreset,
    swapOrientation,
    handleUnitChange,
    handleCreate,
  };
}
