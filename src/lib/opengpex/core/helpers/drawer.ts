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
 * Shell-level drawer groups, declared the same way plugins declare slots.
 *
 * A drawer group is a declared entity (default declarations live in
 * `core/helpers/preferences/presets.ts` under DRAWER_GROUPS — an internal
 * preset, not surfaced in the Preferences panel) with its
 * own id, slot string, label, icon, side and order. Membership is declared
 * BY THE PLUGIN: a drawer whose `slot` equals a group's slot is folded into
 * that group; a drawer that keeps `slot: 'SIDE_BAR'` stays standalone. This
 * mirrors the plugin slot mechanism itself — third-party drawers can join a
 * group by pointing their slot at it, without any shell-side member table.
 *
 * Persistence: groups occupy ONE entry in `ui.sidebarOrder` stored as the
 * group's slot string (UPPER_SNAKE, disjoint from `author.id` plugin uids).
 * Legacy persisted orders may still contain bare member uids; the resolver
 * folds them into their group entry on read (membership is derived from the
 * plugin's current slot at resolve time) and the write-back materializes
 * the group slot string — zero data migration needed.
 *
 * The module stays free of React imports (pure data + pure functions) so
 * resolver/clamp logic is unit-testable without a renderer; the declared
 * group entities carry the visual assets (icons) in a .tsx sibling module.
 */

/** Minimal structural shape the resolver needs from a sidebar plugin. */
import { presets } from './preferences';

export interface DrawerPluginRef {
  uid: string;
  /** Plugin-declared target slot; equals a group slot when the plugin is a group member. */
  slot: string;
}

/** Structural core of a declared drawer group (no visual assets). */
export interface DrawerGroupCore {
  /** Stable ascii id (e.g. "ai"). */
  id: string;
  /** Plugin-facing slot string and persisted order entry (e.g. "DRAWER_GROUP_AI"). */
  slot: string;
  /** Short label rendered as the collapsed pill glyph when no icon exists. */
  label: string;
  /**
   * Optional icon NAME for the collapsed pill glyph, resolved at render time:
   * project-owned glyphs (core helpers `icons.tsx` exports) are matched by
   * signature first, then a curated lucide name table; no match falls back
   * to the label text. A name keeps this declaration plain configuration —
   * never a React node.
   */
  icon?: string;
  /** Default side when the group has no entry in ui.sidebarOrder yet. */
  side: 'left' | 'right';
  /** Fallback sort position when the group has no order entry. */
  order: number;
}

/** The group slot string is derived from the id so id and slot can never drift. */
export function groupSlotOf(id: string): string {
  return `DRAWER_GROUP_${id.toUpperCase()}`;
}

/** A declared group resolved against a plugin list: membership filled and
 * tab display order applied (members sorted by their own plugin order). */
export interface ResolvedDrawerGroup<
  T extends DrawerPluginRef = DrawerPluginRef,
  G extends DrawerGroupCore = DrawerGroupCore,
> {
  group: G;
  members: T[];
}

/**
 * Resolve declared group definitions against a plugin list. Members are the
 * plugins whose slot equals the group slot, in tab display order (plugin
 * order value ascending). Groups keep their declaration even with zero
 * members — rendering an empty group is decided downstream.
 */
export function collectDrawerGroups<
  T extends DrawerPluginRef,
  G extends DrawerGroupCore = DrawerGroupCore,
>(
  defs: readonly G[],
  plugins: readonly T[],
): ResolvedDrawerGroup<T, G>[] {
  return defs.map((group) => ({
    group,
    members: plugins
      .filter((p) => p.slot === group.slot)
      .sort((a, b) => orderValueOf(a) - orderValueOf(b)),
  }));

  function orderValueOf(plugin: T): number {
    return (plugin as { order?: number }).order ?? 0;
  }
}

function groupOfMemberIn(
  uid: string,
  instances: readonly ResolvedDrawerGroup[],
): ResolvedDrawerGroup | null {
  for (const instance of instances) {
    if (instance.members.some((m) => m.uid === uid)) return instance;
  }
  return null;
}

/** The resolved group instance owning a plugin uid, or null for
 * non-members (standalone drawers and non-drawer plugins). */
export function instanceOfMember(
  uid: string,
  instances: readonly ResolvedDrawerGroup[],
): ResolvedDrawerGroup | null {
  return groupOfMemberIn(uid, instances);
}

/**
 * One rendered slot in a drawer bar: either a standalone plugin pill/panel
 * or a folded group. Generic over the caller's plugin and group types so
 * richer types (e.g. BuiltPlugin, icon-bearing group defs) pass through
 * without re-mapping.
 */
export type BarEntry<
  T extends DrawerPluginRef = DrawerPluginRef,
  G extends DrawerGroupCore = DrawerGroupCore,
> = { kind: 'plugin'; plugin: T } | { kind: 'group'; group: G; members: T[] };

/** Normalized two-sided sidebar order (legacy flat arrays are normalized by
 * the caller before reaching this module). */
export interface SidebarOrderSides {
  left: string[];
  right: string[];
}

/**
 * Resolve one side's bar entries from the persisted order arrays.
 *
 * Read-path rules:
 * - A group's slot string in the order array places the group at that index;
 *   bare member uids in the array are skipped (folded into their group).
 * - A group with no slot entry adopts the smallest index among its members
 *   present in the array, so existing users see the group appear exactly
 *   where its first member used to sit.
 * - Entries not present in either order array are appended at the tail,
 *   sorted by their declared order (group.order / plugin.order); plugins
 *   declared on the other side are excluded. Group membership wins over a
 *   member's own side declaration — placement is the group's business.
 * - Dirty data tolerance: a group slot present in BOTH sides' arrays is a
 *   persistence anomaly (it is written to one side only). The right side
 *   wins; the left side skips the group. Warns once per group slot.
 * - A group with no member in `plugins` (all pruned/disabled or
 *   visibility-filtered upstream) renders nothing at all.
 */
export function resolveBarEntries<
  T extends DrawerPluginRef,
  G extends DrawerGroupCore,
>(
  side: 'left' | 'right',
  order: SidebarOrderSides,
  plugins: readonly T[],
  defs: readonly G[],
): BarEntry<T, G>[] {
  const orderIds = order[side];
  const otherOrderIds = order[side === 'left' ? 'right' : 'left'];

  const pluginByUid = new Map<string, T>();
  for (const plugin of plugins) pluginByUid.set(plugin.uid, plugin);

  // uid -> the group slot it belongs to (empty string when standalone).
  const groupSlotByUid = new Map<string, string>();
  for (const plugin of plugins) {
    const def = defs.find((d) => d.slot === plugin.slot);
    if (def) groupSlotByUid.set(plugin.uid, def.slot);
  }
  const groupSlots = new Set(defs.map((d) => d.slot));

  // Index of a group on one side: its slot entry if present, otherwise the
  // index of its first member uid found in that array.
  const groupIndexIn = (def: G, ids: readonly string[]): number => {
    const marker = ids.indexOf(def.slot);
    if (marker !== -1) return marker;
    for (let i = 0; i < ids.length; i++) {
      if (groupSlotByUid.get(ids[i]) === def.slot) return i;
    }
    return -1;
  };

  /** Groups to render on this side, keyed by their explicit position. */
  const explicit: { index: number; entry: BarEntry<T, G> }[] = [];
  const placedGroupSlots = new Set<string>();
  const warnedDirty = dirtyTraceWarned();

  const instances = collectDrawerGroups<T, G>(defs, plugins);
  for (const { group: def, members } of instances) {
    // All members absent (pruned/disabled/hidden) -> the group renders nothing.
    if (members.length === 0) continue;

    const thisIdx = groupIndexIn(def, orderIds);
    const otherIdx = groupIndexIn(def, otherOrderIds);

    if (thisIdx !== -1 && otherIdx !== -1) {
      // Persistence anomaly: the same slot entry in both arrays. The right
      // side wins; dedupe the warning so a render loop cannot spam it.
      if (!warnedDirty.has(def.slot)) {
        warnedDirty.add(def.slot);
        console.warn(
          `[drawerGroups] group "${def.id}" (${def.slot}) appears in both sidebar order sides; keeping the right side entry`,
        );
      }
      if (side !== 'right') continue;
    } else if (thisIdx === -1 && otherIdx !== -1) {
      // Group explicitly lives on the other side.
      continue;
    } else if (thisIdx === -1 && otherIdx === -1 && def.side !== side) {
      // No trace anywhere: fall back to the declared default side. Such a
      // group has no explicit position — it lands in the tail below, sorted
      // among other unpositioned entries by its declared order value.
      continue;
    }

    if (thisIdx !== -1) {
      explicit.push({ index: thisIdx, entry: { kind: 'group', group: def, members } });
      placedGroupSlots.add(def.slot);
    }
  }

  // Walk this side's order array emitting standalone plugin entries. Member
  // uids are folded (skipped); unknown uids are stale/hidden entries, skipped.
  const emittedUids = new Set<string>();
  const tail: BarEntry<T, G>[] = [];

  for (let i = 0; i < orderIds.length; i++) {
    const id = orderIds[i];
    if (groupSlots.has(id)) continue; // group entries emitted above
    if (groupSlotByUid.has(id)) continue; // folded into its group
    const plugin = pluginByUid.get(id);
    if (!plugin || emittedUids.has(id)) continue;
    emittedUids.add(id);
    explicit.push({ index: i, entry: { kind: 'plugin', plugin } });
  }

  // Tail: visible entries with no position anywhere. Standalone plugins
  // follow the existing rule (declared side preference, default right);
  // groups follow their declared default side. Members never leak into the
  // tail — they live inside their group entry regardless of placement.
  // Tail order = declared order value.
  for (const plugin of plugins) {
    if (emittedUids.has(plugin.uid)) continue;
    if (groupSlotByUid.has(plugin.uid)) continue;
    if (otherOrderIds.includes(plugin.uid)) continue;
    const pref = (plugin as { side?: 'left' | 'right' }).side === 'left' ? 'left' : 'right';
    if (pref !== side) continue;
    tail.push({ kind: 'plugin', plugin });
  }
  for (const def of defs) {
    if (placedGroupSlots.has(def.slot)) continue;
    const members = plugins.filter((p) => p.slot === def.slot);
    if (members.length === 0) continue;
    if (groupIndexIn(def, otherOrderIds) !== -1) continue;
    if (def.side !== side) continue;
    tail.push({ kind: 'group', group: def, members });
  }
  tail.sort((a, b) => orderValueOf(a) - orderValueOf(b));

  explicit.sort((a, b) => a.index - b.index);
  return [...explicit.map((e) => e.entry), ...tail];

  function orderValueOf(entry: BarEntry<T, G>): number {
    return entry.kind === 'group'
      ? entry.group.order
      : (entry.plugin as { order?: number }).order ?? 0;
  }
}

/** Dirty-trace warning dedupe, keyed by group slot (bounded by table size). */
let dirtyWarnedSlots: Set<string> | null = null;
function dirtyTraceWarned(): Set<string> {
  if (!dirtyWarnedSlots) dirtyWarnedSlots = new Set<string>();
  return dirtyWarnedSlots;
}

/**
 * Write-back mapping for drag reorder and side switching: fold entries back
 * into the persisted id array. Group entries collapse to the group's slot
 * string, which also drops bare member uids from the array (materialized
 * fold — the array never keeps stale member entries).
 */
export function entriesToOrderIds<T extends DrawerPluginRef, G extends DrawerGroupCore>(
  entries: readonly BarEntry<T, G>[],
): string[] {
  return entries.map((entry) =>
    entry.kind === 'group' ? entry.group.slot : entry.plugin.uid,
  );
}

/**
 * The active member of a group: the LAST member uid found in the activation
 * array (array order = activation recency, so a dirty multi-member state
 * resolves to the most recent intent). Members absent from the list count as
 * inactive — an active-but-invisible member (visibility-filtered upstream)
 * therefore renders the group collapsed until it becomes visible again,
 * without touching the persisted array.
 */
export function activeMemberUidOf(
  ids: readonly string[],
  members: readonly { uid: string }[],
): string | null {
  for (let i = ids.length - 1; i >= 0; i--) {
    if (members.some((m) => m.uid === ids[i])) return ids[i];
  }
  return null;
}

/**
 * Enforce "at most one active member per drawer group". When activateUid is
 * given it is kept/appended and its group siblings are removed; otherwise any
 * group with multiple surviving members keeps only the last occurrence
 * (array order = activation recency, later append = more recent intent).
 */
export function clampGroupMembership(
  ids: readonly string[],
  instances: readonly ResolvedDrawerGroup[],
  activateUid?: string,
): string[] {
  if (activateUid !== undefined) {
    const instance = groupOfMemberIn(activateUid, instances);
    if (!instance) {
      return ids.includes(activateUid) ? [...ids] : [...ids, activateUid];
    }
    const kept = ids.filter(
      (id) => id === activateUid || !instance.members.some((m) => m.uid === id),
    );
    return kept.includes(activateUid) ? kept : [...kept, activateUid];
  }

  const lastBySlot = new Map<string, string>();
  for (const id of ids) {
    const instance = groupOfMemberIn(id, instances);
    if (instance) lastBySlot.set(instance.group.slot, id);
  }
  return ids.filter((id) => {
    const instance = groupOfMemberIn(id, instances);
    return !instance || lastBySlot.get(instance.group.slot) === id;
  });
}

/**
 * Open a drawer (or activate a group member) — the single write verb for
 * `ui.activeSidebarIds`. Idempotent when the uid is already active (same
 * guard the two drawer commands use today). Group members evict their
 * active siblings, keeping the group to one active member at most.
 */
export function openDrawerUid(
  ids: readonly string[],
  uid: string,
  instances: readonly ResolvedDrawerGroup[],
): string[] {
  if (ids.includes(uid)) return [...ids];
  const instance = groupOfMemberIn(uid, instances);
  if (!instance) return [...ids, uid];
  return clampGroupMembership(ids, instances, uid);
}

/**
 * Close a drawer — the single removal verb for `ui.activeSidebarIds`.
 * Group-aware in shape (instances param reserved) but today a member close
 * is a plain filter: whether the group collapses is derived at render time.
 */
export function closeDrawerUid(
  ids: readonly string[],
  uid: string,
  _instances: readonly ResolvedDrawerGroup[],
): string[] {
  return ids.filter((id) => id !== uid);
}


/**
 * Structural context slice for ensureDrawerOpen — keeps this helper decoupled
 * from the full EditorContextValue so minimal test harnesses and component
 * callers can both satisfy it.
 */
export interface DrawerOpenContext {
  state: { ui: { activeSidebarIds?: string[] } };
  actions: { updateUI: (patch: { activeSidebarIds: string[] }) => void };
  /** Plugin registry, used to resolve group membership. Optional: minimal
   * harness contexts omit it and the open degrades to a plain append. */
  plugins?: { getAllPlugins(): readonly DrawerPluginRef[] };
}

/**
 * The public "open me" entry point for drawer plugins — the ONE mechanism
 * behind every external open path (hotkey commands, jump buttons, in-panel
 * links). Encodes the full boilerplate each caller previously repeated:
 *
 * - already open -> no write at all (keeps minimal test-harness contexts,
 *   which may not even carry updateUI, working unchanged)
 * - group-aware open verb: activating a member evicts its active siblings
 * - group instances resolved fresh from the preferences declaration
 *
 * Callers pass their context slice and the target uid; nothing else.
 */
export function ensureDrawerOpen(ctx: DrawerOpenContext, uid: string): void {
  const currentIds = ctx.state.ui.activeSidebarIds || [];
  if (currentIds.includes(uid)) return;
  ctx.actions.updateUI({
    activeSidebarIds: openDrawerUid(
      currentIds,
      uid,
      collectDrawerGroups(presets.get('DRAWER_GROUPS'), ctx.plugins?.getAllPlugins() ?? []),
    ),
  });
}
