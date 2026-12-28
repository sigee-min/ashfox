import type { WorldLightAppearance } from '../../../../library/sdk/spec/lightFixtures';
import type { Vec3 } from '../../model/identity';
import { SourceFailureError } from '../../project/source/failure';
import type { RecordRegistry, RecordEntry } from '../../project/stdlib/records';

/** What a `world_fixture` states about one model. */
export interface FixtureSpec {
  readonly light?: Omit<RecordEntry<'fixture_light'>['value'], 'fixture'> & {
    readonly appearance: WorldLightAppearance;
  };
  /** Declaring fixture identity and source file, for diagnostics. */
  readonly id: string;
  readonly file: string;
}

export interface FixtureCatalog {
  readonly assets: ReadonlyMap<string, FixtureSpec>;
  readonly enclosed: WorldLightAppearance;
  readonly outside: WorldLightAppearance;
  readonly socket: FixtureSpec;
}

const fail = (file: string, message: string): never => {
  throw new SourceFailureError([{ file, code: 'world.fixture', message }]);
};

export const resolveFixtures = (records: RecordRegistry): FixtureCatalog => {
  const appearances = new Map(
    records
      .all('fixture_appearance')
      .map((row) => [row, { id: records.binding(row), ...row.value }]),
  );
  const appearance = (file: string, id: string) =>
    appearances.get(records.get('fixture_appearance', { file, id }))!;
  const bind = (
    file: string,
    id: string,
    light?: RecordEntry<'fixture_light'>['value'],
  ): FixtureSpec => {
    if (!light) return { file, id };
    const { fixture, ...properties } = light;
    if (!light.colors.length) fail(file, 'Empty light palette for ' + id);
    if (light.height === undefined && light.reach !== undefined)
      fail(file, 'Fixture ' + id + ' sets light.reach without light.height.');
    return { id, file, light: { ...properties, appearance: appearance(file, fixture) } };
  };
  const assets = new Map<string, FixtureSpec>();
  for (const { id, file, value } of records.all('world_fixture')) {
    if (assets.has(value.asset)) fail(file, 'Repeated fixture asset ' + value.asset);
    assets.set(value.asset, bind(file, id, value.light));
  }
  const roles = records.all('fixture_roles');
  if (roles.length !== 1) return fail(roles[0]?.file ?? '', 'Expected one fixture_roles design.');
  const { file, id, value } = roles[0]!;
  return {
    assets,
    enclosed: appearance(file, value.enclosed),
    outside: appearance(file, value.outside),
    socket: bind(file, id, value.socket),
  };
};

/** A lit fixture's light, anchored at its lamp head sockets in the prop's unscaled local frame. */
interface FixtureLight {
  readonly color: string;
  readonly radius: number;
  readonly intensity: number;
  /** Local-frame emitter sockets (metres, world/south basis, unscaled). */
  readonly offsets: readonly Vec3[];
  readonly appearance: WorldLightAppearance;
  readonly shadow: boolean;
}

/** One record stands for every place of its model, so a fixture of several colours takes one. */
const colorOf = (colors: readonly string[], asset: string): string => {
  let hash = 0;
  for (const letter of asset) hash = Math.imul(hash ^ letter.charCodeAt(0), 16777619) >>> 0;
  return colors[hash % colors.length]!;
};

/**
 * The light that a fixture declares for its model: at the stated height, else at `heads`, the
 * lamp head centres of the model in metres of its own frame.
 */
export const resolveFixtureLight = (
  { light, id, file }: FixtureSpec,
  asset: string,
  heads: readonly Vec3[],
): FixtureLight | null => {
  if (!light) return null;
  const { colors, height, reach, appearance, radius, intensity, shadow } = light;
  const offsets: readonly Vec3[] =
    height !== undefined
      ? [[0, height, reach ?? 0]]
      : heads.length
        ? heads
        : fail(file, `Fixture "${id}" (${asset}) has no resolvable light socket.`);
  return {
    color: colorOf(colors, asset),
    offsets,
    appearance,
    radius,
    intensity,
    shadow,
  };
};
