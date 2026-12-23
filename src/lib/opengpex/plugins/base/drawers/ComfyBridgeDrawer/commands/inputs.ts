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
 *   input source): rasterized from the active selection confinement,
 *   uploaded to ComfyUI.
 *
 * Failure channel: the two guard branches must reproduce the monolith's
 * exact early-return sequence — HUD error, busy reset, and (mask paths
 * only) progress-listener detach, execution-state reset — then report
 * `{ failed: true }` so the orchestrator returns `{ success: false }`
 * without any extra side effects. Everything else (upload network errors)
 * throws and propagates to the orchestrator's catch.
 */

import { EditorContextValue, asLocalShape } from '@opengpex/editor/core/types';
import { confinementToCoverage, coverageToMask } from '@opengpex/editor/core/engine/utils/pixel-utils';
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
 * Result of the input production phase. `{ failed: true }` marks a guard
 * rejection whose user-facing reporting and cleanup already happened inside
 * this module; the orchestrator only translates it into `{ success: false }`.
 */
export type ProduceRunInputsResult =
  | { failed: true; comfyFilename?: undefined; comfyMaskFilename?: undefined }
  | ({ failed: false } & RunInputs);

/** Stateful collaborators owned by the orchestrator's module (commands/index). */
export interface RunInputDeps {
  /** Resets the execution-state store to its initial values. */
  resetExecState: () => void;
  /** Detaches the WebSocket progress listener installed by the orchestrator. */
  unsubProgress: () => void;
}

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
 * Uploads the main input image and (when requested) the selection mask.
 * The caller must already have marked the run busy and installed the
 * progress listener; guard rejections here unwind exactly that setup.
 */
export async function produceRunInputs(
  ctx: EditorContextValue,
  config: ComfyBridgeConfig,
  customWorkflow: UserWorkflow,
  client: ComfyClient,
  deps: RunInputDeps,
): Promise<ProduceRunInputsResult> {
  const { actions } = ctx;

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
      actions.setInteraction({ hud: { message: errMsg, type: 'error' } });
      ctx.scoped!.setBusy(false);
      deps.resetExecState();
      return { failed: true };
    }
  }

  // Upload the selection mask when the workflow carries a LoadImageMask
  // node AND the user chose the 'selection-mask' input source. With any
  // other source the upload is deliberately skipped: the user picked a
  // different input path (or wired the mask node by hand), so silently
  // overwriting its mask here would ignore that choice.
  let comfyMaskFilename: string | undefined;
  if (customWorkflow.maskNodeId && (config.inputSource || 'active-layer') === 'selection-mask') {
    // No active frame or no selection confinement: fail honestly here
    // instead of letting ComfyUI reject the job later with a cryptic
    // server-side error about a missing or empty mask.
    if (!ctx.activeFrame?.confinement) {
      actions.setInteraction({ hud: { message: 'Selection mask requires an active selection. Make a selection first.', type: 'error' } });
      ctx.scoped!.setBusy(false);
      deps.unsubProgress();
      deps.resetExecState();
      return { failed: true };
    }

    // Mask dimensions come from the frame canvas rather than from
    // sniffing the uploaded image: both main-image composite paths
    // (active-layer and merged-frame) render at full-canvas ROI (see
    // getInputImageBlob), so the uploaded PNG is always exactly
    // canvas.w x canvas.h and mask/image dimensions always match.
    const maskWidth = ctx.activeFrame.canvas.w;
    const maskHeight = ctx.activeFrame.canvas.h;
    const coverage = confinementToCoverage(ctx.activeFrame.confinement.rings, maskWidth, maskHeight);
    if (!coverage) {
      actions.setInteraction({ hud: { message: 'Selection mask requires an active selection. Make a selection first.', type: 'error' } });
      ctx.scoped!.setBusy(false);
      deps.unsubProgress();
      deps.resetExecState();
      return { failed: true };
    }

    const maskBlob = await coverageToMask(coverage, maskWidth, maskHeight, 'red');
    comfyMaskFilename = await client.uploadImage(maskBlob, `opengpex_mask_${Date.now()}.png`);
  }

  return { failed: false, comfyFilename, comfyMaskFilename };
}
