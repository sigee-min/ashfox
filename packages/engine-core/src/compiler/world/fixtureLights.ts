import type { Vec3 } from '../../model/identity';
import { SourceFailureError } from '../../project/source/failure';
import type { RecordRegistry, RecordEntry } from '../../project/stdlib/records';
import {
  worldLightFixtures,
  type WorldLightFixture,
} from '../../../../library/sdk/spec/lightFixtures';

/** What a `world_fixture` states about one model. */
export interface FixtureSpec {
  readonly light?: RecordEntry<'fixture_light'>['value'];
  /** Declaring fixture identity and source file, for diagnostics. */
  readonly id: string;
  readonly file: string;
}

export type FixtureCatalog = Readonly<Record<string, FixtureSpec>>;

const fail = (file: string, message: string): never => {
  throw new SourceFailureError([{ file, code: 'world.fixture', message }]);
};

export const resolveFixtures = (records: RecordRegistry): FixtureCatalog => {
  const fixtures = new Map<string, FixtureSpec>();
  for (const { id, file, value } of records.all('world_fixture')) {
    const { asset, light } = value;
    if (fixtures.has(asset)) fail(file, 'Repeated fixture asset ' + asset);
    if (light && !light.colors.length) fail(file, 'Empty light palette for ' + id);
    if (light && light.height === undefined && light.reach !== undefined)
      fail(file, `Fixture "${id}" (${asset}) sets light.reach without light.height.`);
    fixtures.set(asset, { light, id, file });
  }
  return Object.fromEntries(fixtures);
};

/** A lit fixture's light, anchored at its lamp head sockets in the prop's unscaled local frame. */
interface FixtureLight {
  readonly color: string;
  readonly radius: number;
  readonly intensity: number;
  /** Local-frame emitter sockets (metres, world/south basis, unscaled). */
  readonly offsets: readonly Vec3[];
  readonly fixture: WorldLightFixture;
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
  const { colors, height, reach, fixture, radius, intensity, shadow } = light;
  const offsets: readonly Vec3[] =
    height !== undefined
      ? [[0, height, reach ?? 0]]
      : heads.length
        ? heads
        : fail(file, `Fixture "${id}" (${asset}) has no resolvable light socket.`);
  return {
    color: colorOf(colors, asset),
    offsets,
    fixture: worldLightFixtures.require(fixture).id,
    radius,
    intensity,
    shadow,
  };
};
