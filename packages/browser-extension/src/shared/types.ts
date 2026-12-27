import {
  DEFAULT_MATERIAL_CONFIG,
  DEFAULT_PHYSICS_CONFIG,
  FABRIC_PRESETS,
  type FabricPresetName,
} from '@web-curtain/engine';

export type InteractionPriority = 'curtain' | 'page';

export type CurtainStatus = 'off' | 'authorizing' | 'active' | 'error';

export interface ExtensionSettings {
  preset: FabricPresetName;
  interactionPriority: InteractionPriority;
  enableHoverWake: boolean;
  enableScrollRipple: boolean;
  windStrength: number;
  gravity: number;
  dailyRestoreStiffness: number;
  pokeStrength: number;
  shadingStrength: number;
  foldAoStrength: number;
  sheenStrength: number;
  opacity: number;
}

export interface TabCurtainState {
  status: CurtainStatus;
  error?: string;
  supported: boolean;
  viewportWidth?: number;
  viewportHeight?: number;
}

export type RuntimeMessage =
  | { type: 'CURTAIN_GET_STATUS' }
  | { type: 'CURTAIN_ENABLE'; settings: ExtensionSettings }
  | { type: 'CURTAIN_DISABLE' }
  | { type: 'CURTAIN_UPDATE_SETTINGS'; settings: ExtensionSettings }
  | { type: 'CURTAIN_TRIGGER_GUST'; strength?: number }
  | { type: 'CURTAIN_RESET_CLOTH' }
  | { type: 'CURTAIN_STATUS_CHANGED'; status: CurtainStatus; error?: string };

export function createSettingsForPreset(
  presetName: FabricPresetName,
  existing?: Partial<ExtensionSettings>,
): ExtensionSettings {
  const preset = FABRIC_PRESETS[presetName];
  const physics = { ...DEFAULT_PHYSICS_CONFIG, ...preset.physics };
  const material = { ...DEFAULT_MATERIAL_CONFIG, ...preset.material };

  return {
    preset: presetName,
    interactionPriority: existing?.interactionPriority ?? 'curtain',
    enableHoverWake: existing?.enableHoverWake ?? true,
    enableScrollRipple: existing?.enableScrollRipple ?? true,
    windStrength: physics.windStrength,
    gravity: physics.gravity,
    dailyRestoreStiffness: physics.dailyRestoreStiffness,
    pokeStrength: existing?.pokeStrength ?? 3.4,
    shadingStrength: material.shadingStrength,
    foldAoStrength: material.foldAoStrength,
    sheenStrength: material.sheenStrength,
    opacity: material.opacity,
  };
}

export const DEFAULT_EXTENSION_SETTINGS: ExtensionSettings = createSettingsForPreset('velvet');
