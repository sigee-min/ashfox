import * as THREE from 'three';
import type {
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

interface WindowMaterial {
  readonly material: THREE.MeshStandardMaterial;
  readonly glow: readonly [number, number, number];
  refs: number;
}

const LIGHT_BIN_METRES = 24;
const POINT_LIGHT_DECAY = 1.35;
const OUTDOOR_RADIUS_SCALE = 1.65;
const INTERIOR_RADIUS_SCALE = 1.25;
const OUTDOOR_INTENSITY_SCALE = 0.84;
const INTERIOR_INTENSITY_SCALE = 0.85;
const worldLights = new WeakMap<THREE.Object3D, ReturnType<typeof createWorldLighting>>();

function effectiveLightRadius(source: ScheduledLight): number {
  return source.data.radius * (source.outdoor ? OUTDOOR_RADIUS_SCALE : INTERIOR_RADIUS_SCALE);
}

function windowNightLevel(stage: string): number {
  return stage === 'night' ? 1 : stage === 'golden_hour' ? 0.45 : 0;
}

function outdoorLightLevel(stage: string): number {
  return stage === 'dawn' ? 0.18 : windowNightLevel(stage);
}

function binWorldLights(state: AshfoxWorldStateMeta | undefined) {
  const bins = new Map<string, ScheduledLight[]>();
  let maxRadius = 0;
  const buildingFixtures = new Set<string>();
  const insert = (data: AshfoxWorldNightLight, outdoor: boolean) => {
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
    maxRadius = Math.max(maxRadius, effectiveLightRadius(source));
  };
  for (const light of state?.nightLights ?? []) insert(light, true);
  for (const light of state?.interiorLights ?? []) insert(light, false);
  for (const light of state?.subterraneanLights ?? []) insert(light, false);
  return {
    bins,
    get maxRadius() {
      return maxRadius;
    },
    addInteriorLights(lights: readonly AshfoxWorldNightLight[]) {
      for (const light of lights) insert(light, false);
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

function selectNearbyLights(
  lightIndex: ReturnType<typeof binWorldLights>,
  position: THREE.Vector3,
  count: number,
  outdoorLevel: number,
) {
  const { bins, maxRadius } = lightIndex;
  const minX = Math.floor((position.x - maxRadius) / LIGHT_BIN_METRES);
  const maxX = Math.floor((position.x + maxRadius) / LIGHT_BIN_METRES);
  const minZ = Math.floor((position.z - maxRadius) / LIGHT_BIN_METRES);
  const maxZ = Math.floor((position.z + maxRadius) / LIGHT_BIN_METRES);
  const candidates: { source: ScheduledLight; distance: number }[] = [];
  for (let x = minX; x <= maxX; x += 1) {
    for (let z = minZ; z <= maxZ; z += 1) {
      for (const source of bins.get(lightBinKey(x, z)) ?? []) {
        if (source.outdoor && outdoorLevel <= 0) continue;
        const [x, y, z] = source.data.position;
        const distance = Math.hypot(position.x - x, position.y - y, position.z - z);
        if (distance < effectiveLightRadius(source)) candidates.push({ source, distance });
      }
    }
  }
  candidates.sort((a, b) => a.distance - b.distance);
  return candidates.slice(0, count);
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
  const radius = effectiveLightRadius(source);
  const fade =
    distance === undefined ? 0 : 1 - THREE.MathUtils.smoothstep(distance, radius * 0.62, radius);
  const target = fade * (source.outdoor ? outdoorLevel : 1);
  slot.power += (target - slot.power) * blend;
  if (slot.power < 0.002 && target === 0) {
    slot.source = undefined;
    slot.power = 0;
  }
  const phase = elapsed * 3.3 + source.phase;
  const flicker = 1 + (data.flicker ?? 0) * (Math.sin(phase) * 0.7 + Math.sin(phase * 2.63) * 0.3);
  const gain = source.outdoor ? OUTDOOR_INTENSITY_SCALE : INTERIOR_INTENSITY_SCALE;
  slot.light.intensity = data.intensity * gain * slot.power * flicker;
  slot.light.visible = Boolean(slot.source);
}

function readWindowGlow(material: THREE.Material): WindowMaterial['glow'] | undefined {
  const glow: unknown = material.userData.ashfoxWindowGlow;
  if (Array.isArray(glow) && glow.length === 3 && glow.every((n) => typeof n === 'number')) {
    return [Number(glow[0]), Number(glow[1]), Number(glow[2])];
  }
  return undefined;
}

function applyWindowGlow(window: WindowMaterial, level: number) {
  const [r, g, b] = window.glow;
  window.material.emissive.setRGB(r * level, g * level, b * level);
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
    state?.maxPointLights ?? (state?.atmosphereProfile === 'modern_urban' ? 16 : 8);
  const requested = options?.maxLights ?? defaultMax;
  const count = Number.isFinite(requested) ? Math.max(0, Math.min(32, Math.floor(requested))) : 8;
  const shadows = Math.min(
    count,
    options?.shadowLights === 0 ? 0 : options?.shadowLights === 1 ? 1 : 2,
  );
  const slots = Array.from({ length: count }, () => createPointSlot(group));
  const index = binWorldLights(state);
  const location = new THREE.Vector3();
  const windows = new Map<THREE.Material, WindowMaterial>();
  const chunks = new Map<THREE.Object3D, Set<THREE.Material>>();
  let stage = state?.defaultStage ?? 'noon';
  let elapsed = 0;
  let initial = true;
  const controller = {
    addInteriorLights: index.addInteriorLights,
    setStage(next: string) {
      stage = next;
      for (const window of windows.values()) applyWindowGlow(window, windowNightLevel(stage));
    },
    update(camera: THREE.Camera | undefined, dt: number) {
      if (!camera) return;
      camera.getWorldPosition(location);
      root.worldToLocal(location);
      elapsed += Math.max(0, dt);
      const outdoor = outdoorLightLevel(stage);
      const nearby = selectNearbyLights(index, location, count, outdoor);
      const desired = new Map(nearby.map(({ source, distance }) => [source, distance]));
      const assigned = new Set(slots.map((slot) => slot.source));
      for (const { source } of nearby) {
        if (assigned.has(source)) continue;
        const free = slots.find((slot) => !slot.source);
        if (!free) break;
        setPointSource(free, source);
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
        const glow = readWindowGlow(material);
        if (!glow) return material;
        let window = windows.get(material);
        if (!window) {
          window = { material: material.clone(), glow, refs: 0 };
          applyWindowGlow(window, windowNightLevel(stage));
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
