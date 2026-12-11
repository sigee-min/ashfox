import * as THREE from 'three';
import {
  WORLD_AMBIENT_TUNING,
  type AmbientBlendMode,
  type AmbientPresetId,
  type AmbientTuningSpec,
} from '../../spec/ambient';
import { LOOK_QUALITY_TIERS, type LookQualitySpec, type LookQualityTier } from '../../spec/look';
import { WORLD_TIME_STAGES, type WorldAmbientEmitter } from '../../spec/worldManifest';
import { threeAdapter } from './adapter';
import { lifeHash, type LifeGroundPoint } from './worldLifeWalk';

export type AmbientSpriteShape = 'puff' | 'voxel_cube' | 'cross_card' | 'shard';

export interface AmbientRuntimePreset {
  readonly id: AmbientPresetId;
  readonly spawnRate: number;
  readonly lifetime: number;
  readonly sizeStart: number;
  readonly sizeEnd: number;
  readonly colorStart: string;
  readonly colorEnd: string;
  readonly alphaStart: number;
  readonly alphaEnd: number;
  readonly blend: AmbientBlendMode;
  readonly buoyancy: number;
  readonly drag: number;
  readonly windCoupling: number;
  readonly curlStrength: number;
  readonly lit: boolean;
  readonly emissiveGain: number;
  readonly softFade: number;
  readonly sprite: AmbientSpriteShape;
  readonly initSpeedY: number;
  readonly spreadSpeed: number;
}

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

export interface AshfoxWorldParticlesOptions {
  readonly quality?: LookQualityTier;
  readonly tuning?: AmbientTuningSpec;
}

export interface AshfoxWorldParticlesController {
  readonly group: THREE.Group;
  update(
    dt: number,
    timeStage: string,
    wind?: LifeGroundPoint,
    viewer?: LifeGroundPoint,
    camera?: THREE.Camera,
    skyColor?: THREE.Color,
    weather?: string,
  ): void;
  setQuality(tier: LookQualityTier): void;
  getStats(): AshfoxWorldParticleStats;
  dispose(): void;
}

type PresetTuple = readonly [
  id: AmbientPresetId,
  spawnRate: number,
  lifetime: number,
  sizeStart: number,
  sizeEnd: number,
  colorStart: string,
  colorEnd: string,
  alphaStart: number,
  alphaEnd: number,
  blend: AmbientBlendMode,
  buoyancy: number,
  drag: number,
  windCoupling: number,
  curlStrength: number,
  lit: boolean,
  emissiveGain: number,
  softFade: number,
  sprite: AmbientSpriteShape,
  initSpeedY: number,
  spreadSpeed: number,
];

function particlePresetOf(t: PresetTuple): AmbientRuntimePreset {
  return Object.freeze({
    id: t[0],
    spawnRate: t[1],
    lifetime: t[2],
    sizeStart: t[3],
    sizeEnd: t[4],
    colorStart: t[5],
    colorEnd: t[6],
    alphaStart: t[7],
    alphaEnd: t[8],
    blend: t[9],
    buoyancy: t[10],
    drag: t[11],
    windCoupling: t[12],
    curlStrength: t[13],
    lit: t[14],
    emissiveGain: t[15],
    softFade: t[16],
    sprite: t[17],
    initSpeedY: t[18],
    spreadSpeed: t[19],
  });
}

/** Resolved preset table matching `library/std/core/vfx/ambient.ashfox`. */
export const AMBIENT_RUNTIME_PRESETS: Readonly<Record<AmbientPresetId, AmbientRuntimePreset>> =
  Object.freeze({
    hearth_flame: particlePresetOf([
      'hearth_flame',
      14,
      0.75,
      0.24,
      0.08,
      '#fff0b8',
      '#e85214',
      0.9,
      0,
      'additive',
      1.6,
      0.4,
      0.2,
      0.35,
      false,
      1.8,
      0.25,
      'puff',
      0.35,
      0.14,
    ]),
    ember: particlePresetOf([
      'ember',
      6,
      1.8,
      0.06,
      0.02,
      '#ffd478',
      '#b8320e',
      0.95,
      0,
      'additive',
      1.1,
      0.65,
      0.45,
      0.75,
      false,
      2.2,
      0.15,
      'voxel_cube',
      0.55,
      0.32,
    ]),
    chimney_smoke: particlePresetOf([
      'chimney_smoke',
      3,
      7.5,
      0.35,
      1.45,
      '#bdc2cc',
      '#7c828c',
      0.42,
      0,
      'alpha',
      0.95,
      0.25,
      0.7,
      0.45,
      true,
      0,
      1.2,
      'puff',
      0.35,
      0.12,
    ]),
    firefly: particlePresetOf([
      'firefly',
      2.5,
      4.2,
      0.08,
      0.06,
      '#e8ff7a',
      '#a8e838',
      0.85,
      0,
      'additive',
      0.08,
      0.9,
      0.15,
      0.95,
      false,
      2.4,
      0.3,
      'puff',
      0.05,
      0.18,
    ]),
    sun_dust: particlePresetOf([
      'sun_dust',
      4,
      5.5,
      0.05,
      0.04,
      '#fff4d4',
      '#ffe2a8',
      0.32,
      0,
      'additive',
      -0.04,
      1.1,
      0.1,
      0.4,
      false,
      0.6,
      0.5,
      'puff',
      0,
      0.06,
    ]),
    leaf_fall: particlePresetOf([
      'leaf_fall',
      3.5,
      6,
      0.14,
      0.14,
      '#8ca844',
      '#c88632',
      0.92,
      0,
      'alpha',
      -0.65,
      0.85,
      0.8,
      0.85,
      true,
      0,
      0.2,
      'cross_card',
      -0.1,
      0.22,
    ]),
    petal_fall: particlePresetOf([
      'petal_fall',
      4,
      5.2,
      0.11,
      0.1,
      '#ffd8e4',
      '#f2a6be',
      0.88,
      0,
      'alpha',
      -0.45,
      1,
      0.9,
      0.9,
      true,
      0,
      0.2,
      'cross_card',
      -0.08,
      0.24,
    ]),
    fountain_mist: particlePresetOf([
      'fountain_mist',
      8,
      2.4,
      0.28,
      0.72,
      '#dceef8',
      '#ffffff',
      0.28,
      0,
      'alpha',
      0.35,
      0.75,
      0.55,
      0.5,
      true,
      0,
      0.8,
      'puff',
      0.25,
      0.36,
    ]),
    shore_mist: particlePresetOf([
      'shore_mist',
      3,
      4.8,
      0.65,
      1.6,
      '#d4e8f4',
      '#eef6fa',
      0.2,
      0,
      'alpha',
      0.15,
      0.6,
      0.65,
      0.35,
      true,
      0,
      1.4,
      'puff',
      0.08,
      0.22,
    ]),
    splash: particlePresetOf([
      'splash',
      12,
      0.65,
      0.1,
      0.05,
      '#e6f4fc',
      '#b8daf0',
      0.75,
      0,
      'alpha',
      -4.2,
      0.3,
      0.25,
      0.2,
      true,
      0,
      0.15,
      'shard',
      1.85,
      0.85,
    ]),
    rain: particlePresetOf([
      'rain',
      45,
      1.4,
      0.04,
      0.04,
      '#c8dcf0',
      '#a8c4dc',
      0.48,
      0.12,
      'alpha',
      -14,
      0.05,
      0.45,
      0.05,
      true,
      0,
      0.4,
      'shard',
      -2.5,
      0.15,
    ]),
    snow: particlePresetOf([
      'snow',
      24,
      5.5,
      0.09,
      0.08,
      '#f4f8ff',
      '#dce8f8',
      0.82,
      0,
      'alpha',
      -1.2,
      0.75,
      0.85,
      0.65,
      true,
      0,
      0.4,
      'puff',
      -0.2,
      0.25,
    ]),
  });

const PARTICLE_SPRITE_CODES: Readonly<Record<AmbientSpriteShape, number>> = Object.freeze({
  puff: 0,
  voxel_cube: 1,
  cross_card: 2,
  shard: 3,
});

const PARTICLE_TEX_COLS = 8;
const PARTICLE_STAGE_FADE_S = 2.0;
const PARTICLE_WIND_BLEND_S = 2.5;
const PARTICLE_PERIOD_S = 6300;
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
  readonly minX: number;
  readonly minY: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly maxZ: number;
  readonly centerX: number;
  readonly centerY: number;
  readonly centerZ: number;
  readonly boundRadius: number;
}

interface ParticleBucket {
  readonly geometry: THREE.InstancedBufferGeometry;
  readonly material: THREE.ShaderMaterial;
  readonly mesh: THREE.Mesh;
  readonly maxPossible: number;
  capacity: number;
  metaArray: Float32Array;
  metaAttr: THREE.InstancedBufferAttribute;
}

interface ParticleSharedUniforms {
  readonly time: { value: number };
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
  readonly frustum: THREE.Frustum;
  readonly projScreen: THREE.Matrix4;
  readonly tmpBox: THREE.Box3;
  readonly tmpSphere: THREE.Sphere;
}

function particleWeatherGate(preset: AmbientPresetId): string {
  return preset === 'rain' ? 'rain' : preset === 'snow' ? 'snowstorm' : '';
}

function particleBaseCount(emitter: WorldAmbientEmitter, preset: AmbientRuntimePreset): number {
  const raw = preset.spawnRate * preset.lifetime * emitter.rateScale;
  if (emitter.shape === 'point') return Math.max(1, Math.min(256, Math.round(raw)));
  const dx = Math.max(1, emitter.max[0] - emitter.min[0]);
  const dz = Math.max(1, emitter.max[2] - emitter.min[2]);
  const volumeScale = Math.min(6, Math.max(1, Math.sqrt((dx * dz) / 64)));
  return Math.max(1, Math.min(512, Math.round(raw * volumeScale)));
}

function writeParticleEmitterRow(
  data: Float32Array,
  row: number,
  emitter: WorldAmbientEmitter,
  preset: AmbientRuntimePreset,
  colorScratch: THREE.Color,
): void {
  const base = row * PARTICLE_TEX_COLS * 4;
  const shapeCode = emitter.shape === 'point' ? 0 : emitter.shape === 'box' ? 1 : 2;
  const radius = emitter.preset === 'chimney_smoke' ? emitter.radius : 0.22;
  const isPoint = emitter.shape === 'point';
  data[base + 0] = isPoint ? emitter.position[0] : emitter.min[0];
  data[base + 1] = isPoint ? emitter.position[1] : emitter.min[1];
  data[base + 2] = isPoint ? emitter.position[2] : emitter.min[2];
  data[base + 3] = shapeCode;
  data[base + 4] = isPoint ? radius : emitter.max[0] - emitter.min[0];
  data[base + 5] = isPoint ? radius : emitter.max[1] - emitter.min[1];
  data[base + 6] = isPoint ? radius : emitter.max[2] - emitter.min[2];
  data[base + 7] = lifeHash(emitter.seed, row);
  data[base + 8] = preset.lifetime;
  data[base + 9] = preset.sizeStart;
  data[base + 10] = preset.sizeEnd;
  data[base + 11] = preset.buoyancy;
  data[base + 12] = preset.drag;
  data[base + 13] = preset.windCoupling;
  data[base + 14] = preset.curlStrength;
  data[base + 15] = preset.emissiveGain;
  colorScratch.set(preset.colorStart);
  data[base + 16] = colorScratch.r;
  data[base + 17] = colorScratch.g;
  data[base + 18] = colorScratch.b;
  data[base + 19] = preset.alphaStart;
  colorScratch.set(preset.colorEnd);
  data[base + 20] = colorScratch.r;
  data[base + 21] = colorScratch.g;
  data[base + 22] = colorScratch.b;
  data[base + 23] = preset.alphaEnd;
  data[base + 24] = (emitter.stageMask & 1) !== 0 ? 1 : 0;
  data[base + 25] = (emitter.stageMask & 2) !== 0 ? 1 : 0;
  data[base + 26] = (emitter.stageMask & 4) !== 0 ? 1 : 0;
  data[base + 27] = (emitter.stageMask & 8) !== 0 ? 1 : 0;
  data[base + 28] = preset.initSpeedY;
  data[base + 29] = preset.spreadSpeed;
  data[base + 30] = 1;
  data[base + 31] = preset.lit ? 1 : 0;
}

function buildPackedAmbientEmitter(
  row: number,
  bucketIndex: number,
  emitter: WorldAmbientEmitter,
  preset: AmbientRuntimePreset,
): PackedAmbientEmitter {
  const drift = Math.max(
    2,
    Math.min(18, Math.abs(preset.buoyancy) * preset.lifetime * 0.65 + preset.sizeEnd * 2),
  );
  if (emitter.shape === 'point') {
    const [x, y, z] = emitter.position;
    const r = (emitter.preset === 'chimney_smoke' ? emitter.radius : 0.25) + drift;
    return {
      row,
      bucketIndex,
      priority: 0,
      shapeCode: 0,
      weatherGate: particleWeatherGate(emitter.preset),
      stageMask: emitter.stageMask,
      baseCount: particleBaseCount(emitter, preset),
      minX: x - r,
      minY: y - drift,
      minZ: z - r,
      maxX: x + r,
      maxY: y + r,
      maxZ: z + r,
      centerX: x,
      centerY: y + (preset.buoyancy > 0 ? drift * 0.4 : 0),
      centerZ: z,
      boundRadius: r,
    };
  }
  const [minX, minY, minZ] = emitter.min;
  const [maxX, maxY, maxZ] = emitter.max;
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  return {
    row,
    bucketIndex,
    priority: 1,
    shapeCode: emitter.shape === 'box' ? 1 : 2,
    weatherGate: particleWeatherGate(emitter.preset),
    stageMask: emitter.stageMask,
    baseCount: particleBaseCount(emitter, preset),
    minX: minX - drift,
    minY: minY - drift,
    minZ: minZ - drift,
    maxX: maxX + drift,
    maxY: maxY + drift,
    maxZ: maxZ + drift,
    centerX: cx,
    centerY: cy,
    centerZ: cz,
    boundRadius: Math.hypot(maxX - cx, maxY - cy, maxZ - cz) + drift,
  };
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
  const quad = new THREE.PlaneGeometry(2, 2);
  const geometry = new THREE.InstancedBufferGeometry();
  geometry.setIndex(quad.index);
  geometry.setAttribute('position', quad.attributes.position!);
  quad.dispose();

  const safeCap = Math.max(1, capacity);
  const metaArray = new Float32Array(safeCap * 2);
  const metaAttr = new THREE.InstancedBufferAttribute(metaArray, 2);
  metaAttr.setUsage(THREE.DynamicDrawUsage);
  geometry.setAttribute('aInstanceMeta', metaAttr);
  geometry.instanceCount = 0;

  const isAdditive = blend === 'additive';
  const material = new THREE.ShaderMaterial({
    vertexShader,
    fragmentShader,
    uniforms: THREE.UniformsUtils.clone(THREE.UniformsLib.fog),
    fog: true,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: isAdditive ? THREE.AdditiveBlending : THREE.NormalBlending,
  });
  material.uniforms.uTime = uniforms.time;
  material.uniforms.uStage = uniforms.stage;
  material.uniforms.uWind = uniforms.wind;
  material.uniforms.uSkyTint = uniforms.skyTint;
  material.uniforms.uEmitterTex = uniforms.emitterTex;
  material.uniforms.uEmitterTexSize = uniforms.emitterTexSize;
  material.uniforms.uSpriteShape = { value: PARTICLE_SPRITE_CODES[sprite] };
  material.uniforms.uIsAdditive = { value: isAdditive ? 1 : 0 };

  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = `ashfoxWorldParticles_${sprite}_${blend}`;
  mesh.frustumCulled = false;
  mesh.visible = false;
  mesh.renderOrder = isAdditive ? 5 : 4;
  mesh.userData.ashfoxCastShadow = false;
  mesh.raycast = () => {};

  return { geometry, material, mesh, maxPossible, capacity: safeCap, metaArray, metaAttr };
}

function advanceParticleStage(
  stage: THREE.Vector4,
  timeStage: string,
  step: number,
  snap: boolean,
): void {
  const delta = snap ? 1 : step / PARTICLE_STAGE_FADE_S;
  for (let i = 0; i < WORLD_TIME_STAGES.length; i += 1) {
    const target = WORLD_TIME_STAGES[i] === timeStage ? 1 : 0;
    const cur = stage.getComponent(i);
    const next = snap
      ? target
      : cur < target
        ? Math.min(target, cur + delta)
        : Math.max(target, cur - delta);
    stage.setComponent(i, next);
  }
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

function particleDistanceToViewer(
  em: PackedAmbientEmitter,
  vx: number,
  vy: number,
  vz: number,
  use3d: boolean,
): number {
  if (em.shapeCode === 0) {
    const dy = use3d ? vy - em.centerY : 0;
    return Math.hypot(vx - em.centerX, dy, vz - em.centerZ);
  }
  const cx = vx < em.minX ? em.minX : vx > em.maxX ? em.maxX : vx;
  const cy = use3d ? (vy < em.minY ? em.minY : vy > em.maxY ? em.maxY : vy) : 0;
  const cz = vz < em.minZ ? em.minZ : vz > em.maxZ ? em.maxZ : vz;
  return Math.hypot(vx - cx, use3d ? vy - cy : 0, vz - cz);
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
    return wanted;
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
  return used;
}

function cullAmbientEmitters(
  packed: readonly PackedAmbientEmitter[],
  bucketCount: number,
  stage: THREE.Vector4,
  weather: string,
  maxDist: number,
  fadeRatio: number,
  scratch: ParticleRuntimeScratch,
  viewer?: LifeGroundPoint,
  camera?: THREE.Camera,
): void {
  const hasCamera = camera !== undefined;
  if (hasCamera) {
    scratch.projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    scratch.frustum.setFromProjectionMatrix(scratch.projScreen);
  }
  const hasViewer = hasCamera || viewer !== undefined;
  const vx = hasCamera ? camera.position.x : (viewer?.x ?? 0);
  const vy = hasCamera ? camera.position.y : 0;
  const vz = hasCamera ? camera.position.z : (viewer?.z ?? 0);
  const fadeStart = maxDist * fadeRatio;
  const fadeSpan = Math.max(1e-3, maxDist - fadeStart);

  for (let i = 0; i < packed.length; i += 1) {
    const em = packed[i]!;
    scratch.desired[i] = 0;
    scratch.alloc[i] = 0;
    scratch.distScale[i] = 0;
    if (em.bucketIndex >= bucketCount) continue;
    if (em.weatherGate !== '' && em.weatherGate !== weather) continue;
    if (particleStageWeight(em.stageMask, stage) <= 0.001) continue;

    let dScale = 1;
    if (hasViewer) {
      const dist = particleDistanceToViewer(em, vx, vy, vz, hasCamera);
      if (dist >= maxDist) continue;
      if (dist > fadeStart) {
        const k = (dist - fadeStart) / fadeSpan;
        dScale = 1 - k * k * (3 - 2 * k);
      }
    }
    if (dScale <= 0.005) continue;

    if (hasCamera && !particleInFrustum(em, scratch)) continue;
    scratch.distScale[i] = dScale;
    scratch.desired[i] = Math.max(1, Math.round(em.baseCount * dScale));
  }
}

function particleInFrustum(em: PackedAmbientEmitter, scratch: ParticleRuntimeScratch): boolean {
  if (em.shapeCode === 0) {
    scratch.tmpSphere.center.set(em.centerX, em.centerY, em.centerZ);
    scratch.tmpSphere.radius = em.boundRadius;
    return scratch.frustum.intersectsSphere(scratch.tmpSphere);
  }
  scratch.tmpBox.min.set(em.minX, em.minY, em.minZ);
  scratch.tmpBox.max.set(em.maxX, em.maxY, em.maxZ);
  return scratch.frustum.intersectsBox(scratch.tmpBox);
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
  let tier: LookQualityTier = options.quality ?? 'balanced';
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
  const texHeight = Math.max(1, emitterCount);
  const texData = new Float32Array(PARTICLE_TEX_COLS * texHeight * 4);
  const emitterTex = new THREE.DataTexture(
    texData,
    PARTICLE_TEX_COLS,
    texHeight,
    THREE.RGBAFormat,
    THREE.FloatType,
  );
  emitterTex.minFilter = THREE.NearestFilter;
  emitterTex.magFilter = THREE.NearestFilter;
  emitterTex.generateMipmaps = false;
  emitterTex.flipY = false;

  const uniforms: ParticleSharedUniforms = {
    time: { value: 0 },
    stage: { value: new THREE.Vector4(0, 1, 0, 0) },
    wind: { value: new THREE.Vector2(PARTICLE_CALM_WIND.x, PARTICLE_CALM_WIND.z) },
    skyTint: { value: new THREE.Vector3(1, 1, 1) },
    emitterTex: { value: emitterTex },
    emitterTexSize: { value: new THREE.Vector2(PARTICLE_TEX_COLS, texHeight) },
  };

  const bucketSpecs: {
    sprite: AmbientSpriteShape;
    blend: AmbientBlendMode;
    maxPossible: number;
  }[] = [];
  const bucketLookup = new Map<string, number>();
  const packed: PackedAmbientEmitter[] = [];
  const colorScratch = new THREE.Color();
  for (let i = 0; i < emitterCount; i += 1) {
    const em = ordered[i]!;
    const preset = AMBIENT_RUNTIME_PRESETS[em.preset];
    const key = `${preset.sprite}:${preset.blend}`;
    let bIdx = bucketLookup.get(key);
    if (bIdx === undefined) {
      bIdx = bucketSpecs.length;
      bucketLookup.set(key, bIdx);
      bucketSpecs.push({ sprite: preset.sprite, blend: preset.blend, maxPossible: 0 });
    }
    const item = buildPackedAmbientEmitter(i, bIdx, em, preset);
    packed.push(item);
    bucketSpecs[bIdx]!.maxPossible += item.baseCount;
    writeParticleEmitterRow(texData, i, em, preset, colorScratch);
  }
  emitterTex.needsUpdate = true;

  const shaders = threeAdapter().shaders;
  const vertexShader = `${shaders.particlesHeader(tuning)}${shaders.worldParticlesVert}`;
  const fragmentShader = shaders.worldParticlesFrag;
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
    frustum: new THREE.Frustum(),
    projScreen: new THREE.Matrix4(),
    tmpBox: new THREE.Box3(),
    tmpSphere: new THREE.Sphere(),
  };

  let snap = true;
  let disposed = false;
  let visibleEmitters = 0;
  let visibleParticles = 0;
  let drawCalls = 0;

  return {
    group,
    setQuality(nextTier) {
      if (disposed || nextTier === tier) return;
      tier = nextTier;
      tierSpec = LOOK_QUALITY_TIERS[tier];
      for (let b = 0; b < buckets.length; b += 1) {
        const bucket = buckets[b]!;
        const needed = Math.max(1, Math.min(tierSpec.ambientParticlesMax, bucket.maxPossible));
        if (needed <= bucket.capacity) continue;
        bucket.metaArray = new Float32Array(needed * 2);
        bucket.metaAttr = new THREE.InstancedBufferAttribute(bucket.metaArray, 2);
        bucket.metaAttr.setUsage(THREE.DynamicDrawUsage);
        bucket.geometry.setAttribute('aInstanceMeta', bucket.metaAttr);
        bucket.capacity = needed;
      }
      scratch.prevAlloc.fill(-1);
    },
    update(dt, timeStage, wind = PARTICLE_CALM_WIND, viewer, camera, skyColor, weather = 'clear') {
      if (disposed) return;
      const step = dt > 0 && Number.isFinite(dt) ? Math.min(dt, 1) : 0;
      uniforms.time.value = (uniforms.time.value + step) % PARTICLE_PERIOD_S;
      advanceParticleStage(uniforms.stage.value, timeStage, step, snap);
      const windBlend = snap ? 1 : 1 - Math.exp(-step / PARTICLE_WIND_BLEND_S);
      uniforms.wind.value.x += (wind.x - uniforms.wind.value.x) * windBlend;
      uniforms.wind.value.y += (wind.z - uniforms.wind.value.y) * windBlend;
      updateParticleSkyTint(uniforms.skyTint.value, uniforms.stage.value, skyColor);
      snap = false;
      if (emitterCount === 0) return;

      cullAmbientEmitters(
        packed,
        buckets.length,
        uniforms.stage.value,
        weather,
        tierSpec.ambientDistanceM,
        fadeRatio,
        scratch,
        viewer,
        camera,
      );
      const budget = tierSpec.ambientParticlesMax;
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
      for (const bucket of buckets) {
        bucket.geometry.dispose();
        bucket.material.dispose();
      }
      emitterTex.dispose();
      group.removeFromParent();
      group.clear();
    },
  };
}
