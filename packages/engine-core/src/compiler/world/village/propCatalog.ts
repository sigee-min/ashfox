import type { PlacementGeometry } from '../placementShape';
import { isLifeActivity, type ResidentPursuit } from './lifeTypes';
import { TREE_SCALE_TIERS } from '../treeCatalog';
import type { RecordRegistry, RecordEntry } from '../../../project/stdlib/records';
import { SourceFailureError } from '../../../project/source/failure';

export interface PropSpec {
  readonly pole?: RecordEntry<'world_fixture'>['value']['pole'];
  readonly paints?: readonly string[];
  readonly light?: RecordEntry<'fixture_light'>['value'];
  readonly lights?: readonly {
    readonly id: string;
    readonly position: readonly [number, number, number];
    readonly color: string;
  }[];
  readonly geometry?: PlacementGeometry;
  readonly pursuit?: ResidentPursuit;
  readonly kind: string;
  /** Ground half extents `[across, deep]` in the prop's own frame, front on +Z. */
  readonly half: readonly [number, number];
  readonly emitsLight?: true;
  /** The elevated fixture envelope also occupies street-tree crown height. */
  readonly blocksCrown?: true;
  /** Compiled structure ID and height for a project-defined fixture. */
  readonly structure?: { readonly id: string; readonly heightM: number };
  /** Height that stops a walker, for pieces that stand alone in open paving. */
  readonly solidM?: number;
  /** Fixed to a wall above head height; it needs no ground of its own. */
  readonly hangs?: true;
  /** Vertical clearance envelope `[minY, maxY]` in metres above `levelY` for mounted/hanging props. */
  readonly mountHeightM?: readonly [number, number];
  /** Low enough to step over or grown flat against a wall; it never blocks a walker. */
  readonly underfoot?: true;
  /** True when the prop belongs in `modern_urban` settlements without era contamination. */
  readonly modern?: true;
}

export const BENCH_SEAT = { voxelM: 0.1, layer: 4 } as const;
export type FixtureCatalog = Readonly<Record<string, PropSpec>>;

const pursuitOf = (stop: RecordEntry<'fixture_stop'>['value'], file: string): ResidentPursuit => {
  if (!isLifeActivity(stop.activity))
    throw new SourceFailureError([
      { file, code: 'world.fixture', message: 'Unknown stop activity ' + stop.activity },
    ]);
  return {
    groups: stop.groups,
    activity: stop.activity,
    dwellS: stop.dwell,
    sides: stop.sides,
    ...(stop.outward && { outward: true }),
  };
};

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
    ...(stop && { pursuit: pursuitOf(stop, file) }),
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
