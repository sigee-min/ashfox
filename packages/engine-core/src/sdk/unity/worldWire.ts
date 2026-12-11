import { readSdkCoreFile } from '../library';
import {
  extractMarkedSection,
  gameAssetWireTables,
  gameNestedWireTables,
  gameWireLimits,
  gameWireTables,
  injectRequiredMarker,
  worldAmbienceWireTables,
  worldWireTables,
  worldWireTimeStages,
} from '../worldWire';

type Rows = ReturnType<typeof worldWireTables>;
type WireValue = Rows[number][1][number]['value'];

const RULE_TUPLE = '(string Key, string Kind, bool Required, object Value)';

const csScalar = (value: number | string): string =>
  typeof value === 'string' ? JSON.stringify(value) : `${value}d`;

const csLiteral = (value: WireValue): string => {
  if (value === undefined) return 'null';
  if (typeof value === 'string' || typeof value === 'number') return csScalar(value);
  return `new object[] { ${value.map(csScalar).join(', ')} }`;
};

/** `(key, kind, required, value), ...` rule tuples of one wire table. */
const unityRuleTuples = (rows: Rows[number][1]): string =>
  rows
    .map(
      (row) =>
        `(${JSON.stringify(row.key)}, ${JSON.stringify(row.kind)}, ${row.required}, ${csLiteral(row.value)})`,
    )
    .join(', ');

/** `private static readonly (...)[] Name = {...}` rule tuples. */
const buildUnityWireRules = (tables: Rows): string =>
  tables
    .map(
      ([name, rows]) =>
        `        private static readonly ${RULE_TUPLE}[] ${name} = { ${unityRuleTuples(rows)} };`,
    )
    .join('\n');

/** Game wire envelope tables plus `GameAssets`, `GameNested` and `GameLimits`. */
const buildUnityGameWireRules = (): string => {
  const dictEntries = (tables: Rows): string =>
    tables
      .map(
        ([name, rows]) =>
          `[${JSON.stringify(name)}] = new ${RULE_TUPLE}[] { ${unityRuleTuples(rows)} }`,
      )
      .join(', ');
  const limits = Object.entries(gameWireLimits())
    .map(([key, value]) => `[${JSON.stringify(key)}] = ${value}d`)
    .join(', ');
  return [
    buildUnityWireRules(gameWireTables()),
    `        private static readonly Dictionary<string, ${RULE_TUPLE}[]> GameAssets = new Dictionary<string, ${RULE_TUPLE}[]> { ${dictEntries(gameAssetWireTables())} };`,
    `        private static readonly Dictionary<string, ${RULE_TUPLE}[]> GameNested = new Dictionary<string, ${RULE_TUPLE}[]> { ${dictEntries(gameNestedWireTables())} };`,
    `        private static readonly Dictionary<string, double> GameLimits = new Dictionary<string, double> { ${limits} };`,
  ].join('\n');
};

/** The `AshfoxWorldWire` and `AshfoxGameWire` classes with rule tables projected from the spec. */
const buildMainUnityWire = (): string =>
  injectRequiredMarker(
    injectRequiredMarker(
      extractMarkedSection(
        readSdkCoreFile('unity', 'WorldWire.cs'),
        '// @ashfox:wire-start',
        '// @ashfox:wire-end',
        'world wire in WorldWire.cs',
      ),
      '        // @ashfox:world-wire-rules',
      `${buildUnityWireRules(worldWireTables())}\n        private static readonly string[] TimeStages = { ${worldWireTimeStages()
        .map((s) => JSON.stringify(s))
        .join(', ')} };`,
      'WorldWire.cs',
    ),
    '        // @ashfox:game-wire-rules',
    buildUnityGameWireRules(),
    'WorldWire.cs',
  );

export const buildUnityWire = (): string =>
  [
    buildMainUnityWire(),
    injectRequiredMarker(
      readSdkCoreFile('unity', 'AmbienceWire.cs'),
      '        // @ashfox:ambience-wire-rules',
      buildUnityWireRules(worldAmbienceWireTables()),
      'AmbienceWire.cs',
    ),
  ].join('\n');
