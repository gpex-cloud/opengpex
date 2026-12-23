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
 * Bare 8-bit RGBA truecolor PNG encoder.
 *
 * Wraps already-prepared RGBA bytes into a minimal PNG:
 * signature + IHDR (color type 6 truecolor+alpha, bit depth 8, no interlace)
 * + a single IDAT + IEND, built from the shared chunk/zlib primitives.
 *
 * How this differs from the full `encodePng` pipeline: it performs NO color
 * management (no ICC profile, no gamut/TRC handling) and emits NO ancillary
 * chunks (no sRGB / gAMA / iCCP / pHYs / tEXt / tIME). It is pure JavaScript
 * on top of the native CompressionStream — no WASM, no canvas, no
 * createImageBitmap — so it runs unchanged in the main thread, in workers,
 * and in node-env tests, and its output is byte-deterministic for a given
 * input.
 *
 * Use it for protocol artifacts and pure-pixel payloads (mask blobs handed
 * to HTTP APIs, synthetic fixture images) where byte determinism and Node
 * testability matter more than color fidelity. Color-managed exports of
 * photographic content stay with `encodePng`.
 *
 * Scanlines carry filter byte 0 (None) only. These PNGs are consumed
 * byte-for-byte by machines, not viewed as photographs: filter-0 data
 * compresses adequately with the shared zlib wrapper, and every row stays
 * trivially verifiable (row start byte is always 0, row body is the raw
 * RGBA run) — exactly what the round-trip tests rely on.
 */

import { PNG_SIGNATURE, buildChunk, concat } from './chunks';
import { compressZlib } from './zlib';

/**
 * Encode raw RGBA pixels as a bare 8-bit truecolor+alpha PNG.
 *
 * @param rgba - Pixel bytes, exactly `width * height * 4` entries, row-major.
 * @param width - Image width in pixels; must be a positive integer.
 * @param height - Image height in pixels; must be a positive integer.
 * @returns The complete PNG stream as raw bytes.
 * @throws When dimensions are not positive integers or `rgba.length` does
 *         not equal `width * height * 4`.
 */
export async function encodeBarePng8(
  rgba: Uint8Array,
  width: number,
  height: number,
): Promise<Uint8Array> {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(
      `encodeBarePng8: dimensions must be positive integers, got ${width}x${height}`,
    );
  }
  const expected = width * height * 4;
  if (rgba.length !== expected) {
    throw new Error(
      `encodeBarePng8: rgba length ${rgba.length} does not match width*height*4 ${expected}`,
    );
  }

  // IHDR: 13 bytes — width(4) height(4) bitDepth(1) colorType(1)
  // compression(1) filter(1) interlace(1); the three method bytes stay 0.
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width, false);
  view.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth: 8 bits per channel
  ihdr[9] = 6; // color type: truecolor with alpha

  // Raw IDAT stream: per row, filter byte 0 followed by the row's RGBA bytes.
  const stride = 1 + width * 4;
  const rawIdat = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    rawIdat[rowStart] = 0; // filter type None
    rawIdat.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), rowStart + 1);
  }

  const idat = await compressZlib(rawIdat);
  return concat([
    PNG_SIGNATURE,
    buildChunk('IHDR', ihdr),
    buildChunk('IDAT', idat),
    buildChunk('IEND', new Uint8Array(0)),
  ]);
}
