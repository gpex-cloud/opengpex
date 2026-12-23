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
 * Built-in inpaint template — ComfyUI API format.
 *
 * Selection-driven inpainting: both a LoadImage (main pixels) and a
 * LoadImageMask (regenerate region) node are present, so the parser fills
 * BOTH the input slot and the mask slot, and the 'selection-mask' input
 * source can drive the mask upload at run time.
 *
 * PINNED convention: `LoadImageMask.inputs.channel` is 'red'. OpenGPEX's
 * core mask encoder emits the selection as opaque WHITE pixels (white =
 * regenerate, black = keep) in an RGBA PNG, so every color channel carries
 * the same map; 'red' is the canonical channel that samples it. Changing
 * the channel would break the white/regenerate contract.
 *
 * The LoadImageMask `mask` field stays empty — OpenGPEX rasterizes the
 * active frame's selection at submit time, uploads it, and injects the
 * server filename here. Conventions shared with the other built-ins:
 * `ckpt_name` is an empty placeholder filled via the /object_info combo
 * dropdown after import, and the CLIPTextEncode `_meta.title` values
 * ('Positive Prompt' / 'Negative Prompt') drive prompt-parameter detection.
 */
export const INPAINT_CKPT_TEMPLATE = {
  '1': {
    class_type: 'CheckpointLoaderSimple',
    inputs: { ckpt_name: '' },
    _meta: { title: 'Load Checkpoint' },
  },
  '2': {
    class_type: 'CLIPTextEncode',
    inputs: { text: '', clip: ['1', 0] },
    _meta: { title: 'Positive Prompt' },
  },
  '3': {
    class_type: 'CLIPTextEncode',
    inputs: { text: '', clip: ['1', 0] },
    _meta: { title: 'Negative Prompt' },
  },
  '4': {
    class_type: 'LoadImage',
    inputs: { image: '' },
    _meta: { title: 'Load Image' },
  },
  '5': {
    class_type: 'LoadImageMask',
    inputs: { mask: '', channel: 'red' },
    _meta: { title: 'Load Image Mask' },
  },
  '6': {
    class_type: 'VAEEncodeForInpaint',
    inputs: {
      pixels: ['4', 0],
      vae: ['1', 2],
      mask: ['5', 0],
      grow_mask_by: 6,
    },
    _meta: { title: 'VAE Encode (for Inpainting)' },
  },
  '7': {
    class_type: 'KSampler',
    inputs: {
      seed: 0,
      steps: 20,
      cfg: 8,
      sampler_name: 'euler',
      scheduler: 'normal',
      denoise: 1.0,
      model: ['1', 0],
      positive: ['2', 0],
      negative: ['3', 0],
      latent_image: ['6', 0],
    },
    _meta: { title: 'KSampler' },
  },
  '8': {
    class_type: 'VAEDecode',
    inputs: { samples: ['7', 0], vae: ['1', 2] },
    _meta: { title: 'VAE Decode' },
  },
  '9': {
    class_type: 'SaveImage',
    inputs: { filename_prefix: 'OpenGPEX' },
    _meta: { title: 'Save Image' },
  },
};
