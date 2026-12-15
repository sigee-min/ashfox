import * as THREE from 'three';
import {
  getShelterColumnGrid,
  wetShelterChunkAt,
  type WetShelterPartition,
  type ShelterColumnGrid,
} from '../../library/sdk/spec/wetness';
import { environment } from '@ashfox/engine-core/exports/worldSdk';
import type {
  AshfoxWorldChunkMeta,
  AshfoxWorldStateMeta,
  createAshfoxWorldAtmosphere,
  createWorldLifeController,
} from '../../../packages/library/sdk/three/adapters/v185';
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
    sheltered: ReturnType<typeof rainShelter>,
  ): { readonly stageName: string; readonly windSpeed: number } {
    const weather = environment.profiles[look.weather];
    // A still has one fog density for both aerial perspective and light halos.
    // Probe the air at the lens as a zero-length streak, leaving the stage haze intact.
    const { x, y, z } = camera.position;
    const multiplier =
      weather.fogMultiplier !== 1 && sheltered(x, y, z, 0, 0) ? 1 : weather.fogMultiplier;
    const targetStage = requestedStage ?? state?.defaultStage;
    const stage = state?.timeStages.find((entry) => entry.stage === targetStage);
    if (stage && (requestedStage !== undefined || multiplier !== 1)) {
      if (this.explicitStage !== stage.stage || this.multiplier !== multiplier) {
        atmo.setStage(stage, {
          weatherMultiplier: multiplier,
          bake: true,
        });
      }
      this.explicitStage = stage.stage;
      this.multiplier = multiplier;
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

const hashUnit = (seed: number): number => {
  const x = Math.imul(seed ^ (seed >>> 16), 0x45d9f3b);
  const y = Math.imul(x ^ (x >>> 16), 0x45d9f3b);
  return ((y ^ (y >>> 16)) >>> 0) / 4294967295;
};

interface RainPartition extends WetShelterPartition {
  readonly chunks: readonly Pick<AshfoxWorldChunkMeta, 'cx' | 'cz' | 'boxColliders'>[];
}

const intersectsRoof = (
  grid: ShelterColumnGrid,
  chunkRight: number,
  x: number,
  y: number,
  z: number,
  dx: number,
  drop: number,
): boolean => {
  const { minX, minZ, cellSize, cols, rows, maxTopY } = grid;
  const row = Math.floor((z - minZ) / cellSize);
  if (row < 0 || row >= rows) return false;
  const start = Math.max(0, Math.floor((x - minX) / cellSize));
  const end = Math.min(cols - 1, Math.floor((x + dx - minX) / cellSize));
  for (let col = start; col <= end; col++) {
    const right = Math.min(minX + (col + 1) * cellSize, chunkRight);
    const t = dx > 0 ? Math.min(1, (right - x) / dx) : 1;
    if (y - drop * t <= maxTopY[row * cols + col]!) return true;
  }
  return false;
};

// Streaks descend toward +X at fixed Z. Visit every crossed SDK column, including
// the lower endpoint and either side of a chunk seam. Reject the whole streak if
// its lowest point in any column falls under that column's roof.
export const rainShelter = (world: RainPartition) => {
  // Dry captures never need the shelter index.
  const index = () =>
    new Map(world.chunks.map((chunk) => [`${chunk.cx}_${chunk.cz}`, chunk.boxColliders]));
  let chunks: ReturnType<typeof index> | undefined;
  return (x: number, y: number, z: number, dx: number, drop: number): boolean => {
    chunks ??= index();
    const [first, cz] = wetShelterChunkAt(world, x, z);
    const [last] = wetShelterChunkAt(world, x + dx, z);
    for (let cx = first; cx <= last; cx++) {
      const boxes = chunks.get(`${cx}_${cz}`);
      const grid = boxes && getShelterColumnGrid(boxes);
      if (!grid) continue;
      const chunkRight = (cx + 1) * world.chunkSize - world.size / 2;
      if (intersectsRoof(grid, chunkRight, x, y, z, dx, drop)) return true;
    }
    return false;
  };
};

export const createRainStreaks = (
  camera: THREE.PerspectiveCamera,
  rain: number,
  windSpeed: number,
  material: THREE.LineBasicMaterial,
  sheltered: ReturnType<typeof rainShelter>,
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
  let used = 0;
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
    // Test the same float32 endpoints WebGL consumes. Rounding can move a
    // streak into a neighboring shelter column or onto the roof itself.
    const x = Math.fround(bx);
    const y = Math.fround(by);
    const z = Math.fround(bz);
    const endX = Math.fround(bx + slant * len);
    const endY = Math.fround(by - len);
    if (sheltered(x, y, z, endX - x, y - endY)) continue;
    positions.set([x, y, z, endX, endY, z], used);
    used += 6;
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions.subarray(0, used), 3));
  material.opacity = 0.25 + rain * 0.35;
  const lines = new THREE.LineSegments(geometry, material);
  lines.name = 'ashfoxWorldRain';
  lines.frustumCulled = false;
  return lines;
};
