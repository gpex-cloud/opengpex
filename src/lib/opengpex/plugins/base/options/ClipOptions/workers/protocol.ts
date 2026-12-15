/**
 * OpenGPEX - An Open-source, Web-based Graphics and Photo editor.
 * Copyright (C) 2026 The OpenGPEX Authors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, version 3 of the License.
 *
 * SPDX-License-Identifier: GPL-3.0-only
 */

/**
 * ClipOptions Worker Protocol
 *
 * Wire-level types for the request/response exchanged between the main
 * thread (client.ts) and the ClipOptions compute workers:
 *   - alpha.worker.ts  (Select from Alpha)
 *   - offset.worker.ts (Morphological/vertex-normal ring offset)
 *   - invert.worker.ts (Selection invert + boolean combine via polygon-clipping)
 */

// ─────────────────────────── Alpha Worker Protocol ──────────────────────────────

/** Main thread → alpha.worker */
export interface AlphaRequest {
  reqId: number;
  type: 'alpha';
  imageData: {
    data: ArrayBuffer;
    width: number;
    height: number;
  };
  /** Alpha threshold (0–255). Pixels with alpha > threshold are selected. */
  threshold: number;
  /** Douglas–Peucker simplification epsilon. */
  simplifyEpsilon: number;
}

/** alpha.worker → Main thread */
export interface AlphaResponse {
  reqId: number;
  rings: { x: number; y: number }[][] | null;
  debug?: { opaquePixels: number; totalPixels: number; ms: number };
  error?: string;
}

// ─────────────────────────── Offset Worker Protocol ─────────────────────────────

/** Main thread → offset.worker */
export interface OffsetRequest {
  reqId: number;
  type: 'offset';
  /** Input polygon rings (Point2D[][]) */
  rings: { x: number; y: number }[][];
  /** Offset distance in pixels (negative = expand, positive = contract — matches offsetRings convention) */
  distance: number;
  /** Canvas width (rasterization bounds for morphological offset) */
  canvasW: number;
  /** Canvas height */
  canvasH: number;
  /** Whether to use vertex-normal (regular) or morphological (irregular) algorithm */
  algorithm: 'vertex-normal' | 'morphological';
  /** Douglas–Peucker simplification epsilon (only for morphological, default 1.0) */
  simplifyEpsilon?: number;
}

/** offset.worker → Main thread */
export interface OffsetResponse {
  reqId: number;
  /** Offset rings, or null if selection collapses */
  rings: { x: number; y: number }[][] | null;
  debug?: { ms: number };
  error?: string;
}

// ─────────────────────────── Invert Worker Protocol ─────────────────────────────

/** Main thread → invert.worker */
export interface InvertRequest {
  reqId: number;
  type: 'invert';
  /** Input polygon rings (Point2D[][]) */
  rings: { x: number; y: number }[][];
  /** Canvas width */
  canvasW: number;
  /** Canvas height */
  canvasH: number;
}

/** invert.worker → Main thread */
export interface InvertResponse {
  reqId: number;
  /**
   * Inverted rings (polygon-clipping boolean difference), or null.
   * ERROR/EMPTY semantics: `error` non-empty = the computation FAILED and
   * the caller must keep the existing selection; `rings` null with NO
   * `error` = a LEGAL empty result (e.g. a full-canvas selection inverts to
   * nothing) that the caller may clear the selection with. The two cases
   * must never be collapsed.
   */
  rings: { x: number; y: number }[][] | null;
  debug?: { ms: number };
  /** Worker-side failure message; absent = the math itself succeeded. */
  error?: string;
}

// ─────────────────────────── Boolean Worker Protocol ────────────────────────────

import type { PolyBoolOp } from '@opengpex/editor/core/geometry/poly-bool';
export type { PolyBoolOp };

/** Main thread → invert.worker (boolean mode) */
export interface BooleanRequest {
  reqId: number;
  type: 'boolean';
  /** Boolean operation to apply. */
  op: PolyBoolOp;
  /** Existing selection rings (Point2D[][]) — the left operand. */
  base: { x: number; y: number }[][];
  /** Newly drawn selection rings (Point2D[][]) — the right operand. */
  incoming: { x: number; y: number }[][];
}

/** invert.worker → Main thread (boolean mode) */
export interface BooleanResponse {
  reqId: number;
  /**
   * Combined rings, or null.
   * ERROR/EMPTY semantics: `error` non-empty = the computation FAILED and
   * the caller must keep the existing selection; `rings` null with NO
   * `error` = a LEGAL empty boolean result (e.g. Alt subtracted the whole
   * selection) that the caller may clear the selection with. The two cases
   * must never be collapsed.
   */
  rings: { x: number; y: number }[][] | null;
  debug?: { ms: number };
  /** Worker-side failure message; absent = the math itself succeeded. */
  error?: string;
}

