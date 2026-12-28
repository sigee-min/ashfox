import { worldLightFixtures } from '../../content/lightRegistry';
import { WORLD_POINT_LIGHT } from '../../spec/lightFixtures';
import * as THREE from 'three';
import type { AshfoxWorldNightLight, AshfoxWorldStateMeta } from './worldTypes';

export interface ScheduledLight {
  readonly data: AshfoxWorldNightLight;
  readonly outdoor: boolean;
  readonly phase: number;
  readonly weight: number;
  readonly halo: boolean;
}

export interface RankedLight {
  readonly key: number;
  readonly source: ScheduledLight;
  distance: number;
  score: number;
  order: number;
}

/** Bounded open-addressing table keyed by non-negative integer light key; 0 marks empty. */
export interface LightKeyTable<T> {
  readonly keys: Int32Array;
  readonly values: (T | undefined)[];
  readonly mask: number;
}

export interface LightRanking {
  readonly values: (RankedLight | undefined)[];
  readonly lookup?: LightKeyTable<RankedLight>;
  readonly touched?: Int32Array;
  size: number;
}

export function createLightKeyTable<T>(capacity: number): LightKeyTable<T> {
  if (capacity <= 0) return { keys: new Int32Array(0), values: [], mask: 0 };
  let size = 4;
  const minSize = capacity * 4;
  while (size < minSize) size <<= 1;
  return {
    keys: new Int32Array(size),
    values: new Array<T | undefined>(size),
    mask: size - 1,
  };
}

function hashLightKey(key: number, mask: number): number {
  return (Math.imul(key, 0x9e3779b1) >>> 0) & mask;
}

export function lightKeyGet<T>(table: LightKeyTable<T>, key: number): T | undefined {
  if (table.keys.length === 0) return undefined;
  const { keys, values, mask } = table;
  const target = key + 1;
  let i = hashLightKey(key, mask);
  while (true) {
    const stored = keys[i]!;
    if (stored === 0) return undefined;
    if (stored === target) return values[i];
    i = (i + 1) & mask;
  }
}

export function lightKeySet<T>(table: LightKeyTable<T>, key: number, value: T): number {
  const { keys, values, mask } = table;
  const target = key + 1;
  let i = hashLightKey(key, mask);
  while (true) {
    const stored = keys[i]!;
    if (stored === 0 || stored === target) {
      keys[i] = target;
      values[i] = value;
      return stored === 0 ? i : -1;
    }
    i = (i + 1) & mask;
  }
}

export function lightKeyDelete<T>(table: LightKeyTable<T>, key: number): void {
  if (table.keys.length === 0) return;
  const { keys, values, mask } = table;
  const target = key + 1;
  let i = hashLightKey(key, mask);
  while (true) {
    const stored = keys[i]!;
    if (stored === 0) return;
    if (stored === target) break;
    i = (i + 1) & mask;
  }
  let j = i;
  while (true) {
    j = (j + 1) & mask;
    const stored = keys[j]!;
    if (stored === 0) break;
    const ideal = hashLightKey(stored - 1, mask);
    if (((j - ideal) & mask) >= ((j - i) & mask)) {
      keys[i] = stored;
      values[i] = values[j];
      i = j;
    }
  }
  keys[i] = 0;
  values[i] = undefined;
}

export function lightKeyClear<T>(table: LightKeyTable<T>): void {
  table.keys.fill(0);
  table.values.fill(undefined);
}

interface LightSelectionScratch {
  readonly center: THREE.Vector3;
  frustum?: THREE.Frustum;
  roomLighting?: boolean;
  readonly ranked: LightRanking;
  readonly reserved: LightRanking;
  readonly selected: LightRanking;
}

const LIGHT_BIN_METRES = WORLD_POINT_LIGHT.binMetres;
/** A camera jump of this size retires transient hits. */
export const LIGHT_ACTIVE_RANGE_M = WORLD_POINT_LIGHT.activeRange;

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

/** `keys` carries the slot key of each light over to the next index of a world that changes. */
export function binWorldLights(
  state: AshfoxWorldStateMeta | undefined,
  keys = new Map<string, number>(),
) {
  const bins = new Map<number, Map<number, RankedLight[]>>();
  let binCount = 0;
  let shadowEligibleCount = 0;
  const buildingFixtures = new Set<string>();
  const buildingIds = new Set<string>();
  const byId = new Map<string, RankedLight>();
  const rooms = roomFixtures();
  const insert = ({ data, fixture, key }: PreparedFixture, outdoor: boolean) => {
    if (byId.has(data.id)) return;
    if (key !== undefined) {
      if (buildingFixtures.has(key)) return;
      buildingFixtures.add(key);
      buildingIds.add(data.id);
    }
    if (data.room) rooms.add(data, outdoor);
    const [x, , z] = data.position;
    const bx = Math.floor(x / LIGHT_BIN_METRES);
    const bz = Math.floor(z / LIGHT_BIN_METRES);
    const candidate: RankedLight = {
      key: keys.get(data.id) ?? keys.size,
      source: {
        data,
        outdoor,
        weight: fixture.weight,
        halo: fixture.halo,
        phase: data.room ? data.position[1] : binCount * 1.61 + data.position[1],
      },
      distance: 0,
      score: 0,
      order: 0,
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
    keys.set(data.id, candidate.key);
    byId.set(data.id, candidate);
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
    roomFixtures: rooms.at,
    byId,
    hasLights: () => binCount > 0,
    totalLights: () => byId.size,
    eligibleShadowLights: () => shadowEligibleCount,
    hasBuildingLight: (id: string) => buildingIds.has(id),
    addInteriorLights(lights: Iterable<AshfoxWorldNightLight>) {
      add(lights, 'interiorLights');
    },
  };
}

// Keep a stable map between schedule changes. Only a night-only room light
// needs a second set for daylight, when its surface and meter both go dark.
function roomFixtures() {
  const all = new Map<string, AshfoxWorldNightLight>();
  let day: typeof all | undefined;
  return {
    add(light: AshfoxWorldNightLight, outdoor: boolean) {
      if (outdoor) day ??= new Map(all);
      else day?.set(light.id, light);
      all.set(light.id, light);
    },
    at: (outdoor: number) => (outdoor > 0 ? all : (day ?? all)),
  };
}

function mountedFixtureKey(light: AshfoxWorldNightLight): string {
  if (light.room) return light.id;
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
  return {
    center: new THREE.Vector3(),
    ranked: ranking(),
    reserved: ranking(),
    selected: {
      values: new Array<RankedLight | undefined>(count),
      lookup: createLightKeyTable<RankedLight>(count),
      touched: new Int32Array(count),
      size: 0,
    },
  };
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

function clearSelected(selected: LightRanking): void {
  const lookup = selected.lookup!;
  const touched = selected.touched!;
  for (let i = 0; i < selected.size; i += 1) {
    const slot = touched[i]!;
    lookup.keys[slot] = 0;
    lookup.values[slot] = undefined;
    selected.values[i] = undefined;
  }
  selected.size = 0;
}

function insertSelected(selected: LightRanking, entry: RankedLight, limit: number): void {
  const slot = lightKeySet(selected.lookup!, entry.key, entry);
  if (slot >= 0) selected.touched![selected.size] = slot;
  insertLightRank(selected, entry, limit, compareLightRank);
}

export function findRankedEntry(
  ranking: LightRanking,
  entry: RankedLight | undefined,
): RankedLight | undefined {
  if (!entry || !ranking.lookup) return undefined;
  return lightKeyGet(ranking.lookup, entry.key);
}

function rankLightBin(
  bin: readonly RankedLight[],
  position: THREE.Vector3,
  forward: THREE.Vector3,
  count: number,
  outdoorLevel: number,
  { ranked, reserved, center, frustum, roomLighting }: LightSelectionScratch,
  reserve: number,
  order: number,
  peakExposure: number,
): number {
  for (let i = 0; i < bin.length; i += 1) {
    const entry = bin[i]!;
    const source = entry.source;
    entry.score = Infinity;
    if (source.outdoor && outdoorLevel <= 0) continue;
    const [x, y, z] = source.data.position;
    const dx = position.x - x;
    const dy = position.y - y;
    const dz = position.z - z;
    const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
    // A distant fixture can still light a visible receiver. Rank all resident
    // sources by projected reach at the brightest permitted adaptation.
    const peak = source.data.intensity * peakExposure * (source.outdoor ? outdoorLevel : 1);
    const reach = Math.min(effectiveLightRadius(source), Math.sqrt(peak * 255));
    if (reach <= 0) continue;
    // A close view through an opening still needs the lamp's shadow cube.
    // Leave distant rooms to their resident receivers.
    if (
      roomLighting &&
      source.data.room &&
      source.data.enclosure &&
      !encloses(source, position) &&
      (distance > reach || !frustum?.containsPoint(center.set(x, y, z)))
    )
      continue;
    const weight =
      source.weight *
      (frustum && distance > reach
        ? frustum.containsPoint(center.set(x, y, z))
          ? 1
          : WORLD_POINT_LIGHT.offViewWeight
        : viewWeight(source, position, forward, distance));
    entry.distance = distance;
    entry.score = distance / (weight * reach);
    entry.order = order++;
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
  peakExposure = 1,
): LightRanking | undefined {
  const { ranked, reserved, selected } = scratch;
  ranked.size = reserved.size = 0;
  clearSelected(selected);
  if (count === 0 || !lightIndex.hasLights()) return selected;
  if (!supportedLightPosition(position)) return undefined;
  const reserve = Math.min(count, Math.max(1, Math.floor(count / WORLD_POINT_LIGHT.reserveShare)));
  let order = 0;
  for (const row of lightIndex.bins.values()) {
    for (const bin of row.values())
      order = rankLightBin(
        bin,
        position,
        forward,
        count,
        outdoorLevel,
        scratch,
        reserve,
        order,
        peakExposure,
      );
  }
  for (let i = 0; i < reserved.size; i += 1) {
    insertSelected(selected, reserved.values[i]!, count);
  }
  for (let i = 0; i < ranked.size && selected.size < count; i += 1) {
    const entry = ranked.values[i]!;
    if (!findRankedEntry(selected, entry)) {
      insertSelected(selected, entry, count);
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
