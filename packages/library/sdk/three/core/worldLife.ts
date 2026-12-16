import * as THREE from 'three';
import { LifeCast } from './worldLifeCast';
import { LifeNpcs, type AshfoxWorldNpcKit } from './worldLifeNpcs';
import {
  LifeWalker,
  type AshfoxWorldLifeAgent,
  type AshfoxWorldLifeLoop,
  type LifeFrame,
  type LifeGroundPoint,
  type LifeVector,
} from './worldLifeWalk';
import { LifeVehicles, type AshfoxWorldVehicleLoop } from './worldVehicles';
import {
  createWorldParticlesController,
  type AshfoxWorldParticlesController,
  type WorldParticleBudget,
} from './worldParticles';
import type { WorldAmbientPresetMap } from '../../spec/ambient';
import type { LookQualityTier } from '../../spec/look';
import { type WorldAmbientEmitter } from '../../spec/worldManifest';

export interface AshfoxWorldBirdFlock {
  readonly model: string;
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
    readonly carry: 'none' | 'night' | 'dusk';
    readonly speedMps: number;
    /** Resolved humanoid model, listed in `residentModels`. */
    readonly model: string;
    readonly loops: readonly AshfoxWorldLifeLoop[];
  }[];
  /** Sorted unique archetypes the residents use; each ships `npcs/<archetype>.*` sidecars. */
  readonly residentModels: readonly string[];
  readonly animals: readonly {
    readonly id: string;
    readonly species: string;
    readonly scale: number;
    readonly feed: string;
    readonly speedMps: number;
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
   * draws residents, livestock, birds or traffic; the controller owns it from here and releases it on `dispose()`.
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

const LIFE_CALM: LifeGroundPoint = { x: 0.7, z: 0.3 };

/** Residents render only as loaded showcase archetypes; a world with residents and no kit fails. */
function createLifeNpcs(
  residents: readonly {
    readonly walker: LifeWalker;
    readonly archetype: string;
    readonly carry: 'none' | 'night' | 'dusk';
  }[],
  kit: AshfoxWorldNpcKit | undefined,
): LifeNpcs | undefined {
  if (residents.length === 0) return undefined;
  if (!kit) throw new Error('Ashfox world life has residents but no loaded NPC archetypes');
  return new LifeNpcs(residents, kit);
}

/**
 * Brings a world's `worldState.life` to life under `root`: stateless GPU ambient particles,
 * circling birds, and residents and animals walking their compiled routes.
 */
export function createWorldLifeController(
  root: THREE.Object3D,
  life: AshfoxWorldLifeMeta | undefined,
  options: AshfoxWorldLifeOptions = {},
): AshfoxWorldLifeController {
  const { proxies = true, viewRadius = 140, quality } = options;
  const group = new THREE.Group();
  group.name = 'ashfoxWorldLife';
  let agents: LifeWalker[];
  let npcs: LifeNpcs | undefined;
  let kit = options.npcs;
  let cast: LifeCast | undefined;
  let vehicles: LifeVehicles | undefined;
  let particles: AshfoxWorldParticlesController | undefined;
  const dispose = (): void => {
    particles?.dispose();
    cast?.dispose();
    npcs?.dispose();
    vehicles?.dispose();
    kit?.release();
    kit = undefined;
    group.removeFromParent();
    group.clear();
  };
  try {
    const residents = (life?.residents ?? []).map((r) => ({
      walker: new LifeWalker(r.id, r.trade, r.loops, r.speedMps),
      archetype: r.model,
      carry: r.carry,
    }));
    const animals = (life?.animals ?? []).map(
      (a) => new LifeWalker(a.id, a.species, a.loops, a.speedMps),
    );
    agents = [...residents.map((r) => r.walker), ...animals];
    npcs = proxies ? createLifeNpcs(residents, kit) : undefined;
    if (!proxies) {
      kit?.release();
      kit = undefined;
    }
    const emitters = life?.ambientEmitters ?? [];
    if (emitters.length) {
      particles = createWorldParticlesController(group, emitters, {
        ...(quality ? { quality } : {}),
        ...(options.particleBudget ? { particleBudget: options.particleBudget } : {}),
        ...(life?.ambientPresets ? { presets: life.ambientPresets } : {}),
      });
    }
    if (proxies && life) {
      if (animals.length || life.flocks.length) cast = new LifeCast(animals, life, kit, group);
      if (life.vehicles?.length) vehicles = new LifeVehicles(life.vehicles, kit);
      for (const mesh of vehicles?.meshes ?? []) group.add(mesh);
    }
    if (npcs) group.add(npcs.group);
    root.add(group);
  } catch (err) {
    dispose();
    throw err;
  }
  return lifePlayback(group, agents, particles, cast, npcs, vehicles, viewRadius, dispose);
}

function lifePlayback(
  group: THREE.Group,
  agents: readonly LifeWalker[],
  particles: AshfoxWorldParticlesController | undefined,
  cast: LifeCast | undefined,
  npcs: LifeNpcs | undefined,
  vehicles: LifeVehicles | undefined,
  viewRadius: number,
  dispose: () => void,
): AshfoxWorldLifeController {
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
      particles?.update(step, timeStage, wind, viewer, camera, skyColor, weather);
      for (let i = 0; i < agents.length; i += 1) agents[i]!.step(frame);
      const lanternLevel = timeStage === 'night' ? 1 : timeStage === 'golden_hour' ? 0.65 : 0;
      cast?.draw(step, timeStage, viewer, viewRadius, wind);
      npcs?.draw(step, viewer, viewRadius, lanternLevel);
      vehicles?.draw(step, timeStage, viewer, viewRadius, lanternLevel);
      frame.snap = false;
    },
    reset() {
      if (isDisposed) return;
      for (let i = 0; i < agents.length; i += 1) agents[i]!.reset();
      vehicles?.reset();
      cast?.reset();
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
