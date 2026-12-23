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

export interface RegionalActorDeps {
  readonly root: THREE.Group;
  readonly ground: RegionalGround;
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

export const createRegionalActors = (
  deps: RegionalActorDeps,
  header: RegionalHeader,
  models: ReadonlyMap<number, RegionalArchetypeModel>,
) => {
  const herds = new Map<number, Herd>();
  /** `null` for a home that nobody can stand on. */
  const walks = new Map<string, ReturnType<typeof planRegionalWalk> | null>();
  const matrix = new THREE.Matrix4();
  const turned = new THREE.Matrix4();
  const bm = header.blockMeters;
  let seconds = 0;

  const herdOf = (archetype: number): Herd => {
    let herd = herds.get(archetype);
    if (!herd) {
      const flocks = header.flights.filter((flight) => flight.archetype === archetype);
      herd = { placed: [], flocks, clips: [] };
      herds.set(archetype, herd);
    }
    return herd;
  };
  for (const { archetype } of header.flights) herdOf(archetype);

  const drop = (herd: Herd): void => {
    if (!herd.crowd) return;
    deps.removed(herd.crowd.root);
    herd.crowd.dispose();
    herd.crowd = undefined;
    herd.clips = [];
  };

  /** A crowd with room for the herd, made again only when it has outgrown the one it has. */
  const crowdOf = (archetype: number, herd: Herd): AshfoxCrowdHandle | undefined => {
    const asset = models.get(archetype)?.crowd;
    const count = herd.placed.length + herd.flocks.reduce((sum, flock) => sum + flock.count, 0);
    if (!asset || count === 0) return herd.crowd;
    if (herd.crowd && herd.crowd.capacity >= count) return herd.crowd;
    drop(herd);
    const crowd = createCrowdGroup(
      header.archetypes[archetype]!.id,
      { scene: asset.scene, animations: [] } as AshfoxTemplate,
      asset.meta,
      asset.words,
      THREE.MathUtils.ceilPowerOfTwo(count),
      deps.root,
    );
    for (const mesh of crowd.meshes) mesh.castShadow = mesh.receiveShadow = true;
    deps.added(crowd.root, crowd.meshes);
    herd.crowd = crowd;
    return crowd;
  };

  /** Whether the tiles a walk may cross are loaded: its square is far smaller than a tile. */
  const covered = ({ x, z }: RegionalPlacement): boolean => {
    const { radius } = REGIONAL_MOVEMENT;
    return [-radius, radius].every((dx) =>
      [-radius, radius].every(
        (dz) => deps.ground(Math.floor(x) + dx, Math.floor(z) + dz) !== undefined,
      ),
    );
  };

  /** Where a placed actor stands now; at home and idle while it has no walk. */
  const poseOf = (placement: RegionalPlacement, speed: number, dwell: number) => {
    const here = speed > 0 && covered(placement);
    let legs = walks.get(placement.id);
    if (here && legs === undefined) {
      legs = planRegionalWalk(deps.ground, placement) ?? null;
      walks.set(placement.id, legs);
    }
    if (!here || !legs) return { at: placement, walking: false };
    const pose = regionalPoseAt(legs, { speed: speed / bm, dwell }, seconds);
    const { x, z, tick: y, turn, walking } = pose;
    return { at: { ...placement, x, z, y, turn: walking ? turn : placement.turn }, walking };
  };

  const put = (herd: Herd, slot: number, clip: string, phase: number): void => {
    herd.crowd!.setMatrix(slot, matrix);
    if (herd.clips[slot] === clip) return;
    herd.clips[slot] = clip;
    herd.crowd!.play(slot, clip, { phase });
  };

  /** A member of a flock wheels round home inside the envelope that the flight declares. */
  const fly = (herd: Herd, slot: number, flock: RegionalFlight, member: number, speed: number) => {
    const share = lifeHash(flock.id, member * 3);
    const radius = flock.radius * bm * (0.55 + 0.45 * share);
    const way = lifeHash(flock.id, -1) < 0.5 ? -1 : 1;
    const angle = share * Math.PI * 2 + (seconds * way * speed) / Math.max(radius, 1);
    const wave = Math.sin(share * Math.PI * 2 + seconds * 0.5);
    matrix
      .makeRotationY(Math.atan2(-Math.sin(angle) * way, Math.cos(angle) * way))
      .setPosition(
        flock.home.x * bm + Math.cos(angle) * radius,
        (flock.altitude + wave * flock.extent.down) * 0.5 * bm,
        flock.home.z * bm + Math.sin(angle) * radius,
      );
    put(herd, slot, wave > 0 ? 'flap' : 'glide', share * 2);
  };

  return {
    /** The actors placed on what is shown now; the others stand as the tiles draw them. */
    place(placements: readonly RegionalPlacement[]): void {
      const found = new Map<number, RegionalPlacement[]>();
      for (const placement of placements) {
        if (!models.get(placement.archetype)?.crowd) continue;
        const list = found.get(placement.archetype) ?? [];
        list.push(placement);
        found.set(placement.archetype, list);
        herdOf(placement.archetype);
      }
      for (const [archetype, herd] of herds) herd.placed = found.get(archetype) ?? [];
    },
    update(dt: number, stage: string): void {
      if (dt > 0) seconds += dt;
      for (const [archetype, herd] of herds) {
        const crowd = crowdOf(archetype, herd);
        if (!crowd) continue;
        const design = header.archetypes[archetype]!;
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
          const { at, walking } = poseOf(placement, speed, dwell);
          matrix.copy(regionalPlacementMatrix(header, design, at, turned));
          put(herd, slot, walking ? 'walk' : 'idle', lifeHash(placement.id, 7) * 4);
          slot += 1;
        }
        for (const flock of herd.flocks) {
          for (let member = 0; member < flock.count; member += 1) {
            fly(herd, slot, flock, member, speed);
            slot += 1;
          }
        }
        crowd.setCount(slot);
        crowd.update(dt);
      }
    },
    /** Starts over, as an independent still picture does. */
    reset(): void {
      seconds = 0;
      for (const herd of herds.values()) herd.clips = [];
    },
    dispose(): void {
      for (const herd of herds.values()) drop(herd);
      herds.clear();
      walks.clear();
    },
  };
};
