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
import { structureFrameOffset } from '../../../../../compiler/structure/spatial';
import {
  collectStructureLights,
  HEARTH_LIGHT_KIND,
} from '../../../../../compiler/structure/mesh/lighting';
import { describeBlockState } from '../../../../../compiler/structure/tiles';
import type { ResolvedWorldAmbient } from '../../../../../compiler/world/ambientDesign';
import { clusterWorldLights } from '../../../../../compiler/world/emission';
import { buildingLightEffects } from '../../../../../compiler/world/fixtureLights';
import { indexLightEnclosures } from '../../../../../compiler/world/lightEnclosure';
import { modelFrame } from '../../../../../compiler/world/modelFrame';
import type { RegionalInput, RegionalPlan } from '../../../../../compiler/world/regional';
import { fixtureSpecOf } from '../../../../../compiler/world/village/propCatalog';
import { sourcesOf, type PlacedSource } from './context';

type Point = readonly [number, number, number];

const LAMP_COLOUR = '#ffd28a';

/**
 * Lights of a grid as its own frame has them, merged where many glow close together. A lamp in
 * an enclosed room keeps that room; one in no room, or on a porch, is an outside lamp.
 */
const gridLights = (grid: StructureGrid, found: readonly PlayableLight[]): RegionalLight[] => {
  if (found.length === 0) return [];
  const enclosure = indexLightEnclosures(grid);
  // A point in no zone is answered with the whole shell, which is no room.
  const shell = enclosure([Infinity, Infinity, Infinity]);
  const lights = found.map(({ id, position, color, intensity, radius, kind }) => {
    const box = enclosure(position);
    const effects = buildingLightEffects(kind, undefined);
    const room = box && box !== shell ? { min: box.from, max: box.to } : undefined;
    const fixture = worldLightFixtures.require(room ? 'interior' : 'accent').id;
    const shared = { id, sourceKind: 'building' as const, fixture, position, color };
    return { ...shared, intensity, radius, ...effects, ...(room ? { enclosure: room } : {}) };
  });
  return clusterWorldLights(lights).map((light) => ({
    ...light,
    sourceKind: 'building',
    when: !light.enclosure ? 'night' : light.position[1] < 0 ? 'basement' : 'interior',
  }));
};

/** A house with a fire in it smokes from its chimneys. */
const gridDesign = (grid: StructureGrid, ambient: ResolvedWorldAmbient): RegionalDesign => {
  const found = collectStructureLights(grid, grid.states.map(describeBlockState), {});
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

/** A model has the lamps its asset declares, else one at each of its lamp heads. */
const modelDesign = (
  source: PlacedSource,
  ambient: ResolvedWorldAmbient,
  blockMeters: number,
): RegionalDesign => {
  const asset = source.file.slice(source.file.lastIndexOf('/') + 1).replace('.ashfox', '');
  const scaled = ([x, y, z]: Point): Point => [x / blockMeters, y / blockMeters, z / blockMeters];
  const declared = fixtureSpecOf(ambient.fixtures, asset)?.lights;
  const sockets = 'voxels' in source.object ? [] : modelFrame(source.object).lightSockets;
  const lamps =
    declared ?? sockets.map((position, at) => ({ id: `lamp${at}`, position, color: LAMP_COLOUR }));
  const lights = lamps.map(({ id, position, color }): RegionalLight => {
    const fixture = worldLightFixtures.require('accent').id;
    const at = scaled(position);
    const shared = { radius: 10, intensity: 1.1, when: 'night' } as const;
    return { id, sourceKind: 'poi', fixture, position: at, color, ...shared };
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
  ambient: ResolvedWorldAmbient,
  gridOf: (file: string) => StructureGrid,
): ReadonlyMap<string, RegionalDesign> => {
  const { blockMeters } = plan.terrain;
  return new Map(
    [...sourcesOf(input, plan)].map(([id, source]) => {
      const design =
        'voxels' in source.object
          ? gridDesign(gridOf(source.file), ambient)
          : modelDesign(source, ambient, blockMeters);
      const behaviour = behaviourOf(plan, id);
      return [id, behaviour ? { ...design, behaviour } : design];
    }),
  );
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
