/**
 * AdjustmentDrawer/commands.d.ts — Auto-generated type declarations
 *
 * Provides compile-time type safety for usePluginCommands<T>() and usePluginSignals<T>().
 * Generated from commands.ts and index signal declarations.
 *
 * DO NOT EDIT MANUALLY — run `pnpm gen-plugin-types` to regenerate.
 */

import type { CommandInstance, InteractionSignalValue, CurvePoints } from '@opengpex/editor/core/types';
import type { GradingTool, CurveChannel, LevelsPatch, ChannelMixPatch, ChannelMixPresetId, AdjustmentsPatch, ColorBalancePatch, HslBandWritePayload, HslBandFastPayload, ApplyGradientPayload } from './protocols';

/** Type map for usePluginCommands<AdjustmentDrawerCommandsMap>() */
export interface AdjustmentDrawerCommandsMap {
  [key: string]: { execute: (payload: never) => unknown; readonly name: string; readonly shortcutLabel: string };
  setGradingToolCmd: CommandInstance<{ tool: GradingTool }>;
  openBasicCmd: CommandInstance;
  openCurvesCmd: CommandInstance;
  openLevelsCmd: CommandInstance;
  openColorBalanceCmd: CommandInstance;
  openMixerCmd: CommandInstance;
  openHslCmd: CommandInstance;
  resetAllGradingCmd: CommandInstance;
  resetActivePanelCmd: CommandInstance;
  beginCurvesEditCmd: CommandInstance;
  updateChannelCurveCmd: CommandInstance<{ channel: CurveChannel; points: CurvePoints }>;
  addCurvePointCmd: CommandInstance<{ channel: CurveChannel; x: number; y: number }>;
  removeCurvePointCmd: CommandInstance<{ channel: CurveChannel; index: number }>;
  beginLevelsEditCmd: CommandInstance;
  updateLevelsCmd: CommandInstance<{ patch: LevelsPatch }>;
  autoLevelsCmd: CommandInstance<{ inputBlack: number; inputWhite: number }>;
  beginChannelMixEditCmd: CommandInstance;
  updateChannelMixCmd: CommandInstance<{ patch: ChannelMixPatch }>;
  applyChannelMixPresetCmd: CommandInstance<{ presetId: ChannelMixPresetId }>;
  beginAdjustmentsEditCmd: CommandInstance;
  updateAdjustmentsCmd: CommandInstance<{ patch: AdjustmentsPatch; clipFeather?: number }>;
  fastUpdateAdjustmentsCmd: CommandInstance<{ patch: AdjustmentsPatch; exact?: boolean; clipFeather?: number }>;
  commitAdjustmentsCmd: CommandInstance;
  fastUpdateEdgeFeatherCmd: CommandInstance<{ radius: number; exact?: boolean; hole?: 'match' | 'clear' | 'none' }>;
  commitEdgeFeatherCmd: CommandInstance;
  setEdgeFeatherCmd: CommandInstance<{ radius: number; cascade?: boolean; hole?: 'match' | 'clear' | 'none'; holeOnly?: boolean }>;
  beginColorBalanceEditCmd: CommandInstance;
  updateColorBalanceCmd: CommandInstance<{ patch: ColorBalancePatch }>;
  beginHslBandsEditCmd: CommandInstance;
  updateHslBandsCmd: CommandInstance<HslBandWritePayload>;
  fastUpdateHslBandsCmd: CommandInstance<HslBandFastPayload>;
  applyGradePresetCmd: CommandInstance<{ presetId: string; strength: number }>;
  updateGradePresetCmd: CommandInstance<{ presetId: string; strength: number }>;
  openSettingsCmd: CommandInstance;
  openAdjustMaskPanelCmd: CommandInstance<{ layerId: string; maskId: string }>;
  applyGradientCmd: CommandInstance<ApplyGradientPayload, string | null>;
  previewGradientCmd: CommandInstance<ApplyGradientPayload, void>;
}

/** Type map for usePluginSignals<AdjustmentDrawerSignalsMap>() */
export interface AdjustmentDrawerSignalsMap {
  [key: string]: { value: InteractionSignalValue; set: (val: InteractionSignalValue) => void };
  activeGradingToolSignal: {
    value: unknown;
    set: (val: unknown) => void;
  };
  hslTatSignal: {
    value: unknown;
    set: (val: unknown) => void;
  };
}
