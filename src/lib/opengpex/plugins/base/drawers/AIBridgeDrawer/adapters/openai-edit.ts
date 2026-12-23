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
 * openai-edit — pure builders and validators for the OpenAI-style
 * images/edits multipart request.
 *
 * The module is deliberately DOM-free and network-free: it only assembles a
 * FormData and inspects header bytes, so the mask contract is enforced
 * (and testable) before any request goes over the wire.
 *
 * The mask contract follows the OpenAI images/edits convention: the mask is
 * an 8-bit RGBA PNG with the same dimensions as the source image, whose
 * fully transparent pixels mark the area the model may regenerate. The
 * in-house encoder is `coverageToMask` in core/engine/utils/pixel-utils.ts.
 */

import type { ImageEditRequest } from './types';

// ─── Model family detection ────────────────────────────────────────────────────

/**
 * gpt-image-* models have their own parameter rules (different accepted size
 * values, no response_format, …). Both generate() and edit() of the OpenAI
 * provider branch on this, so it lives here as the single source of truth.
 */
export function isGptImage(model: string): boolean {
  return /^gpt-image/i.test(model);
}

// ─── Multipart body construction ───────────────────────────────────────────────

/**
 * Build the multipart body for POST /v1/images/edits.
 *
 * Field semantics mirror the OpenAI images/edits API:
 * - `image`  : the source picture, uploaded under the name `source.png`
 * - `prompt` : what to generate
 * - `n`      : always '1' — the variant strategy is N independent requests,
 *              so the API's n parameter is deliberately not used
 * - `size`   : 'auto' is only understood by gpt-image-* models; anything else
 *              falls back to '1024x1024'
 * - `mask`   : the inpainting mask, appended only when the request carries
 *              one — the API field name is exactly `mask`, uploaded as
 *              `mask.png`
 */
export function buildEditFormData(req: ImageEditRequest, model: string): FormData {
  const formData = new FormData();
  formData.append('image', req.images[0], 'source.png');
  formData.append('prompt', req.prompt || '');
  formData.append('n', '1');
  const size = req.size === 'auto' && !isGptImage(model) ? '1024x1024' : (req.size || '1024x1024');
  formData.append('size', size);
  formData.append('response_format', 'b64_json');
  if (model) formData.append('model', model);
  if (req.mask) formData.append('mask', req.mask, 'mask.png');
  return formData;
}

// ─── Mask / image pair validation ──────────────────────────────────────────────

/** PNG file signature: 89 50 4E 47 0D 0A 1A 0A */
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function isPngSignature(bytes: Uint8Array): boolean {
  if (bytes.length < PNG_SIGNATURE.length) return false;
  return PNG_SIGNATURE.every((byte, i) => bytes[i] === byte);
}

/**
 * Reject an image+mask pair that the images/edits endpoint would bounce.
 *
 * Checks, in order:
 * 1. the source image is present and non-empty (the mask is meaningless
 *    without it),
 * 2. the mask fits the multipart size ceiling (default 50 MB, matching the
 *    API limit; parameterized so tests can use a tiny limit),
 * 3. the mask really is a PNG (signature check),
 * 4. the mask IHDR declares bit depth 8 and color type 6 (truecolor + alpha).
 *    The API needs an alpha channel to know which pixels to regenerate, and
 *    the in-house mask encoder ships 8-bit RGBA — any other combination means
 *    the wrong file was handed in,
 * 5. the source image dimensions can be verified. Only PNG/JPEG/WebP headers
 *    are parseable, which matches exactly the formats images/edits accepts —
 *    an unverifiable image is therefore a wrong-format image,
 * 6. mask dimensions equal source image dimensions.
 */
export async function validateEditMaskPair(
  image: Blob,
  mask: Blob,
  maxMaskBytes = 50 * 1024 * 1024,
): Promise<void> {
  if (!image || image.size === 0) {
    throw new Error('Image editing with a mask requires a non-empty source image.');
  }

  if (mask.size > maxMaskBytes) {
    throw new Error(
      `Inpainting mask is too large: ${mask.size} bytes exceeds the ${maxMaskBytes} byte limit.`,
    );
  }

  const maskBytes = new Uint8Array(await mask.arrayBuffer());

  if (!isPngSignature(maskBytes)) {
    throw new Error('The inpainting mask must be a PNG file (transparent pixels mark the edit area).');
  }

  // IHDR layout: 8-byte signature + 4-byte length + 4-byte 'IHDR' put the
  // header payload at offset 16 — width (BE32) at 16, height (BE32) at 20,
  // bit depth at 24, color type at 25.
  if (maskBytes.length < 26) {
    throw new Error('The inpainting mask PNG is truncated (IHDR header incomplete).');
  }
  const bitDepth = maskBytes[24];
  const colorType = maskBytes[25];
  if (bitDepth !== 8 || colorType !== 6) {
    throw new Error(
      'The inpainting mask must be an 8-bit RGBA PNG (color type 6, with an alpha channel); ' +
      `got bit depth ${bitDepth}, color type ${colorType}. The alpha channel is what ` +
      'marks the pixels the model may regenerate.',
    );
  }

  const imageBytes = new Uint8Array(await image.arrayBuffer());
  const imageDims = sniffImageDimensions(imageBytes);
  if (!imageDims) {
    throw new Error(
      'Source image format could not be verified from its header. ' +
      'Image editing accepts PNG, JPEG or WebP files only.',
    );
  }

  const maskDims = sniffImageDimensions(maskBytes);
  if (!maskDims || maskDims.width !== imageDims.width || maskDims.height !== imageDims.height) {
    const maskText = maskDims ? `${maskDims.width}x${maskDims.height}` : 'unreadable';
    throw new Error(
      `Inpainting mask dimensions (${maskText}) must match the source image ` +
      `dimensions (${imageDims.width}x${imageDims.height}).`,
    );
  }
}

// ─── Header-only dimension sniffing ────────────────────────────────────────────

/** Width/height pair read from a file header. */
export interface ImageDimensions {
  width: number;
  height: number;
}

function asciiAt(bytes: Uint8Array, offset: number, length: number): string {
  let text = '';
  for (let i = 0; i < length; i++) text += String.fromCharCode(bytes[offset + i]);
  return text;
}

/**
 * Read image dimensions from header bytes only — no decode.
 *
 * Used to assert that the mask and the source image have identical
 * dimensions before upload. Only the three formats images/edits accepts are
 * parseable (PNG, JPEG, WebP); anything else returns null rather than
 * guessing, and callers reject the pair.
 */
export function sniffImageDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length >= 24 && isPngSignature(bytes)) {
    // PNG IHDR: width BE32 at 16, height BE32 at 20.
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { width: view.getUint32(16, false), height: view.getUint32(20, false) };
  }

  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    return sniffJpegDimensions(bytes);
  }

  if (bytes.length >= 16 && asciiAt(bytes, 0, 4) === 'RIFF' && asciiAt(bytes, 8, 4) === 'WEBP') {
    return sniffWebpDimensions(bytes);
  }

  return null;
}

/** SOFn markers that carry frame dimensions; C4/C8/CC (DHT/JPG/DAC) excluded. */
const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

function sniffJpegDimensions(bytes: Uint8Array): ImageDimensions | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2; // Skip the SOI (FF D8)
  // Each segment: FF marker, then a 2-byte BE payload length (except the
  // standalone markers handled below). Every read is bounds-guarded.
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return null; // Malformed segment stream
    const marker = bytes[offset + 1];
    if (marker === 0xd9 || marker === 0xda) return null; // EOI / first scan before any SOF
    // Standalone markers without a length field: TEM, RST0-RST7.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    if (JPEG_SOF_MARKERS.has(marker)) {
      // SOFn layout from the marker bytes: FF m | length BE16 | precision |
      // height BE16 | width BE16 — so height sits at offset+5, width at +7.
      if (offset + 9 > bytes.length) return null;
      return { height: view.getUint16(offset + 5, false), width: view.getUint16(offset + 7, false) };
    }
    const segmentLength = view.getUint16(offset + 2, false);
    if (segmentLength < 2) return null; // Length must count itself
    offset += 2 + segmentLength;
  }
  return null;
}

function sniffWebpDimensions(bytes: Uint8Array): ImageDimensions | null {
  // Layout: 'RIFF' at 0, size at 4, 'WEBP' at 8, then the first chunk:
  // fourcc at 12, chunk size LE32 at 16, chunk data from 20.
  const fourcc = asciiAt(bytes, 12, 4);

  if (fourcc === 'VP8X') {
    // Extended format: chunk data bytes 4-9 hold canvas width-1 and
    // height-1 as 24-bit little-endian values (bytes 0-3 are flags).
    if (bytes.length < 30) return null;
    const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
    const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
    return { width, height };
  }

  if (fourcc === 'VP8 ') {
    // Lossy format: chunk data holds a 3-byte frame tag, then the 3-byte
    // start code 9D 01 2A, then 14-bit little-endian width and height (the
    // top 2 bits of each second byte are scale flags and are masked off).
    if (bytes.length < 30) return null;
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
    const width = bytes[26] | ((bytes[27] & 0x3f) << 8);
    const height = bytes[28] | ((bytes[29] & 0x3f) << 8);
    return { width, height };
  }

  if (fourcc === 'VP8L') {
    // Lossless format: chunk data starts with the 0x2F signature byte,
    // followed by 14-bit width-1 and 14-bit height-1 packed little-endian
    // across the next 4 bytes.
    if (bytes.length < 25) return null;
    if (bytes[20] !== 0x2f) return null;
    const packed =
      bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24);
    return { width: (packed & 0x3fff) + 1, height: ((packed >>> 14) & 0x3fff) + 1 };
  }

  return null;
}
