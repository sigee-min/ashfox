import { WORLD_POINT_LIGHT } from '../../spec/lightFixtures';
import * as THREE from 'three';
import { WORLD_ATMO_TUNING } from '../../spec/atmo';
import { POINT_SHADOW_MAP_SIZE } from '../../spec/pointShadows';
import { LOOK_QUALITY_TIERS, type LookQualitySpec, type LookQualityTier } from '../../spec/look';
import { threeAdapter } from './adapter';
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

const LIGHT_FADE_START_M = 62;
const POINT_LIGHT_DECAY = 1.25;
const INTERIOR_INTENSITY_SCALE = 0.85;
const worldLights = new WeakMap<THREE.Object3D, ReturnType<typeof createWorldLighting>>();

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
  const index = binWorldLights(state);
  const group = new THREE.Group();
  group.name = 'ashfoxWorldLights';
  root.add(group);
  let { count, shadows, faceBudget } = resolveLightPoolBudget(state, options);
  let pointShadows = createWorldPointShadows(faceBudget);
  let slots = Array.from({ length: count }, () => createPointSlot(group));
  let selection = createLightSelectionScratch(count);
  const location = new THREE.Vector3();
  const ahead = new THREE.Vector3();
  const windows = new Map<THREE.Material, StagedMaterial>();
  const chunks = new Map<THREE.Object3D, Set<THREE.Material>>();
  let stage = state?.defaultStage ?? 'noon';
  const lightTime = new WorldFrameClock();
  let initial = true;
  const clearSlots = () => {
    initial = true;
    for (const slot of slots) {
      pointShadows.replaceSource(slot.light);
      slot.source = undefined;
      slot.power = 0;
      slot.light.visible = false;
      slot.light.intensity = 0;
      slot.light.castShadow = false;
    }
  };
  const controller = {
    addInteriorLights: index.addInteriorLights,
    hasBuildingLight: index.hasBuildingLight,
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
      const outdoor = outdoorLightLevel(stage, state?.atmosphereProfile);
      const nearby = rankNearbyLights(index, location, ahead, count, outdoor, selection);
      if (!nearby) return clearSlots();
      let shadowCount = 0;
      for (let i = 0; i < nearby.size; i += 1) {
        const entry = nearby.values[i]!;
        const source = entry.source;
        entry.shadowed =
          (source.data.shadow ?? WORLD_POINT_LIGHT.shadow) === true && shadowCount < shadows;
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
