/**
 * Canonical engine-agnostic `.world.json` wire contract (Layer 1 spec SSOT).
 *
 * The exporter (`worldChunk.ts`), `render-core`, the site build and every engine
 * SDK read world manifests through this one schema: the Three.js SDK inlines
 * this module verbatim, and the Bevy SDK deserializes the same wire fields.
 * Readers fail closed: a missing
 * or malformed required field, an unknown top-level or `heightBin` key, a
 * grid whose `chunkSize * chunksPerAxis` differs from `size`, or a duplicate
 * or out-of-grid chunk, a `worldState` stage outside `WORLD_TIME_STAGES`, or
 * an `atmosphere` record outside its closed look schema is rejected before
 * any resource is fetched. Consumers type other sections checked as containers here.
 */

import { isWorldTimeStage } from './timeStages.ts';
import { isLifeName, worldModelBindings } from './lifeModels.ts';
import { checkWorldWeather, checkLifeAmbientEmitters } from './ambientWire.ts';
import { type WorldAmbienceWire } from './ambience.ts';
import { checkWorldAmbience } from './ambienceWire.ts';
import { readResolvedCamera, type ResolvedCamera } from './camera.ts';
import { checkWorldAtmosphere, readLookHex, type WorldAtmosphereWire } from './lookWire.ts';
import { isWireRecord, wireOptional, wireRequired, type WireTable } from './wire.ts';
import { checkWireRecord, failWorldWire } from './worldWire.ts';
import { checkWorldWater, type ResolvedWater } from './waterWire.ts';

export { WORLD_WATER_WIRE, type ResolvedWater } from './waterWire.ts';
export * from './lightBake.ts';
export { worldNpcFile, type WorldNpcFileKind } from './lifeModels.ts';
export type { WorldAtmosphereWire } from './lookWire.ts';
export type { WorldAmbientEmitter } from './ambient.ts';

export const WORLD_MANIFEST_SCHEMA_VERSION = 1;

export { WORLD_TIME_STAGES, type WorldTimeStage } from './timeStages.ts';
/** Per-chunk wire files, each stored at `chunks/c_<cx>_<cz><suffix>` beside the manifest. */
const WORLD_CHUNK_FILES = {
  glb: '.glb',
  height: '.height.bin',
  nav: '.nav.bin',
  sub: '.sub.bin',
  gi: '.gi.bin',
  ray: '.ray.bin',
  meta: '.meta.json',
} as const;

/** Manifest-relative path of one chunk wire file; exporter and every reader resolve it here. */
export const worldChunkFile = (
  cx: number,
  cz: number,
  file: keyof typeof WORLD_CHUNK_FILES,
): string => `chunks/c_${cx}_${cz}${WORLD_CHUNK_FILES[file]}`;

/** `.height.bin` sidecar layout name written to `heightBin.layout`. */
export const WORLD_HEIGHT_BIN_LAYOUT = 'column_top_u16';

/** Closed top-level key set of a world manifest. */
export const WORLD_MANIFEST_WIRE = {
  schemaVersion: wireRequired('const', WORLD_MANIFEST_SCHEMA_VERSION),
  id: wireRequired('text'),
  streaming: wireOptional('flag'),
  edge: wireOptional('text'),
  playableBounds: wireOptional('record'),
  cameraSpawn: wireOptional('record'),
  previews: wireOptional('list'),
  size: wireRequired('positive'),
  chunkSize: wireRequired('positive'),
  chunksPerAxis: wireRequired('count'),
  seaLevel: wireRequired('finite'),
  oceanFloor: wireOptional('finite'),
  heightMin: wireRequired('finite'),
  heightMax: wireRequired('finite'),
  atmosphere: wireOptional('record'),
  ambience: wireOptional('record'),
  worldState: wireOptional('record'),
  regions: wireOptional('list'),
  settlements: wireOptional('list'),
  roads: wireOptional('list'),
  rivers: wireOptional('list'),
  caves: wireOptional('list'),
  waterfalls: wireOptional('list'),
  lakes: wireOptional('list'),
  water: wireOptional('list'),
  waterFlowSpeed: wireOptional('nonneg'),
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
} as const satisfies WireTable;

/** Closed key set of `heightBin`, the decode contract of every chunk `.height.bin`. */
export const WORLD_HEIGHT_BIN_WIRE = {
  layout: wireRequired('const', WORLD_HEIGHT_BIN_LAYOUT),
  samplesPerAxis: wireRequired('count'),
  spacing: wireRequired('positive'),
  decodeMin: wireRequired('finite'),
  decodeMax: wireRequired('finite'),
} as const satisfies WireTable;

/** Required grid coordinates of each `chunks[]` entry; the rest of the chunk meta stays open. */
export const WORLD_CHUNK_WIRE = {
  cx: wireRequired('index'),
  cz: wireRequired('index'),
} as const satisfies WireTable;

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
  readonly atmosphere?: WorldAtmosphereWire;
  readonly cameraSpawn?: {
    readonly position: readonly [number, number, number];
    readonly target: readonly [number, number, number];
    readonly fovDeg: number;
    readonly minDistance: number;
    readonly maxDistance: number;
    readonly camera: ResolvedCamera;
  };
  readonly previews?: readonly { readonly name: string; readonly camera: ResolvedCamera }[];
  readonly water?: readonly ResolvedWater[];
  readonly waterFlowSpeed?: number;
  readonly ambience?: WorldAmbienceWire;
  readonly horizonFile?: string;
  readonly canopyFile?: string;
  readonly textureFiles?: readonly string[];
  readonly heightBin: WorldHeightBinFormat;
  readonly chunks: readonly { readonly cx: number; readonly cz: number }[];
}

/** Decoded `.height.bin` column tops in world metres. */
export interface WorldHeightField {
  readonly samplesPerAxis: number;
  readonly spacing: number;
  readonly heights: Float32Array;
}

/** Closed key set of `worldState.life`; rejects retired fields such as legacy sound zones. */
export const WORLD_LIFE_WIRE = {
  ambientPresets: wireOptional('record'),
  ambientEmitters: wireRequired('list'),
  residentModels: wireRequired('list'),
  residents: wireOptional('list'),
  animals: wireOptional('list'),
  flocks: wireOptional('list'),
  vehicles: wireOptional('list'),
} as const satisfies WireTable;

export const WORLD_SPAWN_WIRE = {
  position: wireRequired('vec3'),
  target: wireRequired('vec3'),
  fovDeg: wireRequired('positive'),
  minDistance: wireRequired('positive'),
  maxDistance: wireRequired('positive'),
  camera: wireRequired('record'),
};
export const WORLD_PREVIEW_WIRE = { name: wireRequired('text'), camera: wireRequired('record') };

function assertWorldManifest(value: unknown): asserts value is WorldManifestWire {
  const doc = checkWireRecord(value, WORLD_MANIFEST_WIRE, 'manifest', true);
  const size = Number(doc.size);
  const span = Number(doc.chunkSize) * Number(doc.chunksPerAxis);
  if (Math.abs(span - size) > 1e-6 * size)
    failWorldWire(`chunkSize * chunksPerAxis (${span}) does not equal size (${size})`);
  if (Number(doc.heightMax) < Number(doc.heightMin)) failWorldWire('heightMax is below heightMin');
  if (doc.cameraSpawn !== undefined) {
    const spawn = checkWireRecord(doc.cameraSpawn, WORLD_SPAWN_WIRE, 'cameraSpawn', true);
    const camera = readResolvedCamera(spawn.camera);
    if (camera.viewKind !== 'world_spawn')
      failWorldWire('cameraSpawn.camera must resolve a world_spawn view');
    if (spawn.fovDeg !== camera.fov)
      failWorldWire('cameraSpawn.fovDeg must match resolved camera.fov');
  }
  if (Array.isArray(doc.previews)) {
    const names = new Set<unknown>();
    for (const preview of doc.previews) {
      const entry = checkWireRecord(preview, WORLD_PREVIEW_WIRE, 'preview', true);
      const camera = readResolvedCamera(entry.camera);
      if (camera.viewKind !== 'world_preview')
        failWorldWire('preview.camera must resolve a world_preview view');
      if (names.has(entry.name)) failWorldWire('Duplicate world preview name');
      names.add(entry.name);
    }
  }
  const state = doc.worldState;
  if (isWireRecord(state)) {
    if ('urbanStageLighting' in state && typeof state.urbanStageLighting !== 'boolean')
      failWorldWire('worldState.urbanStageLighting must be a boolean');
    if ('defaultStage' in state && !isWorldTimeStage(state.defaultStage))
      failWorldWire('worldState.defaultStage is not a time stage');
    if ('timeStages' in state) {
      if (!Array.isArray(state.timeStages)) failWorldWire('worldState.timeStages must be a list');
      (state.timeStages as readonly unknown[]).forEach((entry, i) => {
        if (!isWireRecord(entry) || !isWorldTimeStage(entry.stage))
          return failWorldWire(`worldState.timeStages[${i}].stage is not a time stage`);
        for (const key of ['skyColor', 'horizonColor', 'fogColor']) {
          if (key in entry)
            readLookHex(entry[key], `worldState.timeStages[${i}].${key}`, failWorldWire);
        }
      });
    }
  }
  checkWorldWeather(state);
  checkWorldAtmosphere(doc.atmosphere);
  checkWorldWater(doc.water);
  checkWorldAmbience(doc.ambience);
  if (isWireRecord(state) && 'life' in state) {
    const life = state.life;
    if (!isWireRecord(life)) failWorldWire('worldState.life must be an object');
    else {
      checkLifeAmbientEmitters(life);
      checkWireRecord(life, WORLD_LIFE_WIRE, 'worldState.life', true);
      if (!Array.isArray(life.residentModels))
        failWorldWire('worldState.life.residentModels must be a list');
      const listed = life.residentModels as readonly unknown[];
      listed.forEach((id, i) => {
        if (!isLifeName(id)) failWorldWire(`worldState.life.residentModels[${i}] is not a model`);
        if (i > 0 && String(listed[i - 1]) >= String(id))
          failWorldWire('worldState.life.residentModels must be sorted and unique');
      });
      worldModelBindings(life);
      const residents: readonly unknown[] = Array.isArray(life.residents) ? life.residents : [];
      const used = new Set<string>();
      residents.forEach((resident, i) => {
        const model = isWireRecord(resident) ? resident.model : undefined;
        if (
          !isLifeName(model) ||
          !listed.includes(model) ||
          !isWireRecord(resident) ||
          (resident.carry !== 'none' && resident.carry !== 'night' && resident.carry !== 'dusk') ||
          typeof resident.speedMps !== 'number' ||
          !Number.isFinite(resident.speedMps) ||
          resident.speedMps <= 0
        )
          failWorldWire(`worldState.life.residents[${i}].model is not a listed model`);
        used.add(String(model));
      });
      if (used.size !== listed.length)
        failWorldWire('worldState.life.residentModels lists a model no resident uses');
    }
  }
  const bin = checkWireRecord(doc.heightBin, WORLD_HEIGHT_BIN_WIRE, 'heightBin', true);
  if (Number(bin.decodeMax) <= Number(bin.decodeMin))
    failWorldWire('heightBin.decodeMax must exceed decodeMin');
  const perAxis = Number(doc.chunksPerAxis);
  const seen = new Set<number>();
  (Array.isArray(doc.chunks) ? doc.chunks : []).forEach((chunk, i) => {
    const c = checkWireRecord(chunk, WORLD_CHUNK_WIRE, `chunks[${i}]`, false);
    const cx = Number(c.cx);
    const cz = Number(c.cz);
    if (cx >= perAxis || cz >= perAxis)
      failWorldWire(`chunks[${i}] (${cx}, ${cz}) is outside the grid`);
    const key = cz * perAxis + cx;
    if (seen.has(key)) failWorldWire(`chunks[${i}] duplicates chunk (${cx}, ${cz})`);
    seen.add(key);
  });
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
