/**
 * Who moves in a regional world: the residents and animals placed on the shown tiles, each walking
 * its loop from home by the shared rule, and the flocks of the header.
 *
 * Owner: three/core. Where an actor stands follows from its id, the loaded ground and the time, so
 * a tile may leave and return without a second actor and a still picture starts over.
 */
import * as THREE from 'three';

import type { RegionalFlight, RegionalHeader, RegionalPlacement } from '../../spec/regionalIndex';
import {
  planRegionalWalk,
  REGIONAL_MOVEMENT,
  regionalPoseAt,
  type RegionalGround,
} from '../../spec/regionalMovement';
import type { AshfoxTemplate } from './assets';
import { createCrowdGroup } from './crowd';
import { regionalPlacementMatrix, type RegionalArchetypeModel } from './regionalDraw';
import type { AshfoxCrowdHandle } from './types';
import { lifeHash } from './worldLifeWalk';
import {
  prepareDynamicLifeWetExposure,
  syncDynamicLifeWetExposure,
  type WorldWetExposureQuery,
} from './worldWetExposure';

interface RegionalActorDeps {
  readonly root: THREE.Group;
  readonly ground: RegionalGround;
  /** How open to the sky a point is, so that whoever stands under a roof stays dry. */
  readonly exposure: WorldWetExposureQuery;
  /** Lets the atmosphere and the shadows take the meshes of a new crowd. */
  readonly added: (holder: THREE.Object3D, meshes: readonly THREE.Mesh[]) => void;
  readonly removed: (holder: THREE.Object3D) => void;
}

interface Herd {
  crowd?: AshfoxCrowdHandle;
  placed: readonly RegionalPlacement[];
  readonly flocks: readonly RegionalFlight[];
  /** The clip each slot plays. */
  clips: string[];
}

/** Whether the tiles a walk may cross are loaded: its square is far smaller than a tile. */
const covered = (ground: RegionalGround, { x, z }: RegionalPlacement): boolean => {
  const { radius } = REGIONAL_MOVEMENT;
  return [-radius, radius].every((dx) =>
    [-radius, radius].every((dz) => ground(Math.floor(x) + dx, Math.floor(z) + dz) !== undefined),
  );
};

class RegionalActors {
  private readonly herds = new Map<number, Herd>();
  /** `null` for a home that nobody can stand on. */
  private readonly walks = new Map<string, ReturnType<typeof planRegionalWalk> | null>();
  private readonly matrix = new THREE.Matrix4();
  private readonly turned = new THREE.Matrix4();
  private seconds = 0;

  constructor(
    private readonly deps: RegionalActorDeps,
    private readonly header: RegionalHeader,
    private readonly models: ReadonlyMap<number, RegionalArchetypeModel>,
  ) {
    for (const { archetype } of header.flights) this.herdOf(archetype);
  }

  /** The actors placed on what is shown now; the others stand as the tiles draw them. */
  place(placements: readonly RegionalPlacement[]): void {
    const found = new Map<number, RegionalPlacement[]>();
    for (const placement of placements) {
      if (!this.models.get(placement.archetype)?.crowd) continue;
      const list = found.get(placement.archetype) ?? [];
      list.push(placement);
      found.set(placement.archetype, list);
      this.herdOf(placement.archetype);
    }
    for (const [archetype, herd] of this.herds) herd.placed = found.get(archetype) ?? [];
  }

  update(dt: number, stage: string): void {
    if (dt > 0) this.seconds += dt;
    for (const [archetype, herd] of this.herds) {
      const crowd = this.crowdOf(archetype, herd);
      if (!crowd) continue;
      this.move(archetype, herd, stage);
      crowd.update(dt);
      syncDynamicLifeWetExposure(crowd.root, this.deps.exposure);
    }
  }

  /** Starts over, as an independent still picture does. */
  reset(): void {
    this.seconds = 0;
    for (const herd of this.herds.values()) herd.clips = [];
  }

  dispose(): void {
    for (const herd of this.herds.values()) this.drop(herd);
    this.herds.clear();
    this.walks.clear();
  }

  private herdOf(archetype: number): Herd {
    let herd = this.herds.get(archetype);
    if (!herd) {
      const flocks = this.header.flights.filter((flight) => flight.archetype === archetype);
      herd = { placed: [], flocks, clips: [] };
      this.herds.set(archetype, herd);
    }
    return herd;
  }

  private drop(herd: Herd): void {
    if (!herd.crowd) return;
    this.deps.removed(herd.crowd.root);
    herd.crowd.dispose();
    herd.crowd = undefined;
    herd.clips = [];
  }

  /** A crowd with room for the herd, made again only when it has outgrown the one it has. */
  private crowdOf(archetype: number, herd: Herd): AshfoxCrowdHandle | undefined {
    const asset = this.models.get(archetype)?.crowd;
    const count = herd.placed.length + herd.flocks.reduce((sum, flock) => sum + flock.count, 0);
    if (!asset || count === 0) return herd.crowd;
    if (herd.crowd && herd.crowd.capacity >= count) return herd.crowd;
    this.drop(herd);
    const actions = this.header.archetypes[archetype]!.behaviour?.actions as Record<string, string>;
    for (const [action, id] of Object.entries(actions)) {
      if (asset.meta.clips[action]?.clipId !== id)
        throw new Error('Incorrect BAT binding for ' + action);
    }
    const crowd = createCrowdGroup(
      this.header.archetypes[archetype]!.id,
      { scene: asset.scene, animations: [] } as AshfoxTemplate,
      asset.meta,
      asset.words,
      THREE.MathUtils.ceilPowerOfTwo(count),
      this.deps.root,
    );
    for (const mesh of crowd.meshes) mesh.castShadow = mesh.receiveShadow = true;
    prepareDynamicLifeWetExposure(crowd.root);
    this.deps.added(crowd.root, crowd.meshes);
    herd.crowd = crowd;
    return crowd;
  }

  /** Puts everyone of a herd where they are now. */
  private move(archetype: number, herd: Herd, stage: string): void {
    const design = this.header.archetypes[archetype]!;
    const {
      speed = 0,
      dwell = 0,
      daylight = false,
    } = (design.behaviour ?? {}) as {
      readonly speed?: number;
      readonly dwell?: number;
      readonly daylight?: boolean;
    };
    let slot = 0;
    for (const placement of daylight && stage === 'night' ? [] : herd.placed) {
      const { at, action } = this.poseOf(
        placement,
        speed,
        dwell,
        design.behaviour?.actor === 'animal',
      );
      this.matrix.copy(regionalPlacementMatrix(this.header, design, at, this.turned));
      this.put(herd, slot, action, lifeHash(placement.id, 7) * 4);
      slot += 1;
    }
    for (const flock of herd.flocks) {
      for (let member = 0; member < flock.count; member += 1) {
        this.fly(herd, slot, flock, member, speed);
        slot += 1;
      }
    }
    herd.crowd!.setCount(slot);
  }

  /** Where a placed actor stands now; at home and idle while it has no walk. */
  private poseOf(placement: RegionalPlacement, speed: number, dwell: number, animal: boolean) {
    const here = speed > 0 && covered(this.deps.ground, placement);
    let legs = this.walks.get(placement.id);
    if (here && legs === undefined) {
      legs = planRegionalWalk(this.deps.ground, placement) ?? null;
      this.walks.set(placement.id, legs);
    }
    if (!here || !legs) return { at: placement, action: 'idle' };
    const pace = { speed: speed / this.header.blockMeters, dwell };
    const { x, z, tick: y, turn, walking } = regionalPoseAt(legs, pace, this.seconds);
    return {
      at: { ...placement, x, z, y, turn: walking ? turn : placement.turn },
      action: walking ? 'walk' : animal && dwell > 0 ? 'feed' : 'idle',
    };
  }

  private put(herd: Herd, slot: number, clip: string, phase: number): void {
    herd.crowd!.setMatrix(slot, this.matrix);
    if (herd.clips[slot] === clip) return;
    herd.clips[slot] = clip;
    if (!herd.crowd!.play(slot, clip, { phase })) throw new Error('Missing crowd action ' + clip);
  }

  /** A member of a flock wheels round home inside the envelope that the flight declares. */
  private fly(herd: Herd, slot: number, flock: RegionalFlight, member: number, speed: number) {
    const bm = this.header.blockMeters;
    const share = lifeHash(flock.id, member * 3);
    const radius = flock.radius * bm * (0.55 + 0.45 * share);
    const way = lifeHash(flock.id, -1) < 0.5 ? -1 : 1;
    const angle = share * Math.PI * 2 + (this.seconds * way * speed) / Math.max(radius, 1);
    const wave = Math.sin(share * Math.PI * 2 + this.seconds * 0.5);
    this.matrix
      .makeRotationY(Math.atan2(-Math.sin(angle) * way, Math.cos(angle) * way))
      .setPosition(
        flock.home.x * bm + Math.cos(angle) * radius,
        (flock.altitude + wave * flock.extent.down) * 0.5 * bm,
        flock.home.z * bm + Math.sin(angle) * radius,
      );
    this.put(herd, slot, wave > 0 ? 'flap' : 'glide', share * 2);
  }
}

export const createRegionalActors = (
  deps: RegionalActorDeps,
  header: RegionalHeader,
  models: ReadonlyMap<number, RegionalArchetypeModel>,
) => new RegionalActors(deps, header, models);
