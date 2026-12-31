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

import React, { useEffect, useRef, useState } from 'react';
import { X, AlertCircle, ImagePlus, Loader2, RectangleHorizontal, RectangleVertical } from 'lucide-react';
import { Motion } from '@opengpex/editor/core/motion';
import { EDITOR_Z_INDEX } from '@opengpex/editor/core/helpers/config';
import FancyButton from '@opengpex/editor/widgets/FancyButton';
import ComboInput from '@opengpex/editor/widgets/ComboInput';
import ColorSwatchRow from '@opengpex/editor/widgets/ColorSwatchRow';
import FunctionTabs from '@opengpex/editor/widgets/FunctionTabs';
import { DPI_PRESETS } from '@opengpex/editor/core/files';
import type { BlankGamut, BlankSizeUnit } from '../utils-create';
import {
  DEFAULT_NEW_DOC_DPI,
  NEW_DOC_BACKGROUNDS,
  NEW_DOC_BIT_DEPTHS,
  NEW_DOC_GAMUTS,
  NEW_DOC_UNITS,
  useNewDocumentForm,
  type BackgroundPreset,
  type BitDepthKey,
  type SizePresetId,
} from '../hooks';

function FieldLabel({ children }: { children: React.ReactNode }) {
  return (
    <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-tight w-20 shrink-0">
      {children}
    </span>
  );
}

interface NewDocumentModalProps {
  isVisible: boolean;
  onCancel: () => void;
}

/**
 * NewDocumentModal - the New Document dialog.
 *
 * Shell (overlay, panel, title bar, Motion enter/exit, Escape) mirrors
 * `widgets/FancyChoice.tsx`; form state, clipboard probing, validation, and
 * submission live in `../hooks.ts` (`useNewDocumentForm`).
 */
export function NewDocumentModal({ isVisible, onCancel }: NewDocumentModalProps) {
  const form = useNewDocumentForm(isVisible);

  const containerRef = useRef<HTMLDivElement>(null);
  const modalRef = useRef<HTMLDivElement>(null);
  /** Wraps the Name field: ComboInput exposes no ref, so focus is driven from here. */
  const nameFieldRef = useRef<HTMLDivElement>(null);
  const onCancelRef = useRef(onCancel);
  useEffect(() => {
    onCancelRef.current = onCancel;
  }, [onCancel]);

  const [shouldRender, setShouldRender] = useState(isVisible);
  const [prevIsVisible, setPrevIsVisible] = useState(isVisible);

  if (isVisible !== prevIsVisible) {
    setPrevIsVisible(isVisible);
    if (isVisible) {
      setShouldRender(true);
    }
  }

  useEffect(() => {
    if (isVisible) {
      if (containerRef.current) {
        Motion.to(containerRef.current, { opacity: 1, duration: 0.3, pointerEvents: 'auto' });
      }
      if (modalRef.current) {
        Motion.fromTo(
          modalRef.current,
          { scale: 0.92, opacity: 0, y: 20 },
          { scale: 1, opacity: 1, y: 0, duration: 0.5, ease: 'expo.out' },
        );
      }
      const focusTimer = requestAnimationFrame(() => {
        const input = nameFieldRef.current?.querySelector('input');
        if (!input) return;
        input.focus();
        const end = input.value.length;
        input.setSelectionRange(end, end);
      });
      const handleKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape' && !form.isCreatingRef.current) {
          e.preventDefault();
          onCancelRef.current();
        }
      };
      window.addEventListener('keydown', handleKeyDown);
      return () => {
        cancelAnimationFrame(focusTimer);
        window.removeEventListener('keydown', handleKeyDown);
      };
    }

    if (containerRef.current) {
      Motion.to(containerRef.current, {
        opacity: 0,
        duration: 0.2,
        pointerEvents: 'none',
        onComplete: () => {
          setShouldRender(false);
        },
      });
    }
    if (modalRef.current) {
      Motion.to(modalRef.current, { scale: 0.95, opacity: 0, y: 8, duration: 0.2 });
    }
  }, [isVisible, form.isCreatingRef]);

  if (!shouldRender) return null;

  const unitSuffix = <span className="text-[9px] text-[var(--text-muted)]">{form.unit}</span>;

  return (
    <div
      ref={containerRef}
      className="fixed inset-0 flex items-center justify-center p-4 bg-zinc-950/30 backdrop-blur-[2px] opacity-0 pointer-events-none"
      style={{ zIndex: EDITOR_Z_INDEX.MODAL.DIALOG }}
    >
      <div
        ref={modalRef}
        aria-busy={form.isCreating}
        className="relative w-full max-w-[520px] bg-[var(--bg-panel)] backdrop-blur-3xl rounded-2xl border border-[var(--border-light)] shadow-[0_32px_80px_rgba(0,0,0,0.25)]"
      >
        {/* Title bar */}
        <div className="flex items-center justify-between px-5 pt-5 pb-4">
          <h3 className="flex items-center gap-2 text-[var(--text-main)] text-base font-black tracking-tight leading-tight">
            <ImagePlus size={16} strokeWidth={2.5} className="text-indigo-500" />
            Create a blank image
          </h3>
          <button
            onClick={onCancel}
            disabled={form.isCreating}
            className="flex-shrink-0 w-7 h-7 rounded-lg flex items-center justify-center outline-none
              bg-[var(--bg-stage)] dark:bg-white/[0.04]
              border border-[var(--border-subtle)] dark:border-white/[0.08]
              hover:bg-[var(--bg-panel)] dark:hover:bg-white/[0.08]
              hover:border-[var(--border-light)]
              text-[var(--text-muted)] hover:text-[var(--text-main)]
              disabled:opacity-40 disabled:pointer-events-none
              transition-all duration-200 cursor-pointer"
          >
            <X size={14} strokeWidth={2.5} />
          </button>
        </div>

        {/* Form body */}
        <div className="px-5 pb-5 space-y-3">
          {/* Freeze every input together while creating so shown values always match the submitted payload. */}
          <div
            inert={form.isCreating || undefined}
            className={`space-y-3 transition-opacity ${
              form.isCreating ? 'opacity-60 pointer-events-none select-none' : ''
            }`}
          >
            {/* Name */}
            <div ref={nameFieldRef} className="flex items-center gap-2">
              <FieldLabel>Name</FieldLabel>
              <ComboInput<string>
                type="text"
                value={form.name}
                onChange={form.setName}
                inputStyle={{ fontSize: 11 }}
                className="flex-1"
              />
            </div>

            {/* Presets: held invisible until the clipboard probe settles so the row never shifts. */}
            <div className={`flex items-center gap-2 ${form.presetsReady ? '' : 'opacity-0'}`}>
              <FieldLabel>Preset</FieldLabel>
              <FunctionTabs<SizePresetId | ''>
                forModal
                options={form.presetOptions}
                value={form.activePreset}
                onChange={(v) => { if (v) form.applyPreset(v); }}
                activeTone={form.isClipboardActive ? 'amber' : 'default'}
                size="sm"
                className="flex-1"
              />
            </div>
            <div className="border-t border-[var(--border-subtle)] dark:border-white/[0.06]" />

            {/* Size */}
            <div className="flex items-center gap-2">
              <FieldLabel>Size</FieldLabel>
              <div className="flex-1 flex items-center gap-1.5">
                <ComboInput<number>
                  label="W"
                  type="number"
                  value={form.widthValue}
                  onChange={form.setWidth}
                  suffix={unitSuffix}
                  className={`flex-1 ${form.isClipboardActive ? '[&_input]:text-amber-600 dark:[&_input]:text-amber-400' : ''}`}
                />
                <span className="text-[var(--text-muted)] text-[10px]">×</span>
                <ComboInput<number>
                  label="H"
                  type="number"
                  value={form.heightValue}
                  onChange={form.setHeight}
                  suffix={unitSuffix}
                  className={`flex-1 ${form.isClipboardActive ? '[&_input]:text-amber-600 dark:[&_input]:text-amber-400' : ''}`}
                />
                <ComboInput<number>
                  type="number"
                  value={form.dpi}
                  onChange={(v) => form.setDpi(Math.max(1, Math.round(v || DEFAULT_NEW_DOC_DPI)))}
                  options={DPI_PRESETS.map((p) => p.value)}
                  byPortal={false}
                  suffix={<span className="text-[9px] text-[var(--text-muted)]">dpi</span>}
                  className="w-[7.5rem] shrink-0"
                />
                <FancyButton
                  forModal
                  onClick={form.swapOrientation}
                  title={form.isPortrait ? 'Switch to landscape' : 'Switch to portrait'}
                  iconOnly
                  size="xs"
                  shape="rect"
                  variant="zinc"
                  subtle
                  className="shrink-0"
                >
                  {form.isPortrait ? <RectangleVertical size={14} /> : <RectangleHorizontal size={14} />}
                </FancyButton>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <FieldLabel>Unit</FieldLabel>
              <FunctionTabs<BlankSizeUnit>
                forModal
                options={NEW_DOC_UNITS}
                value={form.unit}
                onChange={form.handleUnitChange}
                size="sm"
                className="w-44"
              />
              <span className="ml-auto text-[10px] tabular-nums text-[var(--text-muted)]/70">
                {form.widthPx} × {form.heightPx} px
              </span>
            </div>

            {/* Background */}
            <div className="flex items-center gap-2">
              <FieldLabel>Background</FieldLabel>
              <FunctionTabs<BackgroundPreset | ''>
                forModal
                options={NEW_DOC_BACKGROUNDS}
                value={form.background === 'custom' ? '' : form.background}
                onChange={(v) => { if (v) form.setBackground(v); }}
                size="sm"
                className="w-64 shrink-0"
              />
              <span className="text-[9px] font-black uppercase tracking-tight text-[var(--text-muted)]/60">-or-</span>
              <div className="flex-1 min-w-0">
                <ColorSwatchRow
                  forModal
                  label="Fill"
                  labelClassName="hidden"
                  color={form.customHex}
                  onChange={form.pickCustomBackground}
                />
              </div>
            </div>

            {/* Colour profile + bit depth */}
            <div className="flex items-center gap-2">
              <FieldLabel>Profile</FieldLabel>
              <FunctionTabs<BlankGamut>
                forModal
                options={NEW_DOC_GAMUTS}
                value={form.gamut}
                onChange={form.setGamut}
                size="sm"
                className="flex-1"
              />
            </div>
            <div className="flex items-center gap-2">
              <FieldLabel>Depth</FieldLabel>
              <FunctionTabs<BitDepthKey>
                forModal
                options={NEW_DOC_BIT_DEPTHS}
                value={String(form.bitDepth) as BitDepthKey}
                onChange={(v) => form.setBitDepth(v === '16' ? 16 : 8)}
                size="sm"
                className="w-44"
              />
            </div>
          </div>

          {/* Validation */}
          {(!form.verdict.ok || form.nameError || (form.verdict.ok && form.verdict.warning)) && (
            <div className="flex items-start gap-2 pt-1">
              <AlertCircle
                size={12}
                className={`flex-shrink-0 mt-0.5 ${!form.verdict.ok || form.nameError ? 'text-rose-500' : 'text-amber-500'}`}
                strokeWidth={2.5}
              />
              <p className={`text-[10px] leading-relaxed ${!form.verdict.ok || form.nameError ? 'text-rose-500' : 'text-amber-500'}`}>
                {!form.verdict.ok ? form.verdict.reason : form.nameError ?? (form.verdict.ok ? form.verdict.warning : '')}
              </p>
            </div>
          )}

          {/* Create */}
          <div className="pt-2">
            <FancyButton
              forModal
              onClick={() => { void form.handleCreate(); }}
              disabled={!form.canCreate || form.isCreating}
              variant="green"
              size="md"
              shape="pill"
              className="w-full justify-center"
            >
              {form.isCreating ? (
                <span className="inline-flex items-center gap-2">
                  <Loader2 size={14} className="animate-spin" />
                  Creating…
                </span>
              ) : (
                'Create'
              )}
            </FancyButton>
          </div>
        </div>
      </div>
    </div>
  );
}

export default NewDocumentModal;
