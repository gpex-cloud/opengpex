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
 * ComfyBridgeDrawer Commands — Orchestrator & Module State
 *
 * Sole owner of the command module's mutable state:
 * - the shared ComfyClient singleton (reused across executions),
 * - the execution-state store the UI subscribes to (hooks.ts),
 * - the cancel flag shared between cancelExecution() and the run loop.
 *
 * Also hosts the three command orchestrators consumed by `../commands.ts`
 * (the generator-visible command registry shell):
 * - runComfyBridgeWorkflow: execute an imported custom workflow — upload
 *   inputs → inject params → submit → wait → collect outputs → land per
 *   target (layer / branch / frame).
 * - testComfyBridgeConnection: probe ComfyUI via /system_stats.
 * - openComfyBridgeSettings: open the settings panel on the Comfy tab.
 *
 * The three run phases live in sibling modules (inputs / runner /
 * landing) and receive every stateful collaborator as a parameter; this
 * module never imports them back through the registry shell, so there are
 * no circular imports.
 */

import { EditorContextValue } from '@opengpex/editor/core/types';
import { SettingsPanelAPI } from '../../../panels/SettingsPanel/protocols';
import { ComfyClient } from '../api/client';
import type { ComfyBridgeConfig, ConnectionMode, ExecutionPhase, ExecutionRecord, ExecutionState, RunTarget } from '../protocols';
import { INITIAL_EXECUTION_STATE } from '../protocols';
import { produceRunInputs } from './inputs';
import { executeWorkflowRun } from './runner';
import { landRunOutputs } from './landing';

// ─── Module-level client instance (reused across executions) ───────────────────

let clientInstance: ComfyClient | null = null;
let clientMode: ConnectionMode | null = null;
let _cancelled = false;

function getClient(url: string, connectionMode: ConnectionMode = 'auto'): ComfyClient {
  if (!clientInstance || clientInstance.url !== url || clientMode !== connectionMode) {
    clientInstance?.disconnectWs();
    clientInstance = new ComfyClient(url, connectionMode);
    clientMode = connectionMode;
  }
  return clientInstance;
}

// ─── Module-level Execution State Bridge ───────────────────────────────────────
// Allows commands to push execution state updates to the UI (hooks.ts subscribes).

type ExecutionStateListener = (state: ExecutionState) => void;

let _execState: ExecutionState = { ...INITIAL_EXECUTION_STATE };
const _execListeners = new Set<ExecutionStateListener>();

function setExecState(patch: Partial<ExecutionState>) {
  _execState = { ..._execState, ...patch };
  _execListeners.forEach(fn => fn(_execState));
}

function setExecPhase(phase: ExecutionPhase) {
  setExecState({ phase });
}

function resetExecState() {
  _execState = { ...INITIAL_EXECUTION_STATE };
  _execListeners.forEach(fn => fn(_execState));
}

/** Subscribe to execution state changes. Returns unsubscribe function. */
export function subscribeExecState(fn: ExecutionStateListener): () => void {
  _execListeners.add(fn);
  return () => { _execListeners.delete(fn); };
}

/** Get current execution state snapshot (for initial sync) */
export function getExecStateSnapshot(): ExecutionState {
  return _execState;
}

/** Cancel the currently running/queued execution */
export async function cancelExecution(): Promise<void> {
  const { promptId, phase } = _execState;
  if (!clientInstance || !promptId) return;

  _cancelled = true;

  try {
    if (phase === 'queued') {
      // Still in queue — delete from queue
      await clientInstance.cancelQueued(promptId);
    } else {
      // Already executing — interrupt
      await clientInstance.interrupt();
    }
  } catch (e) {
    console.warn('[ComfyBridge] Cancel failed:', e);
  }
  // The error/complete listener in waitForCompletion will handle cleanup
}

// ─── Helper: Append execution record to history ────────────────────────────────

function appendExecutionRecord(ctx: EditorContextValue, record: ExecutionRecord): void {
  const { setSelfConfig, selfConfig } = ctx.scoped || {};
  if (!setSelfConfig) return;

  const config = selfConfig as ComfyBridgeConfig;
  const history = config.executionHistory || [];

  // Prepend new record (newest first)
  const nextHistory = [record, ...history];
  setSelfConfig({ executionHistory: nextHistory });
}

// ─── Run orchestrator (three phases, monolith ordering preserved) ─────────────

/**
 * Executes the active custom workflow and lands its outputs. The phase
 * sequence and every HUD / busy / state transition mirror the original
 * monolithic execute body exactly:
 * guards → busy + uploading state + progress listener → WS connect →
 * inputs (inputs.ts) → params + submit + wait + collect (runner.ts) →
 * landing + success unwinding (landing) → catch for everything thrown.
 */
export async function runComfyBridgeWorkflow(
  ctx: EditorContextValue,
  payload?: RunTarget,
): Promise<{ success: boolean; promptId?: string; durationMs?: number; error?: string }> {
  const { actions } = ctx;
  const { selfConfig } = ctx.scoped || {};
  const config = selfConfig as ComfyBridgeConfig;

  // Must have an active workflow selected
  const activeWfId = config?.activeWorkflowId || null;
  const customWorkflow = activeWfId
    ? (config.workflows || []).find(w => w.id === activeWfId)
    : null;

  if (!customWorkflow) {
    actions.setInteraction({ hud: { message: 'Please select a workflow first', type: 'info' } });
    return { success: false };
  }

  // Find active environment
  const envs = config.environments || [];
  const activeEnv = envs.find(e => e.id === config.activeEnvironmentId) || envs[0];
  if (!activeEnv?.url) {
    actions.setInteraction({ hud: { message: 'No ComfyUI environment configured', type: 'error' } });
    return { success: false };
  }

  const client = getClient(activeEnv.url, activeEnv.connectionMode || 'auto');
  const startTime = Date.now();

  // Reset cancelled flag for this new execution
  _cancelled = false;

  // Mark busy + set initial execution phase
  ctx.scoped!.setBusy(true);
  setExecState({ phase: 'uploading', startedAt: startTime, progress: null, promptId: null });

  // Subscribe to progress events from WebSocket
  const unsubProgress = client.onProgress((p) => {
    setExecState({ phase: 'inferring', progress: p });
  });

  try {
    // Connect WebSocket for progress monitoring
    client.connectWs();

    // Upload input image / selection mask. Guard rejections here already
    // reported their HUD error and unwound busy/state exactly like the
    // original inline block, so the orchestrator only maps to the result.
    const inputs = await produceRunInputs(ctx, config, customWorkflow, client, {
      resetExecState,
      unsubProgress,
    });
    if (inputs.failed) {
      return { success: false };
    }

    // Inject params, submit the prompt, wait for completion, collect outputs
    const exec = await executeWorkflowRun(ctx, config, customWorkflow, client, activeEnv.name, inputs, {
      setExecPhase,
      setExecState,
      resetExecState,
      isCancelled: () => _cancelled,
      unsubProgress,
      recordExecution: (record) => appendExecutionRecord(ctx, record),
    });
    if (exec.cancelled) {
      return { success: false, error: 'cancelled' };
    }

    // Download outputs and land them per the resolved target; landing also
    // performs the success HUD, history record and busy/state unwinding.
    return await landRunOutputs(ctx, {
      recordExecution: (record) => appendExecutionRecord(ctx, record),
      resetExecState,
      unsubProgress,
    }, {
      client,
      promptId: exec.promptId,
      outputs: exec.outputs,
      runTarget: payload ?? config.runTarget ?? 'layer',
      durationMs: Date.now() - startTime,
      customWorkflow,
      envName: activeEnv.name,
      paramValues: exec.paramValues,
      effectiveParamValues: exec.effectiveParamValues,
      positivePrompt: exec.positivePrompt,
      negativePrompt: exec.negativePrompt,
      seed: exec.seed,
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    console.warn('[ComfyBridge] Workflow execution failed:', errMsg);

    const hudMsg = errMsg.length > 100 ? errMsg.slice(0, 100) + '…' : errMsg;
    actions.setInteraction({ hud: { message: `ComfyUI Error: ${hudMsg}`, type: 'error' } });

    // Record failed execution in history (use config params as fallback)
    appendExecutionRecord(ctx, {
      id: `exec_${Date.now()}`,
      timestamp: Date.now(),
      workflowName: customWorkflow.name,
      workflowId: customWorkflow.id,
      mode: customWorkflow.mode,
      params: { ...(config.workflowParamValues || {}) },
      seed: null,
      positivePrompt: null,
      durationMs: Date.now() - startTime,
      status: 'failed',
      error: errMsg,
      envName: activeEnv.name,
    });

    ctx.scoped!.setBusy(false);
    unsubProgress();
    resetExecState();
    return { success: false, error: errMsg };
  }
}

// ─── testConnection / openSettings orchestrators ──────────────────────────────

/** Tests ComfyUI connectivity via /system_stats. */
export async function testComfyBridgeConnection(ctx: EditorContextValue): Promise<{ success: boolean; stats?: unknown; error?: string }> {
  const { selfConfig } = ctx.scoped || {};
  const config = selfConfig as ComfyBridgeConfig;

  const envs = config?.environments || [];
  const activeEnv = envs.find(e => e.id === config?.activeEnvironmentId) || envs[0];
  if (!activeEnv?.url) {
    return { success: false, error: 'No environment configured' };
  }

  const client = getClient(activeEnv.url, activeEnv.connectionMode || 'auto');

  try {
    const stats = await client.getSystemStats();
    return { success: true, stats };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    return { success: false, error: errMsg };
  }
}

/** Opens the settings panel focused on the Comfy Bridge tab. */
export function openComfyBridgeSettings(ctx: EditorContextValue): void {
  ctx.actions.setStateSignal(SettingsPanelAPI.signals.tab, 'Comfy Bridge');
  ctx.actions.setStateSignal(SettingsPanelAPI.signals.open, true);
}
