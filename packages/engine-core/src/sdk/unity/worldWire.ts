import type { SdkMajor } from '../contract';
import { readSdkLibraryFile } from '../library';
import {
  extractMarkedSection,
  gameAssetWireTables,
  gameWireTables,
  injectRequiredMarker,
  worldWireTables,
  worldWireTimeStages,
} from '../worldWire';

type Rows = ReturnType<typeof worldWireTables>;

const RULE_TUPLE = '(string Key, string Kind, bool Required, object Value)';

const csLiteral = (value: number | string | undefined): string => {
  if (value === undefined) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  return `${value}d`;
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

/** Game wire envelope tables plus `GameAssets`, the per-kind rule tuples keyed by `kind`. */
const buildUnityGameWireRules = (): string => {
  const kinds = gameAssetWireTables()
    .map(
      ([kind, rows]) =>
        `[${JSON.stringify(kind)}] = new ${RULE_TUPLE}[] { ${unityRuleTuples(rows)} }`,
    )
    .join(', ');
  return [
    buildUnityWireRules(gameWireTables()),
    `        private static readonly Dictionary<string, ${RULE_TUPLE}[]> GameAssets = new Dictionary<string, ${RULE_TUPLE}[]> { ${kinds} };`,
  ].join('\n');
};

/** The `AshfoxWorldWire` and `AshfoxGameWire` classes with rule tables projected from the spec. */
export const buildUnityWire = (major: SdkMajor<'unity'>): string =>
  injectRequiredMarker(
    injectRequiredMarker(
      extractMarkedSection(
        readSdkLibraryFile('unity', major, 'AshfoxWorldWire.cs'),
        '// @ashfox:wire-start',
        '// @ashfox:wire-end',
        'world wire in AshfoxWorldWire.cs',
      ),
      '        // @ashfox:world-wire-rules',
      `${buildUnityWireRules(worldWireTables())}\n        private static readonly string[] TimeStages = { ${worldWireTimeStages()
        .map((s) => JSON.stringify(s))
        .join(', ')} };`,
      'AshfoxWorldWire.cs',
    ),
    '        // @ashfox:game-wire-rules',
    buildUnityGameWireRules(),
    'AshfoxWorldWire.cs',
  );
