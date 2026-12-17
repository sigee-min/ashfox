import { WORLD_LIFE_WIRE } from '../../../../packages/library/sdk/spec/worldManifest';
import {
  WORLD_WEATHER_RESPONSE_WIRE,
  WORLD_WEATHER_PRESET_WIRE,
} from '../../../../packages/library/sdk/spec/ambientWire';
import { WORLD_AMBIENCE_WIRES } from '../../../../packages/library/sdk/spec/ambienceWire';
import {
  WORLD_CHUNK_WIRE,
  WORLD_HEIGHT_BIN_WIRE,
  WORLD_MANIFEST_WIRE,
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

type WireValue = WireTable[string]['value'];

/** One projected wire rule: field key, value kind, required flag and `const` value. */
interface WireRuleRow {
  readonly key: string;
  readonly kind: string;
  readonly required: boolean;
  readonly value: WireValue;
}

/** One projected table: its host constant name and ordered rule rows. */
type WireTableRows = readonly (readonly [string, readonly WireRuleRow[]])[];

export const tableRows = (tables: Readonly<Record<string, WireTable>>): WireTableRows =>
  Object.entries(tables).map(([name, table]) => [
    name,
    Object.entries(table).map(([key, rule]) => ({
      key,
      kind: rule.kind,
      required: rule.required,
      value: rule.value,
    })),
  ]);

/** Every world wire table as ordered rule rows, so a new spec field reaches each engine with no host edit. */
export const worldWireTables = (): WireTableRows =>
  tableRows({
    Manifest: WORLD_MANIFEST_WIRE,
    HeightBin: WORLD_HEIGHT_BIN_WIRE,
    Chunk: WORLD_CHUNK_WIRE,
    Life: WORLD_LIFE_WIRE,
    WeatherResponseFields: WORLD_WEATHER_RESPONSE_WIRE,
    WeatherPreset: WORLD_WEATHER_PRESET_WIRE,
  });

export const worldAmbienceWireTables = (): WireTableRows => tableRows(WORLD_AMBIENCE_WIRES);

/** The canonical `worldState` time-stage ids every engine validator projects. */
export const worldWireTimeStages = (): readonly string[] => WORLD_TIME_STAGES;

/** Every game asset manifest wire table (envelope, file and sprite-atlas records) as rule rows. */
export const gameWireTables = (): WireTableRows =>
  tableRows({
    GameManifest: GAME_ASSETS_WIRE,
    GameFile: GAME_FILE_WIRE,
    GameSpriteAtlas: GAME_SPRITE_ATLAS_WIRE,
  });

/** Each game asset kind's closed wire table as rule rows, keyed by the `kind` value. */
export const gameAssetWireTables = (): WireTableRows => tableRows(GAME_ASSET_WIRES);

/** Each closed nested game manifest record table as rule rows. */
export const gameNestedWireTables = (): WireTableRows => tableRows(GAME_NESTED_WIRES);

/** Canonical numeric bounds projected alongside the game asset wire tables. */
export const gameWireLimits = (): Readonly<Record<string, number>> => GAME_WIRE_LIMITS;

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
