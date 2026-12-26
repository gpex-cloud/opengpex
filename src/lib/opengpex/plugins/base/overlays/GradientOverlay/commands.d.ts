/**
 * GradientOverlay/commands.d.ts — Auto-generated type declarations
 *
 * Provides compile-time type safety for usePluginCommands<T>() and usePluginSignals<T>().
 * Generated from commands.ts and index signal declarations.
 *
 * DO NOT EDIT MANUALLY — run `pnpm gen-plugin-types` to regenerate.
 */

import type { InteractionSignalValue } from '@opengpex/editor/core/types';


/** Type map for usePluginSignals<GradientOverlaySignalsMap>() */
export interface GradientOverlaySignalsMap {
  [key: string]: { value: InteractionSignalValue; set: (val: InteractionSignalValue) => void };
  gradientDrawSignal: {
    value: unknown;
    set: (val: unknown) => void;
  };
  gradientCommittedSignal: {
    value: unknown;
    set: (val: unknown) => void;
  };
}
