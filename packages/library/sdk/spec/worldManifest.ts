/**
 * Canonical engine-agnostic `.world.json` wire contract (Layer 1 spec SSOT).
 *
 * The exporter (`worldChunk.ts`), `render-core`, the site build and every engine
 * SDK read world manifests through this one schema: the Three.js SDK inlines
 * this module verbatim, and the Godot and Unity generators project the
 * `WORLD_*_WIRE` tables into their runtimes. Readers fail closed: a missing
 * or malformed required field, an unknown top-level or `heightBin` key, a
 * grid whose `chunkSize * chunksPerAxis` differs from `size`, or a duplicate
 * or out-of-grid chunk, a `worldState` stage outside `WORLD_TIME_STAGES`, or
 * an `atmosphere` record outside its closed look schema is rejected before
 * any resource is fetched. Consumers type other sections checked as containers here.
 */

import { isWorldTimeStage } from './timeStages.ts';
import { isLifeName, worldModelBindings } from './lifeModels.ts';
import type { AmbientPresetId } from './ambient.ts';
import { WORLD_AMBIENT_WIRES, checkLifeAmbientEmitters, checkWorldWeather } from './ambientWire.ts';
import { type WorldAmbienceWire } from './ambience.ts';
import { WORLD_AMBIENCE_WIRES, checkWorldAmbience } from './ambienceWire.ts';
import { CAMERA_WIRES, type ResolvedCamera } from './camera.ts';
import type { ResolvedLook } from './look.ts';
import { LOOK_WIRES, readLookHex } from './lookWire.ts';
import {
  isWireRecord,
  wireOptional,
  wireRequired,
  type WireRegistry,
  type WireTable,
} from './wire.ts';
import { checkWireRecord, failWorldWire } from './worldWire.ts';
import { WORLD_WATER_WIRE, type ResolvedWater } from './waterWire.ts';

export { WORLD_WATER_WIRE, type ResolvedWater } from './waterWire.ts';

export const WORLD_MANIFEST_SCHEMA_VERSION = 1;

export { WORLD_TIME_STAGES, type WorldTimeStage } from './timeStages.ts';
/** Per-chunk wire files, each stored at `chunks/c_<cx>_<cz><suffix>` beside the manifest. */
const WORLD_CHUNK_FILES = {
  glb: '.glb',
  height: '.height.bin',
  nav: '.nav.bin',
  sub: '.sub.bin',
  meta: '.meta.json',
} as const;

/** Manifest-relative path of one chunk wire file; exporter and every reader resolve it here. */
export const worldChunkFile = (
  cx: number,
  cz: number,
  file: keyof typeof WORLD_CHUNK_FILES,
): string => `chunks/c_${cx}_${cz}${WORLD_CHUNK_FILES[file]}`;

/** Per-archetype NPC sidecars, each stored at `npcs/<archetype><suffix>` beside the manifest. */
const WORLD_NPC_FILES = {
  glb: '.glb',
  bat: '.bat.bin',
  batMeta: '.bat.json',
} as const;
export type WorldNpcFileKind = keyof typeof WORLD_NPC_FILES;

/** Manifest-relative path of one NPC sidecar; the world build, server and readers resolve it here. */
export const worldNpcFile = (archetype: string, file: WorldNpcFileKind): string =>
  `npcs/${archetype}${WORLD_NPC_FILES[file]}`;

/** `.height.bin` sidecar layout name written to `heightBin.layout`. */
export const WORLD_HEIGHT_BIN_LAYOUT = 'column_top_u16';

/** glTF attribute name of the build-time chunk light bake; no engine binds it implicitly. */
export const WORLD_LIGHT_ST_ATTRIBUTE = '_LIGHT_ST';

/**
 * Light samples are step indices. Tint is 1 + index * tintStep per channel.
 * Block irradiance is measured in 1 / blockLightSubdivisions level steps.
 * The vertex shader restores the four normalized samples before interpolation.
 */
export interface WorldLightBakeSpec {
  readonly tintLevels: number;
  readonly tintStep: number;
  readonly blockLightLevels: number;
  readonly blockLightSubdivisions: number;
}

export const WORLD_LIGHT_BAKE: WorldLightBakeSpec = Object.freeze({
  tintLevels: 3 satisfies 1 | 2 | 3 | 4,
  tintStep: 0.175,
  blockLightLevels: 15,
  blockLightSubdivisions: 2,
});

/** glTF attribute name of the packed sky + 4-edge attribute (`VEC4` `UNSIGNED_BYTE`, normalized). */
export const WORLD_SKY_EDGE_ATTRIBUTE = '_SKY_EDGE';

/**
 * Two independent unsigned byte VEC4 views. Normalized _SKY_EDGE.xy stores sky
 * access and exposure. Its zw bytes hold four little-endian 3-bit edge kinds
 * (-U,+U,-V,+V) with zero high bits. Raw _LIGHT_ST stores packed RGB indices,
 * block light, and UV extents in metres (zero for geometry without face data).
 */
export interface WorldFaceEdgeSpec {
  readonly bitsPerEdge: number;
  readonly viewByteStride: number;
  readonly tintBits: number;
  readonly kindContinue: number;
  readonly kindConvex: number;
  readonly kindConcave: number;
  readonly kindMaterialChange: number;
  readonly kindGroundContact: number;
  readonly kindWaterContact: number;
  readonly kindOpen: number;
}

export const WORLD_FACE_EDGE: WorldFaceEdgeSpec = Object.freeze({
  bitsPerEdge: 3,
  viewByteStride: 4,
  tintBits: Math.ceil(Math.log2(WORLD_LIGHT_BAKE.tintLevels)),
  kindContinue: 0,
  kindConvex: 1,
  kindConcave: 2,
  kindMaterialChange: 3,
  kindGroundContact: 4,
  kindWaterContact: 5,
  kindOpen: 6,
});

/** Closed top-level key set of a world manifest. */
export const WORLD_MANIFEST_WIRE = {
  schemaVersion: wireRequired('const', WORLD_MANIFEST_SCHEMA_VERSION),
  id: wireRequired('text'),
  streaming: wireOptional('flag'),
  edge: wireOptional('text'),
  playableBounds: wireOptional('record'),
  cameraSpawn: wireOptional('record', undefined, { ref: 'CameraSpawn' }),
  previews: wireOptional('list', undefined, { items: 'CameraPreview', uniqueBy: 'name' }),
  size: wireRequired('positive', undefined, { unit: 'm' }),
  chunkSize: wireRequired('positive', undefined, { unit: 'm' }),
  chunksPerAxis: wireRequired('count'),
  seaLevel: wireRequired('finite', undefined, { unit: 'm' }),
  oceanFloor: wireOptional('finite', undefined, { unit: 'm' }),
  heightMin: wireRequired('finite', undefined, { unit: 'm' }),
  heightMax: wireRequired('finite', undefined, { unit: 'm' }),
  atmosphere: wireOptional('record', undefined, { ref: 'WorldAtmosphere' }),
  ambience: wireOptional('record', undefined, { ref: 'Ambience' }),
  worldState: wireOptional('record'),
  regions: wireOptional('list'),
  settlements: wireOptional('list'),
  roads: wireOptional('list'),
  rivers: wireOptional('list'),
  caves: wireOptional('list'),
  waterfalls: wireOptional('list'),
  lakes: wireOptional('list'),
  water: wireOptional('list', undefined, { items: 'Water', uniqueBy: 'id' }),
  waterFlowSpeed: wireOptional('nonneg'),
  crossings: wireOptional('list'),
  bridges: wireOptional('list'),
  pois: wireOptional('list'),
  landmarks: wireOptional('list'),
  zones: wireOptional('list'),
  navGraph: wireOptional('record'),
  horizonFile: wireOptional('text'),
  heightBin: wireRequired('record', undefined, { ref: 'HeightBin' }),
  textureFiles: wireOptional('texts'),
  canopyFile: wireOptional('text'),
  chunks: wireRequired('list', undefined, { items: 'Chunk', open: true }),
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

/** Common simulation controls shared by every ambient emitter. */
interface AmbientEmitterBase {
  readonly rateScale: number;
  /** Stable emitter key, hashed together with the particle index by the runtime. */
  readonly seed: string;
  /** Bitmask over WORLD_TIME_STAGES (dawn=1, noon=2, golden_hour=4, night=8). */
  readonly stageMask: number;
  readonly lightRef?: string;
}

type AmbientPoint = {
  readonly shape: 'point';
  readonly position: readonly [number, number, number];
  readonly min?: never;
  readonly max?: never;
};

/** Declarative world ambient particle emitter emitted by the compiler collector. */
export type WorldAmbientEmitter = AmbientEmitterBase &
  (
    | (AmbientPoint & {
        readonly preset: AmbientPresetId;
        readonly radius: number;
      })
    | (AmbientPoint & {
        readonly preset: AmbientPresetId;
        readonly radius?: never;
      })
    | {
        readonly preset: AmbientPresetId;
        readonly shape: 'box' | 'surface';
        readonly min: readonly [number, number, number];
        readonly max: readonly [number, number, number];
        readonly position?: never;
        readonly radius?: never;
      }
  );

/** Typed manifest `atmosphere` record (see `WORLD_ATMOSPHERE_WIRE`). */
export interface WorldAtmosphereWire {
  readonly preset: string;
  readonly sunElevationDeg: number;
  readonly sunAzimuthDeg: number;
  /** Linear sun key light colour times intensity (`ResolvedLook.sun.keyRgb`). */
  readonly sunKeyRgb: readonly [number, number, number];
  /** Linear cool sky bounce fill (`ResolvedLook.bounce.skyRgb`). */
  readonly skyBounceRgb: readonly [number, number, number];
  /** sRGB byte triple (0..255) for warm ground bounce (`ResolvedLook.bounce.groundRgb`). */
  readonly groundBounceRgb: readonly [number, number, number];
  readonly fogColor: string;
  readonly fogDensity: number;
  readonly fogHeightFalloff: number;
  readonly clouds: { readonly altitude: number; readonly coverage: number };
  readonly valleyMist?: { readonly altitude: number; readonly density: number };
  /** Sky-dome alpenglow strength. */
  readonly alpenglow: number;
  /** Sky-dome Mie sun-halo strength. */
  readonly mieHalo: number;
  /** Exposure compensation in stops (EV) from the resolved look. */
  readonly exposureEv: number;
  readonly grade: ResolvedLook['grade'];
  /** sRGB byte triple (0..255) for emissive block light (`ResolvedLook.blockLightRgb`). */
  readonly blockLightRgb: readonly [number, number, number];
  /** Night emissive multiplier for `_LIGHT_ST.y` (`ResolvedLook.nightEmissiveGain`). */
  readonly nightEmissiveGain: number;
}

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
  readonly chunks: readonly WorldManifestChunkWire[];
}

/** Decoded `.height.bin` column tops in world metres. */
export interface WorldHeightField {
  readonly samplesPerAxis: number;
  readonly spacing: number;
  readonly heights: Float32Array;
}

const checkWorldGrid = (doc: Readonly<Record<string, unknown>>): void => {
  const size = Number(doc.size);
  const span = Number(doc.chunkSize) * Number(doc.chunksPerAxis);
  if (Math.abs(span - size) > 1e-6 * size)
    failWorldWire(`chunkSize * chunksPerAxis (${span}) does not equal size (${size})`);
  if (Number(doc.heightMax) < Number(doc.heightMin)) failWorldWire('heightMax is below heightMin');
};

/** Open key set of one point-light entry (`nightLights`/`interiorLights`/`subterraneanLights`). */
export const WORLD_LIGHT_BOX_WIRE = {
  min: wireRequired('vec3'),
  max: wireRequired('vec3'),
} as const satisfies WireTable;

export const WORLD_LIGHT_WIRE = {
  fixture: wireRequired('text'),
  position: wireRequired('vec3'),
  color: wireRequired('text'),
  radius: wireRequired('finite', undefined, { unit: 'm' }),
  intensity: wireRequired('finite'),
  flicker: wireOptional('finite'),
  id: wireOptional('text'),
  sourceKind: wireOptional('text'),
  enclosure: wireOptional('record', undefined, { ref: 'WorldLightBox', open: true }),
} as const satisfies WireTable;

const checkWorldChunks = (
  chunks: readonly Readonly<Record<string, unknown>>[],
  perAxis: number,
): void => {
  const seen = new Set<number>();
  chunks.forEach((c, i) => {
    const cx = Number(c.cx);
    const cz = Number(c.cz);
    if (cx >= perAxis || cz >= perAxis)
      failWorldWire(`chunks[${i}] (${cx}, ${cz}) is outside the grid`);
    const key = cz * perAxis + cx;
    if (seen.has(key)) failWorldWire(`chunks[${i}] duplicates chunk (${cx}, ${cz})`);
    seen.add(key);
  });
};

const checkWorldStages = (state: unknown): void => {
  if (!isWireRecord(state)) return;
  if ('urbanStageLighting' in state && typeof state.urbanStageLighting !== 'boolean')
    failWorldWire('worldState.urbanStageLighting must be a boolean');
  if ('defaultStage' in state && !isWorldTimeStage(state.defaultStage))
    failWorldWire('worldState.defaultStage is not a time stage');
  if (!('timeStages' in state)) return;
  if (!Array.isArray(state.timeStages)) failWorldWire('worldState.timeStages must be a list');
  (state.timeStages as readonly unknown[]).forEach((entry, i) => {
    if (!isWireRecord(entry) || !isWorldTimeStage(entry.stage))
      return failWorldWire(`worldState.timeStages[${i}].stage is not a time stage`);
    for (const key of ['skyColor', 'horizonColor', 'fogColor']) {
      if (key in entry)
        readLookHex(entry[key], `worldState.timeStages[${i}].${key}`, failWorldWire);
    }
  });
};

const checkResidentModels = (listed: unknown): readonly string[] => {
  if (!Array.isArray(listed)) failWorldWire('worldState.life.residentModels must be a list');
  const ids = listed as readonly unknown[];
  ids.forEach((id, i) => {
    if (!isLifeName(id)) failWorldWire(`worldState.life.residentModels[${i}] is not a model`);
    if (i > 0 && String(ids[i - 1]) >= String(id))
      failWorldWire('worldState.life.residentModels must be sorted and unique');
  });
  return ids as readonly string[];
};

/** Closed key set of `worldState.life`; rejects retired fields such as legacy sound zones. */
export const WORLD_LIFE_WIRE = {
  ambientPresets: wireOptional('record', undefined, { values: 'AmbientPreset' }),
  ambientEmitters: wireRequired('list', undefined, { items: 'AmbientEmitter' }),
  residentModels: wireRequired('list'),
  residents: wireOptional('list'),
  animals: wireOptional('list'),
  flocks: wireOptional('list'),
  vehicles: wireOptional('list'),
} as const satisfies WireTable;

/** `worldState.life`: every resident names a listed model and every listed one is used. */
const checkWorldLife = (state: unknown): void => {
  if (!isWireRecord(state) || !('life' in state)) return;
  const life = checkWireRecord(
    state.life,
    WORLD_LIFE_WIRE,
    'worldState.life',
    true,
    WORLD_WIRE_REGISTRY,
  );
  checkLifeAmbientEmitters(life);
  const listed = checkResidentModels(life.residentModels);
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
};

export const WORLD_SPAWN_WIRE = {
  position: wireRequired('vec3'),
  target: wireRequired('vec3'),
  fovDeg: wireRequired('positive', undefined, { unit: 'deg' }),
  minDistance: wireRequired('positive', undefined, { unit: 'm' }),
  maxDistance: wireRequired('positive', undefined, { unit: 'm' }),
  camera: wireRequired('record', undefined, { ref: 'Camera' }),
} as const satisfies WireTable;

export const WORLD_PREVIEW_WIRE = {
  name: wireRequired('text'),
  camera: wireRequired('record', undefined, { ref: 'Camera' }),
} as const satisfies WireTable;

const WORLD_WIRE_REGISTRY: WireRegistry = {
  WorldManifest: WORLD_MANIFEST_WIRE,
  HeightBin: WORLD_HEIGHT_BIN_WIRE,
  Chunk: WORLD_CHUNK_WIRE,
  WorldLife: WORLD_LIFE_WIRE,
  WorldLight: WORLD_LIGHT_WIRE,
  WorldLightBox: WORLD_LIGHT_BOX_WIRE,
  Water: WORLD_WATER_WIRE,
  CameraSpawn: WORLD_SPAWN_WIRE,
  CameraPreview: WORLD_PREVIEW_WIRE,
  ...CAMERA_WIRES,
  ...LOOK_WIRES,
  ...WORLD_AMBIENT_WIRES,
  ...WORLD_AMBIENCE_WIRES,
};

const checkCameraExposureTarget = (camera: Readonly<Record<string, unknown>>): void => {
  const exposure = camera.exposure as Readonly<Record<string, unknown>>;
  if (Number(exposure.targetEv) !== Number(exposure.exposureEv) + Number(exposure.evCompensation)) {
    failWorldWire('camera.exposure targetEv must equal exposureEv plus evCompensation');
  }
};

const checkWorldCameraRecords = (doc: Readonly<Record<string, unknown>>): void => {
  if (doc.cameraSpawn !== undefined) {
    const spawn = doc.cameraSpawn as Readonly<Record<string, unknown>>;
    const camera = spawn.camera as Readonly<Record<string, unknown>>;
    checkCameraExposureTarget(camera);
    if (camera.viewKind !== 'world_spawn')
      failWorldWire('cameraSpawn.camera must resolve a world_spawn view');
    if (spawn.fovDeg !== camera.fov)
      failWorldWire('cameraSpawn.fovDeg must match resolved camera.fov');
  }
  if (!Array.isArray(doc.previews)) return;
  for (const preview of doc.previews as readonly Readonly<Record<string, unknown>>[]) {
    const camera = preview.camera as Readonly<Record<string, unknown>>;
    checkCameraExposureTarget(camera);
    if (camera.viewKind !== 'world_preview')
      failWorldWire('preview.camera must resolve a world_preview view');
  }
};

function assertWorldManifest(value: unknown): asserts value is WorldManifestWire {
  const doc = checkWireRecord(value, WORLD_MANIFEST_WIRE, 'manifest', true, WORLD_WIRE_REGISTRY);
  checkWorldGrid(doc);
  checkWorldCameraRecords(doc);
  checkWorldStages(doc.worldState);
  checkWorldWeather(doc.worldState);
  checkWorldAmbience(doc.ambience);
  checkWorldLife(doc.worldState);
  const bin = doc.heightBin as Readonly<Record<string, unknown>>;
  if (Number(bin.decodeMax) <= Number(bin.decodeMin))
    failWorldWire('heightBin.decodeMax must exceed decodeMin');
  checkWorldChunks(
    doc.chunks as readonly Readonly<Record<string, unknown>>[],
    Number(doc.chunksPerAxis),
  );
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
