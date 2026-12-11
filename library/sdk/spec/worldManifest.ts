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
 * any resource is fetched. Other section payloads
 * (`zones`, ...) are checked as containers here and typed by their consumers.
 *
 * The Three.js bundle inlines the sibling spec modules, including the shared
 * wire rule engine and camera reader, ahead of this module.
 */

import {
  AMBIENT_BLEND_MODES,
  AMBIENT_EMITTER_SHAPES,
  AMBIENT_PRESET_IDS,
  AMBIENT_SPRITE_SHAPES,
  type AmbientPresetId,
} from './ambient.ts';
import { readResolvedCamera, type ResolvedCamera } from './camera.ts';
import {
  WATER_BODY_KINDS,
  WATER_FOAM_STYLES,
  WATER_PRESET_IDS,
  type WaterBodyKind,
  type WaterFoamStyle,
  type WaterPresetId,
} from './water.ts';
import {
  isWireRecord,
  wireOptional,
  wireRecordError,
  wireRequired,
  type WireTable,
} from './wire.ts';

export const WORLD_MANIFEST_SCHEMA_VERSION = 2;

/**
 * Canonical world time-stage ids in diurnal order: the compiler's life loops,
 * preview `stage`, CLI checks, every SDK runtime and the `worldState`
 * `defaultStage` / `timeStages[].stage` wire fields all use this one list.
 */
export const WORLD_TIME_STAGES = ['dawn', 'noon', 'golden_hour', 'night'] as const;
export type WorldTimeStage = (typeof WORLD_TIME_STAGES)[number];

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

/** Humanoid resident archetype ids, sorted; every `worldState.life.residents[].archetype` names one. */
export const WORLD_NPC_ARCHETYPES = [
  'npc_commuter_casual',
  'npc_commuter_coat',
  'npc_commuter_suit',
  'npc_farmer',
  'npc_guard',
  'npc_merchant',
  'npc_smith',
  'npc_villager',
] as const;
export type WorldNpcArchetype = (typeof WORLD_NPC_ARCHETYPES)[number];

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
export const WORLD_LIGHT_BAKE_ATTRIBUTE = '_LIGHT_BAKE';

/**
 * Byte layout of `_LIGHT_BAKE`, a `VEC4` normalized `UNSIGNED_BYTE` vertex attribute on world
 * chunk terrain (`world_voxel_terrain_pbr`), leaf-block and sub-voxel geometry. Bytes hold small
 * step indices, not full-range values, so `EXT_meshopt_compression` delta coding packs them
 * into a few bits per vertex.
 *
 * - `rgb`: linear 1-bounce sky/ground irradiance tint per channel, as a step index
 *   `0..tintLevels - 1`; the tint is `1 + index * tintStep` (index `0` is neutral).
 * - `a`: baked block irradiance in `1 / blockLightSubdivisions` level steps, byte
 *   `0..blockLightLevels * blockLightSubdivisions` (top byte = emitter, decay one level/block).
 *
 * Each emitted vertex carries the exact corner sample; greedy terrain merges exact-affine light fields.
 * Shader-side decode, with `lb` the normalized attribute in `[0, 1]` (including interpolated
 * values inside merged faces):
 *
 * ```glsl
 * vec3 tint = 1.0 + lb.rgb * 255.0 * tintStep;                              // 1.0 = neutral
 * float block = lb.a * 255.0 / (blockLightLevels * blockLightSubdivisions); // 0 unlit, 1 emitter
 * diffuse *= mix(vec3(1.0), tint, stageLightScale);
 * indirectDiffuse += diffuseColor.rgb * block * look.blockLightRgb * stageEmissiveGain;
 * ```
 */
export interface WorldLightBakeSpec {
  readonly tintLevels: number;
  readonly tintStep: number;
  readonly blockLightLevels: number;
  readonly blockLightSubdivisions: number;
}

export const WORLD_LIGHT_BAKE: WorldLightBakeSpec = Object.freeze({
  tintLevels: 3,
  tintStep: 0.175,
  blockLightLevels: 15,
  blockLightSubdivisions: 2,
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
 * Closed key set of the manifest `atmosphere` record: the wire projection of
 * the compiler's resolved look (`ResolvedLook` in `look.ts`). `preset` is the
 * std look id or `<alias>.<Design>`; `clouds` and `valleyMist` are closed too.
 */
const WORLD_ATMOSPHERE_WIRE = {
  preset: wireRequired('text'),
  sunElevationDeg: wireRequired('finite'),
  sunAzimuthDeg: wireRequired('finite'),
  sunKeyRgb: wireRequired('vec3'),
  skyBounceRgb: wireRequired('vec3'),
  groundBounceRgb: wireRequired('vec3'),
  fogColor: wireRequired('text'),
  fogDensity: wireRequired('finite'),
  fogHeightFalloff: wireRequired('nonneg'),
  clouds: wireRequired('record'),
  valleyMist: wireOptional('record'),
  alpenglow: wireRequired('finite'),
  mieHalo: wireRequired('finite'),
  exposureEv: wireRequired('finite'),
  blockLightRgb: wireRequired('vec3'),
  nightEmissiveGain: wireRequired('nonneg'),
} as const satisfies WireTable;

const WORLD_ATMOSPHERE_CLOUDS_WIRE = {
  altitude: wireRequired('finite'),
  coverage: wireRequired('finite'),
} as const satisfies WireTable;

const WORLD_ATMOSPHERE_MIST_WIRE = {
  altitude: wireRequired('finite'),
  density: wireRequired('finite'),
} as const satisfies WireTable;

/** Closed key set of one `water[]` entry (`ResolvedWater`). */
export const WORLD_WATER_WIRE = {
  id: wireRequired('text'),
  kind: wireRequired('enum', WATER_BODY_KINDS),
  preset: wireRequired('enum', WATER_PRESET_IDS),
  extinctionPerMeter: wireRequired('vec3'),
  shoreExtinctionPerMeter: wireRequired('vec3'),
  scatterAlbedo: wireRequired('vec3'),
  fresnelF0: wireRequired('nonneg'),
  fresnelMax: wireRequired('nonneg'),
  minSurfaceAlpha: wireRequired('nonneg'),
  ggxRoughness: wireRequired('nonneg'),
  toksvigDistMeters: wireRequired('positive'),
  toksvigRoughnessGain: wireRequired('nonneg'),
  refractionStrength: wireRequired('nonneg'),
  causticStrength: wireRequired('nonneg'),
  foamStyle: wireRequired('enum', WATER_FOAM_STYLES),
  foamStrength: wireRequired('nonneg'),
  foamBandWidthM: wireRequired('nonneg'),
  foamPersistenceS: wireRequired('nonneg'),
  waveScale: wireRequired('nonneg'),
  choppiness: wireRequired('nonneg'),
  flowSpeedScale: wireRequired('nonneg'),
  clarity: wireRequired('nonneg'),
  godRayStrength: wireRequired('nonneg'),
  underwaterClarity: wireRequired('nonneg'),
} as const satisfies WireTable;

/** Closed resolved water-body look record emitted once per body into manifest `water[]`. */
export interface ResolvedWater {
  readonly id: string;
  readonly kind: WaterBodyKind;
  readonly preset: WaterPresetId;
  readonly extinctionPerMeter: readonly [number, number, number];
  readonly shoreExtinctionPerMeter: readonly [number, number, number];
  readonly scatterAlbedo: readonly [number, number, number];
  readonly fresnelF0: number;
  readonly fresnelMax: number;
  readonly minSurfaceAlpha: number;
  readonly ggxRoughness: number;
  readonly toksvigDistMeters: number;
  readonly toksvigRoughnessGain: number;
  readonly refractionStrength: number;
  readonly causticStrength: number;
  readonly foamStyle: WaterFoamStyle;
  readonly foamStrength: number;
  readonly foamBandWidthM: number;
  readonly foamPersistenceS: number;
  readonly waveScale: number;
  readonly choppiness: number;
  readonly flowSpeedScale: number;
  readonly clarity: number;
  readonly godRayStrength: number;
  readonly underwaterClarity: number;
}

/** Closed key set of one `worldState.life.ambientPresets[id]` entry. */
const WORLD_AMBIENT_PRESET_WIRE = {
  spawnRate: wireRequired('positive'),
  lifetime: wireRequired('positive'),
  sizeStart: wireRequired('nonneg'),
  sizeEnd: wireRequired('nonneg'),
  colorStart: wireRequired('text'),
  colorEnd: wireRequired('text'),
  alphaStart: wireRequired('nonneg'),
  alphaEnd: wireRequired('nonneg'),
  blend: wireRequired('enum', AMBIENT_BLEND_MODES),
  buoyancy: wireRequired('finite'),
  drag: wireRequired('nonneg'),
  windCoupling: wireRequired('nonneg'),
  curlStrength: wireRequired('nonneg'),
  lit: wireRequired('flag'),
  emissiveGain: wireRequired('nonneg'),
  softFade: wireRequired('nonneg'),
  sprite: wireRequired('enum', AMBIENT_SPRITE_SHAPES),
} as const satisfies WireTable;

/** Closed key set of one `worldState.life.ambientEmitters[]` entry. */
const WORLD_AMBIENT_EMITTER_WIRE = {
  preset: wireRequired('enum', AMBIENT_PRESET_IDS),
  shape: wireRequired('enum', AMBIENT_EMITTER_SHAPES),
  position: wireOptional('vec3'),
  min: wireOptional('vec3'),
  max: wireOptional('vec3'),
  rateScale: wireRequired('positive'),
  seed: wireRequired('text'),
  radius: wireOptional('positive'),
  stageMask: wireRequired('count'),
  lightRef: wireOptional('text'),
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
        readonly preset: 'chimney_smoke';
        readonly radius: number;
      })
    | (AmbientPoint & {
        readonly preset: Exclude<AmbientPresetId, 'chimney_smoke'>;
        readonly radius?: never;
      })
    | {
        readonly preset: Exclude<AmbientPresetId, 'chimney_smoke'>;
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
  /** sRGB byte triple (0..255) for emissive block light (`ResolvedLook.blockLightRgb`). */
  readonly blockLightRgb: readonly [number, number, number];
  /** Night emissive multiplier for `_LIGHT_BAKE.a` (`ResolvedLook.nightEmissiveGain`). */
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
  readonly previews?: readonly { readonly name: string; readonly camera: ResolvedCamera }[];
  readonly water?: readonly ResolvedWater[];
  readonly waterFlowSpeed?: number;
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

const failWorldWire = (message: string): never => {
  throw new Error(`World manifest: ${message}`);
};

const checkWireRecord = (
  value: unknown,
  wire: WireTable,
  label: string,
  closed: boolean,
): Readonly<Record<string, unknown>> => {
  const error = wireRecordError(value, wire, label, closed);
  if (error !== null) failWorldWire(error);
  return isWireRecord(value) ? value : failWorldWire(`${label} must be an object`);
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

const isWorldTimeStage = (value: unknown): value is WorldTimeStage =>
  (WORLD_TIME_STAGES as readonly unknown[]).includes(value);

const checkWorldStages = (state: unknown): void => {
  if (!isWireRecord(state)) return;
  if ('defaultStage' in state && !isWorldTimeStage(state.defaultStage))
    failWorldWire('worldState.defaultStage is not a time stage');
  if (!('timeStages' in state)) return;
  if (!Array.isArray(state.timeStages)) failWorldWire('worldState.timeStages must be a list');
  (state.timeStages as readonly unknown[]).forEach((entry, i) => {
    if (!isWireRecord(entry) || !isWorldTimeStage(entry.stage))
      failWorldWire(`worldState.timeStages[${i}].stage is not a time stage`);
  });
};

const checkWorldAtmosphere = (atmosphere: unknown): void => {
  if (atmosphere === undefined) return;
  const atmo = checkWireRecord(atmosphere, WORLD_ATMOSPHERE_WIRE, 'atmosphere', true);
  checkWireRecord(atmo.clouds, WORLD_ATMOSPHERE_CLOUDS_WIRE, 'atmosphere.clouds', true);
  if (atmo.valleyMist !== undefined)
    checkWireRecord(atmo.valleyMist, WORLD_ATMOSPHERE_MIST_WIRE, 'atmosphere.valleyMist', true);
};

const isNpcArchetype = (value: unknown): value is WorldNpcArchetype =>
  (WORLD_NPC_ARCHETYPES as readonly unknown[]).includes(value);

const checkLifeArchetypeList = (listed: unknown): readonly string[] => {
  if (!Array.isArray(listed)) failWorldWire('worldState.life.archetypes must be a list');
  const ids = listed as readonly unknown[];
  ids.forEach((id, i) => {
    if (!isNpcArchetype(id)) failWorldWire(`worldState.life.archetypes[${i}] is not an archetype`);
    if (i > 0 && String(ids[i - 1]) >= String(id))
      failWorldWire('worldState.life.archetypes must be sorted and unique');
  });
  return ids as readonly string[];
};

const checkAmbientEmitter = (raw: unknown, index: number): void => {
  const label = `worldState.life.ambientEmitters[${index}]`;
  const rec = checkWireRecord(raw, WORLD_AMBIENT_EMITTER_WIRE, label, true);
  if (Number(rec.stageMask) > 15) failWorldWire(`${label}.stageMask must be in 1..15`);
  if (rec.preset === 'chimney_smoke') {
    if (rec.shape !== 'point' || !('radius' in rec))
      failWorldWire(label + ' chimney_smoke requires point shape and radius');
  } else if ('radius' in rec) {
    failWorldWire(label + ' radius is only valid for chimney_smoke');
  }
  if (rec.shape === 'point') {
    if (!('position' in rec)) failWorldWire(`${label} point shape requires position`);
    if ('min' in rec || 'max' in rec)
      failWorldWire(`${label} point shape must not declare min/max`);
    return;
  }
  if ('position' in rec)
    failWorldWire(`${label} ${String(rec.shape)} shape must not declare position`);
  if (!('min' in rec) || !('max' in rec)) {
    failWorldWire(`${label} ${String(rec.shape)} shape requires min and max`);
  }
  const min = rec.min as readonly number[];
  const max = rec.max as readonly number[];
  if (min[0]! > max[0]! || min[1]! > max[1]! || min[2]! > max[2]!) {
    failWorldWire(`${label} min must not exceed max`);
  }
};

const checkLifeAmbientPresets = (
  life: Readonly<Record<string, unknown>>,
  usedPresets: ReadonlySet<string>,
): void => {
  const raw = life.ambientPresets;
  if (raw === undefined) {
    if (usedPresets.size > 0) {
      failWorldWire('worldState.life.ambientPresets is required when ambientEmitters is non-empty');
    }
    return;
  }
  if (!isWireRecord(raw)) failWorldWire('worldState.life.ambientPresets must be an object');
  const presets = raw as Readonly<Record<string, unknown>>;
  for (const key of Object.keys(presets)) {
    if (!(AMBIENT_PRESET_IDS as readonly string[]).includes(key)) {
      failWorldWire(`worldState.life.ambientPresets.${key} is not a known preset id`);
    }
    checkWireRecord(
      presets[key],
      WORLD_AMBIENT_PRESET_WIRE,
      `worldState.life.ambientPresets.${key}`,
      true,
    );
  }
  for (const preset of usedPresets) {
    if (!(preset in presets)) {
      failWorldWire(`worldState.life.ambientPresets is missing used preset "${preset}"`);
    }
  }
};

const checkLifeAmbientEmitters = (life: Readonly<Record<string, unknown>>): void => {
  if ('smoke' in life) failWorldWire('worldState.life.smoke is removed; use ambientEmitters');
  if (!Array.isArray(life.ambientEmitters)) {
    failWorldWire('worldState.life.ambientEmitters must be a list');
  }
  const usedPresets = new Set<string>();
  (life.ambientEmitters as readonly unknown[]).forEach((entry, index) => {
    checkAmbientEmitter(entry, index);
    usedPresets.add(String((entry as Readonly<Record<string, unknown>>).preset));
  });
  checkLifeAmbientPresets(life, usedPresets);
};

/** `worldState.life`: every resident names a listed archetype and every listed one is used. */
const checkWorldLife = (state: unknown): void => {
  if (!isWireRecord(state) || !('life' in state)) return;
  const life = state.life;
  if (!isWireRecord(life)) return failWorldWire('worldState.life must be an object');
  checkLifeAmbientEmitters(life);
  const listed = checkLifeArchetypeList(life.archetypes);
  const residents: readonly unknown[] = Array.isArray(life.residents) ? life.residents : [];
  const used = new Set<string>();
  residents.forEach((resident, i) => {
    const archetype = isWireRecord(resident) ? resident.archetype : undefined;
    if (!isNpcArchetype(archetype) || !listed.includes(archetype))
      failWorldWire(`worldState.life.residents[${i}].archetype is not a listed archetype`);
    used.add(String(archetype));
  });
  if (used.size !== listed.length)
    failWorldWire('worldState.life.archetypes lists an archetype no resident uses');
};

const checkWorldCameraRecords = (doc: Readonly<Record<string, unknown>>): void => {
  if (doc.cameraSpawn !== undefined) {
    const spawn = checkWireRecord(
      doc.cameraSpawn,
      {
        position: wireRequired('vec3'),
        target: wireRequired('vec3'),
        fovDeg: wireRequired('positive'),
        minDistance: wireRequired('positive'),
        maxDistance: wireRequired('positive'),
        camera: wireRequired('record'),
      },
      'cameraSpawn',
      true,
    );
    const camera = readResolvedCamera(spawn.camera);
    if (camera.viewKind !== 'world_spawn')
      failWorldWire('cameraSpawn.camera must resolve a world_spawn view');
    if (spawn.fovDeg !== camera.fov)
      failWorldWire('cameraSpawn.fovDeg must match resolved camera.fov');
  }
  if (!Array.isArray(doc.previews)) return;
  const names = new Set<unknown>();
  for (const preview of doc.previews) {
    const entry = checkWireRecord(
      preview,
      { name: wireRequired('text'), camera: wireRequired('record') },
      'preview',
      true,
    );
    const camera = readResolvedCamera(entry.camera);
    if (camera.viewKind !== 'world_preview')
      failWorldWire('preview.camera must resolve a world_preview view');
    if (names.has(entry.name)) failWorldWire('Duplicate world preview name');
    names.add(entry.name);
  }
};

const checkWorldWater = (water: unknown): void => {
  if (water === undefined) return;
  if (!Array.isArray(water)) failWorldWire('water must be a list');
  const seen = new Set<string>();
  (water as readonly unknown[]).forEach((entry, i) => {
    const rec = checkWireRecord(entry, WORLD_WATER_WIRE, `water[${i}]`, true);
    const id = String(rec.id);
    if (seen.has(id)) failWorldWire(`water[${i}] duplicates id "${id}"`);
    seen.add(id);
    if (Number(rec.clarity) > 1) failWorldWire(`water[${i}].clarity must be in [0, 1]`);
    if (Number(rec.underwaterClarity) > 1) {
      failWorldWire(`water[${i}].underwaterClarity must be in [0, 1]`);
    }
  });
};

function assertWorldManifest(value: unknown): asserts value is WorldManifestWire {
  const doc = checkWireRecord(value, WORLD_MANIFEST_WIRE, 'manifest', true);
  checkWorldGrid(doc);
  checkWorldCameraRecords(doc);
  checkWorldStages(doc.worldState);
  checkWorldAtmosphere(doc.atmosphere);
  checkWorldWater(doc.water);
  checkWorldLife(doc.worldState);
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
