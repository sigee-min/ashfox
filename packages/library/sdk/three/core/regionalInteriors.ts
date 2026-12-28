/**
 * The insides of the buildings around the eye: the props of an archetype load when a
 * placement of it comes within reach, stay a little past it, and count against the budget the
 * tiles share.
 *
 * Owner: three/core. Guarantees: coverage comes first, then rooms nearest first,
 * and one that cannot be had is one event while the building keeps its outside.
 */
import * as THREE from 'three';
import type {RegionalBlockBatches} from './voxel/load';

import {
  REGIONAL_INTERIOR_HYSTERESIS_METERS,
  REGIONAL_INTERIOR_LOAD_METERS,
  type RegionalArchetype,
  type RegionalHeader,
  type RegionalPlacement,
  type RegionalTileRecord,
} from '../../spec/regionalIndex';
import { casterSpot } from './regionalCasters';
import { regionalPlacementMatrix, type createRegionalModels } from './regionalDraw';
import type { AshfoxTileEvent } from './regionalTypes';

/** The shown tiles, with the placements each has. */
type RegionalShown = readonly {
  readonly tile: RegionalTileRecord;
  readonly placements: readonly RegionalPlacement[];
}[];

interface RegionalInteriorsDeps {
  batches():RegionalBlockBatches;
  readonly stream: {
    roomBytes(): number;
    hold(bytes: number): boolean | 'pending';
    free(bytes: number): void;
  };
  readonly models: Pick<
    ReturnType<typeof createRegionalModels>,
    'models' | 'errors' | 'loadInside' | 'drop'
  >;
  readonly draw: {
    furnish(
      spots: ReadonlyMap<number, readonly number[]>,
      standing: ReadonlySet<string>,
    ): void;
    cover(opacity: ReadonlyMap<string, number>): void;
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

/** Each prop model of an archetype, with the bytes of its files. */
const partsOf = (archetypes: Archetypes, archetype: number): Map<number, number> => {
  const bytes = (at: number, roles: readonly string[]) =>
    archetypes[at]!.files.filter(({ role }) => roles.includes(role)).reduce(
      (sum, file) => sum + file.bytes,
      0,
    );
  const parts = new Map<number, number>();
  const { props } = archetypes[archetype]!.interior!;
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
const createReach = (
  header: RegionalHeader,
  rooms: ReadonlySet<string>,
  reports: ReturnType<typeof createReports>,
) => {
  const { blockMeters: bm } = header;
  const box = new THREE.Box3();
  const matrix = new THREE.Matrix4();
  const awayFrom = (at: RegionalPlacement, eye: THREE.Vector3): number => {
    const archetype = header.archetypes[at.archetype]!;
    const [x, z] = archetype.pivot;
    const { min, max } = archetype.bounds;
    box.min.set(x + min[0], min[1], z + min[2]).multiplyScalar(bm);
    box.max.set(x + max[0], max[1], z + max[2]).multiplyScalar(bm);
    return box
      .applyMatrix4(regionalPlacementMatrix(header, { pivot: archetype.pivot }, at, matrix))
      .distanceToPoint(eye);
  };
  return (ground: RegionalShown, eye: THREE.Vector3, events: AshfoxTileEvent[]): Near[] => {
    const near: Near[] = [];
    for (const { tile, placements } of ground) {
      for (const at of placements) {
        const inside = header.archetypes[at.archetype]!.interior;
        if (!inside || !reports.available(at, tile, events)) continue;
        if (!inside.rooms.length && !inside.shell && !inside.props.length) continue;
        const away = awayFrom(at, eye);
        const past = rooms.has(at.id) ? REGIONAL_INTERIOR_HYSTERESIS_METERS : 0;
        if (away <= REGIONAL_INTERIOR_LOAD_METERS + past) near.push({ at, tile, away });
      }
    }
    return near.sort((a, b) => a.away - b.away);
  };
};

/** Where the shell and the props of each room stand. */
const spotsOf = (header: RegionalHeader, rooms: readonly Near[], hidden: ReadonlySet<string>) => {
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
    const shell = regionalPlacementMatrix(
      header,
      { pivot: building.pivot },
      at,
      new THREE.Matrix4(),
    );
    for (const [prop, { archetype, position, rotation }] of building.interior!.props.entries()) {
      if (hidden.has(JSON.stringify([at.id, prop]))) continue;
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
      stand(archetype, casterSpot(spot, building, at, prop));
    }
  }
  return spots;
};

/** The models the rooms hold: loaded once, counted against the budget, given back together. */
const createHeldModels = ({ stream, models, draw }: RegionalInteriorsDeps) => {
  /** Bytes taken for each model the rooms need, by model key. */
  const held = new Map<number, number>();
  const loading = new Set<Promise<void>>();
  return {
    /** Release unused models before charging the difference for the new view. */
    reserve(needed: ReadonlyMap<number, number>) {
      for (const [key, bytes] of held) {
        if (needed.has(key)) continue;
        held.delete(key);
        stream.free(bytes);
        if (models.drop(key)) draw.forget(key);
      }
      const wanted = [...needed].filter(([key]) => !held.has(key));
      const result = stream.hold(wanted.reduce((sum, [, bytes]) => sum + bytes, 0));
      if (result !== true) return result;
      for (const [key, bytes] of wanted) {
        held.set(key, bytes);
        const load = models.loadInside(key).finally(() => loading.delete(load));
        loading.add(load);
      }
      return true;
    },
    arrived: (key: number) => models.models.has(key),
    loading: (): Promise<unknown> | null => (loading.size > 0 ? Promise.all(loading) : null),
  };
};

/** Room failures last for a visit. A failed exterior lasts for its model load attempt. */
const createReports = ({ models }: RegionalInteriorsDeps) => {
  const issues = new Map<string, { reason: string; retry: boolean; exterior?: number }>();
  const tell = (
    { at, tile }: Pick<Near, 'at' | 'tile'>,
    why: string,
    events: AshfoxTileEvent[],
    retry = false,
    exterior?: number,
  ) => {
    const reason = `${exterior === undefined ? 'interior' : 'exterior'} of ${at.id}: ${why}`;
    if (issues.get(at.id)?.reason === reason) return;
    issues.set(at.id, { reason, retry, exterior });
    events.push({ type: 'failed', tile, reason });
  };
  return {
    issues,
    tell,
    available(at: RegionalPlacement, tile: RegionalTileRecord, events: AshfoxTileEvent[]) {
      const why = models.errors.get(at.archetype);
      if (typeof why === 'string') tell({ at, tile }, why, events, false, at.archetype);
      return why === undefined && models.models.has(at.archetype);
    },
    keep(within: ReadonlySet<string>): void {
      for (const [id, { exterior }] of issues) {
        if (exterior === undefined ? !within.has(id) : !models.errors.has(exterior))
          issues.delete(id);
      }
    },
  };
};

/**
 * Furnishes the rooms that have arrived, when they are others than before. A room whose own file
 * cannot be had does not stand: its building keeps the backings of its windows.
 */
type BindRooms = (placements: readonly RegionalPlacement[]) => boolean;
const createStanding = (header: RegionalHeader, { draw, batches,models }: RegionalInteriorsDeps) => {
  let prior:RegionalBlockBatches|undefined;
  let terrainReady=false;
  let furnished = '';
  let open = '';
  let progress = new Map<string, number>();
  const glazed = (key: number) => header.archetypes[key]!.interior?.rooms.length;
  const stand = (ready: readonly Near[], still: boolean, bind?: BindRooms) => {
    // Hysteresis holds the files, not a second draw. Fade on the loaded side of the
    // admission radius so approach and retreat follow the same curve.
    const active = ready.filter(
      ({ at, away }) => !glazed(at.archetype) || away < REGIONAL_INTERIOR_LOAD_METERS,
    );
    const stated = active
      .map(({ at }) => JSON.stringify([at.id, at.archetype, at.x, at.y, at.z, at.turn]))
      .sort()
      .join();
    if (stated !== furnished && bind && !bind(active.map(({ at }) => at))) return false;
    const previous = progress;
    progress = new Map();
    const standing = new Set<string>();
    const opacity = new Map<string, number>();
    for (const { at, away } of active) {
      const target = (REGIONAL_INTERIOR_LOAD_METERS - away) / REGIONAL_INTERIOR_HYSTERESIS_METERS;
      // A late load can miss the beginning of the band. Limit catch-up to half
      // a metre per frame, without delaying a view opened inside the building.
      const start = still ? 1 : (previous.get(at.id) ?? (target >= 1 ? 1 : 0));
      const t = Math.min(target, start + 0.5 / REGIONAL_INTERIOR_HYSTERESIS_METERS, 1);
      progress.set(at.id, t);
      if (!glazed(at.archetype) || t === 1) standing.add(at.id);
      else opacity.set(at.id, 1 - t * t * (3 - 2 * t));
    }
    draw.cover(opacity);
    const rows=batches();
    const terrain=rows.get('');
    const available= !terrain || [...terrain.keys()].every(k=>models.models.has(k));
    const next = [...standing].sort().join();
    if (stated !== furnished || next !== open || rows!==prior || terrainReady!==available) {
      furnished = stated;
      open = next;
      prior=rows;
      terrainReady=available;
      const packed=new Map<number,number[]>();
      const append=(id:string)=>{
        for(const [key,values] of rows.get(id)??[]){
          let target=packed.get(key);
          if(!target)packed.set(key,target=[]);
          for(const value of values)target.push(value);
        }
      };
      if(available)append('');
      for(const room of active)append(room.at.id);
      draw.furnish(packed,standing);
    }
    return true;
  };
  return { stand, furnishedAt: (id: string) => progress.has(id) };
};

/** Decide the whole view before releasing anything, counting common models only once. */
const createRoomPlan = (
  header: RegionalHeader,
  { stream, models, batches }: RegionalInteriorsDeps,
  reports: ReturnType<typeof createReports>,
) => {
  const sizes=header.archetypes.map(({files,maps})=>
    [...files.filter(f=>f.role==='exterior.glb'),...(maps??[]).flatMap(({base,mr,normal})=>[base,mr,normal])].reduce((sum,f)=>sum+(f?.bytes??0),0));
  const parts=(id:string)=>{
    const files=new Map<number,number>();
    for(const key of batches().get(id)?.keys()??[])files.set(key,sizes[key]!);
    return files;
  };
  const select = (near: readonly Near[], events: AshfoxTileEvent[]) => {
    const needed=parts('');
    let left=stream.roomBytes()-[...needed.values()].reduce((a,b)=>a+b,0);
    const selected = near.filter((room) => {
      const { id } = room.at;
      if (reports.issues.get(id)?.retry === false) return false;
      const files = [...parts(id)];
      for (const [key] of files) {
        const why = models.errors.get(key);
        if (why === undefined) continue;
        reports.tell(room, String(why), events);
        return false;
      }
      const extra = files.reduce((sum, [key, bytes]) => sum + (needed.has(key) ? 0 : bytes), 0);
      if (extra && extra > left) {
        reports.tell(room, 'the memory budget has no room for it', events, true);
        return false;
      }
      left -= extra;
      for (const [key, bytes] of files) needed.set(key, bytes);
      return true;
    });
    return { selected, needed };
  };
  return { select, parts };
};

export const createRegionalInteriors = (header: RegionalHeader, deps: RegionalInteriorsDeps) => {
  /** Placements whose interior is held, by id. */
  const rooms = new Set<string>();
  const reports = createReports(deps);
  const nearOf = createReach(header, rooms, reports);
  const held = createHeldModels(deps);
  const { stand, furnishedAt } = createStanding(header, deps);
  let readyForView = true;

  const { select, parts } = createRoomPlan(header, deps, reports);

  return {
    /** Follows the eye, in the frame of the world root; failures join `events`. */
    update(
      ground: RegionalShown,
      eye: THREE.Vector3,
      events: AshfoxTileEvent[],
      bind?: BindRooms,
      insideOnly = false,
      still = false,
    ) {
      const near = nearOf(ground, eye, events).filter((room) => !insideOnly || room.away === 0);
      reports.keep(new Set(near.map(({ at }) => at.id)));
      const { selected, needed } = select(near, events);
      const ready = selected.filter(({ at }) =>
        [...parts(at.id).keys()].every(held.arrived),
      );
      // Keep the published models charged until lighting accepts their replacement and
      // furnish restores the departing windows' backings.
      const published = stand(ready, still, bind);
      // Only occupied buildings are required. A time-sliced lighting bind can
      // leave the previous furnishings on screen after every model has linked.
      readyForView = [...parts('').keys()].every(held.arrived) && near.every(
        (room) => room.away > 0 || (ready.includes(room) && furnishedAt(room.at.id)),
      );
      if (!published) return;
      const reserved = held.reserve(needed);
      rooms.clear();
      for (const { at } of ready) rooms.add(at.id);
      for (const room of selected) {
        const { id } = room.at;
        if (reserved === true) rooms.add(id);
        if (reserved === false && !rooms.has(id)) {
          reports.tell(room, 'the memory budget has no room for it', events, true);
        } else reports.issues.delete(id);
      }
    },
    /** Resolves once what is loading has arrived; `null` when nothing is. */
    loading: held.loading,
    get readyForView() {
      return readyForView;
    },
    issues: reports.issues,
  };
};
