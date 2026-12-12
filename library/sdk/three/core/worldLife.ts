import * as THREE from 'three';
import { LifeCast } from './worldLifeCast';
import { WorldFrameClock } from './worldFrame';
import { LifeNpcs, type AshfoxWorldNpcKit } from './worldLifeNpcs';
import {
  LifeWalker,
  lifeHash,
  type AshfoxWorldLifeAgent,
  type AshfoxWorldLifeLoop,
  type LifeFrame,
  type LifeGroundPoint,
  type LifeVector,
} from './worldLifeWalk';
import { LifeVehicles, type AshfoxWorldVehicleLoop } from './worldVehicles';
import {
  createWorldParticlesController,
  isRetiredWeatherEmitter,
  type AshfoxWorldParticlesController,
  type WorldParticleBudget,
} from './worldParticles';
import type { WorldAmbientPresetMap } from '../../spec/ambient';
import type { LookQualityTier } from '../../spec/look';
import { WORLD_TIME_STAGES, type WorldAmbientEmitter } from '../../spec/worldManifest';

export interface AshfoxWorldBirdFlock {
  readonly id: string;
  readonly center: LifeVector;
  readonly radius: number;
  readonly count: number;
  readonly stages: readonly string[];
}

/** The moving part of `manifest.worldState.life`. */
export interface AshfoxWorldLifeMeta {
  readonly ambientPresets?: WorldAmbientPresetMap;
  readonly ambientEmitters: readonly WorldAmbientEmitter[];
  readonly residents: readonly {
    readonly id: string;
    readonly trade: string;
    /** Showcase humanoid archetype, listed in `archetypes`. */
    readonly archetype: string;
    readonly loops: readonly AshfoxWorldLifeLoop[];
  }[];
  /** Sorted unique archetypes the residents use; each ships `npcs/<archetype>.*` sidecars. */
  readonly archetypes: readonly string[];
  readonly animals: readonly {
    readonly id: string;
    readonly species: string;
    readonly loops: readonly AshfoxWorldLifeLoop[];
  }[];
  readonly flocks: readonly AshfoxWorldBirdFlock[];
  readonly vehicles?: readonly AshfoxWorldVehicleLoop[];
}

export interface AshfoxWorldLifeOptions {
  /** Draws residents and animals; turn off to place your own models on `agents`. */
  readonly proxies?: boolean;
  /**
   * Loaded `npcs/<archetype>.*` sidecars (see `loadWorldNpcKit`). Required whenever `proxies`
   * draws residents; the controller owns it from here and releases it on `dispose()`.
   */
  readonly npcs?: AshfoxWorldNpcKit;
  /** Metres from the viewer beyond which proxies are not drawn. */
  readonly viewRadius?: number;
  /** Quality tier controlling ambient particle count and cull distance. */
  readonly quality?: LookQualityTier;
  /** Shared particle budget coordinating ambient emitters with camera-local weather VFX. */
  readonly particleBudget?: WorldParticleBudget;
}

export interface AshfoxWorldLifeController {
  readonly group: THREE.Group;
  readonly agents: readonly AshfoxWorldLifeAgent[];
  readonly particles?: AshfoxWorldParticlesController;
  /** Advances by `dt` seconds. `wind` is metres per second in world X and Z. */
  update(
    dt: number,
    timeStage: string,
    wind?: LifeGroundPoint,
    viewer?: LifeGroundPoint,
    camera?: THREE.Camera,
    skyColor?: THREE.Color,
    weather?: string,
  ): void;
  /** Reset stateless GPU life clocks and particles for an independent still capture. */
  reset(): void;
  dispose(): void;
}

const LIFE_DAYLIGHT = [
  [0.95, 0.8, 0.72],
  [1, 1, 1],
  [1, 0.78, 0.55],
  [0.13, 0.16, 0.24],
] as const;
/** Every periodic motion repeats within this many seconds, so shader time can wrap unseen. */
const LIFE_PERIOD_S = 6300;
const LIFE_TAU = Math.PI * 2;

const lifeBirdVertex = `
  attribute float aWing;
  attribute vec3 aOrigin;
  attribute vec4 aOrbit;
  attribute vec2 aBeat;
  attribute vec4 aLevels;
  uniform float uTime;
  uniform vec4 uStage;
  #include <fog_pars_vertex>
  void main() {
    float angle = uTime * aOrbit.y + aOrbit.z;
    float sway = sin(uTime * aBeat.y + aOrbit.z * 5.0);
    float glide = smoothstep(-0.2, 0.5, sway);
    vec3 local = position;
    local.y += abs(aWing) * (sin(uTime * aBeat.x + aOrbit.z * 9.0) * 0.28 * glide + 0.06);
    float c = cos(angle);
    float s = sin(angle);
    float heading = sign(aOrbit.y);
    vec3 at = aOrigin + vec3(c * aOrbit.x, aOrbit.w + sway * 1.2, s * aOrbit.x);
    vec3 ahead = vec3(-s, 0.0, c) * heading;
    vec3 side = vec3(ahead.z, 0.0, -ahead.x);
    vec3 world = at + (ahead * local.z + side * local.x + vec3(0.0, local.y, 0.0))
      * smoothstep(0.0, 0.5, dot(aLevels, uStage));
    vec4 mvPosition = modelViewMatrix * vec4(world, 1.0);
    gl_Position = projectionMatrix * mvPosition;
    #include <fog_vertex>
  }
`;
const lifeBirdFragment = `
  uniform vec3 uLight;
  #include <fog_pars_fragment>
  void main() {
    gl_FragColor = vec4(vec3(0.07, 0.07, 0.085) * uLight, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    #include <fog_fragment>
  }
`;

interface LifeUniforms {
  readonly time: WorldFrameClock;
  readonly stage: { readonly value: THREE.Vector4 };
  readonly wind: { readonly value: THREE.Vector2 };
  readonly light: { readonly value: THREE.Vector3 };
}

/** Rounds an angular speed so whole turns fit the wrap period. */
function lifeWholeTurns(radPerS: number): number {
  const turns = Math.max(1, Math.round((Math.abs(radPerS) * LIFE_PERIOD_S) / LIFE_TAU));
  return (Math.sign(radPerS) * turns * LIFE_TAU) / LIFE_PERIOD_S;
}

function lifeInstanced(
  source: THREE.BufferGeometry,
  attributes: Readonly<Record<string, readonly [size: number, values: readonly number[]]>>,
): THREE.InstancedBufferGeometry {
  const geometry = new THREE.InstancedBufferGeometry();
  geometry.setIndex(source.index);
  for (const name of Object.keys(source.attributes)) {
    geometry.setAttribute(name, source.attributes[name]!);
  }
  for (const [name, [size, values]] of Object.entries(attributes)) {
    geometry.setAttribute(name, new THREE.InstancedBufferAttribute(new Float32Array(values), size));
  }
  const origin = attributes.aOrigin![1];
  geometry.instanceCount = origin.length / 3;
  return geometry;
}

function lifeShaderMesh(
  name: string,
  geometry: THREE.BufferGeometry,
  uniforms: LifeUniforms,
  shader: Pick<THREE.ShaderMaterialParameters, 'vertexShader' | 'fragmentShader' | 'side'>,
): THREE.Mesh {
  const material = new THREE.ShaderMaterial({
    ...shader,
    uniforms: THREE.UniformsUtils.clone(THREE.UniformsLib.fog),
    fog: true,
  });
  material.uniforms.uTime = uniforms.time;
  material.uniforms.uStage = uniforms.stage;
  material.uniforms.uWind = uniforms.wind;
  material.uniforms.uLight = uniforms.light;
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = name;
  mesh.frustumCulled = false;
  // The billboard vertices move only in this shader, not in Three's depth program.
  mesh.userData.ashfoxCastShadow = false;
  // Placed in the shader, so the CPU-side quad at the origin must not catch picking rays.
  mesh.raycast = () => {};
  return mesh;
}

function createLifeBirds(
  flocks: readonly AshfoxWorldBirdFlock[],
  uniforms: LifeUniforms,
): THREE.Mesh {
  const origin: number[] = [];
  const orbit: number[] = [];
  const beat: number[] = [];
  const levels: number[] = [];
  for (const f of flocks) {
    const direction = lifeHash(f.id, -1) < 0.5 ? -1 : 1;
    for (let i = 0; i < f.count; i += 1) {
      const [a, b, c] = [
        lifeHash(f.id, i * 3),
        lifeHash(f.id, i * 3 + 1),
        lifeHash(f.id, i * 3 + 2),
      ];
      const reach = f.radius * (0.55 + a * 0.45);
      origin.push(...f.center);
      orbit.push(reach, lifeWholeTurns((direction * (3.2 + b)) / reach), c * LIFE_TAU, b * 5);
      beat.push(lifeWholeTurns(9 + a * 4), lifeWholeTurns(0.35 + c * 0.3));
      for (const stage of WORLD_TIME_STAGES) levels.push(f.stages.includes(stage) ? 1 : 0);
    }
  }
  const bird = new THREE.BufferGeometry();
  // Body kite, then a swept wing either side.
  const corners = [0, 0, 0.26, 0.05, 0, 0, 0, 0, -0.24, -0.05, 0, 0];
  const wings = [0, 0, 0.12, 0.46, 0, -0.1, 0, 0, -0.08, 0, 0, 0.12, 0, 0, -0.08, -0.46, 0, -0.1];
  bird.setAttribute('position', new THREE.Float32BufferAttribute([...corners, ...wings], 3));
  const tips = [0, 0, 0, 0, 0, 1, 0, 0, 0, -1];
  bird.setAttribute('aWing', new THREE.Float32BufferAttribute(tips, 1));
  bird.setIndex([0, 1, 2, 0, 2, 3, 4, 5, 6, 7, 8, 9]);
  const geometry = lifeInstanced(bird, {
    aOrigin: [3, origin],
    aOrbit: [4, orbit],
    aBeat: [2, beat],
    aLevels: [4, levels],
  });
  return lifeShaderMesh('ashfoxWorldBirds', geometry, uniforms, {
    vertexShader: lifeBirdVertex,
    fragmentShader: lifeBirdFragment,
    side: THREE.DoubleSide,
  });
}

const LIFE_CALM: LifeGroundPoint = { x: 0.7, z: 0.3 };
const LIFE_STAGE_BLEND_S = 1.5;
const LIFE_WIND_BLEND_S = 2.5;

/** Eases time of day and wind in the shared uniforms; `blend` values of 1 jump straight there. */
function easeLifeUniforms(
  { stage, wind, light }: LifeUniforms,
  timeStage: string,
  breeze: LifeGroundPoint,
  stageBlend: number,
  windBlend: number,
): void {
  let r = 0;
  let g = 0;
  let b = 0;
  for (let i = 0; i < WORLD_TIME_STAGES.length; i += 1) {
    const target = WORLD_TIME_STAGES[i] === timeStage ? 1 : 0;
    const level = stage.value.getComponent(i);
    const next = level + (target - level) * stageBlend;
    stage.value.setComponent(i, next);
    r += LIFE_DAYLIGHT[i]![0] * next;
    g += LIFE_DAYLIGHT[i]![1] * next;
    b += LIFE_DAYLIGHT[i]![2] * next;
  }
  light.value.set(r, g, b);
  wind.value.x += (breeze.x - wind.value.x) * windBlend;
  wind.value.y += (breeze.z - wind.value.y) * windBlend;
}

/** Residents render only as loaded showcase archetypes; a world with residents and no kit fails. */
function createLifeNpcs(
  residents: readonly {
    readonly walker: LifeWalker;
    readonly archetype: string;
  }[],
  kit: AshfoxWorldNpcKit | undefined,
): LifeNpcs | undefined {
  if (residents.length === 0) return undefined;
  if (!kit) throw new Error('Ashfox world life has residents but no loaded NPC archetypes');
  return new LifeNpcs(residents, kit);
}

/**
 * Brings a world's `worldState.life` to life under `root`: stateless GPU ambient particles,
 * circling birds, and residents and animals walking their compiled routes. Particles and birds
 * move entirely on the GPU and `update` allocates nothing, so it is safe to call every frame.
 */
export function createWorldLifeController(
  root: THREE.Object3D,
  life: AshfoxWorldLifeMeta | undefined,
  options: AshfoxWorldLifeOptions = {},
): AshfoxWorldLifeController {
  const { proxies = true, viewRadius = 140, quality } = options;
  const group = new THREE.Group();
  group.name = 'ashfoxWorldLife';
  const uniforms: LifeUniforms = {
    time: new WorldFrameClock(LIFE_PERIOD_S),
    stage: { value: new THREE.Vector4() },
    wind: { value: new THREE.Vector2() },
    light: { value: new THREE.Vector3(1, 1, 1) },
  };
  const drifting: THREE.Mesh[] = [];
  let agents: LifeWalker[] = [];
  let npcs: LifeNpcs | undefined;
  let unusedKit = options.npcs;
  let cast: LifeCast | undefined;
  let vehicles: LifeVehicles | undefined;
  let particles: AshfoxWorldParticlesController | undefined;
  const dispose = (): void => {
    for (const mesh of drifting) {
      mesh.geometry.dispose();
      (mesh.material as THREE.ShaderMaterial).dispose();
    }
    particles?.dispose();
    cast?.dispose();
    npcs?.dispose();
    unusedKit?.release();
    unusedKit = undefined;
    vehicles?.dispose();
    group.removeFromParent();
    group.clear();
  };
  try {
    const residents = (life?.residents ?? []).map((r) => ({
      walker: new LifeWalker(r.id, r.trade, r.loops),
      archetype: r.archetype,
    }));
    const animals = (life?.animals ?? []).map((a) => new LifeWalker(a.id, a.species, a.loops));
    agents = [...residents.map((r) => r.walker), ...animals];
    npcs = proxies ? createLifeNpcs(residents, unusedKit) : undefined;
    if (!npcs) unusedKit?.release();
    unusedKit = undefined;
    const activeEmitters = (life?.ambientEmitters ?? []).filter((e) => !isRetiredWeatherEmitter(e));
    if (activeEmitters.length) {
      particles = createWorldParticlesController(group, activeEmitters, {
        ...(quality ? { quality } : {}),
        ...(options.particleBudget ? { particleBudget: options.particleBudget } : {}),
        ...(life?.ambientPresets ? { presets: life.ambientPresets } : {}),
      });
    }
    if (life?.flocks.length) drifting.push(createLifeBirds(life.flocks, uniforms));
    cast = proxies && animals.length > 0 ? new LifeCast(animals) : undefined;
    vehicles = proxies && life?.vehicles?.length ? new LifeVehicles(life.vehicles) : undefined;
    for (const mesh of [...drifting, ...(cast?.meshes ?? []), ...(vehicles?.meshes ?? [])]) {
      group.add(mesh);
    }
    if (npcs) group.add(npcs.group);
    root.add(group);
  } catch (err) {
    dispose();
    throw err;
  }
  const frame: LifeFrame = { dt: 0, stage: '', snap: true };
  let isDisposed = false;
  return {
    group,
    agents,
    ...(particles ? { particles } : {}),
    update(dt, timeStage, wind = LIFE_CALM, viewer, camera, skyColor, weather) {
      if (isDisposed) return;
      const step = dt > 0 && Number.isFinite(dt) ? (dt > 1 ? 1 : dt) : 0;
      if (agents.length > 0) {
        frame.dt = step;
        frame.stage = timeStage;
      }
      if (drifting.length > 0 || cast) uniforms.time.advance(step);
      if (drifting.length > 0) {
        const stageBlend = frame.snap ? 1 : 1 - Math.exp(-step / LIFE_STAGE_BLEND_S);
        const windBlend = frame.snap ? 1 : 1 - Math.exp(-step / LIFE_WIND_BLEND_S);
        easeLifeUniforms(uniforms, timeStage, wind, stageBlend, windBlend);
      }
      particles?.update(step, timeStage, wind, viewer, camera, skyColor, weather);
      for (let i = 0; i < agents.length; i += 1) agents[i]!.step(frame);
      const lanternLevel = timeStage === 'night' ? 1 : timeStage === 'golden_hour' ? 0.65 : 0;
      cast?.draw(uniforms.time.value, viewer, viewRadius);
      npcs?.draw(step, viewer, viewRadius, lanternLevel);
      vehicles?.draw(step, timeStage, viewer, viewRadius, lanternLevel);
      frame.snap = false;
    },
    reset() {
      if (isDisposed) return;
      uniforms.time.value = 0;
      uniforms.stage.value.set(0, 0, 0, 0);
      uniforms.wind.value.set(0, 0);
      uniforms.light.value.set(1, 1, 1);
      frame.dt = 0;
      frame.stage = '';
      frame.snap = true;
      particles?.reset();
    },
    dispose() {
      if (isDisposed) return;
      isDisposed = true;
      dispose();
    },
  };
}
