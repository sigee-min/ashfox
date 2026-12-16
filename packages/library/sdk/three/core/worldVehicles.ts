import { isSecondaryLod, type AshfoxTemplate } from './assets';
import type { AshfoxWorldNpcKit } from './worldLifeNpcs';
import { ensureInstancedWetExposureAttr } from './worldWetExposure';
import * as THREE from 'three';
import { threeAdapter } from './adapter';
import { markPointCasterDynamic } from './shadowCasters';
import { lifeHash, type LifeGroundPoint, type LifeVector } from './worldLifeWalk';

export interface AshfoxWorldVehicleLoop {
  readonly id: string;
  readonly kind: string;
  readonly model: string;
  readonly color: number;
  readonly speedMps: number;
  /** Fraction of the full cycle, including stop-bar holds and the offscreen reset. */
  readonly phase?: number;
  readonly holds?: readonly { readonly at: number; readonly dwellS: number }[];
  readonly points: readonly LifeVector[];
  readonly closed?: boolean;
  readonly stages: readonly string[];
}

interface VehicleSurface {
  readonly geometry: THREE.BufferGeometry;
  readonly transform: THREE.Matrix4;
  readonly material: THREE.MeshStandardMaterial;
}

/** Keep the authored atlases and flatten the two primary GLB primitives into one draw. */
function vehicleSurfaces(template: AshfoxTemplate) {
  const surfaces: VehicleSurface[] = [];
  template.scene.updateWorldMatrix(true, true);
  const inverse = template.scene.matrixWorld.clone().invert();
  template.scene.traverseVisible((obj) => {
    const mesh = obj as THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
    if (!mesh.isMesh || isSecondaryLod(obj, template.scene)) return;
    if (!mesh.material.isMeshStandardMaterial) throw new Error('Invalid vehicle surface');
    surfaces.push({
      geometry: mesh.geometry,
      transform: inverse.clone().multiply(obj.matrixWorld),
      material: mesh.material,
    });
  });
  const frame = surfaces.find((s) => !s.material.emissiveMap);
  const lamps = surfaces.find((s) => s.material.emissiveMap);
  if (surfaces.length !== 2 || !frame?.material.map || !lamps?.material.emissiveMap)
    throw new Error('Vehicle needs a painted frame and emissive lamps');
  return { frame, lamps };
}

function vehicleGeometry(frame: VehicleSurface, lamps: VehicleSurface) {
  const positions: number[] = [],
    normals: number[] = [],
    uvs: number[] = [],
    modes: number[] = [],
    indices: number[] = [];
  const v = new THREE.Vector3();
  for (const { geometry, transform, material } of [frame, lamps]) {
    const normalMatrix = new THREE.Matrix3().getNormalMatrix(transform);
    const position = geometry.getAttribute('position'),
      normal = geometry.getAttribute('normal'),
      uv = geometry.getAttribute('uv');
    const offset = modes.length;
    for (let i = 0; i < position.count; i++) {
      v.fromBufferAttribute(position, i).applyMatrix4(transform);
      positions.push(v.x, v.y, v.z);
      v.fromBufferAttribute(normal, i).applyNormalMatrix(normalMatrix);
      normals.push(v.x, v.y, v.z);
      uvs.push(uv.getX(i), uv.getY(i));
      modes.push(material.emissiveMap ? 1 : 0);
    }
    for (let i = 0; i < (geometry.index?.count ?? position.count); i++)
      indices.push(offset + (geometry.index?.getX(i) ?? i));
  }
  const result = new THREE.BufferGeometry();
  result.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  result.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  result.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  result.setAttribute('aVehLamp', new THREE.Float32BufferAttribute(modes, 1));
  result.setIndex(indices);
  return result;
}

function createVehicleMaterial(
  frame: VehicleSurface,
  lamps: VehicleSurface,
  lights: { value: number },
) {
  const material = new THREE.MeshStandardMaterial({
    map: frame.material.map,
    roughness: 0.42,
    metalness: 0.25,
  });
  material.name = 'ashfox_life_vehicle';
  threeAdapter().materialHooks.install(material, {
    cacheKey: () => 'ashfox-life-traffic',
    compile(shader) {
      shader.uniforms.uVehLights = lights;
      shader.uniforms.uVehLamps = { value: lamps.material.emissiveMap };
      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
 attribute float aVehLamp;
 varying float vVehLamp;`,
        )
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
 vVehLamp=aVehLamp;`,
        );
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
 varying float vVehLamp;
 uniform float uVehLights;
 uniform sampler2D uVehLamps;`,
        )
        .replace(
          '#include <map_fragment>',
          `#include <map_fragment>
 vec3 lampColor=texture2D(uVehLamps,vMapUv).rgb;
 float paint=max(diffuseColor.r,max(diffuseColor.g,diffuseColor.b));
 diffuseColor.rgb=mix(diffuseColor.rgb,vec3(paint),0.82);`,
        )
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
 diffuseColor.rgb=mix(diffuseColor.rgb,lampColor,vVehLamp);`,
        )
        .replace(
          '#include <emissivemap_fragment>',
          `#include <emissivemap_fragment>
 totalEmissiveRadiance+=lampColor*vVehLamp*uVehLights*3.0;`,
        );
    },
  });
  return material;
}

interface VehicleTrack {
  readonly loop: AshfoxWorldVehicleLoop;
  readonly points: readonly LifeVector[];
  readonly cumLen: readonly number[];
  readonly depart: readonly number[];
  readonly totalLen: number;
  readonly cycleLen: number;
  readonly fadeLen: number;
  readonly closed: boolean;
  readonly initDist: number;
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
  const depart: number[] = [];
  const delays = new Map(loop.holds?.map((h) => [h.at, h.dwellS * loop.speedMps]));
  let totalLen = 0;
  for (let i = 1; i < points.length; i += 1) {
    const [a, b] = [points[i - 1]!, points[i]!];
    totalLen += delays.get(i - 1) ?? 0;
    depart.push(totalLen);
    totalLen += Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    cumLen.push(totalLen);
  }
  const safeTotal = Math.max(0.01, totalLen);
  const resetPad = closed ? 0 : Math.max(OPEN_RESET_PAD_MIN_M, loop.speedMps * 1.0);
  const cycleLen = safeTotal + (delays.get(points.length - 1) ?? 0) + resetPad;
  const initDist =
    loop.phase === undefined ? lifeHash(loop.id, 2) * safeTotal : loop.phase * cycleLen;
  return {
    loop,
    points,
    cumLen,
    depart,
    totalLen: safeTotal,
    cycleLen,
    fadeLen: closed ? 0 : Math.min(OPEN_FADE_MAX_M, safeTotal * 0.15),
    closed,
    initDist,
    dist: initDist,
  };
}

function openTrackScale(tr: VehicleTrack): number {
  if (tr.closed) return 1;
  if (tr.dist >= tr.totalLen) return 0;
  if (tr.fadeLen <= 1e-5) return 1;
  const edge = Math.min(tr.dist, tr.totalLen - tr.dist);
  return Math.min(1, Math.max(0, edge / tr.fadeLen));
}

// At a shared endpoint, keep the incoming heading even across repeated points.
function vehicleSegment(cumLen: readonly number[], distance: number): number {
  let low = 0;
  let high = cumLen.length - 2;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (cumLen[mid + 1]! < distance) low = mid + 1;
    else high = mid;
  }
  return low;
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
    kit: AshfoxWorldNpcKit | undefined,
    lights: { value: number },
    loops: readonly AshfoxWorldVehicleLoop[],
  ) {
    const { kind, model } = loops[0]!;
    const template = kit?.vehicles.get(model);
    if (!template) throw new Error('Missing compiled vehicle ' + kind);
    const { frame, lamps } = vehicleSurfaces(template);
    const geom = vehicleGeometry(frame, lamps);
    const material = createVehicleMaterial(frame, lamps, lights);
    this.tracks = loops.map(createVehicleTrack);
    this.mesh = new THREE.InstancedMesh(geom, material, loops.length);
    loops.forEach((v, i) => this.mesh.setColorAt(i, new THREE.Color(v.color)));
    ensureInstancedWetExposureAttr(this.mesh);
    this.mesh.name = `ashfoxWorldVehicles_${kind}`;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = true;
    this.mesh.userData.ashfoxCastShadow = true;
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
      const seg = vehicleSegment(tr.cumLen, sampleDist);
      const a = tr.points[seg]!;
      const b = tr.points[seg + 1]!;
      const segSpan = Math.max(1e-5, tr.cumLen[seg + 1]! - tr.depart[seg]!);
      const t = Math.max(0, sampleDist - tr.depart[seg]!) / segSpan;
      this.pos.set(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t);
      const isNear =
        !viewer || (this.pos.x - viewer.x) ** 2 + (this.pos.z - viewer.z) ** 2 <= reach2;
      const s = active && isNear ? openTrackScale(tr) : 0;
      if (s > 0) anyVisible = true;
      this.euler.set(0, Math.atan2(a[0] - b[0], a[2] - b[2]), 0);
      this.turn.setFromEuler(this.euler);
      this.scale.setScalar(s);
      this.matrix.compose(this.pos, this.turn, this.scale);
      this.mesh.setMatrixAt(i, this.matrix);
    }
    this.mesh.visible = anyVisible;
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  reset(): void {
    for (let i = 0; i < this.tracks.length; i += 1) this.tracks[i]!.dist = this.tracks[i]!.initDist;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    (this.mesh.material as THREE.Material).dispose();
    this.mesh.dispose();
  }
}

/** Instanced GLB traffic controller with automatic night/dusk headlights and taillights. */
export class LifeVehicles {
  readonly meshes: readonly THREE.InstancedMesh[];
  private readonly fleets: readonly VehicleFleet[];
  private readonly lights = { value: 0 };

  constructor(loops: readonly AshfoxWorldVehicleLoop[], kit: AshfoxWorldNpcKit | undefined) {
    const valid = loops.filter((v) => v.points.length >= 2);
    const groups = new Map<string, AshfoxWorldVehicleLoop[]>();
    for (const loop of valid) {
      const group = groups.get(loop.model);
      if (group) group.push(loop);
      else groups.set(loop.model, [loop]);
    }
    const fleets: VehicleFleet[] = [];
    try {
      for (const members of groups.values())
        fleets.push(new VehicleFleet(kit, this.lights, members));
    } catch (error) {
      for (const fleet of fleets) fleet.dispose();
      throw error;
    }
    this.fleets = fleets;
    this.meshes = this.fleets.map((f) => f.mesh);
  }

  draw(
    dt: number,
    timeStage: string,
    viewer: LifeGroundPoint | undefined,
    reach: number,
    headlightLevel: number,
  ): void {
    this.lights.value = headlightLevel;
    for (let i = 0; i < this.fleets.length; i += 1) {
      this.fleets[i]!.draw(dt, timeStage, viewer, reach);
    }
  }

  reset(): void {
    for (let i = 0; i < this.fleets.length; i += 1) this.fleets[i]!.reset();
  }

  dispose(): void {
    for (const fleet of this.fleets) fleet.dispose();
  }
}
