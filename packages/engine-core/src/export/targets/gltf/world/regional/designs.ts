/**
 * What the design of each placed file declares for every place it stands: how an actor behaves,
 * its lamps and what it gives off. Positions are points of the file in blocks until the writer
 * moves them to the pivot of the archetype.
 */
import { worldLightFixtures } from '../../../../../../../library/sdk/spec/lightFixtures';
import type {
  RegionalDesign,
  RegionalEmitter,
  RegionalLight,
} from '../../../../../../../library/sdk/spec/regionalIndex';
import type { PlayableLight, StructureGrid } from '../../../../../compiler/structure/contract';
import { indexLampRooms, lampSources } from '../../../../../compiler/structure/mesh/lampGroups';
import { structureFrameOffset } from '../../../../../compiler/structure/spatial';
import {
  collectStructureLights,
  HEARTH_LIGHT_KIND,
} from '../../../../../compiler/structure/mesh/lighting';
import { describeBlockState } from '../../../../../compiler/structure/tiles';
import type { AmbientEffects } from '../../../../../compiler/world/ambientEffects';
import { buildingLightEffects, clusterWorldLights } from '../../../../../compiler/world/emission';
import { modelFrame } from '../../../../../compiler/world/modelFrame';
import type { RegionalInput, RegionalPlan } from '../../../../../compiler/world/regional';
import { sourcesOf, type PlacedSource } from './context';
import type { RoomLamps } from './types';

type Point = readonly [number, number, number];

const LAMP_COLOUR = '#ffd28a';

/**
 * Lights of a grid as its own frame has them, merged where many glow close together. A lamp in
 * an enclosed room keeps that room and its group; one in no room, or on a porch, is an outside
 * lamp.
 */
const gridLights = (grid: StructureGrid, found: readonly PlayableLight[]): RegionalLight[] => {
  if (found.length === 0) return [];
  const roomOf = indexLampRooms(grid);
  const origin = structureFrameOffset(grid);
  const shift = (cell: readonly number[], by: number) =>
    cell.map((at, axis) => at + by + origin[axis]!) as [number, number, number];
  const lights = found.map(({ id, position, color, intensity, radius, kind }) => {
    const [x, y, z] = position.map((at, axis) => Math.floor(at - origin[axis]!));
    const room = roomOf([x!, y!, z!]);
    const effects = buildingLightEffects(kind, undefined);
    const fixture = worldLightFixtures.require(room ? 'interior' : 'accent').id;
    const shared = { id, sourceKind: 'building' as const, fixture, position, color };
    const own = room && {
      group: room.name,
      enclosure: { min: shift(room.from, 0), max: shift(room.to, 1) },
    };
    return { ...shared, intensity, radius, ...effects, ...own };
  });
  return clusterWorldLights(lights).map((light) => ({
    ...light,
    sourceKind: 'building',
    when: !light.enclosure ? 'night' : light.position[1] < 0 ? 'basement' : 'interior',
  }));
};

const lightsOfGrid = (grid: StructureGrid) =>
  collectStructureLights(grid, grid.states.map(describeBlockState), {});

/** The indoor lamp sources of a grid by voxel, as its model bakes them. */
const roomLamps = (grid: StructureGrid): RoomLamps | undefined => {
  const { ids, sources } = lampSources(grid, lightsOfGrid(grid));
  if (ids.length === 0) return undefined;
  const [width, height, depth] = grid.size;
  const at = ([x, y, z]: readonly [number, number, number]) => (y * depth + z) * width + x;
  const inside = sources.flatMap(({ cell, group }) =>
    group !== undefined && cell.every((c, a) => c >= 0 && c < [width, height, depth][a]!)
      ? [{ at: at(cell), group }]
      : [],
  );
  const roomOf = indexLampRooms(grid);
  const indoor: number[] = [];
  for (let index = 0; index < grid.voxels.length; index += 1) {
    const state = grid.voxels[index]!;
    if (state <= 0) continue;
    const { light, emissive } = grid.states[state]!.descriptor;
    if (!light && emissive === null) continue;
    const cell = [index % width, Math.floor(index / (width * depth))] as const;
    if (roomOf([cell[0], cell[1], Math.floor(index / width) % depth])) indoor.push(index);
  }
  return { groups: ids, sources: inside, indoor };
};

/** A house with a fire in it smokes from its chimneys. */
const gridDesign = (grid: StructureGrid, ambient: AmbientEffects): RegionalDesign => {
  const found = lightsOfGrid(grid);
  const smokes = found.some(({ kind }) => kind === HEARTH_LIGHT_KIND);
  const [ox, oy, oz] = structureFrameOffset(grid);
  const tops = smokes ? (grid.chimneyTops ?? []) : [];
  const emitters = tops.map(([x, y, z]): RegionalEmitter => ({
    preset: ambient.structureChimneyPreset,
    position: [x + 0.5 + ox, y + 1.2 + oy, z + 0.5 + oz],
    radius: 0.35,
  }));
  return { lights: gridLights(grid, found), emitters };
};

/** A model has one lamp at each of its lamp heads. */
const modelDesign = (
  source: PlacedSource,
  ambient: AmbientEffects,
  blockMeters: number,
): RegionalDesign => {
  const asset = source.file.slice(source.file.lastIndexOf('/') + 1).replace('.ashfox', '');
  const scaled = ([x, y, z]: Point): Point => [x / blockMeters, y / blockMeters, z / blockMeters];
  const sockets = 'voxels' in source.object ? [] : modelFrame(source.object).lightSockets;
  const lights = sockets.map((position, at): RegionalLight => {
    const fixture = worldLightFixtures.require('accent').id;
    const shared = { color: LAMP_COLOUR, radius: 10, intensity: 1.1, when: 'night' } as const;
    return { id: `lamp${at}`, sourceKind: 'poi', fixture, position: scaled(position), ...shared };
  });
  const emitters = (ambient.propRules[asset] ?? []).map(({ preset, offset }) => ({
    preset,
    position: scaled(offset),
    ...(ambient.presets[preset]!.requiresRadius ? { radius: 0.35 } : {}),
  }));
  return { lights, emitters };
};

/** What the actor design declares, and the clearance its flocks keep. */
const behaviourOf = (plan: RegionalPlan, id: string): RegionalDesign['behaviour'] => {
  const placed = plan.zones.flatMap((zone) => zone.objects);
  const actor = [...placed, ...plan.flights].find((item) => item.packId === id && item.behaviour);
  if (!actor?.behaviour) return undefined;
  const { schema, value } = actor.behaviour;
  // The model is the archetype itself, and the clearance is planned, not written.
  const declared = Object.entries(value).filter(
    ([key]) => key !== 'model' && key !== 'flight_clearance',
  );
  const flock = plan.flights.find((flight) => flight.packId === id);
  const flight = flock ? { flightClearance: flock.clearance } : {};
  return { actor: schema, ...Object.fromEntries(declared), ...flight };
};

export const resolveDesigns = (
  input: RegionalInput,
  plan: RegionalPlan,
  ambient: AmbientEffects,
  gridOf: (file: string) => StructureGrid,
): {
  readonly designs: ReadonlyMap<string, RegionalDesign>;
  readonly lamps: ReadonlyMap<string, RoomLamps>;
} => {
  const { blockMeters } = plan.terrain;
  const lamps = new Map<string, RoomLamps>();
  const designs = new Map(
    [...sourcesOf(input, plan)].map(([id, source]) => {
      const grid = 'voxels' in source.object ? gridOf(source.file) : undefined;
      const design = grid ? gridDesign(grid, ambient) : modelDesign(source, ambient, blockMeters);
      const own = grid && roomLamps(grid);
      if (own) lamps.set(id, own);
      const behaviour = behaviourOf(plan, id);
      return [id, behaviour ? { ...design, behaviour } : design];
    }),
  );
  return { designs, lamps };
};

/** The design as its archetype record holds it: in blocks from the pivot. */
export const fromPivot = (
  { behaviour, lights = [], emitters = [] }: RegionalDesign,
  [px, pz]: readonly [number, number],
): RegionalDesign => {
  const moved = ([x, y, z]: Point): Point => [x - px, y, z - pz];
  return {
    ...(behaviour ? { behaviour } : {}),
    ...(lights.length > 0
      ? {
          lights: lights.map((light) => {
            const { position, enclosure } = light;
            const room = enclosure && { min: moved(enclosure.min), max: moved(enclosure.max) };
            return { ...light, position: moved(position), ...(room ? { enclosure: room } : {}) };
          }),
        }
      : {}),
    ...(emitters.length > 0
      ? {
          emitters: emitters.map((emitter) => ({
            ...emitter,
            position: moved(emitter.position),
          })),
        }
      : {}),
  };
};
