import { fixtureSpecOf, type FixtureCatalog } from './village/propCatalog';
import { MODERN_REGIME } from './village/regime';
import { placementWorldPoint } from './footprint';
import type { CivilRegime, WorldNightLight, WorldVillageProp } from './contract';
import {
  worldLightFixtures,
  type WorldLightFixture,
} from '../../../../library/sdk/spec/lightFixtures';

const HEARTH_KIND = 'hearth';

/** Building hearths always cast shadows. Modern settlements keep every fixture steady. */
export const buildingLightEffects = (
  kind: string,
  regime: CivilRegime | undefined,
): Pick<WorldNightLight, 'shadow' | 'flicker'> => {
  const steady = regime === MODERN_REGIME;
  if (kind === HEARTH_KIND) return steady ? { shadow: true } : { shadow: true, flicker: 0.1 };
  if (!steady && (kind === 'torch' || kind === 'emissive_prop')) return { flicker: 0.045 };
  return {};
};

/** A lit fixture's light, anchored at its lamp head in the prop's own (unscaled) frame. */
interface UrbanLightProfile {
  readonly color: string;
  readonly radius: number;
  readonly intensity: number;
  /** Lamp-head height above the prop's base. */
  readonly yOffset: number;
  /** Lamp-head reach along the prop's facing (its local `+Z`), for cantilevered heads. */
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
