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
 * PNG chunk builders (writers).
 *
 * Each function constructs a complete PNG chunk (length + type + data + CRC)
 * ready for insertion into a PNG byte stream.
 */

import { buildChunk } from './chunks';
import { compressZlib } from './zlib';

/**
 * CICP code points (ITU-T H.273) declaring the rec2020 SDR export colour space.
 *
 * The transfer code point is 1 (ITU-R BT.709 OETF) because the curve the export
 * pipeline actually applies for rec2020 (`trc.ts linearToRec2020`, constants
 * REC2020_ALPHA/BETA) is the BT.709/BT.2020 OETF shape (α = 1.0993, β = 0.018,
 * exponent 0.45) — H.273 defines code point 1 as that functional form. The
 * PQ (transfer 16) form of the same primaries belongs exclusively to the HDR
 * AVIF lane, never to an SDR PNG.
 */
export const REC2020_CICP = {
  /** 9 = ITU-R BT.2020 colour primaries. */
  primaries: 9,
  /** 1 = ITU-R BT.709 OETF (functionally the BT.2020 SDR OETF this export applies). */
  transfer: 1,
  /** 0 = RGB identity matrix — PNG Third Edition requires 0 (RGB is the only colour model). */
  matrixCoefficients: 0,
  /** 1 = full-range quantization (PNG samples: 0 = reference black, max = nominal peak). */
  fullRange: 1,
} as const;

/** The four 1-byte CICP fields of a cICP payload, in wire order. */
export interface CicpValues {
  readonly primaries: number;
  readonly transfer: number;
  readonly matrixCoefficients: number;
  readonly fullRange: number;
}

/**
 * Build cICP chunk (PNG Third Edition): four 1-byte unsigned H.273 code points
 * (colour primaries, transfer function, matrix coefficients, video full-range
 * flag), exactly in that wire order.
 *
 * Per the PNG Third Edition: the chunk MUST sit before PLTE and IDAT; it is the
 * highest-precedence colour chunk, and the legacy colour declarations (iCCP /
 * sRGB / gAMA / cHRM) must not be emitted alongside it — the encoder owns that
 * suppression, this builder only produces the bytes. Applicability: the values
 * describe RGB samples, so the chunk is only meaningful on truecolour images
 * (colour types 2 and 6); greyscale and indexed images must not carry it.
 */
export function buildCicpChunk(cicp: CicpValues = REC2020_CICP): Uint8Array {
  return buildChunk(
    'cICP',
    Uint8Array.of(cicp.primaries, cicp.transfer, cicp.matrixCoefficients, cicp.fullRange),
  );
}

/** Build pHYs chunk for DPI injection */
export function buildPhysChunk(dpi: number): Uint8Array {
  const ppm = Math.round(dpi / 0.0254); // DPI → pixels per meter
  const data = new Uint8Array(9);
  const view = new DataView(data.buffer);
  view.setUint32(0, ppm, false); // X pixels per unit
  view.setUint32(4, ppm, false); // Y pixels per unit
  data[8] = 1; // Unit = meter
  return buildChunk('pHYs', data);
}

/** Build sRGB chunk (rendering intent = Perceptual) */
export function buildSrgbChunk(): Uint8Array {
  return buildChunk('sRGB', new Uint8Array([0])); // 0 = Perceptual
}

/**
 * Build iCCP chunk with deflate-compressed ICC Profile (PNG spec compliant).
 * Uses browser-native CompressionStream for zlib deflate.
 */
export async function buildIccpChunk(
  iccBytes: Uint8Array,
  profileName?: string,
): Promise<Uint8Array> {
  const name = new TextEncoder().encode(profileName || 'ICC Profile');
  const compressed = await compressZlib(iccBytes);

  // iCCP: name\0 + compression_method(0) + compressed_data
  const data = new Uint8Array(name.length + 1 + 1 + compressed.length);
  data.set(name, 0);
  data[name.length] = 0;     // null terminator
  data[name.length + 1] = 0; // compression method (0 = deflate)
  data.set(compressed, name.length + 2);

  return buildChunk('iCCP', data);
}

/** Build tEXt chunk (key\0value) */
export function buildTextChunk(key: string, value: string): Uint8Array {
  const keyBytes = new TextEncoder().encode(key);
  const valueBytes = new TextEncoder().encode(value);
  const data = new Uint8Array(keyBytes.length + 1 + valueBytes.length);
  data.set(keyBytes, 0);
  data[keyBytes.length] = 0; // null separator
  data.set(valueBytes, keyBytes.length + 1);
  return buildChunk('tEXt', data);
}

/** Build tIME chunk (last modification timestamp) */
export function buildTimeChunk(date?: Date): Uint8Array {
  const d = date || new Date();
  const data = new Uint8Array(7);
  const view = new DataView(data.buffer);
  view.setUint16(0, d.getUTCFullYear(), false);
  data[2] = d.getUTCMonth() + 1;
  data[3] = d.getUTCDate();
  data[4] = d.getUTCHours();
  data[5] = d.getUTCMinutes();
  data[6] = d.getUTCSeconds();
  return buildChunk('tIME', data);
}

/** Build eXIf chunk from raw EXIF bytes */
export function buildExifChunk(exifBytes: Uint8Array): Uint8Array {
  return buildChunk('eXIf', exifBytes);
}
