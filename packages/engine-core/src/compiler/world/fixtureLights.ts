/**
 * The single owner of lit catalog fixture light profiles: lamp-head anchors, colours and output
 * for lanterns, streetlights, bollards, neon and vending glow, and the night lights they emit.
 */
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

const NEON_COLORS = ['#2ef2ff', '#ff4fd8', '#ffae33'] as const;
const STREETLIGHT_COLORS = ['#eef4ff', '#ffe6be'] as const;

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

/** A fixture's light; `colors` holds one fixed colour or a palette picked per placement. */
type FixtureLightSpec = Omit<UrbanLightProfile, 'color'> & { readonly colors: readonly string[] };

const ACCENT = { reachM: 0, flicker: 0, shadow: false } as const;

/**
 * Lit catalog fixtures by asset. Lamp heights and reaches match the head geometry authored in
 * the compiled `.ashfox` prop models, so each light sits in its lamp, never above the fixture.
 */
const FIXTURE_LIGHT_SPECS: Readonly<Record<string, FixtureLightSpec>> = {
  village_lantern: {
    colors: ['#ffd28a'],
    radius: 15,
    intensity: 52,
    yOffset: 3.1,
    reachM: 0.375,
    fixture: 'street_lamp',
    flicker: 0,
    shadow: true,
  },
  wall_lantern: {
    colors: ['#ffd28a'],
    radius: 11,
    intensity: 38,
    yOffset: 1.875,
    reachM: 0.0625,
    fixture: 'door_lantern',
    flicker: 0,
    shadow: true,
  },
  // Arterials carry a streetlight every 4.8 m, so each keeps a modest output: brighter heads
  // at that density wash facades out and leave the night street brighter than the day one.
  modern_streetlight: {
    colors: STREETLIGHT_COLORS,
    radius: 14,
    intensity: 44,
    yOffset: 4.8,
    reachM: 0.42,
    fixture: 'street_lamp',
    flicker: 0,
    shadow: true,
  },
  modern_bollard: {
    ...ACCENT,
    colors: ['#ffe6be'],
    radius: 7,
    intensity: 18,
    yOffset: 0.95,
    fixture: 'accent',
  },
  neon_sign_vertical: {
    ...ACCENT,
    colors: NEON_COLORS,
    radius: 12,
    intensity: 34,
    yOffset: 3.2,
    fixture: 'neon',
  },
  vending_machine: {
    ...ACCENT,
    colors: NEON_COLORS,
    radius: 9,
    intensity: 26,
    yOffset: 1.4,
    fixture: 'accent',
  },
};

/** Prop kinds that name a fixture asset other than their own. */
const FIXTURE_KIND_ASSET: Readonly<Record<string, string>> = {
  bollard: 'modern_bollard',
  neon_sign_horizontal: 'neon_sign_vertical',
};

const fixtureSpecOf = (key: string): FixtureLightSpec | undefined =>
  Object.hasOwn(FIXTURE_LIGHT_SPECS, key)
    ? FIXTURE_LIGHT_SPECS[key]
    : Object.hasOwn(FIXTURE_KIND_ASSET, key)
      ? FIXTURE_LIGHT_SPECS[FIXTURE_KIND_ASSET[key]!]
      : undefined;

/**
 * Resolves the deterministic night point light of a lit catalog fixture: lanterns and
 * streetlights at their lamp heads, plus colored modern bollards, neon and vending glow.
 */
export const resolveUrbanNightLightProfile = (
  asset: string,
  kind: string,
  pos: readonly [number, number, number],
  id: string,
): UrbanLightProfile | null => {
  const spec = fixtureSpecOf(asset || kind) ?? fixtureSpecOf(kind);
  if (!spec) return null;
  const { colors, ...light } = spec;
  const color =
    colors.length === 1 ? colors[0]! : colors[hashUrbanLightKey(id, pos) % colors.length]!;
  return { ...light, color };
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
