import {
  effectRules,
  environment,
  type AmbientPresetRule,
} from '../../../../packages/library/sdk/spec/ambient';
import { WORLD_ATMOSPHERE_WIRE } from '../../../../packages/library/sdk/spec/lookWire';
import { WORLD_WATER_WIRE } from '../../../../packages/library/sdk/spec/waterWire';
import { type WireRule, type WireTable } from '../../../../packages/library/sdk/spec/wire';
import {
  PORTABLE_WIRE_SCHEMAS,
  assertValidPortableWireSchemas,
} from '../../../../packages/library/sdk/spec/wireRegistry';
import { WORLD_TIME_STAGES } from '../../../../packages/library/sdk/spec/worldManifest';
import { GAME_ASSET_WIRES, GAME_WIRE_LIMITS } from './gameManifest';
import { readSdkCoreFile } from './library';

type WireValue = WireRule['value'];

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

const extractRuleMeta = (rule: WireRule): Record<string, unknown> | null => {
  const meta: Record<string, unknown> = {};
  if (rule.nullable) meta.nullable = true;
  if (rule.min !== undefined) meta.min = rule.min;
  if (rule.max !== undefined) meta.max = rule.max;
  if (rule.ref !== undefined) meta.ref = rule.ref;
  if (rule.items !== undefined) meta.items = rule.items;
  if (rule.values !== undefined) meta.values = rule.values;
  if (rule.nonEmpty) meta.nonEmpty = true;
  if (rule.uniqueBy !== undefined) meta.uniqueBy = rule.uniqueBy;
  if (rule.discriminant !== undefined) meta.discriminant = rule.discriminant;
  if (rule.variants !== undefined) meta.variants = rule.variants;
  if (rule.open) meta.open = true;
  return Object.keys(meta).length > 0 ? meta : null;
};

// --- Godot wire projection ---

const godotRuleDict = (table: WireTable): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(table).map(([key, rule]) => {
      const meta = extractRuleMeta(rule);
      if (meta !== null) return [key, [rule.kind, rule.required, rule.value ?? null, meta]];
      return [
        key,
        rule.value === undefined
          ? [rule.kind, rule.required]
          : [rule.kind, rule.required, rule.value],
      ];
    }),
  );

const godotTableMap = (tables: Readonly<Record<string, WireTable>>): string =>
  JSON.stringify(
    Object.fromEntries(Object.entries(tables).map(([name, table]) => [name, godotRuleDict(table)])),
  );

const godotLookProjection = (): string =>
  JSON.stringify(
    Object.entries(WORLD_ATMOSPHERE_WIRE)
      .filter(([, rule]) => rule.fromLook !== undefined)
      .map(([dest, rule]) => [dest, rule.fromLook, rule.required]),
  );

export const resolvedWaterClass = (): string => {
  const fields = Object.entries(WORLD_WATER_WIRE);
  const fieldType = (kind: string): string => {
    if (kind === 'vec3') return 'Vector3';
    if (kind === 'enum' || kind === 'text') return 'String';
    if (kind === 'positive' || kind === 'nonneg') return 'float';
    throw new Error('Unsupported Godot water field kind ' + kind);
  };
  const uniformLines = fields
    .filter(([, rule]) => rule.binding?.godot !== undefined)
    .map(([key, rule]) => {
      const val =
        rule.kind === 'enum'
          ? `float(AshfoxWorldWire.SCHEMAS["Water"]["${key}"][2].find(${key}))`
          : key;
      return `\t\t\t"${rule.binding!.godot}": ${val},`;
    });
  return [
    'class ResolvedWater:',
    ...fields.map(([key, rule]) => `\tvar ${key}: ${fieldType(rule.kind)}`),
    '\tfunc _init(row: Dictionary) -> void:',
    ...fields.map(([key, rule]) => {
      const value = `row.${key}`;
      const rhs = rule.kind === 'vec3' ? `Vector3(${value}[0], ${value}[1], ${value}[2])` : value;
      return `\t\t${key} = ${rhs}`;
    }),
    '\tfunc to_uniforms() -> Dictionary:',
    '\t\treturn {',
    ...uniformLines,
    '\t\t}',
  ].join('\n');
};

export const buildGodotWire = (
  rules: Readonly<Record<string, AmbientPresetRule>> = effectRules,
): string => {
  assertValidPortableWireSchemas();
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
          `\tconst SCHEMAS := ${godotTableMap(PORTABLE_WIRE_SCHEMAS)}`,
          `\tconst LOOK_PROJECTION := ${godotLookProjection()}`,
          `\tconst AMBIENT_RULES := ${JSON.stringify(rules)}`,
          `\tconst WEATHER_DEFAULTS := ${JSON.stringify(environment.profiles)}`,
          `\tconst TIME_STAGES := ${JSON.stringify(WORLD_TIME_STAGES)}`,
        ].join('\n'),
      ],
      [
        '\t# @ashfox:game-wire-rules',
        [
          `\tconst GAME_ASSETS := ${godotTableMap(GAME_ASSET_WIRES)}`,
          `\tconst GAME_LIMITS := ${JSON.stringify(GAME_WIRE_LIMITS)}`,
        ].join('\n'),
      ],
      ['\t# @ashfox:camera-wire', readSdkCoreFile('godot', 'camera_wire.gd').trimEnd()],
    ],
  );
  return [main, readSdkCoreFile('godot', 'ambience_wire.gd').trimEnd()].join('\n');
};

// --- Unity wire projection ---

const csScalar = (value: number | string): string =>
  typeof value === 'string' ? JSON.stringify(value) : `${value}d`;

const csLiteral = (value: WireValue): string => {
  if (value === undefined) return 'null';
  if (typeof value === 'string' || typeof value === 'number') return csScalar(value);
  return `new object[] { ${value.map(csScalar).join(', ')} }`;
};

const csRuleExpr = (key: string, rule: WireRule): string => {
  const base = `new AshfoxWorldWire.WireRule(${JSON.stringify(key)}, ${JSON.stringify(rule.kind)}, ${rule.required}, ${csLiteral(rule.value)})`;
  const props: string[] = [];
  if (rule.nullable) props.push('Nullable = true');
  if (rule.min !== undefined) props.push(`Min = ${rule.min}d`);
  if (rule.max !== undefined) props.push(`Max = ${rule.max}d`);
  if (rule.ref !== undefined) props.push(`Ref = ${JSON.stringify(rule.ref)}`);
  if (rule.items !== undefined) props.push(`Items = ${JSON.stringify(rule.items)}`);
  if (rule.values !== undefined) props.push(`Values = ${JSON.stringify(rule.values)}`);
  if (rule.nonEmpty) props.push('NonEmpty = true');
  if (rule.uniqueBy !== undefined) props.push(`UniqueBy = ${JSON.stringify(rule.uniqueBy)}`);
  if (rule.discriminant !== undefined)
    props.push(`Discriminant = ${JSON.stringify(rule.discriminant)}`);
  if (rule.variants !== undefined) {
    const entries = Object.entries(rule.variants)
      .map(([k, v]) => `[${JSON.stringify(k)}] = ${JSON.stringify(v)}`)
      .join(', ');
    props.push(`Variants = new Dictionary<string, string> { ${entries} }`);
  }
  if (rule.open) props.push('Open = true');
  return props.length > 0 ? `${base} { ${props.join(', ')} }` : base;
};

const unityRuleArray = (table: WireTable): string =>
  `new AshfoxWorldWire.WireRule[] { ${Object.entries(table)
    .map(([key, rule]) => csRuleExpr(key, rule))
    .join(', ')} }`;

const unityRuleDict = (tables: Readonly<Record<string, WireTable>>): string =>
  Object.entries(tables)
    .map(([name, table]) => `[${JSON.stringify(name)}] = ${unityRuleArray(table)}`)
    .join(',\n            ');

const csStringList = (values: readonly string[]): string =>
  values.map((value) => JSON.stringify(value)).join(', ');

export const buildUnityWaterBinding = (): string => {
  const fields = Object.entries(WORLD_WATER_WIRE);
  const csFieldType = (kind: string): string => {
    if (kind === 'vec3') return 'float[]';
    if (kind === 'enum' || kind === 'text') return 'string';
    if (kind === 'positive' || kind === 'nonneg') return 'float';
    throw new Error('Unsupported Unity water field kind ' + kind);
  };
  const decls = fields.map(([key, rule]) => `        public ${csFieldType(rule.kind)} ${key};`);
  const bindLines = fields
    .filter(([, rule]) => rule.binding?.unity !== undefined)
    .map(([key, rule]) => {
      const prop = JSON.stringify(rule.binding!.unity);
      if (rule.kind === 'vec3') {
        return `            m.SetVector(${prop}, new Vector4(${key}[0], ${key}[1], ${key}[2], 0f));`;
      }
      if (rule.kind === 'enum') {
        return `            m.SetFloat(${prop}, FoamStyleIndex(${key}));`;
      }
      return `            m.SetFloat(${prop}, ${key});`;
    });
  return [
    ...decls,
    '        internal void BindMaterial(Material m)',
    '        {',
    '            m.name = id + " (" + kind + ", " + preset + ")";',
    ...bindLines,
    '        }',
  ].join('\n');
};

export const buildUnityLookProjection = (): string =>
  Object.entries(WORLD_ATMOSPHERE_WIRE)
    .filter(([, rule]) => rule.fromLook !== undefined && rule.fromLook[0] !== 'preset')
    .map(([dest, rule]) => `                ${dest} = ${rule.fromLook!.join('.')},`)
    .join('\n');

export const buildUnityWire = (): string => {
  assertValidPortableWireSchemas();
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
          `        internal static readonly Dictionary<string, WireRule[]> Schemas = new Dictionary<string, WireRule[]> {\n            ${unityRuleDict(PORTABLE_WIRE_SCHEMAS)}\n        };`,
          `        ${ambientWireBlock}`,
          `        private static readonly string[] TimeStages = { ${csStringList(WORLD_TIME_STAGES)} };`,
        ].join('\n'),
      ],
      [
        '        // @ashfox:game-wire-rules',
        [
          `        private static readonly Dictionary<string, AshfoxWorldWire.WireRule[]> GameAssets = new Dictionary<string, AshfoxWorldWire.WireRule[]> {\n            ${unityRuleDict(GAME_ASSET_WIRES)}\n        };`,
          `        private static readonly Dictionary<string, double> GameLimits = new Dictionary<string, double> { ${limits} };`,
        ].join('\n'),
      ],
    ],
  );
  return [
    main,
    readSdkCoreFile('unity', 'AmbienceWire.cs').trimEnd(),
    readSdkCoreFile('unity', 'CameraWire.cs').trimEnd(),
    injectRequiredMarker(
      readSdkCoreFile('unity', 'Water.cs'),
      '        // @ashfox:water-binding',
      buildUnityWaterBinding(),
      'Water.cs',
    ),
  ].join('\n');
};
