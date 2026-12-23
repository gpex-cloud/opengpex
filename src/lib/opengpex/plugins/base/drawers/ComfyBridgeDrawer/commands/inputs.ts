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
 * ComfyBridgeDrawer Commands — Run Input Production
 *
 * First phase of a custom-workflow run: uploads everything the workflow
 * needs BEFORE its prompt can be submitted.
 * - Main input image (img2img workflows): composited per the configured
 *   input source, uploaded to ComfyUI.
 * - Selection mask (workflows with a LoadImageMask node + 'selection-mask'
 *   input source): rasterized via `pixel-utils` (`polygonToCoverage` +
 *   `coverageToMask`), validated, and uploaded to ComfyUI.
 *
 * Returns a typed result for guard rejections instead of touching HUD, busy
 * state, or execution-state lifecycle — the orchestrator owns all of those
 * in one place. Upload network errors throw and propagate to the caller.
 */

import { EditorContextValue, asLocalShape } from '@opengpex/editor/core/types';
import { coverageToMask, polygonToCoverage } from '@opengpex/editor/core/engine/utils/pixel-utils';
import { ComfyClient } from '../api/client';
import type { ComfyBridgeConfig, InputSource, UserWorkflow } from '../protocols';

/** Files uploaded to ComfyUI that the workflow template must reference. */
export interface RunInputs {
  /** Server-side filename of the uploaded main input image (img2img runs). */
  comfyFilename?: string;
  /** Server-side filename of the uploaded selection mask (masked inpaint runs). */
  comfyMaskFilename?: string;
}

/**
 * Result of the input production phase. `{ failed: true, error }` reports a
 * guard rejection; the orchestrator presents the HUD error and unwinds state.
 */
export type ProduceRunInputsResult =
  | { failed: true; error: string; comfyFilename?: undefined; comfyMaskFilename?: undefined }
  | ({ failed: false } & RunInputs);

// ─── Helper: Get input image as Blob based on inputSource config ───────────────

async function getInputImageBlob(ctx: EditorContextValue, inputSource: InputSource): Promise<Blob | null> {
  const { activeFrame, pixels } = ctx;
  if (!activeFrame) return null;

  if (inputSource === 'merged-frame') {
    // Composite all visible layers of the active frame (non-destructive)
    const result = await pixels.render.compositeFrame(activeFrame);
    return result.displayBlob;
  }

  // Default: active-layer — composite single layer (includes transforms/masks/adjustments).
  // The 'selection-mask' source intentionally shares this exact path for the
  // MAIN image: its only difference is the extra selection mask, which is
  // produced separately in the submit flow (see the mask upload block below).
  const { activeLayer } = ctx;
  if (!activeLayer) return null;

  const localRoi = asLocalShape({ x: 0, y: 0, w: activeFrame.canvas.w, h: activeFrame.canvas.h });
  const composited = await pixels.render.compositeLayers([activeLayer], activeFrame, localRoi);
  return composited.displayBlob;
}

// ─── Phase: produce + upload run inputs ────────────────────────────────────────

/**
 * Produces and uploads the main input image and (when requested) the selection
 * mask. Pure phase work: returns `{ failed: true, error }` for missing inputs;
 * the orchestrator owns HUD reporting and lifecycle cleanup.
 */
export async function produceRunInputs(
  ctx: EditorContextValue,
  config: ComfyBridgeConfig,
  customWorkflow: UserWorkflow,
  client: ComfyClient,
): Promise<ProduceRunInputsResult> {
  // Upload input image if the workflow is img2img (has a LoadImage node)
  let comfyFilename: string | undefined;
  if (customWorkflow.inputNodeId && customWorkflow.mode === 'img2img') {
    const inputSource = config.inputSource || 'active-layer';
    const imageBlob = await getInputImageBlob(ctx, inputSource);
    if (imageBlob) {
      const uploadName = `opengpex_input_${Date.now()}.png`;
      comfyFilename = await client.uploadImage(imageBlob, uploadName);
    } else {
      const errMsg = inputSource === 'merged-frame'
        ? 'No active frame available.'
        : 'No active image layer. Select a layer first.';
      return { failed: true, error: errMsg };
    }
  }

  // Upload the selection mask when the workflow carries a LoadImageMask
  // node AND the user chose the 'selection-mask' input source. With any
  // other source the upload is deliberately skipped: the user picked a
  // different input path (or wired the mask node by hand), so silently
  // overwriting its mask here would ignore that choice.
  let comfyMaskFilename: string | undefined;
  if (customWorkflow.maskNodeId && (config.inputSource || 'active-layer') === 'selection-mask') {
    const activeFrame = ctx.activeFrame;
    const confinement = activeFrame?.confinement ?? null;
    const maskWidth = activeFrame?.canvas.w ?? 0;
    const maskHeight = activeFrame?.canvas.h ?? 0;
    const coverage = activeFrame && confinement
      ? polygonToCoverage(confinement.rings, maskWidth, maskHeight)
      : null;
    const maskBlob = coverage
      ? await coverageToMask(coverage, maskWidth, maskHeight, 'red')
      : undefined;

    if (!maskBlob) {
      return {
        failed: true,
        error: 'Selection mask requires an active selection. Make a selection first.',
      };
    }

    comfyMaskFilename = await client.uploadImage(maskBlob, `opengpex_mask_${Date.now()}.png`);
  }

  return { failed: false, comfyFilename, comfyMaskFilename };
}
