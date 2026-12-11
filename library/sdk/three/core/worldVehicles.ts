import * as THREE from 'three';
import { threeAdapter } from './adapter';
import { markPointCasterDynamic } from './shadowCasters';
import { lifeHash, type LifeGroundPoint, type LifeVector } from './worldLifeWalk';

export interface AshfoxWorldVehicleLoop {
  readonly id: string;
  readonly kind: 'sedan' | 'taxi' | 'van';
  readonly color: number;
  readonly speedMps: number;
  readonly points: readonly LifeVector[];
  readonly closed?: boolean;
  readonly stages: readonly string[];
}

/** `[size, center, hex, lightKind]` where lightKind: 0 = fixed, 1 = body dye, 2 = headlight, 3 = taillight. */
type VehicleBox = readonly [
  size: LifeVector,
  center: LifeVector,
  hex: number,
  mode?: 0 | 1 | 2 | 3,
];

const TIRE_HEX = 0x22252a;
const BUMPER_HEX = 0x2e333b;
const GLASS_HEX = 0x5c7f99;
const HEAD_HEX = 0xf4f2e8;
const TAIL_HEX = 0xc92622;

const WHEEL_PAIR = (hw: number, z: number): readonly VehicleBox[] => [
  [[0.22, 0.44, 0.56], [hw, 0.22, z], TIRE_HEX, 0],
  [[0.22, 0.44, 0.56], [-hw, 0.22, z], TIRE_HEX, 0],
];

const SEDAN_BOXES: readonly VehicleBox[] = [
  ...WHEEL_PAIR(0.84, 1.15),
  ...WHEEL_PAIR(0.84, -1.15),
  [[1.72, 0.58, 3.6], [0, 0.58, 0], 0xffffff, 1],
  [[1.76, 0.22, 0.16], [0, 0.42, 1.84], BUMPER_HEX, 0],
  [[1.76, 0.22, 0.16], [0, 0.42, -1.84], BUMPER_HEX, 0],
  [[1.46, 0.52, 1.66], [0, 1.12, -0.1], GLASS_HEX, 0],
  [[1.48, 0.1, 1.44], [0, 1.41, -0.14], 0xffffff, 1],
  [[0.34, 0.16, 0.08], [0.56, 0.64, 1.82], HEAD_HEX, 2],
  [[0.34, 0.16, 0.08], [-0.56, 0.64, 1.82], HEAD_HEX, 2],
  [[0.36, 0.16, 0.08], [0.56, 0.64, -1.82], TAIL_HEX, 3],
  [[0.36, 0.16, 0.08], [-0.56, 0.64, -1.82], TAIL_HEX, 3],
];

const TAXI_BOXES: readonly VehicleBox[] = [
  ...SEDAN_BOXES,
  [[0.52, 0.16, 0.24], [0, 1.54, -0.05], HEAD_HEX, 2],
];

const VAN_BOXES: readonly VehicleBox[] = [
  ...WHEEL_PAIR(0.92, 1.35),
  ...WHEEL_PAIR(0.92, -1.35),
  [[1.9, 1.5, 3.2], [0, 1.04, -0.45], 0xffffff, 1],
  [[1.9, 0.72, 1.1], [0, 0.65, 1.65], 0xffffff, 1],
  [[1.72, 0.64, 0.7], [0, 1.32, 1.45], GLASS_HEX, 0],
  [[1.88, 0.16, 0.7], [0, 1.72, 1.38], 0xffffff, 1],
  [[1.94, 0.24, 0.16], [0, 0.44, 2.22], BUMPER_HEX, 0],
  [[1.94, 0.24, 0.16], [0, 0.44, -2.08], BUMPER_HEX, 0],
  [[0.36, 0.18, 0.08], [0.64, 0.7, 2.21], HEAD_HEX, 2],
  [[0.36, 0.18, 0.08], [-0.64, 0.7, 2.21], HEAD_HEX, 2],
  [[0.32, 0.28, 0.08], [0.68, 0.78, -2.06], TAIL_HEX, 3],
  [[0.32, 0.28, 0.08], [-0.68, 0.78, -2.06], TAIL_HEX, 3],
];

const VEHICLE_BODIES: Readonly<Record<AshfoxWorldVehicleLoop['kind'], readonly VehicleBox[]>> = {
  sedan: SEDAN_BOXES,
  taxi: TAXI_BOXES,
  van: VAN_BOXES,
};

function buildVehicleGeometry(boxes: readonly VehicleBox[]): THREE.BufferGeometry {
  const position: number[] = [];
  const normal: number[] = [];
  const color: number[] = [];
  const modeAttr: number[] = [];
  const index: number[] = [];
  const tint = new THREE.Color();
  for (const [size, center, hex, mode = 0] of boxes) {
    const geom = new THREE.BoxGeometry(...size);
    const base = position.length / 3;
    const at = geom.attributes.position!;
    const facing = geom.attributes.normal!;
    tint.set(hex);
    for (let i = 0; i < at.count; i += 1) {
      position.push(at.getX(i) + center[0], at.getY(i) + center[1], at.getZ(i) + center[2]);
      normal.push(facing.getX(i), facing.getY(i), facing.getZ(i));
      color.push(tint.r, tint.g, tint.b);
      modeAttr.push(mode);
    }
    for (const i of geom.index!.array) index.push(base + i);
    geom.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(position, 3));
  out.setAttribute('normal', new THREE.Float32BufferAttribute(normal, 3));
  out.setAttribute('color', new THREE.Float32BufferAttribute(color, 3));
  out.setAttribute('aVehMode', new THREE.Float32BufferAttribute(modeAttr, 1));
  out.setIndex(index);
  return out;
}

interface VehicleMaterialState {
  readonly material: THREE.MeshStandardMaterial;
  readonly lights: { value: number };
}

function createVehicleMaterial(): VehicleMaterialState {
  const lights = { value: 0 };
  const material = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.42,
    metalness: 0.25,
  });
  material.name = 'ashfox_life_vehicle';
  threeAdapter().materialHooks.install(material, {
    cacheKey: () => 'ashfox-life-vehicle-v2',
    compile: (shader) => {
      shader.uniforms.uVehLights = lights;
      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>\nattribute float aVehMode;\nattribute vec3 aVehDye;\nvarying float vVehMode;`,
        )
        .replace(
          '#include <color_vertex>',
          `#include <color_vertex>\nvVehMode = aVehMode;\nif (aVehMode > 0.5 && aVehMode < 1.5) vColor.rgb *= aVehDye;`,
        );
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>\nuniform float uVehLights;\nvarying float vVehMode;`,
        )
        .replace(
          '#include <emissivemap_fragment>',
          `#include <emissivemap_fragment>
        float isHead = step(1.5, vVehMode) * (1.0 - step(2.5, vVehMode));
        float isTail = step(2.5, vVehMode);
        totalEmissiveRadiance += (vec3(3.1, 3.0, 2.55) * isHead + vec3(2.9, 0.22, 0.16) * isTail) * uVehLights;`,
        );
    },
  });
  return { material, lights };
}

interface VehicleTrack {
  readonly loop: AshfoxWorldVehicleLoop;
  readonly points: readonly LifeVector[];
  readonly cumLen: readonly number[];
  readonly totalLen: number;
  readonly cycleLen: number;
  readonly fadeLen: number;
  readonly closed: boolean;
  dist: number;
}

const OPEN_RESET_PAD_MIN_M = 6;
const OPEN_FADE_MAX_M = 3;

function buildTrackPoints(loop: AshfoxWorldVehicleLoop): readonly LifeVector[] {
  if (!loop.closed || loop.points.length < 2) return loop.points;
  const first = loop.points[0]!;
  const last = loop.points[loop.points.length - 1]!;
  const gap = Math.hypot(last[0] - first[0], last[1] - first[1], last[2] - first[2]);
  return gap > 1e-4 ? [...loop.points, first] : loop.points;
}

function createVehicleTrack(loop: AshfoxWorldVehicleLoop): VehicleTrack {
  const closed = Boolean(loop.closed);
  const points = buildTrackPoints(loop);
  const cumLen = [0];
  let totalLen = 0;
  for (let i = 1; i < points.length; i += 1) {
    const [a, b] = [points[i - 1]!, points[i]!];
    totalLen += Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    cumLen.push(totalLen);
  }
  const safeTotal = Math.max(0.01, totalLen);
  const resetPad = closed ? 0 : Math.max(OPEN_RESET_PAD_MIN_M, loop.speedMps * 1.0);
  return {
    loop,
    points,
    cumLen,
    totalLen: safeTotal,
    cycleLen: safeTotal + resetPad,
    fadeLen: closed ? 0 : Math.min(OPEN_FADE_MAX_M, safeTotal * 0.15),
    closed,
    dist: lifeHash(loop.id, 2) * safeTotal,
  };
}

function openTrackScale(tr: VehicleTrack): number {
  if (tr.closed) return 1;
  if (tr.dist >= tr.totalLen) return 0;
  if (tr.fadeLen <= 1e-5) return 1;
  const edge = Math.min(tr.dist, tr.totalLen - tr.dist);
  return Math.min(1, Math.max(0, edge / tr.fadeLen));
}

class VehicleFleet {
  readonly mesh: THREE.InstancedMesh;
  private readonly tracks: readonly VehicleTrack[];
  private readonly matrix = new THREE.Matrix4();
  private readonly pos = new THREE.Vector3();
  private readonly turn = new THREE.Quaternion();
  private readonly euler = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly scale = new THREE.Vector3();

  constructor(
    kind: AshfoxWorldVehicleLoop['kind'],
    material: THREE.Material,
    loops: readonly AshfoxWorldVehicleLoop[],
  ) {
    const geom = buildVehicleGeometry(VEHICLE_BODIES[kind]);
    const dyes = loops.flatMap((v) => new THREE.Color(v.color).toArray());
    geom.setAttribute('aVehDye', new THREE.InstancedBufferAttribute(new Float32Array(dyes), 3));
    this.tracks = loops.map(createVehicleTrack);
    this.mesh = new THREE.InstancedMesh(geom, material, loops.length);
    this.mesh.name = `ashfoxWorldVehicles_${kind}`;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = true;
    this.mesh.receiveShadow = true;
    markPointCasterDynamic(this.mesh);
    this.mesh.raycast = () => {};
  }

  draw(dt: number, timeStage: string, viewer: LifeGroundPoint | undefined, reach: number): void {
    let anyVisible = false;
    const reach2 = reach * reach;
    for (let i = 0; i < this.tracks.length; i += 1) {
      const tr = this.tracks[i]!;
      const active = tr.loop.stages.includes(timeStage);
      tr.dist = (tr.dist + dt * tr.loop.speedMps) % tr.cycleLen;
      const sampleDist = Math.min(tr.dist, tr.totalLen);
      let seg = 0;
      while (seg < tr.cumLen.length - 2 && tr.cumLen[seg + 1]! < sampleDist) seg += 1;
      const a = tr.points[seg]!;
      const b = tr.points[seg + 1]!;
      const segSpan = Math.max(1e-5, tr.cumLen[seg + 1]! - tr.cumLen[seg]!);
      const t = (sampleDist - tr.cumLen[seg]!) / segSpan;
      this.pos.set(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t);
      const isNear =
        !viewer || (this.pos.x - viewer.x) ** 2 + (this.pos.z - viewer.z) ** 2 <= reach2;
      const s = active && isNear ? openTrackScale(tr) : 0;
      if (s > 0) anyVisible = true;
      this.euler.set(0, Math.atan2(b[0] - a[0], b[2] - a[2]), 0);
      this.turn.setFromEuler(this.euler);
      this.scale.setScalar(s);
      this.matrix.compose(this.pos, this.turn, this.scale);
      this.mesh.setMatrixAt(i, this.matrix);
    }
    this.mesh.visible = anyVisible;
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.mesh.dispose();
  }
}

/** Instanced voxel traffic controller with automatic night/dusk headlights and taillights. */
export class LifeVehicles {
  readonly meshes: readonly THREE.InstancedMesh[];
  private readonly fleets: readonly VehicleFleet[];
  private readonly matState = createVehicleMaterial();

  constructor(loops: readonly AshfoxWorldVehicleLoop[]) {
    const valid = loops.filter((v) => v.points.length >= 2);
    const kinds: readonly AshfoxWorldVehicleLoop['kind'][] = ['sedan', 'taxi', 'van'];
    this.fleets = kinds
      .map((kind) => ({ kind, members: valid.filter((v) => v.kind === kind) }))
      .filter(({ members }) => members.length > 0)
      .map(({ kind, members }) => new VehicleFleet(kind, this.matState.material, members));
    this.meshes = this.fleets.map((f) => f.mesh);
  }

  draw(
    dt: number,
    timeStage: string,
    viewer: LifeGroundPoint | undefined,
    reach: number,
    headlightLevel: number,
  ): void {
    this.matState.lights.value = headlightLevel;
    for (let i = 0; i < this.fleets.length; i += 1) {
      this.fleets[i]!.draw(dt, timeStage, viewer, reach);
    }
  }

  dispose(): void {
    for (const fleet of this.fleets) fleet.dispose();
    this.matState.material.dispose();
  }
}
