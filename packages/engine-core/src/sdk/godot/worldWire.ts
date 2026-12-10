import { readSdkLibraryFile } from '../library';
import { extractMarkedSection, injectRequiredMarker, worldWireTables } from '../worldWire';

const GODOT_CONST_NAMES: Readonly<Record<string, string>> = {
  Manifest: 'MANIFEST',
  HeightBin: 'HEIGHT_BIN',
  Chunk: 'CHUNK',
};

/** `const NAME := {"key": [kind, required, value?]}` rule dictionaries for `AshfoxWorldWire`. */
const buildGodotWireRules = (): string =>
  worldWireTables()
    .map(([name, rows]) => {
      const entries = rows.map((row) => [
        row.key,
        row.value === undefined ? [row.kind, row.required] : [row.kind, row.required, row.value],
      ]);
      const constName = GODOT_CONST_NAMES[name];
      if (!constName) throw new Error(`Godot SDK has no constant for world wire table "${name}".`);
      return `\tconst ${constName} := ${JSON.stringify(Object.fromEntries(entries))}`;
    })
    .join('\n');

/** The `AshfoxWorldWire` inner class with its rule tables projected from the world wire spec. */
export const buildGodotWorldWire = (major: 'v4'): string =>
  injectRequiredMarker(
    extractMarkedSection(
      readSdkLibraryFile('godot', major, 'ashfox_world_wire.gd'),
      '# @ashfox:wire-start',
      '# @ashfox:wire-end',
      'world wire in ashfox_world_wire.gd',
    ),
    '\t# @ashfox:world-wire-rules',
    buildGodotWireRules(),
    'ashfox_world_wire.gd',
  );
