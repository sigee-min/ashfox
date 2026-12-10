import { readSdkLibraryFile } from '../library';
import {
  extractMarkedSection,
  gameAssetWireTables,
  gameNestedWireTables,
  gameWireLimits,
  gameWireTables,
  injectRequiredMarker,
  worldWireTables,
  worldWireTimeStages,
} from '../worldWire';

const GODOT_CONST_NAMES: Readonly<Record<string, string>> = {
  Manifest: 'MANIFEST',
  HeightBin: 'HEIGHT_BIN',
  Chunk: 'CHUNK',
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

/** The `AshfoxWorldWire` and `AshfoxGameWire` inner classes with rule tables projected from the spec. */
export const buildGodotWire = (major: 'v4'): string =>
  injectRequiredMarker(
    injectRequiredMarker(
      extractMarkedSection(
        readSdkLibraryFile('godot', major, 'ashfox_world_wire.gd'),
        '# @ashfox:wire-start',
        '# @ashfox:wire-end',
        'world wire in ashfox_world_wire.gd',
      ),
      '\t# @ashfox:world-wire-rules',
      `${buildGodotWireRules(worldWireTables())}\n\tconst TIME_STAGES := ${JSON.stringify(worldWireTimeStages())}`,
      'ashfox_world_wire.gd',
    ),
    '\t# @ashfox:game-wire-rules',
    buildGodotGameWireRules(),
    'ashfox_world_wire.gd',
  );
