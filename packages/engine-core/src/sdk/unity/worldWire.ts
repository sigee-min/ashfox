import type { SdkMajor } from '../contract';
import { readSdkLibraryFile } from '../library';
import { extractMarkedSection, injectRequiredMarker, worldWireTables } from '../worldWire';

const csLiteral = (value: number | string | undefined): string => {
  if (value === undefined) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  return `${value}d`;
};

/** `private static readonly (...)[] Name = {...}` rule tuples for `AshfoxWorldWire`. */
const buildUnityWireRules = (): string =>
  worldWireTables()
    .map(([name, rows]) => {
      const tuples = rows
        .map(
          (row) =>
            `(${JSON.stringify(row.key)}, ${JSON.stringify(row.kind)}, ${row.required}, ${csLiteral(row.value)})`,
        )
        .join(', ');
      return `        private static readonly (string Key, string Kind, bool Required, object Value)[] ${name} = { ${tuples} };`;
    })
    .join('\n');

/** The `AshfoxWorldWire` class with its rule tables projected from the world wire spec. */
export const buildUnityWorldWire = (major: SdkMajor<'unity'>): string =>
  injectRequiredMarker(
    extractMarkedSection(
      readSdkLibraryFile('unity', major, 'AshfoxWorldWire.cs'),
      '// @ashfox:wire-start',
      '// @ashfox:wire-end',
      'world wire in AshfoxWorldWire.cs',
    ),
    '        // @ashfox:world-wire-rules',
    buildUnityWireRules(),
    'AshfoxWorldWire.cs',
  );
