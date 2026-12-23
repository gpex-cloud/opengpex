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
 * ComfyBridgeDrawer Commands — Result Landing
 *
 * Third phase of a custom-workflow run: downloads the collected output
 * images and lands them per the resolved RunTarget:
 * - 'layer': every output is stacked as a full-canvas image layer on
 *   the current frame; no frame structure changes at all.
 * - 'branch': every output becomes a branch of the CURRENT frame's
 *   lineage; no trunk is created and the active frame stays put.
 * - 'frame': first output opens a new trunk frame (switched to), the
 *   remaining outputs attach as its branches (legacy landing).
 *
 * Layer/branch landing needs a live document to attach to. Without one the
 * run still succeeds, degrading to the frame landing instead of failing the
 * whole execution; the HUD reports the fallback.
 *
 * After landing, this phase also performs the success-path unwinding in the
 * exact monolith order: success HUD → success history record → busy reset →
 * progress-listener detach → execution-state reset.
 */

import { EditorContextValue, asLocalShape } from '@opengpex/editor/core/types';
import { ComfyClient } from '../api/client';
import type { ExecutionRecord, RunTarget, UserWorkflow } from '../protocols';
import type { OutputImageInfo } from './runner';

/** Stateful collaborators owned by the orchestrator's module (commands/index). */
export interface LandingDeps {
  /** Appends an execution record to the plugin config history. */
  recordExecution: (record: ExecutionRecord) => void;
  /** Resets the execution-state store to its initial values. */
  resetExecState: () => void;
  /** Detaches the WebSocket progress listener installed by the orchestrator. */
  unsubProgress: () => void;
}

/** Everything the landing phase needs to reproduce the monolith's behavior. */
export interface LandRunOutputsParams {
  client: ComfyClient;
  /** ComfyUI prompt id of the finished run (echoed back on success). */
  promptId: string;
  /** Output images collected by the execution phase, in history order. */
  outputs: OutputImageInfo[];
  /** Target resolved by the orchestrator: payload ?? config.runTarget ?? 'layer'. */
  runTarget: RunTarget;
  /** Wall-clock duration of the whole run (measured by the orchestrator). */
  durationMs: number;
  customWorkflow: UserWorkflow;
  envName: string;
  /** Original param values as configured (landed in metadata as ai_params). */
  paramValues: Record<string, unknown>;
  /** Param values actually injected (recorded in the success history entry). */
  effectiveParamValues: Record<string, unknown>;
  positivePrompt?: string;
  negativePrompt?: string;
  seed?: number;
}

// ─── Phase: download outputs and land them per target ─────────────────────────

export async function landRunOutputs(
  ctx: EditorContextValue,
  deps: LandingDeps,
  p: LandRunOutputsParams,
): Promise<{ success: true; promptId: string; durationMs: number }> {
  const { actions } = ctx;
  const { customWorkflow, client, outputs: allOutputs } = p;

  const runTarget: RunTarget = p.runTarget;

  // Layer/branch landing needs a live document to attach to. Without
  // one the run still succeeds, degrading to the frame landing instead
  // of failing the whole execution; the HUD reports the fallback.
  const fallbackToFrame = runTarget !== 'frame' && !ctx.activeFrame;
  const effectiveTarget: RunTarget = fallbackToFrame ? 'frame' : runTarget;

  const extraMeta: Record<string, unknown> = {
    ai_generation: true,
    ai_provider: 'ComfyUI',
    ai_workflow: customWorkflow.name,
    ai_mode: customWorkflow.mode,
    ai_positive_prompt: p.positivePrompt || undefined,
    ai_negative_prompt: p.negativePrompt || undefined,
    ai_seed: p.seed,
    ai_duration_ms: p.durationMs,
    ai_comfy_env: p.envName,
    ai_params: { ...p.paramValues },
  };

  const landingFrame = ctx.activeFrame;

  if (effectiveTarget === 'layer' && landingFrame) {
    // Per-output landing: download → decode dims → register asset →
    // create full-canvas image layer → append to the top (no index).
    // The layers array is maintained locally (the command's frame
    // reference predates the loop) so getNewLayerName auto-numbers
    // stacked outputs ("ComfyUI Result", "ComfyUI Result 2", ...).
    const layersArray = landingFrame.layers.order.map(id => landingFrame.layers.byId[id]);

    for (let i = 0; i < allOutputs.length; i++) {
      const img = allOutputs[i];
      const blob = await client.downloadOutput(img.filename, img.subfolder, img.type);

      // Decode first: the layer geometry depends on the output's real
      // dimensions, and failing here must not leave a half-registered asset.
      const bitmap = await createImageBitmap(blob);
      const width = bitmap.width;
      const height = bitmap.height;
      bitmap.close();

      const { assetId } = await ctx.assets.register({ displayBlob: blob, width, height });
      // World coords are canvas-center-origin, so a full-canvas layer centers at 0/0.
      const newLayer = ctx.layers.factory.createLayer('image', {
        name: ctx.layers.factory.getNewLayerName(layersArray, 'ComfyUI Result'),
        assetId,
        cx: 0,
        cy: 0,
        bounding: { w: width, h: height },
        visibleShape: asLocalShape({ x: 0, y: 0, w: width, h: height }),
      });
      ctx.layers.factory.addLayer(landingFrame.id, newLayer);
      layersArray.push(newLayer);
    }
  } else if (effectiveTarget === 'branch' && landingFrame) {
    // Every output attaches to the current frame's lineage as a branch;
    // the branch action itself never switches the active frame.
    for (let i = 0; i < allOutputs.length; i++) {
      const img = allOutputs[i];
      const blob = await client.downloadOutput(img.filename, img.subfolder, img.type);
      const file = new File([blob], `comfy_${Date.now()}_${i}.png`, { type: 'image/png' });

      await actions.adv.frame.create.branch.fromFile.execute({
        source: file,
        extra: { ...extraMeta, ai_output_index: i, ai_output_total: allOutputs.length },
      });
    }
  } else {
    // Frame landing (legacy): first output → new trunk frame, switched
    // to; subsequent outputs → branch frames of that trunk.
    const firstImg = allOutputs[0];
    const firstBlob = await client.downloadOutput(firstImg.filename, firstImg.subfolder, firstImg.type);
    const firstFile = new File([firstBlob], `comfy_${Date.now()}_0.png`, { type: 'image/png' });

    const trunkFrameId = await actions.adv.frame.create.trunk.execute({
      source: firstFile,
      switchFrame: true,
      extra: { ...extraMeta, ai_output_index: 0, ai_output_total: allOutputs.length },
    });

    // For additional outputs, create as branch frames (child of trunk)
    if (allOutputs.length > 1 && trunkFrameId) {
      for (let i = 1; i < allOutputs.length; i++) {
        const img = allOutputs[i];
        const blob = await client.downloadOutput(img.filename, img.subfolder, img.type);
        const file = new File([blob], `comfy_${Date.now()}_${i}.png`, { type: 'image/png' });

        // Create branch frame (parentId = trunk via activeFrame since we did switchFrame: true)
        await actions.adv.frame.create.branch.fromFile.execute({
          source: file,
          extra: { ...extraMeta, ai_output_index: i, ai_output_total: allOutputs.length },
        });
      }
    }
  }

  // Report the landing honestly, including a fallback note when the
  // chosen layer/branch target was impossible (no open frame).
  const seconds = (p.durationMs / 1000).toFixed(1);
  let hudMessage: string;
  if (effectiveTarget === 'layer') {
    hudMessage = allOutputs.length > 1
      ? `✨ ComfyUI results added as ${allOutputs.length} layers (${seconds}s)`
      : `✨ ComfyUI result added as a layer (${seconds}s)`;
  } else if (effectiveTarget === 'branch') {
    hudMessage = allOutputs.length > 1
      ? `✨ ComfyUI results added as ${allOutputs.length} branch frames (${seconds}s)`
      : `✨ ComfyUI result added as a branch frame (${seconds}s)`;
  } else {
    const countMsg = allOutputs.length > 1 ? `${allOutputs.length} outputs` : 'new frame';
    hudMessage = `✨ ComfyUI result added as ${countMsg} (${seconds}s)`;
  }
  if (fallbackToFrame) {
    hudMessage = `No active frame — landed as new frame(s) instead. ${hudMessage}`;
  }
  actions.setInteraction({
    hud: { message: hudMessage, type: 'success' },
  });

  // Record successful execution in history
  deps.recordExecution({
    id: `exec_${Date.now()}`,
    timestamp: Date.now(),
    workflowName: customWorkflow.name,
    workflowId: customWorkflow.id,
    mode: customWorkflow.mode,
    params: { ...p.effectiveParamValues },
    seed: p.seed ?? null,
    positivePrompt: p.positivePrompt || null,
    durationMs: p.durationMs,
    status: 'success',
    outputCount: allOutputs.length,
    envName: p.envName,
  });

  ctx.scoped!.setBusy(false);
  deps.unsubProgress();
  deps.resetExecState();
  return { success: true, promptId: p.promptId, durationMs: p.durationMs };
}
