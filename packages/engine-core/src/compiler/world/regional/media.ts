import type { WorldBlockIntent } from '../../../project/world/intent';
import { WATER_LAKE, WATER_STREAM, WATER_OCEAN } from '../regions';
import { connectedRuns, type WetColumns, type WetRun } from '../regions/region';
import { columnRow, setColumnRow } from '../regions/columnRows';
import type { FieldWork, Run } from './volume';
import type { RegionGround, RegionTerrainSpec } from '../regions';
import { groupAt, contributors } from '../regions/fields';
import { weightsAt } from '../regions/column';
import { RegionalFailure, type MediumRun, type RegionalPlan } from './types';

type Terrain = WorldBlockIntent<'terrain'>;
type Fill = NonNullable<Terrain['volumes']>[number];

function reject(v: Fill, reason: string): never {
  throw new RegionalFailure({
    code: 'world.invalid-volume',
    span: v.span,
    message: `Fill "${v.name}" ${reason}.`,
  });
}

function joined(run: Run, other: Run | undefined, vertical: boolean) {
  return (
    other &&
    (vertical
      ? run.low === other.high
      : Math.max(run.low, other.low) < Math.min(run.high, other.high))
  );
}

function reaches(v: Fill, rows: WetColumns, terrain: Terrain) {
  const left = -Math.floor(terrain.size[0] / 2),
    back = -Math.floor(terrain.size[1] / 2);
  for (let z = v.low[2]; z < v.high[2]; z++)
    for (let x = v.low[0]; x < v.high[0]; x++) {
      const run = columnRow(rows, x, z)?.find((r) => r.owner === v.name);
      if (!run) continue;
      if (v.outlet === 'open') {
        if (
          x === left ||
          z === back ||
          x + 1 === left + terrain.size[0] ||
          z + 1 === back + terrain.size[1]
        )
          return true;
        continue;
      }
      for (const [dx, dz] of [
        [0, 0],
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ] as const) {
        const other = columnRow(rows, x + dx, z + dz)?.find((r) => r.owner === v.outlet);
        if (joined(run, other, !dx && !dz)) return true;
      }
    }
  return false;
}

function gapAt(
  solids: readonly Run[],
  row: readonly WetRun[],
  { low, high }: Run,
  falling: boolean,
) {
  const base = solids.filter((r) => r.high <= high).at(-1);
  if (!falling && (!base || base.high < low)) return [];
  let bed = Math.max(low, base?.high ?? low);
  for (const r of row) if (r.owner && r.low < high) bed = Math.max(bed, r.high);
  if (bed >= high || solids.some((r) => r.low < high && r.high > bed)) return [];
  return [{ low: bed, high }];
}

function resolveFill(
  v: Fill,
  lift: number,
  rows: WetColumns,
  runs: (x: number, z: number) => readonly Run[] | undefined,
  work: FieldWork,
) {
  const [left, bottom, back] = v.low,
    [right, top, front] = v.high;
  const low = bottom + lift,
    high = top + lift;
  const falling = v.body === 'waterfall';
  const source: WetRun = {
    owner: v.name,
    kind: falling ? WATER_STREAM : WATER_LAKE,
    root: -1,
    flow: 0,
    low,
    high,
    level: high,
  };
  const gaps = (x: number, z: number) => {
    if (x < left || x >= right || z < back || z >= front) return [];
    const solids = runs(x, z) ?? [];
    const row = columnRow(rows, x, z) ?? [];
    work.charge(1 + solids.length + row.length);
    return gapAt(solids, row, source, falling);
  };
  let count = 0,
    start;
  for (let z = back; z < front; z++)
    for (let x = left; x < right; x++) {
      const gap = gaps(x, z);
      if (!gap.length) continue;
      // Connected traversal visits a gap from several neighbours. Reserve
      // each wet run and its queue entry just once, before starting it.
      work.retain(gap);
      const row = columnRow(rows, x, z);
      if (row)
        setColumnRow(
          rows,
          x,
          z,
          row.filter((r) => r.owner || r.high <= low || r.low >= high),
        );
      start ??= { x, z };
      count++;
    }
  if (!start || connectedRuns(gaps, rows, start, source) !== count)
    reject(v, 'has no single connected extent');
}

export function profileKey(v: Fill) {
  return [v.body, v.preset, v.material].join('/');
}

export function defaultProfile(v: Fill) {
  if (!v.material && !v.preset) {
    if (v.body === 'lake') return WATER_LAKE;
    if (v.body === 'river') return WATER_STREAM;
    if (v.body === 'ocean') return WATER_OCEAN;
  }
}

export function profilesOf(fills: readonly Fill[]) {
  return [
    ...new Map(fills.filter((v) => !defaultProfile(v)).map((v) => [profileKey(v), v])).values(),
  ];
}

export function streamDirection(axis: number): MediumRun['direction'] {
  return Math.abs(axis) === 2 ? [0, 0, Math.sign(axis)] : [axis, 0, 0];
}

function directionOf(v: Fill, target?: Fill): MediumRun['direction'] {
  if (v.body === 'waterfall') return [0, -1, 0];
  if (!target) return [0, 0, 0];
  const delta = (i: 0 | 2) => target.low[i] + target.high[i] - v.low[i] - v.high[i];
  return Math.abs(delta(0)) >= Math.abs(delta(2))
    ? [Math.sign(delta(0)), 0, 0]
    : [0, 0, Math.sign(delta(2))];
}

function clippedBed(run: Run, solids: readonly Run[] | undefined, bed: number) {
  if (!solids) return Math.max(run.low, bed);
  let low = run.low;
  for (const solid of solids) {
    if (solid.low >= run.high) break;
    low = Math.max(low, solid.high);
  }
  return low;
}

/** Clip once more against the final graded supports before publishing any consumer. */
export function tileMedia(
  plan: RegionalPlan,
  terrain: RegionGround,
  heights: Int32Array,
  solids: readonly (readonly Run[] | undefined)[],
) {
  const { fills, water } = plan.field;
  const profiles = profilesOf(fills).map(profileKey);
  const byName = new Map(fills.map((v) => [v.name, v]));
  const owners = new Map(
    fills.map((v) => [
      v.name,
      {
        id: v.name,
        kind: defaultProfile(v) ?? 4 + profiles.indexOf(profileKey(v)),
        outlet: v.outlet ?? null,
        effect: v.effect ?? null,
        direction: directionOf(v, byName.get(v.outlet ?? '')),
      },
    ]),
  );
  const result: (readonly MediumRun[] | undefined)[] = [];
  for (let i = 0; i < heights.length; i++) {
    const x = terrain.minX + (i % terrain.tileBlocks),
      z = terrain.minZ + Math.floor(i / terrain.tileBlocks);
    const runs = water.pages.size && !terrain.stride ? columnRow(water, x, z) : undefined;
    const kind = terrain.waterKind[i]!,
      level = terrain.waterLevelTicks[i]!,
      bed = heights[i]!;
    if (!runs && (!kind || level <= bed)) continue;
    const row: MediumRun[] = [];
    for (const run of runs ?? [
      { kind, low: bed, high: level, level, root: terrain.waterRoots[i]!, owner: undefined },
    ]) {
      const owner = run.owner ? owners.get(run.owner) : undefined;
      const low = clippedBed(run, solids[i], bed);
      if (low >= run.high) continue;
      row.push({
        low,
        high: run.high,
        surface: run.level,
        ...(owner ?? {
          kind: run.kind,
          id: `catchment/${run.kind}/${run.root}`,
          effect: null,
          outlet: null,
          direction: streamDirection(terrain.streamAxis[i]!),
        }),
      });
    }
    if (row.length) result[i] = row.sort((a, b) => a.low - b.low);
  }
  return result;
}

// Choose once per owner. An overlapping biome changes a profile, never the
// waterline or outlet topology. Unclaimed weight belongs to the domain.
function chooseProfile(
  v: Fill,
  rows: WetColumns,
  spec: RegionTerrainSpec,
  seed: number,
  biomes: readonly Terrain[],
  lift: number,
  work: FieldWork,
) {
  const choices = new Map(
    biomes.flatMap((b) => {
      const choice = b.volumes?.find((f) => f.name === v.name);
      return choice ? [[b.symbol, choice] as const] : [];
    }),
  );
  if (!choices.size) return v;
  const votes = new Map<string, number>();
  const add = (choice: Fill, weight: number) =>
    votes.set(profileKey(choice), (votes.get(profileKey(choice)) ?? 0) + weight);
  for (let z = v.low[2]; z < v.high[2]; z++)
    for (let x = v.low[0]; x < v.high[0]; x++) {
      const run = columnRow(rows, x, z)?.find((r) => r.owner === v.name);
      if (!run) continue;
      const { domain, active } = weightsAt(
        contributors(groupAt(spec, x, z).all, x, z, seed, work),
        run.high - 0.5,
        work,
      );
      add(v, domain);
      for (const { source, weight } of active) {
        const c = choices.get(source.preset.id);
        const u = x - source.x,
          w = z - source.z,
          y = run.high - lift;
        add(
          c &&
            c.low[0] <= u &&
            u < c.high[0] &&
            c.low[2] <= w &&
            w < c.high[2] &&
            c.low[1] < y &&
            y <= c.high[1]
            ? c
            : v,
          weight,
        );
      }
    }
  const [winner] = [...votes.keys()].sort(
    (a, b) => votes.get(b)! - votes.get(a)! || (a < b ? -1 : 1),
  );
  const choice = [v, ...choices.values()].find((c) => profileKey(c) === winner)!;
  return { ...v, preset: choice.preset, material: choice.material };
}

export function fillBasins(
  terrain: Terrain,
  spec: RegionTerrainSpec,
  seed: number,
  biomes: readonly Terrain[],
  rows: WetColumns,
  work: FieldWork,
  // Without a projection no column has a row: each is the preset surface.
  runs: (x: number, z: number) => readonly Run[] | undefined = () => undefined,
) {
  const fills = terrain.volumes?.filter((v) => v.op === 'fill') ?? [];
  const lift = terrain.datum + (terrain.at?.[1] ?? 0);
  fills.sort((a, b) => a.high[1] - b.high[1] || (a.name < b.name ? -1 : 1));
  for (const v of fills) resolveFill(v, lift, rows, runs, work);
  for (const v of fills)
    if (v.outlet && !reaches(v, rows, terrain)) reject(v, 'cannot reach its outlet');
  return fills.map((v) => chooseProfile(v, rows, spec, seed, biomes, lift, work));
}
