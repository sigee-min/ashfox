import { deepFreeze } from '../immutable';
import type { SurfaceTilePx } from '../../../../packages/library/sdk/spec/surface';
import { WORLD_WATER_DEFAULT_SETTINGS } from '../../../../packages/library/sdk/spec/water';

export type BlockTilePx = 16 | 32 | 64 | 128;
export type TerrainTilePx = SurfaceTilePx;
export const WORLD_VILLAGE_DRESSINGS = ['low', 'medium', 'high'] as const;
export type VillageDressingLevel = (typeof WORLD_VILLAGE_DRESSINGS)[number];

export interface AshfoxBlockSettings {
  readonly tilePx: BlockTilePx;
  readonly maxColors: number;
  readonly noiseStrength: number;
  readonly groundContrastMax: number;
  readonly normalStrength: number;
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

interface AshfoxVillageSettings {
  readonly prop_density: number;
}

export interface AshfoxWorldSettings {
  readonly village: AshfoxVillageSettings;
  readonly floraDensity: number;
  readonly aoStrength: number;
  readonly terrainTilePx: TerrainTilePx;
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

/** Formats any diagnostic value without invoking user-supplied conversion methods. */
export const formatDiagnosticValue = (value: unknown): string => {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
    return String(value);
  }
  if (typeof value === 'function') return '[function]';
  try {
    return Array.isArray(value) ? '[array]' : '[object]';
  } catch {
    return '[object]';
  }
};

/** Closed fail-fast error raised when an external or workspace settings layer is invalid. */
export class SettingsInputError extends Error {
  readonly code = 'settings.invalid' as const;
  readonly pointer: string;
  readonly expected: string;
  readonly actual: unknown;

  constructor(sourceLabel: string, pointer: string, expected: string, actual: unknown) {
    super(
      `${sourceLabel}${pointer}: expected ${expected}, received ${formatDiagnosticValue(actual)}`,
    );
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
  },
  water: { ...WORLD_WATER_DEFAULT_SETTINGS },
  audit: {
    maxBlockColors: 6,
    maxConfettiRatio: 0.04,
    maxGroundLuminanceSpread: 1.55,
    maxTileNoiseRate: 0.14,
  },
  world: {
    village: {
      prop_density: 1,
    },
    floraDensity: 1.0,
    aoStrength: 0.65,
    terrainTilePx: 256,
  },
});
