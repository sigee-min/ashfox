import { deepFreeze } from '../immutable';
import { WORLD_WATER_TUNING } from './waterTuning';

export type BlockTilePx = 16 | 32 | 64 | 128;
export type VillageDressingLevel = 'low' | 'medium' | 'high';

export interface AshfoxBlockSettings {
  readonly tilePx: BlockTilePx;
  readonly maxColors: number;
  readonly noiseStrength: number;
  readonly groundContrastMax: number;
  readonly normalStrength: number;
  readonly seamNormalStrength: number;
  readonly uvRotateGround: boolean;
}

export interface AshfoxWaterSettings {
  readonly flowSpeed: number;
  readonly clarity: number;
  readonly waveHeight: number;
  readonly refraction: number;
  readonly foamStrength: number;
  readonly causticsStrength: number;
  readonly godRayStrength: number;
  readonly underwaterClarity: number;
}

export interface AshfoxAuditSettings {
  readonly maxBlockColors: number;
  readonly maxConfettiRatio: number;
  readonly maxGroundLuminanceSpread: number;
  readonly maxTileNoiseRate: number;
}

export interface AshfoxVillageSettings {
  readonly dressing: VillageDressingLevel;
}

export interface AshfoxWorldSettings {
  readonly village: AshfoxVillageSettings;
  readonly floraDensity: number;
  readonly aoStrength: number;
}

export interface AshfoxSettings {
  readonly blocks: AshfoxBlockSettings;
  readonly water: AshfoxWaterSettings;
  readonly audit: AshfoxAuditSettings;
  readonly world: AshfoxWorldSettings;
}

export type DeepPartial<T> = {
  readonly [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K];
};

export type AshfoxSettingsOverride = DeepPartial<AshfoxSettings>;

/** Closed fail-fast error raised when an external or workspace settings layer is invalid. */
export class SettingsInputError extends Error {
  readonly code = 'settings.invalid' as const;
  readonly pointer: string;
  readonly expected: string;
  readonly actual: unknown;

  constructor(sourceLabel: string, pointer: string, expected: string, actual: unknown) {
    super(`${sourceLabel}${pointer}: expected ${expected}, received ${String(actual)}`);
    this.name = 'SettingsInputError';
    this.pointer = pointer;
    this.expected = expected;
    this.actual = actual;
  }
}

/** Ashfox built-in calm, eye-friendly defaults (developers may override via settings). */
export const DEFAULT_ASHFOX_SETTINGS: AshfoxSettings = deepFreeze({
  blocks: {
    tilePx: 128,
    maxColors: 6,
    noiseStrength: 0.25,
    groundContrastMax: 0.14,
    normalStrength: 0.35,
    seamNormalStrength: 0.6,
    uvRotateGround: true,
  },
  water: {
    flowSpeed: WORLD_WATER_TUNING.defaultFlowSpeed,
    clarity: WORLD_WATER_TUNING.defaultClarity,
    waveHeight: WORLD_WATER_TUNING.defaultWaveHeight,
    refraction: WORLD_WATER_TUNING.defaultRefraction,
    foamStrength: WORLD_WATER_TUNING.defaultFoamStrength,
    causticsStrength: WORLD_WATER_TUNING.defaultCausticsStrength,
    godRayStrength: WORLD_WATER_TUNING.defaultGodRayStrength,
    underwaterClarity: WORLD_WATER_TUNING.defaultUnderwaterClarity,
  },
  audit: {
    maxBlockColors: 6,
    maxConfettiRatio: 0.04,
    maxGroundLuminanceSpread: 1.55,
    maxTileNoiseRate: 0.14,
  },
  world: {
    village: {
      dressing: 'medium',
    },
    floraDensity: 1.0,
    aoStrength: 0.65,
  },
});
