/**
 * PresetsDrawer/commands.d.ts — Auto-generated type declarations
 *
 * Provides compile-time type safety for usePluginCommands<T>().
 * Generated from commands.ts command declarations.
 *
 * DO NOT EDIT MANUALLY — run `pnpm gen-plugin-types` to regenerate.
 */

import type { CommandInstance } from '@opengpex/editor/core/types';

/** Type map for usePluginCommands<PresetsDrawerCommandsMap>() */
export interface PresetsDrawerCommandsMap {
  [key: string]: { execute: (payload: never) => unknown; readonly name: string; readonly shortcutLabel: string };
  beginLookEditCmd: CommandInstance;
  applyLookCmd: CommandInstance<{ presetId: string; strength: number }>;
  updateLookCmd: CommandInstance<{ presetId: string; strength: number }>;
  resetLookCmd: CommandInstance;
}
