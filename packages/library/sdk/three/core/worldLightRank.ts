import { WORLD_POINT_LIGHT, worldLightFixtures } from '../../spec/lightFixtures';
import * as THREE from 'three';
import type { AshfoxWorldNightLight, AshfoxWorldStateMeta } from './worldTypes';

export interface ScheduledLight {
  readonly data: AshfoxWorldNightLight;
  readonly outdoor: boolean;
  readonly phase: number;
  readonly weight: number;
  readonly halo: boolean;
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

const LIGHT_BIN_METRES = WORLD_POINT_LIGHT.binMetres;
/** Lights within this camera distance hold a slot; they fade out over the last stretch. */
export const LIGHT_ACTIVE_RANGE_M = WORLD_POINT_LIGHT.activeRange;
const LIGHT_BIN_SPAN = Math.ceil((2 * LIGHT_ACTIVE_RANGE_M) / LIGHT_BIN_METRES);

function supportedLightPosition({ x, y, z }: THREE.Vector3): boolean {
  const limit = Number.MAX_SAFE_INTEGER - LIGHT_ACTIVE_RANGE_M;
  return Math.abs(x) <= limit && Math.abs(y) <= limit && Math.abs(z) <= limit;
}

export function effectiveLightRadius(source: ScheduledLight): number {
  return (
    source.data.radius *
    (source.outdoor ? WORLD_POINT_LIGHT.outdoorRadius : WORLD_POINT_LIGHT.interiorRadius)
  );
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

type LightField = 'nightLights' | 'interiorLights' | 'subterraneanLights';

/**
 * Rejects a manifest light the pool cannot rank: JSON is not type-checked, so a manifest from an
 * older compiler can lack `fixture` (or name one this runtime does not know) and would otherwise
 * rank on a NaN score. Recompile the world to regenerate its lights.
 */
function resolveLightFixture(light: AshfoxWorldNightLight, field: LightField) {
  const name = `World light "${String(light.id)}" in worldState.${field}`;
  if (light.fixture === undefined)
    throw new Error(`${name} is missing "fixture"; recompile the world manifest`);
  const fixture = worldLightFixtures.require(light.fixture, name);
  const enclosure = light.enclosure;
  if (
    enclosure !== undefined &&
    !(isLightPosition(enclosure?.min) && isLightPosition(enclosure?.max))
  ) {
    throw new Error(`${name} has an invalid "enclosure"; expected { min, max } of three numbers`);
  }
  return fixture;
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

interface PreparedFixture {
  readonly data: AshfoxWorldNightLight;
  readonly fixture: ReturnType<typeof resolveLightFixture>;
  readonly key: string | undefined;
}

/** Consume even one-shot batches completely before touching bins or building membership. */
function prepareFixtures(
  lights: Iterable<AshfoxWorldNightLight>,
  field: LightField,
): PreparedFixture[] {
  const batch: PreparedFixture[] = [];
  for (const data of lights) {
    const fixture = resolveLightFixture(data, field);
    if (
      !isLightPosition(data.position) ||
      !hasLightPower(data) ||
      !Number.isFinite(data.flicker ?? 0)
    )
      continue;
    const key = data.sourceKind === 'building' ? mountedFixtureKey(data) : undefined;
    batch.push({ data, fixture, key });
  }
  return batch;
}

export function binWorldLights(state: AshfoxWorldStateMeta | undefined) {
  const bins = new Map<number, Map<number, RankedLight[]>>();
  let binCount = 0;
  let insertedCount = 0;
  let shadowEligibleCount = 0;
  const buildingFixtures = new Set<string>();
  const buildingIds = new Set<string>();
  const seenIds = new Set<string>();
  const insert = ({ data, fixture, key }: PreparedFixture, outdoor: boolean) => {
    if (seenIds.has(data.id)) return;
    if (key !== undefined) {
      if (buildingFixtures.has(key)) return;
      buildingFixtures.add(key);
      buildingIds.add(data.id);
    }
    seenIds.add(data.id);
    const [x, , z] = data.position;
    const bx = Math.floor(x / LIGHT_BIN_METRES);
    const bz = Math.floor(z / LIGHT_BIN_METRES);
    const candidate: RankedLight = {
      source: {
        data,
        outdoor,
        weight: fixture.weight,
        halo: fixture.halo,
        phase: binCount * 1.61 + data.position[1],
      },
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
    insertedCount += 1;
    if ((data.shadow ?? WORLD_POINT_LIGHT.shadow) === true) shadowEligibleCount += 1;
  };
  const add = (lights: Iterable<AshfoxWorldNightLight>, field: LightField) => {
    for (const fixture of prepareFixtures(lights, field)) insert(fixture, field === 'nightLights');
  };
  add(state?.nightLights ?? [], 'nightLights');
  add(state?.interiorLights ?? [], 'interiorLights');
  add(state?.subterraneanLights ?? [], 'subterraneanLights');
  return {
    bins,
    hasLights: () => binCount > 0,
    totalLights: () => insertedCount,
    eligibleShadowLights: () => shadowEligibleCount,
    hasBuildingLight: (id: string) => buildingIds.has(id),
    addInteriorLights(lights: Iterable<AshfoxWorldNightLight>) {
      add(lights, 'interiorLights');
    },
  };
}

function mountedFixtureKey(light: AshfoxWorldNightLight): string {
  const placement = light.id.slice(0, light.id.lastIndexOf('/'));
  return `${placement}:${light.position.map((value) => Math.round(value * WORLD_POINT_LIGHT.mountPrecision)).join(',')}`;
}

/** 1 for a light the camera looks at or stands within the reach of, down to `WORLD_POINT_LIGHT.offViewWeight`. */
function viewWeight(
  source: ScheduledLight,
  position: THREE.Vector3,
  forward: THREE.Vector3,
  distance: number,
): number {
  if (distance <= effectiveLightRadius(source)) return 1;
  const [x, , z] = source.data.position;
  const fl = Math.sqrt(forward.x * forward.x + forward.z * forward.z);
  if (fl < WORLD_POINT_LIGHT.minForward) return 1;
  const dot = ((x - position.x) * forward.x + (z - position.z) * forward.z) / (fl * distance || 1);
  return (
    WORLD_POINT_LIGHT.offViewWeight +
    (1 - WORLD_POINT_LIGHT.offViewWeight) *
      THREE.MathUtils.smoothstep(dot, WORLD_POINT_LIGHT.viewStart, WORLD_POINT_LIGHT.viewEnd)
  );
}

export function createLightSelectionScratch(count: number): LightSelectionScratch {
  const ranking = (): LightRanking => ({
    values: new Array<RankedLight | undefined>(count),
    size: 0,
  });
  return { ranked: ranking(), reserved: ranking(), selected: ranking() };
}

function compareLightRank(a: RankedLight, b: RankedLight): number {
  const diff = a.score - b.score || a.distance - b.distance;
  if (diff !== 0) return diff;
  const aid = a.source.data.id;
  const bid = b.source.data.id;
  return aid < bid ? -1 : aid > bid ? 1 : a.order - b.order;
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

function rankLightBin(
  bin: readonly RankedLight[],
  position: THREE.Vector3,
  forward: THREE.Vector3,
  count: number,
  outdoorLevel: number,
  { ranked, reserved }: LightSelectionScratch,
  reserve: number,
  order: number,
): number {
  for (let i = 0; i < bin.length; i += 1) {
    const entry = bin[i]!;
    const source = entry.source;
    if (source.outdoor && outdoorLevel <= 0) continue;
    const [x, y, z] = source.data.position;
    const dx = position.x - x;
    const dy = position.y - y;
    const dz = position.z - z;
    const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (distance >= LIGHT_ACTIVE_RANGE_M) continue;
    const weight = source.weight * viewWeight(source, position, forward, distance);
    entry.distance = distance;
    entry.score = distance / weight;
    entry.order = order++;
    entry.shadowed = false;
    insertLightRank(ranked, entry, count, compareLightRank);
    if (!source.outdoor && distance <= effectiveLightRadius(source) && encloses(source, position)) {
      insertLightRank(reserved, entry, reserve, compareLightReserve);
    }
  }
  return order;
}

/** Rank nearby fixtures by weighted distance, reserving slots for the viewer's own enclosure. */
export function rankNearbyLights(
  lightIndex: ReturnType<typeof binWorldLights>,
  position: THREE.Vector3,
  forward: THREE.Vector3,
  count: number,
  outdoorLevel: number,
  scratch: LightSelectionScratch,
): LightRanking | undefined {
  const { ranked, reserved, selected } = scratch;
  ranked.size = reserved.size = selected.size = 0;
  if (count === 0 || !lightIndex.hasLights()) return selected;
  if (!supportedLightPosition(position)) return undefined;
  const minX = Math.floor((position.x - LIGHT_ACTIVE_RANGE_M) / LIGHT_BIN_METRES);
  const minZ = Math.floor((position.z - LIGHT_ACTIVE_RANGE_M) / LIGHT_BIN_METRES);
  const reserve = Math.min(count, Math.max(1, Math.floor(count / WORLD_POINT_LIGHT.reserveShare)));
  let order = 0;
  for (let dx = 0; dx <= LIGHT_BIN_SPAN; dx += 1) {
    const row = lightIndex.bins.get(minX + dx);
    if (!row) continue;
    for (let dz = 0; dz <= LIGHT_BIN_SPAN; dz += 1) {
      const bin = row.get(minZ + dz);
      if (bin)
        order = rankLightBin(bin, position, forward, count, outdoorLevel, scratch, reserve, order);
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
  if (!selected) return [];
  return Array.from({ length: selected.size }, (_, i) => {
    const { source, distance, score } = selected.values[i]!;
    return { source, distance, score };
  });
}
