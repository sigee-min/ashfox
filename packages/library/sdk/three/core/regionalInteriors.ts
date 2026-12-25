/**
 * The insides of the buildings around the eye: the shell and the props of an archetype load when a
 * placement of it comes within reach, stay a little past it, and count against the budget the
 * tiles share.
 *
 * Owner: three/core. Guarantees: tiles never wait for an interior, the farthest give way to them,
 * and one that cannot be had is one event while the building keeps its outside.
 */
import * as THREE from 'three';

import {
  REGIONAL_INTERIOR_HYSTERESIS_METERS,
  REGIONAL_INTERIOR_LOAD_METERS,
  type RegionalHeader,
  type RegionalPlacement,
  type RegionalTileRecord,
} from '../../spec/regionalIndex';
import { insideKey, regionalPlacementMatrix, type createRegionalModels } from './regionalDraw';
import type { AshfoxTileEvent } from './regionalTypes';

/** The shown tiles, with the placements each has. */
type RegionalShown = readonly {
  readonly tile: RegionalTileRecord;
  readonly placements: readonly RegionalPlacement[];
}[];

interface RegionalInteriorsDeps {
  readonly stream: {
    hold(bytes: number, distance: number): boolean;
    free(bytes: number): void;
    squeezed(distance: number): boolean;
  };
  readonly models: Pick<
    ReturnType<typeof createRegionalModels>,
    'models' | 'errors' | 'loadInside' | 'drop'
  >;
  readonly draw: {
    furnish(
      spots: ReadonlyMap<number, readonly THREE.Matrix4[]>,
      standing: ReadonlySet<string>,
    ): void;
    forget(key: number): void;
  };
}

/** A placement within reach, nearest first. */
interface Near {
  readonly at: RegionalPlacement;
  readonly tile: RegionalTileRecord;
  readonly away: number;
}

type Archetypes = RegionalHeader['archetypes'];

/** The shell and each prop model of an archetype, with the bytes of its files. */
const partsOf = (archetypes: Archetypes, archetype: number): Map<number, number> => {
  const bytes = (at: number, roles: readonly string[]) =>
    archetypes[at]!.files.filter(({ role }) => roles.includes(role)).reduce(
      (sum, file) => sum + file.bytes,
      0,
    );
  const parts = new Map<number, number>();
  const { shell, props } = archetypes[archetype]!.interior!;
  if (shell) parts.set(insideKey(archetype), bytes(archetype, ['interior.glb']));
  for (const { archetype: prop } of props) {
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

/** What is near: a held room is kept a little past the reach that loads one. */
const createReach = (header: RegionalHeader, rooms: ReadonlySet<string>) => {
  const { blockMeters: bm } = header;
  const archetypes = header.archetypes;
  const box = new THREE.Box3();
  const matrix = new THREE.Matrix4();
  const awayFrom = (at: RegionalPlacement, eye: THREE.Vector3): number => {
    const archetype = archetypes[at.archetype]!;
    const [x, z] = archetype.pivot;
    const { min, max } = archetype.bounds;
    box.min.set(x + min[0], min[1], z + min[2]).multiplyScalar(bm);
    box.max.set(x + max[0], max[1], z + max[2]).multiplyScalar(bm);
    return box
      .applyMatrix4(regionalPlacementMatrix(header, archetype, at, matrix))
      .distanceToPoint(eye);
  };
  return (ground: RegionalShown, eye: THREE.Vector3): Near[] => {
    const near: Near[] = [];
    for (const { tile, placements } of ground) {
      for (const at of placements) {
        const inside = archetypes[at.archetype]!.interior;
        if (!inside?.shell && !inside?.props.length) continue;
        const away = awayFrom(at, eye);
        const past = rooms.has(at.id) ? REGIONAL_INTERIOR_HYSTERESIS_METERS : 0;
        if (away <= REGIONAL_INTERIOR_LOAD_METERS + past) near.push({ at, tile, away });
      }
    }
    return near.sort((a, b) => a.away - b.away);
  };
};

/** Where the shell and the props of each room stand. */
const spotsOf = (header: RegionalHeader, rooms: readonly Near[]) => {
  const { blockMeters: bm } = header;
  const archetypes = header.archetypes;
  const matrix = new THREE.Matrix4();
  const spots = new Map<number, THREE.Matrix4[]>();
  const stand = (key: number, spot: THREE.Matrix4) => {
    const list = spots.get(key);
    if (list) list.push(spot);
    else spots.set(key, [spot]);
  };
  for (const { at } of rooms) {
    const building = archetypes[at.archetype]!;
    const shell = regionalPlacementMatrix(header, building, at, new THREE.Matrix4());
    if (building.interior!.shell) stand(insideKey(at.archetype), shell);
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
  return spots;
};

/** The models the rooms hold: loaded once, counted against the budget, given back together. */
const createHeldModels = (
  archetypes: Archetypes,
  { stream, models, draw }: RegionalInteriorsDeps,
) => {
  /** Bytes taken for each model the rooms need, by model key. */
  const held = new Map<number, number>();
  const loading = new Set<Promise<void>>();
  const keysOf = (archetype: number) => [...partsOf(archetypes, archetype).keys()];
  return {
    keysOf,
    /** Whether every part of a room has arrived. */
    arrived: (archetype: number): boolean =>
      keysOf(archetype).every((key) => models.models.has(key)),
    /** Whether the room of a placement fits, taking its models if so. */
    enter(archetype: number, distance: number): boolean {
      const wanted = [...partsOf(archetypes, archetype)].filter(([key]) => !held.has(key));
      if (
        !stream.hold(
          wanted.reduce((sum, [, bytes]) => sum + bytes, 0),
          distance,
        )
      )
        return false;
      for (const [key, bytes] of wanted) {
        held.set(key, bytes);
        const load = models.loadInside(key).finally(() => loading.delete(load));
        loading.add(load);
      }
      return true;
    },
    /** Gives back the models none of these archetypes needs. */
    keep(used: readonly number[]): void {
      const needed = new Set(used.flatMap(keysOf));
      for (const [key, bytes] of held) {
        if (needed.has(key)) continue;
        held.delete(key);
        stream.free(bytes);
        if (models.drop(key)) draw.forget(key);
      }
    },
    loading: (): Promise<unknown> | null => (loading.size > 0 ? Promise.all(loading) : null),
  };
};

/** Tells what keeps a room from being had, once while it stays within reach. */
const createReports = () => {
  const issues = new Map<string, { reason: string; retry: boolean }>();
  return {
    issues,
    tell({ at, tile }: Near, why: string, events: AshfoxTileEvent[], retry = false): void {
      const reason = `interior of ${at.id}: ${why}`;
      if (issues.get(at.id)?.reason === reason) return;
      issues.set(at.id, { reason, retry });
      events.push({ type: 'failed', tile, reason });
    },
    keep(within: ReadonlySet<string>): void {
      for (const id of issues.keys()) if (!within.has(id)) issues.delete(id);
    },
  };
};

/**
 * Furnishes the rooms that have arrived, when they are others than before. A room whose own file
 * cannot be had does not stand: its building keeps the backings of its windows.
 */
type BindRooms = (placements: readonly RegionalPlacement[]) => boolean;
const createStanding = (header: RegionalHeader, { draw }: RegionalInteriorsDeps) => {
  let furnished = '';
  return (ready: readonly Near[], bind?: BindRooms) => {
    const stated = ready
      .map(({ at }) => at.id)
      .sort()
      .join();
    if (stated === furnished || (bind && !bind(ready.map(({ at }) => at)))) return;
    furnished = stated;
    draw.furnish(spotsOf(header, ready), new Set(ready.map(({ at }) => at.id)));
  };
};

// The closest room follows the ground underfoot. The others compete by distance.
const priority = (near: readonly Near[], room: Near) => (room === near[0] ? 0 : room.away);

const createReservations = (
  stream: RegionalInteriorsDeps['stream'],
  held: ReturnType<typeof createHeldModels>,
  rooms: Set<string>,
  reports: ReturnType<typeof createReports>,
) => {
  const releaseUnused = (near: readonly Near[]): void =>
    held.keep(near.filter(({ at }) => rooms.has(at.id)).map(({ at }) => at.archetype));

  /** Leaves the rooms out of reach, then the farthest ones while the tiles lack room. */
  const giveWay = (near: readonly Near[]): void => {
    const within = new Set(near.map(({ at }) => at.id));
    for (const id of rooms) if (!within.has(id)) rooms.delete(id);
    reports.keep(within);
    releaseUnused(near);
    for (let last = near.length - 1; last >= 0; last -= 1) {
      const room = near[last]!;
      if (!rooms.has(room.at.id)) continue;
      if (!stream.squeezed(priority(near, room))) break;
      rooms.delete(room.at.id);
      releaseUnused(near);
    }
  };

  /** A newly reached room takes precedence over farther rooms still held. */
  const enter = (room: Near, near: readonly Near[]) => {
    const distance = priority(near, room);
    for (let last = near.length - 1; !held.enter(room.at.archetype, distance); last -= 1) {
      const far = near[last]!;
      if (priority(near, far) <= distance) return false;
      if (rooms.delete(far.at.id)) releaseUnused(near);
    }
    rooms.add(room.at.id);
    return true;
  };
  return { giveWay, enter, releaseUnused };
};

export const createRegionalInteriors = (header: RegionalHeader, deps: RegionalInteriorsDeps) => {
  const { stream, models } = deps;
  /** Placements whose interior is held, by id. */
  const rooms = new Set<string>();
  const nearOf = createReach(header, rooms);
  const held = createHeldModels(header.archetypes, deps);
  const reports = createReports();
  const stand = createStanding(header, deps);

  const { giveWay, enter, releaseUnused } = createReservations(stream, held, rooms, reports);

  /** Takes the room of a placement if it fits, and tells what keeps it from being had. */
  const take = (room: Near, near: readonly Near[], events: AshfoxTileEvent[]): void => {
    const { id, archetype } = room.at;
    if (reports.issues.get(id)?.retry === false) return;
    if (!rooms.has(id) && !enter(room, near))
      return reports.tell(room, 'the memory budget has no room for it', events, true);
    reports.issues.delete(id);
    for (const key of held.keysOf(archetype)) {
      const why = models.errors.get(key);
      if (why !== undefined) {
        rooms.delete(id);
        return reports.tell(room, String(why), events);
      }
    }
  };

  return {
    /** Follows the eye, in the frame of the world root; failures join `events`. */
    update(ground: RegionalShown, eye: THREE.Vector3, events: AshfoxTileEvent[], bind?: BindRooms) {
      const near = nearOf(ground, eye);
      giveWay(near);
      for (const room of near) take(room, near, events);
      if (reports.issues.size) releaseUnused(near);
      stand(
        near.filter(({ at }) => rooms.has(at.id) && held.arrived(at.archetype)),
        bind,
      );
    },
    /** Resolves once what is loading has arrived; `null` when nothing is. */
    loading: held.loading,
    issues: reports.issues,
  };
};
