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
 * Built-in workflow registry for the ComfyUI Bridge drawer.
 *
 * Four factory presets covering the standard generative pipelines, written
 * in ComfyUI API format using ONLY core node classes (no custom-node packs
 * required): CheckpointLoaderSimple, UNETLoader, DualCLIPLoader, VAELoader,
 * CLIPTextEncode, EmptyLatentImage, LoadImage, LoadImageMask, FluxGuidance,
 * VAEEncode, VAEEncodeForInpaint, KSampler, VAEDecode, SaveImage.
 *
 * The registry holds immutable templates; adding one to the user's library
 * goes through the same parse-and-configure import pipeline as a pasted
 * workflow, producing a user-owned editable copy. The built-in itself is
 * never written into the persisted workflow list.
 */

import { TXT2IMG_TEMPLATE } from './txt2img';
import { IMG2IMG_TEMPLATE } from './img2img';
import { INPAINT_CKPT_TEMPLATE } from './inpaint-ckpt';
import { INPAINT_DIFF_TEMPLATE } from './inpaint-diff';

export interface BuiltinWorkflow {
  /** Stable registry id, e.g. 'builtin-txt2img' */
  id: string;
  name: string;
  description: string;
  template: Record<string, unknown>;
}

export const BUILTIN_WORKFLOWS: readonly BuiltinWorkflow[] = [
  {
    id: 'builtin-txt2img',
    name: 'Text to Image',
    description:
      'Generate an image from a prompt. Pick your checkpoint after adding — the placeholder upgrades to a dropdown once the server is connected.',
    template: TXT2IMG_TEMPLATE as Record<string, unknown>,
  },
  {
    id: 'builtin-img2img',
    name: 'Image to Image',
    description:
      'Reimagine the active layer from a prompt at partial denoise, keeping the overall composition. Pick your checkpoint after adding.',
    template: IMG2IMG_TEMPLATE as Record<string, unknown>,
  },
  {
    id: 'builtin-inpaint-ckpt',
    name: 'Inpaint with Selection (Checkpoint)',
    description:
      'Regenerate only the selected area of the active layer using a selection mask. Pair with the Selection Mask input source. Pick your checkpoint after adding.',
    template: INPAINT_CKPT_TEMPLATE as Record<string, unknown>,
  },
  {
    id: 'builtin-inpaint-diff',
    name: 'Inpaint with Selection (UNET/CLIP/VAE)',
    description:
      'Regenerate only the selected area of the active layer using models stored as separate UNET/Diffusion-Model, CLIP and VAE files instead of a packaged checkpoint. Comes prefilled for a flux setup (kontext fp8 UNET, clip_l + t5xxl, ae VAE); adjust the model files from the synced model lists if your install differs. For checkpoint-folder models, use the Checkpoint preset.',
    template: INPAINT_DIFF_TEMPLATE as Record<string, unknown>,
  },
];
