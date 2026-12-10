import * as THREE from 'three';
import { WORLD_ATMO_TUNING } from '../../spec/atmo';
import { threeAdapter } from './adapter';
import type {
  AshfoxWorldLightFixture,
  AshfoxWorldLoadOptions,
  AshfoxWorldNightLight,
  AshfoxWorldStateMeta,
} from './worldTypes';

interface ScheduledLight {
  readonly data: AshfoxWorldNightLight;
  readonly outdoor: boolean;
  readonly phase: number;
}

interface PointSlot {
  readonly light: THREE.PointLight;
  source?: ScheduledLight;
  power: number;
}

/** A chunk material cloned so its emissive can follow the time stage. */
interface StagedMaterial {
  readonly material: THREE.MeshStandardMaterial;
  readonly apply: (stage: string) => void;
  refs: number;
}

/** Stage gains of `world_scatter_emissive` (`extras.ashfoxLampGlow`). */
interface LampGlow {
  readonly night: number;
  readonly golden_hour: number;
  readonly dawn: number;
  readonly noon: number;
}

const LIGHT_BIN_METRES = 24;
/** Lights within this camera distance hold a slot; they fade out over the last stretch. */
export const LIGHT_ACTIVE_RANGE_M = 84;
const LIGHT_FADE_START_M = 62;
const POINT_LIGHT_DECAY = 1.25;
const OUTDOOR_RADIUS_SCALE = 1.65;
const INTERIOR_RADIUS_SCALE = 1.25;
const INTERIOR_INTENSITY_SCALE = 0.85;
/** Ranking weight per fixture: lamps that light streets win slots over colour and interiors. */
const FIXTURE_PRIORITY: Readonly<Record<AshfoxWorldLightFixture, number>> = {
  street_lamp: 4,
  hearth: 4,
  beacon: 4,
  neon: 2.5,
  door_lantern: 1,
  accent: 1.5,
  interior: 1,
  cave: 1,
};
/**
 * Pool share held for indoor and cave fixtures whose enclosure holds the camera and whose reach
 * covers it, so a viewer inside keeps the room's own light even when a lamp outside ranks higher
 * (one slot at `maxLights: 1`). A viewer outside, however near the wall, keeps the plain ranking.
 */
const LOCAL_RESERVE_SHARE = 8;
/** Weight of a light out of view and beyond its own reach, relative to one dead ahead. */
const OFF_VIEW_WEIGHT = 0.3;
const worldLights = new WeakMap<THREE.Object3D, ReturnType<typeof createWorldLighting>>();

function effectiveLightRadius(source: ScheduledLight): number {
  return source.data.radius * (source.outdoor ? OUTDOOR_RADIUS_SCALE : INTERIOR_RADIUS_SCALE);
}

function windowNightLevel(stage: string): number {
  return stage === 'night' ? 1 : stage === 'golden_hour' ? 0.45 : 0;
}

function outdoorLightLevel(
  stage: string,
  profile: AshfoxWorldStateMeta['atmosphereProfile'],
): number {
  const tuning = WORLD_ATMO_TUNING;
  if (stage === 'night')
    return profile === 'modern_urban' ? tuning.outdoorUrbanNightLevel : tuning.outdoorNightLevel;
  if (stage === 'golden_hour') return tuning.outdoorGoldenHourLevel;
  if (stage === 'dawn') return tuning.outdoorDawnLevel;
  return 0;
}

function isVec3(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    value.every((n) => typeof n === 'number' && Number.isFinite(n))
  );
}

/**
 * Rejects a manifest light the pool cannot rank: JSON is not type-checked, so a manifest from an
 * older compiler can lack `fixture` (or name one this runtime does not know) and would otherwise
 * rank on a NaN score. Recompile the world to regenerate its lights.
 */
function assertWorldLight(light: AshfoxWorldNightLight, field: string): void {
  const raw = light as unknown as Record<string, unknown>;
  const name = `World light "${String(raw.id)}" in worldState.${field}`;
  const fixture = raw.fixture;
  if (fixture === undefined) {
    throw new Error(`${name} is missing "fixture"; recompile the world manifest`);
  }
  if (
    typeof fixture !== 'string' ||
    !Object.prototype.hasOwnProperty.call(FIXTURE_PRIORITY, fixture)
  ) {
    throw new Error(
      `${name} has unknown "fixture" ${JSON.stringify(fixture)}; expected one of ${Object.keys(FIXTURE_PRIORITY).join(', ')}`,
    );
  }
  const enclosure = raw.enclosure as Record<string, unknown> | undefined;
  if (enclosure !== undefined && !(isVec3(enclosure?.min) && isVec3(enclosure?.max))) {
    throw new Error(`${name} has an invalid "enclosure"; expected { min, max } of three numbers`);
  }
}

function encloses(source: ScheduledLight, { x, y, z }: THREE.Vector3): boolean {
  const box = source.data.enclosure;
  if (!box) return false;
  const [x0, y0, z0] = box.min;
  const [x1, y1, z1] = box.max;
  return x >= x0 && x <= x1 && y >= y0 && y <= y1 && z >= z0 && z <= z1;
}

export function binWorldLights(state: AshfoxWorldStateMeta | undefined) {
  const bins = new Map<string, ScheduledLight[]>();
  const buildingFixtures = new Set<string>();
  const insert = (data: AshfoxWorldNightLight, outdoor: boolean, field: string) => {
    assertWorldLight(data, field);
    if (!(data.radius > 0 && data.intensity > 0)) return;
    if (data.sourceKind === 'building') {
      const key = mountedFixtureKey(data);
      if (buildingFixtures.has(key)) return;
      buildingFixtures.add(key);
    }
    const [x, , z] = data.position;
    const key = lightBinKey(Math.floor(x / LIGHT_BIN_METRES), Math.floor(z / LIGHT_BIN_METRES));
    const source = {
      data,
      outdoor,
      phase: bins.size * 1.61 + data.position[1],
    };
    const bin = bins.get(key);
    if (bin) bin.push(source);
    else bins.set(key, [source]);
  };
  for (const light of state?.nightLights ?? []) insert(light, true, 'nightLights');
  for (const light of state?.interiorLights ?? []) insert(light, false, 'interiorLights');
  for (const light of state?.subterraneanLights ?? []) insert(light, false, 'subterraneanLights');
  return {
    bins,
    addInteriorLights(lights: readonly AshfoxWorldNightLight[]) {
      for (const light of lights) insert(light, false, 'interiorLights');
    },
  };
}

function mountedFixtureKey(light: AshfoxWorldNightLight): string {
  const placement = light.id.slice(0, light.id.lastIndexOf('/'));
  return `${placement}:${light.position.map((value) => Math.round(value * 1024)).join(',')}`;
}

function lightBinKey(x: number, z: number): string {
  return `${x},${z}`;
}

/** 1 for a light the camera looks at or stands within the reach of, down to `OFF_VIEW_WEIGHT`. */
function viewWeight(
  source: ScheduledLight,
  position: THREE.Vector3,
  forward: THREE.Vector3,
  distance: number,
): number {
  if (distance <= effectiveLightRadius(source)) return 1;
  const [x, , z] = source.data.position;
  const fl = Math.hypot(forward.x, forward.z);
  if (fl < 1e-4) return 1;
  const dot = ((x - position.x) * forward.x + (z - position.z) * forward.z) / (fl * distance || 1);
  return OFF_VIEW_WEIGHT + (1 - OFF_VIEW_WEIGHT) * THREE.MathUtils.smoothstep(dot, -0.25, 0.5);
}

/**
 * The lights worth a point-light slot: every light within `LIGHT_ACTIVE_RANGE_M` of the camera,
 * ranked by distance discounted for fixture priority and for being in view, so street lamps
 * down the avenue ahead keep their slots over lights behind the camera or inside buildings. The
 * nearest indoor or cave fixtures that reach the camera from the room or cave stretch it stands
 * in keep a reserved share of the pool.
 */
export function selectNearbyLights(
  lightIndex: ReturnType<typeof binWorldLights>,
  position: THREE.Vector3,
  forward: THREE.Vector3,
  count: number,
  outdoorLevel: number,
) {
  const { bins } = lightIndex;
  const reach = LIGHT_ACTIVE_RANGE_M;
  const [minX, maxX] = [position.x - reach, position.x + reach].map((v) =>
    Math.floor(v / LIGHT_BIN_METRES),
  );
  const [minZ, maxZ] = [position.z - reach, position.z + reach].map((v) =>
    Math.floor(v / LIGHT_BIN_METRES),
  );
  const candidates: { source: ScheduledLight; distance: number; score: number }[] = [];
  for (let bx = minX!; bx <= maxX!; bx += 1) {
    for (let bz = minZ!; bz <= maxZ!; bz += 1) {
      for (const source of bins.get(lightBinKey(bx, bz)) ?? []) {
        if (source.outdoor && outdoorLevel <= 0) continue;
        const [x, y, z] = source.data.position;
        const distance = Math.hypot(position.x - x, position.y - y, position.z - z);
        if (distance >= reach) continue;
        const weight =
          FIXTURE_PRIORITY[source.data.fixture] * viewWeight(source, position, forward, distance);
        candidates.push({ source, distance, score: distance / weight });
      }
    }
  }
  candidates.sort((a, b) => a.score - b.score || a.distance - b.distance);
  const reserve = Math.min(count, Math.max(1, Math.floor(count / LOCAL_RESERVE_SHARE)));
  const picked = new Set(
    candidates
      .filter(
        ({ source, distance }) =>
          !source.outdoor && distance <= effectiveLightRadius(source) && encloses(source, position),
      )
      .sort((a, b) => a.distance - b.distance)
      .slice(0, reserve),
  );
  for (const candidate of candidates) {
    if (picked.size >= count) break;
    picked.add(candidate);
  }
  return candidates.filter((candidate) => picked.has(candidate));
}

function createPointSlot(root: THREE.Group): PointSlot {
  const light = new THREE.PointLight(0xffffff, 0, 0, POINT_LIGHT_DECAY);
  light.visible = false;
  light.shadow.mapSize.set(256, 256);
  light.shadow.camera.near = 0.1;
  light.shadow.normalBias = 0.025;
  light.shadow.bias = -0.0003;
  root.add(light);
  return { light, power: 0 };
}

/** The dimmest slot still holding a light the ranking no longer wants, for a better light. */
function reclaimSlot(
  slots: readonly PointSlot[],
  desired: ReadonlyMap<ScheduledLight, number>,
): PointSlot | undefined {
  let best: PointSlot | undefined;
  for (const slot of slots) {
    if (!slot.source || desired.has(slot.source)) continue;
    if (!best || slot.power < best.power) best = slot;
  }
  return best;
}

function setPointSource(slot: PointSlot, source: ScheduledLight) {
  const { light } = slot;
  const { data } = source;
  const radius = effectiveLightRadius(source);
  slot.source = source;
  light.position.set(...data.position);
  light.color.set(data.color);
  light.distance = radius;
  light.shadow.camera.far = Math.max(0.2, radius);
  light.shadow.camera.updateProjectionMatrix();
}

function updatePointSlot(
  slot: PointSlot,
  distance: number | undefined,
  outdoorLevel: number,
  elapsed: number,
  blend: number,
) {
  const source = slot.source;
  if (!source) return;
  const { data } = source;
  const fade =
    distance === undefined
      ? 0
      : 1 - THREE.MathUtils.smoothstep(distance, LIGHT_FADE_START_M, LIGHT_ACTIVE_RANGE_M);
  const target = fade * (source.outdoor ? outdoorLevel : 1);
  slot.power += (target - slot.power) * blend;
  if (slot.power < 0.002 && target === 0) {
    slot.source = undefined;
    slot.power = 0;
  }
  const phase = elapsed * 3.3 + source.phase;
  const flicker = 1 + (data.flicker ?? 0) * (Math.sin(phase) * 0.7 + Math.sin(phase * 2.63) * 0.3);
  const gain = source.outdoor ? WORLD_ATMO_TUNING.outdoorLightGain : INTERIOR_INTENSITY_SCALE;
  slot.light.intensity = data.intensity * gain * slot.power * flicker;
  slot.light.visible = Boolean(slot.source);
}

function readWindowGlow(material: THREE.Material): readonly [number, number, number] | undefined {
  const glow: unknown = material.userData.ashfoxWindowGlow;
  if (Array.isArray(glow) && glow.length === 3 && glow.every((n) => typeof n === 'number')) {
    return [Number(glow[0]), Number(glow[1]), Number(glow[2])];
  }
  return undefined;
}

function readLampGlow(material: THREE.Material): LampGlow | undefined {
  const glow: unknown = material.userData.ashfoxLampGlow;
  if (!glow || typeof glow !== 'object') return undefined;
  const g = glow as Record<string, unknown>;
  const keys = ['night', 'golden_hour', 'dawn', 'noon'] as const;
  if (!keys.every((k) => typeof g[k] === 'number')) return undefined;
  return {
    night: Number(g.night),
    golden_hour: Number(g.golden_hour),
    dawn: Number(g.dawn),
    noon: Number(g.noon),
  };
}

/** The lamp gain of a stage; stages without their own (overcast, storm) read as noon. */
export function lampGlowLevel(glow: LampGlow, stage: string): number {
  return stage === 'night' || stage === 'golden_hour' || stage === 'dawn' ? glow[stage] : glow.noon;
}

/** Tints the emissive map by the vertex colour, so one atlas tile glows amber, white or neon. */
function tintEmissiveByVertexColor(material: THREE.MeshStandardMaterial) {
  threeAdapter().materialHooks.install(material, {
    compile: (shader) => {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <emissivemap_fragment>',
        '#include <emissivemap_fragment>\n#ifdef USE_COLOR\n\ttotalEmissiveRadiance *= vColor.rgb;\n#endif',
      );
    },
  });
  threeAdapter().materialHooks.install(material, { cacheKey: () => 'ashfoxLampGlow' });
}

function stageMaterial(material: THREE.MeshStandardMaterial): StagedMaterial | undefined {
  const window = readWindowGlow(material);
  if (window) {
    const clone = material.clone();
    const [r, g, b] = window;
    return {
      material: clone,
      apply: (stage) => {
        const level = windowNightLevel(stage);
        clone.emissive.setRGB(r * level, g * level, b * level);
      },
      refs: 0,
    };
  }
  const lamp = readLampGlow(material);
  if (!lamp) return undefined;
  const clone = material.clone();
  tintEmissiveByVertexColor(clone);
  return {
    material: clone,
    apply: (stage) => {
      clone.emissiveIntensity = lampGlowLevel(lamp, stage);
    },
    refs: 0,
  };
}

export function createWorldLighting(
  root: THREE.Object3D,
  state?: AshfoxWorldStateMeta,
  options?: AshfoxWorldLoadOptions['lighting'],
) {
  const group = new THREE.Group();
  group.name = 'ashfoxWorldLights';
  root.add(group);
  const defaultMax =
    state?.maxPointLights ?? (state?.atmosphereProfile === 'modern_urban' ? 24 : 16);
  const requested = options?.maxLights ?? defaultMax;
  const count = Number.isFinite(requested) ? Math.max(0, Math.min(32, Math.floor(requested))) : 16;
  const shadows = Math.min(
    count,
    options?.shadowLights === 0 ? 0 : options?.shadowLights === 1 ? 1 : 2,
  );
  const slots = Array.from({ length: count }, () => createPointSlot(group));
  const index = binWorldLights(state);
  const location = new THREE.Vector3();
  const ahead = new THREE.Vector3();
  const windows = new Map<THREE.Material, StagedMaterial>();
  const chunks = new Map<THREE.Object3D, Set<THREE.Material>>();
  let stage = state?.defaultStage ?? 'noon';
  let elapsed = 0;
  let initial = true;
  const controller = {
    addInteriorLights: index.addInteriorLights,
    setStage(next: string) {
      stage = next;
      for (const window of windows.values()) window.apply(stage);
    },
    update(camera: THREE.Camera | undefined, dt: number) {
      if (!camera) return;
      camera.getWorldPosition(location);
      camera.getWorldDirection(ahead).add(location);
      root.worldToLocal(location);
      root.worldToLocal(ahead).sub(location);
      elapsed += Math.max(0, dt);
      const outdoor = outdoorLightLevel(stage, state?.atmosphereProfile);
      const nearby = selectNearbyLights(index, location, ahead, count, outdoor);
      const desired = new Map(nearby.map(({ source, distance }) => [source, distance]));
      const assigned = new Set(slots.map((slot) => slot.source));
      for (const { source } of nearby) {
        if (assigned.has(source)) continue;
        const free = slots.find((slot) => !slot.source) ?? reclaimSlot(slots, desired);
        if (!free) break;
        setPointSource(free, source);
        free.power = 0;
      }
      const blend = initial ? 1 : 1 - Math.exp(-Math.max(0, dt) * 8);
      initial = false;
      const shadowed = new Set(
        nearby
          .filter(({ source }) => source.data.shadow)
          .slice(0, shadows)
          .map(({ source }) => source),
      );
      for (const slot of slots) {
        updatePointSlot(slot, slot.source && desired.get(slot.source), outdoor, elapsed, blend);
        slot.light.castShadow = Boolean(slot.source && shadowed.has(slot.source));
      }
    },
    bindWindows(part: THREE.Object3D) {
      if (chunks.has(part)) return;
      const originals = new Set<THREE.Material>();
      const bind = (material: THREE.Material): THREE.Material => {
        if (!(material instanceof THREE.MeshStandardMaterial)) return material;
        let window = windows.get(material);
        if (!window) {
          window = stageMaterial(material);
          if (!window) return material;
          window.apply(stage);
          windows.set(material, window);
        }
        if (!originals.has(material)) window.refs += 1;
        originals.add(material);
        return window.material;
      };
      part.traverse((obj) => {
        if (!(obj instanceof THREE.Mesh)) return;
        obj.material = Array.isArray(obj.material) ? obj.material.map(bind) : bind(obj.material);
      });
      chunks.set(part, originals);
    },
    unbindWindows(part: THREE.Object3D) {
      for (const material of chunks.get(part) ?? []) {
        const window = windows.get(material)!;
        window.refs -= 1;
        if (window.refs > 0) continue;
        window.material.dispose();
        windows.delete(material);
      }
      chunks.delete(part);
    },
    dispose() {
      for (const part of chunks.keys()) controller.unbindWindows(part);
      for (const slot of slots) slot.light.dispose();
      group.removeFromParent();
      worldLights.delete(root);
    },
  };
  worldLights.set(root, controller);
  return controller;
}

export function getWorldLighting(root: THREE.Object3D) {
  return worldLights.get(root);
}
