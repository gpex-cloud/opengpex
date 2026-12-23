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
 * ComfyBridgeDrawer Commands — Run Execution
 *
 * Second phase of a custom-workflow run: turns the uploaded inputs into a
 * finished, collected set of output images.
 * - Injects exposed param values (+ randomized seeds) into the workflow
 *   template.
 * - Submits the prompt to ComfyUI's queue and waits for completion over the
 *   WebSocket (progress phases are pushed by the orchestrator's onProgress
 *   listener).
 * - Honors cancellation between completion and download.
 * - Polls ComfyUI's history endpoint (bounded, with increasing delay) and
 *   collects every `type === 'output'` image produced by SaveImage nodes.
 *
 * Failure channel: submission/wait/history failures throw and propagate to
 * the orchestrator's catch. Cancellation returns `{ cancelled: true, ... }`
 * so the orchestrator records history, reports HUD, and runs the single
 * lifecycle cleanup in `finally`.
 */

import { injectWorkflowParams } from '../api/workflow-parser';
import { ComfyClient } from '../api/client';
import type {
  ComfyBridgeConfig,
  ExecutionState,
  UserWorkflow,
} from '../protocols';
import type { RunInputs } from './inputs';

/** One downloadable output image as reported by ComfyUI's history entry. */
export type OutputImageInfo = { filename: string; subfolder?: string; type: string };

/** Minimal callbacks needed from the orchestrator during execution. */
export interface ExecuteRunDeps {
  /** Pushes a partial execution-state patch (phase transitions, prompt id). */
  onState: (patch: Partial<ExecutionState>) => void;
  /** Reads the shared cancel flag flipped by cancelExecution(). */
  isCancelled: () => boolean;
}

/** Execution outcome returned to the orchestrator. */
export type ExecuteRunResult =
  | {
      cancelled: true;
      effectiveParamValues: Record<string, unknown>;
      positivePrompt: string | undefined;
      seed: number | undefined;
    }
  | {
      cancelled: false;
      promptId: string;
      /** Original param values as configured (pre random-seed resolution). */
      paramValues: Record<string, unknown>;
      /** Param values actually injected, including resolved random seeds. */
      effectiveParamValues: Record<string, unknown>;
      positivePrompt: string | undefined;
      negativePrompt: string | undefined;
      seed: number | undefined;
      outputs: OutputImageInfo[];
    };

// ─── Phase: inject params, submit, wait, collect outputs ──────────────────────

export async function executeWorkflowRun(
  config: ComfyBridgeConfig,
  customWorkflow: UserWorkflow,
  client: ComfyClient,
  inputs: RunInputs,
  deps: ExecuteRunDeps,
): Promise<ExecuteRunResult> {
  // Inject exposed param values + input image into workflow template
  deps.onState({ phase: 'queued' });
  const paramValues = config.workflowParamValues || {};

  // Generate random seeds for paths marked as random
  const randomSeedPaths = config.randomSeedPaths || [];
  const effectiveParamValues = { ...paramValues };
  for (const seedPath of randomSeedPaths) {
    // ComfyUI seeds are typically 64-bit integers; use safe range
    effectiveParamValues[seedPath] = Math.floor(Math.random() * 2_147_483_647);
  }

  const workflow = injectWorkflowParams(customWorkflow.template, effectiveParamValues, {
    image: inputs.comfyFilename,
    imageNodeId: customWorkflow.inputNodeId,
    mask: inputs.comfyMaskFilename,
    maskNodeId: customWorkflow.maskNodeId,
  });

  // Extract prompt / negative_prompt / seed from exposed params early
  // (needed for history recording at any exit point)
  let positivePrompt: string | undefined;
  let negativePrompt: string | undefined;
  let seed: number | undefined;

  for (const ep of customWorkflow.exposedParams) {
    const epPath = `${ep.nodeId}.${ep.paramName}`;
    const val = effectiveParamValues[epPath];
    if (ep.type === 'prompt') {
      const sentiment = (ep.config as { sentiment?: string }).sentiment;
      if (sentiment === 'negative') {
        negativePrompt = (val as string) ?? (ep.config as { default?: string }).default;
      } else {
        positivePrompt = (val as string) ?? (ep.config as { default?: string }).default;
      }
    } else if (ep.type === 'number') {
      const inputName = ep.paramName.toLowerCase();
      if (inputName === 'seed' || inputName.includes('seed')) {
        seed = (val as number) ?? (ep.config as { default?: number }).default;
      }
    }
  }

  // Submit prompt to ComfyUI queue
  const promptId = await client.submitPrompt(workflow);
  deps.onState({ phase: 'loading-model', promptId });

  // Wait for execution to complete (WebSocket-based)
  // Progress events will transition phase to 'inferring' automatically via onProgress above
  await client.waitForCompletion(promptId);

  // If cancelled during execution, abort without downloading
  if (deps.isCancelled()) {
    return {
      cancelled: true,
      effectiveParamValues,
      positivePrompt,
      seed,
    };
  }

  // Transition to downloading phase
  deps.onState({ phase: 'downloading' });

  // Fetch result from history (poll with retries — ComfyUI may need time to write)
  let history = null;
  for (let attempt = 1; attempt <= 5; attempt++) {
    // Wait before each attempt (increasing delay: 500, 1000, 1500, 2000, 2500ms)
    await new Promise(r => setTimeout(r, attempt * 500));
    history = await client.getHistory(promptId);
    if (history && history.outputs && Object.keys(history.outputs).length > 0) {
      break; // Got valid history with outputs
    }
  }
  if (!history) {
    throw new Error('Execution completed but history not available');
  }

  // Collect output images from history (only type='output' from SaveImage nodes)
  const allOutputs: OutputImageInfo[] = [];

  for (const nodeOutput of Object.values(history.outputs)) {
    if (nodeOutput.images && nodeOutput.images.length > 0) {
      for (const img of nodeOutput.images) {
        if (img.type === 'output') {
          allOutputs.push({ filename: img.filename, subfolder: img.subfolder || undefined, type: 'output' });
        }
      }
    }
  }

  if (allOutputs.length === 0) {
    throw new Error('No output image found in execution result (only type="output" images are used)');
  }

  return {
    cancelled: false,
    promptId,
    paramValues,
    effectiveParamValues,
    positivePrompt,
    negativePrompt,
    seed,
    outputs: allOutputs,
  };
}
