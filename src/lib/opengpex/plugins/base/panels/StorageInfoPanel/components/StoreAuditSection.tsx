/**
 * OpenGPEX - An Open-source, Web-based Graphics and Photo editor.
 * Copyright (C) 2026 The OpenGPEX Authors
 *
 * SPDX-License-Identifier: GPL-3.0-only
 */

"use client";

import React from "react";
import {
  Database,
  ChevronRight,
  ChevronDown,
  HardDrive,
  ArrowUpRight,
} from "lucide-react";
import * as Prot from "../protocols";
import { formatBytes } from "./shared";

/** Shared ISO-day bucketing so the tree filter can target the same day keys. */
export const dayOf = (ts?: number): string =>
  ts ? new Date(ts).toISOString().slice(0, 10) : "unknown";

/**
 * Kind → badge tint, shared by the in-use and orphan rows so an entry reads
 * the same wherever it appears. One tint per keyspace: display (light record)
 * indigo, raw (encoded source) amber, dec (decoded high-depth pixels) cyan,
 * brew (16-bit paint-commit truth) fuchsia.
 */
const kindBadgeClass = (kind: Prot.StoreAuditEntryView["kind"]): string => {
  switch (kind) {
    case "display": return "bg-indigo-500/10 text-indigo-500";
    case "raw": return "bg-amber-500/10 text-amber-600";
    case "brew": return "bg-fuchsia-500/10 text-fuchsia-600";
    default: return "bg-cyan-500/10 text-cyan-600";
  }
};

interface StoreAuditHUDProps {
  storeAudit: Prot.StoreAuditSummary | null;
}

/**
 * STORE-level audit block for HUD (compact) mode: IndexedDB truth including
 * the raw:/dec:/brew: keyspaces the session pool never sees. The orphan line
 * is the headline — dead weight that the pool-only view was blind to.
 */
export function StoreAuditHUD({ storeAudit }: StoreAuditHUDProps) {
  if (!storeAudit) return null;

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2 pl-1 text-emerald-600 opacity-90">
        <HardDrive size={10} />
        <span className="text-[9px] font-black uppercase tracking-widest">
          Store (IndexedDB) — {storeAudit.displayCount} assets · {storeAudit.rawCount} raw · {storeAudit.decCount} dec · {storeAudit.brewCount} brew
        </span>
      </div>
      <div className="rounded-xl border border-[var(--border-subtle)] dark:border-white/[0.08] p-2 text-[9px] space-y-1">
        <div className="flex justify-between items-center">
          <span className="text-[var(--text-muted)]">TOTAL STORED</span>
          <span className="font-mono font-bold text-[var(--text-main)]">
            {formatBytes(storeAudit.totalBytes)}
          </span>
        </div>
        <div className="flex justify-between items-center">
          <span className="text-[var(--text-muted)]">Referenced (alive)</span>
          <span className="font-mono text-emerald-600">
            {formatBytes(storeAudit.aliveBytes)}
          </span>
        </div>
        {storeAudit.orphanCount > 0 && (
          <div className="flex justify-between items-center pt-1 border-t border-[var(--border-subtle)] dark:border-t-white/[0.06]">
            <span className="text-rose-500 font-bold uppercase tracking-wider">
              Orphans ({storeAudit.orphanCount})
            </span>
            <span className="font-mono font-bold text-rose-500">
              {formatBytes(storeAudit.orphanBytes)}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}

interface StoreAuditTreeNodeProps {
  storeAudit: Prot.StoreAuditSummary | null;
  expandedNodes: Record<string, boolean>;
  selectedNodeId: string | null;
  toggleNode: (key: string) => void;
  setSelectedNode: (
    node: { type: "frame" | "layer" | "asset" | "history" | "store"; id: string; data: unknown } | null,
  ) => void;
}

/**
 * STORE-level tree node for expanded dashboard mode. Orphans are grouped by
 * creation day (the triage view that answered "when did this dead weight
 * appear?" during the 2026-11-14 wipe post-mortem); alive entries collapse
 * into a single summary line.
 */
export function StoreAuditTreeNode({
  storeAudit,
  expandedNodes,
  selectedNodeId,
  toggleNode,
  setSelectedNode,
}: StoreAuditTreeNodeProps) {
  if (!storeAudit) return null;

  // Heavy payloads carry no timestamp/name of their own — join them to the
  // display record they belong to for both the day grouping and the
  // source-file label. Bare-id derivation is prefix-aware: raw:/dec: use a
  // 4-char prefix (dec: keys off the full unified id hash#index, raw: off the
  // file-hash prefix), brew: a 5-char one (whole asset id).
  const heavyOwner = (entry: Prot.StoreAuditEntryView): Prot.StoreAuditEntryView | undefined => {
    const bare = entry.kind === 'brew' ? entry.key.slice(5) : entry.key.slice(4);
    return storeAudit.entries.find(
      (e) => e.kind === 'display' && (e.key === bare || e.key.split('#')[0] === bare),
    );
  };

  const orphanDays = new Map<string, Prot.StoreAuditEntryView[]>();
  for (const entry of storeAudit.orphans) {
    // raw:/dec: inherit the owning display record's creation date.
    const day = dayOf(entry.timestamp ?? heavyOwner(entry)?.timestamp);
    if (!orphanDays.has(day)) orphanDays.set(day, []);
    orphanDays.get(day)!.push(entry);
  }
  const days = [...orphanDays.entries()].sort(([a], [b]) => b.localeCompare(a));

  const selectEntry = (entry: Prot.StoreAuditEntryView) => {
    setSelectedNode({ type: "store", id: entry.key, data: entry });
  };



  return (
    <div className="flex flex-col">
      <div
        onClick={() => toggleNode("store")}
        className="flex items-center gap-2 py-1 px-2 rounded-lg hover cursor-pointer text-[var(--text-main)] font-bold transition-colors min-w-0"
        title={`store-indexeddb (${storeAudit.displayCount} assets · ${storeAudit.rawCount} raw · ${storeAudit.decCount} dec · ${storeAudit.brewCount} brew${storeAudit.orphanCount > 0 ? ` · ${storeAudit.orphanCount} orphan${storeAudit.orphanCount > 1 ? 's' : ''}` : ''})`}
      >
        {expandedNodes.store ? (
          <ChevronDown size={11} className="text-[var(--text-muted)] shrink-0" />
        ) : (
          <ChevronRight size={11} className="text-[var(--text-muted)] shrink-0" />
        )}
        <HardDrive size={11} className="text-emerald-600 shrink-0" />
        <span className="min-w-0 truncate">
          store-indexeddb ({storeAudit.displayCount} assets · {storeAudit.rawCount} raw · {storeAudit.decCount} dec · {storeAudit.brewCount} brew
          {storeAudit.orphanCount > 0 ? ` · ${storeAudit.orphanCount} orphan${storeAudit.orphanCount > 1 ? 's' : ''}` : ''})
        </span>
      </div>

      {expandedNodes.store && (
        <div className="pl-2 border-l border-[var(--border-subtle)] dark:border-l-white/[0.06] ml-2.5 space-y-1 mt-0.5">
          {/* Referenced (alive) entries — full明细, selectable like orphans */}
          <div
            onClick={() => toggleNode("store-alive")}
            className="flex items-center gap-2 py-0.5 px-2 rounded hover cursor-pointer text-[var(--text-muted)]"
          >
            {expandedNodes["store-alive"] ? (
              <ChevronDown size={10} className="opacity-70" />
            ) : (
              <ChevronRight size={10} className="opacity-70" />
            )}
            <span className="font-mono text-[9px]">in-use</span>
            <span className="ml-auto font-mono text-[8px] text-emerald-600">
              {storeAudit.entries.length - storeAudit.orphanCount} · {formatBytes(storeAudit.aliveBytes)}
            </span>
          </div>
          {expandedNodes["store-alive"] &&
            storeAudit.entries
              .filter((e) => e.alive)
              .map((entry) => (
                <div
                  key={entry.key}
                  onClick={() => setSelectedNode({ type: "store", id: entry.key, data: entry })}
                  className={`flex justify-between items-center py-0.5 px-2 ml-2.5 rounded hover cursor-pointer ${
                    selectedNodeId === entry.key
                      ? "bg-emerald-500/10 text-emerald-600 font-bold"
                      : "text-[var(--text-muted)]"
                  }`}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span
                      className={`px-1 py-0.5 rounded text-[7px] font-black uppercase font-mono ${kindBadgeClass(entry.kind)}`}
                      title={entry.kind === "brew" ? "16-bit paint truth" : undefined}
                    >
                      {entry.kind}
                    </span>
                    <span className="truncate font-mono text-[9px]">
                      {entry.kind === "display" && entry.sourceFileName
                        ? entry.sourceFileName
                        : entry.key.slice(0, 16)}
                      {entry.kind === "display" && entry.width ? ` ${entry.width}×${entry.height}` : ""}
                    </span>
                  </div>
                  <span className="font-mono text-[8px]">
                    {entry.size >= 0 ? formatBytes(entry.size) : "?"}
                  </span>
                </div>
              ))}

          {/* Orphans grouped by creation day, newest first */}
          {days.map(([day, entries]) => (
            <div key={day} className="flex flex-col">
              <div
                onClick={() => toggleNode(`store-day-${day}`)}
                className="flex items-center gap-2 py-0.5 px-2 rounded hover cursor-pointer text-rose-500"
              >
                {expandedNodes[`store-day-${day}`] ? (
                  <ChevronDown size={10} className="opacity-70" />
                ) : (
                  <ChevronRight size={10} className="opacity-70" />
                )}
                <span className="font-mono text-[9px]">{day}</span>
                <span className="font-mono text-[8px] opacity-70">
                  {entries.length} · {formatBytes(entries.reduce((s, e) => s + Math.max(0, e.size), 0))}
                </span>
              </div>
              {expandedNodes[`store-day-${day}`] &&
                entries.map((entry) => (
                  <div
                    key={entry.key}
                    onClick={() => selectEntry(entry)}
                    className={`flex justify-between items-center py-0.5 px-2 ml-3 rounded hover cursor-pointer ${
                      selectedNodeId === entry.key
                        ? "bg-rose-500/10 text-rose-500 font-bold"
                        : "text-[var(--text-muted)]"
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className={`px-1 py-0.5 rounded text-[7px] font-black uppercase font-mono ${kindBadgeClass(entry.kind)}`}
                        title={entry.kind === "brew" ? "16-bit paint truth" : undefined}
                      >
                        {entry.kind}
                      </span>
                      <span className="truncate font-mono text-[9px]">
                        {entry.kind === "display" && entry.sourceFileName
                          ? entry.sourceFileName
                          : entry.key.slice(0, 16)}
                        {entry.kind === "display" && entry.width
                          ? ` ${entry.width}×${entry.height}`
                          : ""}
                      </span>
                    </div>
                    <span className="font-mono text-[8px]">
                      {entry.size >= 0 ? formatBytes(entry.size) : "?"}
                    </span>
                  </div>
                ))}
          </div>
        ))}
        </div>
      )}
    </div>
  );
}

interface StoreAuditDetailsProps {
  entry: Prot.StoreAuditEntryView;
  /** Whether the panel resolved an owning layer for this entry in the opened frames. */
  gotoAvailable: boolean;
  /**
   * Jumps the tree explorer to the owning layer. Receives the FULL store key;
   * the panel strips the `raw:`/`dec:` prefix before matching asset ids.
   */
  onGotoOwner: (storeKey: string) => void;
}

/**
 * Details-inspector block for a selected store entry. Renders attribute rows
 * plus a goto affordance to the owning layer; image previews were removed on
 * purpose — raw:/dec:/brew: payloads are diagnostics-grade blobs, and `dec:`
 * /`brew:` hold naked float pixels with no container at all, so none is
 * previewable without a render pass.
 */
export function StoreAuditDetails({ entry, gotoAvailable, onGotoOwner }: StoreAuditDetailsProps) {
  const rows: Array<[string, string]> = [
    ["KEY", entry.key],
    ["KIND", entry.kind.toUpperCase()],
    ["SIZE", entry.size >= 0 ? formatBytes(entry.size) : "unknown"],
    ["STATUS", entry.alive ? "ALIVE" : "ORPHAN"],
  ];
  if (entry.kind === "display") {
    rows.push(["DIMENSIONS", entry.width ? `${entry.width}×${entry.height} px` : "—"]);
    if (entry.sourceFileName) rows.push(["SOURCE FILE", entry.sourceFileName]);
    if (entry.dataFormat) rows.push(["HIGH-DEPTH", entry.dataFormat.toUpperCase()]);
  }
  if (entry.timestamp) {
    rows.push(["CREATED", new Date(entry.timestamp).toLocaleString()]);
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-1.5">
        <Database size={10} className="text-emerald-600" />
        <span className="text-[8px] font-black uppercase text-[var(--text-muted)]">
          Store Entry (IndexedDB)
        </span>
      </div>
      {/* Goto affordance (replaces the removed image preview): reveals the
          layer in the opened frames whose asset owns this store entry.
          Orphaned payloads have no owner, so the row renders disabled. */}
      <button
        onClick={() => onGotoOwner(entry.key)}
        disabled={!gotoAvailable}
        title={
          gotoAvailable
            ? "Reveal the owning layer in the tree"
            : "no owning layer in the opened frames"
        }
        className="flex items-center gap-1.5 px-2 py-1 rounded-lg border border-[var(--border-subtle)] dark:border-white/[0.08] bg-[var(--bg-stage)] text-[8px] font-black uppercase tracking-wider text-emerald-600 transition-colors hover:bg-emerald-500/10 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-[var(--bg-stage)]"
      >
        <ArrowUpRight size={10} />
        Goto owning layer
      </button>
      {(entry.kind === "dec" || entry.kind === "brew") && (
        <div className="p-2 rounded-lg bg-[var(--bg-stage)] border border-[var(--border-subtle)] dark:border-white/[0.08] text-[8px] font-mono text-[var(--text-muted)]">
          {entry.kind === "brew"
            ? "Preview unavailable — naked 16-bit paint truth pixels (no container)."
            : "Preview unavailable — naked float pixels (no container)."}
        </div>
      )}
      {rows.map(([label, value]) => (
        <div
          key={label}
          className="flex justify-between py-1 border-b border-[var(--border-subtle)] dark:border-b-white/[0.06]"
        >
          <span className="text-[var(--text-muted)]">{label}</span>
          <span
            className={`truncate max-w-[160px] font-mono ${
              label === "STATUS" && !entry.alive ? "text-rose-500 font-bold" : "text-[var(--text-main)]"
            }`}
            title={value}
          >
            {value}
          </span>
        </div>
      ))}
    </div>
  );
}
