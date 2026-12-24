/**
 * The insides of the buildings around the eye: the shell and the props of an archetype load when a
 * placement of it comes within reach, stay a little past it, and count against the budget the
 * tiles share.
 *
 * Owner: three/core. Guarantees: tiles never wait for an interior, the farthest give way to them,
 * and one that cannot be had is one event while the building keeps its outside.
 */
import * as THREE from 'three';

import type {
  RegionalHeader,
  RegionalPlacement,
  RegionalTileRecord,
} from '../../spec/regionalIndex';
import { insideKey, regionalPlacementMatrix, type createRegionalModels } from './regionalDraw';
import {
  REGIONAL_INTERIOR_HYSTERESIS_METERS,
  REGIONAL_INTERIOR_LOAD_METERS,
  type AshfoxTileEvent,
  type RegionalFurnished,
} from './regionalTypes';

/** The finest tiles that are shown, with what is placed on them. */
export type RegionalGround = readonly {
  readonly tile: RegionalTileRecord;
  readonly placements: readonly RegionalPlacement[];
}[];

export interface RegionalInteriorsDeps {
  readonly stream: {
    hold(bytes: number): boolean;
    free(bytes: number): void;
    squeezed(): boolean;
  };
  readonly models: Pick<
    ReturnType<typeof createRegionalModels>,
    'models' | 'errors' | 'loadInside' | 'drop'
  >;
  readonly draw: {
    furnish(spots: ReadonlyMap<number, readonly THREE.Matrix4[]>): void;
    forget(key: number): void;
  };
}

/** A placement within reach, nearest first. */
interface Near {
  readonly at: RegionalPlacement;
  readonly tile: RegionalTileRecord;
  readonly away: number;
}

export const createRegionalInteriors = (
  header: RegionalHeader,
  { stream, models, draw }: RegionalInteriorsDeps,
) => {
  const { blockMeters: bm } = header;
  const archetypes = header.archetypes as readonly RegionalFurnished[];
  /** Placements whose interior is held, by id. */
  const rooms = new Set<string>();
  /** Bytes taken for each model the rooms need, by model key. */
  const held = new Map<number, number>();
  /** Placements whose failure has been told, while they stay within reach. */
  const told = new Set<string>();
  const loading = new Set<Promise<void>>();
  const box = new THREE.Box3();
  const matrix = new THREE.Matrix4();
  let furnished = '';

  /** The shell and each prop model of an archetype, with the bytes of its files. */
  const partsOf = (archetype: number): Map<number, number> => {
    const bytes = (at: number, roles: readonly string[]) =>
      archetypes[at]!.files.filter(({ role }) => roles.includes(role)).reduce(
        (sum, file) => sum + file.bytes,
        0,
      );
    const parts = new Map([[insideKey(archetype), bytes(archetype, ['interior.glb'])]]);
    for (const { archetype: prop } of archetypes[archetype]!.interior!.props) {
      const maps = (archetypes[prop]!.maps ?? []).flatMap(({ base, mr, normal }) => [
        base,
        mr,
        normal,
      ]);
      parts.set(
        prop,
        maps.reduce((sum, file) => sum + (file?.bytes ?? 0), bytes(prop, ['exterior.glb'])),
      );
    }
    return parts;
  };

  const nearOf = (ground: RegionalGround, eye: THREE.Vector3): Near[] => {
    const near: Near[] = [];
    for (const { tile, placements } of ground) {
      for (const at of placements) {
        const archetype = archetypes[at.archetype]!;
        if (!archetype.interior) continue;
        const [x, z] = archetype.pivot;
        const { min, max } = archetype.bounds;
        box.min.set(x + min[0], min[1], z + min[2]).multiplyScalar(bm);
        box.max.set(x + max[0], max[1], z + max[2]).multiplyScalar(bm);
        const away = box
          .applyMatrix4(regionalPlacementMatrix(header, archetype, at, matrix))
          .distanceToPoint(eye);
        const past = rooms.has(at.id) ? REGIONAL_INTERIOR_HYSTERESIS_METERS : 0;
        if (away <= REGIONAL_INTERIOR_LOAD_METERS + past) near.push({ at, tile, away });
      }
    }
    return near.sort((a, b) => a.away - b.away);
  };

  /** Gives back the models no room needs. */
  const releaseUnused = (near: readonly Near[]): void => {
    const needed = new Set(
      near
        .filter(({ at }) => rooms.has(at.id))
        .flatMap(({ at }) => [...partsOf(at.archetype).keys()]),
    );
    for (const [key, bytes] of held) {
      if (needed.has(key)) continue;
      held.delete(key);
      stream.free(bytes);
      if (models.drop(key)) draw.forget(key);
    }
  };

  /** Whether the room of a placement fits, taking its models if so. */
  const enter = (archetype: number): boolean => {
    const wanted = [...partsOf(archetype)].filter(([key]) => !held.has(key));
    if (!stream.hold(wanted.reduce((sum, [, bytes]) => sum + bytes, 0))) return false;
    for (const [key, bytes] of wanted) {
      held.set(key, bytes);
      const load = models.loadInside(key).finally(() => loading.delete(load));
      loading.add(load);
    }
    return true;
  };

  /** Where the shell and the props of the rooms stand, once all of a room has arrived. */
  const furnish = (near: readonly Near[]): void => {
    const ready = near.filter(
      ({ at }) =>
        rooms.has(at.id) &&
        [...partsOf(at.archetype).keys()].every(
          (key) => models.models.has(key) || models.errors.has(key),
        ),
    );
    const stated = ready
      .map(({ at }) => at.id)
      .sort()
      .join();
    if (stated === furnished) return;
    furnished = stated;
    const spots = new Map<number, THREE.Matrix4[]>();
    const stand = (key: number, spot: THREE.Matrix4) => {
      const list = spots.get(key);
      if (list) list.push(spot);
      else spots.set(key, [spot]);
    };
    for (const { at } of ready) {
      const building = archetypes[at.archetype]!;
      const shell = regionalPlacementMatrix(header, building, at, new THREE.Matrix4());
      stand(insideKey(at.archetype), shell);
      for (const { archetype, position, rotation } of building.interior!.props) {
        const [px, pz] = archetypes[archetype]!.pivot;
        const spot = new THREE.Matrix4()
          .makeRotationY(THREE.MathUtils.degToRad(rotation))
          .setPosition(
            (building.pivot[0] + position[0]) * bm,
            position[1] * bm,
            (building.pivot[1] + position[2]) * bm,
          )
          .multiply(matrix.makeTranslation(-px * bm, 0, -pz * bm))
          .premultiply(shell);
        stand(archetype, spot);
      }
    }
    draw.furnish(spots);
  };

  return {
    /** Follows the eye, in the frame of the world root; failures join `events`. */
    update(ground: RegionalGround, eye: THREE.Vector3, events: AshfoxTileEvent[]): void {
      const near = nearOf(ground, eye);
      const within = new Set(near.map(({ at }) => at.id));
      for (const id of rooms) if (!within.has(id)) rooms.delete(id);
      for (const id of told) if (!within.has(id)) told.delete(id);
      releaseUnused(near);
      for (let last = near.length - 1; last >= 0 && stream.squeezed(); last -= 1) {
        if (rooms.delete(near[last]!.at.id)) releaseUnused(near);
      }
      const tell = ({ at, tile }: Near, why: string) => {
        if (told.has(at.id)) return;
        told.add(at.id);
        events.push({ type: 'failed', tile, reason: `interior of ${at.id}: ${why}` });
      };
      for (const room of near) {
        const { id, archetype } = room.at;
        if (!rooms.has(id)) {
          if (enter(archetype)) rooms.add(id);
          else tell(room, 'the memory budget has no room for it');
        }
        if (!rooms.has(id)) continue;
        for (const key of partsOf(archetype).keys()) {
          const why = models.errors.get(key);
          if (why !== undefined) tell(room, why);
        }
      }
      furnish(near);
    },
    /** Resolves once what is loading has arrived; `null` when nothing is. */
    loading: (): Promise<unknown> | null => (loading.size > 0 ? Promise.all(loading) : null),
  };
};
