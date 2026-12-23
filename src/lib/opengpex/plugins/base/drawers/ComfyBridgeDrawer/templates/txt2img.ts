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
 * Built-in txt2img template — ComfyUI API format.
 *
 * Text-to-image from scratch: checkpoint → prompt encoding → empty latent →
 * sampling → decode → save. No LoadImage / LoadImageMask nodes, so the
 * parser classifies it as 'txt2img' mode.
 *
 * Conventions every built-in template follows:
 * - `ckpt_name` is an EMPTY string placeholder on purpose. The real value
 *   only exists on the user's ComfyUI server; after import, the existing
 *   /object_info sync upgrades the field into a combo dropdown where the
 *   user picks one of their installed checkpoints.
 * - The two CLIPTextEncode nodes carry `_meta.title` 'Positive Prompt' /
 *   'Negative Prompt'. The parser infers prompt-type parameters from the
 *   node title, so these titles drive the sentiment-aware prompt UI.
 */
export const TXT2IMG_TEMPLATE = {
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
    class_type: 'EmptyLatentImage',
    inputs: { width: 512, height: 512, batch_size: 1 },
    _meta: { title: 'Empty Latent Image' },
  },
  '5': {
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
      latent_image: ['4', 0],
    },
    _meta: { title: 'KSampler' },
  },
  '6': {
    class_type: 'VAEDecode',
    inputs: { samples: ['5', 0], vae: ['1', 2] },
    _meta: { title: 'VAE Decode' },
  },
  '7': {
    class_type: 'SaveImage',
    inputs: { filename_prefix: 'OpenGPEX' },
    _meta: { title: 'Save Image' },
  },
};
