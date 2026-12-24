import * as THREE from 'three';
import { LOOK_QUALITY_TIERS, type LookQualityTier } from '../../spec/look';
import { ASHFOX_WATER_COMPOSITE_LAYER, WORLD_WATER_DEFAULT_SETTINGS } from '../../spec/water';
import type { ResolvedWater, WorldManifestWire } from '../../spec/worldManifest';
import { collectRootMeshes } from './helpers';
import { WorldFrameClock } from './worldFrame';
import type { AshfoxExportedWaterConfig, AshfoxWorldWaterEnv } from './worldTypes';
import {
  applyWaterEnvMap,
  applyWaterUniformConfig,
  createAshfoxWaterMaterial,
  WATER_BODY_CAPACITY,
  waterMaterialForGeometry,
} from './worldWater';
import { createAshfoxUnderwaterController, type WaterGridBounds } from './worldUnderwater';

type BeforeRenderHook = (
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
) => void;

type WaterEnvUpdate = Partial<AshfoxWorldWaterEnv> & {
  readonly envMap?: THREE.Texture | null;
};

type MutableWaterEnv = {
  -readonly [K in keyof WaterEnvUpdate]: WaterEnvUpdate[K];
};

type AerialUniformKey = keyof NonNullable<AshfoxWorldWaterEnv['aerial']>;

const AERIAL_KEY_MAP: Readonly<Record<AerialUniformKey, 1>> = {
  uAerialHorizonBase: 1,
  uAerialHorizonRayleigh: 1,
  uAerialHorizonMie: 1,
  uAerialUpperRayleigh: 1,
  uAerialSunDir: 1,
  uAerialFogDensity: 1,
  uAerialHeightFalloff: 1,
  uAerialRefY: 1,
  uAerialMistAltitude: 1,
  uAerialMistDensity: 1,
  uCameraSubterraneanFactor: 1,
  uAshfoxUnderwater: 1,
  uAshfoxUnderwaterDensity: 1,
  uAshfoxUnderwaterTint: 1,
};
const AERIAL_UNIFORM_KEYS = Object.keys(AERIAL_KEY_MAP) as readonly AerialUniformKey[];

interface AerialResetState {
  readonly vectors: Partial<Record<AerialUniformKey, THREE.Vector3>>;
  readonly defaults: Partial<Record<AerialUniformKey, readonly [number, number, number] | number>>;
}

const createAerialResetState = (u: Record<string, THREE.IUniform>): AerialResetState => {
  const vectors: AerialResetState['vectors'] = {};
  const defaults: AerialResetState['defaults'] = {};
  for (const key of AERIAL_UNIFORM_KEYS) {
    const value = u[key]?.value;
    if ((value as THREE.Vector3 | undefined)?.isVector3) {
      const v = value as THREE.Vector3;
      vectors[key] = v.clone();
      defaults[key] = [v.x, v.y, v.z];
    } else if (typeof value === 'number') {
      defaults[key] = value;
    }
  }
  return { vectors, defaults };
};

const restoreAerialDefaults = (
  u: Record<string, THREE.IUniform>,
  state: AerialResetState,
): void => {
  for (const key of AERIAL_UNIFORM_KEYS) {
    const uniform = u[key];
    if (!uniform) continue;
    const def = state.defaults[key];
    const owned = state.vectors[key];
    if (owned && Array.isArray(def)) {
      // Re-point to the body's owned default vector without mutating any producer vector.
      uniform.value = owned.set(def[0], def[1], def[2]);
    } else if (def !== undefined) {
      uniform.value = def;
    }
  }
};

const mergeWaterEnv = (target: MutableWaterEnv, next: WaterEnvUpdate): void => {
  if (next.sunDir) (target.sunDir ??= new THREE.Vector3()).copy(next.sunDir);
  if (next.sunColor) (target.sunColor ??= new THREE.Color()).copy(next.sunColor);
  if (next.skyColor) (target.skyColor ??= new THREE.Color()).copy(next.skyColor);
  if (next.horizonColor) (target.horizonColor ??= new THREE.Color()).copy(next.horizonColor);
  if (next.skyIrradiance) (target.skyIrradiance ??= new THREE.Color()).copy(next.skyIrradiance);
  if (next.aerial !== undefined) target.aerial = next.aerial;
  if (typeof next.daylight === 'number') target.daylight = next.daylight;
  if (typeof next.cloudCoverage === 'number') target.cloudCoverage = next.cloudCoverage;
  if (typeof next.cloudDensity === 'number') target.cloudDensity = next.cloudDensity;
  if (typeof next.cloudContrast === 'number') target.cloudContrast = next.cloudContrast;
  if (typeof next.cloudAltitude === 'number') target.cloudAltitude = next.cloudAltitude;
  if (next.cloudWindDir) (target.cloudWindDir ??= new THREE.Vector2()).copy(next.cloudWindDir);
  if (typeof next.cloudWindSpeed === 'number') target.cloudWindSpeed = next.cloudWindSpeed;
  if (typeof next.cloudTime === 'number') target.cloudTime = next.cloudTime;
  if (typeof next.cloudStorm === 'number') target.cloudStorm = next.cloudStorm;
  if (typeof next.rainIntensity === 'number') target.rainIntensity = next.rainIntensity;
  if (typeof next.wetness === 'number') target.wetness = next.wetness;
  if (typeof next.rippleTime === 'number') target.rippleTime = next.rippleTime;
  if (typeof next.rippleRate === 'number') target.rippleRate = next.rippleRate;
  if ('envMap' in next) target.envMap = next.envMap;
};

export function isWorldWaterMesh(obj: THREE.Object3D): obj is THREE.Mesh {
  const mesh = obj as THREE.Mesh;
  if (!mesh.isMesh) return false;
  if ((mesh.userData as { ashfoxRole?: unknown } | undefined)?.ashfoxRole === 'water') return true;
  return (Array.isArray(mesh.material) ? mesh.material : [mesh.material]).some(
    (m) => m && (m.name === 'world_water' || m.name === 'world_water_cascade'),
  );
}

export function readExportedWaterConfig(
  mats: THREE.Material | THREE.Material[],
): AshfoxExportedWaterConfig | undefined {
  for (const m of Array.isArray(mats) ? mats : [mats]) {
    const raw = (m?.userData as { ashfoxWater?: Record<string, unknown> } | undefined)?.ashfoxWater;
    if (!raw || typeof raw !== 'object') continue;
    const out: Record<string, number> = {};
    for (const k of ['bodyIndex', 'flowSpeed', 'godRayStrength', 'underwaterClarity'] as const) {
      if (typeof raw[k] === 'number') out[k] = raw[k];
    }
    return out as AshfoxExportedWaterConfig;
  }
  return undefined;
}

/** Reads the exported water config stored on a water mesh (preserving bodyIndex across material swaps). */
export function readMeshWaterConfig(mesh: THREE.Mesh): AshfoxExportedWaterConfig | undefined {
  const cached = (mesh.userData as { ashfoxWaterConfig?: AshfoxExportedWaterConfig })
    .ashfoxWaterConfig;
  if (cached) return cached;
  return readExportedWaterConfig(mesh.material);
}

/** Resolves the `ResolvedWater` entry for a chunk water material from manifest `water[]`. */
export function resolveWaterBody(
  bodies: readonly ResolvedWater[] | undefined,
  cfg?: AshfoxExportedWaterConfig,
): ResolvedWater | undefined {
  if (!bodies || bodies.length === 0) return undefined;
  const idx = cfg?.bodyIndex ?? 0;
  return bodies[idx] ?? bodies[0];
}

export function bindChunkWaterMeshes(
  root: THREE.Object3D,
  targetSet: Set<THREE.Mesh>,
  customMat: THREE.Material | null,
  onExportedConfig?: (cfg: AshfoxExportedWaterConfig) => void,
  meshes?: readonly THREE.Mesh[],
): THREE.Mesh[] {
  const bound: THREE.Mesh[] = [];
  for (const obj of meshes ?? collectRootMeshes(root)) {
    if (!isWorldWaterMesh(obj)) continue;
    const ud = obj.userData as {
      ashfoxIsCascadeWater?: boolean;
      ashfoxWaterConfig?: AshfoxExportedWaterConfig;
    };
    if (ud.ashfoxIsCascadeWater === undefined) {
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      ud.ashfoxIsCascadeWater = mats.some((m) => m && m.name === 'world_water_cascade');
    }
    const exported = readExportedWaterConfig(obj.material);
    if (exported) {
      ud.ashfoxWaterConfig ??= exported;
      if (onExportedConfig) onExportedConfig(exported);
    }
    if (customMat) obj.material = customMat;
    obj.layers.enable(0);
    obj.layers.enable(ASHFOX_WATER_COMPOSITE_LAYER);
    bound.push(obj);
  }
  for (const obj of bound) targetSet.add(obj);
  return bound;
}

interface EnvMapSig {
  tex: THREE.Texture | null;
  invalidated: boolean;
  cloud: number;
  rain: number;
  fog: number;
  day: number;
  sunY: number;
  skyR: number;
  skyG: number;
  skyB: number;
  aerR: number;
  aerG: number;
  aerB: number;
}

interface CameraTemporalState {
  readonly pos: THREE.Vector3;
  readonly dir: THREE.Vector3;
  readonly tmpPos: THREE.Vector3;
  readonly tmpDir: THREE.Vector3;
  hasPrev: boolean;
  valid: number;
  frameOpen: boolean;
}

const createEnvMapSig = (): EnvMapSig => ({
  tex: null,
  invalidated: false,
  cloud: 0,
  rain: 0,
  fog: 0,
  day: 1,
  sunY: 0.78,
  skyR: 0,
  skyG: 0,
  skyB: 0,
  aerR: 0,
  aerG: 0,
  aerB: 0,
});

const evalCloudAttenuation = (coverage: number, density: number, contrast: number): number => {
  const cov = THREE.MathUtils.clamp(coverage, 0, 1);
  const dens = Math.max(density, 0);
  if (cov <= 0.001 || dens <= 0.001) return 0;
  const covWeight = THREE.MathUtils.smoothstep(cov, 0.35, 0.9);
  if (covWeight <= 0) return 0;
  // Matches worldSky.frag.glsl Beer-Lambert extinction scaling (beerK = 1.75 + 0.72 * contrast).
  const beerK = 1.75 + 0.72 * Math.max(contrast, 0);
  return THREE.MathUtils.clamp(1 - Math.exp(-covWeight * dens * beerK), 0, 1);
};

const readCloudAttenuation = (u: Record<string, THREE.IUniform>): number =>
  evalCloudAttenuation(
    Number(u.uCloudCoverage!.value),
    Number(u.uCloudDensity!.value),
    Number(u.uCloudContrast!.value),
  );

const captureEnvMapSig = (u: Record<string, THREE.IUniform>, sig: EnvMapSig): void => {
  const sky = u.uSkyColor!.value as THREE.Color;
  const aer = u.uAerialHorizonBase!.value as THREE.Vector3;
  const sun = u.uSunDir!.value as THREE.Vector3;
  sig.tex = (u.uEnvMap!.value as THREE.Texture | null) ?? null;
  sig.invalidated = false;
  sig.cloud = readCloudAttenuation(u);
  sig.rain = Number(u.uRainIntensity!.value);
  sig.fog = Number(u.uAerialFogDensity!.value);
  sig.day = Number(u.uDaylight!.value);
  sig.sunY = sun.y;
  sig.skyR = sky.r;
  sig.skyG = sky.g;
  sig.skyB = sky.b;
  sig.aerR = aer.x;
  sig.aerG = aer.y;
  sig.aerB = aer.z;
};

const syncEnvMapValidity = (u: Record<string, THREE.IUniform>, sig: EnvMapSig): void => {
  if (!u.uEnvMapValidity) return;
  const tex = (u.uEnvMap!.value as THREE.Texture | null) ?? null;
  if (!tex) {
    sig.tex = null;
    sig.invalidated = false;
    u.uEnvMapValidity.value = 0;
    return;
  }
  if (sig.tex !== tex) {
    captureEnvMapSig(u, sig);
    u.uEnvMapValidity.value = 1;
    return;
  }
  if (sig.invalidated) {
    u.uEnvMapValidity.value = 0;
    return;
  }
  const sky = u.uSkyColor!.value as THREE.Color;
  const aer = u.uAerialHorizonBase!.value as THREE.Vector3;
  const sun = u.uSunDir!.value as THREE.Vector3;
  const fog = Number(u.uAerialFogDensity!.value);
  const diff = Math.max(
    Math.abs(readCloudAttenuation(u) - sig.cloud),
    Math.abs(Number(u.uRainIntensity!.value) - sig.rain),
    Math.abs(fog - sig.fog) / Math.max(0.002, sig.fog + fog),
    Math.abs(Number(u.uDaylight!.value) - sig.day),
    Math.abs(sun.y - sig.sunY),
    Math.abs(sky.r - sig.skyR),
    Math.abs(sky.g - sig.skyG),
    Math.abs(sky.b - sig.skyB),
    Math.abs(aer.x - sig.aerR),
    Math.abs(aer.y - sig.aerG),
    Math.abs(aer.z - sig.aerB),
  );
  u.uEnvMapValidity.value = 1 - THREE.MathUtils.smoothstep(diff, 0.08, 0.48);
};

const createCameraTemporal = (): CameraTemporalState => ({
  pos: new THREE.Vector3(),
  dir: new THREE.Vector3(0, 0, -1),
  tmpPos: new THREE.Vector3(),
  tmpDir: new THREE.Vector3(),
  hasPrev: false,
  valid: 0,
  frameOpen: false,
});

const readCameraWorldPose = (
  camera: THREE.Camera,
  pos: THREE.Vector3,
  dir: THREE.Vector3,
): void => {
  camera.updateWorldMatrix(true, false);
  const e = camera.matrixWorld.elements;
  pos.set(e[12]!, e[13]!, e[14]!);
  dir.set(-e[8]!, -e[9]!, -e[10]!);
  if (dir.lengthSq() > 0) dir.normalize();
  else dir.set(0, 0, -1);
};

const stepCameraTemporal = (
  state: CameraTemporalState,
  camera: THREE.Camera | undefined,
  forceCut: boolean,
  advanceFrame: boolean,
): number => {
  if (!camera || forceCut) {
    state.frameOpen = false;
    state.hasPrev = Boolean(camera);
    if (camera) readCameraWorldPose(camera, state.pos, state.dir);
    state.valid = 0;
    return 0;
  }
  const canWarm = advanceFrame || state.frameOpen;
  state.frameOpen = false;
  readCameraWorldPose(camera, state.tmpPos, state.tmpDir);
  const cut =
    !state.hasPrev ||
    state.pos.distanceToSquared(state.tmpPos) > 36 ||
    state.dir.dot(state.tmpDir) < 0.9;
  if (cut) {
    state.pos.copy(state.tmpPos);
    state.dir.copy(state.tmpDir);
    state.hasPrev = true;
    state.valid = 0;
    return 0;
  }
  if (!canWarm) return state.valid;
  state.pos.copy(state.tmpPos);
  state.dir.copy(state.tmpDir);
  state.valid = Math.min(1, state.valid + 0.35);
  return state.valid;
};

function syncWaterCloudUniforms(u: Record<string, THREE.IUniform>, env: WaterEnvUpdate): void {
  if (typeof env.cloudCoverage === 'number') u.uCloudCoverage!.value = env.cloudCoverage;
  if (typeof env.cloudDensity === 'number') u.uCloudDensity!.value = env.cloudDensity;
  if (typeof env.cloudContrast === 'number') u.uCloudContrast!.value = env.cloudContrast;
  if (typeof env.cloudAltitude === 'number' && u.uCloudAltitude) {
    u.uCloudAltitude.value = env.cloudAltitude;
  }
  if (env.cloudWindDir && u.uCloudWindDir) {
    (u.uCloudWindDir.value as THREE.Vector2).copy(env.cloudWindDir);
  }
  if (typeof env.cloudWindSpeed === 'number' && u.uCloudWindSpeed) {
    u.uCloudWindSpeed.value = env.cloudWindSpeed;
  }
  if (typeof env.cloudTime === 'number' && u.uCloudTime) u.uCloudTime.value = env.cloudTime;
  if (typeof env.cloudStorm === 'number' && u.uCloudStorm) u.uCloudStorm.value = env.cloudStorm;
}

interface CloudFieldBinding {
  tex: THREE.Texture | null;
  readonly window: THREE.Vector4;
  hasWindow: boolean;
  ready: number;
  touched: boolean;
}

const createCloudFieldBinding = (): CloudFieldBinding => ({
  tex: null,
  window: new THREE.Vector4(),
  hasWindow: false,
  ready: 0,
  touched: false,
});

const clearCloudField = (field: CloudFieldBinding): void => {
  field.tex = null;
  field.window.set(0, 0, 0, 0);
  field.hasWindow = false;
  field.ready = 0;
};

const resetCloudField = (field: CloudFieldBinding): void => {
  clearCloudField(field);
  field.touched = false;
};

const resolveCloudField = (field: CloudFieldBinding, env: WaterEnvUpdate): boolean => {
  const hasTexProp = 'cloudFieldTex' in env;
  const hasWin = Boolean(env.cloudFieldWindow);
  const hasReady = typeof env.cloudFieldReady === 'number';
  if (!hasTexProp && !hasWin && !hasReady) return false;
  field.touched = true;
  const prevTex = field.tex;
  const nextTex = hasTexProp ? (env.cloudFieldTex ?? null) : prevTex;
  if (!nextTex) {
    clearCloudField(field);
    return true;
  }
  const replaced = prevTex !== nextTex;
  field.tex = nextTex;
  if (hasWin) {
    field.window.copy(env.cloudFieldWindow!);
    field.hasWindow = true;
  } else if (replaced) {
    field.window.set(0, 0, 0, 0);
    field.hasWindow = false;
  }
  const rawReady = hasReady ? env.cloudFieldReady! : replaced ? 0 : field.ready;
  field.ready =
    Number.isFinite(rawReady) && rawReady > 0.5 && field.hasWindow && field.window.z > 0.00001
      ? 1
      : 0;
  return true;
};

const applyCloudFieldUniforms = (
  u: Record<string, THREE.IUniform>,
  field: CloudFieldBinding,
): void => {
  if (u.uCloudFieldTex) u.uCloudFieldTex.value = field.tex;
  if (u.uCloudFieldWindow) (u.uCloudFieldWindow.value as THREE.Vector4).copy(field.window);
  if (u.uCloudFieldReady) u.uCloudFieldReady.value = field.ready;
};

const syncCloudBodies = (
  bodies: Map<number, WaterBodyEntry>,
  lastEnv: MutableWaterEnv,
  cloudField: CloudFieldBinding,
  env: WaterEnvUpdate | undefined,
  entry?: WaterBodyEntry,
): void => {
  if (!env) return;
  mergeWaterEnv(lastEnv, env);
  const fieldChanged = resolveCloudField(cloudField, env);
  if (entry) {
    syncWaterCloudUniforms(entry.surface.uniforms, env);
    if (cloudField.touched) applyCloudFieldUniforms(entry.surface.uniforms, cloudField);
    if (!fieldChanged) return;
  }
  for (const { surface } of bodies.values()) {
    if (surface === entry?.surface) continue;
    if (!entry) syncWaterCloudUniforms(surface.uniforms, env);
    if (fieldChanged) applyCloudFieldUniforms(surface.uniforms, cloudField);
  }
};

function syncWaterEnvUniforms(
  mat: THREE.ShaderMaterial,
  env: WaterEnvUpdate | undefined,
  sig: EnvMapSig,
  aerialReset: AerialResetState,
): void {
  if (!env) return;
  const u = mat.uniforms;
  if (env.sunDir) (u.uSunDir!.value as THREE.Vector3).copy(env.sunDir).normalize();
  if (env.sunColor) (u.uSunColor!.value as THREE.Color).copy(env.sunColor);
  if (env.skyColor) (u.uSkyColor!.value as THREE.Color).copy(env.skyColor);
  if (env.horizonColor) (u.uHorizonColor!.value as THREE.Color).copy(env.horizonColor);
  if (env.aerial) {
    for (const [name, uniform] of Object.entries(env.aerial)) {
      if (u[name]) u[name].value = uniform.value;
    }
  } else if (env.aerial === null) {
    restoreAerialDefaults(u, aerialReset);
  }
  if (env.skyIrradiance) (u.uSkyIrradiance!.value as THREE.Color).copy(env.skyIrradiance);
  if (typeof env.daylight === 'number') u.uDaylight!.value = env.daylight;
  syncWaterCloudUniforms(u, env);
  if (typeof env.rainIntensity === 'number') u.uRainIntensity!.value = env.rainIntensity;
  if (typeof env.wetness === 'number') u.uWetness!.value = env.wetness;
  if (typeof env.rippleTime === 'number') u.uAshfoxRippleTime!.value = env.rippleTime;
  if ('envMap' in env) applyWaterEnvMap(u, env.envMap);
  syncEnvMapValidity(u, sig);
}

const markTemporalFrame = (state: CameraTemporalState, dt: number): void => {
  if (dt > 0) state.frameOpen = true;
};

const setSurfaceTemporalValid = (surface: THREE.ShaderMaterial, valid: number): void => {
  if (surface.uniforms.uReflTemporalValid) surface.uniforms.uReflTemporalValid.value = valid;
};

interface WaterBodyEntry {
  readonly surface: THREE.ShaderMaterial;
  readonly variants: Map<string, THREE.ShaderMaterial>;
  readonly envSig: EnvMapSig;
  readonly aerial: AerialResetState;
}

const nextEnvStale = (
  prev: THREE.Texture | null | undefined,
  env: WaterEnvUpdate,
  keep: boolean,
) => {
  const base = prev ?? null;
  const next = 'envMap' in env ? (env.envMap ?? null) : base;
  return next !== null && next === base && keep;
};

const pickCloudEnvReader = (
  prev: (() => WaterEnvUpdate) | null,
  env: WaterEnvUpdate,
): (() => WaterEnvUpdate) | null => ('readCloudEnv' in env ? (env.readCloudEnv ?? null) : prev);

const syncAttachCloud = (
  bodies: Map<number, WaterBodyEntry>,
  lastEnv: MutableWaterEnv,
  cloudField: CloudFieldBinding,
  entry: WaterBodyEntry,
  readCloudEnv: (() => WaterEnvUpdate) | null,
): void => {
  const cloudEnv = readCloudEnv?.();
  if (cloudEnv) syncCloudBodies(bodies, lastEnv, cloudField, cloudEnv, entry);
  else if (cloudField.touched) applyCloudFieldUniforms(entry.surface.uniforms, cloudField);
};

const createWaterEnvState = (bodies: Map<number, WaterBodyEntry>, cam: CameraTemporalState) => {
  const lastEnv: MutableWaterEnv = {};
  const cloudField = createCloudFieldBinding();
  let hasEnv = false;
  let envStale = false;
  let readCloudEnv: (() => WaterEnvUpdate) | null = null;
  const syncEnv = (env?: WaterEnvUpdate): void => {
    if (!env) return;
    readCloudEnv = pickCloudEnvReader(readCloudEnv, env);
    const aerialChanged = env.aerial !== undefined && (lastEnv.aerial ?? null) !== env.aerial;
    envStale = nextEnvStale(lastEnv.envMap, env, aerialChanged || envStale);
    mergeWaterEnv(lastEnv, env);
    const fieldChanged = resolveCloudField(cloudField, env);
    hasEnv = true;
    if (aerialChanged) {
      cam.valid = 0;
      cam.frameOpen = false;
    }
    for (const { surface, envSig, aerial } of bodies.values()) {
      if (aerialChanged) {
        setSurfaceTemporalValid(surface, 0);
        if (envStale) envSig.invalidated = true;
      }
      syncWaterEnvUniforms(surface, env, envSig, aerial);
      if (fieldChanged) applyCloudFieldUniforms(surface.uniforms, cloudField);
    }
  };
  return {
    attach(entry: WaterBodyEntry): void {
      if (envStale && lastEnv.envMap) {
        entry.envSig.tex = lastEnv.envMap;
        entry.envSig.invalidated = true;
      }
      setSurfaceTemporalValid(entry.surface, cam.valid);
      syncWaterEnvUniforms(entry.surface, hasEnv ? lastEnv : undefined, entry.envSig, entry.aerial);
      syncAttachCloud(bodies, lastEnv, cloudField, entry, readCloudEnv);
    },
    syncWetness: (rainIntensity: number, wetness: number, rippleTime: number): void => {
      syncEnv({ rainIntensity, wetness, rippleTime });
      syncCloudBodies(bodies, lastEnv, cloudField, readCloudEnv?.());
    },
    clear(): void {
      readCloudEnv = null;
      resetCloudField(cloudField);
      lastEnv.envMap = null;
      lastEnv.aerial = null;
      hasEnv = false;
      envStale = false;
    },
    syncEnv,
  };
};

/** The group of the meshes whose vertices name their bodies. */
const BODY_PER_VERTEX = -1;

/**
 * A water material names the one body of its mesh. In a world with water records, one that names
 * none has the body in each vertex.
 */
const groupMeshesByBody = (
  meshes: Set<THREE.Mesh>,
  fallbackCfg: AshfoxExportedWaterConfig | undefined,
  perVertex: boolean,
) => {
  const groups = new Map<
    number,
    { readonly meshes: Set<THREE.Mesh>; cfg?: AshfoxExportedWaterConfig }
  >();
  for (const mesh of meshes) {
    const own = readMeshWaterConfig(mesh);
    const indexed = perVertex && own?.bodyIndex === undefined;
    const cfg = indexed ? own : (own ?? fallbackCfg);
    const bodyIndex = indexed ? BODY_PER_VERTEX : (cfg?.bodyIndex ?? 0);
    let group = groups.get(bodyIndex);
    if (!group) {
      group = { meshes: new Set(), cfg };
      groups.set(bodyIndex, group);
    }
    group.meshes.add(mesh);
    group.cfg ??= cfg;
  }
  return groups;
};

/** Writes the bodies a group draws: every record of the world, or the one its meshes name. */
const writeBodies = (
  uniforms: Record<string, THREE.IUniform>,
  key: number,
  cfg: AshfoxExportedWaterConfig | undefined,
  bodies: readonly ResolvedWater[],
  worldFlowSpeed: number | undefined,
): void => {
  if (key === BODY_PER_VERTEX) {
    bodies.forEach((body, slot) =>
      applyWaterUniformConfig(uniforms, cfg, body, worldFlowSpeed, slot),
    );
  } else {
    applyWaterUniformConfig(uniforms, cfg, resolveWaterBody(bodies, cfg), worldFlowSpeed);
  }
};

const createBodyEntry = (
  key: number,
  meshes: Set<THREE.Mesh>,
  cfg: AshfoxExportedWaterConfig | undefined,
  options: NonNullable<Parameters<typeof createAshfoxWaterMaterial>[2]>,
): WaterBodyEntry => {
  const surface = createAshfoxWaterMaterial(meshes, cfg, {
    ...options,
    hasSkyExposure: false,
    hasSkyAccess: false,
    hasDepth: false,
  });
  surface.uniforms.uHasBodyIndex!.value = Number(key === BODY_PER_VERTEX);
  return {
    surface,
    variants: new Map(),
    envSig: createEnvMapSig(),
    aerial: createAerialResetState(surface.uniforms),
  };
};

const checkBodyCount = (bodies: readonly ResolvedWater[]): void => {
  if (bodies.length <= WATER_BODY_CAPACITY) return;
  throw new Error(
    `The world has ${bodies.length} water bodies; a water draw holds ${WATER_BODY_CAPACITY}.`,
  );
};

/** Gives a mesh the variant of its body's surface that its geometry calls for. */
const dressMesh = (
  mesh: THREE.Mesh,
  surface: THREE.ShaderMaterial,
  variants: Map<string, THREE.ShaderMaterial>,
): THREE.ShaderMaterial => {
  const cascade = Boolean(
    (mesh.userData as { ashfoxIsCascadeWater?: boolean }).ashfoxIsCascadeWater,
  );
  const variant = waterMaterialForGeometry(surface, variants, mesh, cascade);
  mesh.material = variant;
  return variant;
};

/**
 * Binds every mesh to the material of its group, made on first sight. Answers the materials in use.
 */
const bindBodyGroups = (
  meshes: Set<THREE.Mesh>,
  fallbackCfg: AshfoxExportedWaterConfig | undefined,
  registry: {
    readonly bodies: readonly ResolvedWater[];
    readonly bodyMats: Map<number, WaterBodyEntry>;
    readonly envState: ReturnType<typeof createWaterEnvState>;
    readonly time: number;
    readonly quality: LookQualityTier | undefined;
    readonly worldFlowSpeed: number | undefined;
  },
): THREE.ShaderMaterial[] => {
  const { bodies, bodyMats, envState, quality, worldFlowSpeed } = registry;
  const drawn: THREE.ShaderMaterial[] = [];
  for (const [key, group] of groupMeshesByBody(meshes, fallbackCfg, bodies.length > 0)) {
    const cfg = group.cfg ?? (key === BODY_PER_VERTEX ? undefined : { bodyIndex: key });
    let entry = bodyMats.get(key);
    if (!entry) {
      entry = createBodyEntry(key, group.meshes, cfg, {
        resolved: resolveWaterBody(bodies, cfg),
        quality,
        worldFlowSpeed,
      });
      bodyMats.set(key, entry);
      envState.attach(entry);
    }
    const { surface, variants } = entry;
    writeBodies(surface.uniforms, key, cfg, bodies, worldFlowSpeed);
    surface.uniforms.uTime!.value = registry.time;
    for (const mesh of group.meshes) drawn.push(dressMesh(mesh, surface, variants));
  }
  return drawn;
};

const syncBodyTemporal = (
  bodyMats: Map<number, WaterBodyEntry>,
  state: CameraTemporalState,
  camera: THREE.Camera | undefined,
  forceCut: boolean,
  advanceFrame: boolean,
): void => {
  const valid = stepCameraTemporal(state, camera, forceCut, advanceFrame);
  for (const { surface } of bodyMats.values()) setSurfaceTemporalValid(surface, valid);
};

function createWaterRegistryInternal(opts: {
  readonly seaLevel?: number;
  readonly waterBodies?: readonly ResolvedWater[];
  readonly worldFlowSpeed?: number;
  readonly quality?: LookQualityTier;
  readonly gridBounds?: WaterGridBounds;
  readonly onShoreGridChange?: (hasWater: boolean) => void;
}) {
  const meshes = new Set<THREE.Mesh>();
  const activeMats = new Set<THREE.ShaderMaterial>();
  const bodyMats = new Map<number, WaterBodyEntry>();
  const camTemporal = createCameraTemporal();
  const underwater = createAshfoxUnderwaterController(undefined, opts.gridBounds);
  const time = new WorldFrameClock();
  const seaLevel = opts.seaLevel ?? 0;
  let quality = opts.quality;
  let customMat: THREE.Material | null = null;
  let exportedCfg: AshfoxExportedWaterConfig | undefined;
  const bodies = opts.waterBodies ?? [];
  checkBodyCount(bodies);
  let underwaterClarity =
    opts.waterBodies?.[0]?.underwaterClarity ?? WORLD_WATER_DEFAULT_SETTINGS.underwaterClarity;
  const envState = createWaterEnvState(bodyMats, camTemporal);

  const adoptExportedConfig = (cfg: AshfoxExportedWaterConfig): void => {
    exportedCfg = cfg;
    underwaterClarity =
      resolveWaterBody(opts.waterBodies, cfg)?.underwaterClarity ??
      cfg.underwaterClarity ??
      WORLD_WATER_DEFAULT_SETTINGS.underwaterClarity;
  };

  const syncBinding = (): void => {
    const hasMeshes = meshes.size > 0;
    const prevMats = activeMats.size > 0 ? [...activeMats] : undefined;
    activeMats.clear();
    if (hasMeshes && customMat) {
      for (const mesh of meshes) mesh.material = customMat;
      const shader = customMat as THREE.ShaderMaterial;
      if (shader.isShaderMaterial && shader.uniforms?.uIsUnderwater) activeMats.add(shader);
    } else if (hasMeshes) {
      const drawn = bindBodyGroups(meshes, exportedCfg, {
        bodies,
        bodyMats,
        envState,
        time: time.value,
        quality,
        worldFlowSpeed: opts.worldFlowSpeed,
      });
      for (const material of drawn) activeMats.add(material);
    }
    if (prevMats) {
      for (const m of prevMats) {
        if (!activeMats.has(m)) m.uniforms.uIsUnderwater!.value = 0;
      }
    }
    for (const mesh of meshes) {
      mesh.layers.enable(0);
      mesh.layers.enable(ASHFOX_WATER_COMPOSITE_LAYER);
    }
    if (underwater.refreshMeshes(meshes, seaLevel)) opts.onShoreGridChange?.(hasMeshes);
  };

  const api = {
    meshes,
    time,
    underwater,
    adoptExportedConfig,
    syncBinding,
    setCustomMaterial(material: THREE.Material | null) {
      customMat = material;
      syncBinding();
    },
    setQuality(next: LookQualityTier) {
      quality = next;
      const octaves = LOOK_QUALITY_TIERS[next].waterCausticOctaves;
      for (const { surface } of bodyMats.values())
        surface.uniforms.uWaterCausticOctaves!.value = octaves;
    },
    advanceTime(dt: number) {
      time.advance(dt);
      const t = time.value;
      if (!customMat && bodyMats.size > 0) {
        for (const { surface } of bodyMats.values()) surface.uniforms.uTime!.value = t;
        return;
      }
      const customTime = (customMat as THREE.ShaderMaterial | null)?.uniforms?.uTime;
      if (customTime && meshes.size > 0) customTime.value = t;
    },
    syncWetness: envState.syncWetness,
    syncEnv: envState.syncEnv,
    setSubterraneanFactor(subFactor: number) {
      for (const { surface } of bodyMats.values()) {
        if (surface.uniforms.uCameraSubterraneanFactor) {
          surface.uniforms.uCameraSubterraneanFactor.value = subFactor;
        }
      }
    },
    updateUnderwater(
      scene: THREE.Scene,
      camera?: THREE.Camera,
      writeTime = false,
      forceCut = false,
      advanceFrame = false,
    ): number {
      syncBodyTemporal(bodyMats, camTemporal, camera, forceCut, advanceFrame);
      const uw = underwater.updateUnderwater(scene, camera, activeMats, underwaterClarity);
      if (camera) {
        const ud = scene.userData as {
          __ashfoxUnderwater?: number;
          __ashfoxUnderwaterTime?: number;
        };
        ud.__ashfoxUnderwater = uw;
        if (writeTime) ud.__ashfoxUnderwaterTime = time.value;
      }
      return uw;
    },
    dispose(scene?: THREE.Scene | null) {
      envState.clear();
      underwater.dispose(scene);
      meshes.clear();
      activeMats.clear();
      for (const { surface, variants } of bodyMats.values()) {
        surface.dispose();
        for (const variant of variants.values()) variant.dispose();
        variants.clear();
      }
      bodyMats.clear();
    },
  };
  return {
    api,
    openTemporalFrame: (dt: number) => markTemporalFrame(camTemporal, dt),
    releaseUnderwater: (next: THREE.Scene | null) => {
      underwater.updateUnderwater(next, undefined, activeMats, underwaterClarity);
    },
  };
}

/** Single-authority water surface, variant, ripple, and underwater registry shared by worlds and standalone mounts. */
export function createWaterSurfaceRegistry(
  opts: Parameters<typeof createWaterRegistryInternal>[0],
) {
  return createWaterRegistryInternal(opts).api;
}

function setSceneHook(scene: THREE.Scene | null, hook: BeforeRenderHook, add: boolean): void {
  if (!scene) return;
  const ud = scene.userData as { __ashfoxBeforeRender?: BeforeRenderHook[] };
  if (add) {
    (ud.__ashfoxBeforeRender ??= []).push(hook);
    return;
  }
  const idx = ud.__ashfoxBeforeRender?.indexOf(hook) ?? -1;
  if (idx >= 0) ud.__ashfoxBeforeRender!.splice(idx, 1);
}

/** Mounts AAA WorldWaterShader onto `*_water` meshes with Snell/Rayleigh optics. */
export function mountAshfoxWorldWater(
  root?: THREE.Object3D,
  opts?: { readonly quality?: LookQualityTier },
): {
  update(dt: number, env?: WaterEnvUpdate): void;
  prepareCamera(scene: THREE.Scene, camera: THREE.Camera): void;
  dispose(): void;
} {
  const udRoot = root?.userData as
    | {
        worldMeta?: Partial<Pick<WorldManifestWire, 'seaLevel' | 'water' | 'waterFlowSpeed'>>;
        __ashfoxWaterMountChunk?: (chunk: THREE.Object3D) => void;
      }
    | undefined;
  const {
    api: registry,
    openTemporalFrame,
    releaseUnderwater,
  } = createWaterRegistryInternal({
    seaLevel: udRoot?.worldMeta?.seaLevel,
    waterBodies: udRoot?.worldMeta?.water,
    worldFlowSpeed: udRoot?.worldMeta?.waterFlowSpeed,
    quality: opts?.quality,
  });
  let disposed = false;
  let hookScene: THREE.Scene | null = null;
  const syncScene = (): void => {
    let next: THREE.Scene | null = null;
    for (let cur: THREE.Object3D | null | undefined = root; cur; cur = cur.parent) {
      if ((cur as THREE.Scene).isScene) {
        next = cur as THREE.Scene;
        break;
      }
    }
    if (next === hookScene) return;
    setSceneHook(hookScene, runBeforeRender, false);
    setSceneHook((hookScene = next), runBeforeRender, true);
    releaseUnderwater(next);
  };
  const reconcileRoot = (): void => {
    if (!root || disposed) return;
    let seen = 0;
    let dirty = false;
    root.traverse((obj) => {
      if (!isWorldWaterMesh(obj)) return;
      seen += 1;
      if (!registry.meshes.has(obj)) dirty = true;
    });
    if (!dirty && seen === registry.meshes.size) return;
    const next = new Set<THREE.Mesh>();
    bindChunkWaterMeshes(root, next, null, registry.adoptExportedConfig);
    registry.meshes.clear();
    for (const mesh of next) registry.meshes.add(mesh);
    registry.syncBinding();
    if (registry.meshes.size === 0) releaseUnderwater(null);
  };
  const prepareCamera = (scene: THREE.Scene, camera: THREE.Camera): void => {
    if (disposed) return;
    reconcileRoot();
    if (registry.meshes.size > 0) registry.updateUnderwater(scene, camera, true);
  };
  const runBeforeRender: BeforeRenderHook = (_renderer, scene, camera) =>
    prepareCamera(scene, camera);
  const mountChunk = () => {
    reconcileRoot();
    if (!hookScene) syncScene();
  };
  reconcileRoot();
  if (udRoot) udRoot.__ashfoxWaterMountChunk = mountChunk;
  syncScene();
  return {
    update(dt, env) {
      if (disposed || !(dt >= 0)) return;
      reconcileRoot();
      registry.advanceTime(dt);
      openTemporalFrame(dt);
      registry.syncEnv(env);
      syncScene();
    },
    prepareCamera,
    dispose() {
      if (disposed) return;
      disposed = true;
      if (udRoot?.__ashfoxWaterMountChunk === mountChunk) delete udRoot.__ashfoxWaterMountChunk;
      setSceneHook(hookScene, runBeforeRender, false);
      registry.dispose(hookScene);
    },
  };
}
