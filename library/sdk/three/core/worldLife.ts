import * as THREE from 'three';
import { LifeCast } from './worldLifeCast';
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
  /** Smoke puffs alive in each plume. */
  readonly puffs?: number;
}

export interface AshfoxWorldLifeController {
  readonly group: THREE.Group;
  readonly agents: readonly AshfoxWorldLifeAgent[];
  /** Advances by `dt` seconds. `wind` is metres per second in world X and Z. */
  update(dt: number, timeStage: string, wind?: LifeGroundPoint, viewer?: LifeGroundPoint): void;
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

const lifeSmokeVertex = `
  attribute vec3 aOrigin;
  attribute vec4 aPuff;
  attribute vec4 aLevels;
  uniform float uTime;
  uniform vec4 uStage;
  uniform vec2 uWind;
  varying vec2 vCorner;
  varying vec3 vPuff;
  varying float vAlpha;
  #include <fog_pars_vertex>
  void main() {
    float forge = aPuff.w;
    float level = dot(aLevels, uStage);
    float lifetime = mix(7.0, 9.0, forge);
    float t = fract(uTime / lifetime + aPuff.x);
    float age = t * lifetime;
    float seed = aPuff.y;
    vec3 center = aOrigin;
    center.y += age * mix(0.9, 1.2, forge) * (1.0 - 0.3 * t);
    center.xz += uWind * age * sqrt(t) * 0.4;
    center.x += sin(seed * 40.0 + t * 6.0) * t * 0.55;
    center.z += cos(seed * 57.0 + t * 5.0) * t * 0.55;
    float size = aPuff.z * (0.9 + 0.5 * level) + t * mix(1.1, 1.9, forge);
    vAlpha = level * smoothstep(0.0, 0.1, t) * pow(1.0 - t, 1.4) * mix(0.36, 0.58, forge);
    // A plume drifting into the lens thins out instead of filling the view.
    vAlpha *= smoothstep(1.5, 9.0, -(modelViewMatrix * vec4(center, 1.0)).z);
    vCorner = position.xy;
    vPuff = vec3(t, seed, forge);
    float turn = seed * 6.2832 + t * (seed - 0.5) * 3.0;
    vec2 corner = mat2(cos(turn), sin(turn), -sin(turn), cos(turn)) * position.xy;
    vec4 mvPosition = modelViewMatrix * vec4(center, 1.0);
    mvPosition.xy += corner * size * step(0.004, vAlpha);
    gl_Position = projectionMatrix * mvPosition;
    #include <fog_vertex>
  }
`;
const lifeSmokeFragment = `
  uniform vec3 uLight;
  varying vec2 vCorner;
  varying vec3 vPuff;
  varying float vAlpha;
  #include <fog_pars_fragment>
  void main() {
    vec2 p = vCorner * 3.0 + vPuff.y * 31.0;
    float lumps = sin(p.x * 1.7 + sin(p.y * 1.3)) * sin(p.y * 1.9 + sin(p.x * 1.1));
    float body = smoothstep(1.0, 0.15, length(vCorner) + lumps * 0.16);
    float alpha = body * vAlpha;
    if (alpha < 0.004) discard;
    vec3 wisp = vec3(0.74, 0.76, 0.8);
    vec3 soot = mix(vec3(0.2, 0.15, 0.11), vec3(0.3, 0.27, 0.25), vPuff.x);
    vec3 color = mix(wisp, soot, vPuff.z) * uLight * (0.88 + 0.12 * vCorner.y);
    color += vec3(1.0, 0.42, 0.1) * vPuff.z * 0.4 * smoothstep(0.18, 0.0, vPuff.x);
    gl_FragColor = vec4(color, alpha);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    #include <fog_fragment>
  }
`;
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
  readonly time: { value: number };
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

const CHIMNEY_HEARTH_LEVELS = [1, 0.4, 0.95, 0.8] as const;
const CHIMNEY_FORGE_LEVELS = [0.9, 0.75, 1, 0.85] as const;

function createLifeSmoke(
  emitters: readonly WorldAmbientEmitter[],
  puffs: number,
  uniforms: LifeUniforms,
): THREE.Mesh {
  const origin: number[] = [];
  const puff: number[] = [];
  const levels: number[] = [];
  for (const e of emitters) {
    if (!e.position) continue;
    const forge = e.rateScale > 1.05 ? 1 : 0;
    const radius = forge ? 0.7 : 0.35;
    const stageLevels = forge ? CHIMNEY_FORGE_LEVELS : CHIMNEY_HEARTH_LEVELS;
    const seedKey = String(e.seed);
    for (let i = 0; i < puffs; i += 1) {
      const seed = lifeHash(seedKey, i);
      origin.push(...e.position);
      puff.push((i + seed * 0.6) / puffs, seed, radius, forge);
      for (let s = 0; s < WORLD_TIME_STAGES.length; s += 1) {
        levels.push((e.stageMask & (1 << s)) !== 0 ? stageLevels[s]! : 0);
      }
    }
  }
  const quad = new THREE.PlaneGeometry(2, 2);
  const geometry = lifeInstanced(quad, {
    aOrigin: [3, origin],
    aPuff: [4, puff],
    aLevels: [4, levels],
  });
  const mesh = lifeShaderMesh('ashfoxWorldSmoke', geometry, uniforms, {
    vertexShader: lifeSmokeVertex,
    fragmentShader: lifeSmokeFragment,
  });
  const material = mesh.material as THREE.ShaderMaterial;
  material.transparent = true;
  material.depthWrite = false;
  mesh.renderOrder = 4;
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
  residents: readonly { readonly walker: LifeWalker; readonly archetype: string }[],
  kit: AshfoxWorldNpcKit | undefined,
): LifeNpcs | undefined {
  if (residents.length === 0) return undefined;
  if (!kit) throw new Error('Ashfox world life has residents but no loaded NPC archetypes');
  return new LifeNpcs(residents, kit);
}

/**
 * Brings a world's `worldState.life` to life under `root`: chimney smoke, circling birds, and
 * residents and animals walking their compiled routes. Smoke and birds move entirely on the GPU and
 * `update` allocates nothing, so it is safe to call every frame.
 */
export function createWorldLifeController(
  root: THREE.Object3D,
  life: AshfoxWorldLifeMeta | undefined,
  options: AshfoxWorldLifeOptions = {},
): AshfoxWorldLifeController {
  const { proxies = true, viewRadius = 140, puffs = 16 } = options;
  const group = new THREE.Group();
  group.name = 'ashfoxWorldLife';
  const uniforms: LifeUniforms = {
    time: { value: 0 },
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
  const dispose = (): void => {
    for (const mesh of drifting) {
      mesh.geometry.dispose();
      (mesh.material as THREE.ShaderMaterial).dispose();
    }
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
    const chimneySmoke = (life?.ambientEmitters ?? []).filter(
      (e) => e.preset === 'chimney_smoke' && e.shape === 'point' && Array.isArray(e.position),
    );
    if (chimneySmoke.length) {
      const count = Math.max(4, Math.min(64, Math.floor(puffs) || 16));
      drifting.push(createLifeSmoke(chimneySmoke, count, uniforms));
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
    update(dt, timeStage, wind = LIFE_CALM, viewer) {
      if (isDisposed) return;
      const step = dt > 0 && Number.isFinite(dt) ? Math.min(dt, 1) : 0;
      frame.dt = step;
      frame.stage = timeStage;
      uniforms.time.value = (uniforms.time.value + step) % LIFE_PERIOD_S;
      const stageBlend = frame.snap ? 1 : 1 - Math.exp(-step / LIFE_STAGE_BLEND_S);
      const windBlend = frame.snap ? 1 : 1 - Math.exp(-step / LIFE_WIND_BLEND_S);
      easeLifeUniforms(uniforms, timeStage, wind, stageBlend, windBlend);
      for (let i = 0; i < agents.length; i += 1) agents[i]!.step(frame);
      const lanternLevel = timeStage === 'night' ? 1 : timeStage === 'golden_hour' ? 0.65 : 0;
      cast?.draw(uniforms.time.value, viewer, viewRadius);
      npcs?.draw(step, viewer, viewRadius, lanternLevel);
      vehicles?.draw(step, timeStage, viewer, viewRadius, lanternLevel);
      frame.snap = false;
    },
    dispose() {
      if (isDisposed) return;
      isDisposed = true;
      dispose();
    },
  };
}
