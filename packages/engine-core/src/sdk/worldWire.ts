import { WORLD_AMBIENCE_WIRES } from '../../../../packages/library/sdk/spec/ambienceWire';
import {
  effectRules,
  environment,
  type AmbientPresetRule,
} from '../../../../packages/library/sdk/spec/ambient';
import {
  WORLD_AMBIENT_EMITTER_WIRE,
  WORLD_AMBIENT_PRESET_WIRE,
  WORLD_WEATHER_PRESET_WIRE,
  WORLD_WEATHER_RESPONSE_WIRE,
} from '../../../../packages/library/sdk/spec/ambientWire';
import {
  CAMERA_EXPOSURE_WIRE,
  CAMERA_LENS_LIMITS,
  CAMERA_LENS_WIRE,
} from '../../../../packages/library/sdk/spec/camera';
import {
  LOOK_BOUNCE_WIRE,
  LOOK_CLOUDS_WIRE,
  LOOK_FOG_WIRE,
  LOOK_GRADE_WIRE,
  LOOK_SKY_WIRE,
  LOOK_SUN_WIRE,
  LOOK_VALLEY_MIST_WIRE,
  RESOLVED_LOOK_WIRE,
  WORLD_ATMOSPHERE_WIRE,
} from '../../../../packages/library/sdk/spec/lookWire';
import { WORLD_WATER_WIRE } from '../../../../packages/library/sdk/spec/waterWire';
import { wireRequired } from '../../../../packages/library/sdk/spec/wire';
import {
  WORLD_CHUNK_WIRE,
  WORLD_HEIGHT_BIN_WIRE,
  WORLD_LIFE_WIRE,
  WORLD_MANIFEST_WIRE,
  WORLD_PREVIEW_WIRE,
  WORLD_SPAWN_WIRE,
  WORLD_TIME_STAGES,
} from '../../../../packages/library/sdk/spec/worldManifest';
import {
  GAME_ASSETS_WIRE,
  GAME_ASSET_WIRES,
  GAME_FILE_WIRE,
  GAME_NESTED_WIRES,
  GAME_SPRITE_ATLAS_WIRE,
  GAME_WIRE_LIMITS,
  type WireTable,
} from './gameManifest';
import { readSdkCoreFile } from './library';

type WireValue = WireTable[string]['value'];
type WireSpecEntry = readonly [unityName: string, godotName: string, table: WireTable];
type WireNamedTable = readonly [name: string, table: WireTable];

const CAMERA_WIRE: WireTable = { ...CAMERA_LENS_WIRE, exposure: wireRequired('record') };

const WORLD_CORE_TABLES: readonly WireSpecEntry[] = [
  ['Manifest', 'MANIFEST', WORLD_MANIFEST_WIRE],
  ['HeightBin', 'HEIGHT_BIN', WORLD_HEIGHT_BIN_WIRE],
  ['Chunk', 'CHUNK', WORLD_CHUNK_WIRE],
  ['Life', 'LIFE', WORLD_LIFE_WIRE],
  ['WeatherResponseFields', 'WEATHER_RESPONSE_FIELDS', WORLD_WEATHER_RESPONSE_WIRE],
  ['WeatherPreset', 'WEATHER_PRESET', WORLD_WEATHER_PRESET_WIRE],
];

const WORLD_WATER_ENTRY: WireSpecEntry = ['Water', 'WATER', WORLD_WATER_WIRE];

const WORLD_CAMERA_TABLES: readonly WireSpecEntry[] = [
  ['Spawn', 'SPAWN', WORLD_SPAWN_WIRE],
  ['Preview', 'PREVIEW', WORLD_PREVIEW_WIRE],
  ['Lens', 'CAMERA', CAMERA_WIRE],
  ['Meter', 'EXPOSURE', CAMERA_EXPOSURE_WIRE],
];

const WORLD_LOOK_TABLES: readonly WireSpecEntry[] = [
  ['Atmosphere', 'WORLD_ATMOSPHERE', WORLD_ATMOSPHERE_WIRE],
  ['Look', 'RESOLVED_LOOK', RESOLVED_LOOK_WIRE],
  ['Sky', 'LOOK_SKY', LOOK_SKY_WIRE],
  ['Sun', 'LOOK_SUN', LOOK_SUN_WIRE],
  ['Bounce', 'LOOK_BOUNCE', LOOK_BOUNCE_WIRE],
  ['Fog', 'LOOK_FOG', LOOK_FOG_WIRE],
  ['Clouds', 'LOOK_CLOUDS', LOOK_CLOUDS_WIRE],
  ['Valley', 'LOOK_VALLEY_MIST', LOOK_VALLEY_MIST_WIRE],
  ['Grade', 'LOOK_GRADE', LOOK_GRADE_WIRE],
];

const WORLD_AMBIENT_TABLES: readonly WireSpecEntry[] = [
  ['AmbientPreset', 'AMBIENT_PRESET', WORLD_AMBIENT_PRESET_WIRE],
  ['AmbientEmitter', 'AMBIENT_EMITTER', WORLD_AMBIENT_EMITTER_WIRE],
];

const GAME_ENVELOPE_TABLES: readonly WireSpecEntry[] = [
  ['GameManifest', 'GAME_MANIFEST', GAME_ASSETS_WIRE],
  ['GameFile', 'GAME_FILE', GAME_FILE_WIRE],
  ['GameSpriteAtlas', 'GAME_SPRITE_ATLAS', GAME_SPRITE_ATLAS_WIRE],
];

const pickTables = (
  entries: readonly WireSpecEntry[],
  target: 'unity' | 'godot',
): readonly WireNamedTable[] =>
  entries.map(([unityName, godotName, table]) => [
    target === 'unity' ? unityName : godotName,
    table,
  ]);

/** Replaces the single `marker` in a library template, failing closed when the template lost it. */
export const injectRequiredMarker = (
  source: string,
  marker: string,
  insertion: string,
  label: string,
): string => {
  const at = source.indexOf(marker);
  if (at < 0 || source.indexOf(marker, at + marker.length) >= 0) {
    throw new Error(`SDK template ${label} must contain exactly one "${marker.trim()}" marker.`);
  }
  return source.slice(0, at) + insertion + source.slice(at + marker.length);
};

/** Applies ordered required marker replacements to one library template. */
export const injectRequiredMarkers = (
  source: string,
  label: string,
  replacements: readonly (readonly [marker: string, insertion: string])[],
): string =>
  replacements.reduce(
    (acc, [marker, insertion]) => injectRequiredMarker(acc, marker, insertion, label),
    source,
  );

/** Extracts the text between `start` and `end` marker lines of a library template. */
export const extractMarkedSection = (
  source: string,
  start: string,
  end: string,
  label: string,
): string => {
  const from = source.indexOf(start);
  const to = source.indexOf(end);
  if (from < 0 || to < 0 || to <= from) throw new Error(`Missing ${label} section markers.`);
  return source.slice(source.indexOf('\n', from) + 1, to).trimEnd();
};

// --- Godot wire projection ---

const godotRuleDict = (table: WireTable): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(table).map(([key, rule]) => [
      key,
      rule.value === undefined
        ? [rule.kind, rule.required]
        : [rule.kind, rule.required, rule.value],
    ]),
  );

const buildGodotWireRules = (tables: readonly WireNamedTable[]): string =>
  tables
    .map(([name, table]) => `\tconst ${name} := ${JSON.stringify(godotRuleDict(table))}`)
    .join('\n');

const godotTableMap = (tables: Readonly<Record<string, WireTable>>): string =>
  JSON.stringify(
    Object.fromEntries(Object.entries(tables).map(([name, table]) => [name, godotRuleDict(table)])),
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

export const buildGodotWire = (
  rules: Readonly<Record<string, AmbientPresetRule>> = effectRules,
): string => {
  const worldSrc = injectRequiredMarker(
    readSdkCoreFile('godot', 'world_wire.gd'),
    '\t# @ashfox:ambient-wire',
    readSdkCoreFile('godot', 'ambient_wire.gd').trimEnd(),
    'world_wire.gd',
  );
  const main = injectRequiredMarkers(
    extractMarkedSection(
      worldSrc,
      '# @ashfox:wire-start',
      '# @ashfox:wire-end',
      'world wire in world_wire.gd',
    ),
    'world_wire.gd',
    [
      [
        '\t# @ashfox:world-wire-rules',
        [
          buildGodotWireRules(
            pickTables(
              [
                ...WORLD_CORE_TABLES,
                WORLD_WATER_ENTRY,
                ...WORLD_CAMERA_TABLES,
                ...WORLD_LOOK_TABLES,
                ...WORLD_AMBIENT_TABLES,
              ],
              'godot',
            ),
          ),
          `\tconst AMBIENT_RULES := ${JSON.stringify(rules)}`,
          `\tconst WEATHER_DEFAULTS := ${JSON.stringify(environment.profiles)}`,
          `\tconst TIME_STAGES := ${JSON.stringify(WORLD_TIME_STAGES)}`,
        ].join('\n'),
      ],
      [
        '\t# @ashfox:game-wire-rules',
        [
          buildGodotWireRules(pickTables(GAME_ENVELOPE_TABLES, 'godot')),
          `\tconst GAME_ASSETS := ${godotTableMap(GAME_ASSET_WIRES)}`,
          `\tconst GAME_NESTED := ${godotTableMap(GAME_NESTED_WIRES)}`,
          `\tconst GAME_LIMITS := ${JSON.stringify(GAME_WIRE_LIMITS)}`,
        ].join('\n'),
      ],
    ],
  ).replace(
    '\t# @ashfox:camera-wire',
    `\tconst LENS := ${JSON.stringify(CAMERA_LENS_LIMITS)}\n` +
      readSdkCoreFile('godot', 'camera_wire.gd'),
  );
  const ambienceTables: WireNamedTable[] = Object.entries(WORLD_AMBIENCE_WIRES).map(
    ([name, table]) => [
      (name === 'Ambience' ? name : name.replace(/^Ambience/, '')).toUpperCase(),
      table,
    ],
  );
  return [
    main,
    injectRequiredMarker(
      readSdkCoreFile('godot', 'ambience_wire.gd'),
      '\t# @ashfox:ambience-wire-rules',
      buildGodotWireRules(ambienceTables),
      'ambience_wire.gd',
    ),
  ].join('\n');
};

// --- Unity wire projection ---

const RULE_TUPLE = '(string Key, string Kind, bool Required, object Value)';

const csScalar = (value: number | string): string =>
  typeof value === 'string' ? JSON.stringify(value) : `${value}d`;

const csLiteral = (value: WireValue): string => {
  if (value === undefined) return 'null';
  if (typeof value === 'string' || typeof value === 'number') return csScalar(value);
  return `new object[] { ${value.map(csScalar).join(', ')} }`;
};

const unityRuleTuples = (table: WireTable): string =>
  Object.entries(table)
    .map(
      ([key, rule]) =>
        `(${JSON.stringify(key)}, ${JSON.stringify(rule.kind)}, ${rule.required}, ${csLiteral(rule.value)})`,
    )
    .join(', ');

const buildUnityWireRules = (tables: readonly WireNamedTable[]): string =>
  tables
    .map(
      ([name, table]) =>
        `        private static readonly ${RULE_TUPLE}[] ${name} = { ${unityRuleTuples(table)} };`,
    )
    .join('\n');

const unityRuleDict = (tables: Readonly<Record<string, WireTable>>): string =>
  Object.entries(tables)
    .map(
      ([name, table]) =>
        `[${JSON.stringify(name)}] = new ${RULE_TUPLE}[] { ${unityRuleTuples(table)} }`,
    )
    .join(', ');

const csStringList = (values: readonly string[]): string =>
  values.map((value) => JSON.stringify(value)).join(', ');

export const buildUnityWire = (): string => {
  const ambientIds = Object.keys(effectRules) as (keyof typeof effectRules)[];
  const ambientWireBlock = [
    `private static readonly string[] AmbientIds = { ${csStringList(ambientIds)} };`,
    `private static readonly string[] RadiusPresets = { ${csStringList(ambientIds.filter((id) => effectRules[id].requiresRadius))} };`,
    readSdkCoreFile('unity', 'AmbientWire.cs'),
  ].join('\n        ');
  const limits = Object.entries(GAME_WIRE_LIMITS)
    .map(([key, value]) => `[${JSON.stringify(key)}] = ${value}d`)
    .join(', ');
  const main = injectRequiredMarkers(
    extractMarkedSection(
      readSdkCoreFile('unity', 'WorldWire.cs'),
      '// @ashfox:wire-start',
      '// @ashfox:wire-end',
      'world wire in WorldWire.cs',
    ),
    'WorldWire.cs',
    [
      [
        '        // @ashfox:world-wire-rules',
        [
          buildUnityWireRules(
            pickTables(
              [...WORLD_CORE_TABLES, ...[...WORLD_AMBIENT_TABLES].reverse(), ...WORLD_LOOK_TABLES],
              'unity',
            ),
          ),
          `        ${ambientWireBlock}`,
          `        private static readonly string[] TimeStages = { ${csStringList(WORLD_TIME_STAGES)} };`,
        ].join('\n'),
      ],
      [
        '        // @ashfox:game-wire-rules',
        [
          buildUnityWireRules(pickTables(GAME_ENVELOPE_TABLES, 'unity')),
          `        private static readonly Dictionary<string, ${RULE_TUPLE}[]> GameAssets = new Dictionary<string, ${RULE_TUPLE}[]> { ${unityRuleDict(GAME_ASSET_WIRES)} };`,
          `        private static readonly Dictionary<string, ${RULE_TUPLE}[]> GameNested = new Dictionary<string, ${RULE_TUPLE}[]> { ${unityRuleDict(GAME_NESTED_WIRES)} };`,
          `        private static readonly Dictionary<string, double> GameLimits = new Dictionary<string, double> { ${limits} };`,
        ].join('\n'),
      ],
    ],
  );
  return [
    main,
    injectRequiredMarker(
      readSdkCoreFile('unity', 'AmbienceWire.cs'),
      '        // @ashfox:ambience-wire-rules',
      buildUnityWireRules(Object.entries(WORLD_AMBIENCE_WIRES)),
      'AmbienceWire.cs',
    ),
    injectRequiredMarker(
      readSdkCoreFile('unity', 'CameraWire.cs'),
      '        // @ashfox:camera-rules',
      buildUnityWireRules(pickTables(WORLD_CAMERA_TABLES, 'unity')) +
        '\n        private static class Limits { ' +
        Object.entries(CAMERA_LENS_LIMITS)
          .map(([key, value]) => `internal const double ${key} = ${value}d;`)
          .join(' ') +
        ' }',
      'CameraWire.cs',
    ),
    injectRequiredMarker(
      readSdkCoreFile('unity', 'Water.cs'),
      '        // @ashfox:water-rules',
      buildUnityWireRules(pickTables([WORLD_WATER_ENTRY], 'unity')),
      'Water.cs',
    ),
  ].join('\n');
};
