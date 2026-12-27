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

/**
 * GradientArmRow — the CONSUMER-AGNOSTIC arm row of the gradient gesture:
 * the Linear / Radial buttons a drawer mounts next to the entry its gradient
 * will confine (a grade panel's coverage band, a filter category's block).
 * Two shapes: the standalone row (hairline + "Gradient" label + buttons) and
 * the INLINE cluster (`inline`) the host composes inside its own row (the
 * filters blocks put it on the category-name line).
 *
 * Each button is the on/off switch for ITS kind of gradient on the carrier
 * entry, and the OFF click is the same for every consumer:
 *
 *  - ENGAGED (highlighted): the carrier's committed gradient is of this kind
 *    (`resolveGradient`), or an arm session over this kind is in flight. One
 *    click on an engaged button is the OFF toggle — it ends any armed session
 *    and REMOVES the committed gradient by executing the consumer's commit
 *    command with `gradient: undefined` (the consumer resolves its own
 *    carrier and strips the term; this row and the plugin never reach into
 *    carrier entry lists).
 *
 * The ON click depends on who owns the session lifecycle (`commitOnCreate`):
 *
 *  - `commitOnCreate` (consumers whose overlay lifetime is DERIVED from a
 *    lifecycle state of their own — the adjustment drawer's editing session):
 *    the click WRITES the synthesized preset geometry through the commit
 *    command right away and lets the consumer take it from there (enter its
 *    editing state, re-project the overlay). Nothing is ever armed here — an
 *    uncommitted draft never exists.
 *  - default (the gesture's lifetime IS the session — the filter rows): the
 *    click arms the HANDLE-EDIT gesture over the synthesized preset, so the
 *    overlay appears immediately; the stroke release commits and closes.
 */

import { useEditorState, useEditorServices } from '@opengpex/editor/core/context';
import type { EditorActions } from '@opengpex/editor/core/types';
import type { GradientCoverage } from '@opengpex/editor/core/types/models';
import { Check, Pencil } from 'lucide-react';
import FancyButton from '@opengpex/editor/widgets/FancyButton';
import Tooltip from '@opengpex/editor/widgets/Tooltip';
import { GradientOverlayAPI, type GradientCommitIntent, type GradientDrawState } from '../protocols';
import { synthesizePresetGradient } from '../gradient/preset';
import { LinearGradientIcon, RadialGradientIcon } from '../gradient/icons';
import { geometry } from '@opengpex/editor/core/geometry';

/**
 * Write (or clear) the gradient-draw arm signal — module-level so the
 * `nonce: Date.now()` stamp lives OUTSIDE the component's render scope (the
 * react-hooks impure-function rule; the row's own event handlers are the
 * callers, never the render body). Signal payloads cross the store as untyped
 * interaction values — the cast boundary is deliberate (readers re-cast the
 * other way).
 */
function setGradientDrawSignal(
  actions: EditorActions,
  payload: Omit<GradientDrawState, 'nonce'> | null,
): void {
  actions.setStateSignal(
    GradientOverlayAPI.signals.gradientDraw,
    payload === null ? null : { ...payload, nonce: Date.now() },
  );
}

export function GradientArmRow({ armKey, commit, resolveGradient, commitOnCreate, sessionExit, inline = false, disabled = false, onArm, onDisarm }: {
  /** The consumer's match key for this row (category / instance id). */
  armKey: string;
  /** The consumer-owned write intent the gesture executes on release. */
  commit: GradientCommitIntent;
  /**
   * The carrier's committed gradient for THIS arm, if any. Its KIND keeps
   * the matching button engaged (highlighted); clicking the engaged button
   * while NO session is in flight REMOVES the gradient (the consumer's
   * command runs with `gradient: undefined`) — the delete entry. While a
   * session IS in flight the same click is a no-op (exiting is the session
   * exit control's job, never a delete adjacent to it).
   */
  resolveGradient?: () => GradientCoverage | undefined;
  /**
   * ON-click routing for consumers that own the overlay's lifetime through
   * their own lifecycle state (the adjustment drawer's editing session): the
   * click writes the synthesized preset through the commit COMMAND and the
   * consumer enters its editing state, re-projecting the overlay from it —
   * the row never arms a session itself. Default (absent) = the row owns a
   * STICKY session: create writes the preset and arms; releases commit
   * without closing; the session-exit chip re-enters over the committed
   * gradient.
   */
  commitOnCreate?: boolean;
  /**
   * Renders the session-exit chip after the kind buttons — for consumers
   * whose sessions are armed here (no projection above them). The chip is
   * the session's on/off toggle: enabled while a session is in flight
   * (click = end it, the committed gradient stays) or while a committed
   * gradient exists with no session (click = re-enter the handles); gray
   * when there is nothing to show. Consumers whose overlay visibility is
   * derived from their own lifecycle state leave it off — their exit lives
   * in that state's owner.
   */
  sessionExit?: boolean;
  /**
   * INLINE shape: renders ONLY the kind buttons + session chip (right-aligned
   * cluster) with no divider and no label — the host mounts this cluster
   * inside its own row (the filters blocks put it on the category-name line,
   * beside the filter name). Default (absent) = the full standalone row
   * (hairline divider + "Gradient" label + buttons).
   */
  inline?: boolean;
  /**
   * The carrier entry does not exist yet (an unborn category): the cluster
   * still renders — gray/inert — so the entry point never pops in after the
   * first dial drag, but nothing is armed or written until the instance is
   * born by its own dial.
   */
  disabled?: boolean;
  /**
   * Invoked SYNCHRONOUSLY right after this row arms a session (create /
   * re-enter — not on a kind switch, which continues the session). The
   * consumer ends competing sessions of its own here: doing it inside the
   * arm handler keeps both writes in ONE store commit, so no effect anywhere
   * can observe the half-state and race the session back (the
   * mutual-exclusion ordering bug this replaces).
   */
  onArm?: () => void;
  /** Optional callback fired synchronously when this row explicitly exits its session. */
  onDisarm?: () => void;
}) {
  const { activeFrame, activeLayer, state } = useEditorState();
  const { actions } = useEditorServices();
  const arm = state.getStateSignal<GradientDrawState | null>(
    GradientOverlayAPI.signals.gradientDraw,
    null,
  );

  const activeLayerId = activeLayer?.id;
  const rowArm = arm && arm.layerId === activeLayerId && arm.armKey === armKey ? arm : null;
  // The carrier's committed gradient — read ONCE per render and reused for
  // both the persistent engagement and the toggle-off decision (the closure
  // reads store-backed data; the useEditorState subscription re-renders the
  // row when it changes, so the highlight follows every commit and removal).
  const committed = resolveGradient?.() ?? undefined;
  // The session chip's shape: BACK while a session is in flight (click =
  // exit), PENCIL while a committed gradient sits idle (click = enter the
  // editing session over it), and OFF when neither exists (gray/disabled —
  // nothing to enter and nothing to exit).
  const chipMode = rowArm ? 'exit' : committed ? 'enter' : 'off';

  const armKind = (kind: 'linear' | 'radial') => {
    if (disabled) return;
    if (!activeFrame || !activeLayerId || !activeLayer) return;
    const preset = synthesizePresetGradient(kind, activeLayer, activeFrame, geometry);

    // SESSION IN FLIGHT: another kind SWITCHES — the new kind's preset is
    // written through the consumer's command (a committed gradient of the old
    // kind is replaced — the re-scope) and the sticky session follows onto
    // the new geometry. The SAME kind click REMOVES the gradient (filters
    // ruling 2026-12-26): the term strips through the consumer's command and
    // the session closes with it — nothing is left to adjust. For
    // create-by-commit consumers (the adjustment drawer) the session is
    // projection-owned and their delete lives on the idle-committed click,
    // so the button stays inert here.
    if (rowArm) {
      if (rowArm.kind === kind) {
        actions.executeCommand(commit.cmdUid, { ...commit.base, gradient: undefined });
        if (!commitOnCreate) {
          setGradientDrawSignal(actions, null);
          onDisarm?.();
        }
        return;
      }
      actions.executeCommand(commit.cmdUid, { ...commit.base, gradient: preset });
      if (commitOnCreate) {
        // The consumer's command ran the write AND its editing state takes
        // over (the projection re-arms the session from it) — nothing to arm
        // here.
        return;
      }
      setGradientDrawSignal(actions, {
        kind,
        mode: 'edit',
        layerId: activeLayerId,
        armKey,
        editGradient: preset,
        preset: true,
        sticky: true,
        commit,
      });
      return;
    }

    // IDLE + committed of THIS kind → the OFF toggle (ruling 2026-12-26):
    // delete the term through the consumer's own command. An armed session
    // never reaches this branch, so the delete cannot fire mid-adjustment;
    // re-entering the handles lives on the session-exit chip.
    if (committed?.kind === kind) {
      actions.executeCommand(commit.cmdUid, { ...commit.base, gradient: undefined });
      return;
    }

    // IDLE + LOW → create: write the preset geometry right away (no
    // uncommitted draft ever exists) and enter the session over it.
    actions.executeCommand(commit.cmdUid, { ...commit.base, gradient: preset });
    if (commitOnCreate) return;
    setGradientDrawSignal(actions, {
      kind,
      mode: 'edit',
      layerId: activeLayerId,
      armKey,
      editGradient: preset,
      preset: true,
      sticky: true,
      commit,
    });
    onArm?.();
  };

  // The controls cluster — shared by both shapes below (kind buttons, then
  // the session chip when the consumer opts in). The INLINE shape runs the
  // buttons compact (20px chips, 12px glyphs) so they sit beside the filter
  // name without outweighing it; the standalone row keeps the full xs size.
  const compact = inline ? 'w-5 h-5' : undefined;
  const kindIconSize = inline ? 12 : 16;
  const chipIconSize = inline ? 12 : 14;
  const controls = (
    <>
      {(['linear', 'radial'] as const).map((kind) => {
        const engaged = rowArm?.kind === kind || committed?.kind === kind;
        return (
          <Tooltip
            key={kind}
            content={kind === 'linear' ? 'Linear Gradient' : 'Radial Gradient'}
            align="end"
            display="inline-flex"
          >
            {/* Wrap Tooltip explicitly instead of passing title to
                FancyButton, which mirrors className onto its outer square
                Tooltip wrapper and would paint a box behind the pill. */}
            <FancyButton
              onClick={() => armKind(kind)}
              disabled={disabled}
              variant={engaged ? "cyan" : "ghost"}
              subtle={true}
              size="xs"
              iconOnly={true}
              className={[
                engaged
                  ? 'bg-cyan-100 text-cyan-700 border-cyan-300 hover:bg-cyan-200/80 dark:bg-cyan-500/25 dark:text-cyan-300 dark:border-cyan-400/50 dark:hover:bg-cyan-500/35'
                  : undefined,
                compact,
              ]
                .filter(Boolean)
                .join(' ')}
            >
              {kind === 'linear' ? <LinearGradientIcon size={kindIconSize} /> : <RadialGradientIcon size={kindIconSize} />}
            </FancyButton>
          </Tooltip>
        );
      })}
      {sessionExit && (
        <Tooltip
          content={chipMode === 'exit' ? 'Finish — the gradient stays as committed' : chipMode === 'enter' ? 'Adjust this gradient on the canvas' : 'No gradient yet'}
          align="end"
          display="inline-flex"
        >
          {/* The session chip (consumer-owned sessions only), shaped by
              its verb: BACK while a session is in flight (click = end it,
              the committed gradient stays), PENCIL while a committed
              gradient sits idle (click = enter the editing session over
              it), gray/disabled when neither exists. */}
          <FancyButton
            onClick={() => {
              if (!activeLayerId) return;
              if (rowArm) {
                setGradientDrawSignal(actions, null);
                onDisarm?.();
                return;
              }
              if (committed) {
                setGradientDrawSignal(actions, {
                  kind: committed.kind,
                  mode: 'edit',
                  layerId: activeLayerId,
                  armKey,
                  editGradient: committed,
                  preset: true,
                  sticky: true,
                  commit,
                });
                onArm?.();
              }
            }}
            disabled={disabled || chipMode === 'off'}
            variant="ghost"
            subtle={true}
            size="xs"
            iconOnly={true}
            className={[
              chipMode === 'exit' ? 'bg-zinc-200/70 text-zinc-700 border-zinc-300 dark:bg-white/15 dark:text-zinc-200 dark:border-white/25' : undefined,
              compact,
            ]
              .filter(Boolean)
              .join(' ')}
          >
            {chipMode === 'exit' ? <Check size={chipIconSize} /> : <Pencil size={chipIconSize} />}
          </FancyButton>
        </Tooltip>
      )}
    </>
  );

  if (inline) {
    return <div className="flex items-center gap-1">{controls}</div>;
  }

  return (
    // The standalone row under a hairline (the row's own separator from the
    // slider block above — the FiltersDrawer blocks' exact divider treatment,
    // themed token + top padding): the label left, the controls right.
    <div className="flex flex-col gap-1 pt-2">
      <div className="border-t border-[var(--border-subtle)]/70 dark:border-white/[0.06]" />
      <div className="flex items-center justify-between">
        <span
          className="text-[9px] leading-none font-bold text-[var(--text-muted)] uppercase tracking-tight"
          title="Arm a gradient overlay on the canvas to confine this entry's effect along it."
        >
          Gradient
        </span>
        <div className="flex items-center gap-1">{controls}</div>
      </div>
    </div>
  );
}
