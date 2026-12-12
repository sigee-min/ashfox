import type { AshfoxExpr, AshfoxNamedBlock } from '../program/syntax/blockAst';
import { assertClosedChoice } from '../program/syntax/blockLowering';
import {
  WATER_FOAM_STYLES,
  WATER_PRESET_IDS,
  type WaterFoamStyle,
  type WaterPresetId,
} from '../../../../../packages/library/sdk/spec/water';
import type { WorldWaterBodyOverrideSpec, WorldWaterOverrideSpec } from './contract';
import { collectWorldProps, failWorld, readIdent, readNum } from './parseSpec';

const WATER_KEYS = new Set([
  'preset',
  'clarity',
  'refraction_strength',
  'caustic_strength',
  'foam_style',
  'foam_strength',
  'foam_band_width_m',
  'foam_persistence_s',
  'wave_scale',
  'choppiness',
  'flow_speed_scale',
  'ggx_roughness',
  'min_surface_alpha',
]);

const readUnit01 = (expr: AshfoxExpr, key: string, file: string): number => {
  const val = readNum(expr, file);
  if (!Number.isFinite(val) || val < 0 || val > 1) {
    return failWorld(file, expr.span, `${key} in [0, 1]`, String(val));
  }
  return val;
};

const readNonNeg = (expr: AshfoxExpr, key: string, file: string): number => {
  const val = readNum(expr, file);
  if (!Number.isFinite(val) || val < 0) {
    return failWorld(file, expr.span, `${key} >= 0`, String(val));
  }
  return val;
};

const readPreset = (expr: AshfoxExpr, file: string): WaterPresetId =>
  assertClosedChoice(
    readIdent(expr, file, 'water preset'),
    WATER_PRESET_IDS,
    file,
    expr.span,
    'water preset',
    failWorld,
  );

const readFoamStyle = (expr: AshfoxExpr, file: string): WaterFoamStyle =>
  assertClosedChoice(
    readIdent(expr, file, 'water foam_style'),
    WATER_FOAM_STYLES,
    file,
    expr.span,
    'water foam_style',
    failWorld,
  );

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
  const { exprs } = collectWorldProps(stmt.block, file, WATER_KEYS);
  const preset = exprs.get('preset');
  const clarity = exprs.get('clarity');
  const refraction = exprs.get('refraction_strength');
  const caustic = exprs.get('caustic_strength');
  const foamStyle = exprs.get('foam_style');
  const foamStrength = exprs.get('foam_strength');
  const foamBand = exprs.get('foam_band_width_m');
  const foamPersist = exprs.get('foam_persistence_s');
  const waveScale = exprs.get('wave_scale');
  const choppiness = exprs.get('choppiness');
  const flowSpeed = exprs.get('flow_speed_scale');
  const ggxRoughness = exprs.get('ggx_roughness');
  const minAlpha = exprs.get('min_surface_alpha');
  return {
    ...(preset ? { preset: readPreset(preset, file) } : {}),
    ...(clarity ? { clarity: readUnit01(clarity, 'clarity', file) } : {}),
    ...(refraction
      ? { refractionStrength: readNonNeg(refraction, 'refraction_strength', file) }
      : {}),
    ...(caustic ? { causticStrength: readNonNeg(caustic, 'caustic_strength', file) } : {}),
    ...(foamStyle ? { foamStyle: readFoamStyle(foamStyle, file) } : {}),
    ...(foamStrength ? { foamStrength: readNonNeg(foamStrength, 'foam_strength', file) } : {}),
    ...(foamBand ? { foamBandWidthM: readNonNeg(foamBand, 'foam_band_width_m', file) } : {}),
    ...(foamPersist
      ? { foamPersistenceS: readNonNeg(foamPersist, 'foam_persistence_s', file) }
      : {}),
    ...(waveScale ? { waveScale: readNonNeg(waveScale, 'wave_scale', file) } : {}),
    ...(choppiness ? { choppiness: readNonNeg(choppiness, 'choppiness', file) } : {}),
    ...(flowSpeed ? { flowSpeedScale: readNonNeg(flowSpeed, 'flow_speed_scale', file) } : {}),
    ...(ggxRoughness ? { ggxRoughness: readUnit01(ggxRoughness, 'ggx_roughness', file) } : {}),
    ...(minAlpha ? { minSurfaceAlpha: readUnit01(minAlpha, 'min_surface_alpha', file) } : {}),
    span: stmt.span,
  };
};
