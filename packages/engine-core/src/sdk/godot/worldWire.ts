import { environment } from '../../../../library/sdk/content/environment';
import {
  CAMERA_LENS_LIMITS,
  CAMERA_LENS_WIRE,
  CAMERA_EXPOSURE_WIRE,
} from '../../../../library/sdk/spec/camera';
import { WORLD_SPAWN_WIRE, WORLD_PREVIEW_WIRE } from '../../../../library/sdk/spec/worldManifest';
import { wireRequired } from '../../../../library/sdk/spec/wire';
import {
  effectRules,
  ambientRetirement,
  type AmbientPresetRule,
} from '../../../../../packages/library/sdk/spec/ambient';
import {
  WORLD_ATMOSPHERE_WIRE,
  RESOLVED_LOOK_WIRE,
  LOOK_SKY_WIRE,
  LOOK_SUN_WIRE,
  LOOK_BOUNCE_WIRE,
  LOOK_FOG_WIRE,
  LOOK_CLOUDS_WIRE,
  LOOK_VALLEY_MIST_WIRE,
  LOOK_GRADE_WIRE,
  LOOK_BLOOM_WIRE,
} from '../../../../../packages/library/sdk/spec/lookWire';
import {
  WORLD_AMBIENT_PRESET_WIRE,
  WORLD_AMBIENT_EMITTER_WIRE,
} from '../../../../../packages/library/sdk/spec/ambientWire';
import { WORLD_WATER_WIRE } from '../../../../../packages/library/sdk/spec/waterWire';
import { readSdkCoreFile } from '../library';
import {
  extractMarkedSection,
  gameAssetWireTables,
  gameNestedWireTables,
  gameWireLimits,
  gameWireTables,
  injectRequiredMarker,
  worldAmbienceWireTables,
  tableRows,
  worldWireTables,
  worldWireTimeStages,
} from '../worldWire';

const GODOT_CONST_NAMES: Readonly<Record<string, string>> = {
  WATER: 'WATER',
  WORLD_ATMOSPHERE: 'WORLD_ATMOSPHERE',
  RESOLVED_LOOK: 'RESOLVED_LOOK',
  LOOK_SKY: 'LOOK_SKY',
  LOOK_SUN: 'LOOK_SUN',
  LOOK_BOUNCE: 'LOOK_BOUNCE',
  LOOK_FOG: 'LOOK_FOG',
  LOOK_CLOUDS: 'LOOK_CLOUDS',
  LOOK_VALLEY_MIST: 'LOOK_VALLEY_MIST',
  LOOK_GRADE: 'LOOK_GRADE',
  LOOK_BLOOM: 'LOOK_BLOOM',
  SPAWN: 'SPAWN',
  PREVIEW: 'PREVIEW',
  CAMERA: 'CAMERA',
  EXPOSURE: 'EXPOSURE',
  Manifest: 'MANIFEST',
  HeightBin: 'HEIGHT_BIN',
  Chunk: 'CHUNK',
  Life: 'LIFE',
  WeatherResponseFields: 'WEATHER_RESPONSE_FIELDS',
  WeatherPreset: 'WEATHER_PRESET',
  AmbientPreset: 'AMBIENT_PRESET',
  AmbientEmitter: 'AMBIENT_EMITTER',
  Ambience: 'AMBIENCE',
  AmbienceEmitter: 'EMITTER',
  AmbienceEnclosure: 'ENCLOSURE',
  AmbienceBed: 'BED',
  AmbiencePreset: 'PRESET',
  AmbienceLayer: 'LAYER',
  AmbienceReverb: 'REVERB',
  GameManifest: 'GAME_MANIFEST',
  GameFile: 'GAME_FILE',
  GameSpriteAtlas: 'GAME_SPRITE_ATLAS',
};

type Rows = ReturnType<typeof worldWireTables>;

/** `{"key": [kind, required, value?]}` rule dictionary of one wire table. */
const godotRuleDict = (rows: Rows[number][1]): Record<string, unknown> =>
  Object.fromEntries(
    rows.map((row) => [
      row.key,
      row.value === undefined ? [row.kind, row.required] : [row.kind, row.required, row.value],
    ]),
  );

/** `const NAME := {"key": [kind, required, value?]}` rule dictionaries. */
const buildGodotWireRules = (tables: Rows): string =>
  tables
    .map(([name, rows]) => {
      const constName = GODOT_CONST_NAMES[name];
      if (!constName) throw new Error(`Godot SDK has no constant for wire table "${name}".`);
      return `\tconst ${constName} := ${JSON.stringify(godotRuleDict(rows))}`;
    })
    .join('\n');

/** Game wire envelope tables plus `GAME_ASSETS`, `GAME_NESTED` and `GAME_LIMITS`. */
const buildGodotGameWireRules = (): string => {
  const kinds = Object.fromEntries(
    gameAssetWireTables().map(([kind, rows]) => [kind, godotRuleDict(rows)]),
  );
  const nested = Object.fromEntries(
    gameNestedWireTables().map(([name, rows]) => [name, godotRuleDict(rows)]),
  );
  return [
    buildGodotWireRules(gameWireTables()),
    `\tconst GAME_ASSETS := ${JSON.stringify(kinds)}`,
    `\tconst GAME_NESTED := ${JSON.stringify(nested)}`,
    `\tconst GAME_LIMITS := ${JSON.stringify(gameWireLimits())}`,
  ].join('\n');
};

type AmbientRules = Readonly<Record<string, AmbientPresetRule>>;

const buildAmbientRules = (rules: AmbientRules): string => {
  const projected = Object.fromEntries(
    Object.entries(rules).map(([id, rule]) => [id, { ...rule, retirement: ambientRetirement(id) }]),
  );
  const tables = tableRows({
    AmbientPreset: WORLD_AMBIENT_PRESET_WIRE,
    AmbientEmitter: WORLD_AMBIENT_EMITTER_WIRE,
  });
  return (
    buildGodotWireRules(tables) +
    '\n\tconst AMBIENT_RULES := ' +
    JSON.stringify(projected) +
    '\n\tconst WEATHER_DEFAULTS := ' +
    JSON.stringify(environment.profiles)
  );
};

/** The `AshfoxWorldWire` and `AshfoxGameWire` inner classes with rule tables projected from the spec. */
const worldWireSource = () =>
  injectRequiredMarker(
    readSdkCoreFile('godot', 'world_wire.gd'),
    '\t# @ashfox:ambient-wire',
    readSdkCoreFile('godot', 'ambient_wire.gd').trimEnd(),
    'world_wire.gd',
  );

const buildMainGodotWire = (rules: AmbientRules): string =>
  injectRequiredMarker(
    injectRequiredMarker(
      extractMarkedSection(
        worldWireSource(),
        '# @ashfox:wire-start',
        '# @ashfox:wire-end',
        'world wire in world_wire.gd',
      ),
      '\t# @ashfox:world-wire-rules',
      `${buildGodotWireRules([...worldWireTables(), ...tableRows({ WATER: WORLD_WATER_WIRE, SPAWN: WORLD_SPAWN_WIRE, PREVIEW: WORLD_PREVIEW_WIRE, CAMERA: { ...CAMERA_LENS_WIRE, exposure: wireRequired('record') }, EXPOSURE: CAMERA_EXPOSURE_WIRE, WORLD_ATMOSPHERE: WORLD_ATMOSPHERE_WIRE, RESOLVED_LOOK: RESOLVED_LOOK_WIRE, LOOK_SKY: LOOK_SKY_WIRE, LOOK_SUN: LOOK_SUN_WIRE, LOOK_BOUNCE: LOOK_BOUNCE_WIRE, LOOK_FOG: LOOK_FOG_WIRE, LOOK_CLOUDS: LOOK_CLOUDS_WIRE, LOOK_VALLEY_MIST: LOOK_VALLEY_MIST_WIRE, LOOK_GRADE: LOOK_GRADE_WIRE, LOOK_BLOOM: LOOK_BLOOM_WIRE })])}\n${buildAmbientRules(rules)}\n\tconst TIME_STAGES := ${JSON.stringify(worldWireTimeStages())}`,
      'world_wire.gd',
    ),
    '\t# @ashfox:game-wire-rules',
    buildGodotGameWireRules(),
    'world_wire.gd',
  );

export const resolvedWaterClass = (): string => {
  const fields = Object.entries(WORLD_WATER_WIRE);
  const fieldType = (kind: string): string => {
    if (kind === 'vec3') return 'Vector3';
    if (kind === 'enum' || kind === 'text') return 'String';
    if (kind === 'positive' || kind === 'nonneg') return 'float';
    throw new Error('Unsupported Godot water field kind ' + kind);
  };
  return [
    'class ResolvedWater:',
    ...fields.map(([key, rule]) => `\tvar ${key}: ${fieldType(rule.kind)}`),
    '\tfunc _init(row: Dictionary) -> void:',
    ...fields.map(([key, rule]) => {
      const value = `row.${key}`;
      const rhs = rule.kind === 'vec3' ? `Vector3(${value}[0], ${value}[1], ${value}[2])` : value;
      return `\t\t${key} = ${rhs}`;
    }),
  ].join('\n');
};

export const buildGodotWire = (rules: AmbientRules = effectRules): string =>
  [
    buildMainGodotWire(rules).replace(
      '\t# @ashfox:camera-wire',
      `\tconst LENS := ${JSON.stringify(CAMERA_LENS_LIMITS)}\n` +
        readSdkCoreFile('godot', 'camera_wire.gd'),
    ),
    injectRequiredMarker(
      readSdkCoreFile('godot', 'ambience_wire.gd'),
      '\t# @ashfox:ambience-wire-rules',
      buildGodotWireRules(worldAmbienceWireTables()),
      'ambience_wire.gd',
    ),
  ].join('\n');
