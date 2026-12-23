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

'use client';

import React, { useState, useCallback, useRef, useMemo } from 'react';
import {
  Trash2, AlertCircle,
  Upload, Clipboard, Download, Loader2,
  Pencil, Image as ImageIcon, Type, Plus,
} from 'lucide-react';
import { ComfyBridgeConfig, UserWorkflow, ExposedParam } from '../protocols';
import { ComfyClient } from '../api/client';
import { parseWorkflowJson, createUserWorkflow, summarizeHistoryEntry, deduplicateHistoryWorkflows, generateWorkflowName } from '../api/workflow-parser';
import type { ParseResult, HistoryWorkflowSummary } from '../api/workflow-parser';
import { BUILTIN_WORKFLOWS } from '../templates/builtins';
import type { BuiltinWorkflow } from '../templates/builtins';

interface WorkflowsPanelProps {
  config: ComfyBridgeConfig;
  setConfig: (patch: Partial<ComfyBridgeConfig>) => void;
}

export function WorkflowsPanel({ config, setConfig }: WorkflowsPanelProps) {
  const environments = useMemo(() => config.environments || [], [config.environments]);
  const workflows = useMemo(() => config.workflows || [], [config.workflows]);

  const [importMode, setImportMode] = useState<'idle' | 'paste' | 'configure'>('idle');
  const [importJson, setImportJson] = useState('');
  const [importError, setImportError] = useState<string | null>(null);
  const [parseResult, setParseResult] = useState<ParseResult | null>(null);
  const [parsedTemplate, setParsedTemplate] = useState<Record<string, unknown> | null>(null);
  const [workflowName, setWorkflowName] = useState('');
  const [workflowDesc, setWorkflowDesc] = useState('');
  const [selectedParams, setSelectedParams] = useState<Set<string>>(new Set());
  const [editingWorkflowId, setEditingWorkflowId] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [serverImportState, setServerImportState] = useState<'idle' | 'fetching' | 'selecting'>('idle');
  const [serverWorkflowGroups, setServerWorkflowGroups] = useState<{ envId: string; envName: string; workflows: HistoryWorkflowSummary[]; error?: string }[]>([]);
  const [serverImportError, setServerImportError] = useState<string | null>(null);
  const [serverSelectedId, setServerSelectedId] = useState<string | null>(null);

  // ─── Import helpers ────────────────────────────────────────────────────────

  const resetImportState = useCallback(() => {
    setImportMode('idle');
    setImportJson('');
    setParseResult(null);
    setParsedTemplate(null);
    setWorkflowName('');
    setWorkflowDesc('');
    setSelectedParams(new Set());
    setEditingWorkflowId(null);
    setImportError(null);
  }, []);

  const processJsonImport = useCallback((text: string, defaultName?: string) => {
    setImportError(null);
    try {
      const json = JSON.parse(text);
      const result = parseWorkflowJson(json);

      if (!result.valid) {
        setImportError(result.error || 'Invalid workflow JSON');
        return;
      }

      setParseResult(result);
      setParsedTemplate(json as Record<string, unknown>);
      setWorkflowName(defaultName || '');
      setWorkflowDesc('');
      setSelectedParams(new Set());
      setEditingWorkflowId(null);
      setImportMode('configure');
    } catch {
      setImportError('Invalid JSON format. Could not parse.');
    }
  }, []);

  const handleFileUpload = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const defaultName = file.name.replace(/\.json$/i, '').trim();
    const reader = new FileReader();
    reader.onload = () => {
      processJsonImport(reader.result as string, defaultName);
    };
    reader.readAsText(file);
    e.target.value = '';
  }, [processJsonImport]);

  const handlePasteImport = useCallback(() => {
    processJsonImport(importJson);
  }, [importJson, processJsonImport]);

  // ─── Built-in Workflows ────────────────────────────────────────────────────

  /**
   * Adds a factory preset through the SAME import pipeline as a pasted
   * workflow: the template is re-parsed for defense in depth (the golden
   * tests guarantee it parses), then lands in the configure step with the
   * registry name/description prefilled. Only the user's editable copy is
   * persisted; the built-in template itself never enters config.workflows.
   */
  const handleAddBuiltin = useCallback((entry: BuiltinWorkflow) => {
    processJsonImport(JSON.stringify(entry.template), entry.name);
    setWorkflowDesc(entry.description);
  }, [processJsonImport]);

  // ─── Workflow Edit ─────────────────────────────────────────────────────────

  const handleEditWorkflow = useCallback((workflow: UserWorkflow) => {
    const result = parseWorkflowJson(workflow.template);
    if (!result.valid) return;

    setParseResult(result);
    setParsedTemplate(workflow.template);
    setWorkflowName(workflow.name);
    setWorkflowDesc(workflow.description);
    setSelectedParams(new Set(workflow.exposedParams.map(p => `${p.nodeId}.${p.paramName}`)));
    setEditingWorkflowId(workflow.id);
    setImportMode('configure');
  }, []);

  // ─── Workflow Save ─────────────────────────────────────────────────────────

  const handleSaveWorkflow = useCallback(() => {
    if (!parseResult || !parsedTemplate) return;
    if (!workflowName.trim()) return;

    const newWorkflow = createUserWorkflow(
      workflowName.trim(),
      workflowDesc.trim(),
      parsedTemplate,
      parseResult,
      Array.from(selectedParams),
    );

    // Auto-detect seed params and add to randomSeedPaths
    const seedPaths = newWorkflow.exposedParams
      .filter(p => p.paramName.toLowerCase().includes('seed'))
      .map(p => `${p.nodeId}.${p.paramName}`);
    const currentRandomPaths = config.randomSeedPaths || [];
    const newRandomPaths = [...new Set([...currentRandomPaths, ...seedPaths])];

    if (editingWorkflowId) {
      const existing = workflows.find(w => w.id === editingWorkflowId);
      const updatedWorkflow = {
        ...newWorkflow,
        id: editingWorkflowId,
        createdAt: existing?.createdAt || newWorkflow.createdAt,
      };
      setConfig({ workflows: workflows.map(w => w.id === editingWorkflowId ? updatedWorkflow : w), randomSeedPaths: newRandomPaths });
    } else {
      setConfig({ workflows: [...workflows, newWorkflow], randomSeedPaths: newRandomPaths });
    }

    resetImportState();
  }, [parseResult, parsedTemplate, workflowName, workflowDesc, selectedParams, workflows, setConfig, editingWorkflowId, resetImportState, config.randomSeedPaths]);

  const removeWorkflow = useCallback((id: string) => {
    setConfig({ workflows: workflows.filter(w => w.id !== id) });
  }, [workflows, setConfig]);

  const toggleParam = useCallback((path: string) => {
    setSelectedParams(prev => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  // ─── Import from Server ────────────────────────────────────────────────────

  const handleImportFromServer = useCallback(async () => {
    if (environments.length === 0) {
      setServerImportError('No environment configured');
      return;
    }

    setServerImportState('fetching');
    setServerImportError(null);
    setServerWorkflowGroups([]);

    const results = await Promise.allSettled(
      environments.map(async (env) => {
        const client = new ComfyClient(env.url, env.connectionMode);
        const history = await client.getAllHistory();
        return { env, history };
      })
    );

    const groups: typeof serverWorkflowGroups = [];

    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      const env = environments[i];

      if (result.status === 'rejected') {
        groups.push({ envId: env.id, envName: env.name, workflows: [], error: result.reason?.message || 'Connection failed' });
        continue;
      }

      const entries = Object.entries(result.value.history);
      if (entries.length === 0) {
        groups.push({ envId: env.id, envName: env.name, workflows: [], error: 'empty_history' });
        continue;
      }

      const summaries: HistoryWorkflowSummary[] = [];
      for (const [promptId, entry] of entries.reverse()) {
        const summary = summarizeHistoryEntry(promptId, entry);
        if (summary) summaries.push(summary);
      }

      const deduplicated = deduplicateHistoryWorkflows(summaries);
      groups.push({ envId: env.id, envName: env.name, workflows: deduplicated });
    }

    setServerWorkflowGroups(groups);
    setServerImportState('selecting');
  }, [environments]);

  const handleServerImportSelect = useCallback((summary: HistoryWorkflowSummary) => {
    const name = generateWorkflowName(summary);
    processJsonImport(JSON.stringify(summary.workflow), name);
    setServerImportState('idle');
    setServerWorkflowGroups([]);
    setServerSelectedId(null);
  }, [processJsonImport]);

  const cancelServerImport = useCallback(() => {
    setServerImportState('idle');
    setServerWorkflowGroups([]);
    setServerImportError(null);
    setServerSelectedId(null);
  }, []);

  // ─── Render ────────────────────────────────────────────────────────────────

  return (
    <div className="flex flex-col gap-3">
      {/* Existing Workflows List */}
      {workflows.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <span className="text-[10px] font-black text-[var(--text-muted)] uppercase tracking-wider px-1">
            Installed Workflows
          </span>
          {workflows.map(wf => (
            <WorkflowCard
              key={wf.id}
              workflow={wf}
              onEdit={() => handleEditWorkflow(wf)}
              onRemove={() => removeWorkflow(wf.id)}
            />
          ))}
        </div>
      )}

      {workflows.length === 0 && importMode === 'idle' && (
        <p className="text-[10px] text-[var(--text-muted)] italic px-1">
          No custom workflows imported yet. Import a ComfyUI workflow JSON to get started.
        </p>
      )}

      {/* Import Actions */}
      {importMode === 'idle' && serverImportState === 'idle' && (
        <div className="flex flex-wrap gap-2 mt-1">
          <button
            onClick={() => fileInputRef.current?.click()}
            className="flex items-center gap-1 text-[10px] font-bold text-emerald-500 hover:text-emerald-400 transition-colors uppercase tracking-wider"
          >
            <Upload size={10} /> Import JSON
          </button>
          <button
            onClick={() => setImportMode('paste')}
            className="flex items-center gap-1 text-[10px] font-bold text-emerald-500 hover:text-emerald-400 transition-colors uppercase tracking-wider"
          >
            <Clipboard size={10} /> Paste JSON
          </button>
          <button
            onClick={handleImportFromServer}
            className="flex items-center gap-1 text-[10px] font-bold text-emerald-500 hover:text-emerald-400 transition-colors uppercase tracking-wider"
          >
            <Download size={10} /> From Server
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".json"
            onChange={handleFileUpload}
            className="hidden"
          />
        </div>
      )}

      {/* Built-in Workflows: factory presets added through the normal import pipeline */}
      {importMode === 'idle' && serverImportState === 'idle' && (
        <div className="flex flex-col gap-1.5">
          <span className="text-[10px] font-black text-[var(--text-muted)] uppercase tracking-wider px-1">
            Built-in Workflows
          </span>
          {BUILTIN_WORKFLOWS.map(entry => (
            <div
              key={entry.id}
              className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-[var(--bg-stage)] border border-[var(--border-subtle)]"
            >
              <div className="flex flex-col gap-0.5 flex-1 min-w-0">
                <span className="text-[12px] font-bold text-[var(--text-main)] truncate">
                  {entry.name}
                </span>
                <span className="text-[10px] text-[var(--text-muted)] leading-snug">
                  {entry.description}
                </span>
              </div>
              <button
                onClick={() => handleAddBuiltin(entry)}
                className="flex items-center gap-1 text-[10px] font-bold text-emerald-500 hover:text-emerald-400 transition-colors uppercase tracking-wider outline-none shrink-0"
                title={`Add "${entry.name}" to your workflows`}
              >
                <Plus size={10} /> Add
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Server Import: Fetching */}
      {serverImportState === 'fetching' && (
        <div className="flex items-center gap-2 p-3 rounded-xl bg-[var(--bg-stage)] border border-[var(--border-subtle)]">
          <Loader2 size={14} className="text-emerald-500 animate-spin-lite" />
          <span className="text-[10px] font-bold text-[var(--text-muted)]">Fetching workflow history from server...</span>
        </div>
      )}

      {/* Server Import: Error */}
      {serverImportError && serverImportState === 'idle' && (
        <div className="flex items-start gap-1.5 p-2 rounded-lg bg-rose-500/5 border border-rose-500/20">
          <AlertCircle size={10} className="text-rose-500 mt-0.5 shrink-0" />
          <span className="text-[9px] font-bold text-rose-500">{serverImportError}</span>
        </div>
      )}

      {/* Server Import: Selection Panel (always shows per-environment status) */}
      {serverImportState === 'selecting' && serverWorkflowGroups.length > 0 && (
        <div className={`flex flex-col gap-2 p-3 rounded-xl bg-[var(--bg-stage)] border ${
          serverWorkflowGroups.some(g => g.workflows.length > 0) ? 'border-emerald-500/30' : 'border-[var(--border-subtle)]'
        }`}>
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-black text-emerald-500 uppercase tracking-widest">
              {serverWorkflowGroups.some(g => g.workflows.length > 0) ? 'Select Workflow' : 'Server History'}
            </span>
            <button
              onClick={cancelServerImport}
              className="text-[10px] font-bold text-[var(--text-muted)] hover:text-[var(--text-main)] transition-colors uppercase tracking-wider"
            >
              Cancel
            </button>
          </div>
          <div className="max-h-56 overflow-y-auto flex flex-col gap-2">
            {serverWorkflowGroups.map((group) => {
              const isEmptyHistory = group.error === 'empty_history';
              const isConnectionError = group.error && !isEmptyHistory;
              return (
                <div key={group.envId} className="flex flex-col gap-1">
                  {/* Environment header (always show when multiple envs) */}
                  {serverWorkflowGroups.length > 1 && (
                    <div className="flex items-center gap-2 py-1">
                      <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-widest shrink-0">
                        {group.envName}
                      </span>
                      <div className="flex-1 h-px bg-[var(--border-subtle)]" />
                      {isConnectionError && (
                        <span className="text-[9px] text-rose-500 font-bold shrink-0">Unreachable</span>
                      )}
                      {isEmptyHistory && (
                        <span className="text-[9px] text-amber-500 font-bold shrink-0">No history</span>
                      )}
                      {!group.error && group.workflows.length > 0 && (
                        <span className="text-[9px] text-[var(--text-muted)] shrink-0">{group.workflows.length}</span>
                      )}
                    </div>
                  )}
                  {/* Per-environment error/warning messages */}
                  {isConnectionError && (
                    <div className="flex items-start gap-1.5 px-2 py-1.5 rounded-lg bg-rose-500/5 border border-rose-500/20">
                      <AlertCircle size={9} className="text-rose-500 mt-0.5 shrink-0" />
                      <span className="text-[9px] font-bold text-rose-500">{group.error}</span>
                    </div>
                  )}
                  {isEmptyHistory && (
                    <div className="flex items-start gap-1.5 px-2 py-1.5 rounded-lg bg-amber-500/5 border border-amber-500/20">
                      <AlertCircle size={9} className="text-amber-500 mt-0.5 shrink-0" />
                      <span className="text-[9px] font-bold text-amber-500">
                        No execution history on this server. Run a workflow in ComfyUI first, then import here.
                      </span>
                    </div>
                  )}
                  {/* Workflow list */}
                  {group.workflows.map((summary: HistoryWorkflowSummary) => {
                    const name = generateWorkflowName(summary);
                    const isSelected = serverSelectedId === summary.promptId;
                    const hasInput = Object.values(summary.workflow as Record<string, { class_type?: string }>).some(
                      n => n.class_type === 'LoadImage' || n.class_type === 'LoadImageMask'
                    );
                    return (
                      <button
                        key={summary.promptId}
                        onClick={() => {
                          setServerSelectedId(summary.promptId);
                          handleServerImportSelect(summary);
                        }}
                        className={`flex flex-col gap-0.5 px-2.5 py-2 rounded-lg border text-left transition-all ${
                          isSelected
                            ? 'bg-emerald-500/10 border-emerald-500/40'
                            : 'bg-[var(--bg-panel)] border-[var(--border-subtle)] hover:border-emerald-500/30'
                        }`}
                      >
                        <span className="text-[12px] font-bold text-[var(--text-main)] truncate">
                          {name}
                        </span>
                        <div className="flex items-center gap-2 text-[10px] text-[var(--text-secondary)] flex-wrap">
                          <span>{summary.nodeCount} nodes</span>
                          <span className={`font-bold ${hasInput ? 'text-cyan-500' : 'text-amber-500'}`}>
                            {hasInput ? 'img2img' : 'txt2img'}
                          </span>
                          {summary.completed && <span className="text-green-500">✓ completed</span>}
                          {summary.createdAt && <span className="opacity-60">created: {summary.createdAt}</span>}
                          {summary.clientId && <span className="opacity-50 font-mono truncate max-w-[80px]" title={summary.clientId}>client: {summary.clientId.slice(0, 8)}</span>}
                        </div>
                      </button>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Paste Mode */}
      {importMode === 'paste' && (
        <div className="flex flex-col gap-2 p-2 rounded-xl bg-[var(--bg-stage)] border border-[var(--border-subtle)]">
          <span className="text-[10px] font-bold text-[var(--text-muted)] uppercase tracking-wider">
            Paste ComfyUI API Format JSON
          </span>
          <textarea
            value={importJson}
            onChange={(e) => setImportJson(e.target.value)}
            placeholder='{"1": {"class_type": "KSampler", "inputs": {...}}, ...}'
            className="w-full h-24 bg-[var(--bg-panel)] border border-[var(--border-subtle)] rounded-lg px-2 py-1.5 text-[10px] text-[var(--text-main)] font-mono resize-none focus:outline-none focus:border-emerald-500"
          />
          {importError && (
            <div className="flex items-start gap-1">
              <AlertCircle size={9} className="text-rose-500 mt-0.5 shrink-0" />
              <span className="text-[9px] font-bold text-rose-500">{importError}</span>
            </div>
          )}
          <div className="flex gap-2">
            <button
              onClick={handlePasteImport}
              disabled={!importJson.trim()}
              className="text-[10px] font-bold text-emerald-500 hover:text-emerald-400 transition-colors uppercase tracking-wider disabled:opacity-40"
            >
              Parse & Configure
            </button>
            <button
              onClick={resetImportState}
              className="text-[10px] font-bold text-[var(--text-muted)] hover:text-[var(--text-main)] transition-colors uppercase tracking-wider"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Configure Mode */}
      {importMode === 'configure' && parseResult && (
        <div className="flex flex-col gap-3 h-[360px] p-3 rounded-xl bg-[var(--bg-stage)] border border-emerald-500/30">
          {/* Actions live in the title row (right-aligned) so the footer row
              is reclaimed for the form content itself. The fixed height keeps
              the footprint lost when that footer row moved into the title row
              and gives the parameter table below a definite column height to
              absorb the remaining vertical space from. */}
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-black text-emerald-500 uppercase tracking-widest">
              {editingWorkflowId ? 'Edit Workflow Configuration' : 'Configure Imported Workflow'}
            </span>
            <div className="flex items-center gap-3">
              <button
                onClick={handleSaveWorkflow}
                disabled={!workflowName.trim()}
                className="text-[11px] font-bold text-emerald-500 hover:text-emerald-400 transition-colors uppercase tracking-wider disabled:opacity-40"
              >
                {editingWorkflowId ? 'Update' : 'Save'}
              </button>
              <button
                onClick={resetImportState}
                className="text-[11px] font-bold text-[var(--text-muted)] hover:text-[var(--text-main)] transition-colors uppercase tracking-wider"
              >
                Cancel
              </button>
            </div>
          </div>

          {/* Detected mode & nodes info */}
          <div className="flex items-center gap-2 text-[10px] text-[var(--text-muted)]">
            <span>{parseResult.nodeCount} nodes</span>
            <span>•</span>
            <span className={`inline-flex items-center gap-0.5 font-bold ${parseResult.inputNodeId ? 'text-cyan-500' : 'text-amber-500'}`}>
              {parseResult.inputNodeId ? (
                <><ImageIcon size={9} aria-hidden="true" /> img2img</>
              ) : (
                <><Type size={9} /> txt2img</>
              )}
            </span>
            <span>•</span>
            <span>
              Input: {parseResult.inputNodeId ? `#${parseResult.inputNodeId} (LoadImage)` : '—'}
            </span>
            <span>•</span>
            <span>
              Output: {parseResult.outputNodeId ? `#${parseResult.outputNodeId}` : '⚠️ None'}
            </span>
          </div>

          {/* Explicit labels: placeholder-only fields give no cue once filled,
              and the description is a textarea because builtin/imported
              descriptions routinely exceed one line. */}
          <div className="flex flex-col gap-2">
            <div className="grid grid-cols-[36px_minmax(0,1fr)] items-center gap-x-2">
              <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-wider leading-none">NAME</span>
              <input
                type="text"
                value={workflowName}
                onChange={(e) => setWorkflowName(e.target.value)}
                placeholder="Required"
                className="w-full bg-[var(--bg-panel)] border border-[var(--border-subtle)] rounded-lg px-2.5 py-1 text-[12px] text-[var(--text-main)] focus:outline-none focus:border-emerald-500"
              />
            </div>
            <div className="grid grid-cols-[36px_minmax(0,1fr)] items-center gap-x-2">
              <span className="text-[9px] font-black text-[var(--text-muted)] uppercase tracking-wider leading-none">Desc</span>
              {/* Single-line visual height; content stays multi-line via native scroll and caret navigation. */}
              <textarea
                rows={1}
                value={workflowDesc}
                onChange={(e) => setWorkflowDesc(e.target.value)}
                placeholder="What is this workflow for?"
                className="w-full resize-none bg-[var(--bg-panel)] border border-[var(--border-subtle)] rounded-lg px-2.5 py-1 text-[12px] text-[var(--text-main)] focus:outline-none focus:border-emerald-500"
              />
            </div>
          </div>

          {/* Parameter Selection */}
          {parseResult.candidateParams.length > 0 && (
            <div className="flex flex-1 min-h-[160px] flex-col gap-1.5">
              <div className="flex-1 min-h-0 overflow-y-auto flex flex-col pr-1">
                {/* Table-style layout: rows are grouped by node so the node
                    name renders once per group instead of repeating on every
                    parameter row; the group header spans all columns and the
                    param rows underneath list field name, path, type and
                    default value. The header and each row are SEPARATE grid
                    containers sharing one template, so fixed pixel widths on
                    the Path and Type columns are required for the columns to
                    line up — `auto` columns would size independently per
                    container and drift out of alignment. Both fixed columns
                    truncate with a title attribute carrying the full content.
                    The type column intentionally ignores prompt sentiment: the
                    group title already carries the author's naming (e.g.
                    "Positive Prompt") and the run-time panel surfaces
                    sentiment. The header is sticky so the column labels remain
                    readable while the rows scroll underneath it. Hairline
                    bottom borders (instead of vertical gaps) separate rows,
                    which keeps the aligned-column read intact while the hover
                    highlight still covers a full row. The two-level flex chain
                    sizes the table against the fixed-height container: the
                    section wrapper flex-1 absorbs the leftover height with a
                    min-h-[160px] floor, and the inner wrapper flex-1 min-h-0
                    fills that section so rows scroll when they exceed it. */}
                <div className="sticky top-0 z-10 bg-[var(--bg-panel)] grid grid-cols-[14px_minmax(0,1fr)_110px_64px_minmax(0,1fr)] gap-x-2 items-center px-2 py-1 text-[9px] font-black text-[var(--text-muted)] uppercase tracking-wider">
                  <span />
                  <span>Parameter ({selectedParams.size}/{parseResult.candidateParams.length})</span>
                  <span>Path</span>
                  <span>Type</span>
                  <span>Default Value</span>
                </div>
                {groupByNode(parseResult.candidateParams).map((group, groupIndex) => (
                  <React.Fragment key={group.nodeId}>
                    {/* Full literal class strings per branch: Tailwind class
                        names must never be assembled dynamically. The first
                        group skips the top rule so it does not double with the
                        sticky header above it. */}
                    <div
                      className={
                        groupIndex === 0
                          ? 'col-span-5 pt-1 text-[9px] font-black text-[var(--text-muted)] uppercase tracking-wider'
                          : 'col-span-5 border-t border-[var(--border-subtle)] pt-1 text-[9px] font-black text-[var(--text-muted)] uppercase tracking-wider'
                      }
                    >
                      #{group.nodeId} {group.nodeTitle || group.nodeClass}
                    </div>
                    {group.params.map(param => {
                      const paramKey = `${param.nodeId}.${param.paramName}`;
                      return (
                        <label
                          key={paramKey}
                          className="grid grid-cols-[14px_minmax(0,1fr)_110px_64px_minmax(0,1fr)] gap-x-2 items-center px-2 py-1 rounded-lg hover:bg-[var(--bg-panel)] cursor-pointer transition-colors border-b border-[var(--border-subtle)]/40"
                        >
                          <input
                            type="checkbox"
                            checked={selectedParams.has(paramKey)}
                            onChange={() => toggleParam(paramKey)}
                            className="accent-emerald-500"
                          />
                          <span
                            className="text-[11px] text-[var(--text-main)] truncate"
                            title={paramKey}
                          >
                            {param.paramName}
                          </span>
                          {/* min-w-0 lets the fixed-width Path column truncate
                              on narrow panels; the title attribute exposes the
                              full path, the key used in seed-param
                              configuration. */}
                          <span
                            className="text-[10px] font-mono text-[var(--text-muted)] truncate min-w-0"
                            title={paramKey}
                          >
                            {paramKey}
                          </span>
                          <span
                            className="text-[10px] text-[var(--text-muted)] truncate"
                            title={param.type}
                          >
                            {param.type}
                          </span>
                          <span
                            className="text-[10px] text-[var(--text-muted)] truncate"
                            title={param.paramValue !== '' ? param.paramValue : undefined}
                          >
                            {param.paramValue !== '' ? param.paramValue : '-'}
                          </span>
                        </label>
                      );
                    })}
                  </React.Fragment>
                ))}
              </div>
            </div>
          )}

        </div>
      )}

      {/* Import Hints */}
      {importMode === 'idle' && (
        <div className="mt-2 px-1">
          <p className="text-[11px] text-[var(--text-secondary)] italic leading-relaxed opacity-80">
            ℹ️ Export from ComfyUI: use &quot;Save (API Format)&quot; → upload/paste here.
            System auto-detects LoadImage input and SaveImage/PreviewImage output nodes.
          </p>
        </div>
      )}
    </div>
  );
}

// ─── Workflow Card ─────────────────────────────────────────────────────────────

function WorkflowCard({ workflow, onEdit, onRemove }: { workflow: UserWorkflow; onEdit: () => void; onRemove: () => void }) {
  const handleDownload = () => {
    // Export the API-format template as JSON: the same bytes the paste-import
    // pipeline accepts, so a downloaded workflow round-trips back in.
    const json = JSON.stringify(workflow.template, null, 2);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const slug = workflow.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'workflow';
    a.download = `${slug}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };
  return (
    <div className="flex items-center justify-between px-3 py-2 rounded-xl bg-[var(--bg-stage)] border border-[var(--border-subtle)]">
      <div className="flex flex-col gap-0.5 flex-1 min-w-0">
        <div className="flex items-center gap-1.5">
          <span className="text-[12px] font-bold text-[var(--text-main)] truncate">
            {workflow.name}
          </span>
          <span className={`text-[9px] font-black uppercase tracking-wider px-1.5 py-0.5 rounded-full border shrink-0 ${
            workflow.mode === 'img2img'
              ? 'text-cyan-600 border-cyan-500/30 bg-cyan-500/10'
              : 'text-amber-600 border-amber-500/30 bg-amber-500/10'
          }`}>
            {workflow.mode}
          </span>
        </div>
        <span className="text-[10px] text-[var(--text-muted)]">
          {workflow.exposedParams.length} params •
          {workflow.inputNodeId ? ' has input' : ' no input'} •
          {workflow.outputNodeId ? ' has output' : ' no output'} •
          {new Date(workflow.createdAt).toLocaleDateString()}
        </span>
      </div>
      <div className="flex items-center gap-1 shrink-0">
        <button
          onClick={onEdit}
          className="text-[var(--text-muted)] hover:text-emerald-500 transition-colors p-1"
          title="Edit workflow configuration"
        >
          <Pencil size={11} />
        </button>
        <button
          onClick={handleDownload}
          className="text-[var(--text-muted)] hover:text-cyan-500 transition-colors p-1"
          title="Download workflow JSON"
        >
          <Download size={11} />
        </button>
        <button
          onClick={onRemove}
          className="text-[var(--text-muted)] hover:text-rose-500 transition-colors p-1"
          title="Remove workflow"
        >
          <Trash2 size={11} />
        </button>
      </div>
    </div>
  );
}

// ─── Node Grouping ─────────────────────────────────────────────────────────────

/** One node's consecutive run of candidate parameters. */
interface ExposedParamGroup {
  nodeId: string;
  nodeClass: string;
  nodeTitle: string;
  params: ExposedParam[];
}

/**
 * Groups candidate parameters into consecutive runs of the same node,
 * reduce-style. The parser emits params node-by-node in workflow order, so
 * each node's params are already contiguous in the input; grouping only cuts
 * at nodeId changes and never reorders, keeping the table in the same order
 * the author laid out the workflow graph.
 */
function groupByNode(params: ExposedParam[]): ExposedParamGroup[] {
  return params.reduce<ExposedParamGroup[]>((groups, param) => {
    const last = groups[groups.length - 1];
    if (last && last.nodeId === param.nodeId) {
      last.params.push(param);
    } else {
      groups.push({ nodeId: param.nodeId, nodeClass: param.nodeClass, nodeTitle: param.nodeTitle, params: [param] });
    }
    return groups;
  }, []);
}
