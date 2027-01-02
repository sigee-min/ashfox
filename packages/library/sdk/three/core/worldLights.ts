import { WORLD_POINT_LIGHT } from '../../spec/lightFixtures';
import * as THREE from 'three';
import { POINT_SHADOW_MAP_SIZE } from '../../spec/pointShadows';
import { STOCK_QUALITY, type LookQualitySpec, type LookQualityTier } from '../../spec/look';
import { AshfoxImpactLights, impactShare } from './impactLights';
import { createRoomLight, lampChromaticity } from './worldInteriorLighting';
import type { LampHazeUniforms } from './lampHaze';
import { WorldFrameClock } from './worldFrame';
import { pointSources } from './regionalCasters';
import { createWorldPointShadows } from './worldPointShadows';
import type { ResolvedLightSchedule } from './worldAtmoMath';
import type { AshfoxRegionalWorldLoadOptions } from './regionalTypes';
import type { AshfoxWorldStateMeta } from './worldTypes';

import {
  type ScheduledLight,
  type RankedLight,
  type LightRanking,
  type LightKeyTable,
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
  challenger?: number;
  wins: number;
  contested: boolean;
  transition?: -1 | 1;
}

const POINT_LIGHT_DECAY = 2.0;
// Ignore camera jitter until the same lamp leads by over 20% for four updates.
const SHADOW_SCORE_RATIO = 0.8;
const SHADOW_HOLD_FRAMES = 4;
// Spread high-contrast changes over about 15 samples at 24 fps, regardless of refresh rate.
const SHADOW_FADE_SECONDS = 0.6;
const worldLights = new WeakMap<THREE.Object3D, ReturnType<typeof createWorldLighting>>();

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
  return { index, light, shadowSlot, power: 0, wins: 0, contested: false };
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

// The shortlist of a full pool can omit an active owner before another lamp wins by 20%.
function stillCompeting(
  slot: PointSlot,
  nearby: LightRanking,
  slots: LightKeyTable<PointSlot>,
): boolean {
  const source = slot.entry!.source;
  if (!isShadowEligible(source) || !Number.isFinite(slot.entry!.score)) return false;
  for (let i = 0; i < nearby.size; i++) {
    const entry = nearby.values[i]!;
    if (isShadowEligible(entry.source) && !lightKeyGet(slots, entry.key)?.shadowSlot) return true;
  }
  return false;
}

// Candidates arrive best first. Pair each with a distinct weakest incumbent.
function challengeShadow(
  eligible: readonly PointSlot[],
  entry: RankedLight,
): PointSlot | undefined {
  let worst: PointSlot | undefined;
  for (const slot of eligible) {
    if (slot.contested || entry.score >= slot.ranked!.score * SHADOW_SCORE_RATIO) continue;
    if (
      !worst ||
      slot.ranked!.score > worst.ranked!.score ||
      (slot.ranked!.score === worst.ranked!.score && slotId(slot) > slotId(worst))
    )
      worst = slot;
  }
  if (!worst) return;
  worst.contested = true;
  worst.wins = worst.challenger === entry.key ? worst.wins + 1 : 1;
  worst.challenger = entry.key;
  // Recheck both keys and scores even on the frame after the old cube reached zero.
  if (worst.wins >= SHADOW_HOLD_FRAMES && worst.light.shadow.intensity === 0) return worst;
}

function handoverStep(slot: PointSlot, dt: number): number | undefined {
  if (!slot.contested) slot.wins = 0;
  // A stronger challenger waits for the same release to finish and must earn its own lead.
  if (slot.wins >= SHADOW_HOLD_FRAMES) slot.transition = -1;
  else if (!slot.wins && slot.transition)
    slot.transition = slot.light.shadow.intensity < 1 ? 1 : undefined;
  return slot.transition && (slot.transition * Math.max(0, dt)) / SHADOW_FADE_SECONDS;
}

function clearPointSlot(slot: PointSlot, slotMap: LightKeyTable<PointSlot>): void {
  const prev = slot.entry;
  if (prev && lightKeyGet(slotMap, prev.key) === slot) lightKeyDelete(slotMap, prev.key);
  slot.entry = undefined;
  slot.ranked = undefined;
  slot.power = 0;
  slot.wins = 0;
  slot.transition = undefined;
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
  if (prev?.key !== entry.key) slot.wins = 0;
  slot.entry = entry;
  slot.ranked = entry;
  lightKeySet(slotMap, entry.key, slot);
  if (slot.shadowSlot) pointSources.set(light.shadow.camera, data.id);
  light.position.set(...data.position);
  light.color.set(data.color);
  light.distance = effectiveLightRadius(entry.source);
}

function updatePointSlot(
  slot: PointSlot,
  outdoorLevel: number,
  elapsed: number,
  blend: number,
  slotMap: LightKeyTable<PointSlot>,
) {
  const entry = slot.entry;
  if (!entry) {
    clearPointSlot(slot, slotMap);
    return;
  }
  const source = entry.source;
  const { data } = source;
  const target = slot.ranked ? (source.outdoor ? outdoorLevel : 1) : 0;
  // When a room source leaves the pool its receiver takes over at full power.
  if (data.room) slot.power = target;
  else slot.power += (target - slot.power) * blend;
  if (slot.power < 0.002 && target === 0) {
    clearPointSlot(slot, slotMap);
    return;
  }
  const phase = elapsed * 3.3 + source.phase;
  const flicker = 1 + (data.flicker ?? 0) * (Math.sin(phase) * 0.7 + Math.sin(phase * 2.63) * 0.3);
  lampChromaticity(slot.light.color.set(data.color));
  slot.light.intensity = data.intensity * slot.power * flicker;
}

type WorldLightingOptions = NonNullable<AshfoxRegionalWorldLoadOptions['lighting']> & {
  readonly quality?: LookQualityTier;
  /** Keeps the whole pool of the tier: lights that arrive later must not recompile a shader. */
  readonly reserve?: boolean;
  readonly environment?: Parameters<typeof createRoomLight>[1];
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
  const spec: LookQualitySpec = STOCK_QUALITY[options?.quality ?? 'balanced'];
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

/** Three compiles the scene-wide point shadow count into every material, so the roots
 * split one tier's sampler and face budget while each ranks its local lights. */
function shareLightPool(
  budget: ReturnType<typeof resolveLightPoolBudget>,
  { position, total }: { readonly position: number; readonly total: number },
) {
  const share = (n: number) => Math.floor((n + total - 1 - position) / total);
  return {
    count: share(budget.count),
    shadows: share(budget.shadows),
    faceBudget: share(budget.faceBudget),
  };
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
  // Keep native shadow indices and fading entries. Both light loops can
  // stop after the last occupied slot when the scene uses only this pool.
  const pool = lamps.uAshfoxLampPool.value.set(slots.length, 0);
  for (const { index, entry } of slots) {
    if (entry) pool.y = index + 1;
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
    meta: {
      readonly radiusM: number;
      readonly extentM: number;
      readonly shadow: boolean;
    },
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

const retireSlots = (slots: readonly PointSlot[]): void => {
  for (const slot of slots) {
    slot.light.removeFromParent();
    slot.light.dispose();
  }
};

function reconcilePointSlots(
  slots: readonly PointSlot[],
  index: ReturnType<typeof binWorldLights>,
  slotMap: LightKeyTable<PointSlot>,
  pointShadows: ReturnType<typeof createWorldPointShadows>,
) {
  // Explicit switch-off and unload override a pending handover, including outdoor fades.
  for (const slot of slots) {
    if (!slot.entry) continue;
    const current = index.byId.get(slotId(slot));
    if (current) {
      assignPointSlot(slot, current, slotMap);
    } else {
      pointShadows.replaceSource(slot.light);
      clearPointSlot(slot, slotMap);
    }
  }
}

/** Camera compensation in stops, independent of the current room adaptation. */
export function worldCameraCompensation(root: THREE.Object3D | null): number | undefined {
  const meta = root?.userData.worldMeta;
  return meta?.cameraSpawn?.camera?.exposure.targetEv ?? meta?.atmosphere?.exposureEv;
}

function demoteShadowOwner(
  slot: PointSlot,
  displaced: RankedLight | undefined,
  power: number,
  slotMap: LightKeyTable<PointSlot>,
  idle: IdleCursor,
) {
  if (displaced) {
    assignPointSlot(slot, displaced, slotMap);
    slot.power = power;
  } else {
    clearPointSlot(slot, slotMap);
    idle.empty = Math.min(idle.empty, slot.index);
  }
}

function lightSelectionView(root: THREE.Object3D) {
  const location = new THREE.Vector3();
  const ahead = new THREE.Vector3();
  const frustum = new THREE.Frustum();
  const clip = new THREE.Matrix4();
  return {
    location,
    ahead,
    viewFrustum(camera: THREE.Camera) {
      camera.getWorldPosition(location);
      camera.getWorldDirection(ahead).add(location);
      root.worldToLocal(location);
      root.worldToLocal(ahead).sub(location);
      clip
        .multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
        .multiply(root.matrixWorld);
      return frustum.setFromProjectionMatrix(clip);
    },
  };
}

/** The slots that one new ranking may reuse, demote or challenge. */
function createSlotTriage() {
  return {
    droppedNonShadow: [] as PointSlot[],
    droppedShadow: [] as PointSlot[],
    ineligibleShadow: [] as PointSlot[],
    eligibleShadow: [] as PointSlot[],
    nonShadowIdle: { empty: 0, dropped: 0 } as IdleCursor,
    shadowIdle: { empty: 0, dropped: 0 } as IdleCursor,
  };
}

function queueShadowSlot(
  triage: ReturnType<typeof createSlotTriage>,
  slot: PointSlot,
  nearby: NonNullable<ReturnType<typeof rankNearbyLights>>,
  slotMap: LightKeyTable<PointSlot>,
) {
  const { ranked } = slot;
  const kept = !ranked && stillCompeting(slot, nearby, slotMap);
  if (kept) slot.ranked = slot.entry;
  if (!ranked && !kept) triage.droppedShadow.push(slot);
  else if (ranked && !isShadowEligible(slot.entry!.source)) triage.ineligibleShadow.push(slot);
  else triage.eligibleShadow.push(slot);
}

function sortSlots(
  triage: ReturnType<typeof createSlotTriage>,
  slots: readonly PointSlot[],
  nearby: NonNullable<ReturnType<typeof rankNearbyLights>>,
  slotMap: LightKeyTable<PointSlot>,
  count: number,
  shadows: number,
) {
  const { droppedNonShadow, droppedShadow, ineligibleShadow, eligibleShadow } = triage;
  droppedNonShadow.length = droppedShadow.length = 0;
  ineligibleShadow.length = eligibleShadow.length = 0;
  let nonShadowEmpty = count;
  let shadowEmpty = shadows;
  for (let i = 0; i < slots.length; i += 1) {
    const slot = slots[i]!;
    slot.ranked = findRankedEntry(nearby, slot.entry);
    slot.contested = false;
    if (!slot.entry) {
      if (!slot.shadowSlot) nonShadowEmpty = Math.min(nonShadowEmpty, i);
      else shadowEmpty = Math.min(shadowEmpty, i);
    } else if (slot.shadowSlot) queueShadowSlot(triage, slot, nearby, slotMap);
    else if (!slot.ranked) droppedNonShadow.push(slot);
  }
  sortDropped(droppedNonShadow);
  sortDropped(droppedShadow);
  sortDropped(ineligibleShadow);
  Object.assign(triage.nonShadowIdle, { empty: nonShadowEmpty, dropped: 0 });
  Object.assign(triage.shadowIdle, { empty: shadowEmpty, dropped: 0 });
}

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
  const triage = createSlotTriage();
  const { droppedNonShadow, droppedShadow, ineligibleShadow, eligibleShadow } = triage;
  const { nonShadowIdle, shadowIdle } = triage;
  const { location, ahead, viewFrustum } = lightSelectionView(root);
  const emission = state?.timeStages.find((k) => k.stage === state.defaultStage)?.emission ?? 1;
  let resolvedSchedule: ResolvedLightSchedule | undefined;
  const lightTime = new WorldFrameClock();
  let initial: 'live' | 'still' | undefined = 'live';
  const clearSlots = (start: 'live' | 'still' = 'live') => {
    initial = start;
    for (const slot of slots) {
      pointShadows.replaceSource(slot.light);
      clearPointSlot(slot, slotMap);
    }
  };
  let pool = { position: 0, total: 1 };
  const rebuildPool = (quality: LookQualityTier, scene?: THREE.Scene) => {
    const tier = resolveLightPoolBudget(index, state, { ...options, quality });
    const budget = shareLightPool(tier, pool);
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
    initial = 'live';
  };
  const rooms = createRoomLight(() => slots, options?.environment);
  const impacts = new AshfoxImpactLights();
  const controller = {
    rooms,
    impacts,
    addInteriorLights(lights: Parameters<typeof index.addInteriorLights>[0]) {
      index.addInteriorLights(lights);
      rebuildPool(activeQuality);
    },
    hasBuildingLight: (id: string): boolean => index.hasBuildingLight(id),
    /** Replaces every light, for a world whose lights come and go with what it has loaded. */
    setLights(next: AshfoxWorldStateMeta): void {
      index = binWorldLights(next, keys);
      reconcilePointSlots(slots, index, slotMap, pointShadows);
      rebuildPool(activeQuality);
    },
    forEachPointLight: (visitor: (light: THREE.PointLight) => void) => visitPoints(slots, visitor),
    forEachHaloLight: (visitor: (light: THREE.PointLight) => void) =>
      visitPoints(slots, visitor, true),
    forEachAreaLight: (visit: Parameters<typeof emitAreaLights>[1]) => emitAreaLights(slots, visit),
    hasPointShadows: () => shadows > 0,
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
    setShare(position: number, total: number) {
      pool = { position, total };
      rebuildPool(activeQuality);
    },
    setQuality: rebuildPool,
    setSchedule(schedule: ResolvedLightSchedule) {
      resolvedSchedule = schedule;
    },
    /** Start an independent still capture, with a fresh light-slot assignment. */
    reset() {
      impacts.clear();
      lightTime.value = 0;
      clearSlots('still');
    },
    update(camera: THREE.Camera | undefined, dt: number, lamps?: LampHazeUniforms) {
      if (!camera) return;
      if (dt > 0) lightTime.advance(dt);
      selection.frustum = viewFrustum(camera);
      const outdoor = resolvedSchedule?.emissionLevel ?? emission;
      const fixtures = index.roomFixtures;
      const residents = count - impactShare(count, options?.reserve);
      selection.roomLighting = rooms.texture !== null;
      const nearby = rankNearbyLights(index, location, ahead, residents, outdoor, selection);
      if (!nearby) return clearSlots();
      sortSlots(triage, slots, nearby, slotMap, count, shadows);
      let ineligibleShadowCursor = 0;
      // Pass 1: free slots first, then sustained challenges to active shadow owners.
      if (shadows > 0) {
        for (let i = 0; i < nearby.size; i += 1) {
          const entry = nearby.values[i]!;
          const source = entry.source;
          if (!isShadowEligible(source)) continue;
          const existing = lightKeyGet(slotMap, entry.key);
          if (existing?.shadowSlot) continue;
          const targetSlot =
            takeIdleSlot(slots, shadows, droppedShadow, shadowIdle) ??
            ineligibleShadow[ineligibleShadowCursor++] ??
            challengeShadow(eligibleShadow, entry);
          if (!targetSlot) continue;
          const prevPower = existing?.power ?? 0;
          pointShadows.replaceSource(targetSlot.light);
          const displaced = findRankedEntry(nearby, targetSlot.entry);
          const demote =
            existing ??
            (displaced ? takeIdleSlot(slots, count, droppedNonShadow, nonShadowIdle) : undefined);
          if (demote)
            demoteShadowOwner(demote, displaced, targetSlot.power, slotMap, nonShadowIdle);
          assignPointSlot(targetSlot, entry, slotMap);
          if (targetSlot.contested) targetSlot.transition = 1;
          targetSlot.power = prevPower;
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
      pointShadows.advance(initial === 'still');
      initial = undefined;
      for (const slot of slots) {
        updatePointSlot(slot, outdoor, lightTime.value, blend, slotMap);
        if (slot.shadowSlot) {
          const lit =
            !!slot.ranked && slot.light.intensity > 0 && isShadowEligible(slot.ranked.source);
          pointShadows.select(slot.light, lit, handoverStep(slot, dt));
        }
      }
      impacts.update(slots, location, dt);
      syncLampRooms(slots, lamps);
      rooms.update(root, camera, location, dt, lamps, fixtures, resolvedSchedule, lightTime.value);
      impacts.illuminate();
    },
    dispose() {
      impacts.clear();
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
