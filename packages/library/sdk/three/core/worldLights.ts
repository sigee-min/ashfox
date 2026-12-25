import { windowNightLevel } from '../../spec/timeStages';
import { WORLD_POINT_LIGHT } from '../../spec/lightFixtures';
import * as THREE from 'three';
import { WORLD_ATMO_TUNING } from '../../spec/atmo';
import { POINT_SHADOW_MAP_SIZE } from '../../spec/pointShadows';
import { LOOK_QUALITY_TIERS, type LookQualitySpec, type LookQualityTier } from '../../spec/look';
import { threeAdapter } from './adapter';
import { collectRootMeshes } from './helpers';
import { createRoomLight } from './worldInteriorLighting';
import type { LampHazeUniforms } from './lampHaze';
import { WorldFrameClock } from './worldFrame';
import { createWorldPointShadows } from './worldPointShadows';
import type { ResolvedLightSchedule } from './worldAtmoMath';
import type { AshfoxRegionalWorldLoadOptions } from './regionalTypes';
import type { AshfoxWorldStateMeta } from './worldTypes';

import {
  type ScheduledLight,
  type RankedLight,
  type LightKeyTable,
  LIGHT_ACTIVE_RANGE_M,
  binWorldLights,
  effectiveLightRadius,
  createLightKeyTable,
  lightKeyGet,
  lightKeySet,
  lightKeyDelete,
  lightKeyClear,
  createLightSelectionScratch,
  findRankedEntry,
  rankNearbyLights,
} from './worldLightRank';
export { LIGHT_ACTIVE_RANGE_M, binWorldLights, selectNearbyLights } from './worldLightRank';
export { isLightPosition, hasLightPower } from './worldLightRank';

interface PointSlot {
  readonly index: number;
  readonly light: THREE.PointLight;
  readonly shadowSlot: boolean;
  entry?: RankedLight;
  ranked?: RankedLight;
  power: number;
  score: number;
}

/** A chunk material cloned so its emissive can follow the resolved light schedule. */
interface StagedMaterial {
  readonly material: THREE.MeshStandardMaterial;
  readonly apply: (stage: string, schedule?: ResolvedLightSchedule) => void;
  refs: number;
}

/** Stage gains of `world_scatter_emissive` (`extras.ashfoxLampGlow`). */
interface LampGlow {
  readonly night: number;
  readonly golden_hour: number;
  readonly dawn: number;
  readonly noon: number;
}

const LIGHT_FADE_START_M = 62;
const POINT_LIGHT_DECAY = 2.0;
/** Challengers must beat an incumbent score by ~20% to reclaim its active or shadow slot. */
const SLOT_HYSTERESIS = 0.8;
const NOOP_RELEASE = (): void => {};
const worldLights = new WeakMap<THREE.Object3D, ReturnType<typeof createWorldLighting>>();

function activeOutdoorLevel(
  schedule: ResolvedLightSchedule | undefined,
  stage: string,
  profile: AshfoxWorldStateMeta['urbanStageLighting'],
): number {
  return schedule ? schedule.outdoorLightLevel : outdoorLightLevel(stage, profile);
}

function outdoorLightLevel(
  stage: string,
  profile: AshfoxWorldStateMeta['urbanStageLighting'],
): number {
  const tuning = WORLD_ATMO_TUNING;
  if (stage === 'night') return profile ? tuning.outdoorUrbanNightLevel : tuning.outdoorNightLevel;
  if (stage === 'golden_hour') return tuning.outdoorGoldenHourLevel;
  if (stage === 'dawn') return tuning.outdoorDawnLevel;
  return 0;
}

function createPointSlot(root: THREE.Group, index: number, shadowSlot: boolean): PointSlot {
  const light = new THREE.PointLight(0x000000, 0, 0, POINT_LIGHT_DECAY);
  // Keep slot visibility and shadow membership fixed for the life of the pool so
  // Three.js never recompiles shaders as lights cross active range.
  light.visible = true;
  light.castShadow = shadowSlot;
  light.shadow.mapSize.set(POINT_SHADOW_MAP_SIZE, POINT_SHADOW_MAP_SIZE);
  light.shadow.autoUpdate = false;
  light.shadow.needsUpdate = false;
  light.shadow.intensity = 0;
  light.shadow.normalBias = 0.025;
  light.shadow.bias = -0.0003;
  root.add(light);
  return { index, light, shadowSlot, power: 0, score: Infinity };
}

function isShadowEligible(source: ScheduledLight): boolean {
  return (source.data.shadow ?? WORLD_POINT_LIGHT.shadow) === true;
}

function slotId(slot: PointSlot): string {
  return slot.entry ? slot.entry.source.data.id : '';
}

function compareSlotId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function prefersDrop(candidate: PointSlot, current: PointSlot): boolean {
  return (
    candidate.power < current.power ||
    (candidate.power === current.power && compareSlotId(slotId(candidate), slotId(current)) > 0)
  );
}

interface IdleCursor {
  empty: number;
  dropped: number;
}

function takeIdleSlot(
  slots: readonly PointSlot[],
  end: number,
  dropped: readonly PointSlot[],
  cursor: IdleCursor,
): PointSlot | undefined {
  while (cursor.empty < end) {
    const slot = slots[cursor.empty]!;
    cursor.empty += 1;
    if (!slot.entry) return slot;
  }
  while (cursor.dropped < dropped.length) {
    const slot = dropped[cursor.dropped]!;
    cursor.dropped += 1;
    if (slot.entry && !slot.ranked) return slot;
  }
  return undefined;
}

function sortDropped(list: PointSlot[]): void {
  for (let i = 1; i < list.length; i += 1) {
    const cur = list[i]!;
    let j = i - 1;
    while (j >= 0 && prefersDrop(cur, list[j]!)) {
      list[j + 1] = list[j]!;
      j -= 1;
    }
    list[j + 1] = cur;
  }
}

function beatsShadowSlot(challengerScore: number, challengerId: string, slot: PointSlot): boolean {
  const threshold = slot.score * SLOT_HYSTERESIS;
  return (
    challengerScore < threshold ||
    (challengerScore === threshold && compareSlotId(challengerId, slotId(slot)) < 0)
  );
}

function findWorstThresholdSlot(eligible: readonly PointSlot[]): PointSlot | undefined {
  let worst: PointSlot | undefined;
  let worstThreshold = -Infinity;
  for (let i = 0; i < eligible.length; i += 1) {
    const slot = eligible[i]!;
    const threshold = slot.score * SLOT_HYSTERESIS;
    if (
      !worst ||
      threshold > worstThreshold ||
      (threshold === worstThreshold && compareSlotId(slotId(slot), slotId(worst)) > 0)
    ) {
      worst = slot;
      worstThreshold = threshold;
    }
  }
  return worst;
}

function findBeatenShadowSlot(
  eligible: readonly PointSlot[],
  challengerScore: number,
  challengerId: string,
): PointSlot | undefined {
  let worst: PointSlot | undefined;
  for (let i = 0; i < eligible.length; i += 1) {
    const slot = eligible[i]!;
    if (!beatsShadowSlot(challengerScore, challengerId, slot)) continue;
    if (
      !worst ||
      slot.score > worst.score ||
      (slot.score === worst.score && compareSlotId(slotId(slot), slotId(worst)) > 0)
    ) {
      worst = slot;
    }
  }
  return worst;
}

function clearPointSlot(slot: PointSlot, slotMap: LightKeyTable<PointSlot>): void {
  const prev = slot.entry;
  if (prev && lightKeyGet(slotMap, prev.key) === slot) lightKeyDelete(slotMap, prev.key);
  slot.entry = undefined;
  slot.ranked = undefined;
  slot.power = 0;
  slot.score = Infinity;
  slot.light.intensity = 0;
  slot.light.color.setRGB(0, 0, 0);
  slot.light.distance = 0;
  slot.light.shadow.intensity = 0;
}

function assignPointSlot(
  slot: PointSlot,
  entry: RankedLight,
  slotMap: LightKeyTable<PointSlot>,
): void {
  const prev = slot.entry;
  if (prev && prev !== entry && lightKeyGet(slotMap, prev.key) === slot) {
    lightKeyDelete(slotMap, prev.key);
  }
  const { light } = slot;
  const { data } = entry.source;
  slot.entry = entry;
  slot.ranked = entry;
  slot.score = entry.score;
  lightKeySet(slotMap, entry.key, slot);
  light.position.set(...data.position);
  light.color.set(data.color);
  light.distance = effectiveLightRadius(entry.source);
}

function updatePointSlot(
  slot: PointSlot,
  outdoorLevel: number,
  elapsed: number,
  blend: number,
  schedule: ResolvedLightSchedule | undefined,
  slotMap: LightKeyTable<PointSlot>,
) {
  const entry = slot.entry;
  if (!entry) {
    clearPointSlot(slot, slotMap);
    return;
  }
  const distance = slot.ranked?.distance;
  const source = entry.source;
  const { data } = source;
  const fade =
    distance === undefined
      ? 0
      : 1 - THREE.MathUtils.smoothstep(distance, LIGHT_FADE_START_M, LIGHT_ACTIVE_RANGE_M);
  const target = fade * (source.outdoor ? outdoorLevel : 1);
  // When a room source leaves the pool its receiver takes over at full power.
  if (data.room) slot.power = slot.ranked ? 1 : 0;
  else slot.power += (target - slot.power) * blend;
  if (slot.power < 0.002 && target === 0) {
    clearPointSlot(slot, slotMap);
    return;
  }
  const phase = elapsed * 3.3 + source.phase;
  const flicker = 1 + (data.flicker ?? 0) * (Math.sin(phase) * 0.7 + Math.sin(phase * 2.63) * 0.3);
  slot.light.color.set(data.color);
  slot.light.intensity = (data.intensity * slot.power * flicker) / (schedule?.luxPerUnit ?? 1);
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

/** Multiplies lamp emissive radiance by authored linear vertex color. */
function tintEmissiveByVertexColor(material: THREE.MeshStandardMaterial) {
  threeAdapter().materialHooks.install(material, {
    compile: (shader) => {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <emissivemap_fragment>',
        '#include <emissivemap_fragment>\n#ifdef USE_COLOR\n\ttotalEmissiveRadiance *= max(vColor.rgb, vec3(0.0));\n#endif',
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
      apply: (stage, schedule) => {
        const level = schedule ? schedule.emissionLevel : windowNightLevel(stage);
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
    apply: (stage, schedule) => {
      const level = schedule ? schedule.emissionLevel : windowNightLevel(stage);
      clone.emissiveIntensity = lamp.night * level;
    },
    refs: 0,
  };
}

type WorldLightingOptions = NonNullable<AshfoxRegionalWorldLoadOptions['lighting']> & {
  readonly quality?: LookQualityTier;
  /** Keeps the whole pool of the tier: lights that arrive later must not recompile a shader. */
  readonly reserve?: boolean;
};

function resolveLightPoolBudget(
  index: ReturnType<typeof binWorldLights>,
  state?: AshfoxWorldStateMeta,
  options?: WorldLightingOptions,
): {
  readonly count: number;
  readonly shadows: number;
  readonly faceBudget: number;
} {
  const spec: LookQualitySpec = LOOK_QUALITY_TIERS[options?.quality ?? 'balanced'];
  const requested = options?.maxLights ?? state?.maxPointLights ?? spec.maxPointLights;
  const countBudget = Number.isFinite(requested)
    ? Math.max(0, Math.min(spec.maxPointLights, Math.floor(requested)))
    : spec.maxPointLights;
  const count = options?.reserve ? countBudget : Math.min(countBudget, index.totalLights());
  const requestedShadows = options?.shadowLights ?? spec.shadowedPointLights;
  const shadowBudget = Number.isFinite(requestedShadows)
    ? Math.max(0, Math.min(spec.shadowedPointLights, Math.floor(requestedShadows)))
    : spec.shadowedPointLights;
  const eligible = options?.reserve ? count : index.eligibleShadowLights();
  const shadows = Math.min(count, shadowBudget, eligible);
  return { count, shadows, faceBudget: spec.pointShadowFacesPerFrame };
}

function buildSlots(
  group: THREE.Group,
  count: number,
  shadows: number,
  pointShadows: ReturnType<typeof createWorldPointShadows>,
): PointSlot[] {
  // Place all shadow slots first so Three.js aligns pointShadowMap[i] with pointLights[i].
  return Array.from({ length: count }, (_, i) => {
    const slot = createPointSlot(group, i, i < shadows);
    if (slot.shadowSlot) pointShadows.registerSlot(slot.light);
    return slot;
  });
}

/** Shadow slots lead, as in Three. A pair of zero corners leaves an outdoor lamp unrestricted. */
function syncLampRooms(slots: readonly PointSlot[], lamps?: LampHazeUniforms) {
  if (!lamps) return;
  const rooms = lamps.uAshfoxLampRooms;
  if (rooms.value.length !== slots.length * 6) rooms.value = new Float32Array(slots.length * 6);
  for (const { index, entry } of slots) {
    const box = entry?.source.data.enclosure;
    const at = index * 6;
    if (box) {
      rooms.value.set(box.min, at);
      rooms.value.set(box.max, at + 3);
    } else rooms.value.fill(0, at, at + 6);
  }
}

const visitPoints = (
  slots: readonly PointSlot[],
  visitor: (light: THREE.PointLight) => void,
  haloOnly = false,
) => {
  for (const { entry, light } of slots) {
    if (entry && (!haloOnly || entry.source.halo) && light.visible && light.intensity > 0)
      visitor(light);
  }
};

const emitAreaLights = (
  slots: readonly PointSlot[],
  visitor: (
    light: THREE.PointLight,
    meta: { readonly radiusM: number; readonly extentM: number; readonly shadow: boolean },
  ) => void,
): void => {
  for (const { entry, light } of slots) {
    if (!entry || !light.visible || light.intensity <= 0) continue;
    // Falloff range (`radiusM`) is strictly separate from physical emitter footprint (`extentM`).
    const extentM = entry.source.data.sourceKind === 'window' ? 0.65 : 0.22;
    visitor(light, {
      radiusM: Math.max(0.5, effectiveLightRadius(entry.source)),
      extentM,
      shadow: isShadowEligible(entry.source),
    });
  }
};

const bindChunkWindowMaterials = (
  part: THREE.Object3D,
  meshes: readonly THREE.Mesh[] | undefined,
  windows: Map<THREE.Material, StagedMaterial>,
  stage: string,
  schedule: ResolvedLightSchedule | undefined,
): Set<THREE.Material> => {
  const originals = new Set<THREE.Material>();
  const bind = (material: THREE.Material): THREE.Material => {
    if (!(material instanceof THREE.MeshStandardMaterial)) return material;
    let window = windows.get(material);
    if (!window) {
      window = stageMaterial(material);
      if (!window) return material;
      window.apply(stage, schedule);
      windows.set(material, window);
    }
    if (!originals.has(material)) window.refs += 1;
    originals.add(material);
    return window.material;
  };
  for (const obj of meshes ?? collectRootMeshes(part)) {
    if (!(obj instanceof THREE.Mesh)) continue;
    obj.material = Array.isArray(obj.material) ? obj.material.map(bind) : bind(obj.material);
  }
  return originals;
};

const retireSlots = (slots: readonly PointSlot[]): void => {
  for (const slot of slots) {
    slot.light.removeFromParent();
    slot.light.dispose();
  }
};

/** Gives back the window materials a chunk took, and disposes those no other chunk holds. */
const releaseChunkWindows = (
  part: THREE.Object3D,
  chunks: Map<THREE.Object3D, Set<THREE.Material>>,
  windows: Map<THREE.Material, StagedMaterial>,
): void => {
  for (const material of chunks.get(part) ?? []) {
    const w = windows.get(material)!;
    if (--w.refs <= 0) {
      w.material.dispose();
      windows.delete(material);
    }
  }
  chunks.delete(part);
};

export function createWorldLighting(
  root: THREE.Object3D,
  state?: AshfoxWorldStateMeta,
  options?: WorldLightingOptions,
) {
  const keys = new Map<string, number>();
  let index = binWorldLights(state, keys);
  const group = new THREE.Group();
  group.name = 'ashfoxWorldLights';
  root.add(group);
  let activeQuality: LookQualityTier = options?.quality ?? 'balanced';
  let attachedScene: THREE.Scene | undefined;
  let { count, shadows, faceBudget } = resolveLightPoolBudget(index, state, options);
  let pointShadows = createWorldPointShadows(faceBudget);
  let slots = buildSlots(group, count, shadows, pointShadows);
  let selection = createLightSelectionScratch(count);
  let slotMap = createLightKeyTable<PointSlot>(count);
  const droppedNonShadow: PointSlot[] = [];
  const droppedShadow: PointSlot[] = [];
  const ineligibleShadow: PointSlot[] = [];
  const eligibleShadow: PointSlot[] = [];
  const nonShadowIdle: IdleCursor = { empty: 0, dropped: 0 };
  const shadowIdle: IdleCursor = { empty: 0, dropped: 0 };
  const location = new THREE.Vector3();
  const ahead = new THREE.Vector3();
  const windows = new Map<THREE.Material, StagedMaterial>();
  const chunks = new Map<THREE.Object3D, Set<THREE.Material>>();
  let stage = state?.defaultStage ?? 'noon';
  let resolvedSchedule: ResolvedLightSchedule | undefined;
  const lightTime = new WorldFrameClock();
  let initial = true;
  const clearSlots = () => {
    initial = true;
    for (const slot of slots) {
      pointShadows.replaceSource(slot.light);
      clearPointSlot(slot, slotMap);
    }
  };
  const rebuildPool = (quality: LookQualityTier, scene?: THREE.Scene) => {
    const budget = resolveLightPoolBudget(index, state, { ...options, quality });
    activeQuality = quality;
    if (scene) attachedScene = scene;
    if (budget.count === count && budget.shadows === shadows && budget.faceBudget === faceBudget)
      return;
    pointShadows.dispose();
    retireSlots(slots);
    ({ count, shadows, faceBudget } = budget);
    pointShadows = createWorldPointShadows(faceBudget);
    if (attachedScene) pointShadows.attach(attachedScene);
    slots = buildSlots(group, count, shadows, pointShadows);
    selection = createLightSelectionScratch(count);
    slotMap = createLightKeyTable<PointSlot>(count);
    droppedNonShadow.length = droppedShadow.length = 0;
    ineligibleShadow.length = eligibleShadow.length = 0;
    initial = true;
  };
  const rooms = createRoomLight(() => slots);
  const controller = {
    rooms,
    addInteriorLights(lights: Parameters<typeof index.addInteriorLights>[0]) {
      index.addInteriorLights(lights);
      rebuildPool(activeQuality);
    },
    hasBuildingLight: (id: string): boolean => index.hasBuildingLight(id),
    /** Replaces every light, for a world whose lights come and go with what it has loaded. */
    setLights(next: AshfoxWorldStateMeta): void {
      index = binWorldLights(next, keys);
      rebuildPool(activeQuality);
    },
    forEachPointLight: (visitor: (light: THREE.PointLight) => void) => visitPoints(slots, visitor),
    forEachHaloLight: (visitor: (light: THREE.PointLight) => void) =>
      visitPoints(slots, visitor, true),
    forEachAreaLight: (visitor: Parameters<typeof emitAreaLights>[1]): void =>
      emitAreaLights(slots, visitor),
    attachPointShadows(scene: THREE.Scene) {
      attachedScene = scene;
      pointShadows.attach(scene);
    },
    renderPointShadows(...args: Parameters<typeof pointShadows.renderShadows>) {
      pointShadows.renderShadows(...args);
    },
    compilePointShadows(...args: Parameters<typeof pointShadows.compile>) {
      return pointShadows.compile(...args);
    },
    setQuality: rebuildPool,
    setStage(next: string, schedule?: ResolvedLightSchedule) {
      stage = next;
      resolvedSchedule = schedule;
      windows.forEach((w) => w.apply(stage, resolvedSchedule));
    },
    /** Start an independent still capture, with a fresh light-slot assignment. */
    reset() {
      lightTime.value = 0;
      clearSlots();
    },
    update(camera: THREE.Camera | undefined, dt: number, lamps?: LampHazeUniforms) {
      if (!camera) return;
      if (dt > 0) lightTime.advance(dt);
      camera.getWorldPosition(location);
      camera.getWorldDirection(ahead).add(location);
      root.worldToLocal(location);
      if (!index.hasLights() || count === 0) {
        clearSlots();
        return rooms.update(root, location, dt, lamps, index, resolvedSchedule, lightTime.value);
      }
      root.worldToLocal(ahead).sub(location);
      const outdoor = activeOutdoorLevel(resolvedSchedule, stage, state?.urbanStageLighting);
      const nearby = rankNearbyLights(index, location, ahead, count, outdoor, selection);
      if (!nearby) return clearSlots();
      // Pre-classify pool slots once per frame so assignment passes avoid nested scans.
      droppedNonShadow.length = 0;
      droppedShadow.length = 0;
      ineligibleShadow.length = 0;
      eligibleShadow.length = 0;
      let nonShadowEmpty = count;
      let shadowEmpty = shadows;
      for (let i = 0; i < slots.length; i += 1) {
        const slot = slots[i]!;
        const ranked = findRankedEntry(nearby, slot.entry);
        slot.ranked = ranked;
        if (ranked) slot.score = ranked.score;
        if (slot.shadowSlot) {
          if (!slot.entry) {
            if (i < shadowEmpty) shadowEmpty = i;
          } else if (!ranked) {
            droppedShadow.push(slot);
          } else if (!isShadowEligible(slot.entry.source)) {
            ineligibleShadow.push(slot);
          } else {
            eligibleShadow.push(slot);
          }
        } else if (!slot.entry) {
          if (i < nonShadowEmpty) nonShadowEmpty = i;
        } else if (!ranked) {
          droppedNonShadow.push(slot);
        }
      }
      sortDropped(droppedNonShadow);
      sortDropped(droppedShadow);
      sortDropped(ineligibleShadow);
      nonShadowIdle.empty = nonShadowEmpty;
      nonShadowIdle.dropped = 0;
      shadowIdle.empty = shadowEmpty;
      shadowIdle.dropped = 0;
      let ineligibleShadowCursor = 0;
      let worstShadow: PointSlot | undefined;
      let worstShadowDirty = true;
      // Pass 1: retain/assign fixed shadow slots (indices 0..shadows-1) with ~20% score hysteresis.
      if (shadows > 0) {
        for (let i = 0; i < nearby.size; i += 1) {
          const entry = nearby.values[i]!;
          const source = entry.source;
          if (!isShadowEligible(source)) continue;
          const existing = lightKeyGet(slotMap, entry.key);
          if (existing?.shadowSlot) {
            existing.score = entry.score;
            entry.shadowed = true;
            continue;
          }
          let targetSlot = takeIdleSlot(slots, shadows, droppedShadow, shadowIdle);
          let wasEligible = false;
          if (!targetSlot && ineligibleShadowCursor < ineligibleShadow.length) {
            targetSlot = ineligibleShadow[ineligibleShadowCursor++]!;
          }
          if (!targetSlot) {
            if (worstShadowDirty) {
              worstShadow = findWorstThresholdSlot(eligibleShadow);
              worstShadowDirty = false;
            }
            if (worstShadow && beatsShadowSlot(entry.score, source.data.id, worstShadow)) {
              targetSlot = findBeatenShadowSlot(eligibleShadow, entry.score, source.data.id);
              wasEligible = targetSlot !== undefined;
            }
          }
          if (!targetSlot) continue;
          const displaced = targetSlot.entry;
          const displacedEntry = targetSlot.ranked;
          const displacedPower = targetSlot.power;
          const prevPower = existing ? existing.power : 0;
          pointShadows.replaceSource(targetSlot.light);
          if (existing) {
            if (displaced && displacedEntry) {
              assignPointSlot(existing, displaced, slotMap);
              existing.power = displacedPower;
            } else {
              clearPointSlot(existing, slotMap);
              if (existing.index < nonShadowIdle.empty) nonShadowIdle.empty = existing.index;
            }
          } else if (displaced && displacedEntry) {
            const demoteSlot = takeIdleSlot(slots, count, droppedNonShadow, nonShadowIdle);
            if (demoteSlot) {
              assignPointSlot(demoteSlot, displaced, slotMap);
              demoteSlot.power = displacedPower;
            }
          }
          assignPointSlot(targetSlot, entry, slotMap);
          targetSlot.power = prevPower;
          entry.shadowed = true;
          if (!wasEligible) eligibleShadow.push(targetSlot);
          worstShadowDirty = true;
        }
      }
      // Pass 2: assign remaining sources to non-shadow slots first, then idle or dropped shadow
      // slots with zero shadow contribution so shadow capability never hides a nearby light.
      for (let i = 0; i < nearby.size; i += 1) {
        const entry = nearby.values[i]!;
        if (lightKeyGet(slotMap, entry.key)) continue;
        const targetSlot =
          takeIdleSlot(slots, count, droppedNonShadow, nonShadowIdle) ??
          takeIdleSlot(slots, shadows, droppedShadow, shadowIdle);
        if (!targetSlot) continue;
        if (targetSlot.shadowSlot) pointShadows.replaceSource(targetSlot.light);
        assignPointSlot(targetSlot, entry, slotMap);
        targetSlot.power = 0;
      }
      const blend = initial ? 1 : 1 - Math.exp(-Math.max(0, dt) * 8);
      initial = false;
      pointShadows.advance();
      syncLampRooms(slots, lamps);
      for (const slot of slots) {
        updatePointSlot(slot, outdoor, lightTime.value, blend, resolvedSchedule, slotMap);
        if (slot.shadowSlot) {
          pointShadows.select(
            slot.light,
            Boolean(slot.entry && isShadowEligible(slot.entry.source)),
          );
        }
      }
      rooms.update(root, location, dt, lamps, index, resolvedSchedule, lightTime.value);
    },
    bindWindows(part: THREE.Object3D, meshes?: readonly THREE.Mesh[]): () => void {
      if (chunks.has(part)) return () => controller.unbindWindows(part);
      const originals = bindChunkWindowMaterials(part, meshes, windows, stage, resolvedSchedule);
      if (originals.size === 0) return NOOP_RELEASE;
      chunks.set(part, originals);
      return () => controller.unbindWindows(part);
    },
    unbindWindows(part: THREE.Object3D) {
      releaseChunkWindows(part, chunks, windows);
    },
    dispose() {
      for (const part of chunks.keys()) controller.unbindWindows(part);
      lightKeyClear(slotMap);
      pointShadows.dispose();
      retireSlots(slots);
      group.removeFromParent();
      rooms.dispose();
      worldLights.delete(root);
    },
  };
  worldLights.set(root, controller);
  return controller;
}

export function getWorldLighting(root: THREE.Object3D) {
  return worldLights.get(root);
}
