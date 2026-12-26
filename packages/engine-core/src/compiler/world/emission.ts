import { round2 } from '@ashfox/internal-contracts';
import { hexToLinearRgb, linearRgbToHex } from '../../project/program/syntax/emission';
import {
  WORLD_POINT_LIGHT,
  type WorldLightEnclosure,
  type WorldLightFixture,
} from '../../../../library/sdk/spec/lightFixtures';
import { HEARTH_LIGHT_KIND } from '../structure/mesh/lighting';

interface WorldNightLight {
  readonly room?: string;
  readonly id: string;
  readonly sourceKind: 'building' | 'poi' | 'landmark' | 'cave';
  readonly fixture: WorldLightFixture;
  readonly position: readonly [number, number, number];
  readonly color: string;
  readonly radius: number;
  readonly intensity: number;
  readonly flicker?: number;
  readonly shadow?: boolean;
  /** Interior and cave lights only: a light pool reserves them for a viewer inside this box. */
  readonly enclosure?: WorldLightEnclosure;
}

/** Local building emitters cast shadows; modern settlements keep every fixture steady. */
export const buildingLightEffects = (
  kind: string,
  theme: { readonly features: { readonly steady_lights?: boolean } } | undefined,
): Pick<WorldNightLight, 'shadow' | 'flicker'> => {
  if (theme?.features.steady_lights) return { shadow: true };
  if (kind === HEARTH_LIGHT_KIND) return { shadow: true, flicker: 0.1 };
  if (kind === 'torch' || kind === 'emissive_prop') return { shadow: true, flicker: 0.045 };
  return { shadow: true };
};

const isFinitePositiveLight = (
  light: Pick<WorldNightLight, 'position' | 'intensity' | 'radius'>,
): boolean =>
  light.position.length === 3 &&
  light.position.every(Number.isFinite) &&
  Number.isFinite(light.intensity) &&
  light.intensity > 0 &&
  Number.isFinite(light.radius) &&
  light.radius > 0;

/** Linear radiant power proxy used for deterministic clustering and tie-breaking. */
const lightEnergy = (light: Pick<WorldNightLight, 'intensity' | 'radius'>): number =>
  Number.isFinite(light.intensity) &&
  light.intensity > 0 &&
  Number.isFinite(light.radius) &&
  light.radius > 0
    ? light.intensity * light.radius * light.radius
    : 0;

const spatialBinKey = (
  position: readonly [number, number, number],
  binMetres: number = WORLD_POINT_LIGHT.binMetres,
): string => `${Math.floor(position[0] / binMetres)},${Math.floor(position[2] / binMetres)}`;

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const compareByBinEnergyId = (a: WorldNightLight, b: WorldNightLight): number => {
  const binDiff = compareText(spatialBinKey(a.position), spatialBinKey(b.position));
  if (binDiff !== 0) return binDiff;
  const energyDiff = lightEnergy(b) - lightEnergy(a);
  if (energyDiff !== 0) return energyDiff;
  return compareText(a.id, b.id);
};

const inferLightShadow = (light: WorldNightLight): boolean => {
  if (typeof light.shadow === 'boolean') return light.shadow;
  if (light.enclosure !== undefined) return true;
  if (light.sourceKind === 'building' || light.sourceKind === 'cave') return true;
  return light.fixture !== 'neon';
};

/**
 * Merges overrides by explicit source identity (later non-positive entries suppress the emitter),
 * resolves unspecified shadow eligibility from physical emitter and enclosure data, retains
 * distinct authored sources even at coincident mounts, and returns a deterministic order invariant to input ordering.
 */
const canonicalizeWorldLights = (
  lights: readonly WorldNightLight[],
): readonly WorldNightLight[] => {
  const byId = new Map<string, WorldNightLight>();
  for (const light of lights) {
    if (!isFinitePositiveLight(light)) byId.delete(light.id);
    else {
      const shadow = inferLightShadow(light);
      byId.set(light.id, light.shadow === shadow ? light : { ...light, shadow });
    }
  }
  return [...byId.values()].sort(compareByBinEnergyId);
};

type Cluster = WorldNightLight & {
  readonly members: readonly { id: string; target: number }[];
};

const enclosureKey = (light: WorldNightLight): string =>
  light.enclosure ? `${light.enclosure.min.join(',')}|${light.enclosure.max.join(',')}` : '';

const clusterGroupKey = (light: WorldNightLight, binMetres: number): string =>
  [
    spatialBinKey(light.position, binMetres),
    light.sourceKind,
    light.fixture,
    light.shadow === true ? 's1' : 's0',
    light.room,
    light.flicker,
    light.position[1] < 0,
    enclosureKey(light),
  ].join('|');

const mergeClusterMembers = (members: readonly Cluster[]): Cluster => {
  if (members.length === 1) return members[0]!;
  let totalEnergy = 0;
  let totalIntensity = 0;
  let px = 0;
  let py = 0;
  let pz = 0;
  let lr = 0;
  let lg = 0;
  let lb = 0;
  for (const m of members) {
    const e = lightEnergy(m);
    const rgb = hexToLinearRgb(m.color);
    totalEnergy += e;
    totalIntensity += m.intensity;
    px += m.position[0] * e;
    py += m.position[1] * e;
    pz += m.position[2] * e;
    lr += rgb[0] * e;
    lg += rgb[1] * e;
    lb += rgb[2] * e;
  }
  const inv = totalEnergy > 0 ? 1 / totalEnergy : 0;
  const cx = round2(px * inv);
  const cy = round2(py * inv);
  const cz = round2(pz * inv);
  // The shadow originates inside one real emitter. Keep its id until final caster binding.
  let lead = members[0]!;
  let nearest = Infinity;
  for (const m of members) {
    const dx = m.position[0] - cx;
    const dy = m.position[1] - cy;
    const dz = m.position[2] - cz;
    const distance = dx * dx + dy * dy + dz * dz;
    if (distance < nearest || (distance === nearest && m.id < lead.id)) {
      lead = m;
      nearest = distance;
    }
  }
  const [x, y, z] = lead.position;
  let radius = 0;
  for (const m of members) {
    const [mx, my, mz] = m.position;
    radius = Math.max(radius, Math.hypot(mx - x, my - y, mz - z) + m.radius);
  }
  return {
    ...lead,
    members: members.flatMap((m) => m.members).sort((a, b) => compareText(a.id, b.id)),
    color: linearRgbToHex([lr * inv, lg * inv, lb * inv]),
    intensity: round2(totalIntensity),
    radius: Math.ceil(radius * 100) / 100,
  };
};

/**
 * Energy-aware deterministic clustering inside spatial bins when a compatible group exceeds
 * `maxPerGroup`. Always preserves distinct source kinds, fixtures, shadow eligibility, and
 * interior enclosures, and yields identical records regardless of input order.
 */
export const clusterWorldLights = (
  lights: readonly WorldNightLight[],
  options?: {
    readonly switches?: ReadonlyMap<string, string>;
    readonly binMetres?: number;
    readonly maxPerGroup?: number;
  },
): readonly Cluster[] => {
  const binMetres = options?.binMetres ?? WORLD_POINT_LIGHT.binMetres;
  const maxPerGroup = Math.max(1, options?.maxPerGroup ?? 8);
  const canonical = canonicalizeWorldLights(lights);
  const groups = new Map<string, Cluster[]>();
  const out: Cluster[] = [];
  for (const [target, source] of canonical.entries()) {
    const light = { ...source, members: [{ id: source.id, target }] };
    if (!light.enclosure || options?.switches?.has(light.id)) {
      out.push(light);
      continue;
    }
    const key = clusterGroupKey(light, binMetres);
    let bucket = groups.get(key);
    if (!bucket) {
      bucket = [];
      groups.set(key, bucket);
    }
    bucket.push(light);
  }

  for (const key of [...groups.keys()].sort(compareText)) {
    const bucket = groups.get(key)!;
    if (bucket.length <= maxPerGroup) {
      out.push(...bucket);
      continue;
    }
    // Coincident housings cannot share one self-exclusion. Reserve their slots first.
    const mounts = new Map<string, Cluster>();
    const separate = new Set<Cluster>();
    for (const light of bucket) {
      const mount = light.position.join(',');
      const other = mounts.get(mount);
      if (other) separate.add(other).add(light);
      mounts.set(mount, light);
    }
    const distinct = bucket.filter((light) => !separate.has(light));
    const keep = Math.max(0, maxPerGroup - 1 - separate.size);
    out.push(...separate);
    out.push(...distinct.slice(0, keep));
    if (distinct.length > keep) out.push(mergeClusterMembers(distinct.slice(keep)));
  }
  return out.sort(compareByBinEnergyId);
};
