import { fixtureSpecOf, type FixtureCatalog } from './village/propCatalog';

import type { Vec3 } from '../../model/identity';
import { HEARTH_LIGHT_KIND } from '../structure/mesh/lighting';
import { SourceFailureError } from '../../project/source/failure';
import { placementWorldPoint } from './footprint';
import type { SettlementTheme, WorldNightLight, WorldVillageProp } from './contract';
import {
  worldLightFixtures,
  type WorldLightFixture,
} from '../../../../library/sdk/spec/lightFixtures';

/** Local building emitters cast shadows; modern settlements keep every fixture steady. */
export const buildingLightEffects = (
  kind: string,
  theme: SettlementTheme | undefined,
): Pick<WorldNightLight, 'shadow' | 'flicker'> => {
  const steady = theme?.features.steady_lights;
  if (steady) return { shadow: true };
  if (kind === HEARTH_LIGHT_KIND) return { shadow: true, flicker: 0.1 };
  if (kind === 'torch' || kind === 'emissive_prop') return { shadow: true, flicker: 0.045 };
  return { shadow: true };
};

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

interface FixturePose {
  readonly position: readonly [number, number, number];
  readonly facingDeg: number;
  readonly scale: number;
}

export const buildUrbanNightLights = (
  id: string,
  pose: FixturePose,
  urban: UrbanLightProfile,
): readonly WorldNightLight[] => {
  const fixture = worldLightFixtures.require(urban.fixture, `World light "${id}"`).id;
  const single = urban.offsets.length === 1;
  return urban.offsets.map(([ox, oy, oz], index) => ({
    id: single ? id : `${id}_${index}`,
    sourceKind: 'poi' as const,
    fixture,
    position: placementWorldPoint(pose, [ox * pose.scale, oy * pose.scale, oz * pose.scale]),
    color: urban.color,
    radius: urban.radius,
    intensity: urban.intensity,
    shadow: urban.shadow,
    flicker: urban.flicker,
  }));
};

/**
 * The light of a lit settlement prop without a fixture profile: a hearth, or an eave lantern
 * that the light pool ranks with door lanterns, below the street lamps.
 */
export const buildPropGlowLight = (id: string, prop: WorldVillageProp): WorldNightLight => {
  const isHearth = prop.kind === HEARTH_LIGHT_KIND;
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
