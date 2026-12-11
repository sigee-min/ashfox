import * as THREE from 'three';
import { WORLD_WEATHER_PRESETS } from '@ashfox/engine-core/exports/worldSdk';
import { WETNESS_TUNING } from '../../../library/sdk/spec/wetness';
import type {
  AshfoxWorldStateMeta,
  createAshfoxWorldAtmosphere,
  createWorldLifeController,
} from '../../../library/sdk/three/adapters/v185';
import type { WorldObservationLook, WorldObservationPayload } from './observation/contract';

type Atmosphere = Pick<
  ReturnType<typeof createAshfoxWorldAtmosphere>,
  'setStage' | 'resetStage' | 'setEnabled' | 'getSkyColor' | 'updateStill'
>;

/** Applies requested time-of-day stage and weather fog multiplier to the world atmosphere. */
export class ObservationStage {
  private explicitStage?: string;
  private multiplier = 1;

  apply(
    atmo: Atmosphere,
    state: AshfoxWorldStateMeta | undefined,
    requestedStage: WorldObservationPayload['stage'],
    look: WorldObservationLook,
    life: ReturnType<typeof createWorldLifeController>,
    camera: THREE.PerspectiveCamera,
  ): { readonly stageName: string; readonly windSpeed: number } {
    const weather = WORLD_WEATHER_PRESETS[look.weather];
    const targetStage = requestedStage ?? state?.defaultStage;
    const stage = state?.timeStages.find((entry) => entry.stage === targetStage);
    if (stage && (requestedStage !== undefined || weather.fogMultiplier !== 1)) {
      if (this.explicitStage !== stage.stage || this.multiplier !== weather.fogMultiplier) {
        atmo.setStage(stage, {
          weatherMultiplier: weather.fogMultiplier,
          bake: true,
        });
      }
      this.explicitStage = stage.stage;
      this.multiplier = weather.fogMultiplier;
    } else if (this.explicitStage !== undefined) {
      atmo.resetStage();
      this.explicitStage = undefined;
      this.multiplier = 1;
    }
    atmo.setEnabled(true);
    const stageName = stage?.stage ?? state?.defaultStage ?? '';
    life.update(
      1,
      stageName,
      { x: weather.windSpeed * 0.82, z: weather.windSpeed * 0.57 },
      camera.position,
      camera,
      atmo.getSkyColor(),
      look.weather,
    );
    atmo.updateStill(camera);
    return { stageName, windSpeed: weather.windSpeed };
  }
}

const applyMaterialWetness = (
  mat: THREE.Material,
  look: WorldObservationLook,
  scene: THREE.Scene,
  seen: Set<THREE.Material>,
): (() => void) | undefined => {
  const std = mat as THREE.MeshStandardMaterial;
  if (
    !std.isMeshStandardMaterial ||
    std.blending === THREE.AdditiveBlending ||
    std.name === 'world_water' ||
    std.name === 'world_water_cascade' ||
    seen.has(mat)
  ) {
    return;
  }
  seen.add(mat);
  const color = std.color.clone();
  const roughness = std.roughness;
  const envMap = std.envMap;
  const envRotation = std.envMapRotation.clone();
  const envIntensity = std.envMapIntensity;
  std.color.multiplyScalar(1 - WETNESS_TUNING.porosityDarkening * look.wetness);
  std.roughness = Math.max(
    std.roughness * (1 - WETNESS_TUNING.roughnessDrop * look.wetness),
    WETNESS_TUNING.minWetRoughness,
  );
  // Three uses scene.environmentIntensity for inherited maps. Bind the atmosphere's
  // borrowed PMREM explicitly so this wet material's intensity drives the actual shader.
  const hadEnv = Boolean(envMap || scene.environment);
  if (!std.envMap) {
    std.envMap = scene.environment;
    std.envMapRotation.copy(scene.environmentRotation);
    std.envMapIntensity = scene.environmentIntensity;
  }
  const wetEnvironmentScale = look.reflections === 'off' ? -1 : 1.25;
  std.envMapIntensity *= 1 + wetEnvironmentScale * look.wetness;
  const envChanged = hadEnv !== Boolean(std.envMap || scene.environment);
  if (envChanged) std.needsUpdate = true;
  return () => {
    std.color.copy(color);
    std.roughness = roughness;
    std.envMap = envMap;
    std.envMapRotation.copy(envRotation);
    std.envMapIntensity = envIntensity;
    if (envChanged) std.needsUpdate = true;
  };
};

export const applyWorldObservationWetness = (
  root: THREE.Object3D,
  look: WorldObservationLook,
  scene: THREE.Scene,
): (() => void) => {
  const restore: (() => void)[] = [];
  if (look.wetness <= 0) return () => {};
  const seen = new Set<THREE.Material>();
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    for (const mat of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      const reset = mat && applyMaterialWetness(mat, look, scene, seen);
      if (reset) restore.push(reset);
    }
  });
  return () => restore.forEach((reset) => reset());
};

const hashUnit = (seed: number): number => {
  const x = Math.imul(seed ^ (seed >>> 16), 0x45d9f3b);
  const y = Math.imul(x ^ (x >>> 16), 0x45d9f3b);
  return ((y ^ (y >>> 16)) >>> 0) / 4294967295;
};

export const createRainStreaks = (
  camera: THREE.PerspectiveCamera,
  rain: number,
  windSpeed: number,
  material: THREE.LineBasicMaterial,
): THREE.LineSegments | null => {
  if (rain <= 0) return null;
  const count = Math.max(24, Math.round(rain * 320));
  const positions = new Float32Array(count * 6);
  const forward = new THREE.Vector3();
  const right = new THREE.Vector3();
  const up = new THREE.Vector3();
  camera.getWorldDirection(forward);
  camera.matrixWorld.extractBasis(right, up, new THREE.Vector3());
  const halfTan = Math.tan(THREE.MathUtils.degToRad(camera.fov * 0.5));
  const slant = Math.min(0.45, windSpeed * 0.03);
  for (let i = 0; i < count; i++) {
    const depth = 4 + hashUnit(i * 3 + 1) * 24;
    const spanY = depth * halfTan * 1.15;
    const spanX = spanY * camera.aspect;
    const ox = (hashUnit(i * 3 + 2) * 2 - 1) * spanX;
    const oy = (hashUnit(i * 3 + 3) * 2 - 1) * spanY;
    const bx = camera.position.x + forward.x * depth + right.x * ox + up.x * oy;
    const by = camera.position.y + forward.y * depth + right.y * ox + up.y * oy;
    const bz = camera.position.z + forward.z * depth + right.z * ox + up.z * oy;
    const len = 0.7 + rain * 0.8;
    positions.set([bx, by, bz, bx + slant * len, by - len, bz], i * 6);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  material.opacity = 0.25 + rain * 0.35;
  const lines = new THREE.LineSegments(geometry, material);
  lines.name = 'ashfoxWorldRain';
  lines.frustumCulled = false;
  return lines;
};
