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
import type { GradientCoverage } from '@opengpex/editor/core/types/models';
import FancyButton from '@opengpex/editor/widgets/FancyButton';
import Tooltip from '@opengpex/editor/widgets/Tooltip';
import { GradientOverlayAPI, type GradientCommitIntent, type GradientDrawState } from '../protocols';
import { synthesizePresetGradient } from '../gradient/preset';
import { LinearGradientIcon, RadialGradientIcon } from '../gradient/icons';
import { geometry } from '@opengpex/editor/core/geometry';

export function GradientArmRow({ armKey, commit, resolveGradient, inline = false, disabled = false }: {
  /** The consumer's match key for this row (category / instance id). */
  armKey: string;
  /** The consumer-owned write intent the gesture executes on release. */
  commit: GradientCommitIntent;
  /**
   * The carrier's committed gradient for THIS arm, if any. Its KIND keeps
   * the matching button engaged (highlighted); clicking the engaged button
   * REMOVES the gradient by running the consumer's command with
   * `gradient: undefined`.
   */
  resolveGradient?: () => GradientCoverage | undefined;
  /**
   * Retained for consumer call-site compatibility: all consumers now use
   * commit-on-create with consumer-owned overlay projection.
   */
  commitOnCreate?: boolean;
  /**
   * INLINE shape: renders ONLY the kind buttons (right-aligned cluster) with
   * no divider and no label — the host mounts this cluster inside its own row.
   */
  inline?: boolean;
  /**
   * The carrier entry does not exist yet (an unborn category): the cluster
   * still renders gray/inert so the entry point never pops in after the first
   * dial drag, and clicks are no-ops until the instance exists.
   */
  disabled?: boolean;
}) {
  const { activeFrame, activeLayer, state } = useEditorState();
  const { actions } = useEditorServices();
  const arm = state.getStateSignal<GradientDrawState | null>(
    GradientOverlayAPI.signals.gradientDraw,
    null,
  );

  const activeLayerId = activeLayer?.id;
  const rowArm = arm && arm.layerId === activeLayerId && arm.armKey === armKey ? arm : null;
  const committed = resolveGradient?.() ?? undefined;

  const armKind = (kind: 'linear' | 'radial') => {
    if (disabled) return;
    if (!activeFrame || !activeLayerId || !activeLayer) return;
    const preset = synthesizePresetGradient(kind, activeLayer, activeFrame, geometry);

    if (rowArm) {
      if (rowArm.kind === kind) {
        actions.executeCommand(commit.cmdUid, { ...commit.base, gradient: undefined });
        return;
      }
      actions.executeCommand(commit.cmdUid, { ...commit.base, gradient: preset });
      return;
    }

    if (committed?.kind === kind) {
      actions.executeCommand(commit.cmdUid, { ...commit.base, gradient: undefined });
      return;
    }

    actions.executeCommand(commit.cmdUid, { ...commit.base, gradient: preset });
  };

  const compact = inline ? 'w-5 h-5' : undefined;
  const kindIconSize = inline ? 12 : 16;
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
