import * as THREE from 'three';
import {
  WORLD_AMBIENT_TUNING,
  type AmbientBlendMode,
  type AmbientPresetId,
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

/** Engine-only initial velocity kinematics kept distinct from authored `std/core/vfx/ambient` presets. */
export interface AmbientEngineKinematics {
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
  /** Resolved authored presets from `worldState.life.ambientPresets` (`std/core/vfx/ambient.ashfox`). */
  readonly presets?: WorldAmbientPresetMap;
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

/** Engine-only kinematics per preset id (authored fields come solely from `worldState.life.ambientPresets`). */
export const AMBIENT_ENGINE_KINEMATICS: Readonly<Record<AmbientPresetId, AmbientEngineKinematics>> =
  Object.freeze({
    hearth_flame: Object.freeze({ initSpeedY: 0.35, spreadSpeed: 0.14 }),
    ember: Object.freeze({ initSpeedY: 0.55, spreadSpeed: 0.32 }),
    chimney_smoke: Object.freeze({ initSpeedY: 0.35, spreadSpeed: 0.12 }),
    firefly: Object.freeze({ initSpeedY: 0.05, spreadSpeed: 0.18 }),
    sun_dust: Object.freeze({ initSpeedY: 0, spreadSpeed: 0.06 }),
    leaf_fall: Object.freeze({ initSpeedY: -0.1, spreadSpeed: 0.22 }),
    petal_fall: Object.freeze({ initSpeedY: -0.08, spreadSpeed: 0.24 }),
    fountain_mist: Object.freeze({ initSpeedY: 0.25, spreadSpeed: 0.36 }),
    shore_mist: Object.freeze({ initSpeedY: 0.08, spreadSpeed: 0.22 }),
    splash: Object.freeze({ initSpeedY: 1.85, spreadSpeed: 0.85 }),
    rain: Object.freeze({ initSpeedY: -2.5, spreadSpeed: 0.15 }),
    snow: Object.freeze({ initSpeedY: -0.2, spreadSpeed: 0.25 }),
  });

const PARTICLE_SPRITE_CODES: Readonly<Record<AmbientSpriteShape, number>> = Object.freeze({
  puff: 0,
  voxel_cube: 1,
  cross_card: 2,
  shard: 3,
});

const PARTICLE_TEX_COLS = 8;
const PARTICLE_TARGET_ROWS = 512;
const PARTICLE_MAX_EMITTERS_PER_ROW = 512;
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
  readonly frustum: THREE.Frustum;
  readonly projScreen: THREE.Matrix4;
  readonly invGroup: THREE.Matrix4;
  readonly viewerPos: THREE.Vector3;
  readonly tmpBox: THREE.Box3;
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

function particleWeatherGate(preset: AmbientPresetId): string {
  return preset === 'rain' ? 'rain' : preset === 'snow' ? 'snowstorm' : '';
}

function particleBaseCount(emitter: WorldAmbientEmitter, preset: WorldAmbientPreset): number {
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
  preset: WorldAmbientPreset,
  kinematics: AmbientEngineKinematics,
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
  data[base + 28] = kinematics.initSpeedY;
  data[base + 29] = kinematics.spreadSpeed;
  data[base + 30] = 1;
  data[base + 31] = preset.lit ? 1 : 0;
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
  const radius = emitter.preset === 'chimney_smoke' ? emitter.radius : 0.22;
  const radiusBoost = isPoint ? Math.min(1.8, Math.max(1.0, radius / 0.5)) : 1.0;
  const spritePad = 1.45 * Math.max(preset.sizeStart, preset.sizeEnd, 0) * radiusBoost * 1.2;
  const padXZ = horizSpread + curlPad + spritePad;
  const padY = curlPad + spritePad;
  const windExtentFactor = Math.max(0, preset.windCoupling * tuning.windCouplingScale) * w;

  if (isPoint) {
    const [x, y, z] = emitter.position;
    const spawnXZ = radius * 0.5;
    const spawnY = radius * 0.1;
    return {
      row,
      bucketIndex,
      priority: 0,
      shapeCode: 0,
      weatherGate: particleWeatherGate(emitter.preset),
      stageMask: emitter.stageMask,
      baseCount: particleBaseCount(emitter, preset),
      distMinX: x,
      distMinY: y,
      distMinZ: z,
      distMaxX: x,
      distMaxY: y,
      distMaxZ: z,
      boundMinX: x - spawnXZ - padXZ,
      boundMinY: y - spawnY + dispMinY - padY,
      boundMinZ: z - spawnXZ - padXZ,
      boundMaxX: x + spawnXZ + padXZ,
      boundMaxY: y + spawnY + dispMaxY + padY,
      boundMaxZ: z + spawnXZ + padXZ,
      windExtentFactor,
    };
  }
  const [minX, minY, minZ] = emitter.min;
  const [maxX, maxY, maxZ] = emitter.max;
  const spawnMaxY = emitter.shape === 'surface' ? minY + Math.min(maxY - minY, 0.35) : maxY;
  return {
    row,
    bucketIndex,
    priority: 1,
    shapeCode: emitter.shape === 'box' ? 1 : 2,
    weatherGate: particleWeatherGate(emitter.preset),
    stageMask: emitter.stageMask,
    baseCount: particleBaseCount(emitter, preset),
    distMinX: minX,
    distMinY: minY,
    distMinZ: minZ,
    distMaxX: maxX,
    distMaxY: maxY,
    distMaxZ: maxZ,
    boundMinX: minX - padXZ,
    boundMinY: minY + dispMinY - padY,
    boundMinZ: minZ - padXZ,
    boundMaxX: maxX + padXZ,
    boundMaxY: spawnMaxY + dispMaxY + padY,
    boundMaxZ: maxZ + padXZ,
    windExtentFactor,
  };
}

function createParticleGeometry(capacity: number): {
  readonly geometry: THREE.InstancedBufferGeometry;
  readonly metaArray: Float32Array;
  readonly metaAttr: THREE.InstancedBufferAttribute;
  readonly capacity: number;
} {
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

function particleDistanceSquaredToViewer(
  em: PackedAmbientEmitter,
  vx: number,
  vy: number,
  vz: number,
  use3d: boolean,
): number {
  const cx = vx < em.distMinX ? em.distMinX : vx > em.distMaxX ? em.distMaxX : vx;
  const cy = use3d ? (vy < em.distMinY ? em.distMinY : vy > em.distMaxY ? em.distMaxY : vy) : 0;
  const cz = vz < em.distMinZ ? em.distMinZ : vz > em.distMaxZ ? em.distMaxZ : vz;
  const dx = vx - cx;
  const dy = use3d ? vy - cy : 0;
  const dz = vz - cz;
  return dx * dx + dy * dy + dz * dz;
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
  if (hasCamera) {
    scratch.lastCameraWorld.copy(camera.matrixWorld);
    scratch.lastProjection.copy(camera.projectionMatrix);
    scratch.projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    scratch.projScreen.multiply(group.matrixWorld);
    scratch.frustum.setFromProjectionMatrix(scratch.projScreen);
    scratch.viewerPos.setFromMatrixPosition(camera.matrixWorld);
    scratch.invGroup.copy(group.matrixWorld).invert();
    scratch.viewerPos.applyMatrix4(scratch.invGroup);
  } else if (viewer !== undefined) {
    scratch.lastViewerX = viewer.x;
    scratch.lastViewerZ = viewer.z;
    scratch.viewerPos.set(viewer.x, 0, viewer.z);
    scratch.invGroup.copy(group.matrixWorld).invert();
    scratch.viewerPos.applyMatrix4(scratch.invGroup);
  }
  const vx = scratch.viewerPos.x;
  const vy = hasCamera ? scratch.viewerPos.y : 0;
  const vz = scratch.viewerPos.z;
  const fadeStart = maxDist * fadeRatio;
  const fadeSpan = Math.max(1e-3, maxDist - fadeStart);
  const maxDistSq = maxDist * maxDist;
  const fadeStartSq = fadeStart * fadeStart;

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
      const distSq = particleDistanceSquaredToViewer(em, vx, vy, vz, hasCamera);
      if (distSq >= maxDistSq) continue;
      if (distSq > fadeStartSq) {
        const k = (Math.sqrt(distSq) - fadeStart) / fadeSpan;
        dScale = 1 - k * k * (3 - 2 * k);
      }
    }
    if (dScale <= 0.005) continue;

    if (hasCamera && !particleInFrustum(em, wind.x, wind.y, scratch)) continue;
    scratch.distScale[i] = dScale;
    scratch.desired[i] = Math.max(1, Math.round(em.baseCount * dScale));
  }
  return true;
}

function particleInFrustum(
  em: PackedAmbientEmitter,
  windX: number,
  windZ: number,
  scratch: ParticleRuntimeScratch,
): boolean {
  const wx = windX * em.windExtentFactor;
  const wz = windZ * em.windExtentFactor;
  scratch.tmpBox.min.set(
    em.boundMinX + (wx < 0 ? wx : 0),
    em.boundMinY,
    em.boundMinZ + (wz < 0 ? wz : 0),
  );
  scratch.tmpBox.max.set(
    em.boundMaxX + (wx > 0 ? wx : 0),
    em.boundMaxY,
    em.boundMaxZ + (wz > 0 ? wz : 0),
  );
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
    time: new WorldFrameClock(PARTICLE_PERIOD_S),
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
    const kinematics = AMBIENT_ENGINE_KINEMATICS[em.preset];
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
    writeParticleEmitterRow(texData, i, em, preset, kinematics, colorScratch);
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
    invGroup: new THREE.Matrix4(),
    viewerPos: new THREE.Vector3(),
    tmpBox: new THREE.Box3(),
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
    },
    update(dt, timeStage, wind = PARTICLE_CALM_WIND, viewer, camera, skyColor, weather = 'clear') {
      if (disposed) return;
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
