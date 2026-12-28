/**
 * What the design of each placed file declares for every place it stands: how an actor behaves,
 * its lamps and what it gives off. Positions are points of the file in blocks until the writer
 * moves them to the pivot of the archetype.
 */
import { collectInteriorLights } from '../../../../../compiler/structure/meta/playable';
import type { CompiledAnchor } from '../../../../../hooks/contract';
import { spatialGrid } from '../../../../../compiler/structure/meta/spatial';
import type {
  RegionalDesign,
  RegionalEmitter,
  RegionalLight,
} from '../../../../../../../library/sdk/spec/regionalIndex';
import type { PlayableLight, StructureGrid } from '../../../../../compiler/structure/contract';
import { structureFrameOffset } from '../../../../../compiler/structure/spatial';
import {
  collectBlockLights,
  HEARTH_LIGHT_KIND,
} from '../../../../../compiler/structure/mesh/lighting';
import { describeBlockState } from '../../../../../compiler/structure/tiles';
import type { AmbientEffects } from '../../../../../compiler/world/ambientEffects';
import { buildingLightEffects, clusterWorldLights } from '../../../../../compiler/world/emission';
import {
  resolveFixtureLight,
  type FixtureCatalog,
} from '../../../../../compiler/world/fixtureLights';
import { indexLightEnclosures } from '../../../../../compiler/world/lightEnclosure';
import type { RegionalInput, RegionalPlan } from '../../../../../compiler/world/regional';
import { regionalModelFrame, sourcesOf, type PlacedSource } from './context';

type Point = readonly [number, number, number];

/**
 * Lights of a grid as its own frame has them. A lamp in an enclosed room keeps that room and is
 * merged where many glow close together in it; one in no room, or on a porch, is an outside lamp
 * and stays where it burns.
 */
const gridLights = (
  grid: StructureGrid,
  found: readonly PlayableLight[],
  fixtures: FixtureCatalog,
): RegionalLight[] => {
  if (found.length === 0) return [];
  const enclosure = indexLightEnclosures(grid);
  const switched = new Map(
    grid.roomRecords?.flatMap((room) => room.emitters.map((e) => [e.id, room.id] as const)),
  );
  const lights = found.map(({ id, position, color, intensity, radius, kind }) => {
    const box = enclosure(position);
    const effects = buildingLightEffects(kind, undefined);
    const room = box?.room ? { min: box.from, max: box.to } : undefined;
    const appearance = room ? fixtures.enclosed : fixtures.outside;
    const shared = { id, sourceKind: 'building' as const, appearance, position, color };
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
const gridDesign = (
  grid: StructureGrid,
  ambient: AmbientEffects,
  meters: number,
  fixtures: FixtureCatalog,
) => {
  const { initial, all } = collectInteriorLights(
    grid,
    collectBlockLights(grid, grid.states.map(describeBlockState), {}),
    true,
  );
  const smokes =
    initial.some(({ kind }) => kind === HEARTH_LIGHT_KIND) ||
    grid.interiors?.some((room) =>
      room.playable_meta.hooks.some(
        (hook) =>
          hook.kind === 'toggle_light' &&
          hook.default_on &&
          hook.emission?.kind === HEARTH_LIGHT_KIND,
      ),
    );
  const [ox, oy, oz] = structureFrameOffset(grid);
  const tops = smokes ? (grid.chimneyTops ?? []) : [];
  const emitters = tops.map(([x, y, z]): RegionalEmitter => ({
    preset: ambient.structureChimneyPreset,
    position: [x + 0.5 + ox, y + 1.2 + oy, z + 0.5 + oz],
    radius: 0.35,
  }));
  const rooms = grid.roomRecords ?? [];
  if (rooms.length !== grid.rooms.length) throw new Error(`${grid.id} lacks compiled rooms`);
  return {
    lights: gridLights(grid, all, fixtures),
    emitters,
    interior: { origin: [ox, oy, oz] as const, rooms },
    spatial: spatialGrid(grid, meters),
  };
};

type ModelLamp = Pick<
  RegionalLight,
  'position' | 'appearance' | 'color' | 'radius' | 'intensity' | 'shadow'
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
  const spec = fixtures.assets.get(asset);
  if (!spec?.light && !heads.length) return [];
  const declared = resolveFixtureLight(spec?.light ? spec : fixtures.socket, asset, heads);
  if (!declared) return [];
  const { offsets, ...properties } = declared;
  return offsets.map((position) => ({ position, ...properties }));
};

export function blockLights(
  anchors: readonly CompiledAnchor[],
  fixtures: FixtureCatalog,
): RegionalLight[] {
  return anchors.map(({ id, position, props }, target) => ({
    id,
    position: [position[0] / 16, position[1] / 16, position[2] / 16],
    members: [{ id, target }],
    appearance: fixtures.outside,
    sourceKind: 'poi',
    when: 'night',
    intensity: Number(props.intensity ?? 12),
    radius: Number(props.radius ?? 6),
    color: String(props.color),
    ...buildingLightEffects(
      (props.emission ?? 'emissive_prop') as PlayableLight['kind'],
      undefined,
    ),
  }));
}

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
  const { lightSockets, lightParts } = regionalModelFrame(model);
  const lights = modelLamps(fixtures, asset, lightSockets).map((lamp, at): RegionalLight => {
    const id = model.lightAnchors?.[at]?.id ?? lightParts[at]?.[0] ?? `lamp${at}`;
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
  const flock = plan.flights.find((flight) => flight.packId === id);
  const behaviour =
    flock?.behaviour ??
    plan.zones.flatMap((zone) => zone.objects).find((item) => item.packId === id)?.behaviour;
  if (!behaviour) return undefined;
  const { schema, value } = behaviour;
  const pace = { actor: schema, speed: value.speed };
  if (flock) return { ...pace, flightClearance: flock.clearance };
  return schema === 'animal' ? { ...pace, dwell: value.dwell, daylight: value.daylight } : pace;
};

export const resolveDesigns = (
  input: RegionalInput,
  plan: RegionalPlan,
  ambient: AmbientEffects,
  fixtures: FixtureCatalog,
  gridOf: (file: string) => StructureGrid,
): ReadonlyMap<string, RegionalDesign & { readonly spatial?: ReturnType<typeof spatialGrid> }> => {
  const { blockMeters } = plan.terrain;
  return new Map(
    [...sourcesOf(input, plan)].map(([id, source]) => {
      const design =
        'voxels' in source.object
          ? gridDesign(gridOf(source.file), ambient, blockMeters, fixtures)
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
