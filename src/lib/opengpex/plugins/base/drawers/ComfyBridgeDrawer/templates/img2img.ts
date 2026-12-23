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
 * Built-in img2img template — ComfyUI API format.
 *
 * Image-to-image variation: the input image is encoded into latent space
 * and re-sampled at a partial denoise (0.6), preserving overall composition
 * while letting the prompt steer the result. Has a LoadImage node but no
 * LoadImageMask node, so the parser classifies it as 'img2img' mode with no
 * mask slot.
 *
 * Conventions shared with the other built-ins: `ckpt_name` is an empty
 * placeholder filled via the /object_info combo dropdown after import, and
 * the CLIPTextEncode `_meta.title` values ('Positive Prompt' / 'Negative
 * Prompt') drive the parser's prompt-parameter sentiment detection.
 * The LoadImage `image` field stays empty — OpenGPEX uploads the active
 * layer at submit time and injects the server filename here.
 */
export const IMG2IMG_TEMPLATE = {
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
    class_type: 'VAEEncode',
    inputs: { pixels: ['4', 0], vae: ['1', 2] },
    _meta: { title: 'VAE Encode' },
  },
  '6': {
    class_type: 'KSampler',
    inputs: {
      seed: 0,
      steps: 20,
      cfg: 8,
      sampler_name: 'euler',
      scheduler: 'normal',
      denoise: 0.6,
      model: ['1', 0],
      positive: ['2', 0],
      negative: ['3', 0],
      latent_image: ['5', 0],
    },
    _meta: { title: 'KSampler' },
  },
  '7': {
    class_type: 'VAEDecode',
    inputs: { samples: ['6', 0], vae: ['1', 2] },
    _meta: { title: 'VAE Decode' },
  },
  '8': {
    class_type: 'SaveImage',
    inputs: { filename_prefix: 'OpenGPEX' },
    _meta: { title: 'Save Image' },
  },
};
