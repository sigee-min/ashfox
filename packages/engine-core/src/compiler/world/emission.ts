import { round2 } from '@ashfox/internal-contracts';
import { hexToLinearRgb, linearRgbToHex } from '../../project/program/syntax/emission';
import {
  WORLD_POINT_LIGHT,
  type WorldLightEnclosure,
  type WorldLightFixture,
} from '../../../../library/sdk/spec/lightFixtures';
import { HEARTH_LIGHT_KIND } from '../structure/mesh/lighting';

export interface WorldNightLight {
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

const buildingMountKey = (light: Pick<WorldNightLight, 'id' | 'position'>): string => {
  const sep = light.id.lastIndexOf('/');
  const placement = sep >= 0 ? light.id.slice(0, sep) : light.id;
  const q = WORLD_POINT_LIGHT.mountPrecision;
  return `${placement}:${Math.round(light.position[0] * q)},${Math.round(light.position[1] * q)},${Math.round(light.position[2] * q)}`;
};

const inferLightShadow = (light: WorldNightLight): boolean => {
  if (typeof light.shadow === 'boolean') return light.shadow;
  if (light.enclosure !== undefined) return true;
  if (light.sourceKind === 'building' || light.sourceKind === 'cave') return true;
  return light.fixture !== 'neon';
};

/**
 * Merges overrides by explicit source identity (later non-positive entries suppress the emitter),
 * resolves unspecified shadow eligibility from physical emitter and enclosure data, deduplicates
 * quantized building mount keys, and returns a deterministic order invariant to input ordering.
 */
export const canonicalizeWorldLights = (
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
  const mounted = new Map<string, WorldNightLight>();
  const unique: WorldNightLight[] = [];
  const ordered = [...byId.values()].sort(compareByBinEnergyId);
  for (const light of ordered) {
    if (light.sourceKind === 'building') {
      const key = buildingMountKey(light);
      if (mounted.has(key)) continue;
      mounted.set(key, light);
    }
    unique.push(light);
  }
  return unique;
};

const enclosureKey = (light: WorldNightLight): string =>
  light.enclosure ? `${light.enclosure.min.join(',')}|${light.enclosure.max.join(',')}` : '';

const clusterGroupKey = (light: WorldNightLight, binMetres: number): string =>
  [
    spatialBinKey(light.position, binMetres),
    light.sourceKind,
    light.fixture,
    light.shadow === true ? 's1' : 's0',
    enclosureKey(light),
  ].join('|');

const mergeClusterMembers = (members: readonly WorldNightLight[]): WorldNightLight => {
  if (members.length === 1) return members[0]!;
  let totalEnergy = 0;
  let totalIntensity = 0;
  let px = 0;
  let py = 0;
  let pz = 0;
  let lr = 0;
  let lg = 0;
  let lb = 0;
  let lead = members[0]!;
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
    if (m.id < lead.id) lead = m;
  }
  const inv = totalEnergy > 0 ? 1 / totalEnergy : 0;
  const cx = round2(px * inv);
  const cy = round2(py * inv);
  const cz = round2(pz * inv);
  let radius = 0;
  for (const m of members) {
    const dx = m.position[0] - cx;
    const dy = m.position[1] - cy;
    const dz = m.position[2] - cz;
    const cover = Math.sqrt(dx * dx + dy * dy + dz * dz) + m.radius;
    if (cover > radius) radius = cover;
  }
  return {
    ...lead,
    position: [cx, cy, cz],
    color: linearRgbToHex([lr * inv, lg * inv, lb * inv]),
    intensity: round2(totalIntensity),
    radius: round2(radius),
  };
};

/**
 * Energy-aware deterministic clustering inside spatial bins when a compatible group exceeds
 * `maxPerGroup`. Always preserves distinct source kinds, fixtures, shadow eligibility, and
 * interior enclosures, and yields identical records regardless of input order.
 */
export const clusterWorldLights = (
  lights: readonly WorldNightLight[],
  options?: { readonly binMetres?: number; readonly maxPerGroup?: number },
): readonly WorldNightLight[] => {
  const binMetres = options?.binMetres ?? WORLD_POINT_LIGHT.binMetres;
  const maxPerGroup = Math.max(1, options?.maxPerGroup ?? 8);
  const canonical = canonicalizeWorldLights(lights);
  const groups = new Map<string, WorldNightLight[]>();
  for (const light of canonical) {
    const key = clusterGroupKey(light, binMetres);
    let bucket = groups.get(key);
    if (!bucket) {
      bucket = [];
      groups.set(key, bucket);
    }
    bucket.push(light);
  }
  const out: WorldNightLight[] = [];
  for (const key of [...groups.keys()].sort(compareText)) {
    const bucket = groups.get(key)!;
    if (bucket.length <= maxPerGroup) {
      out.push(...bucket);
      continue;
    }
    const keep = maxPerGroup - 1;
    out.push(...bucket.slice(0, keep));
    out.push(mergeClusterMembers(bucket.slice(keep)));
  }
  return out.sort(compareByBinEnergyId);
};
