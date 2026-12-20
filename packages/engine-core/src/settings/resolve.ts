import { deepFreeze } from '../immutable';
import { SURFACE_TILE_SIZES } from '../../../../packages/library/sdk/spec/surface';
import {
  DEFAULT_ASHFOX_SETTINGS,
  SettingsInputError,
  type AshfoxSettings,
  type AshfoxSettingsOverride,
  type BlockTilePx,
  type TerrainTilePx,
} from './contract';

type FieldValidator<T> = (val: unknown, sourceLabel: string, pointer: string) => T;

export interface SettingsDescriptor {
  readonly path: string;
  readonly envVar: string;
  readonly validate: FieldValidator<unknown>;
}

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

const enumField =
  <T extends string | number>(allowed: readonly T[], label: string): FieldValidator<T> =>
  (val, src, ptr) =>
    allowed.includes(val as T) ? (val as T) : fail(src, ptr, label, val);

const descriptor = (
  path: string,
  envVar: string,
  validate: FieldValidator<unknown>,
): SettingsDescriptor => Object.freeze({ path, envVar, validate });

/** Single declarative registry mapping settings paths, env vars, and closed validators. */
export const SETTINGS_DESCRIPTORS: readonly SettingsDescriptor[] = Object.freeze([
  descriptor(
    'blocks.tilePx',
    'ASHFOX_BLOCKS_TILE_PX',
    enumField<BlockTilePx>([16, 32, 64, 128], '16 | 32 | 64 | 128'),
  ),
  descriptor('blocks.maxColors', 'ASHFOX_BLOCKS_MAX_COLORS', numberField(2, 32, true)),
  descriptor('blocks.noiseStrength', 'ASHFOX_BLOCKS_NOISE_STRENGTH', numberField(0, 1)),
  descriptor(
    'blocks.groundContrastMax',
    'ASHFOX_BLOCKS_GROUND_CONTRAST_MAX',
    numberField(0.02, 0.5),
  ),
  descriptor('blocks.normalStrength', 'ASHFOX_BLOCKS_NORMAL_STRENGTH', numberField(0, 4)),
  descriptor('water.flowSpeed', 'ASHFOX_WATER_FLOW_SPEED', numberField(0, 10)),
  descriptor('water.clarity', 'ASHFOX_WATER_CLARITY', numberField(0, 1)),
  descriptor('water.waveHeight', 'ASHFOX_WATER_WAVE_HEIGHT', numberField(0, 3)),
  descriptor('water.refraction', 'ASHFOX_WATER_REFRACTION', numberField(0, 2)),
  descriptor('water.foamStrength', 'ASHFOX_WATER_FOAM_STRENGTH', numberField(0, 2)),
  descriptor('water.causticsStrength', 'ASHFOX_WATER_CAUSTICS_STRENGTH', numberField(0, 2)),
  descriptor('water.godRayStrength', 'ASHFOX_WATER_GOD_RAY_STRENGTH', numberField(0, 2)),
  descriptor('water.underwaterClarity', 'ASHFOX_WATER_UNDERWATER_CLARITY', numberField(0, 1)),
  descriptor('audit.maxBlockColors', 'ASHFOX_AUDIT_MAX_BLOCK_COLORS', numberField(2, 32, true)),
  descriptor('audit.maxConfettiRatio', 'ASHFOX_AUDIT_MAX_CONFETTI_RATIO', numberField(0, 1)),
  descriptor(
    'audit.maxGroundLuminanceSpread',
    'ASHFOX_AUDIT_MAX_GROUND_LUMINANCE_SPREAD',
    numberField(1.0, 5.0),
  ),
  descriptor('audit.maxTileNoiseRate', 'ASHFOX_AUDIT_MAX_TILE_NOISE_RATE', numberField(0, 1)),
  descriptor('world.village.prop_density', 'ASHFOX_WORLD_VILLAGE_PROP_DENSITY', numberField(0, 2)),
  descriptor('world.floraDensity', 'ASHFOX_WORLD_FLORA_DENSITY', numberField(0, 2)),
  descriptor('world.aoStrength', 'ASHFOX_WORLD_AO_STRENGTH', numberField(0, 1)),
  descriptor(
    'world.terrainTilePx',
    'ASHFOX_WORLD_TERRAIN_TILE_PX',
    enumField<TerrainTilePx>(SURFACE_TILE_SIZES, SURFACE_TILE_SIZES.join(' | ')),
  ),
]);

interface SchemaBranch {
  readonly kind: 'branch';
  readonly children: Map<string, SchemaNode>;
}

interface SchemaLeaf {
  readonly kind: 'leaf';
  readonly validate: FieldValidator<unknown>;
}

type SchemaNode = SchemaBranch | SchemaLeaf;

const buildSchemaTree = (): SchemaBranch => {
  const root: SchemaBranch = { kind: 'branch', children: new Map() };
  for (const entry of SETTINGS_DESCRIPTORS) {
    const parts = entry.path.split('.');
    let node = root;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i]!;
      let next = node.children.get(seg);
      if (!next || next.kind !== 'branch') {
        next = { kind: 'branch', children: new Map() };
        node.children.set(seg, next);
      }
      node = next;
    }
    node.children.set(parts[parts.length - 1]!, { kind: 'leaf', validate: entry.validate });
  }
  return root;
};

const SETTINGS_SCHEMA_ROOT = buildSchemaTree();

const validateBranch = (
  raw: unknown,
  branch: SchemaBranch,
  sourceLabel: string,
  ptr: string,
): Record<string, unknown> | undefined => {
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw)) return fail(sourceLabel, ptr, 'settings object', raw);
  const out: Record<string, unknown> = {};
  const allowed = [...branch.children.keys()].join(', ');
  for (const key of Object.keys(raw)) {
    const child = branch.children.get(key);
    const childPtr = `${ptr}/${key}`;
    if (!child) return fail(sourceLabel, childPtr, `known key (${allowed})`, key);
    const val = raw[key];
    if (val === undefined) continue;
    if (child.kind === 'leaf') out[key] = child.validate(val, sourceLabel, childPtr);
    else {
      const sub = validateBranch(val, child, sourceLabel, childPtr);
      if (sub !== undefined) out[key] = sub;
    }
  }
  return out;
};

/** Validates a partial `AshfoxSettings` layer against the closed settings schema. */
export const validateSettingsLayer = (
  raw: unknown,
  sourceLabel = 'settings',
): AshfoxSettingsOverride => {
  if (raw === undefined) return {};
  return deepFreeze(
    validateBranch(raw, SETTINGS_SCHEMA_ROOT, sourceLabel, '') ?? {},
  ) as AshfoxSettingsOverride;
};

const mergeBranchInto = (
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  branch: SchemaBranch,
): void => {
  for (const [key, node] of branch.children) {
    const val = source[key];
    if (val === undefined) continue;
    if (node.kind === 'leaf') {
      target[key] = val;
      continue;
    }
    if (!isPlainRecord(val)) continue;
    const sub = isPlainRecord(target[key]) ? { ...target[key] } : {};
    mergeBranchInto(sub, val, node);
    if (Object.keys(sub).length > 0) target[key] = sub;
  }
};

/** Merges validated settings override layers from lowest to highest precedence. */
export const mergeSettingsOverrides = (
  ...layers: readonly (AshfoxSettingsOverride | undefined)[]
): AshfoxSettingsOverride => {
  const out: Record<string, unknown> = {};
  for (const layer of layers) {
    if (isPlainRecord(layer)) mergeBranchInto(out, layer, SETTINGS_SCHEMA_ROOT);
  }
  return out as AshfoxSettingsOverride;
};

// Only frozen outputs of this resolver may skip validation when passed between compiler stages.
const resolvedSettings = new WeakSet<AshfoxSettingsOverride>([DEFAULT_ASHFOX_SETTINGS]);

/** Resolves `DEFAULT_ASHFOX_SETTINGS` overridden by validated layers from lowest to highest precedence. */
export const resolveSettings = (
  ...layers: readonly (AshfoxSettingsOverride | undefined)[]
): AshfoxSettings => {
  if (layers.every((layer) => layer === undefined)) return DEFAULT_ASHFOX_SETTINGS;
  const [single] = layers;
  if (layers.length === 1 && single !== undefined && resolvedSettings.has(single))
    return single as AshfoxSettings;
  const validated = layers.map((raw, i) =>
    raw === undefined ? undefined : validateSettingsLayer(raw, `settings[${i}]`),
  );
  const settings = deepFreeze(
    mergeSettingsOverrides(DEFAULT_ASHFOX_SETTINGS, ...validated),
  ) as AshfoxSettings;
  resolvedSettings.add(settings);
  return settings;
};

/** Resolves a scalar where an explicit per-asset value wins over injected settings. */
export const resolveSettingsValue = <T>(explicitAssetValue: T | undefined, settingValue: T): T =>
  explicitAssetValue !== undefined ? explicitAssetValue : settingValue;

const readPathValue = (root: unknown, path: string): unknown => {
  let cur = root;
  for (const seg of path.split('.')) {
    if (!isPlainRecord(cur)) return undefined;
    cur = cur[seg];
  }
  return cur;
};

/** Returns true when an override layer sets at least one settings field. */
export const hasSettingsOverride = (settings: AshfoxSettingsOverride | undefined): boolean =>
  Boolean(
    settings && SETTINGS_DESCRIPTORS.some((d) => readPathValue(settings, d.path) !== undefined),
  );
