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

import { InteractionEvent, InteractionGestureFeedback, VolatileState } from '@opengpex/editor/core/types';

/**
 * Transaction lifecycle states.
 * - idle: created but not yet started
 * - active: in-progress, accepting update() calls
 * - committed: successfully finalized to Redux
 * - aborted: rolled back, volatile overrides cleared
 */
export type TransactionState = 'idle' | 'active' | 'committed' | 'aborted';

/** Fast-track transient key carrying the gesture-feedback declaration —
 * THE single copy of the key. Written only by declareFeedback below, cleared
 * by BOTH terminal transitions (commit/abort), and consumed by the entity
 * HUD's delta chip (widgets/affordances) through the shape-guarded reader in
 * this module. No raw literal anywhere else. */
export const GESTURE_FEEDBACK_TRANSIENT_KEY = 'gestureFeedback';

/**
 * Reads the gesture-feedback declaration carried by
 * GESTURE_FEEDBACK_TRANSIENT_KEY, or undefined when no gesture has declared
 * (or the payload is malformed — a throttled fast-track write must never
 * crash the 60Hz HUD tick). Returns the ORIGINAL stored reference — never a
 * clone — so consumers comparing identity across ticks keep working.
 */
export function gestureFeedbackOf(
  transient: Record<string, unknown> | undefined,
): InteractionGestureFeedback | undefined {
  const t = transient?.[GESTURE_FEEDBACK_TRANSIENT_KEY] as Partial<InteractionGestureFeedback> | undefined;
  if (!t
    || (t.kind !== 'translate' && t.kind !== 'rotate')
    || (t.target !== 'frame' && t.target !== 'layer')
    || (t.targetId !== undefined && typeof t.targetId !== 'string')
    || !t.origin
    || typeof t.origin.x !== 'number'
    || typeof t.origin.y !== 'number') return undefined;
  return t as InteractionGestureFeedback;
}

/**
 * InteractionTransaction: Interaction lifecycle manager
 * Encapsulates the underlying high-frequency fast/slow track separation states (Volatile / Redux) into a simple transaction model.
 *
 * State machine: idle → active → committed | aborted
 * - begin() transitions idle → active
 * - commit() transitions active → committed (idempotent: no-op if not active)
 * - abort() transitions active → aborted (rolls back volatile overrides)
 */
export class InteractionTransaction {
  private _state: TransactionState = 'idle';
  private activeFrameId: string | null = null;
  /** Whether begin() ran silently (no fold-window opened → commit must not close one). */
  private silent = false;

  // Track what was modified during this transaction
  private hasFrameUpdates = false;
  private hasLayerUpdates = false;

  /**
   * `decl.useIncreComp` — the gesture session's WRITER DECLARATION that its
   * updates redefine a vector source (brush stroke / marker shape). Declared
   * once here at open; the facade keeps it stable on the draft for the whole
   * gesture, and the engine's Incremental Compositing probe reads it instead
   * of sniffing payload field names. Omitted ⇒ plain landing patch (move
   * drags, slider streams, …) — the fast paths are never engaged for it.
   */
  constructor(private e: InteractionEvent, private decl?: { useIncreComp?: boolean }) {}

  /** Current transaction state */
  get state(): TransactionState { return this._state; }

  /** Whether the transaction is in active state (accepting updates) */
  get isActive(): boolean { return this._state === 'active'; }

  /**
   * Begin transaction: mark start of interaction
   * @param silent If true, does not trigger SIGNAL_COMMIT (no Undo Checkpoint, commonly used for pan/zoom)
   * @throws If called when not in 'idle' state
   */
  begin(silent: boolean = false) {
    if (this._state !== 'idle') {
      throw new Error(`[InteractionTransaction] Cannot begin() in state "${this._state}"`);
    }

    this._state = 'active';
    this.activeFrameId = this.e.activeFrame.id;
    this.hasFrameUpdates = false;
    this.hasLayerUpdates = false;
    this.silent = silent;

    // Triggers underlying SIGNAL_COMMIT to generate Undo record and sets interacting = true
    if (!silent) {
      this.e.actions.fast.signal(this.activeFrameId);
    } else {
      // If silent, manually set interacting = true to open fast-track
      this.e.actions.mutateVolatile((v: VolatileState) => { v.activeState.interacting = true; });
    }
    this.e.actions.setInteraction({ isInteracting: true });
  }

  /**
   * Update transaction intermediate state: write data to 60fps volatile track
   * Bypasses Redux completely to guarantee dragging performance.
   * No-op if transaction is not active (logs warning in dev).
   */
  update(props: Record<string, unknown>, type: 'layer' | 'frame' = 'layer', targetId?: string) {
    if (this._state !== 'active') {
      if (this._state !== 'idle') {
        // Only warn for post-terminal states (committed/aborted), not idle (which would be a programming error caught elsewhere)
        console.warn(`[InteractionTransaction] update() ignored in state "${this._state}"`);
      }
      return;
    }
    if (!this.activeFrameId) return;

    if (type === 'layer' && targetId) {
      this.hasLayerUpdates = true;
      this.e.actions.fast.overrideLayer(this.activeFrameId, targetId, props, {
        useIncreComp: this.decl?.useIncreComp,
      });
    } else if (type === 'frame') {
      this.hasFrameUpdates = true;
      this.e.actions.fast.overrideFrame(this.activeFrameId, props);
    }
  }

  /**
   * Declare this gesture's feedback for the system-level displacement label:
   * WHAT is being moved/rotated and its gesture-start reference. The shared
   * entity HUD's delta chip (widgets/affordances) reads the transient and renders one
   * delta chip; the write rides the volatile transient channel, and the
   * terminal transitions below clear it — a gesture that declares never
   * needs its own cleanup, and two gestures can never both declare (they
   * are exclusive by the single-active-handler dispatch).
   */
  declareFeedback(feedback: InteractionGestureFeedback): void {
    if (this._state !== 'active') return;
    this.e.actions.fast.setTransient(GESTURE_FEEDBACK_TRANSIENT_KEY, feedback);
  }

  /**
   * Commit transaction: commit final fast-track data to Redux main state (Slow Track)
   * Idempotent: calling commit() on an already committed/aborted transaction is a safe no-op.
   */
  commit() {
    if (this._state !== 'active') {
      // Idempotent: already committed or aborted — silently return
      if (this._state !== 'idle') {
      }
      return;
    }

    this._state = 'committed';
    this.e.actions.fast.setTransient(GESTURE_FEEDBACK_TRANSIENT_KEY, null);

    if (this.hasLayerUpdates) {
      this.e.actions.fast.commit(null, 'layers');
    }
    if (this.hasFrameUpdates) {
      this.e.actions.fast.commit(this.activeFrameId, 'frame');
    }

    // Close the fold window begin() opened. The landing dispatch above is
    // UNLEDGERED (BATCH_UPDATE_LAYER records no history step), so without
    // this boundary the gesture's own changes stayed pending above the
    // checkpoint and were folded into the NEXT unrelated boundary — a later
    // panel style command or slider release then co-reverted the move with
    // its own change in one undo. A non-silent gesture is therefore a
    // self-contained undo step: begin opens the fold window, commit closes
    // it. Uses history.commitCheckpoint (a plain SIGNAL_COMMIT dispatch)
    // deliberately: fast.signal would flip `interacting` back to true and
    // re-open the fast track this commit just closed. Silent transactions
    // (pan/zoom/stroke streams) never opened a window and must not close
    // one — their landing is either camera-only (excluded from history
    // diffs) or ledgered by the bake command that owns the boundary.
    if (!this.silent && this.activeFrameId) {
      this.e.actions.history.commitCheckpoint(this.activeFrameId);
    }

    this.e.actions.setInteraction({ isInteracting: false });
    // Gesture-lifecycle ownership: the landing primitives above are
    // flag-neutral, so this transaction closes the volatile `interacting`
    // flag itself. This MUST sit on the outermost trunk — never inside the
    // hasLayerUpdates/hasFrameUpdates branches above: a zero-delta click
    // (press+release without movement) runs neither branch, and skipping the
    // close here would leave begin()'s flag stuck true.
    this.e.actions.mutateVolatile((v: VolatileState) => { v.activeState.interacting = false; });
    this.activeFrameId = null;
  }

  /**
   * Abort transaction: roll back volatile state without writing to Redux.
   * Used when user cancels an interaction (e.g., Esc key) or an async operation fails.
   * Idempotent: calling abort() on an already committed/aborted transaction is a safe no-op.
   */
  abort() {
    if (this._state !== 'active') {
      // Idempotent: already committed or aborted — silently return
      return;
    }

    this._state = 'aborted';

    // Clear all volatile overrides (rolls back visual state to pre-interaction)
    this.e.actions.fast.reset();
    this.e.actions.fast.setTransient(GESTURE_FEEDBACK_TRANSIENT_KEY, null);
    this.e.actions.setInteraction({ isInteracting: false });
    // Same ownership as commit(): abort closes this transaction's volatile
    // flag explicitly.
    this.e.actions.mutateVolatile((v: VolatileState) => { v.activeState.interacting = false; });
    this.activeFrameId = null;
  }
}
