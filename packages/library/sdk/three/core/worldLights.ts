import * as THREE from 'three';
import { WORLD_ATMO_TUNING } from '../../spec/atmo';
import { POINT_SHADOW_MAP_SIZE } from '../../spec/pointShadows';
import { LOOK_QUALITY_TIERS, type LookQualitySpec, type LookQualityTier } from '../../spec/look';
import { threeAdapter } from './adapter';
import { WorldFrameClock } from './worldFrame';
import { createWorldPointShadows } from './worldPointShadows';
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

interface RankedLight {
  readonly source: ScheduledLight;
  distance: number;
  score: number;
  order: number;
  shadowed: boolean;
}

interface LightRanking {
  readonly values: (RankedLight | undefined)[];
  size: number;
}

interface LightSelectionScratch {
  readonly ranked: LightRanking;
  readonly reserved: LightRanking;
  readonly selected: LightRanking;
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
  const bins = new Map<number, Map<number, RankedLight[]>>();
  let binCount = 0;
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
    const bx = Math.floor(x / LIGHT_BIN_METRES);
    const bz = Math.floor(z / LIGHT_BIN_METRES);
    const candidate: RankedLight = {
      source: { data, outdoor, phase: binCount * 1.61 + data.position[1] },
      distance: 0,
      score: 0,
      order: 0,
      shadowed: false,
    };
    let row = bins.get(bx);
    if (!row) {
      row = new Map();
      bins.set(bx, row);
    }
    let bin = row.get(bz);
    if (!bin) {
      bin = [];
      row.set(bz, bin);
      binCount += 1;
    }
    bin.push(candidate);
  };
  for (const light of state?.nightLights ?? []) insert(light, true, 'nightLights');
  for (const light of state?.interiorLights ?? []) insert(light, false, 'interiorLights');
  for (const light of state?.subterraneanLights ?? []) insert(light, false, 'subterraneanLights');
  return {
    bins,
    hasLights: () => binCount > 0,
    addInteriorLights(lights: readonly AshfoxWorldNightLight[]) {
      for (const light of lights) insert(light, false, 'interiorLights');
    },
  };
}

function mountedFixtureKey(light: AshfoxWorldNightLight): string {
  const placement = light.id.slice(0, light.id.lastIndexOf('/'));
  return `${placement}:${light.position.map((value) => Math.round(value * 1024)).join(',')}`;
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
  const fl = Math.sqrt(forward.x * forward.x + forward.z * forward.z);
  if (fl < 1e-4) return 1;
  const dot = ((x - position.x) * forward.x + (z - position.z) * forward.z) / (fl * distance || 1);
  return OFF_VIEW_WEIGHT + (1 - OFF_VIEW_WEIGHT) * THREE.MathUtils.smoothstep(dot, -0.25, 0.5);
}

function createLightSelectionScratch(count: number): LightSelectionScratch {
  const ranking = (): LightRanking => ({
    values: new Array<RankedLight | undefined>(count),
    size: 0,
  });
  return { ranked: ranking(), reserved: ranking(), selected: ranking() };
}

function compareLightRank(a: RankedLight, b: RankedLight): number {
  return a.score - b.score || a.distance - b.distance || a.order - b.order;
}

function compareLightReserve(a: RankedLight, b: RankedLight): number {
  return a.distance - b.distance || compareLightRank(a, b);
}

/** Bounded insertion keeps only the best candidates; all slots are allocated at load time. */
function insertLightRank(
  ranking: LightRanking,
  entry: RankedLight,
  limit: number,
  compare: (a: RankedLight, b: RankedLight) => number,
): void {
  let i = ranking.size;
  while (i > 0 && compare(entry, ranking.values[i - 1]!) < 0) i -= 1;
  if (i >= limit) return;
  const end = Math.min(ranking.size, limit - 1);
  for (let j = end; j > i; j -= 1) ranking.values[j] = ranking.values[j - 1];
  ranking.values[i] = entry;
  if (ranking.size < limit) ranking.size += 1;
}

function findRankedLight(
  ranking: LightRanking,
  source: ScheduledLight | undefined,
): RankedLight | undefined {
  if (!source) return undefined;
  for (let i = 0; i < ranking.size; i += 1) {
    const entry = ranking.values[i]!;
    if (entry.source === source) return entry;
  }
  return undefined;
}

/** Rank nearby fixtures by weighted distance, reserving slots for the viewer's own enclosure. */
function rankNearbyLights(
  lightIndex: ReturnType<typeof binWorldLights>,
  position: THREE.Vector3,
  forward: THREE.Vector3,
  count: number,
  outdoorLevel: number,
  scratch: LightSelectionScratch,
): LightRanking {
  const { ranked, reserved, selected } = scratch;
  ranked.size = reserved.size = selected.size = 0;
  if (count === 0 || !lightIndex.hasLights()) return selected;
  const reach = LIGHT_ACTIVE_RANGE_M;
  const minX = Math.floor((position.x - reach) / LIGHT_BIN_METRES);
  const maxX = Math.floor((position.x + reach) / LIGHT_BIN_METRES);
  const minZ = Math.floor((position.z - reach) / LIGHT_BIN_METRES);
  const maxZ = Math.floor((position.z + reach) / LIGHT_BIN_METRES);
  const reserve = Math.min(count, Math.max(1, Math.floor(count / LOCAL_RESERVE_SHARE)));
  let order = 0;
  for (let bx = minX; bx <= maxX; bx += 1) {
    const row = lightIndex.bins.get(bx);
    if (!row) continue;
    for (let bz = minZ; bz <= maxZ; bz += 1) {
      const bin = row.get(bz);
      if (!bin) continue;
      for (let i = 0; i < bin.length; i += 1) {
        const entry = bin[i]!;
        const source = entry.source;
        if (source.outdoor && outdoorLevel <= 0) continue;
        const [x, y, z] = source.data.position;
        const dx = position.x - x;
        const dy = position.y - y;
        const dz = position.z - z;
        const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (distance >= reach) continue;
        const weight =
          FIXTURE_PRIORITY[source.data.fixture] * viewWeight(source, position, forward, distance);
        entry.distance = distance;
        entry.score = distance / weight;
        entry.order = order++;
        entry.shadowed = false;
        insertLightRank(ranked, entry, count, compareLightRank);
        if (
          !source.outdoor &&
          distance <= effectiveLightRadius(source) &&
          encloses(source, position)
        ) {
          insertLightRank(reserved, entry, reserve, compareLightReserve);
        }
      }
    }
  }
  for (let i = 0; i < reserved.size; i += 1) {
    insertLightRank(selected, reserved.values[i]!, count, compareLightRank);
  }
  for (let i = 0; i < ranked.size && selected.size < count; i += 1) {
    const entry = ranked.values[i]!;
    if (!findRankedLight(selected, entry.source)) {
      insertLightRank(selected, entry, count, compareLightRank);
    }
  }
  return selected;
}

/** Inspection snapshot of the same ranking used by the runtime pool. */
export function selectNearbyLights(
  lightIndex: ReturnType<typeof binWorldLights>,
  position: THREE.Vector3,
  forward: THREE.Vector3,
  count: number,
  outdoorLevel: number,
) {
  const selected = rankNearbyLights(
    lightIndex,
    position,
    forward,
    count,
    outdoorLevel,
    createLightSelectionScratch(count),
  );
  return Array.from({ length: selected.size }, (_, i) => {
    const { source, distance, score } = selected.values[i]!;
    return { source, distance, score };
  });
}

function createPointSlot(root: THREE.Group): PointSlot {
  const light = new THREE.PointLight(0xffffff, 0, 0, POINT_LIGHT_DECAY);
  light.visible = false;
  light.shadow.mapSize.set(POINT_SHADOW_MAP_SIZE, POINT_SHADOW_MAP_SIZE);
  light.shadow.autoUpdate = false;
  light.shadow.needsUpdate = false;
  light.shadow.intensity = 0;
  light.shadow.normalBias = 0.025;
  light.shadow.bias = -0.0003;
  root.add(light);
  return { light, power: 0 };
}

/** The dimmest slot still holding a light the ranking no longer wants, for a better light. */
function reclaimSlot(slots: readonly PointSlot[], desired: LightRanking): PointSlot | undefined {
  let best: PointSlot | undefined;
  for (let i = 0; i < slots.length; i += 1) {
    const slot = slots[i]!;
    if (!slot.source || findRankedLight(desired, slot.source)) continue;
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

type WorldLightingOptions = NonNullable<AshfoxWorldLoadOptions['lighting']> & {
  readonly quality?: LookQualityTier;
};

function resolveLightPoolBudget(
  state?: AshfoxWorldStateMeta,
  options?: WorldLightingOptions,
): {
  readonly count: number;
  readonly shadows: number;
  readonly faceBudget: number;
} {
  const spec: LookQualitySpec = LOOK_QUALITY_TIERS[options?.quality ?? 'balanced'];
  const requested = options?.maxLights ?? state?.maxPointLights ?? spec.maxPointLights;
  const count = Number.isFinite(requested)
    ? Math.max(0, Math.min(spec.maxPointLights, Math.floor(requested)))
    : spec.maxPointLights;
  const requestedShadows = options?.shadowLights ?? spec.shadowedPointLights;
  const shadows = Math.min(
    count,
    Number.isFinite(requestedShadows)
      ? Math.max(0, Math.min(spec.shadowedPointLights, Math.floor(requestedShadows)))
      : spec.shadowedPointLights,
  );
  return { count, shadows, faceBudget: spec.pointShadowFacesPerFrame };
}

export function createWorldLighting(
  root: THREE.Object3D,
  state?: AshfoxWorldStateMeta,
  options?: WorldLightingOptions,
) {
  const group = new THREE.Group();
  group.name = 'ashfoxWorldLights';
  root.add(group);
  let { count, shadows, faceBudget } = resolveLightPoolBudget(state, options);
  let pointShadows = createWorldPointShadows(faceBudget);
  let slots = Array.from({ length: count }, () => createPointSlot(group));
  const index = binWorldLights(state);
  let selection = createLightSelectionScratch(count);
  const location = new THREE.Vector3();
  const ahead = new THREE.Vector3();
  const windows = new Map<THREE.Material, StagedMaterial>();
  const chunks = new Map<THREE.Object3D, Set<THREE.Material>>();
  let stage = state?.defaultStage ?? 'noon';
  const lightTime = new WorldFrameClock();
  let initial = true;
  const controller = {
    addInteriorLights: index.addInteriorLights,
    forEachPointLight(visitor: (light: THREE.PointLight) => void): void {
      for (const slot of slots) if (slot.source && slot.light.visible) visitor(slot.light);
    },
    forEachHaloLight(visitor: (light: THREE.PointLight) => void): void {
      for (const { source, light } of slots) {
        if (!source || !light.visible) continue;
        const fixture = source.data.fixture;
        if (
          fixture === 'street_lamp' ||
          fixture === 'door_lantern' ||
          fixture === 'hearth' ||
          fixture === 'interior'
        )
          visitor(light);
      }
    },
    attachPointShadows(scene: THREE.Scene) {
      pointShadows.attach(scene);
    },
    renderPointShadows(...args: Parameters<typeof pointShadows.renderShadows>) {
      pointShadows.renderShadows(...args);
    },
    setQuality(quality: LookQualityTier, scene: THREE.Scene) {
      const budget = resolveLightPoolBudget(state, { ...options, quality });
      if (budget.count === count && budget.shadows === shadows && budget.faceBudget === faceBudget)
        return;
      pointShadows.dispose();
      for (const slot of slots) {
        slot.light.removeFromParent();
        slot.light.dispose();
      }
      ({ count, shadows, faceBudget } = budget);
      pointShadows = createWorldPointShadows(faceBudget);
      pointShadows.attach(scene);
      slots = Array.from({ length: count }, () => createPointSlot(group));
      selection = createLightSelectionScratch(count);
      initial = true;
    },
    setStage(next: string) {
      stage = next;
      for (const window of windows.values()) window.apply(stage);
    },
    /** Start an independent still capture, with a fresh light-slot assignment. */
    reset() {
      lightTime.value = 0;
      initial = true;
      for (const slot of slots) {
        pointShadows.replaceSource(slot.light);
        slot.source = undefined;
        slot.power = 0;
        slot.light.visible = false;
        slot.light.castShadow = false;
      }
    },
    update(camera: THREE.Camera | undefined, dt: number) {
      if (!camera) return;
      if (dt > 0) lightTime.advance(dt);
      if (!index.hasLights() || count === 0) {
        initial = false;
        return;
      }
      camera.getWorldPosition(location);
      camera.getWorldDirection(ahead).add(location);
      root.worldToLocal(location);
      root.worldToLocal(ahead).sub(location);
      const outdoor = outdoorLightLevel(stage, state?.atmosphereProfile);
      const nearby = rankNearbyLights(index, location, ahead, count, outdoor, selection);
      let shadowCount = 0;
      for (let i = 0; i < nearby.size; i += 1) {
        const entry = nearby.values[i]!;
        const source = entry.source;
        entry.shadowed = source.data.shadow === true && shadowCount < shadows;
        if (entry.shadowed) shadowCount += 1;
        let assigned = false;
        let free: PointSlot | undefined;
        for (let j = 0; j < slots.length; j += 1) {
          const slot = slots[j]!;
          if (slot.source === source) {
            assigned = true;
            break;
          }
          if (!slot.source && !free) free = slot;
        }
        if (assigned) continue;
        free ??= reclaimSlot(slots, nearby);
        if (!free) break;
        pointShadows.replaceSource(free.light);
        setPointSource(free, source);
        free.power = 0;
      }
      const blend = initial ? 1 : 1 - Math.exp(-Math.max(0, dt) * 8);
      initial = false;
      pointShadows.advance();
      const elapsed = lightTime.value;
      for (let i = 0; i < slots.length; i += 1) {
        const slot = slots[i]!;
        const entry = findRankedLight(nearby, slot.source);
        updatePointSlot(slot, entry?.distance, outdoor, elapsed, blend);
        pointShadows.select(slot.light, Boolean(slot.source && entry?.shadowed));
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
      pointShadows.dispose();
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
