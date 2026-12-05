import { deepFreeze } from '../immutable';
import {
  DEFAULT_ASHFOX_SETTINGS,
  SettingsInputError,
  type AshfoxAuditSettings,
  type AshfoxBlockSettings,
  type AshfoxSettings,
  type AshfoxSettingsOverride,
  type AshfoxVillageSettings,
  type AshfoxWaterSettings,
  type AshfoxWorldSettings,
  type BlockTilePx,
  type VillageDressingLevel,
} from './contract';

type FieldValidator<T> = (val: unknown, sourceLabel: string, pointer: string) => T;

const fail = (sourceLabel: string, pointer: string, expected: string, actual: unknown): never => {
  throw new SettingsInputError(sourceLabel, pointer, expected, actual);
};

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const numberField =
  (min: number, max: number, integer = false): FieldValidator<number> =>
  (val, src, ptr) => {
    const ok =
      typeof val === 'number' &&
      Number.isFinite(val) &&
      (!integer || Number.isInteger(val)) &&
      val >= min &&
      val <= max;
    return ok
      ? (val as number)
      : fail(src, ptr, `${integer ? 'integer' : 'number'} in [${min}, ${max}]`, val);
  };

const boolField: FieldValidator<boolean> = (val, src, ptr) =>
  typeof val === 'boolean' ? val : fail(src, ptr, 'boolean', val);

const enumField =
  <T extends string | number>(allowed: readonly T[], label: string): FieldValidator<T> =>
  (val, src, ptr) =>
    allowed.includes(val as T) ? (val as T) : fail(src, ptr, label, val);

type SectionSchema<T extends object> = {
  readonly [K in keyof T]: FieldValidator<T[K]>;
};

const BLOCKS_SCHEMA: SectionSchema<AshfoxBlockSettings> = {
  tilePx: enumField<BlockTilePx>([16, 32, 64, 128], '16 | 32 | 64 | 128'),
  maxColors: numberField(2, 32, true),
  noiseStrength: numberField(0, 1),
  groundContrastMax: numberField(0.02, 0.5),
  normalStrength: numberField(0, 4),
  seamNormalStrength: numberField(0, 4),
  uvRotateGround: boolField,
};

const WATER_SCHEMA: SectionSchema<AshfoxWaterSettings> = {
  flowSpeed: numberField(0, 10),
  clarity: numberField(0, 1),
  waveHeight: numberField(0, 3),
  refraction: numberField(0, 2),
  foamStrength: numberField(0, 2),
  causticsStrength: numberField(0, 2),
  godRayStrength: numberField(0, 2),
  underwaterClarity: numberField(0, 1),
};

const AUDIT_SCHEMA: SectionSchema<AshfoxAuditSettings> = {
  maxBlockColors: numberField(2, 32, true),
  maxConfettiRatio: numberField(0, 1),
  maxGroundLuminanceSpread: numberField(1.0, 5.0),
  maxTileNoiseRate: numberField(0, 1),
};

const VILLAGE_SCHEMA: SectionSchema<AshfoxVillageSettings> = {
  dressing: enumField<VillageDressingLevel>(['low', 'medium', 'high'], 'low | medium | high'),
};

const WORLD_FLORA_DENSITY = numberField(0, 2);
const WORLD_AO_STRENGTH = numberField(0, 1);

const validateWorldSection = (
  raw: unknown,
  sourceLabel: string,
): AshfoxSettingsOverride['world'] => {
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw)) return fail(sourceLabel, '/world', 'settings object', raw);
  for (const key of Object.keys(raw)) {
    if (key !== 'village' && key !== 'floraDensity' && key !== 'aoStrength') {
      return fail(
        sourceLabel,
        `/world/${key}`,
        'known key (village, floraDensity, aoStrength)',
        key,
      );
    }
  }
  const village = validateSection(raw.village, VILLAGE_SCHEMA, sourceLabel, '/world/village');
  const floraDensity =
    raw.floraDensity !== undefined
      ? WORLD_FLORA_DENSITY(raw.floraDensity, sourceLabel, '/world/floraDensity')
      : undefined;
  const aoStrength =
    raw.aoStrength !== undefined
      ? WORLD_AO_STRENGTH(raw.aoStrength, sourceLabel, '/world/aoStrength')
      : undefined;
  return {
    ...(village ? { village } : {}),
    ...(floraDensity !== undefined ? { floraDensity } : {}),
    ...(aoStrength !== undefined ? { aoStrength } : {}),
  };
};

const validateSection = <T extends object>(
  raw: unknown,
  schema: SectionSchema<T>,
  sourceLabel: string,
  sectionPtr: string,
): Partial<T> | undefined => {
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw)) return fail(sourceLabel, sectionPtr, 'settings object', raw);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(raw)) {
    if (!Object.hasOwn(schema, key)) {
      return fail(
        sourceLabel,
        `${sectionPtr}/${key}`,
        `known key (${Object.keys(schema).join(', ')})`,
        key,
      );
    }
    const val = raw[key];
    if (val === undefined) continue;
    const validator = schema[key as keyof T];
    out[key] = validator(val, sourceLabel, `${sectionPtr}/${key}`);
  }
  return out as Partial<T>;
};

/** Validates a partial `AshfoxSettings` layer against the closed settings schema. */
export const validateSettingsLayer = (
  raw: unknown,
  sourceLabel = 'settings',
): AshfoxSettingsOverride => {
  if (raw === undefined) return {};
  if (!isPlainRecord(raw)) return fail(sourceLabel, '', 'settings object', raw);
  const allowed = ['blocks', 'water', 'audit', 'world'] as const;
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key as (typeof allowed)[number])) {
      return fail(sourceLabel, `/${key}`, `one of (${allowed.join(', ')})`, key);
    }
  }
  const blocks = validateSection(raw.blocks, BLOCKS_SCHEMA, sourceLabel, '/blocks');
  const water = validateSection(raw.water, WATER_SCHEMA, sourceLabel, '/water');
  const audit = validateSection(raw.audit, AUDIT_SCHEMA, sourceLabel, '/audit');
  const world = validateWorldSection(raw.world, sourceLabel);
  return deepFreeze({
    ...(blocks ? { blocks } : {}),
    ...(water ? { water } : {}),
    ...(audit ? { audit } : {}),
    ...(world ? { world } : {}),
  });
};

const pickDefined = <T extends object>(base: T, layer: Partial<T> | undefined): T => {
  if (!layer) return base;
  const next: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const key of Object.keys(layer)) {
    const value = layer[key as keyof T];
    if (value !== undefined) next[key] = value;
  }
  return next as T;
};

/** Resolves `DEFAULT_ASHFOX_SETTINGS` overridden by validated layers from lowest to highest precedence. */
export const resolveSettings = (
  ...layers: readonly (AshfoxSettingsOverride | undefined)[]
): AshfoxSettings => {
  let blocks = DEFAULT_ASHFOX_SETTINGS.blocks;
  let water = DEFAULT_ASHFOX_SETTINGS.water;
  let audit = DEFAULT_ASHFOX_SETTINGS.audit;
  let world: AshfoxWorldSettings = DEFAULT_ASHFOX_SETTINGS.world;
  for (let i = 0; i < layers.length; i += 1) {
    const raw = layers[i];
    if (!raw) continue;
    const layer = validateSettingsLayer(raw, `settings[${i}]`);
    blocks = pickDefined(blocks, layer.blocks);
    water = pickDefined(water, layer.water);
    audit = pickDefined(audit, layer.audit);
    if (layer.world) {
      world = {
        village: layer.world.village
          ? pickDefined(world.village, layer.world.village)
          : world.village,
        floraDensity: layer.world.floraDensity ?? world.floraDensity,
        aoStrength: layer.world.aoStrength ?? world.aoStrength,
      };
    }
  }
  return deepFreeze({ blocks, water, audit, world });
};

/** Resolves a scalar where an explicit per-asset value wins over injected settings. */
export const resolveSettingsValue = <T>(explicitAssetValue: T | undefined, settingValue: T): T =>
  explicitAssetValue !== undefined ? explicitAssetValue : settingValue;

const hasWorldOverride = (world: AshfoxSettingsOverride['world']): boolean =>
  Boolean(
    world &&
    (world.floraDensity !== undefined ||
      world.aoStrength !== undefined ||
      (world.village && Object.keys(world.village).length > 0)),
  );

/** Returns true when an override layer sets at least one settings field. */
export const hasSettingsOverride = (settings: AshfoxSettingsOverride | undefined): boolean =>
  Boolean(
    settings &&
    ([settings.blocks, settings.water, settings.audit].some(
      (section) => section !== undefined && Object.keys(section).length > 0,
    ) ||
      hasWorldOverride(settings.world)),
  );
