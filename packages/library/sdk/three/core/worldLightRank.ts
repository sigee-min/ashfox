import { worldLightFixtures } from '../../spec/lightFixtures';
import * as THREE from 'three';
import type { AshfoxWorldNightLight, AshfoxWorldStateMeta } from './worldTypes';

export interface ScheduledLight {
  readonly data: AshfoxWorldNightLight;
  readonly outdoor: boolean;
  readonly phase: number;
  readonly weight: number;
}

interface RankedLight {
  readonly source: ScheduledLight;
  distance: number;
  score: number;
  order: number;
  shadowed: boolean;
}

export interface LightRanking {
  readonly values: (RankedLight | undefined)[];
  size: number;
}

interface LightSelectionScratch {
  readonly ranked: LightRanking;
  readonly reserved: LightRanking;
  readonly selected: LightRanking;
}

const LIGHT_BIN_METRES = 24;
/** Lights within this camera distance hold a slot; they fade out over the last stretch. */
export const LIGHT_ACTIVE_RANGE_M = 84;
const OUTDOOR_RADIUS_SCALE = 1.65;
const INTERIOR_RADIUS_SCALE = 1.25;
/**
 * Pool share held for indoor and cave fixtures whose enclosure holds the camera and whose reach
 * covers it, so a viewer inside keeps the room's own light even when a lamp outside ranks higher
 * (one slot at `maxLights: 1`). A viewer outside, however near the wall, keeps the plain ranking.
 */
const LOCAL_RESERVE_SHARE = 8;
/** Weight of a light out of view and beyond its own reach, relative to one dead ahead. */
const OFF_VIEW_WEIGHT = 0.3;
export function effectiveLightRadius(source: ScheduledLight): number {
  return source.data.radius * (source.outdoor ? OUTDOOR_RADIUS_SCALE : INTERIOR_RADIUS_SCALE);
}

export function isLightPosition(value: unknown): value is AshfoxWorldNightLight['position'] {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    Number.isFinite(value[0]) &&
    Number.isFinite(value[1]) &&
    Number.isFinite(value[2])
  );
}

/**
 * Rejects a manifest light the pool cannot rank: JSON is not type-checked, so a manifest from an
 * older compiler can lack `fixture` (or name one this runtime does not know) and would otherwise
 * rank on a NaN score. Recompile the world to regenerate its lights.
 */
function worldLightWeight(light: AshfoxWorldNightLight, field: string): number {
  const name = `World light "${String(light.id)}" in worldState.${field}`;
  if (light.fixture === undefined)
    throw new Error(`${name} is missing "fixture"; recompile the world manifest`);
  const { weight } = worldLightFixtures.require(light.fixture, name);
  const enclosure = light.enclosure;
  if (
    enclosure !== undefined &&
    !(isLightPosition(enclosure?.min) && isLightPosition(enclosure?.max))
  ) {
    throw new Error(`${name} has an invalid "enclosure"; expected { min, max } of three numbers`);
  }
  return weight;
}

export function hasLightPower(data: Pick<AshfoxWorldNightLight, 'radius' | 'intensity'>): boolean {
  return (
    Number.isFinite(data.radius) &&
    data.radius > 0 &&
    Number.isFinite(data.intensity) &&
    data.intensity > 0
  );
}

function encloses(source: ScheduledLight, { x, y, z }: THREE.Vector3): boolean {
  const box = source.data.enclosure;
  if (!box) return false;
  const [x0, y0, z0] = box.min;
  const [x1, y1, z1] = box.max;
  return x >= x0 && x <= x1 && y >= y0 && y <= y1 && z >= z0 && z <= z1;
}

export function binWorldLights(state: AshfoxWorldStateMeta | undefined) {
  const bins = new Map<number, Map<number, RankedLight[]>>();
  let binCount = 0;
  const buildingFixtures = new Set<string>();
  const buildingIds = new Set<string>();
  const insert = (data: AshfoxWorldNightLight, outdoor: boolean, field: string) => {
    const weight = worldLightWeight(data, field);
    if (
      !isLightPosition(data.position) ||
      !hasLightPower(data) ||
      !Number.isFinite(data.flicker ?? 0)
    )
      return;
    if (data.sourceKind === 'building') {
      const key = mountedFixtureKey(data);
      if (buildingFixtures.has(key)) return;
      buildingFixtures.add(key);
      buildingIds.add(data.id);
    }
    const [x, , z] = data.position;
    const bx = Math.floor(x / LIGHT_BIN_METRES);
    const bz = Math.floor(z / LIGHT_BIN_METRES);
    const candidate: RankedLight = {
      source: { data, outdoor, weight, phase: binCount * 1.61 + data.position[1] },
      distance: 0,
      score: 0,
      order: 0,
      shadowed: false,
    };
    let row = bins.get(bx);
    if (!row) {
      row = new Map();
      bins.set(bx, row);
    }
    let bin = row.get(bz);
    if (!bin) {
      bin = [];
      row.set(bz, bin);
      binCount += 1;
    }
    bin.push(candidate);
  };
  for (const light of state?.nightLights ?? []) insert(light, true, 'nightLights');
  for (const light of state?.interiorLights ?? []) insert(light, false, 'interiorLights');
  for (const light of state?.subterraneanLights ?? []) insert(light, false, 'subterraneanLights');
  return {
    bins,
    hasLights: () => binCount > 0,
    hasBuildingLight: (id: string) => buildingIds.has(id),
    addInteriorLights(lights: Iterable<AshfoxWorldNightLight>) {
      for (const light of lights) insert(light, false, 'interiorLights');
    },
  };
}

function mountedFixtureKey(light: AshfoxWorldNightLight): string {
  const placement = light.id.slice(0, light.id.lastIndexOf('/'));
  return `${placement}:${light.position.map((value) => Math.round(value * 1024)).join(',')}`;
}

/** 1 for a light the camera looks at or stands within the reach of, down to `OFF_VIEW_WEIGHT`. */
function viewWeight(
  source: ScheduledLight,
  position: THREE.Vector3,
  forward: THREE.Vector3,
  distance: number,
): number {
  if (distance <= effectiveLightRadius(source)) return 1;
  const [x, , z] = source.data.position;
  const fl = Math.sqrt(forward.x * forward.x + forward.z * forward.z);
  if (fl < 1e-4) return 1;
  const dot = ((x - position.x) * forward.x + (z - position.z) * forward.z) / (fl * distance || 1);
  return OFF_VIEW_WEIGHT + (1 - OFF_VIEW_WEIGHT) * THREE.MathUtils.smoothstep(dot, -0.25, 0.5);
}

export function createLightSelectionScratch(count: number): LightSelectionScratch {
  const ranking = (): LightRanking => ({
    values: new Array<RankedLight | undefined>(count),
    size: 0,
  });
  return { ranked: ranking(), reserved: ranking(), selected: ranking() };
}

function compareLightRank(a: RankedLight, b: RankedLight): number {
  return a.score - b.score || a.distance - b.distance || a.order - b.order;
}

function compareLightReserve(a: RankedLight, b: RankedLight): number {
  return a.distance - b.distance || compareLightRank(a, b);
}

/** Bounded insertion keeps only the best candidates; all slots are allocated at load time. */
function insertLightRank(
  ranking: LightRanking,
  entry: RankedLight,
  limit: number,
  compare: (a: RankedLight, b: RankedLight) => number,
): void {
  let i = ranking.size;
  while (i > 0 && compare(entry, ranking.values[i - 1]!) < 0) i -= 1;
  if (i >= limit) return;
  const end = Math.min(ranking.size, limit - 1);
  for (let j = end; j > i; j -= 1) ranking.values[j] = ranking.values[j - 1];
  ranking.values[i] = entry;
  if (ranking.size < limit) ranking.size += 1;
}

export function findRankedLight(
  ranking: LightRanking,
  source: ScheduledLight | undefined,
): RankedLight | undefined {
  if (!source) return undefined;
  for (let i = 0; i < ranking.size; i += 1) {
    const entry = ranking.values[i]!;
    if (entry.source === source) return entry;
  }
  return undefined;
}

/** Rank nearby fixtures by weighted distance, reserving slots for the viewer's own enclosure. */
export function rankNearbyLights(
  lightIndex: ReturnType<typeof binWorldLights>,
  position: THREE.Vector3,
  forward: THREE.Vector3,
  count: number,
  outdoorLevel: number,
  scratch: LightSelectionScratch,
): LightRanking {
  const { ranked, reserved, selected } = scratch;
  ranked.size = reserved.size = selected.size = 0;
  if (count === 0 || !lightIndex.hasLights()) return selected;
  const reach = LIGHT_ACTIVE_RANGE_M;
  const minX = Math.floor((position.x - reach) / LIGHT_BIN_METRES);
  const maxX = Math.floor((position.x + reach) / LIGHT_BIN_METRES);
  const minZ = Math.floor((position.z - reach) / LIGHT_BIN_METRES);
  const maxZ = Math.floor((position.z + reach) / LIGHT_BIN_METRES);
  const reserve = Math.min(count, Math.max(1, Math.floor(count / LOCAL_RESERVE_SHARE)));
  let order = 0;
  for (let bx = minX; bx <= maxX; bx += 1) {
    const row = lightIndex.bins.get(bx);
    if (!row) continue;
    for (let bz = minZ; bz <= maxZ; bz += 1) {
      const bin = row.get(bz);
      if (!bin) continue;
      for (let i = 0; i < bin.length; i += 1) {
        const entry = bin[i]!;
        const source = entry.source;
        if (source.outdoor && outdoorLevel <= 0) continue;
        const [x, y, z] = source.data.position;
        const dx = position.x - x;
        const dy = position.y - y;
        const dz = position.z - z;
        const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (distance >= reach) continue;
        const weight = source.weight * viewWeight(source, position, forward, distance);
        entry.distance = distance;
        entry.score = distance / weight;
        entry.order = order++;
        entry.shadowed = false;
        insertLightRank(ranked, entry, count, compareLightRank);
        if (
          !source.outdoor &&
          distance <= effectiveLightRadius(source) &&
          encloses(source, position)
        ) {
          insertLightRank(reserved, entry, reserve, compareLightReserve);
        }
      }
    }
  }
  for (let i = 0; i < reserved.size; i += 1) {
    insertLightRank(selected, reserved.values[i]!, count, compareLightRank);
  }
  for (let i = 0; i < ranked.size && selected.size < count; i += 1) {
    const entry = ranked.values[i]!;
    if (!findRankedLight(selected, entry.source)) {
      insertLightRank(selected, entry, count, compareLightRank);
    }
  }
  return selected;
}

/** Inspection snapshot of the same ranking used by the runtime pool. */
export function selectNearbyLights(
  lightIndex: ReturnType<typeof binWorldLights>,
  position: THREE.Vector3,
  forward: THREE.Vector3,
  count: number,
  outdoorLevel: number,
) {
  const selected = rankNearbyLights(
    lightIndex,
    position,
    forward,
    count,
    outdoorLevel,
    createLightSelectionScratch(count),
  );
  return Array.from({ length: selected.size }, (_, i) => {
    const { source, distance, score } = selected.values[i]!;
    return { source, distance, score };
  });
}
