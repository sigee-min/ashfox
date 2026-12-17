import type { CompiledModel } from '../../../model/compiled';
import { projectCardinalBasis } from '../../../model/identity';
import type { WorldSourceUnit } from '../../../project/world/contract';
import { failWorldImport } from '../../../project/world/parseSpec';
import type { AssetProfile } from '../../assets/contract';
import { fixtureVector, modelFrame } from '../biome';
import { measureFixture, placementWorldPoint } from '../footprint';
import {
  type WorldLightFixture,
  worldLightFixtures,
} from '../../../../../library/sdk/spec/lightFixtures';
import {
  type FixtureCatalog,
  type PropSpec,
  type ResidentPursuit,
  TREE_SCALE_TIERS,
  type WorldNightLight,
  type WorldStructureCatalog,
  type WorldVillageProp,
} from '../contract';
import { SourceFailureError } from '../../../project/source/failure';
import type { RecordEntry, RecordRegistry } from '../../../project/stdlib/records';
import type { StreetOrCourtyardSpeciesId } from '../flora';
import type { PlacementBox } from '../footprint';
import type { VillageTerrainEnv, Xz } from './contract';

const HEARTH_KIND = 'hearth';

interface UrbanLightProfile {
  readonly color: string;
  readonly radius: number;
  readonly intensity: number;
  readonly yOffset: number;
  readonly reachM: number;
  readonly fixture: WorldLightFixture;
  readonly flicker: number;
  readonly shadow: boolean;
}

const hashUrbanLightKey = (id: string, pos: readonly [number, number, number]): number => {
  let h =
    (Math.round(pos[0] * 4) * 374761393 +
      Math.round(pos[1] * 4) * 668265263 +
      Math.round(pos[2] * 4) * 2147483647) |
    0;
  for (let i = 0; i < id.length; i += 1) {
    h = (Math.imul(h ^ id.charCodeAt(i), 16777619) | 0) >>> 0;
  }
  return h >>> 0;
};

const pursuitOf = (stop: RecordEntry<'fixture_stop'>['value']): ResidentPursuit => ({
  groups: stop.groups,
  activity: stop.activity,
  dwellS: stop.dwell,
  sides: stop.sides,
  ...(stop.outward && { outward: true }),
});

const readFixture = ({ id, file, value }: RecordEntry<'world_fixture'>): PropSpec => {
  const { role, half, solid, mount, stop, light } = value;
  if (
    half.some((n) => n <= 0) ||
    (mount && mount[1] <= mount[0]) ||
    light?.colors.length === 0 ||
    stop?.sides.length === 0 ||
    value.paints?.length === 0
  )
    throw new SourceFailureError([
      {
        file,
        code: 'world.fixture',
        message: 'Invalid dimensions, palette or approach sides for ' + id,
      },
    ]);
  return {
    kind: role,
    pole: value.pole,
    paints: value.paints,
    half,
    ...(solid && { solidM: solid }),
    ...(mount && { mountHeightM: mount }),
    ...(value.modern && { modern: true }),
    ...(value.hangs && { hangs: true }),
    ...(value.underfoot && { underfoot: true }),
    ...(value.crown && { blocksCrown: true }),
    ...((value.glow || light) && { emitsLight: true }),
    light,
    ...(stop && { pursuit: pursuitOf(stop) }),
  };
};

export const resolveFixtures = (records: RecordRegistry): FixtureCatalog => {
  const fixtures = new Map<string, PropSpec>();
  for (const row of records.all('world_fixture')) {
    const { asset } = row.value;
    if (fixtures.has(asset))
      throw new SourceFailureError([
        { file: row.file, code: 'world.fixture', message: 'Repeated fixture asset ' + asset },
      ]);
    fixtures.set(asset, readFixture(row));
  }
  return Object.fromEntries(fixtures);
};

export const fixtureSpecOf = (fixtures: FixtureCatalog, asset: string): PropSpec | undefined =>
  Object.hasOwn(fixtures, asset) ? fixtures[asset] : undefined;

export const blocksStreetCrown = (spec: PropSpec, scale: number): boolean =>
  spec.blocksCrown === true ||
  (spec.structure?.heightM ?? 0) * scale > TREE_SCALE_TIERS.street.minClearanceM;

/**
 * The one fixture-spacing authority for settlement pole fixtures. `placeProp` enforces the
 * separation table on every final pose, so no dressing pass keeps a spacing rule of its own.
 */

type FixtureClass = NonNullable<Clearance['fixtures'][string]['pole']>;

/** Minimum metres between two pole fixtures, by class pair (symmetric). */
const MIN_SEPARATION_M: Readonly<Record<FixtureClass, Readonly<Record<FixtureClass, number>>>> = {
  emitter: { emitter: 4.5, signal: 3 },
  signal: { emitter: 3, signal: 2 },
};

/** The widest entry of the table, which bounds every spacing query. */
const MAX_SEPARATION_M = Math.max(
  ...Object.values(MIN_SEPARATION_M).flatMap((row) => Object.values(row)),
);

/** A spot a street lamp already lights; a new lamp there would only double it. */
const LAMP_COVERAGE_M = 8;

interface Clearance {
  readonly fixtures: FixtureCatalog;
  blockers(box: PlacementBox): readonly { readonly prop: WorldVillageProp }[];
}

const fixturesNear = (clearance: Clearance, at: Xz, reach: number) =>
  clearance
    .blockers({ position: [at[0], 0, at[1]], facingDeg: 0, footprint: [reach * 2, reach * 2] })
    .flatMap(({ prop }) => {
      const cls = clearance.fixtures[prop.asset]?.pole;
      if (cls === undefined) return [];
      return [{ cls, dist: Math.hypot(prop.position[0] - at[0], prop.position[2] - at[1]) }];
    });

/** Whether a pole fixture of `asset` at `at` stands closer to another one than the table allows. */
export const crowdsFixture = (clearance: Clearance, asset: string, at: Xz): boolean => {
  const cls = clearance.fixtures[asset]?.pole;
  if (cls === undefined) return false;
  const row = MIN_SEPARATION_M[cls];
  return fixturesNear(clearance, at, MAX_SEPARATION_M).some((f) => f.dist < row[f.cls]);
};

/** Whether a street lamp already lights `at`. */
export const isLampCovered = (clearance: Clearance, at: Xz): boolean =>
  fixturesNear(clearance, at, LAMP_COVERAGE_M).some(
    (f) => f.cls === 'emitter' && f.dist < LAMP_COVERAGE_M,
  );

/** Where a prop may stand: `ground` keeps off paving, `paved` may use the plaza, `center` owns it. */
export type PropZone = 'ground' | 'paved' | 'center';

export interface PropPose {
  readonly at: Xz;
  readonly facingDeg: number;
}

export interface PropRequest extends Pick<WorldVillageProp, 'id' | 'farmDressing' | 'ownerAlias'> {
  readonly asset: string;
  readonly zone?: PropZone;
  /** Ground the prop must stay level with, usually its building's pad. */
  readonly levelY?: number;
  /** A flourish for roomy yards: a lot too tight for it is not a failed request. */
  readonly optional?: true;
  /** Boundary panels and tiled beds butt against each other instead of keeping the usual gap. */
  readonly joins?: true;
  readonly scale?: number;
  /** Stands right against a wall, on any ground the building's own blocks leave open. */
  readonly flush?: true;
}

export interface TreeRequest extends Pick<
  PropRequest,
  'id' | 'zone' | 'optional' | 'farmDressing'
> {
  readonly asset: StreetOrCourtyardSpeciesId;
}

export const JOINT_GAP_M = 0;

export const WALL_GAP_M = 0.22;

export const MAX_PROP_STEP_M = 1;

export const DOORWAY_CLEAR_M = 2.4;

export const isCellWet = (env: VillageTerrainEnv, idx: number): boolean => {
  const ground = Math.round(env.heights[idx]!);
  const base = env.baseHeights[idx]!;
  return (
    ground <= env.seaLevel ||
    base <= env.seaLevel + 0.5 ||
    env.riverMask[idx]! >= 0.12 ||
    env.waterLevel[idx]! >= Math.min(ground, base) - 0.1
  );
};

export const resolveUrbanNightLightProfile = (
  fixtures: FixtureCatalog,
  asset: string,
  pos: readonly [number, number, number],
  id: string,
): UrbanLightProfile | null => {
  const spec = fixtureSpecOf(fixtures, asset)?.light;
  if (!spec) return null;
  const { colors, height, reach, fixture, radius, intensity, shadow } = spec;
  const color =
    colors.length === 1 ? colors[0]! : colors[hashUrbanLightKey(id, pos) % colors.length]!;
  return {
    color,
    yOffset: height,
    reachM: reach,
    fixture: worldLightFixtures.require(fixture).id,
    radius,
    intensity,
    shadow,
    flicker: 0,
  };
};

interface FixturePose {
  readonly position: readonly [number, number, number];
  readonly facingDeg: number;
  readonly scale: number;
}

export const buildUrbanNightLight = (
  id: string,
  pose: FixturePose,
  urban: UrbanLightProfile,
): WorldNightLight => {
  return {
    id,
    sourceKind: 'poi',
    fixture: worldLightFixtures.require(urban.fixture, `World light "${id}"`).id,
    position: placementWorldPoint(pose, [0, urban.yOffset * pose.scale, urban.reachM * pose.scale]),
    color: urban.color,
    radius: urban.radius,
    intensity: urban.intensity,
    ...(urban.shadow ? { shadow: true } : {}),
    flicker: urban.flicker,
  };
};

/**
 * The light of a lit settlement prop without a fixture profile: a hearth, or an eave lantern
 * that the light pool ranks with door lanterns, below the street lamps.
 */
export const buildPropGlowLight = (id: string, prop: WorldVillageProp): WorldNightLight => {
  const isHearth = prop.kind === HEARTH_KIND;
  return {
    id,
    sourceKind: 'poi',
    fixture: worldLightFixtures.require(isHearth ? 'hearth' : 'door_lantern').id,
    position: placementWorldPoint(prop, [0, 2.2 * prop.scale, 0]),
    color: isHearth ? '#ff9d47' : '#ffd28a',
    radius: isHearth ? 16 : 11,
    intensity: isHearth ? 62 : 38,
    shadow: true,
    ...(isHearth ? { flicker: 0.08 } : {}),
  };
};

/** A box in the structure output frame, from its low corner to its high one. */

const modelFixture = (spec: PropSpec, model: CompiledModel): PropSpec => {
  const { geometry, bounds } = modelFrame(model, spec.mountHeightM?.[1]);
  if (!spec.hangs) return { ...spec, geometry };
  const {
    footprint: [w, d],
    center: pivot,
    height,
  } = bounds;
  return {
    ...spec,
    geometry: { footprint: [w, d], pivot, height },
    half: [w / 2, d / 2],
    mountHeightM: [pivot[1], pivot[1] + height],
  };
};

const profileFixture = (profile: AssetProfile, model: CompiledModel): PropSpec => {
  const { geometry, bounds, localOffsetY } = modelFrame(model);
  const [w, d] = bounds.footprint;
  const basis = projectCardinalBasis(model.forward);
  const lights = profile.sockets
    .filter((a) => a.schema === 'std.toggle_light' && a.props.default_on !== false)
    .map(({ id, position, props }) => ({
      id,
      position: fixtureVector(
        position.map((n) => n / model.textureDensity),
        0,
        basis,
        localOffsetY,
      ),
      color: String(props.color),
    }));
  return {
    kind: 'model',
    geometry: { ...geometry, clearance: profile.clearance },
    half: [w / 2, d / 2],
    ...(profile.collision === 'solid' ? { solidM: bounds.height } : { underfoot: true }),
    ...(lights.length ? { lights } : {}),
  };
};

const modelFixtures = (fixtures: FixtureCatalog, models?: ReadonlyMap<string, CompiledModel>) => {
  const project = new Map<string, PropSpec>();
  for (const [name, model] of models ?? []) {
    const spec = fixtureSpecOf(fixtures, name);
    if (spec) project.set(name, modelFixture(spec, model));
  }
  return project;
};

/** Imported prop structures use their local block envelope (one block per metre). */
const worldFixtures = (
  source: WorldSourceUnit,
  fixtures: FixtureCatalog,
  structures: WorldStructureCatalog,
  file: string,
  models?: ReadonlyMap<string, CompiledModel>,
  profiles?: ReadonlyMap<string, AssetProfile>,
): FixtureCatalog => {
  const project = modelFixtures(fixtures, models);
  for (const { asset, span } of [...source.pois, ...source.scatters]) {
    if (project.has(asset) || fixtureSpecOf(fixtures, asset)) continue;
    const profile = profiles?.get(asset);
    if (profile) {
      if (profile.mount !== 'ground') failWorldImport(file, span, 'ground-mounted model', asset);
      project.set(asset, profileFixture(profile, models!.get(asset)!));
      continue;
    }
    const ref = structures.get(asset);
    if (!ref) continue;
    if (ref.building?.policy?.stamp !== 'prop')
      failWorldImport(file, span, 'stamp prop structure for a fixture', asset);
    const [w, h, d] = ref.size;
    project.set(asset, {
      kind: 'structure',
      ...(ref.grid ? { geometry: measureFixture(ref.grid) } : {}),
      half: [w / 2, d / 2],
      structure: { id: ref.id, heightM: h },
    });
  }
  return { ...fixtures, ...Object.fromEntries(project) };
};

// Placement can request any candidate, but the published catalog must be plain data
// and must not retain the workspace or compile unused providers during serialization.
export const placementFixtures = (
  source: WorldSourceUnit,
  inputs: {
    readonly ambient: { readonly fixtures: FixtureCatalog };
    readonly structures: WorldStructureCatalog;
    readonly file: string;
    readonly models?: ReadonlyMap<string, CompiledModel>;
    readonly implicitModels?: ReadonlyMap<string, () => CompiledModel | undefined>;
    readonly profiles?: ReadonlyMap<string, AssetProfile>;
  },
) => {
  const base = worldFixtures(
    source,
    inputs.ambient.fixtures,
    inputs.structures,
    inputs.file,
    inputs.models,
    inputs.profiles,
  );
  if (!inputs.implicitModels?.size) return { fixtures: base, resolved: base };
  const fixtures = { ...base };
  const resolved = { ...base };
  for (const [asset, load] of inputs.implicitModels) {
    let spec: PropSpec | undefined;
    Object.defineProperty(fixtures, asset, {
      enumerable: true,
      get() {
        if (spec) return spec;
        const model = load();
        spec = model ? modelFixture(base[asset]!, model) : base[asset]!;
        resolved[asset] = spec;
        return spec;
      },
    });
  }
  return { fixtures, resolved };
};
