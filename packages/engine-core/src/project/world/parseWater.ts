import { worldFields } from '../../../../library/sdk/language/world';
import type { AshfoxNamedBlock } from '../program/syntax/blockAst';
import { WATER_FOAM_STYLES } from '../../../../../packages/library/sdk/spec/water';
import type { WorldWaterBodyOverrideSpec, WorldWaterOverrideSpec } from './contract';
import { readWorldBlock, readEnum, readIdent, readNonNeg, readRange } from './parseSpec';
import { failWorld } from './failure';

/** Mutable draft accumulator for world-level and per-body `water` blocks. */
export interface WorldWaterDraft {
  world: WorldWaterOverrideSpec | null;
  readonly bodies: WorldWaterBodyOverrideSpec[];
  readonly names: Set<string>;
}

/** Creates an empty water override draft for `parseWorldSource`. */
export const createWaterDraft = (): WorldWaterDraft => ({
  world: null,
  bodies: [],
  names: new Set(),
});

/** Serializes parsed world/body water overrides into optional `WorldSourceUnit` fields. */
export const waterSourceFields = (
  draft: WorldWaterDraft,
): {
  readonly water?: WorldWaterOverrideSpec;
  readonly waterBodies?: readonly WorldWaterBodyOverrideSpec[];
} => ({
  ...(draft.world ? { water: draft.world } : {}),
  ...(draft.bodies.length > 0 ? { waterBodies: draft.bodies } : {}),
});

/** Applies one `water { ... }` or `water <id> { ... }` block into a world draft. */
export const applyWaterBlock = (
  stmt: AshfoxNamedBlock,
  draft: WorldWaterDraft,
  file: string,
): void => {
  if (stmt.name) {
    if (draft.names.has(stmt.name)) {
      failWorld(file, stmt.span, 'unique water body override', stmt.name);
    }
    draft.names.add(stmt.name);
    draft.bodies.push({ bodyId: stmt.name, ...parseWaterBlock(stmt, file) });
    return;
  }
  if (draft.world) failWorld(file, stmt.span, 'single water block', 'duplicate');
  draft.world = parseWaterBlock(stmt, file);
};

const parseWaterBlock = (stmt: AshfoxNamedBlock, file: string): WorldWaterOverrideSpec => {
  const { exprs } = readWorldBlock(stmt.block, file, worldFields.water);
  const out: { -readonly [K in keyof WorldWaterOverrideSpec]: WorldWaterOverrideSpec[K] } = {
    span: stmt.span,
  };
  const preset = exprs.get('preset');
  if (preset) out.preset = readIdent(preset, file, 'water preset');
  const foamStyle = exprs.get('foam_style');
  if (foamStyle) out.foamStyle = readEnum(foamStyle, WATER_FOAM_STYLES, file, 'water foam_style');
  for (const [key, prop] of [
    ['clarity', 'clarity'],
    ['ggx_roughness', 'ggxRoughness'],
    ['min_surface_alpha', 'minSurfaceAlpha'],
  ] as const) {
    const expr = exprs.get(key);
    if (expr) out[prop] = readRange(expr, file, key, 0, 1);
  }
  for (const [key, prop] of [
    ['refraction_strength', 'refractionStrength'],
    ['caustic_strength', 'causticStrength'],
    ['foam_strength', 'foamStrength'],
    ['foam_band_width_m', 'foamBandWidthM'],
    ['foam_persistence_s', 'foamPersistenceS'],
  ] as const) {
    const expr = exprs.get(key);
    if (expr) out[prop] = readNonNeg(expr, file, key);
  }
  for (const [key, prop, min, max] of [
    ['wave_length_m', 'waveLengthM', 0.1, 1000],
    ['wave_amplitude_m', 'waveAmplitudeM', 0, 3],
    ['wave_steepness', 'waveSteepness', 0, 1],
    ['ripple_slope', 'rippleSlope', 0, 1],
    ['flow_speed_m_s', 'flowSpeedMps', 0, 10],
  ] as const) {
    const expr = exprs.get(key);
    if (expr) out[prop] = readRange(expr, file, key, min, max);
  }
  return out;
};
