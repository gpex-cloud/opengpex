/**
 * RetouchOverlay/commands.d.ts — Auto-generated type declarations
 *
 * Provides compile-time type safety for usePluginCommands<T>() and usePluginSignals<T>().
 * Generated from commands.ts and index signal declarations.
 *
 * DO NOT EDIT MANUALLY — run `pnpm gen-plugin-types` to regenerate.
 */

import type { CommandInstance, InteractionSignalValue } from '@opengpex/editor/core/types';

/** Type map for usePluginCommands<RetouchOverlayCommandsMap>() */
export interface RetouchOverlayCommandsMap {
  [key: string]: { execute: (payload: never) => unknown; readonly name: string; readonly shortcutLabel: string };
  cycleRetouchModeForwardCmd: CommandInstance;
  cycleRetouchModeBackwardCmd: CommandInstance;
}

/** Type map for usePluginSignals<RetouchOverlaySignalsMap>() */
export interface RetouchOverlaySignalsMap {
  [key: string]: { value: InteractionSignalValue; set: (val: InteractionSignalValue) => void };
  activeFilterInstanceSignal: {
    value: unknown;
    set: (val: unknown) => void;
  };
}
