/**
 * FiltersDrawer/commands.d.ts — Auto-generated type declarations
 *
 * Provides compile-time type safety for usePluginCommands<T>() and usePluginSignals<T>().
 * Generated from commands.ts and index signal declarations.
 *
 * DO NOT EDIT MANUALLY — run `pnpm gen-plugin-types` to regenerate.
 */

import type { CommandInstance, InteractionSignalValue, FilterCategory } from '@opengpex/editor/core/types';
import type { FilterGroupKey, FilterParamsPatch, ApplyFilterGradientPayload } from './protocols';

/** Type map for usePluginCommands<FiltersDrawerCommandsMap>() */
export interface FiltersDrawerCommandsMap {
  [key: string]: { execute: (payload: never) => unknown; readonly name: string; readonly shortcutLabel: string };
  setFilterGroupCmd: CommandInstance<{ group: FilterGroupKey }>;
  beginFilterEditCmd: CommandInstance;
  fastUpdateFilterCmd: CommandInstance<{ category: FilterCategory; params: FilterParamsPatch }>;
  commitFilterCmd: CommandInstance;
  resetFiltersCmd: CommandInstance;
  resetFilterGroupCmd: CommandInstance<{ layerId: string; categories: FilterCategory[] }>;
  applyFilterGradientCmd: CommandInstance<ApplyFilterGradientPayload>;
  previewFilterGradientCmd: CommandInstance<ApplyFilterGradientPayload>;
}

/** Type map for usePluginSignals<FiltersDrawerSignalsMap>() */
export interface FiltersDrawerSignalsMap {
  [key: string]: { value: InteractionSignalValue; set: (val: InteractionSignalValue) => void };
  activeFilterGroupSignal: {
    value: unknown;
    set: (val: unknown) => void;
  };
}
