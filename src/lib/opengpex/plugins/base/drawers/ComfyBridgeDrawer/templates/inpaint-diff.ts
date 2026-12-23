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
 * MERCHANTABILITY or FITNESS FOR A PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 *
 * SPDX-License-Identifier: GPL-3.0-only
 */

/**
 * Built-in inpaint (diffusion-model) template — ComfyUI API format.
 *
 * The same selection-driven inpainting pipeline as the checkpoint-based
 * inpaint preset, but the single CheckpointLoaderSimple is replaced by a
 * three-part loader stack for models that ship unpackaged:
 *
 * - Why three loaders instead of one "Load Checkpoint": many models
 *   (the flux family in particular) are distributed as separate files —
 *   the diffusion transformer under `models/unet` / `models/diffusion_models`,
 *   the text encoders under `models/clip` / `models/text_encoders`, and the
 *   VAE under `models/vae` — rather than as one packaged checkpoint file.
 *   Each loader node reads exactly its own folder, so UNETLoader picks the
 *   transformer, DualCLIPLoader picks the encoder pair, and VAELoader picks
 *   the VAE. Unlike the empty `ckpt_name` placeholders on the other
 *   built-ins, the three name fields here are PREFILLED with the reference
 *   flux setup — flux1-dev-kontext fp8 scaled UNET, clip_l + t5xxl fp8
 *   scaled encoders, and the ae VAE — so the preset runs as-is on an
 *   install carrying those files. The /object_info combo upgrade after
 *   import still governs them: on an install where these files do not
 *   exist, the user simply picks their own entries from the synced model
 *   lists. An invalid stored value only requires a re-pick; nothing breaks.
 *
 * - PINNED: `DualCLIPLoader.inputs.type` is 'flux'. That covers the
 *   two-encoder families (flux clip_l + t5xxl). Other families that need
 *   more encoders (e.g. SD3.5's triple stack) must swap the loader node in
 *   their editable copy — imported built-ins are user-editable by design.
 *
 * - PINNED: the stock flux-family sampling posture. Guidance is supplied by
 *   the FluxGuidance node (`guidance: 3.5`), so KSampler keeps
 *   `cfg: 1.0` (with CFG 1.0 the negative branch contributes nothing) and
 *   `scheduler: 'simple'`. FluxGuidance is a core node.
 *
 * - PINNED convention: `LoadImageMask.inputs.channel` is 'red'. OpenGPEX's
 *   core mask encoder emits the selection as opaque WHITE pixels (white =
 *   regenerate, black = keep) in an RGBA PNG, so every color channel carries
 *   the same map; 'red' is the canonical channel that samples it. Changing
 *   the channel would break the white/regenerate contract.
 *
 * Both a LoadImage (main pixels) and a LoadImageMask (regenerate region)
 * node are present, so the parser fills BOTH the input slot and the mask
 * slot, and the 'selection-mask' input source can drive the mask upload at
 * run time. The LoadImageMask `mask` field stays empty — OpenGPEX
 * rasterizes the active frame's selection at submit time, uploads it, and
 * injects the server filename here. The CLIPTextEncode `_meta.title` values
 * ('Positive Prompt' / 'Negative Prompt') drive prompt-parameter detection.
 */
export const INPAINT_DIFF_TEMPLATE = {
  '1': {
    class_type: 'UNETLoader',
    // Prefilled with the reference flux diffusion transformer; the
    // /object_info combo upgrade re-populates this combo from the synced
    // model list after import, so a missing file just means a re-pick.
    inputs: { unet_name: 'flux1-dev-kontext_fp8_scaled.safetensors', weight_dtype: 'default' },
    _meta: { title: 'Load Diffusion Model' },
  },
  '2': {
    class_type: 'DualCLIPLoader',
    // Prefilled with the reference flux encoder pair (clip_l + t5xxl fp8).
    // `device` exists on newer ComfyUI builds; older ones ignore unknown
    // inputs, so 'default' is harmless either way.
    inputs: {
      clip_name1: 'clip_l.safetensors',
      clip_name2: 't5xxl_fp8_e4m3fn_scaled.safetensors',
      type: 'flux',
      device: 'default',
    },
    _meta: { title: 'Dual CLIP Loader' },
  },
  '3': {
    class_type: 'VAELoader',
    // Prefilled with the reference flux autoencoder; governed by the same
    // combo upgrade as the other loaders above.
    inputs: { vae_name: 'ae.safetensors' },
    _meta: { title: 'Load VAE' },
  },
  '4': {
    class_type: 'CLIPTextEncode',
    inputs: { text: '', clip: ['2', 0] },
    _meta: { title: 'Positive Prompt' },
  },
  '5': {
    class_type: 'CLIPTextEncode',
    inputs: { text: '', clip: ['2', 0] },
    _meta: { title: 'Negative Prompt' },
  },
  '6': {
    class_type: 'LoadImage',
    inputs: { image: '' },
    _meta: { title: 'Load Image' },
  },
  '7': {
    class_type: 'LoadImageMask',
    inputs: { mask: '', channel: 'red' },
    _meta: { title: 'Load Image Mask' },
  },
  '8': {
    class_type: 'FluxGuidance',
    inputs: { conditioning: ['4', 0], guidance: 3.5 },
    _meta: { title: 'Flux Guidance' },
  },
  '9': {
    class_type: 'VAEEncodeForInpaint',
    inputs: {
      pixels: ['6', 0],
      vae: ['3', 0],
      mask: ['7', 0],
      grow_mask_by: 6,
    },
    _meta: { title: 'VAE Encode (for Inpainting)' },
  },
  '10': {
    class_type: 'KSampler',
    inputs: {
      seed: 0,
      steps: 20,
      cfg: 1.0,
      sampler_name: 'euler',
      scheduler: 'simple',
      denoise: 1.0,
      model: ['1', 0],
      positive: ['8', 0],
      negative: ['5', 0],
      latent_image: ['9', 0],
    },
    _meta: { title: 'KSampler' },
  },
  '11': {
    class_type: 'VAEDecode',
    inputs: { samples: ['10', 0], vae: ['3', 0] },
    _meta: { title: 'VAE Decode' },
  },
  '12': {
    class_type: 'SaveImage',
    inputs: { filename_prefix: 'OpenGPEX' },
    _meta: { title: 'Save Image' },
  },
};
