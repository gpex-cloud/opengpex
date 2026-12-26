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
 * protocols.ts — the GradientOverlay plugin's public vocabulary.
 *
 * POSITIONING (the 2026-12-25 adjudication): a gradient is a COVERAGE
 * SEMANTIC on its carrier entries (an adjustment-mask entry's `gradient`
 * field, a filter instance's `gradient` field) — it is NOT a member of the
 * layer-mask family and never clips alpha. This plugin owns only the
 * SHARED gesture surface (draw + handle re-edit + overlay rendering); the
 * parameters live on the consumer entries, and each consumer arm carries
 * its own commit command in the payload, so this plugin holds no
 * adjustment/filter vocabulary at all.
 */

import type { GradientCoverage } from '@opengpex/editor/core/types/models';

export const PLUGIN_ID = 'overlays.gradient_overlay';
export const PLUGIN_AUTHOR = 'opengpex';

// ─── Signal ──────────────────────────────────────────────────────────────────

/**
 * Armed state of the gradient canvas gesture. Consumers (the Adjustment /
 * Filters drawers, the LayersDrawer mask rows) write it to arm; the
 * interaction handler claims drags while it carries a payload, and the
 * overlay component renders from it. `null` = disarmed.
 *
 *  - `mode: 'draw'` — press-drag defines a NEW gradient.
 *  - `mode: 'edit'` — the consumer snapshots the carrier's committed gradient
 *    INTO the payload (`editGradient`, or the arm row's synthesized preset)
 *    and the handler renders its handles.
 *
 * In BOTH modes a stroke release COMMITS the on-screen gradient through the
 * consumer's command. What happens to the SESSION afterwards is the
 * consumer's choice via `sticky`:
 *
 *  - `sticky: true` — the session SURVIVES the release: the overlay stays
 *    up for further drags ("adjust until satisfied"), and SHOW/HIDE belongs
 *    entirely to the consumer's own lifecycle state (an editing session, a
 *    toggle). The handler never closes a sticky session — not on release,
 *    not on a mid-stroke Esc (which restores the press-time baseline
 *    instead). Every release leaves the document matching the pixels.
 *  - `sticky` absent — the gesture's lifetime IS the session: a committing
 *    release closes it (re-arm for another round), Esc mid-stroke discards.
 *
 * `commit` is the consumer-owned write intent: the command uid to execute
 * plus the base payload (category / maskId / instanceId — consumer
 * vocabulary this plugin never inspects). A committing release dispatches
 * `{ ...base, gradient: <on-screen gradient> }` through that command.
 */
export const SIGNAL_GRADIENT_DRAW = 'signal.gradient_draw';

/** Commit intent carried in {@link GradientDrawState} — consumer-owned. */
export interface GradientCommitIntent {
  /** The consumer's write command (`uid` of an EditorCommand). */
  cmdUid: string;
  /** Consumer-vocabulary base payload; `gradient` is merged in on commit. */
  base: Record<string, unknown>;
  /**
   * Optional volatile fast-preview command (`uid` of an EditorCommand). When
   * set, every pointer move dispatches `{ ...base, gradient }` through it so
   * pixels track live via the consumer's parked draft without touching Redux
   * history. The handler calls `actions.fast.discardLayerDraft(arm.layerId)`
   * on release and cancel.
   */
  previewCmdUid?: string;
}

/** Payload carried by {@link SIGNAL_GRADIENT_DRAW}; `null` disarms. */
export interface GradientDrawState {
  kind: 'linear' | 'radial';
  mode: 'draw' | 'edit';
  layerId: string;
  /**
   * The consumer's own match key for THIS arm (a grade category, a filter
   * instance id, a mask id) — the plugin never inspects it; consumers use it
   * to recognise their own armed row (the arm buttons' highlight) and to
   * avoid two consumers' arms colliding on one layer.
   */
  armKey: string;
  /**
   * Edit mode: id of the carrier entry being re-edited (consumer vocabulary,
   * passed through to the commit command's base payload by the consumer
   * itself — see `base`).
   */
  maskId?: string;
  /**
   * Edit mode: the carrier's committed gradient, snapshotted by the consumer
   * at arm time — the handler never reaches into consumer entry lists to
   * find it.
   */
  editGradient?: GradientCoverage;
  /**
   * Edit mode: the snapshot is a SYNTHESIZED PRESET (the click-to-preset
   * flow — the arm row arms over a default geometry instead of waiting for
   * a canvas drag). With this flag the handler treats an empty-canvas press
   * as a FRESH DRAW replacing the preset (the ACR posture; the preset's own
   * handles still adjust/move), and a degenerate release ACCEPTS the preset
   * unchanged. Without it (a committed-gradient re-edit) an empty-canvas
   * press moves the whole gradient, exactly as before.
   */
  preset?: boolean;
  /**
   * Session-lifetime ownership: `true` = the session SURVIVES the stroke
   * release — the overlay stays up for further drags and the consumer's own
   * lifecycle state (an editing session) owns show/hide; the handler never
   * closes it. Absent = the gesture's lifetime IS the session (a committing
   * release closes it) — the arm row's own click-to-adjust sessions.
   */
  sticky?: boolean;
  nonce: number;
  /** The consumer-owned write intent (required in both modes). */
  commit: GradientCommitIntent;
}

/** Cross-plugin API facade (mirrors `RetouchOverlayAPI`). */
export const GradientOverlayAPI = {
  uid: `${PLUGIN_AUTHOR}.${PLUGIN_ID}`,
  signals: {
    gradientDraw: `${PLUGIN_AUTHOR}.${PLUGIN_ID}.${SIGNAL_GRADIENT_DRAW}`,
  },
  configKey: `${PLUGIN_AUTHOR}.${PLUGIN_ID}` as const,
} as const;
