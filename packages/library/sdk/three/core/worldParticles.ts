import { particleAtlas, SPRITE_SIZE } from '../../spec/vfx';
import { particleQuad, particleMesh } from './worldParticlePass';
import * as THREE from 'three';
import {
  WORLD_AMBIENT_TUNING,
  type AmbientBlendMode,
  effectRules,
  AMBIENT_EMITTER_SHAPES,
  AMBIENT_SPRITE_SHAPES,
  type AmbientPresetId,
  type AmbientPresetRule,
  type AmbientSpriteShape,
  type AmbientTuningSpec,
  type WorldAmbientPreset,
  type WorldAmbientPresetMap,
} from '../../spec/ambient';
import { LOOK_QUALITY_TIERS, type LookQualitySpec, type LookQualityTier } from '../../spec/look';
import { WORLD_TIME_STAGES, type WorldAmbientEmitter } from '../../spec/worldManifest';
import { threeAdapter } from './adapter';
import { lifeHash, type LifeGroundPoint } from './worldLifeWalk';
import { refreshWorldTransform, WorldFrameClock } from './worldFrame';

export type AmbientEngineKinematics = AmbientPresetRule['motion'];
export const AMBIENT_ENGINE_KINEMATICS = Object.freeze(
  Object.fromEntries(
    (Object.keys(effectRules) as (keyof typeof effectRules)[]).map((id) => [
      id,
      effectRules[id].motion,
    ]),
  ) as Record<AmbientPresetId, AmbientEngineKinematics>,
);

export interface AshfoxWorldParticleStats {
  readonly quality: LookQualityTier;
  readonly maxParticles: number;
  readonly maxDrawCalls: number;
  readonly maxDistanceM: number;
  readonly totalEmitters: number;
  readonly visibleEmitters: number;
  readonly visibleParticles: number;
  readonly drawCalls: number;
}

/** Single-authority shared particle budget coordinating ambient emitters and weather VFX. */
export interface WorldParticleBudget {
  readonly tier: LookQualityTier;
  readonly totalMax: number;
  readonly weatherMax: number;
  readonly weatherUsed: number;
  reserveWeather(desired: number): number;
  ambientAvailable(): number;
  setQuality(tier: LookQualityTier): void;
  subscribe(listener: () => void): () => void;
}

/** Creates one shared particle budget owned across a world's ambient and weather runtimes. */
export function createWorldParticleBudget(
  quality: LookQualityTier = 'balanced',
): WorldParticleBudget {
  let tier: LookQualityTier = quality;
  const initSpec: LookQualitySpec = LOOK_QUALITY_TIERS[tier];
  let totalMax = initSpec.ambientParticlesMax;
  let weatherMax = Math.min(initSpec.weatherParticlesMax, totalMax);
  let weatherUsed = 0;
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of listeners) listener();
  };
  return {
    get tier() {
      return tier;
    },
    get totalMax() {
      return totalMax;
    },
    get weatherMax() {
      return weatherMax;
    },
    get weatherUsed() {
      return weatherUsed;
    },
    reserveWeather(desired) {
      const clamped =
        Number.isFinite(desired) && desired > 0 ? Math.min(weatherMax, Math.floor(desired)) : 0;
      if (clamped !== weatherUsed) {
        weatherUsed = clamped;
        notify();
      }
      return clamped;
    },
    ambientAvailable() {
      return Math.max(0, totalMax - weatherUsed);
    },
    setQuality(nextTier) {
      if (nextTier === tier) return;
      tier = nextTier;
      const nextSpec: LookQualitySpec = LOOK_QUALITY_TIERS[tier];
      totalMax = nextSpec.ambientParticlesMax;
      weatherMax = Math.min(nextSpec.weatherParticlesMax, totalMax);
      if (weatherUsed > weatherMax) weatherUsed = weatherMax;
      notify();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export interface AshfoxWorldParticlesOptions {
  readonly quality?: LookQualityTier;
  readonly tuning?: AmbientTuningSpec;
  /** Resolved authored presets from `worldState.life.ambientPresets` (`std/core/vfx/ambient.ashfox`). */
  readonly presets?: WorldAmbientPresetMap;
  /** Shared particle budget coordinating ambient emitters with camera-local weather VFX. */
  readonly particleBudget?: WorldParticleBudget;
}

export type WorldLifeUpdateFn = (
  dt: number,
  timeStage: string,
  wind?: LifeGroundPoint,
  viewer?: LifeGroundPoint,
  camera?: THREE.Camera,
  skyColor?: THREE.Color,
  weather?: string,
) => void;

export interface AshfoxWorldParticlesController {
  readonly group: THREE.Group;
  update: WorldLifeUpdateFn;
  setQuality(tier: LookQualityTier): void;
  /** Reset particle clock and culling state for an independent still capture. */
  reset(): void;
  getStats(): AshfoxWorldParticleStats;
  dispose(): void;
}

const PARTICLE_TEX_COLS = 8;
const PARTICLE_TARGET_ROWS = 512;
const PARTICLE_MAX_EMITTERS_PER_ROW = 512;
const PARTICLE_STAGE_FADE_S = 2.0;
const PARTICLE_WIND_BLEND_S = 2.5;
const PARTICLE_CALM_WIND: LifeGroundPoint = { x: 0.7, z: 0.3 };
const PARTICLE_DAYLIGHT = [
  [0.95, 0.8, 0.72],
  [1, 1, 1],
  [1, 0.78, 0.55],
  [0.13, 0.16, 0.24],
] as const;

interface PackedAmbientEmitter {
  readonly row: number;
  readonly bucketIndex: number;
  readonly priority: 0 | 1;
  readonly shapeCode: 0 | 1 | 2;
  readonly weatherGate: string;
  readonly stageMask: number;
  readonly baseCount: number;
  readonly distMinX: number;
  readonly distMinY: number;
  readonly distMinZ: number;
  readonly distMaxX: number;
  readonly distMaxY: number;
  readonly distMaxZ: number;
  readonly boundMinX: number;
  readonly boundMinY: number;
  readonly boundMinZ: number;
  readonly boundMaxX: number;
  readonly boundMaxY: number;
  readonly boundMaxZ: number;
  readonly spritePad: number;
  readonly windExtentFactor: number;
}

interface ParticleBucket {
  geometry: THREE.InstancedBufferGeometry;
  readonly material: THREE.ShaderMaterial;
  readonly mesh: THREE.Mesh;
  readonly maxPossible: number;
  capacity: number;
  metaArray: Float32Array;
  metaAttr: THREE.InstancedBufferAttribute;
}

interface ParticleSharedUniforms {
  readonly time: WorldFrameClock;
  readonly stage: { readonly value: THREE.Vector4 };
  readonly wind: { readonly value: THREE.Vector2 };
  readonly skyTint: { readonly value: THREE.Vector3 };
  readonly emitterTex: { readonly value: THREE.DataTexture };
  readonly emitterTexSize: { readonly value: THREE.Vector2 };
}

interface ParticleRuntimeScratch {
  readonly desired: Int32Array;
  readonly alloc: Int32Array;
  readonly prevAlloc: Int32Array;
  readonly distScale: Float32Array;
  readonly bucketDirty: Uint8Array;
  readonly bucketCursor: Int32Array;
  readonly frustumPlanes: Float64Array;
  readonly modelView: THREE.Matrix4;
  readonly lastCameraWorld: THREE.Matrix4;
  readonly lastProjection: THREE.Matrix4;
  readonly lastGroupWorld: THREE.Matrix4;
  readonly lastStage: THREE.Vector4;
  readonly lastWind: THREE.Vector2;
  lastViewerX: number;
  lastViewerZ: number;
  lastHasCamera: boolean;
  lastHasViewer: boolean;
  lastWeather: string;
  cullValid: boolean;
}

function particleBaseCount(
  emitter: WorldAmbientEmitter,
  preset: WorldAmbientPreset,
  tuning: AmbientTuningSpec,
): number {
  const raw = preset.spawnRate * preset.lifetime * emitter.rateScale;
  if (emitter.shape === 'point')
    return Math.max(1, Math.min(tuning.pointParticleCap, Math.round(raw)));
  const dx = Math.max(1, emitter.max[0] - emitter.min[0]);
  const dz = Math.max(1, emitter.max[2] - emitter.min[2]);
  const volumeScale = Math.min(
    tuning.volumeScaleMax,
    Math.max(tuning.volumeScaleMin, Math.sqrt((dx * dz) / tuning.volumeAreaM2)),
  );
  return Math.max(1, Math.min(tuning.volumeParticleCap, Math.round(raw * volumeScale)));
}

function writeParticleEmitterRow(
  data: Float32Array,
  row: number,
  emitter: WorldAmbientEmitter,
  preset: WorldAmbientPreset,
  kinematics: AmbientEngineKinematics,
  tuning: AmbientTuningSpec,
  c: THREE.Color,
): void {
  const isPoint = emitter.shape === 'point';
  const r = emitter.radius ?? tuning.pointRadiusM;
  c.set(preset.colorStart);
  const [sr, sg, sb] = [c.r, c.g, c.b];
  c.set(preset.colorEnd);
  const m = emitter.stageMask;
  data.set(
    [
      ...(isPoint ? emitter.position : emitter.min),
      AMBIENT_EMITTER_SHAPES.indexOf(emitter.shape),
      isPoint ? r : emitter.max[0] - emitter.min[0],
      isPoint ? r : emitter.max[1] - emitter.min[1],
      isPoint ? r : emitter.max[2] - emitter.min[2],
      lifeHash(emitter.seed, row),
      preset.lifetime,
      preset.sizeStart,
      preset.sizeEnd,
      preset.buoyancy,
      preset.drag,
      preset.windCoupling,
      preset.curlStrength,
      preset.emissiveGain,
      sr,
      sg,
      sb,
      preset.alphaStart,
      c.r,
      c.g,
      c.b,
      preset.alphaEnd,
      m & 1 ? 1 : 0,
      m & 2 ? 1 : 0,
      m & 4 ? 1 : 0,
      m & 8 ? 1 : 0,
      kinematics.initSpeedY,
      kinematics.spreadSpeed,
      1,
      // Sign carries the lighting flag, including an unambiguous unlit zero fade.
      preset.lit ? preset.softFade : -1 - preset.softFade,
    ],
    row * PARTICLE_TEX_COLS * 4,
  );
}

function particleIntegrateBounds(
  lifetime: number,
  drag: number,
): { readonly d1: number; readonly d2: number; readonly w: number } {
  const t = Math.max(lifetime, 0.05);
  const k = Math.max(drag, 0);
  const x = k * t;
  let d1 = t * (1 - 0.5 * x + x * x * 0.1666667);
  let d2 = t * t * (0.5 - x * 0.1666667 + x * x * 0.0416667);
  if (x > 0.001) {
    const decay = 1 - Math.exp(-x);
    d1 = decay / k;
    d2 = (x - decay) / (k * k);
  }
  return { d1, d2, w: Math.max(t - d1, 0) };
}

function buildPackedAmbientEmitter(
  row: number,
  bucketIndex: number,
  emitter: WorldAmbientEmitter,
  preset: WorldAmbientPreset,
  kinematics: AmbientEngineKinematics,
  tuning: AmbientTuningSpec,
): PackedAmbientEmitter {
  const safeLife = Math.max(preset.lifetime, 0.05);
  const { d1, d2, w } = particleIntegrateBounds(safeLife, preset.drag);
  const horizSpread = Math.abs(kinematics.spreadSpeed) * d1;
  const vy0 = kinematics.initSpeedY * 0.75;
  const vy1 = kinematics.initSpeedY * 1.25;
  const dispMinY = Math.min(0, vy0, vy1) * d1 + Math.min(0, preset.buoyancy * d2);
  const dispMaxY = Math.max(0, vy0, vy1) * d1 + Math.max(0, preset.buoyancy * d2);
  const curlPad = 4 * Math.max(0, preset.curlStrength) * Math.min(1, safeLife * 0.85);
  const isPoint = emitter.shape === 'point';
  const radius = emitter.radius ?? tuning.pointRadiusM;
  const radiusBoost = isPoint ? Math.min(1.8, Math.max(1.0, radius / 0.5)) : 1.0;
  const spritePad = 1.45 * Math.max(preset.sizeStart, preset.sizeEnd, 0) * radiusBoost * 1.2;
  const padXZ = horizSpread + curlPad;
  const padY = curlPad;
  const windExtentFactor = Math.max(0, preset.windCoupling * tuning.windCouplingScale) * w;

  const [minX, minY, minZ] = isPoint ? emitter.position : emitter.min;
  const [maxX, maxY, maxZ] = isPoint ? emitter.position : emitter.max;
  const spawnXZ = isPoint ? radius * 0.5 : 0;
  const spawnMinY = isPoint ? -radius * 0.1 : 0;
  const spawnMaxY = isPoint
    ? maxY + radius * 0.1
    : emitter.shape === 'surface'
      ? minY + Math.min(maxY - minY, 0.35)
      : maxY;
  return {
    row,
    bucketIndex,
    priority: isPoint ? 0 : 1,
    shapeCode: isPoint ? 0 : emitter.shape === 'box' ? 1 : 2,
    weatherGate:
      preset.initSpeedY === undefined
        ? effectRules[emitter.preset].weather
        : (preset.condition ?? ''),
    stageMask: emitter.stageMask,
    baseCount: particleBaseCount(emitter, preset, tuning),
    distMinX: minX,
    distMinY: minY,
    distMinZ: minZ,
    distMaxX: maxX,
    distMaxY: maxY,
    distMaxZ: maxZ,
    boundMinX: minX - spawnXZ - padXZ,
    boundMinY: minY + spawnMinY + dispMinY - padY,
    boundMinZ: minZ - spawnXZ - padXZ,
    boundMaxX: maxX + spawnXZ + padXZ,
    boundMaxY: spawnMaxY + dispMaxY + padY,
    boundMaxZ: maxZ + spawnXZ + padXZ,
    spritePad,
    windExtentFactor,
  };
}

function createParticleGeometry(capacity: number): {
  readonly geometry: THREE.InstancedBufferGeometry;
  readonly metaArray: Float32Array;
  readonly metaAttr: THREE.InstancedBufferAttribute;
  readonly capacity: number;
} {
  const geometry = particleQuad();
  const safeCap = Math.max(1, capacity);
  const metaArray = new Float32Array(safeCap * 2);
  const metaAttr = new THREE.InstancedBufferAttribute(metaArray, 2);
  metaAttr.setUsage(THREE.DynamicDrawUsage);
  geometry.setAttribute('aInstanceMeta', metaAttr);
  geometry.instanceCount = 0;
  return { geometry, metaArray, metaAttr, capacity: safeCap };
}

function createParticleBucket(
  sprite: AmbientSpriteShape,
  blend: AmbientBlendMode,
  capacity: number,
  maxPossible: number,
  uniforms: ParticleSharedUniforms,
  vertexShader: string,
  fragmentShader: string,
): ParticleBucket {
  const { geometry, metaArray, metaAttr, capacity: safeCap } = createParticleGeometry(capacity);

  const isAdditive = blend === 'additive';
  const mesh = particleMesh(
    geometry,
    `ashfoxWorldParticles_${sprite}_${blend}`,
    isAdditive ? 5 : 4,
    isAdditive,
    {
      vertexShader,
      fragmentShader,
      uniforms: THREE.UniformsUtils.clone(THREE.UniformsLib.fog),
    },
  );
  const { material } = mesh;
  material.uniforms.uTime = uniforms.time;
  material.uniforms.uStage = uniforms.stage;
  material.uniforms.uWind = uniforms.wind;
  material.uniforms.uSkyTint = uniforms.skyTint;
  material.uniforms.uEmitterTex = uniforms.emitterTex;
  material.uniforms.uEmitterTexSize = uniforms.emitterTexSize;
  material.uniforms.uSpriteShape = { value: AMBIENT_SPRITE_SHAPES.indexOf(sprite) };
  material.uniforms.uIsAdditive = { value: isAdditive ? 1 : 0 };

  return {
    geometry,
    material,
    mesh,
    maxPossible,
    capacity: safeCap,
    metaArray,
    metaAttr,
  };
}

function advanceParticleStage(
  stage: THREE.Vector4,
  timeStage: string,
  step: number,
  snap: boolean,
): boolean {
  const delta = snap ? 1 : step / PARTICLE_STAGE_FADE_S;
  let settled = true;
  for (let i = 0; i < WORLD_TIME_STAGES.length; i += 1) {
    const target = WORLD_TIME_STAGES[i] === timeStage ? 1 : 0;
    const cur = stage.getComponent(i);
    const next = snap
      ? target
      : cur < target
        ? Math.min(target, cur + delta)
        : Math.max(target, cur - delta);
    if (cur !== next) stage.setComponent(i, next);
    if (next !== target) settled = false;
  }
  return settled;
}

function updateParticleSkyTint(
  skyTint: THREE.Vector3,
  stage: THREE.Vector4,
  skyColor?: THREE.Color,
): void {
  let r = 0;
  let g = 0;
  let b = 0;
  for (let i = 0; i < WORLD_TIME_STAGES.length; i += 1) {
    const w = stage.getComponent(i);
    const day = PARTICLE_DAYLIGHT[i]!;
    r += day[0] * w;
    g += day[1] * w;
    b += day[2] * w;
  }
  if (skyColor) {
    const lum = Math.max(0.25, 0.2126 * r + 0.7152 * g + 0.0722 * b);
    r = r * 0.55 + skyColor.r * lum * 0.45;
    g = g * 0.55 + skyColor.g * lum * 0.45;
    b = b * 0.55 + skyColor.b * lum * 0.45;
  }
  skyTint.set(r, g, b);
}

function particleStageWeight(stageMask: number, stage: THREE.Vector4): number {
  let w = 0;
  if ((stageMask & 1) !== 0) w += stage.x;
  if ((stageMask & 2) !== 0) w += stage.y;
  if ((stageMask & 4) !== 0) w += stage.z;
  if ((stageMask & 8) !== 0) w += stage.w;
  return w;
}

function distributeParticleBudget(
  packed: readonly PackedAmbientEmitter[],
  priority: 0 | 1,
  budget: number,
  desired: Int32Array,
  alloc: Int32Array,
): number {
  if (budget <= 0) return 0;
  let wanted = 0;
  for (let i = 0; i < packed.length; i += 1) {
    if (packed[i]!.priority === priority) wanted += desired[i]!;
  }
  if (wanted === 0) return 0;
  if (wanted <= budget) {
    for (let i = 0; i < packed.length; i += 1) {
      if (packed[i]!.priority === priority) alloc[i] = desired[i]!;
    }
    // The return is bounded by the tier budget (at most 65536); keep it a small integer
    // even though the sum of all requested particles can exceed the integer budget.
    return wanted | 0;
  }
  const scale = budget / wanted;
  let used = 0;
  for (let i = 0; i < packed.length; i += 1) {
    if (packed[i]!.priority !== priority || desired[i]! <= 0) continue;
    const take = Math.min(budget - used, Math.floor(desired[i]! * scale));
    alloc[i] = take;
    used += take;
  }
  for (let i = 0; i < packed.length && used < budget; i += 1) {
    if (packed[i]!.priority === priority && desired[i]! > alloc[i]!) {
      alloc[i] = alloc[i]! + 1;
      used += 1;
    }
  }
  return used | 0;
}

const FRUSTUM_ROWS: readonly (readonly [number, number])[] = [
  [0, -1],
  [0, 1],
  [1, 1],
  [1, -1],
  [2, -1],
  [2, 1],
];

const AABB_OUT = new Float64Array(6);

function transformAabb(
  m: readonly number[],
  em: PackedAmbientEmitter,
  distOnly: boolean,
  wind: THREE.Vector2,
): Float64Array {
  let minX: number;
  let minY: number;
  let minZ: number;
  let maxX: number;
  let maxY: number;
  let maxZ: number;
  let padXY: number;
  if (distOnly) {
    minX = em.distMinX;
    minY = em.distMinY;
    minZ = em.distMinZ;
    maxX = em.distMaxX;
    maxY = em.distMaxY;
    maxZ = em.distMaxZ;
    padXY = 0;
  } else {
    const wx = wind.x * em.windExtentFactor;
    const wz = wind.y * em.windExtentFactor;
    minX = em.boundMinX + (wx < 0 ? wx : 0);
    minY = em.boundMinY;
    minZ = em.boundMinZ + (wz < 0 ? wz : 0);
    maxX = em.boundMaxX + (wx > 0 ? wx : 0);
    maxY = em.boundMaxY;
    maxZ = em.boundMaxZ + (wz > 0 ? wz : 0);
    padXY = em.spritePad;
  }
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  const hx = (maxX - minX) * 0.5;
  const hy = (maxY - minY) * 0.5;
  const hz = (maxZ - minZ) * 0.5;
  const tx = m[0]! * cx + m[4]! * cy + m[8]! * cz + m[12]!;
  const ty = m[1]! * cx + m[5]! * cy + m[9]! * cz + m[13]!;
  const tz = m[2]! * cx + m[6]! * cy + m[10]! * cz + m[14]!;
  const ex = Math.abs(m[0]!) * hx + Math.abs(m[4]!) * hy + Math.abs(m[8]!) * hz + padXY;
  const ey = Math.abs(m[1]!) * hx + Math.abs(m[5]!) * hy + Math.abs(m[9]!) * hz + padXY;
  const ez = Math.abs(m[2]!) * hx + Math.abs(m[6]!) * hy + Math.abs(m[10]!) * hz;
  AABB_OUT[0] = tx - ex;
  AABB_OUT[1] = tx + ex;
  AABB_OUT[2] = ty - ey;
  AABB_OUT[3] = ty + ey;
  AABB_OUT[4] = tz - ez;
  AABB_OUT[5] = tz + ez;
  return AABB_OUT;
}

function boxInFrustum(b: Float64Array, planes: Float64Array): boolean {
  for (let pi = 0; pi < 24; pi += 4) {
    const nx = planes[pi]!;
    const ny = planes[pi + 1]!;
    const nz = planes[pi + 2]!;
    if (
      nx * (nx > 0 ? b[1]! : b[0]!) +
        ny * (ny > 0 ? b[3]! : b[2]!) +
        nz * (nz > 0 ? b[5]! : b[4]!) +
        planes[pi + 3]! <
      0
    ) {
      return false;
    }
  }
  return true;
}

function cullAmbientEmitters(
  packed: readonly PackedAmbientEmitter[],
  bucketCount: number,
  group: THREE.Group,
  stage: THREE.Vector4,
  wind: THREE.Vector2,
  weather: string,
  maxDist: number,
  fadeRatio: number,
  scratch: ParticleRuntimeScratch,
  viewer?: LifeGroundPoint,
  camera?: THREE.Camera,
): boolean {
  const hasCamera = camera !== undefined;
  const hasViewer = hasCamera || viewer !== undefined;
  if (hasCamera) refreshWorldTransform(camera);
  if (hasViewer) refreshWorldTransform(group);
  if (
    scratch.cullValid &&
    scratch.lastHasCamera === hasCamera &&
    scratch.lastHasViewer === hasViewer &&
    scratch.lastWeather === weather &&
    scratch.lastStage.equals(stage) &&
    scratch.lastWind.equals(wind) &&
    (!hasViewer || scratch.lastGroupWorld.equals(group.matrixWorld)) &&
    (camera
      ? scratch.lastCameraWorld.equals(camera.matrixWorld) &&
        scratch.lastProjection.equals(camera.projectionMatrix)
      : !viewer || (scratch.lastViewerX === viewer.x && scratch.lastViewerZ === viewer.z))
  )
    return false;
  scratch.cullValid = true;
  scratch.lastHasCamera = hasCamera;
  scratch.lastHasViewer = hasViewer;
  scratch.lastWeather = weather;
  scratch.lastStage.copy(stage);
  scratch.lastWind.copy(wind);
  if (hasViewer) scratch.lastGroupWorld.copy(group.matrixWorld);
  let vx = 0;
  let vy = 0;
  let vz = 0;
  if (hasCamera) {
    scratch.lastCameraWorld.copy(camera.matrixWorld);
    scratch.lastProjection.copy(camera.projectionMatrix);
    const pm = camera.projectionMatrix.elements;
    const p = scratch.frustumPlanes;
    for (let r = 0; r < 6; r += 1) {
      const fr = FRUSTUM_ROWS[r]!;
      const row = fr[0];
      const sign = fr[1];
      const o = r * 4;
      for (let c = 0; c < 4; c += 1) p[o + c] = pm[c * 4 + 3]! + sign * pm[c * 4 + row]!;
    }
    scratch.modelView.multiplyMatrices(camera.matrixWorldInverse, group.matrixWorld);
    const cm = camera.matrixWorld.elements;
    vx = cm[12]!;
    vy = cm[13]!;
    vz = cm[14]!;
  } else if (viewer !== undefined) {
    scratch.lastViewerX = viewer.x;
    scratch.lastViewerZ = viewer.z;
    vx = viewer.x;
    vz = viewer.z;
  }
  const fadeStart = maxDist * fadeRatio;
  const fadeSpan = Math.max(1e-3, maxDist - fadeStart);
  const maxDistSq = maxDist * maxDist;
  const fadeStartSq = fadeStart * fadeStart;
  const gm = group.matrixWorld.elements;
  const mv = scratch.modelView.elements;
  const planes = scratch.frustumPlanes;

  for (let i = 0; i < packed.length; i += 1) {
    const em = packed[i]!;
    scratch.desired[i] = 0;
    scratch.distScale[i] = 0;
    if (
      em.bucketIndex >= bucketCount ||
      (em.weatherGate !== '' && em.weatherGate !== weather) ||
      particleStageWeight(em.stageMask, stage) <= 0.001
    )
      continue;

    let dScale = 1;
    if (hasViewer) {
      const b = transformAabb(gm, em, true, wind);
      const b0 = b[0]!;
      const b1 = b[1]!;
      const b2 = b[2]!;
      const b3 = b[3]!;
      const b4 = b[4]!;
      const b5 = b[5]!;
      const dx = vx - (vx < b0 ? b0 : vx > b1 ? b1 : vx);
      const dy = hasCamera ? vy - (vy < b2 ? b2 : vy > b3 ? b3 : vy) : 0;
      const dz = vz - (vz < b4 ? b4 : vz > b5 ? b5 : vz);
      const distSq = dx * dx + dy * dy + dz * dz;
      if (distSq >= maxDistSq) continue;
      if (distSq > fadeStartSq) {
        const k = (Math.sqrt(distSq) - fadeStart) / fadeSpan;
        dScale = 1 - k * k * (3 - 2 * k);
      }
    }
    if (dScale <= 0.005) continue;

    if (hasCamera) {
      if (!boxInFrustum(transformAabb(mv, em, false, wind), planes)) continue;
    }
    scratch.distScale[i] = dScale;
    scratch.desired[i] = Math.max(1, Math.round(em.baseCount * dScale));
  }
  return true;
}

function syncParticleBuckets(
  packed: readonly PackedAmbientEmitter[],
  buckets: readonly ParticleBucket[],
  texData: Float32Array,
  emitterTex: THREE.DataTexture,
  scratch: ParticleRuntimeScratch,
): number {
  scratch.bucketDirty.fill(0);
  scratch.bucketCursor.fill(0);
  let texChanged = false;
  let activeEmitters = 0;
  for (let i = 0; i < packed.length; i += 1) {
    const count = scratch.alloc[i]!;
    if (count > 0) activeEmitters += 1;
    const em = packed[i]!;
    if (count !== scratch.prevAlloc[i]) {
      scratch.prevAlloc[i] = count;
      if (em.bucketIndex < buckets.length) scratch.bucketDirty[em.bucketIndex] = 1;
    }
    const alphaIdx = i * PARTICLE_TEX_COLS * 4 + 30;
    const nextAlpha = count > 0 ? scratch.distScale[i]! : 0;
    if (Math.abs(texData[alphaIdx]! - nextAlpha) > 0.004) {
      texData[alphaIdx] = nextAlpha;
      texChanged = true;
    }
  }
  if (texChanged) emitterTex.needsUpdate = true;

  for (let i = 0; i < packed.length; i += 1) {
    const count = scratch.alloc[i]!;
    if (count <= 0) continue;
    const em = packed[i]!;
    const b = em.bucketIndex;
    if (scratch.bucketDirty[b] === 0) continue;
    const bucket = buckets[b]!;
    const arr = bucket.metaArray;
    let cursor = scratch.bucketCursor[b]!;
    for (let k = 0; k < count && cursor < bucket.capacity; k += 1) {
      const off = cursor * 2;
      arr[off] = em.row;
      arr[off + 1] = k;
      cursor += 1;
    }
    scratch.bucketCursor[b] = cursor;
  }

  for (let b = 0; b < buckets.length; b += 1) {
    if (scratch.bucketDirty[b] === 0) continue;
    const bucket = buckets[b]!;
    const count = scratch.bucketCursor[b]!;
    bucket.geometry.instanceCount = count;
    bucket.mesh.visible = count > 0;
    bucket.metaAttr.needsUpdate = true;
  }
  return activeEmitters;
}

/**
 * Stateless GPU-instanced ambient particle runtime for Three.js.
 * Groups all manifest `WorldAmbientEmitter` entries into at most `ambientDrawCallsMax` (8)
 * `(sprite, blend)` instanced draws backed by one packed emitter DataTexture, performs
 * zero-allocation CPU per-emitter frustum/distance culling and priority budgeting, and
 * evaluates particle physics strictly in the vertex shader via `particles.core.glsl`.
 */
export function createWorldParticlesController(
  root: THREE.Object3D,
  emitters: readonly WorldAmbientEmitter[] | undefined,
  options: AshfoxWorldParticlesOptions = {},
): AshfoxWorldParticlesController {
  const tuning = options.tuning ?? WORLD_AMBIENT_TUNING;
  const sharedBudget =
    options.particleBudget ?? createWorldParticleBudget(options.quality ?? 'balanced');
  let tier: LookQualityTier = sharedBudget.tier;
  let tierSpec: LookQualitySpec = LOOK_QUALITY_TIERS[tier];
  const fadeRatio = Math.min(
    0.95,
    tuning.distanceFadeStartM / Math.max(1, tuning.distanceFadeEndM),
  );
  const group = new THREE.Group();
  group.name = 'ashfoxWorldParticles';

  const source = emitters ?? [];
  const ordered = [
    ...source.filter((e) => e.shape === 'point'),
    ...source.filter((e) => e.shape !== 'point'),
  ];
  const emitterCount = ordered.length;
  const emittersPerRow = Math.min(
    PARTICLE_MAX_EMITTERS_PER_ROW,
    Math.max(1, Math.ceil(emitterCount / PARTICLE_TARGET_ROWS)),
  );
  const texWidth = emittersPerRow * PARTICLE_TEX_COLS;
  const texHeight = Math.max(1, Math.ceil(emitterCount / emittersPerRow));
  const texData = new Float32Array(texWidth * texHeight * 4);
  const emitterTex = new THREE.DataTexture(
    texData,
    texWidth,
    texHeight,
    THREE.RGBAFormat,
    THREE.FloatType,
  );
  emitterTex.minFilter = THREE.NearestFilter;
  emitterTex.magFilter = THREE.NearestFilter;
  emitterTex.generateMipmaps = false;
  emitterTex.flipY = false;

  const uniforms: ParticleSharedUniforms = {
    time: new WorldFrameClock(tuning.particlePeriodS),
    stage: { value: new THREE.Vector4(0, 1, 0, 0) },
    wind: {
      value: new THREE.Vector2(PARTICLE_CALM_WIND.x, PARTICLE_CALM_WIND.z),
    },
    skyTint: { value: new THREE.Vector3(1, 1, 1) },
    emitterTex: { value: emitterTex },
    emitterTexSize: { value: new THREE.Vector2(texWidth, texHeight) },
  };

  const bucketSpecs: {
    sprite: AmbientSpriteShape;
    blend: AmbientBlendMode;
    maxPossible: number;
  }[] = [];
  const bucketLookup = new Map<string, number>();
  const packed: PackedAmbientEmitter[] = [];
  const colorScratch = new THREE.Color();
  const presets = options.presets;
  for (let i = 0; i < emitterCount; i += 1) {
    const em = ordered[i]!;
    const preset = presets?.[em.preset];
    if (!preset) {
      emitterTex.dispose();
      throw new Error(`Ashfox world particles: missing resolved ambient preset "${em.preset}"`);
    }
    const kinematics =
      preset.initSpeedY === undefined
        ? AMBIENT_ENGINE_KINEMATICS[em.preset]
        : { initSpeedY: preset.initSpeedY, spreadSpeed: preset.spreadSpeed! };
    const key = `${preset.sprite}:${preset.blend}`;
    let bIdx = bucketLookup.get(key);
    if (bIdx === undefined) {
      bIdx = bucketSpecs.length;
      bucketLookup.set(key, bIdx);
      bucketSpecs.push({
        sprite: preset.sprite,
        blend: preset.blend,
        maxPossible: 0,
      });
    }
    const item = buildPackedAmbientEmitter(i, bIdx, em, preset, kinematics, tuning);
    packed.push(item);
    bucketSpecs[bIdx]!.maxPossible += item.baseCount;
    writeParticleEmitterRow(texData, i, em, preset, kinematics, tuning, colorScratch);
  }
  emitterTex.needsUpdate = true;

  const shaders = threeAdapter().shaders;
  const vertexShader = `${shaders.particlesHeader(tuning)}${shaders.worldParticlesVert}`;
  const fragmentShader = shaders.worldParticlesFrag;
  const atlas = new THREE.DataTexture(
    particleAtlas(),
    SPRITE_SIZE,
    SPRITE_SIZE * AMBIENT_SPRITE_SHAPES.length,
  );
  atlas.minFilter = atlas.magFilter = THREE.LinearFilter;
  atlas.needsUpdate = true;
  const buckets: ParticleBucket[] = [];
  for (let i = 0; i < bucketSpecs.length && i < tierSpec.ambientDrawCallsMax; i += 1) {
    const spec = bucketSpecs[i]!;
    const cap = Math.min(tierSpec.ambientParticlesMax, spec.maxPossible);
    const bucket = createParticleBucket(
      spec.sprite,
      spec.blend,
      cap,
      spec.maxPossible,
      uniforms,
      vertexShader,
      fragmentShader,
    );
    bucket.material.uniforms.uParticleAtlas = { value: atlas };
    buckets.push(bucket);
    group.add(bucket.mesh);
  }
  root.add(group);

  const scratch: ParticleRuntimeScratch = {
    desired: new Int32Array(emitterCount),
    alloc: new Int32Array(emitterCount),
    prevAlloc: new Int32Array(emitterCount).fill(-1),
    distScale: new Float32Array(emitterCount),
    bucketDirty: new Uint8Array(buckets.length),
    bucketCursor: new Int32Array(buckets.length),
    frustumPlanes: new Float64Array(24),
    modelView: new THREE.Matrix4(),
    lastCameraWorld: new THREE.Matrix4(),
    lastProjection: new THREE.Matrix4(),
    lastGroupWorld: new THREE.Matrix4(),
    lastStage: new THREE.Vector4(),
    lastWind: new THREE.Vector2(),
    lastViewerX: 0,
    lastViewerZ: 0,
    lastHasCamera: false,
    lastHasViewer: false,
    lastWeather: '',
    cullValid: false,
  };

  let snap = true;
  let lastStageName = '';
  let stageSettled = false;
  let hadSkyColor = false;
  const lastSkyColor = new THREE.Color();
  let disposed = false;
  let visibleEmitters = 0;
  let visibleParticles = 0;
  let drawCalls = 0;

  const syncTier = (nextTier: LookQualityTier): void => {
    if (nextTier === tier) return;
    tier = nextTier;
    tierSpec = LOOK_QUALITY_TIERS[tier];
    for (let b = 0; b < buckets.length; b += 1) {
      const bucket = buckets[b]!;
      const needed = Math.max(1, Math.min(tierSpec.ambientParticlesMax, bucket.maxPossible));
      if (needed <= bucket.capacity) continue;
      const oldGeometry = bucket.geometry;
      const next = createParticleGeometry(needed);
      bucket.geometry = next.geometry;
      bucket.metaArray = next.metaArray;
      bucket.metaAttr = next.metaAttr;
      bucket.capacity = next.capacity;
      bucket.mesh.geometry = next.geometry;
      oldGeometry.dispose();
    }
    scratch.prevAlloc.fill(-1);
    scratch.cullValid = false;
  };

  const applyBudgetAllocation = (): void => {
    const budget = sharedBudget.ambientAvailable();
    scratch.alloc.fill(0);
    const propUsed = distributeParticleBudget(packed, 0, budget, scratch.desired, scratch.alloc);
    const volUsed = distributeParticleBudget(
      packed,
      1,
      budget - propUsed,
      scratch.desired,
      scratch.alloc,
    );
    visibleParticles = propUsed + volUsed;
    visibleEmitters = syncParticleBuckets(packed, buckets, texData, emitterTex, scratch);
    drawCalls = 0;
    for (let b = 0; b < buckets.length; b += 1) {
      const bucket = buckets[b]!;
      if (bucket.mesh.visible && bucket.geometry.instanceCount > 0) drawCalls += 1;
    }
  };

  const unsubscribeBudget = sharedBudget.subscribe(() => {
    if (disposed || emitterCount === 0) return;
    syncTier(sharedBudget.tier);
    // Reuse the last demand even when a new tier requires fresh culling on the next frame.
    applyBudgetAllocation();
  });

  return {
    group,
    setQuality(nextTier) {
      if (disposed) return;
      sharedBudget.setQuality(nextTier);
      syncTier(sharedBudget.tier);
    },
    update(dt, timeStage, wind = PARTICLE_CALM_WIND, viewer, camera, skyColor, weather = 'clear') {
      if (disposed) return;
      if (sharedBudget.tier !== tier) syncTier(sharedBudget.tier);
      const step = dt > 0 && Number.isFinite(dt) ? (dt > 1 ? 1 : dt) : 0;
      uniforms.time.advance(step);
      const stageChanged = snap || lastStageName !== timeStage || !stageSettled;
      if (stageChanged) {
        stageSettled = advanceParticleStage(uniforms.stage.value, timeStage, step, snap);
        lastStageName = timeStage;
      }
      if (snap || uniforms.wind.value.x !== wind.x || uniforms.wind.value.y !== wind.z) {
        const windBlend = snap ? 1 : 1 - Math.exp(-step / PARTICLE_WIND_BLEND_S);
        uniforms.wind.value.x += (wind.x - uniforms.wind.value.x) * windBlend;
        uniforms.wind.value.y += (wind.z - uniforms.wind.value.y) * windBlend;
      }
      if (
        stageChanged ||
        hadSkyColor !== Boolean(skyColor) ||
        (skyColor && !lastSkyColor.equals(skyColor))
      ) {
        updateParticleSkyTint(uniforms.skyTint.value, uniforms.stage.value, skyColor);
        hadSkyColor = Boolean(skyColor);
        if (skyColor) lastSkyColor.copy(skyColor);
      }
      snap = false;
      if (emitterCount === 0) return;

      if (
        !cullAmbientEmitters(
          packed,
          buckets.length,
          group,
          uniforms.stage.value,
          uniforms.wind.value,
          weather,
          tierSpec.ambientDistanceM,
          fadeRatio,
          scratch,
          viewer,
          camera,
        )
      )
        return;
      applyBudgetAllocation();
    },
    reset() {
      if (disposed) return;
      uniforms.time.value = 0;
      uniforms.stage.value.set(0, 1, 0, 0);
      uniforms.wind.value.set(PARTICLE_CALM_WIND.x, PARTICLE_CALM_WIND.z);
      uniforms.skyTint.value.set(1, 1, 1);
      snap = true;
      lastStageName = '';
      stageSettled = false;
      hadSkyColor = false;
      scratch.prevAlloc.fill(-1);
      scratch.desired.fill(0);
      scratch.cullValid = false;
      applyBudgetAllocation();
    },
    getStats() {
      return {
        quality: tier,
        maxParticles: tierSpec.ambientParticlesMax,
        maxDrawCalls: tierSpec.ambientDrawCallsMax,
        maxDistanceM: tierSpec.ambientDistanceM,
        totalEmitters: emitterCount,
        visibleEmitters,
        visibleParticles,
        drawCalls,
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribeBudget();
      for (const bucket of buckets) {
        bucket.geometry.dispose();
        bucket.material.dispose();
      }
      atlas.dispose();
      emitterTex.dispose();
      group.removeFromParent();
      group.clear();
    },
  };
}
