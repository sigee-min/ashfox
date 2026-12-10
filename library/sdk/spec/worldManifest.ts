/**
 * Canonical engine-agnostic `.world.json` wire contract (Layer 1 spec SSOT).
 *
 * The exporter (`worldChunk.ts`), `render-core`, the site build and every engine
 * SDK read world manifests through this one schema: the Three.js SDK inlines
 * this module verbatim, and the Godot and Unity generators project the
 * `WORLD_*_WIRE` tables into their runtimes. Readers fail closed: a missing
 * or malformed required field, an unknown top-level or `heightBin` key, a
 * grid whose `chunkSize * chunksPerAxis` differs from `size`, or a duplicate
 * or out-of-grid chunk is rejected before any resource is fetched. Section
 * payloads (`worldState`, `zones`, ...) are checked as containers here and
 * typed by their consumers.
 *
 * Module has zero imports so Node, the SDK generators and the Three.js bundle
 * load it as-is.
 */

export const WORLD_MANIFEST_SCHEMA_VERSION = 2;

/** `.height.bin` sidecar layout name written to `heightBin.layout`. */
export const WORLD_HEIGHT_BIN_LAYOUT = 'column_top_u16';

/**
 * Value kinds a wire field may take: `const` equals `value`, `text` is a
 * non-empty string, `flag` a boolean, `positive`/`finite` finite numbers,
 * `count` an integer >= 1, `index` an integer >= 0, `record` a plain object,
 * `list` an array and `texts` an array of non-empty strings.
 */
export type WorldWireKind =
  | 'const'
  | 'text'
  | 'flag'
  | 'positive'
  | 'finite'
  | 'count'
  | 'index'
  | 'record'
  | 'list'
  | 'texts';

export interface WorldWireRule {
  readonly kind: WorldWireKind;
  readonly required: boolean;
  readonly value?: number | string;
}

const wireRequired = (kind: WorldWireKind, value?: number | string): WorldWireRule =>
  value === undefined ? { kind, required: true } : { kind, required: true, value };
const wireOptional = (kind: WorldWireKind): WorldWireRule => ({ kind, required: false });

/** Closed top-level key set of a world manifest. */
export const WORLD_MANIFEST_WIRE = {
  schemaVersion: wireRequired('const', WORLD_MANIFEST_SCHEMA_VERSION),
  id: wireRequired('text'),
  streaming: wireOptional('flag'),
  edge: wireOptional('text'),
  playableBounds: wireOptional('record'),
  cameraSpawn: wireOptional('record'),
  size: wireRequired('positive'),
  chunkSize: wireRequired('positive'),
  chunksPerAxis: wireRequired('count'),
  seaLevel: wireRequired('finite'),
  oceanFloor: wireOptional('finite'),
  heightMin: wireRequired('finite'),
  heightMax: wireRequired('finite'),
  atmosphere: wireOptional('record'),
  worldState: wireOptional('record'),
  regions: wireOptional('list'),
  settlements: wireOptional('list'),
  roads: wireOptional('list'),
  rivers: wireOptional('list'),
  caves: wireOptional('list'),
  waterfalls: wireOptional('list'),
  lakes: wireOptional('list'),
  crossings: wireOptional('list'),
  bridges: wireOptional('list'),
  pois: wireOptional('list'),
  landmarks: wireOptional('list'),
  zones: wireOptional('list'),
  navGraph: wireOptional('record'),
  horizonFile: wireOptional('text'),
  heightBin: wireRequired('record'),
  textureFiles: wireOptional('texts'),
  canopyFile: wireOptional('text'),
  chunks: wireRequired('list'),
} as const satisfies Readonly<Record<string, WorldWireRule>>;

/** Closed key set of `heightBin`, the decode contract of every chunk `.height.bin`. */
export const WORLD_HEIGHT_BIN_WIRE = {
  layout: wireRequired('const', WORLD_HEIGHT_BIN_LAYOUT),
  samplesPerAxis: wireRequired('count'),
  spacing: wireRequired('positive'),
  decodeMin: wireRequired('finite'),
  decodeMax: wireRequired('finite'),
} as const satisfies Readonly<Record<string, WorldWireRule>>;

/** Required grid coordinates of each `chunks[]` entry; the rest of the chunk meta stays open. */
export const WORLD_CHUNK_WIRE = {
  cx: wireRequired('index'),
  cz: wireRequired('index'),
} as const satisfies Readonly<Record<string, WorldWireRule>>;

/**
 * Decode contract of every chunk `.height.bin`: one explicit little-endian u16
 * per LOD0 voxel column (`samplesPerAxis^2`, row-major, z outer), sampled at
 * column centres `origin + (i + 0.5) * spacing`, holding the rendered column
 * top `decodeMin + v / 65535 * (decodeMax - decodeMin)`.
 */
export interface WorldHeightBinFormat {
  readonly layout: typeof WORLD_HEIGHT_BIN_LAYOUT;
  readonly samplesPerAxis: number;
  readonly spacing: number;
  readonly decodeMin: number;
  readonly decodeMax: number;
}

export interface WorldManifestChunkWire {
  readonly cx: number;
  readonly cz: number;
}

/** Fields every reader may rely on after `readWorldManifest`. */
export interface WorldManifestWire {
  readonly schemaVersion: typeof WORLD_MANIFEST_SCHEMA_VERSION;
  readonly id: string;
  readonly streaming?: boolean;
  readonly edge?: string;
  readonly size: number;
  readonly chunkSize: number;
  readonly chunksPerAxis: number;
  readonly seaLevel: number;
  readonly oceanFloor?: number;
  readonly heightMin: number;
  readonly heightMax: number;
  readonly horizonFile?: string;
  readonly canopyFile?: string;
  readonly textureFiles?: readonly string[];
  readonly heightBin: WorldHeightBinFormat;
  readonly chunks: readonly WorldManifestChunkWire[];
}

/** Decoded `.height.bin` column tops in world metres. */
export interface WorldHeightField {
  readonly samplesPerAxis: number;
  readonly spacing: number;
  readonly heights: Float32Array;
}

const isWireRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isWireWhole = (value: unknown, min: number): boolean =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min;

const WIRE_KIND_CHECKS: Readonly<
  Record<WorldWireKind, (value: unknown, rule: WorldWireRule) => boolean>
> = {
  const: (value, rule) => value === rule.value,
  text: (value) => typeof value === 'string' && value.length > 0,
  flag: (value) => typeof value === 'boolean',
  positive: (value) => typeof value === 'number' && Number.isFinite(value) && value > 0,
  finite: (value) => typeof value === 'number' && Number.isFinite(value),
  count: (value) => isWireWhole(value, 1),
  index: (value) => isWireWhole(value, 0),
  record: isWireRecord,
  list: (value) => Array.isArray(value),
  texts: (value) =>
    Array.isArray(value) && value.every((item) => typeof item === 'string' && item.length > 0),
};

const failWorldWire = (message: string): never => {
  throw new Error(`World manifest: ${message}`);
};

const checkWireRecord = (
  value: unknown,
  wire: Readonly<Record<string, WorldWireRule>>,
  label: string,
  closed: boolean,
): Readonly<Record<string, unknown>> => {
  if (!isWireRecord(value)) return failWorldWire(`${label} must be an object`);
  if (closed) {
    const unknown = Object.keys(value).find((key) => !Object.hasOwn(wire, key));
    if (unknown !== undefined) failWorldWire(`${label} has unknown field '${unknown}'`);
  }
  for (const [key, rule] of Object.entries(wire)) {
    if (!Object.hasOwn(value, key)) {
      if (rule.required) failWorldWire(`${label} is missing required field '${key}'`);
      continue;
    }
    if (!WIRE_KIND_CHECKS[rule.kind](value[key], rule))
      failWorldWire(`${label}.${key} is not a valid ${rule.kind}`);
  }
  return value;
};

const checkWorldGrid = (doc: Readonly<Record<string, unknown>>): void => {
  const size = Number(doc.size);
  const span = Number(doc.chunkSize) * Number(doc.chunksPerAxis);
  if (Math.abs(span - size) > 1e-6 * size)
    failWorldWire(`chunkSize * chunksPerAxis (${span}) does not equal size (${size})`);
  if (Number(doc.heightMax) < Number(doc.heightMin)) failWorldWire('heightMax is below heightMin');
};

const checkWorldChunks = (chunks: readonly unknown[], perAxis: number): void => {
  const seen = new Set<number>();
  chunks.forEach((chunk, i) => {
    const c = checkWireRecord(chunk, WORLD_CHUNK_WIRE, `chunks[${i}]`, false);
    const cx = Number(c.cx);
    const cz = Number(c.cz);
    if (cx >= perAxis || cz >= perAxis)
      failWorldWire(`chunks[${i}] (${cx}, ${cz}) is outside the grid`);
    const key = cz * perAxis + cx;
    if (seen.has(key)) failWorldWire(`chunks[${i}] duplicates chunk (${cx}, ${cz})`);
    seen.add(key);
  });
};

function assertWorldManifest(value: unknown): asserts value is WorldManifestWire {
  const doc = checkWireRecord(value, WORLD_MANIFEST_WIRE, 'manifest', true);
  checkWorldGrid(doc);
  const bin = checkWireRecord(doc.heightBin, WORLD_HEIGHT_BIN_WIRE, 'heightBin', true);
  if (Number(bin.decodeMax) <= Number(bin.decodeMin))
    failWorldWire('heightBin.decodeMax must exceed decodeMin');
  const chunks: readonly unknown[] = Array.isArray(doc.chunks) ? doc.chunks : [];
  checkWorldChunks(chunks, Number(doc.chunksPerAxis));
}

/** Validates a parsed `.world.json` against the canonical wire schema, throwing on any violation. */
export const readWorldManifest = (value: unknown): WorldManifestWire => {
  assertWorldManifest(value);
  return value;
};

/** Decodes one chunk `.height.bin`; any byte length other than `samplesPerAxis^2 * 2` is rejected. */
export const decodeWorldHeightBin = (
  bytes: Uint8Array,
  fmt: WorldHeightBinFormat,
): WorldHeightField => {
  const count = fmt.samplesPerAxis * fmt.samplesPerAxis;
  if (bytes.byteLength !== count * 2)
    failWorldWire(`height bin holds ${bytes.byteLength} bytes, expected ${count * 2}`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const heights = new Float32Array(count);
  const span = fmt.decodeMax - fmt.decodeMin;
  for (let i = 0; i < count; i += 1) {
    heights[i] = fmt.decodeMin + (view.getUint16(i * 2, true) / 65535) * span;
  }
  return { samplesPerAxis: fmt.samplesPerAxis, spacing: fmt.spacing, heights };
};
