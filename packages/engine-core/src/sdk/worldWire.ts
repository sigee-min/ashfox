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
  LOOK_WEATHER_WIRE,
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
import { ASUB_WIRE } from '../../../../packages/library/sdk/spec/worldWire';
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

const WIRE_GROUPS = {
  core: [
    ['Manifest', 'MANIFEST', WORLD_MANIFEST_WIRE],
    ['HeightBin', 'HEIGHT_BIN', WORLD_HEIGHT_BIN_WIRE],
    ['Chunk', 'CHUNK', WORLD_CHUNK_WIRE],
    ['Life', 'LIFE', WORLD_LIFE_WIRE],
    ['WeatherResponseFields', 'WEATHER_RESPONSE_FIELDS', WORLD_WEATHER_RESPONSE_WIRE],
    ['WeatherPreset', 'WEATHER_PRESET', WORLD_WEATHER_PRESET_WIRE],
  ],
  water: [['Water', 'WATER', WORLD_WATER_WIRE]],
  camera: [
    ['Spawn', 'SPAWN', WORLD_SPAWN_WIRE],
    ['Preview', 'PREVIEW', WORLD_PREVIEW_WIRE],
    ['Lens', 'CAMERA', CAMERA_WIRE],
    ['Meter', 'EXPOSURE', CAMERA_EXPOSURE_WIRE],
  ],
  look: [
    ['Atmosphere', 'WORLD_ATMOSPHERE', WORLD_ATMOSPHERE_WIRE],
    ['Look', 'RESOLVED_LOOK', RESOLVED_LOOK_WIRE],
    ['Sky', 'LOOK_SKY', LOOK_SKY_WIRE],
    ['Sun', 'LOOK_SUN', LOOK_SUN_WIRE],
    ['Bounce', 'LOOK_BOUNCE', LOOK_BOUNCE_WIRE],
    ['Fog', 'LOOK_FOG', LOOK_FOG_WIRE],
    ['Clouds', 'LOOK_CLOUDS', LOOK_CLOUDS_WIRE],
    ['Valley', 'LOOK_VALLEY_MIST', LOOK_VALLEY_MIST_WIRE],
    ['Weather', 'LOOK_WEATHER', LOOK_WEATHER_WIRE],
    ['Grade', 'LOOK_GRADE', LOOK_GRADE_WIRE],
  ],
  ambient: [
    ['AmbientPreset', 'AMBIENT_PRESET', WORLD_AMBIENT_PRESET_WIRE],
    ['AmbientEmitter', 'AMBIENT_EMITTER', WORLD_AMBIENT_EMITTER_WIRE],
  ],
  game: [
    ['GameManifest', 'GAME_MANIFEST', GAME_ASSETS_WIRE],
    ['GameFile', 'GAME_FILE', GAME_FILE_WIRE],
    ['GameSpriteAtlas', 'GAME_SPRITE_ATLAS', GAME_SPRITE_ATLAS_WIRE],
  ],
} satisfies Record<string, readonly WireSpecEntry[]>;

const mapTables = (
  entries: readonly WireSpecEntry[],
  target: 'unity' | 'godot',
): WireNamedTable[] => entries.map(([u, g, table]) => [target === 'unity' ? u : g, table]);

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
    Object.entries(table).map(([key, r]) => [
      key,
      r.value === undefined ? [r.kind, r.required] : [r.kind, r.required, r.value],
    ]),
  );

const godotRules = (tables: readonly WireNamedTable[]): string =>
  tables
    .map(([name, table]) => `\tconst ${name} := ${JSON.stringify(godotRuleDict(table))}`)
    .join('\n');

const godotTableMap = (tables: Readonly<Record<string, WireTable>>): string =>
  JSON.stringify(
    Object.fromEntries(Object.entries(tables).map(([name, t]) => [name, godotRuleDict(t)])),
  );

const GODOT_WATER_TYPES: Readonly<Record<string, string>> = {
  vec3: 'Vector3',
  enum: 'String',
  text: 'String',
  positive: 'float',
  nonneg: 'float',
};

export const resolvedWaterClass = (): string => {
  const fields = Object.entries(WORLD_WATER_WIRE).map(([key, { kind }]) => {
    const type = GODOT_WATER_TYPES[kind];
    if (!type) throw new Error('Unsupported Godot water field kind ' + kind);
    return { key, kind, type };
  });
  return [
    'class ResolvedWater:',
    ...fields.map(({ key, type }) => `\tvar ${key}: ${type}`),
    '\tfunc _init(row: Dictionary) -> void:',
    ...fields.map(
      ({ key, kind }) =>
        `\t\t${key} = ${kind === 'vec3' ? `Vector3(row.${key}[0], row.${key}[1], row.${key}[2])` : `row.${key}`}`,
    ),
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
  const worldTables = [
    ...WIRE_GROUPS.core,
    ...WIRE_GROUPS.water,
    ...WIRE_GROUPS.camera,
    ...WIRE_GROUPS.look,
    ...WIRE_GROUPS.ambient,
  ];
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
          godotRules(mapTables(worldTables, 'godot')),
          `\tconst AMBIENT_RULES := ${JSON.stringify(rules)}`,
          `\tconst WEATHER_DEFAULTS := ${JSON.stringify(environment.profiles)}`,
          `\tconst TIME_STAGES := ${JSON.stringify(WORLD_TIME_STAGES)}`,
          `\tconst ASUB := ${JSON.stringify(ASUB_WIRE)}`,
        ].join('\n'),
      ],
      [
        '\t# @ashfox:game-wire-rules',
        [
          godotRules(mapTables(WIRE_GROUPS.game, 'godot')),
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
  const ambienceTables: WireNamedTable[] = Object.entries(WORLD_AMBIENCE_WIRES).map(([n, t]) => [
    (n === 'Ambience' ? n : n.replace(/^Ambience/, '')).toUpperCase(),
    t,
  ]);
  return [
    main,
    injectRequiredMarker(
      readSdkCoreFile('godot', 'ambience_wire.gd'),
      '\t# @ashfox:ambience-wire-rules',
      godotRules(ambienceTables),
      'ambience_wire.gd',
    ),
  ].join('\n');
};

// --- Unity wire projection ---

const RULE_TUPLE = '(string Key, string Kind, bool Required, object Value)';
const csScalar = (v: number | string): string =>
  typeof v === 'string' ? JSON.stringify(v) : `${v}d`;
const csLiteral = (v: WireValue): string =>
  v === undefined
    ? 'null'
    : typeof v === 'string' || typeof v === 'number'
      ? csScalar(v)
      : `new object[] { ${v.map(csScalar).join(', ')} }`;
const csStringList = (values: readonly string[]): string =>
  values.map((v) => JSON.stringify(v)).join(', ');
const unityRuleTuples = (table: WireTable): string =>
  Object.entries(table)
    .map(
      ([k, r]) =>
        `(${JSON.stringify(k)}, ${JSON.stringify(r.kind)}, ${r.required}, ${csLiteral(r.value)})`,
    )
    .join(', ');
const unityRules = (tables: readonly WireNamedTable[]): string =>
  tables
    .map(
      ([name, table]) =>
        `        private static readonly ${RULE_TUPLE}[] ${name} = { ${unityRuleTuples(table)} };`,
    )
    .join('\n');
const unityRuleDict = (tables: Readonly<Record<string, WireTable>>): string =>
  `new Dictionary<string, ${RULE_TUPLE}[]> { ${Object.entries(tables)
    .map(([k, t]) => `[${JSON.stringify(k)}] = new ${RULE_TUPLE}[] { ${unityRuleTuples(t)} }`)
    .join(', ')} }`;

export const buildUnityWire = (): string => {
  const ambientIds = Object.keys(effectRules) as (keyof typeof effectRules)[];
  const limits = Object.entries(GAME_WIRE_LIMITS)
    .map(([k, v]) => `[${JSON.stringify(k)}] = ${v}d`)
    .join(', ');
  const w = ASUB_WIRE;
  const worldTables = [
    ...WIRE_GROUPS.core,
    ...[...WIRE_GROUPS.ambient].reverse(),
    ...WIRE_GROUPS.look,
  ];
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
          unityRules(mapTables(worldTables, 'unity')),
          `        private static readonly string[] AmbientIds = { ${csStringList(ambientIds)} };`,
          `        private static readonly string[] RadiusPresets = { ${csStringList(ambientIds.filter((id) => effectRules[id].requiresRadius))} };`,
          `        ${readSdkCoreFile('unity', 'AmbientWire.cs')}`,
          `        private static readonly string[] TimeStages = { ${csStringList(WORLD_TIME_STAGES)} };`,
          `        internal static readonly byte[] AsubMagic = { ${w.magic.join(', ')} }; internal const int AsubHdr = ${w.headerBytes}, AsubVer = ${w.version}, AsubVerOff = ${w.versionOff}, AsubResOff = ${w.subResOff}, AsubCntOff = ${w.countOff}, AsubRec = ${w.recordBytes}, AsubCellOff = ${w.cellOff}, AsubFlagOff = ${w.flagsOff}, AsubSkyOff = ${w.skyOff}, AsubFloorOff = ${w.floorOff}, AsubCeilOff = ${w.ceilingOff}, AsubWalk = ${w.walkable}, AsubPortal = ${w.portal}, AsubRoad = ${w.road}, AsubSkyScale = ${w.skyScale};`,
        ].join('\n'),
      ],
      [
        '        // @ashfox:game-wire-rules',
        [
          unityRules(mapTables(WIRE_GROUPS.game, 'unity')),
          `        private static readonly Dictionary<string, ${RULE_TUPLE}[]> GameAssets = ${unityRuleDict(GAME_ASSET_WIRES)};`,
          `        private static readonly Dictionary<string, ${RULE_TUPLE}[]> GameNested = ${unityRuleDict(GAME_NESTED_WIRES)};`,
          `        private static readonly Dictionary<string, double> GameLimits = new Dictionary<string, double> { ${limits} };`,
        ].join('\n'),
      ],
    ],
  );
  const cameraLimits = Object.entries(CAMERA_LENS_LIMITS)
    .map(([k, v]) => `internal const double ${k} = ${v}d;`)
    .join(' ');
  return [
    main,
    injectRequiredMarker(
      readSdkCoreFile('unity', 'AmbienceWire.cs'),
      '        // @ashfox:ambience-wire-rules',
      unityRules(Object.entries(WORLD_AMBIENCE_WIRES)),
      'AmbienceWire.cs',
    ),
    injectRequiredMarker(
      readSdkCoreFile('unity', 'CameraWire.cs'),
      '        // @ashfox:camera-rules',
      `${unityRules(mapTables(WIRE_GROUPS.camera, 'unity'))}\n        private static class Limits { ${cameraLimits} }`,
      'CameraWire.cs',
    ),
    injectRequiredMarker(
      readSdkCoreFile('unity', 'Water.cs'),
      '        // @ashfox:water-rules',
      unityRules(mapTables(WIRE_GROUPS.water, 'unity')),
      'Water.cs',
    ),
  ].join('\n');
};
