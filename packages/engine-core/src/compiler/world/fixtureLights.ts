import { fixtureSpecOf, type FixtureCatalog } from './village/propCatalog';
import type { Vec3 } from '../../model/identity';
import { SourceFailureError } from '../../project/source/failure';
import {
  worldLightFixtures,
  type WorldLightFixture,
} from '../../../../library/sdk/spec/lightFixtures';

/** A lit fixture's light, anchored at its lamp head sockets in the prop's unscaled local frame. */
interface UrbanLightProfile {
  readonly color: string;
  readonly radius: number;
  readonly intensity: number;
  /** Local-frame emitter sockets (metres, world/south basis, unscaled). */
  readonly offsets: readonly Vec3[];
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

export const resolveUrbanNightLightProfile = (
  fixtures: FixtureCatalog,
  asset: string,
  pos: readonly [number, number, number],
  id: string,
): UrbanLightProfile | null => {
  const entry = fixtureSpecOf(fixtures, asset);
  const spec = entry?.light;
  if (!spec) return null;
  const { colors, height, reach, fixture, radius, intensity, shadow } = spec;
  const offsets: readonly Vec3[] =
    height !== undefined
      ? [[0, height, reach ?? 0]]
      : reach === undefined && entry.lightSockets?.length
        ? entry.lightSockets
        : (() => {
            throw new SourceFailureError([
              {
                file: entry.fixture?.file ?? '',
                code: 'world.fixture',
                message: `Fixture "${entry.fixture?.id ?? asset}" (${asset}) has no resolvable light socket.`,
              },
            ]);
          })();
  const color =
    colors.length === 1 ? colors[0]! : colors[hashUrbanLightKey(id, pos) % colors.length]!;
  return {
    color,
    offsets,
    fixture: worldLightFixtures.require(fixture).id,
    radius,
    intensity,
    shadow,
    flicker: 0,
  };
};
