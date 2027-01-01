/**
 * The terrain of a world, from compiler/world/regions, and the ground of one zone read from it
 * tile by tile. The datum and `at` of the terrain are applied here, once: X and Z stay counted
 * from the terrain centre, and world-framed coordinates are shifted by `offsetX` and `offsetZ`.
 */
import { RiverError } from '../regions/rivers';
import { closedRing, segmentBounds } from '../../../math/terrainMask';
import { terrainAxis } from '../../../math/terrainAxis';
import type { LandformProfile, TerrainSource } from '../regions/types';
import type { WorldIntent, WorldBlockIntent } from '../../../project/world/intent';
import type { Bounds2, UsableGrid } from '../frontage';
import {
  buildCatchmentSummary,
  floorDiv,
  normalizeTerrain,
  region,
  sampleBaseTicks,
  type CatchmentSummary,
  type RegionRevision,
  type RegionTerrainSpec,
} from '../regions';
import {
  FieldWork,
  explicitRuns,
  projectTerrain,
  surfaceRuns,
  type Run,
  type TerrainField,
} from './volume';
import { columnScratch } from '../regions/column';
import { terrainField } from './field';
import { indexSources, MAX_CONTRIBUTORS } from '../regions/fields';
import { fillBasins } from './media';
import { STORED_CHUNKS } from '../regions/outcrop';
import { contentOf } from './lookup';
import { RegionalFailure, type RegionalPack } from './types';

export const NO_EDITS: RegionRevision = Object.freeze({ number: 0, edits: [] });

export interface WorldTerrain {
  readonly work: FieldWork;
  readonly field: TerrainField;
  readonly seed: number;
  readonly spec: RegionTerrainSpec;
  readonly summary: CatchmentSummary;
  readonly tileBlocks: number;
  readonly bounds: Bounds2;
  readonly offsetX: number;
  readonly offsetZ: number;
}

export interface ZoneGround {
  readonly grid: UsableGrid;
  readonly tiles: number;
}

type Terrain = WorldBlockIntent<'terrain'>;
function failSource(block: Terrain, message: string): never {
  throw new RegionalFailure({
    code: 'world.invalid-terrain',
    message,
    span: block.span,
  });
}

function presetOf(
  block: Terrain,
  packs: readonly RegionalPack[],
  blockMeters: number,
): RegionTerrainSpec {
  const preset = contentOf(packs, block.preset, 'terrain', block.span).preset;
  const lift = ((block.datum + (block.at?.[1] ?? 0)) * blockMeters) / 2;
  return {
    ...preset,
    id: block.symbol,
    blockMeters,
    widthMeters: block.size[0] * blockMeters,
    depthMeters: block.size[1] * blockMeters,
    seaLevelMeters: preset.seaLevelMeters + lift,
    baseElevationMeters: preset.baseElevationMeters + lift,
  };
}

function profileOf(block: Terrain, bm: number): LandformProfile {
  let along = 0;
  const axis = terrainAxis(block.axis_x ?? [], block.axis_z ?? [], (mix) => ({
    radius: mix(block.width!),
    relief: 2 * mix(block.relief!),
    falloff: block.falloff ? mix(block.falloff) : 1,
  })).map((p, i, points) => {
    if (i) along += Math.hypot(p.x - points[i - 1]!.x, p.z - points[i - 1]!.z);
    return { ...p, along };
  });
  const section = block.profile ?? 'slope';
  return {
    section,
    spacing: (block.gullies?.[0] ?? 1) / bm,
    incision: (2 * (block.gullies?.[1] ?? 0)) / bm,
    ...(section === 'canyon'
      ? { coverTicks: 8, reposeTicks: 2, resistance: 1 }
      : { coverTicks: 4, reposeTicks: 1, resistance: 0.5 }),
    erosion: block.erosion ?? 0,
    axis,
    bounds: segmentBounds(axis),
  };
}

function sourceOf(
  block: Terrain,
  domain: Terrain,
  packs: readonly RegionalPack[],
  bm: number,
): TerrainSource {
  const x = block.at![0] - (domain.at?.[0] ?? 0),
    z = block.at![2] - (domain.at?.[2] ?? 0);
  const minX = -Math.floor(block.size[0] / 2),
    minZ = -Math.floor(block.size[1] / 2);
  const maxX = minX + block.size[0],
    maxZ = minZ + block.size[1];
  const left = -Math.floor(domain.size[0] / 2),
    back = -Math.floor(domain.size[1] / 2);
  if (
    x + minX < left ||
    z + minZ < back ||
    x + maxX > left + domain.size[0] ||
    z + maxZ > back + domain.size[1]
  )
    failSource(block, 'Terrain source extends outside the world domain.');
  const ring =
    block.ring ??
    closedRing([
      { x: minX, z: minZ },
      { x: maxX, z: minZ },
      { x: maxX, z: maxZ },
      { x: minX, z: maxZ },
    ]);
  const spec = presetOf(block, packs, bm);
  const preset = normalizeTerrain({
    ...spec,
    landforms: spec.landforms?.map((l) => ({
      ...l,
      xMeters: l.xMeters + x * bm,
      zMeters: l.zMeters + z * bm,
    })),
  });
  const ticks = (band?: readonly [number, number]) => band && ([band[0] * 2, band[1] * 2] as const);
  return {
    preset,
    x,
    z,
    ring,
    minX: Math.floor(x + ring.bounds.minX),
    maxX: Math.ceil(x + ring.bounds.maxX),
    minZ: Math.floor(z + ring.bounds.minZ),
    maxZ: Math.ceil(z + ring.bounds.maxZ),
    dry: block.runoff === 'dry',
    weight: (block.weight ?? 1) * 2 ** block.priority!,
    transition: block.transition ?? 0,
    climate: block.climate,
    altitude: ticks(block.altitude),
    depth: ticks(block.depth),
    profile: profileOf(block, bm),
    terrace: block.terrace ?? 0,
    phase: block.phase ?? 0,
  };
}

// Radial falloff is monotone. Each form peaks at its nearest point in a box,
// and moving outside the box of centres cannot increase their sum. Split only
// where those individual peaks could beat a depth already sampled together.
function peak(preset: TerrainSource['preset'], kind: 'basin' | 'ridge') {
  const forms = preset.landforms.filter((l) => l.kind === kind);
  if (forms.length < 2) return Math.abs(forms[0]?.deltaTicks ?? 0);
  const flat = {
    ...preset,
    reliefTicks: 0,
    baseElevationTicks: 0,
    sources: [],
  };
  const samples = forms.map((form) => ({ ...flat, landforms: [form] }));
  let best = Math.max(...forms.map((l) => Math.abs(l.deltaTicks)));
  const search = (
    minX: number,
    maxX: number,
    minZ: number,
    maxZ: number,
    candidates: typeof samples,
  ) => {
    const x = Math.floor((minX + maxX) / 2);
    const z = Math.floor((minZ + maxZ) / 2);
    let upper = 0,
      value = 0;
    const active = [];
    for (const sample of candidates) {
      const centre = sample.landforms[0]!;
      const u = Math.min(maxX, Math.max(minX, centre.x));
      const v = Math.min(maxZ, Math.max(minZ, centre.z));
      const limit = Math.abs(sampleBaseTicks(u, v, 0, sample, []));
      if (!limit) continue;
      upper += limit;
      value += Math.abs(sampleBaseTicks(x, z, 0, sample, []));
      active.push(sample);
    }
    best = Math.max(best, value);
    if (upper <= best) return;
    if (maxX - minX > maxZ - minZ) {
      search(minX, x, minZ, maxZ, active);
      search(x + 1, maxX, minZ, maxZ, active);
    } else {
      search(minX, maxX, minZ, z, active);
      search(minX, maxX, z + 1, maxZ, active);
    }
  };
  const xs = forms.map((l) => l.x),
    zs = forms.map((l) => l.z);
  search(Math.min(...xs), Math.max(...xs), Math.min(...zs), Math.max(...zs), samples);
  return best;
}

function limits(preset: TerrainSource['preset'], axis: LandformProfile['axis'] = [], terrace = 0) {
  const low = preset.baseElevationTicks - preset.reliefTicks - peak(preset, 'basin');
  const high = preset.baseElevationTicks + preset.reliefTicks + peak(preset, 'ridge');
  const delta = axis.map((point) => point.relief);
  return {
    low: low + Math.min(0, ...delta) - terrace,
    high: high + Math.max(0, ...delta),
  };
}

export const resolveTerrain = (
  intent: WorldIntent,
  packs: readonly RegionalPack[],
): WorldTerrain => {
  const block = intent.terrains.find((b) => b.priority === undefined);
  if (!block)
    throw new RegionalFailure({
      code: 'world.terrain-domain',
      message: 'A world needs a terrain domain.',
      span: intent.span,
    });
  const bm = intent.block / 1000;
  const patches = intent.terrains.filter((b) => b !== block);
  const sources = patches.map((b) => sourceOf(b, block, packs, bm));
  const { outcrop_slope: slope, outcrop_span, outcrop_mass, outcrop_relief } = block;
  const lift = block.datum + (block.at?.[1] ?? 0);
  const raised = ([x, y, z]: readonly [number, number, number]) => [x, y + lift, z] as const;
  const outcrop = slope !== undefined && {
    slope,
    // Lengths are read in millimetres.
    spanMeters: outcrop_span! / 1000,
    massMeters: outcrop_mass! / 1000,
    reliefMeters: outcrop_relief! / 1000,
    forms: (block.volumes ?? [])
      .filter((v) => v.op === 'fill' || v.op === 'subtract')
      .map((v) => ({ low: raised(v.low), high: raised(v.high) })),
  };
  const domain = {
    ...presetOf(block, packs, bm),
    ...(outcrop && { outcrop }),
    sources,
    riverWidths: block.river_widths,
    waterPolicy: block.water_policy,
  };
  const cells = block.size[0] * block.size[1];
  const work = new FieldWork(domain, cells, ({ budget, asked, left }) => {
    throw new RegionalFailure({
      code: 'world.volume-work',
      span: block.span,
      message: `Terrain field exceeds its ${budget} budget: ${asked} asked, ${left} left.`,
    });
  });
  const [offsetX, , offsetZ] = block.at ?? [0, 0, 0];
  const sourceIndex = indexSources(sources, intent.seed, work, (x, z, hits) => {
    const conflicts = hits.map((s) => patches[sources.indexOf(s)]!);
    const names = [block.name, ...conflicts.map((b) => b.name)];
    const offender = conflicts[MAX_CONTRIBUTORS - 1]!;
    failSource(
      offender,
      `Terrain "${offender.name}" exceeds the local limit of ${MAX_CONTRIBUTORS} contributors at X/Z (${x + offsetX}, ${z + offsetZ}) blocks including the domain. Contributors: ${names.join(', ')}.`,
    );
  });
  const declarations = intent.terrains.flatMap((source) =>
    (source.rivers ?? []).map((r) => ({ source, r })),
  );
  const rivers = declarations.map(({ source, r }) => {
    const [x, , z] = source.at ?? [0, 0, 0];
    work.charge(r.levels.length, 0, 128 + r.levels.length * 64);
    return {
      name: r.name,
      outlet: r.outlet,
      receiver: r.receiver,
      width: r.width,
      depth: r.depth,
      points: r.levels.map((level, i) => ({
        x: x - offsetX + r.axis_x[i]!,
        z: z - offsetZ + r.axis_z[i]!,
        level,
      })),
    };
  });
  const spec = { ...domain, sourceIndex, ...(rivers.length && { rivers }) };
  const normalized = normalizeTerrain(spec);
  const minX = -Math.floor(block.size[0] / 2),
    minZ = -Math.floor(block.size[1] / 2);
  const bounds = {
    minX,
    minZ,
    maxX: minX + block.size[0] - 1,
    maxZ: minZ + block.size[1] - 1,
  };
  // Transport cannot raise a receiver above its highest donor or lower it below the lowest neighbour.
  const base = limits(normalized);
  let low = base.low,
    top = base.high;
  for (const source of sources) {
    if (!source.weight) continue;
    const range = limits(source.preset, source.profile.axis, source.terrace);
    low = Math.min(low, range.low);
    top = Math.max(top, range.high);
  }
  const relief = 2 * (normalized.outcrop?.relief ?? 0);
  low -= relief;
  top += relief;
  // Keep sixteen blocks below the surface. A deeper volume needs at least
  // one solid tick below its lowest cut so the column still has a base.
  let floor = low - 32;
  for (const river of rivers) {
    floor = Math.min(floor, river.points.at(-1)!.level - river.depth - 1);
    top = Math.max(top, river.points[0]!.level + 1);
  }
  for (const volume of block.volumes ?? []) floor = Math.min(floor, lift + volume.low[1] - 1);
  if (floor < -32767 || top > 32767)
    failSource(block, 'Terrain profile exceeds signed height limits.');
  let summary;
  try {
    summary = work.during(columnScratch(sources.length), () =>
      buildCatchmentSummary(intent.seed, normalized, [], work),
    );
  } catch (error) {
    if (!(error instanceof RiverError)) throw error;
    const { r, source } = declarations.find((d) => d.r.name === error.river.name)!;
    throw new RegionalFailure({
      code: 'world.invalid-terrain',
      message: `Terrain "${source.name}": ${error.message}`,
      span: r.fieldSpans[error.index]!,
    });
  }
  // Two bit masks, a padded stream and bank raster, and the current column.
  const side = intent.blocksPerTile;
  const padded = side + 2 + 2 * Math.ceil(6 / bm);
  const scratch =
    columnScratch(sources.length) +
    37 * padded ** 2 +
    22 * (side + 2) ** 2 +
    8 * Math.ceil(side ** 2 / 32) +
    // The outcrop pass keeps two heights by column, and the slope lattice over them.
    (normalized.outcrop
      ? Math.min(
          STORED_CHUNKS,
          block.size.reduce((n, w) => n * (Math.ceil(w / 64) + 2), 1),
        ) *
        (2 * 2 * 4096 + (96 * 4096) / normalized.outcrop.reach ** 2)
      : 0);
  const field = work.during(scratch, () =>
    terrainField(block, spec, summary, intent.seed, floor, intent.blocksPerTile, top, work),
  );
  const fills = fillBasins(
    block,
    spec,
    intent.seed,
    patches,
    field.water,
    work,
    projectTerrain(field, intent.blocksPerTile)?.runs,
  );
  return {
    work,
    field: { ...field, fills },
    seed: intent.seed,
    spec,
    summary,
    tileBlocks: intent.blocksPerTile,
    bounds,
    offsetX,
    offsetZ,
  };
};

export const sampleZone = (terrain: WorldTerrain, bounds: Bounds2): ZoneGround => {
  const { seed, spec, summary, tileBlocks } = terrain;
  const { minX, minZ, maxX, maxZ } = bounds;
  const sizeX = maxX - minX + 1;
  const sizeZ = maxZ - minZ + 1;
  const usable = new Uint8Array(sizeX * sizeZ);
  const water = new Uint8Array(sizeX * sizeZ);
  const heightTicks = new Int32Array(sizeX * sizeZ);
  const media = new Array<readonly Run[] | undefined>(sizeX * sizeZ);
  const columns = new Array<readonly Run[]>(sizeX * sizeZ);
  const surface = surfaceRuns(terrain.field.floor, terrain.work);
  const projection = projectTerrain(terrain.field, tileBlocks);

  let tiles = 0;
  for (let tz = floorDiv(minZ, tileBlocks); tz <= floorDiv(maxZ, tileBlocks); tz += 1) {
    for (let tx = floorDiv(minX, tileBlocks); tx <= floorDiv(maxX, tileBlocks); tx += 1) {
      const rows = terrain.field.tiles.get(tx + ',' + tz);
      const tile = region(
        seed,
        spec,
        { tx, tz },
        NO_EDITS,
        summary,
        0,
        projection && {
          ...projection,
          height: (x, z) => projection.height(x, z),
        },
      );
      tiles += 1;
      const lastZ = Math.min(maxZ, tile.minZ + tileBlocks - 1);
      const lastX = Math.min(maxX, tile.minX + tileBlocks - 1);
      for (let z = Math.max(minZ, tile.minZ); z <= lastZ; z += 1) {
        for (let x = Math.max(minX, tile.minX); x <= lastX; x += 1) {
          const from = (z - tile.minZ) * tileBlocks + (x - tile.minX);
          const to = (z - minZ) * sizeX + (x - minX);
          const runs = explicitRuns(rows?.get(from), terrain.field.clipped);
          columns[to] = runs ?? surface(tile.heights[from]!);
          usable[to] = tile.heights[from]! > terrain.field.floor ? tile.buildable[from]! : 0;
          water[to] = tile.waterKind[from]!;
          heightTicks[to] = tile.heights[from]!;
          const row = terrain.field.water.get(`${x},${z}`);
          if (row) media[to] = row;
          else if (water[to])
            media[to] = [{ low: heightTicks[to]!, high: tile.waterLevelTicks[from]! }];
        }
      }
    }
  }
  const grid = {
    media,
    columns,
    minX,
    minZ,
    sizeX,
    sizeZ,
    usable,
    water,
    heightTicks,
  };
  return { grid, tiles };
};
