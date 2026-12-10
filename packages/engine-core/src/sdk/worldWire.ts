import {
  WORLD_CHUNK_WIRE,
  WORLD_HEIGHT_BIN_WIRE,
  WORLD_MANIFEST_WIRE,
  type WorldWireRule,
} from '../export/targets/gltf/world/worldManifest';

type WireValue = WorldWireRule['value'];

/** One projected wire rule: field key, value kind, required flag and `const` value. */
interface WireRuleRow {
  readonly key: string;
  readonly kind: string;
  readonly required: boolean;
  readonly value: WireValue;
}

/** Canonical world wire tables every engine SDK projects, keyed by their host constant names. */
const WORLD_WIRE_TABLES: Readonly<Record<string, Readonly<Record<string, WorldWireRule>>>> = {
  Manifest: WORLD_MANIFEST_WIRE,
  HeightBin: WORLD_HEIGHT_BIN_WIRE,
  Chunk: WORLD_CHUNK_WIRE,
};

/** Every wire table as ordered rule rows, so a new spec field reaches each engine with no host edit. */
export const worldWireTables = (): readonly (readonly [string, readonly WireRuleRow[]])[] =>
  Object.entries(WORLD_WIRE_TABLES).map(([name, table]) => [
    name,
    Object.entries(table).map(([key, rule]) => ({
      key,
      kind: rule.kind,
      required: rule.required,
      value: rule.value,
    })),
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
