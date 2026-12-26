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
import type { AmbientEffects } from '../../../../../compiler/world/ambientEffects';
import { buildingLightEffects, clusterWorldLights } from '../../../../../compiler/world/emission';
import { resolveUrbanNightLightProfile } from '../../../../../compiler/world/fixtureLights';
import { indexLightEnclosures } from '../../../../../compiler/world/lightEnclosure';
import { modelFrame, lightAnchorPoint } from '../../../../../compiler/assets/modelFrame';
import type { RegionalInput, RegionalPlan } from '../../../../../compiler/world/regional';
import {
  fixtureSpecOf,
  type FixtureCatalog,
} from '../../../../../compiler/world/village/propCatalog';
import { sourcesOf, type PlacedSource } from './context';

type Point = readonly [number, number, number];

const LAMP_COLOUR = '#ffd28a';

/**
 * Lights of a grid as its own frame has them. A lamp in an enclosed room keeps that room and is
 * merged where many glow close together in it; one in no room, or on a porch, is an outside lamp
 * and stays where it burns.
 */
const gridLights = (grid: StructureGrid, found: readonly PlayableLight[]): RegionalLight[] => {
  if (found.length === 0) return [];
  const enclosure = indexLightEnclosures(grid);
  const switched = new Map(
    grid.roomRecords?.flatMap((room) => room.emitters.map((e) => [e.id, room.id] as const)),
  );
  const lights = found.map(({ id, position, color, intensity, radius, kind }) => {
    const box = enclosure(position);
    const effects = buildingLightEffects(kind, undefined);
    const room = box?.room ? { min: box.from, max: box.to } : undefined;
    const fixture = worldLightFixtures.require(room ? 'interior' : 'accent').id;
    const shared = { id, sourceKind: 'building' as const, fixture, position, color };
    return {
      ...shared,
      intensity,
      radius,
      ...effects,
      room: switched.get(id) ?? box?.room,
      ...(room ? { enclosure: room } : {}),
    };
  });
  return clusterWorldLights(lights, { switches: switched }).map((light) => ({
    ...light,
    sourceKind: 'building',
    when: !light.enclosure ? 'night' : light.position[1] < 0 ? 'basement' : 'interior',
  }));
};

/** A house with a fire in it smokes from its chimneys. */
const gridDesign = (grid: StructureGrid, ambient: AmbientEffects): RegionalDesign => {
  const found = collectStructureLights(grid, grid.states.map(describeBlockState), {});
  const smokes = found.some(({ kind }) => kind === HEARTH_LIGHT_KIND);
  const [ox, oy, oz] = structureFrameOffset(grid);
  const tops = smokes ? (grid.chimneyTops ?? []) : [];
  const emitters = tops.map(([x, y, z]): RegionalEmitter => ({
    preset: ambient.structureChimneyPreset,
    position: [x + 0.5 + ox, y + 1.2 + oy, z + 0.5 + oz],
    radius: 0.35,
  }));
  const rooms = grid.roomRecords ?? [];
  if (rooms.length !== grid.rooms.length) throw new Error(`${grid.id} lacks compiled rooms`);
  return { lights: gridLights(grid, found), emitters, interior: { origin: [ox, oy, oz], rooms } };
};

type ModelLamp = Pick<
  RegionalLight,
  'position' | 'fixture' | 'color' | 'radius' | 'intensity' | 'shadow'
>;

/**
 * The lamps of a model in metres of its own frame. A fixture that declares a light says what
 * burns and where; a model without one glows faintly at each of its lamp heads.
 */
const modelLamps = (
  fixtures: FixtureCatalog,
  asset: string,
  heads: readonly Point[],
): readonly ModelLamp[] => {
  const spec = fixtureSpecOf(fixtures, asset);
  if (!spec?.light) {
    const fixture = worldLightFixtures.require('accent').id;
    const faint = { fixture, color: LAMP_COLOUR, radius: 10, intensity: 1.1 };
    return heads.map((position) => ({ position, ...faint }));
  }
  // One record stands for every place of the file, so a fixture of several colours takes one.
  const fitted = { [asset]: { ...spec, lightSockets: heads } };
  const declared = resolveUrbanNightLightProfile(fitted, asset, [0, 0, 0], asset)!;
  const { offsets, fixture, color, radius, intensity, shadow } = declared;
  return offsets.map((position) => ({ position, fixture, color, radius, intensity, shadow }));
};

const modelDesign = (
  source: PlacedSource,
  ambient: AmbientEffects,
  fixtures: FixtureCatalog,
  blockMeters: number,
): RegionalDesign => {
  const asset = source.file.slice(source.file.lastIndexOf('/') + 1).replace('.ashfox', '');
  const scaled = ([x, y, z]: Point): Point => [x / blockMeters, y / blockMeters, z / blockMeters];
  const model = source.object;
  if ('voxels' in model) throw new Error('A fixture needs a model');
  const frame = modelFrame(model);
  const anchors = model.lightAnchors;
  const sockets = anchors?.map((a) => lightAnchorPoint(model, a.position)) ?? frame.lightSockets;
  const lights = modelLamps(fixtures, asset, sockets).map((lamp, at): RegionalLight => {
    const id = anchors?.[at]?.id ?? frame.lightParts[at]?.[0] ?? `lamp${at}`;
    const shared = { id, sourceKind: 'poi' as const, when: 'night' as const };
    return {
      ...shared,
      members: [{ id: shared.id, target: at }],
      ...lamp,
      position: scaled(lamp.position),
    };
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
  fixtures: FixtureCatalog,
  gridOf: (file: string) => StructureGrid,
): ReadonlyMap<string, RegionalDesign> => {
  const { blockMeters } = plan.terrain;
  return new Map(
    [...sourcesOf(input, plan)].map(([id, source]) => {
      const design =
        'voxels' in source.object
          ? gridDesign(gridOf(source.file), ambient)
          : modelDesign(source, ambient, fixtures, blockMeters);
      const behaviour = behaviourOf(plan, id);
      return [id, behaviour ? { ...design, behaviour } : design];
    }),
  );
};

/** The design as its archetype record holds it: in blocks from the pivot. */
export const fromPivot = (
  { behaviour, lights = [], emitters = [] }: RegionalDesign,
  [px, pz]: readonly [number, number],
): Omit<RegionalDesign, 'interior'> => {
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
