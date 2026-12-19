import { windowNightLevel } from '../../spec/timeStages';
import { WORLD_POINT_LIGHT } from '../../spec/lightFixtures';
import * as THREE from 'three';
import { WORLD_ATMO_TUNING } from '../../spec/atmo';
import { POINT_SHADOW_MAP_SIZE } from '../../spec/pointShadows';
import { LOOK_QUALITY_TIERS, type LookQualitySpec, type LookQualityTier } from '../../spec/look';
import { threeAdapter } from './adapter';
import { collectRootMeshes } from './helpers';
import { WorldFrameClock } from './worldFrame';
import { createWorldPointShadows } from './worldPointShadows';
import type { AshfoxWorldLoadOptions, AshfoxWorldStateMeta } from './worldTypes';

import {
  type ScheduledLight,
  type LightRanking,
  LIGHT_ACTIVE_RANGE_M,
  binWorldLights,
  effectiveLightRadius,
  createLightSelectionScratch,
  findRankedLight,
  rankNearbyLights,
} from './worldLightRank';
export { LIGHT_ACTIVE_RANGE_M, binWorldLights, selectNearbyLights } from './worldLightRank';
export { isLightPosition, hasLightPower } from './worldLightRank';

interface PointSlot {
  readonly light: THREE.PointLight;
  readonly shadowSlot: boolean;
  source?: ScheduledLight;
  power: number;
  score: number;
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

const LIGHT_FADE_START_M = 62;
const POINT_LIGHT_DECAY = 1.25;
const INTERIOR_INTENSITY_SCALE = 0.85;
/** Challengers must beat an incumbent score by ~20% to reclaim its active or shadow slot. */
const SLOT_HYSTERESIS = 0.8;
const NOOP_RELEASE = (): void => {};
const worldLights = new WeakMap<THREE.Object3D, ReturnType<typeof createWorldLighting>>();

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

function createPointSlot(root: THREE.Group, shadowSlot: boolean): PointSlot {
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
  return { light, shadowSlot, power: 0, score: Infinity };
}

function isShadowEligible(source: ScheduledLight): boolean {
  return (source.data.shadow ?? WORLD_POINT_LIGHT.shadow) === true;
}

function slotId(slot: PointSlot): string {
  return slot.source ? slot.source.data.id : '';
}

function compareSlotId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function prefersDrop(candidate: PointSlot, current: PointSlot | undefined): boolean {
  return (
    !current ||
    candidate.power < current.power ||
    (candidate.power === current.power && compareSlotId(slotId(candidate), slotId(current)) > 0)
  );
}

function findIdleSlot(
  slots: readonly PointSlot[],
  start: number,
  end: number,
  desired: LightRanking,
): PointSlot | undefined {
  let dropped: PointSlot | undefined;
  for (let i = start; i < end; i += 1) {
    const slot = slots[i]!;
    if (!slot.source) return slot;
    if (!findRankedLight(desired, slot.source) && prefersDrop(slot, dropped)) dropped = slot;
  }
  return dropped;
}

/**
 * Returns the weakest shadow slot eligible for reclamation by a challenger with `challengerScore`.
 * Dropped incumbents yield first, then still-ranked unshadowed incumbents, then shadow-eligible
 * incumbents beaten by ~20% hysteresis.
 */
function findReclaimableShadowSlot(
  slots: readonly PointSlot[],
  end: number,
  desired: LightRanking,
  challengerScore: number,
  challengerId: string,
): PointSlot | undefined {
  let dropped: PointSlot | undefined;
  let ineligible: PointSlot | undefined;
  let worst: PointSlot | undefined;
  for (let i = 0; i < end; i += 1) {
    const slot = slots[i]!;
    if (!slot.source) return slot;
    const entry = findRankedLight(desired, slot.source);
    if (!entry) {
      if (prefersDrop(slot, dropped)) dropped = slot;
      continue;
    }
    if (!isShadowEligible(slot.source)) {
      if (prefersDrop(slot, ineligible)) ineligible = slot;
      continue;
    }
    slot.score = entry.score;
    const threshold = entry.score * SLOT_HYSTERESIS;
    const beats =
      challengerScore < threshold ||
      (challengerScore === threshold && compareSlotId(challengerId, slotId(slot)) < 0);
    if (!beats) continue;
    if (
      !worst ||
      entry.score > worst.score ||
      (entry.score === worst.score && compareSlotId(slotId(slot), slotId(worst)) > 0)
    ) {
      worst = slot;
    }
  }
  return dropped ?? ineligible ?? worst;
}

function findSlotHolding(
  slots: readonly PointSlot[],
  source: ScheduledLight,
): PointSlot | undefined {
  for (let i = 0; i < slots.length; i += 1) {
    if (slots[i]!.source === source) return slots[i]!;
  }
  return undefined;
}

function deactivatePointSlot(slot: PointSlot): void {
  slot.source = undefined;
  slot.power = 0;
  slot.score = Infinity;
  slot.light.intensity = 0;
  slot.light.color.setRGB(0, 0, 0);
  slot.light.distance = 0;
  slot.light.shadow.intensity = 0;
}

function setPointSource(slot: PointSlot, source: ScheduledLight, score: number) {
  const { light } = slot;
  const { data } = source;
  const radius = effectiveLightRadius(source);
  slot.source = source;
  slot.score = score;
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
  if (!source) {
    deactivatePointSlot(slot);
    return;
  }
  const { data } = source;
  const fade =
    distance === undefined
      ? 0
      : 1 - THREE.MathUtils.smoothstep(distance, LIGHT_FADE_START_M, LIGHT_ACTIVE_RANGE_M);
  const target = fade * (source.outdoor ? outdoorLevel : 1);
  slot.power += (target - slot.power) * blend;
  if (slot.power < 0.002 && target === 0) {
    deactivatePointSlot(slot);
    return;
  }
  const phase = elapsed * 3.3 + source.phase;
  const flicker = 1 + (data.flicker ?? 0) * (Math.sin(phase) * 0.7 + Math.sin(phase * 2.63) * 0.3);
  const gain = source.outdoor ? WORLD_ATMO_TUNING.outdoorLightGain : INTERIOR_INTENSITY_SCALE;
  slot.light.color.set(data.color);
  slot.light.intensity = data.intensity * gain * slot.power * flicker;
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
      clone.emissiveIntensity =
        stage === 'night' || stage === 'golden_hour' || stage === 'dawn' ? lamp[stage] : lamp.noon;
    },
    refs: 0,
  };
}

type WorldLightingOptions = NonNullable<AshfoxWorldLoadOptions['lighting']> & {
  readonly quality?: LookQualityTier;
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
  const count = Math.min(countBudget, index.totalLights());
  const requestedShadows = options?.shadowLights ?? spec.shadowedPointLights;
  const shadowBudget = Number.isFinite(requestedShadows)
    ? Math.max(0, Math.min(spec.shadowedPointLights, Math.floor(requestedShadows)))
    : spec.shadowedPointLights;
  const shadows = Math.min(count, shadowBudget, index.eligibleShadowLights());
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
    const slot = createPointSlot(group, i < shadows);
    if (slot.shadowSlot) pointShadows.registerSlot(slot.light);
    return slot;
  });
}

export function createWorldLighting(
  root: THREE.Object3D,
  state?: AshfoxWorldStateMeta,
  options?: WorldLightingOptions,
) {
  const index = binWorldLights(state);
  const group = new THREE.Group();
  group.name = 'ashfoxWorldLights';
  root.add(group);
  let activeQuality: LookQualityTier = options?.quality ?? 'balanced';
  let attachedScene: THREE.Scene | undefined;
  let { count, shadows, faceBudget } = resolveLightPoolBudget(index, state, options);
  let pointShadows = createWorldPointShadows(faceBudget);
  let slots = buildSlots(group, count, shadows, pointShadows);
  let selection = createLightSelectionScratch(count);
  const location = new THREE.Vector3();
  const ahead = new THREE.Vector3();
  const windows = new Map<THREE.Material, StagedMaterial>();
  const chunks = new Map<THREE.Object3D, Set<THREE.Material>>();
  let stage = state?.defaultStage ?? 'noon';
  const lightTime = new WorldFrameClock();
  let initial = true;
  const rebuildPool = (quality: LookQualityTier, scene?: THREE.Scene) => {
    const budget = resolveLightPoolBudget(index, state, { ...options, quality });
    activeQuality = quality;
    if (scene) attachedScene = scene;
    if (budget.count === count && budget.shadows === shadows && budget.faceBudget === faceBudget)
      return;
    pointShadows.dispose();
    for (const slot of slots) {
      slot.light.removeFromParent();
      slot.light.dispose();
    }
    ({ count, shadows, faceBudget } = budget);
    pointShadows = createWorldPointShadows(faceBudget);
    if (attachedScene) pointShadows.attach(attachedScene);
    slots = buildSlots(group, count, shadows, pointShadows);
    selection = createLightSelectionScratch(count);
    initial = true;
  };
  const clearSlots = () => {
    initial = true;
    for (const slot of slots) {
      pointShadows.replaceSource(slot.light);
      deactivatePointSlot(slot);
    }
  };
  const controller = {
    addInteriorLights(lights: Parameters<typeof index.addInteriorLights>[0]) {
      index.addInteriorLights(lights);
      rebuildPool(activeQuality);
    },
    hasBuildingLight: index.hasBuildingLight,
    forEachPointLight(visitor: (light: THREE.PointLight) => void): void {
      for (const slot of slots) {
        if (slot.source && slot.light.visible && slot.light.intensity > 0) visitor(slot.light);
      }
    },
    forEachHaloLight(visitor: (light: THREE.PointLight) => void): void {
      for (const { source, light } of slots) {
        if (source?.halo && light.visible && light.intensity > 0) visitor(light);
      }
    },
    attachPointShadows(scene: THREE.Scene) {
      attachedScene = scene;
      pointShadows.attach(scene);
    },
    renderPointShadows(...args: Parameters<typeof pointShadows.renderShadows>) {
      pointShadows.renderShadows(...args);
    },
    setQuality(quality: LookQualityTier, scene: THREE.Scene) {
      rebuildPool(quality, scene);
    },
    setStage(next: string) {
      stage = next;
      for (const window of windows.values()) window.apply(stage);
    },
    /** Start an independent still capture, with a fresh light-slot assignment. */
    reset() {
      lightTime.value = 0;
      clearSlots();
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
      const outdoor = outdoorLightLevel(stage, state?.urbanStageLighting);
      const nearby = rankNearbyLights(index, location, ahead, count, outdoor, selection);
      if (!nearby) return clearSlots();
      // Pass 1: retain/assign fixed shadow slots (indices 0..shadows-1) with ~20% score hysteresis.
      if (shadows > 0) {
        for (let i = 0; i < nearby.size; i += 1) {
          const entry = nearby.values[i]!;
          const source = entry.source;
          if (!isShadowEligible(source)) continue;
          const existing = findSlotHolding(slots, source);
          if (existing?.shadowSlot) {
            existing.score = entry.score;
            entry.shadowed = true;
            continue;
          }
          const targetSlot = findReclaimableShadowSlot(
            slots,
            shadows,
            nearby,
            entry.score,
            source.data.id,
          );
          if (!targetSlot) continue;
          const displaced = targetSlot.source;
          const displacedEntry =
            displaced && !isShadowEligible(displaced)
              ? findRankedLight(nearby, displaced)
              : undefined;
          const displacedPower = targetSlot.power;
          const prevPower = existing ? existing.power : 0;
          pointShadows.replaceSource(targetSlot.light);
          if (existing) {
            if (displacedEntry) {
              setPointSource(existing, displaced!, displacedEntry.score);
              existing.power = displacedPower;
            } else {
              deactivatePointSlot(existing);
            }
          } else if (displacedEntry) {
            const demoteSlot = findIdleSlot(slots, shadows, count, nearby);
            if (demoteSlot) {
              setPointSource(demoteSlot, displaced!, displacedEntry.score);
              demoteSlot.power = displacedPower;
            }
          }
          setPointSource(targetSlot, source, entry.score);
          targetSlot.power = prevPower;
          entry.shadowed = true;
        }
      }
      // Pass 2: assign remaining sources to non-shadow slots first, then idle or dropped shadow
      // slots with zero shadow contribution so shadow capability never hides a nearby light.
      for (let i = 0; i < nearby.size; i += 1) {
        const entry = nearby.values[i]!;
        const source = entry.source;
        const existing = findSlotHolding(slots, source);
        if (existing) {
          existing.score = entry.score;
          continue;
        }
        const targetSlot =
          findIdleSlot(slots, shadows, count, nearby) ?? findIdleSlot(slots, 0, shadows, nearby);
        if (!targetSlot) continue;
        if (targetSlot.shadowSlot) pointShadows.replaceSource(targetSlot.light);
        setPointSource(targetSlot, source, entry.score);
        targetSlot.power = 0;
      }
      const blend = initial ? 1 : 1 - Math.exp(-Math.max(0, dt) * 8);
      initial = false;
      pointShadows.advance();
      const elapsed = lightTime.value;
      for (let i = 0; i < slots.length; i += 1) {
        const slot = slots[i]!;
        const entry = findRankedLight(nearby, slot.source);
        updatePointSlot(slot, entry?.distance, outdoor, elapsed, blend);
        if (slot.shadowSlot) {
          pointShadows.select(slot.light, Boolean(slot.source && isShadowEligible(slot.source)));
        }
      }
    },
    bindWindows(part: THREE.Object3D, meshes?: readonly THREE.Mesh[]): () => void {
      if (chunks.has(part)) return () => controller.unbindWindows(part);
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
      for (const obj of meshes ?? collectRootMeshes(part)) {
        if (!(obj instanceof THREE.Mesh)) continue;
        obj.material = Array.isArray(obj.material) ? obj.material.map(bind) : bind(obj.material);
      }
      if (originals.size === 0) return NOOP_RELEASE;
      chunks.set(part, originals);
      return () => controller.unbindWindows(part);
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
