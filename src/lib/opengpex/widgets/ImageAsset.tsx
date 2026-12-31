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

import React, { useSyncExternalStore } from 'react';
import { useEditorServices } from '@opengpex/editor/core/context';

interface ImageAssetProps extends React.ImgHTMLAttributes<HTMLImageElement> {
  assetId?: string;
  src?: string;
  fallback?: React.ReactNode;
}

/**
 * ImageAsset: Smart asset image component.
 *
 * Preview resolution is assetId-first and lazily minted: while the asset's
 * bytes are still in flight (deferred-encode window after a paint stroke, or
 * a not-yet-hydrated record) the snapshot is `undefined` and the optional
 * `fallback` renders instead — no fabricated URL is ever assigned to
 * `<img src>`, so no broken-image glyph ever flashes. Once the bytes land,
 * the asset service's notification re-runs the snapshot, a real ObjectURL is
 * minted once and cached on the pool entry, and the image heals itself.
 * Without an `assetId` the component degrades to a plain `<img>` over `src`
 * (external URLs and static sample images).
 *
 * Window-period behavior — the component renders in exactly one of three
 * forms, keyed on the resolved snapshot:
 * 1. RESOLVED (`assetId` bytes landed, or a plain `src` prop): `<img>` with
 *    the real URL.
 * 2. UNRESOLVED + `fallback` supplied: the fallback node renders instead of
 *    the `<img>` (callers that need a fixed footprint pass a sized fallback).
 * 3. UNRESOLVED + no `fallback`: `<img>` renders with NO `src` attribute —
 *    React omits an undefined attribute entirely, so the browser issues zero
 *    network requests and shows no broken-image glyph; the element is an
 *    empty slot whose footprint is whatever the surrounding container sizes
 *    it to (panel background shows through). Form 3 heals into form 1 when
 *    the bytes land, with no remount.
 */
const ImageAsset = ({ assetId, src, fallback, ...props }: ImageAssetProps) => {
  const { assets } = useEditorServices();

  // External-store read: listen to pool-state changes so a deferred
  // commit (bytes landing) re-renders this component with the freshly minted
  // preview URL. Without an assetId the src prop is the snapshot verbatim.
  const resolvedSrc = useSyncExternalStore(
    assets.listen,
    () => (assetId ? assets.getObjectURL(assetId) : src),
  );

  if (!resolvedSrc && fallback) {
    return <>{fallback}</>;
  }

  return (
    <img
      src={resolvedSrc}
      decoding="async"
      {...props}
      alt={props.alt || ''}
    />
  );
};

export default ImageAsset;
