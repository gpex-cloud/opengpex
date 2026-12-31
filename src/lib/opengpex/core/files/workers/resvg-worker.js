/**
 * OpenGPEX - SVG Rasterizer Worker (resvg-wasm)
 *
 * Dedicated Worker for SVG → PNG rasterization using resvg-wasm (Rust resvg compiled to WASM).
 * Lazily loaded by VectorHandler when SVG files are imported.
 *
 * Protocol: { id, fn, args } → { id, out } | { id, error }
 *
 * Functions:
 * - transcodeSvg(svgText: string, params: { width?, height?, maxDimension? }) → Uint8Array (PNG)
 *
 * SPDX-License-Identifier: GPL-3.0-only
 */

import { fetchBinaryWithProgress } from '/hb/js/fetch-binary.mjs';

let resvgModule = null;
let resvgInitPromise = null;

async function ensureResvgReady() {
  if (resvgModule) return;
  if (resvgInitPromise) return resvgInitPromise;

  resvgInitPromise = (async () => {
    self.postMessage({ type: 'lib-download', id: 'resvg', phase: 'loading', loaded: 0 });

    // Dynamic import of the resvg ESM module (served from same directory)
    const mod = await import('/ext/wasm/resvg/index.js');

    // Fetch and initialize the WASM binary with progress reporting
    const wasmBytes = await fetchBinaryWithProgress('/ext/wasm/resvg/resvg.wasm', 'resvg');
    self.postMessage({ type: 'lib-download', id: 'resvg', phase: 'initializing', loaded: wasmBytes.byteLength });
    await mod.initWasm(wasmBytes);

    resvgModule = mod;
    self.postMessage({ type: 'lib-download', id: 'resvg', phase: 'ready', loaded: 0 });
    console.log('[ResvgWorker] resvg-wasm initialized');
  })().catch((err) => {
    resvgInitPromise = null;
    self.postMessage({ type: 'lib-download', id: 'resvg', phase: 'error', loaded: 0 });
    throw err;
  });

  return resvgInitPromise;
}

/**
 * Transcode SVG text → PNG bytes using resvg-wasm.
 */
async function transcodeSvg(svgText, params) {
  await ensureResvgReady();

  let fitTo;
  if (params?.width) {
    fitTo = { mode: 'width', value: params.width };
  } else if (params?.height) {
    fitTo = { mode: 'height', value: params.height };
  } else {
    fitTo = { mode: 'width', value: params?.maxDimension || 4096 };
  }

  const resvg = new resvgModule.Resvg(svgText, { fitTo });
  const rendered = resvg.render();
  const pngData = rendered.asPng();

  return new Uint8Array(pngData.buffer || pngData);
}

// ═══════════════════════════════════════════════════════════════════════════════
// Worker Message Handler
// ═══════════════════════════════════════════════════════════════════════════════

const handlers = { transcodeSvg };

self.onmessage = async ({ data: msg }) => {
  const { id, fn, args } = msg;

  if (!handlers[fn]) {
    self.postMessage({ id, error: `Unknown function: ${fn}` });
    return;
  }

  try {
    const result = await handlers[fn](...(args || []));
    const transfer = result?.buffer ? [result.buffer] : [];
    self.postMessage({ id, out: result }, transfer);
  } catch (err) {
    self.postMessage({ id, error: err?.message || String(err) });
  }
};
