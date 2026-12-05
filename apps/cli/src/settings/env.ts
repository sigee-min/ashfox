import { BuildFailure } from '@ashfox/asset-build';
import {
  SettingsInputError,
  hasSettingsOverride,
  validateSettingsLayer,
  type AshfoxSettingsOverride,
} from '@ashfox/engine-core';

type SettingsSectionName = 'blocks' | 'water' | 'audit' | 'world';

const ENV_PREFIXES = ['ASHFOX_BLOCKS_', 'ASHFOX_WATER_', 'ASHFOX_AUDIT_', 'ASHFOX_WORLD_'] as const;

const ENV_SETTINGS_MAP: Readonly<Record<string, readonly [SettingsSectionName, string]>> = {
  ASHFOX_BLOCKS_TILE_PX: ['blocks', 'tilePx'],
  ASHFOX_BLOCKS_MAX_COLORS: ['blocks', 'maxColors'],
  ASHFOX_BLOCKS_NOISE_STRENGTH: ['blocks', 'noiseStrength'],
  ASHFOX_BLOCKS_GROUND_CONTRAST_MAX: ['blocks', 'groundContrastMax'],
  ASHFOX_BLOCKS_NORMAL_STRENGTH: ['blocks', 'normalStrength'],
  ASHFOX_BLOCKS_SEAM_NORMAL_STRENGTH: ['blocks', 'seamNormalStrength'],
  ASHFOX_BLOCKS_UV_ROTATE_GROUND: ['blocks', 'uvRotateGround'],
  ASHFOX_WATER_FLOW_SPEED: ['water', 'flowSpeed'],
  ASHFOX_WATER_CLARITY: ['water', 'clarity'],
  ASHFOX_WATER_WAVE_HEIGHT: ['water', 'waveHeight'],
  ASHFOX_WATER_REFRACTION: ['water', 'refraction'],
  ASHFOX_WATER_FOAM_STRENGTH: ['water', 'foamStrength'],
  ASHFOX_WATER_CAUSTICS_STRENGTH: ['water', 'causticsStrength'],
  ASHFOX_WATER_GOD_RAY_STRENGTH: ['water', 'godRayStrength'],
  ASHFOX_WATER_UNDERWATER_CLARITY: ['water', 'underwaterClarity'],
  ASHFOX_AUDIT_MAX_BLOCK_COLORS: ['audit', 'maxBlockColors'],
  ASHFOX_AUDIT_MAX_CONFETTI_RATIO: ['audit', 'maxConfettiRatio'],
  ASHFOX_AUDIT_MAX_GROUND_LUMINANCE_SPREAD: ['audit', 'maxGroundLuminanceSpread'],
  ASHFOX_AUDIT_MAX_TILE_NOISE_RATE: ['audit', 'maxTileNoiseRate'],
  ASHFOX_WORLD_VILLAGE_DRESSING: ['world', 'village.dressing'],
  ASHFOX_WORLD_FLORA_DENSITY: ['world', 'floraDensity'],
  ASHFOX_WORLD_AO_STRENGTH: ['world', 'aoStrength'],
};

const NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/u;

const parseScalarValue = (raw: string): unknown => {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (NUMBER_RE.test(raw)) return Number(raw);
  return raw;
};

const validateDraft = (draft: unknown, sourceLabel: string): AshfoxSettingsOverride => {
  try {
    return validateSettingsLayer(draft, sourceLabel);
  } catch (error) {
    if (error instanceof SettingsInputError) {
      throw new BuildFailure('cli.settings', error.message, 2);
    }
    throw error;
  }
};

const ensureDraftRecord = (
  parent: Record<string, Record<string, unknown>>,
  key: string,
): Record<string, unknown> => {
  let target = Object.hasOwn(parent, key) ? parent[key] : undefined;
  if (!target) {
    target = Object.create(null) as Record<string, unknown>;
    Object.defineProperty(parent, key, {
      value: target,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return target;
};

const assignDraftField = (
  draft: Record<string, Record<string, unknown>>,
  section: string,
  key: string,
  value: unknown,
): void => {
  const target = ensureDraftRecord(draft, section);
  if (section === 'world' && key.includes('.')) {
    const dot = key.indexOf('.');
    const sub = ensureDraftRecord(
      target as Record<string, Record<string, unknown>>,
      key.slice(0, dot),
    );
    Object.defineProperty(sub, key.slice(dot + 1), {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    return;
  }
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
};

const parseSetEntry = (
  entry: string,
): { readonly section: string; readonly key: string; readonly value: unknown } => {
  const eq = entry.indexOf('=');
  if (eq <= 0) {
    throw new BuildFailure(
      'cli.settings',
      `Invalid --set override "${entry}"; expected section.key=value`,
      2,
    );
  }
  const lhs = entry.slice(0, eq);
  if (lhs === 'world.village.dressing') {
    return {
      section: 'world',
      key: 'village.dressing',
      value: parseScalarValue(entry.slice(eq + 1)),
    };
  }
  const dot = lhs.indexOf('.');
  if (dot <= 0 || dot === lhs.length - 1 || lhs.indexOf('.', dot + 1) !== -1) {
    throw new BuildFailure('cli.settings', `Invalid --set key "${lhs}"; expected section.key`, 2);
  }
  return {
    section: lhs.slice(0, dot),
    key: lhs.slice(dot + 1),
    value: parseScalarValue(entry.slice(eq + 1)),
  };
};

const mergeSection = <T extends object>(
  base: Partial<T> | undefined,
  over: Partial<T> | undefined,
): Partial<T> | undefined => {
  if (!base && !over) return undefined;
  const merged = { ...(base ?? {}), ...(over ?? {}) };
  return Object.keys(merged).length > 0 ? merged : undefined;
};

const mergeWorldSection = (
  base: AshfoxSettingsOverride['world'],
  over: AshfoxSettingsOverride['world'],
): AshfoxSettingsOverride['world'] => {
  if (!base && !over) return undefined;
  const village = mergeSection(base?.village, over?.village);
  const floraDensity = over?.floraDensity ?? base?.floraDensity;
  const aoStrength = over?.aoStrength ?? base?.aoStrength;
  const merged = {
    ...(village ? { village } : {}),
    ...(floraDensity !== undefined ? { floraDensity } : {}),
    ...(aoStrength !== undefined ? { aoStrength } : {}),
  };
  return Object.keys(merged).length > 0 ? merged : undefined;
};

const mergeLayers = (
  ...layers: readonly (AshfoxSettingsOverride | undefined)[]
): AshfoxSettingsOverride => {
  let blocks: AshfoxSettingsOverride['blocks'];
  let water: AshfoxSettingsOverride['water'];
  let audit: AshfoxSettingsOverride['audit'];
  let world: AshfoxSettingsOverride['world'];
  for (const layer of layers) {
    if (!layer) continue;
    blocks = mergeSection(blocks, layer.blocks);
    water = mergeSection(water, layer.water);
    audit = mergeSection(audit, layer.audit);
    world = mergeWorldSection(world, layer.world);
  }
  return {
    ...(blocks ? { blocks } : {}),
    ...(water ? { water } : {}),
    ...(audit ? { audit } : {}),
    ...(world ? { world } : {}),
  };
};

/** Parses `ASHFOX_BLOCKS_*`, `ASHFOX_WATER_*`, and `ASHFOX_AUDIT_*` env vars into a validated layer. */
export const parseEnvSettings = (
  env: Readonly<Record<string, string | undefined>>,
): AshfoxSettingsOverride => {
  const draft = Object.create(null) as Record<string, Record<string, unknown>>;
  for (const key of Object.keys(env)) {
    const raw = env[key];
    if (raw === undefined) continue;
    if (!ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
    const mapped = Object.hasOwn(ENV_SETTINGS_MAP, key) ? ENV_SETTINGS_MAP[key] : undefined;
    if (!mapped) {
      throw new BuildFailure('cli.settings', `Unknown settings environment variable "${key}"`, 2);
    }
    assignDraftField(draft, mapped[0], mapped[1], parseScalarValue(raw));
  }
  return validateDraft(draft, 'env');
};

/** Parses repeatable `--set section.key=value` entries into a validated settings layer. */
export const parseSetOverrides = (entries: readonly string[]): AshfoxSettingsOverride => {
  const draft = Object.create(null) as Record<string, Record<string, unknown>>;
  for (const entry of entries) {
    const { section, key, value } = parseSetEntry(entry);
    assignDraftField(draft, section, key, value);
  }
  return validateDraft(draft, '--set');
};

export { hasSettingsOverride };

/** Resolves effective settings overrides in precedence order: workspace < `ASHFOX_*` env < `--set`. */
export const resolveCliSettings = (
  env: Readonly<Record<string, string | undefined>>,
  setEntries: readonly string[],
  workspaceSettings?: AshfoxSettingsOverride,
): AshfoxSettingsOverride =>
  mergeLayers(workspaceSettings, parseEnvSettings(env), parseSetOverrides(setEntries));
