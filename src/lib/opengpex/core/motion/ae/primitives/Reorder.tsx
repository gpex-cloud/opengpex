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

import React, { createContext, useCallback, useContext, useEffect, useId, useMemo, useState } from 'react';
import type { Axis } from '../core/geometry';
import type { TransitionSpec } from '../core/transitions';
import { useReorder } from './useReorder';

// ─── Scope context (aggregates active drag state across nested groups) ────────

interface ReorderScopeContextValue {
  setGroupActive: (groupId: string, active: boolean) => void;
  isAnyDragging: boolean;
}

const ReorderScopeContext = createContext<ReorderScopeContextValue | null>(null);

export interface ReorderScopeProps {
  children: React.ReactNode;
  /** Optional callback fired whenever the aggregated dragging state changes. */
  onActiveChange?: (isReordering: boolean) => void;
}

/**
 * Reorder.Scope — coordinates active drag state across one or more (optionally
 * nested) Reorder.Group instances without manual state lifting or effect glue.
 */
function ReorderScope({ children, onActiveChange }: ReorderScopeProps) {
  const [activeGroups, setActiveGroups] = useState<ReadonlySet<string>>(() => new Set());

  const setGroupActive = useCallback((groupId: string, active: boolean) => {
    setActiveGroups((prev) => {
      const has = prev.has(groupId);
      if (active === has) return prev;
      const next = new Set(prev);
      if (active) next.add(groupId);
      else next.delete(groupId);
      return next;
    });
  }, []);

  const isAnyDragging = activeGroups.size > 0;

  useEffect(() => {
    onActiveChange?.(isAnyDragging);
  }, [isAnyDragging, onActiveChange]);

  const value = useMemo<ReorderScopeContextValue>(
    () => ({ setGroupActive, isAnyDragging }),
    [setGroupActive, isAnyDragging],
  );

  return (
    <ReorderScopeContext.Provider value={value}>
      {children}
    </ReorderScopeContext.Provider>
  );
}

// ─── Group context (provides item registration and drag starter) ──────────────

interface ReorderGroupContextValue {
  activeDragId: string | null;
  isReordering: boolean;
  isScopeReordering: boolean;
  registerItem: (id: string) => (el: HTMLElement | null) => void;
  startDrag: (id: string, event: React.PointerEvent) => void;
}

const ReorderGroupContext = createContext<ReorderGroupContextValue | null>(null);

export interface ReorderGroupProps<TItem extends { id: string }> {
  items: readonly TItem[];
  axis?: Axis;
  thresholdPx?: number;
  resolveCollapsedSize?: (item: TItem, liveSize: number) => number;
  shiftTransition?: TransitionSpec;
  settleTransition?: TransitionSpec;
  onReorder: (nextItems: TItem[], movedId: string) => void;
  className?: string;
  children: React.ReactNode;
}

/**
 * Reorder.Group — declarative frozen-DOM reorder container backed by useReorder.
 */
function ReorderGroup<TItem extends { id: string }>({
  items,
  axis = 'y',
  thresholdPx,
  resolveCollapsedSize,
  shiftTransition,
  settleTransition,
  onReorder,
  className,
  children,
}: ReorderGroupProps<TItem>) {
  const scope = useContext(ReorderScopeContext);
  const groupId = useId();
  const controller = useReorder({
    items,
    axis,
    thresholdPx,
    resolveCollapsedSize,
    shiftTransition,
    settleTransition,
    onReorder,
  });

  useEffect(() => {
    scope?.setGroupActive(groupId, controller.isReordering);
  }, [scope, groupId, controller.isReordering]);

  useEffect(() => {
    return () => {
      scope?.setGroupActive(groupId, false);
    };
  }, [scope, groupId]);

  const contextValue = useMemo<ReorderGroupContextValue>(
    () => ({
      activeDragId: controller.activeDragId,
      isReordering: controller.isReordering,
      isScopeReordering: scope?.isAnyDragging ?? controller.isReordering,
      registerItem: controller.registerItem,
      startDrag: controller.startDrag,
    }),
    [
      controller.activeDragId,
      controller.isReordering,
      controller.registerItem,
      controller.startDrag,
      scope?.isAnyDragging,
    ],
  );

  return (
    <ReorderGroupContext.Provider value={contextValue}>
      <div className={className}>{children}</div>
    </ReorderGroupContext.Provider>
  );
}

// ─── Item ─────────────────────────────────────────────────────────────────────

export interface ReorderItemHandle {
  readonly isDragging: boolean;
  readonly isReordering: boolean;
  readonly isScopeReordering: boolean;
  readonly startDrag: (event: React.PointerEvent) => void;
}

export interface ReorderItemProps {
  id: string;
  className?: string;
  /** Optional class applied while this item is actively dragged. */
  draggingClassName?: string;
  children: React.ReactNode | ((handle: ReorderItemHandle) => React.ReactNode);
}

/**
 * Reorder.Item — registers a DOM node with its enclosing Reorder.Group and
 * supplies handle props (startDrag / isDragging / isScopeReordering) to its child.
 */
const ReorderItem = React.memo(function ReorderItem({
  id,
  className = '',
  draggingClassName = '',
  children,
}: ReorderItemProps) {
  const ctx = useContext(ReorderGroupContext);
  if (!ctx) {
    throw new Error('[AE.Reorder.Item] must be rendered inside <AE.Reorder.Group>.');
  }

  const isDragging = ctx.activeDragId === id;
  const startDrag = useCallback(
    (event: React.PointerEvent) => ctx.startDrag(id, event),
    [ctx, id],
  );
  const itemRef = useMemo(() => ctx.registerItem(id), [ctx, id]);

  const handle = useMemo<ReorderItemHandle>(
    () => ({
      isDragging,
      isReordering: ctx.isReordering,
      isScopeReordering: ctx.isScopeReordering,
      startDrag,
    }),
    [isDragging, ctx.isReordering, ctx.isScopeReordering, startDrag],
  );

  return (
    <div
      id={id}
      ref={itemRef}
      className={`${className} ${isDragging ? draggingClassName : ''}`.trim() || undefined}
    >
      {typeof children === 'function' ? children(handle) : children}
    </div>
  );
});

/** Read enclosing Reorder.Scope dragging state from any descendant. */
export function useReorderScopeActive(): boolean {
  return useContext(ReorderScopeContext)?.isAnyDragging ?? false;
}

/** Declarative compound API: `<AE.Reorder.Scope>`, `<AE.Reorder.Group>`, `<AE.Reorder.Item>`. */
export const Reorder = {
  Scope: ReorderScope,
  Group: ReorderGroup,
  Item: ReorderItem,
};
