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
import type { AmbientPresetId } from './ambient.ts';
import { checkWorldWeather, checkLifeAmbientEmitters } from './ambientWire.ts';
import { type WorldAmbienceWire } from './ambience.ts';
import { checkWorldAmbience } from './ambienceWire.ts';
import { readResolvedCamera, type ResolvedCamera } from './camera.ts';
import type { ResolvedLook } from './look.ts';
import { checkWorldAtmosphere, readLookHex } from './lookWire.ts';
import { isWireRecord, wireOptional, wireRequired, type WireTable } from './wire.ts';
import { checkWireRecord, failWorldWire } from './worldWire.ts';
import { checkWorldWater, type ResolvedWater } from './waterWire.ts';

export { WORLD_WATER_WIRE, type ResolvedWater } from './waterWire.ts';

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

/**
 * glTF attribute names of the indoor lamp light that `_LIGHT_ST.y` leaves out: `VEC4`
 * `UNSIGNED_BYTE`, not normalized, of slot, level, slot, level, with levels in the units of
 * `_LIGHT_ST.y`. A primitive carries none, the first, or both; an empty place has level 0. The
 * block light of a vertex is the maximum of `_LIGHT_ST.y` and the level of every slot that is on.
 */
export const WORLD_LAMP_ATTRIBUTES = Object.freeze(['_LAMP_0', '_LAMP_1'] as const);
/** Lamp groups that the slots of one model file or one ground tile can name. */
export const WORLD_LAMP_SLOTS = 256;
/** Lamp groups that can light one vertex: a slot and level pair each. */
export const WORLD_LAMP_PLACES = 2 * WORLD_LAMP_ATTRIBUTES.length;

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
  readonly clouds: {
    readonly altitude: number;
    readonly coverage: number;
    readonly density?: number;
    readonly contrast?: number;
  };
  readonly valleyMist?: { readonly altitude: number; readonly density: number };
  readonly weather?: {
    readonly rain: number;
    readonly wetness: number;
    readonly puddleLevel: number;
    readonly rippleRate: number;
  };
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
